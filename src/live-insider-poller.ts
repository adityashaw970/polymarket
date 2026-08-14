// ============================================================================
// LIVE INSIDER WATCH — POLLER
// ============================================================================
// The CLOB market WebSocket streams orderbook/price events but not trader
// identity, so wallet-attributed "live" trades have to come from the Data
// API's /trades endpoint. This poller watches a set of markets, polls each
// on a short interval, dedupes new fills, enriches them with each wallet's
// own trading history AND with cross-wallet flow (coordination clusters),
// scores them, attaches a manual copy-trade plan, opens a *simulated* paper
// position for the strong ones, and emits LiveInsiderSignal events.
//
// It's a singleton (getInsiderPoller) so one poller instance is shared across
// all SSE clients within the same server process instead of one poll loop
// per connected browser tab.
//
// HONESTY NOTE: every signal comes from a real observed fill on the Data API.
// There is no synthesized/"demo" flow — if the API is quiet the feed is simply
// empty. Real fills drive the score, the ledger, and the validation loop, so
// the performance numbers reflect only trades that actually happened.

import { EventEmitter } from 'events'

import { COORDINATION_DEFAULTS, INSIDER_WATCH_DEFAULTS } from './constants'
import { polymarketAPI } from './polymarket-api'
import { buildWalletTradeHistoryStats, scoreLiveTrade } from './insider-live-scorer'
import { MarketFlowTracker } from './market-flow-tracker'
import { buildCopyTradeGuidance } from './copy-trade-advisor'
import { getPaperTrader } from './paper-trader'
import { cache } from './cache'
import { CopyTradeGuidance, InsiderWatchConfig, LiveInsiderSignal, UserTrade, UserProfile } from './types'

interface WatchedMarket {
  conditionId: string
  marketTitle: string
}

// Fetch wallet history + record coordination for any fill at/above this size,
// even if it's below the (larger) emit threshold — small fresh-wallet fills are
// exactly the coordinated pattern we want the cluster detector to see.
const COORD_RECORD_FLOOR = 10

class ExpiringSet {
  private readonly ttlMs: number
  private readonly entries = new Map<string, number>()

  constructor(ttlMs: number) {
    this.ttlMs = ttlMs
  }

  has(key: string): boolean {
    this.sweep()
    return this.entries.has(key)
  }

  add(key: string): void {
    this.entries.set(key, Date.now())
  }

  private sweep(): void {
    const now = Date.now()
    for (const [key, addedAt] of this.entries) {
      if (now - addedAt > this.ttlMs) this.entries.delete(key)
    }
  }
}

/** Remove a single occurrence of `value` from `arr` (to exclude a trade from its own baseline). */
function withoutOne(arr: number[], value: number): number[] {
  const idx = arr.indexOf(value)
  if (idx === -1) return arr
  const copy = arr.slice()
  copy.splice(idx, 1)
  return copy
}

export class LiveInsiderPoller extends EventEmitter {
  private config: Required<InsiderWatchConfig>
  private watchedMarkets: WatchedMarket[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private isPolling = false
  private lastMarketRefresh = 0
  private readonly seenHashes = new ExpiringSet(INSIDER_WATCH_DEFAULTS.SEEN_HASH_TTL_MS)
  private readonly walletStatsCache = new Map<
    string,
    { stats: ReturnType<typeof buildWalletTradeHistoryStats>; profile: UserProfile | null; cachedAt: number }
  >()
  private readonly lastPriceByToken = new Map<string, number>()
  private readonly flowTracker = new MarketFlowTracker()
  private listenerCount_ = 0

  constructor(config: InsiderWatchConfig = {}) {
    super()
    this.config = {
      conditionIds: config.conditionIds ?? [],
      autoWatchTopN: config.autoWatchTopN ?? INSIDER_WATCH_DEFAULTS.AUTO_WATCH_TOP_N,
      pollIntervalMs: config.pollIntervalMs ?? INSIDER_WATCH_DEFAULTS.POLL_INTERVAL_MS,
      scoreThreshold: config.scoreThreshold ?? INSIDER_WATCH_DEFAULTS.SCORE_THRESHOLD,
      minTradeSize: config.minTradeSize ?? INSIDER_WATCH_DEFAULTS.MIN_TRADE_SIZE,
    }
  }

  updateConfig(newConfig: InsiderWatchConfig = {}): void {
    if (newConfig.scoreThreshold !== undefined && newConfig.scoreThreshold < this.config.scoreThreshold) {
      this.config.scoreThreshold = newConfig.scoreThreshold
    }
    if (newConfig.minTradeSize !== undefined && newConfig.minTradeSize < this.config.minTradeSize) {
      this.config.minTradeSize = newConfig.minTradeSize
    }
    if (newConfig.conditionIds && newConfig.conditionIds.length > 0) {
      const existing = new Set(this.config.conditionIds)
      let added = false
      for (const cid of newConfig.conditionIds) {
        if (!existing.has(cid)) {
          this.config.conditionIds.push(cid)
          added = true
        }
      }
      if (added && this.listenerCount_ > 0) {
        void this.refreshWatchedMarkets()
      }
    }
  }

  /** Called by each SSE connection; the poll loop only runs while >0 subscribers. */
  addSubscriber(): void {
    this.listenerCount_++
    if (this.listenerCount_ === 1) void this.start()
  }

  removeSubscriber(): void {
    this.listenerCount_ = Math.max(0, this.listenerCount_ - 1)
    if (this.listenerCount_ === 0) this.stop()
  }

  private async start(): Promise<void> {
    if (this.timer) return
    await this.refreshWatchedMarkets()
    this.timer = setInterval(() => {
      void this.pollOnce()
    }, this.config.pollIntervalMs)
    void this.pollOnce()
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private async refreshWatchedMarkets(): Promise<void> {
    this.lastMarketRefresh = Date.now()
    if (this.config.conditionIds.length > 0) {
      this.watchedMarkets = this.config.conditionIds
        .filter((cid) => Boolean(cid))
        .map((conditionId) => ({
          conditionId,
          marketTitle: conditionId,
        }))
      return
    }

    try {
      const { markets } = await polymarketAPI.getMarkets({
        active: true,
        closed: false,
        orderBy: 'volume',
        ascending: false,
        limit: this.config.autoWatchTopN,
      })
      this.watchedMarkets = markets
        .filter((m) => Boolean(m.conditionId))
        .map((m) => ({
          conditionId: m.conditionId,
          marketTitle: m.title,
        }))
    } catch {
      // Honest failure: if we can't fetch the top markets, watch nothing this
      // cycle rather than polling fabricated condition IDs. The next refresh
      // retries; the live feed simply stays empty until real markets load.
      this.watchedMarkets = []
    }
  }

  private async getWalletStats(wallet: string) {
    if (!wallet) {
      return { stats: buildWalletTradeHistoryStats('', [], 9999), profile: null }
    }
    const cached = this.walletStatsCache.get(wallet)
    if (cached && Date.now() - cached.cachedAt < INSIDER_WATCH_DEFAULTS.WALLET_STATS_CACHE_TTL_MS) {
      return cached
    }

    const [recentTrades, profile] = await Promise.all([
      polymarketAPI
        .getTrades({ user: wallet, limit: 50, sortBy: 'timestamp', sortDirection: 'desc' })
        .catch(() => []),
      polymarketAPI.getProfile(wallet).catch(() => null),
    ])

    const joinedDaysAgo =
      profile && profile.createdAt > 0
        ? Math.max(0, Math.floor((Date.now() - profile.createdAt) / (24 * 60 * 60 * 1000)))
        : 9999

    const stats = buildWalletTradeHistoryStats(wallet, recentTrades, joinedDaysAgo)
    const entry = { stats, profile, cachedAt: Date.now() }
    this.walletStatsCache.set(wallet, entry)
    return entry
  }

  /**
   * Check if a wallet is in the known-insiders cache (from top-insiders API).
   * Returns the curve insider score if found, or null if not a known insider.
   */
  private getKnownInsiderInfo(wallet: string): { isKnownInsider: boolean; knownInsiderScore?: number } {
    // Check the top-insiders API cache
    const cachedTopInsiders = cache.get<{ insiders: Array<{ wallet: string; curveAnalysis: { score: number } }> }>('top-insiders')
    if (cachedTopInsiders?.insiders) {
      const match = cachedTopInsiders.insiders.find(i => i.wallet === wallet)
      if (match) {
        return { isKnownInsider: true, knownInsiderScore: match.curveAnalysis.score }
      }
    }

    // Also check the proven-wallets API cache (uses a different cache key)
    const cachedProven = cache.get<{ wallets: Array<{ wallet: string; insiderScore: number }> }>('proven-wallets-v2')
    if (cachedProven?.wallets) {
      const match = cachedProven.wallets.find(w => w.wallet === wallet)
      if (match) {
        return { isKnownInsider: true, knownInsiderScore: match.insiderScore }
      }
    }

    return { isKnownInsider: false }
  }

  private async pollOnce(): Promise<void> {
    if (this.isPolling) return
    this.isPolling = true
    const now = Date.now()
    try {
      // Re-fetch top markets periodically if auto-watching
      if (this.config.conditionIds.length === 0 && now - this.lastMarketRefresh > 5 * 60 * 1000) {
        await this.refreshWatchedMarkets()
      }
      for (const market of this.watchedMarkets) {
        try {
          await this.pollMarket(market, now)
        } catch {
          // ignore error per market
        }
      }

      // Reconcile the simulated ledger off live prices (throttled internally).
      try {
        await getPaperTrader().markToMarket(
          (asset) => polymarketAPI.getPrice(asset).then((p) => p.price),
          now
        )
      } catch {
        // ignore ledger marking failure — never let it break the poll loop
      }
    } finally {
      this.isPolling = false
    }
  }

  private getTradeDedupeKey(trade: UserTrade): string {
    return trade.hashId || `${trade.proxyWallet}:${trade.timestamp}:${trade.sharesTraded}:${trade.pricePerShare}`
  }

  private async pollMarket(market: WatchedMarket, now: number): Promise<number> {
    let trades: UserTrade[] = []
    try {
      trades = await polymarketAPI.getTrades({
        conditionId: market.conditionId,
        limit: 20,
        sortBy: 'timestamp',
        sortDirection: 'desc',
      })
    } catch {
      return 0
    }

    const newTrades = trades.filter((t) => !this.seenHashes.has(this.getTradeDedupeKey(t)))
    if (newTrades.length === 0) return 0

    // Robust baseline pool: sizes of ALL recent fills in this market (the scorer
    // takes the median of the *other* fills, so one whale can't inflate its own
    // baseline the way the old mean-including-self did).
    const marketSizes = trades.map((t) => t.totalCost)

    let count = 0
    // Oldest-first so prevPrice/urgency and cluster growth reflect real sequence.
    for (const trade of [...newTrades].reverse()) {
      const dedupeKey = this.getTradeDedupeKey(trade)
      this.seenHashes.add(dedupeKey)
      if (trade.totalCost < COORD_RECORD_FLOOR) continue

      const emitted = await this.processTrade(trade, marketSizes, now)
      if (emitted) count++
    }
    return count
  }

  /**
   * Enrich, score, and (if strong enough) attach guidance + open a paper
   * position + emit a signal. Returns true only when a signal was emitted.
   */
  private async processTrade(trade: UserTrade, marketSizes: number[], now: number): Promise<boolean> {
    const { stats: walletStats, profile } = await this.getWalletStats(trade.proxyWallet)
    const outcomeKey = trade.outcomeIndex ?? trade.outcome
    const tokenKey = `${trade.conditionId}:${outcomeKey}`
    const prevPrice = this.lastPriceByToken.get(tokenKey)

    // Feed the coordination tracker (fresh = new/thin wallet), then read cluster
    // context back — recording first means this fill counts toward its own cluster.
    const isFresh =
      walletStats.tradeCount <= COORDINATION_DEFAULTS.FRESH_WALLET_MAX_TRADES ||
      walletStats.joinedDaysAgo <= COORDINATION_DEFAULTS.FRESH_WALLET_MAX_DAYS
    this.flowTracker.recordFill(
      trade.conditionId,
      outcomeKey,
      { wallet: trade.proxyWallet, side: trade.side, notional: trade.totalCost, isFresh, timestamp: trade.timestamp || now },
      now
    )
    const coordination =
      this.flowTracker.getContext(trade.conditionId, outcomeKey, trade.outcome, trade.side, now) ?? undefined

    // Cross-reference against known insiders from P&L curve analysis
    const insiderInfo = this.getKnownInsiderInfo(trade.proxyWallet)

    const signal = scoreLiveTrade({
      trade,
      walletStats,
      marketTradeSizes: withoutOne(marketSizes, trade.totalCost),
      prevPrice,
      coordination,
      userDisplayName: profile?.displayName || profile?.username,
      isKnownInsider: insiderInfo.isKnownInsider,
      knownInsiderScore: insiderInfo.knownInsiderScore,
    })

    this.lastPriceByToken.set(tokenKey, trade.pricePerShare)

    // Below the emit floor: recorded for coordination, but not surfaced/traded.
    if (trade.totalCost < this.config.minTradeSize) return false

    this.emit('trade', signal) // every qualifying trade, for volume/debug views

    if (signal.insiderScore >= this.config.scoreThreshold) {
      // Attach an actionable manual copy-trade plan (checks book depth if we
      // have the outcome's CLOB token id), then open a simulated position.
      signal.guidance = await this.buildGuidanceFor(signal)
      try {
        getPaperTrader().maybeOpen(signal, now)
      } catch {
        // never let ledger bookkeeping break the live feed
      }
      this.emit('signal', signal)
      return true
    }
    return false
  }

  private async buildGuidanceFor(signal: LiveInsiderSignal): Promise<CopyTradeGuidance | undefined> {
    let book = null
    if (signal.asset) {
      book = await polymarketAPI.getOrderBook(signal.asset).catch(() => null)
    }
    try {
      return buildCopyTradeGuidance({ signal, book })
    } catch {
      return undefined
    }
  }
}

let sharedPoller: LiveInsiderPoller | null = null

/** Shared poller instance for the process (one poll loop, many SSE subscribers). */
export function getInsiderPoller(config?: InsiderWatchConfig): LiveInsiderPoller {
  if (!sharedPoller) {
    sharedPoller = new LiveInsiderPoller(config)
  } else if (config) {
    sharedPoller.updateConfig(config)
  }
  return sharedPoller
}
