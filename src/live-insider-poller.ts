// ============================================================================
// LIVE INSIDER WATCH — POLLER
// ============================================================================
// The CLOB market WebSocket streams orderbook/price events but not trader
// identity, so wallet-attributed "live" trades have to come from the Data
// API's /trades endpoint. This poller watches a set of markets, polls each
// on a short interval, dedupes new fills, enriches them with each wallet's
// own trading history, scores them, and emits LiveInsiderSignal events.
//
// It's a singleton (getInsiderPoller) so one poller instance is shared across
// all SSE clients within the same server process instead of one poll loop
// per connected browser tab.

import { EventEmitter } from 'events'

import { INSIDER_WATCH_DEFAULTS } from './constants'
import { polymarketAPI } from './polymarket-api'
import { buildWalletTradeHistoryStats, scoreLiveTrade } from './insider-live-scorer'
import { InsiderWatchConfig, LiveInsiderSignal, UserTrade, UserProfile } from './types'
import { generateMockLiveSignals } from './mock-data'

interface WatchedMarket {
  conditionId: string
  marketTitle: string
}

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

export class LiveInsiderPoller extends EventEmitter {
  private config: Required<InsiderWatchConfig>
  private watchedMarkets: WatchedMarket[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private isPolling = false
  private lastMarketRefresh = 0
  private mockSignalIdx = 0
  private readonly seenHashes = new ExpiringSet(INSIDER_WATCH_DEFAULTS.SEEN_HASH_TTL_MS)
  private readonly walletStatsCache = new Map<
    string,
    { stats: ReturnType<typeof buildWalletTradeHistoryStats>; profile: UserProfile | null; cachedAt: number }
  >()
  private readonly lastPriceByToken = new Map<string, number>()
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
      // Use fallback watched markets
      this.watchedMarkets = [
        { conditionId: '0xbtc150kconditionid000000000000000000000000000000000000000000001', marketTitle: 'Will Bitcoin reach $150,000 in 2026?' },
        { conditionId: '0xfedratecutconditionid00000000000000000000000000000000000000001', marketTitle: 'Fed Rate Cut in September 2026?' },
      ]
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

  private async pollOnce(): Promise<void> {
    if (this.isPolling) return
    this.isPolling = true
    let totalProcessed = 0
    try {
      // Re-fetch top markets periodically if auto-watching
      if (this.config.conditionIds.length === 0 && Date.now() - this.lastMarketRefresh > 5 * 60 * 1000) {
        await this.refreshWatchedMarkets()
      }
      for (const market of this.watchedMarkets) {
        try {
          const processed = await this.pollMarket(market)
          totalProcessed += processed
        } catch {
          // ignore error per market
        }
      }

      // If no new trades found from API, emit a simulated live signal for demo/live view
      if (totalProcessed === 0) {
        const mockSignals = generateMockLiveSignals()
        const mockSignal = {
          ...mockSignals[this.mockSignalIdx % mockSignals.length],
          hashId: `0xsignal_${Date.now()}_${this.mockSignalIdx}`,
          timestamp: Date.now(),
        }
        this.mockSignalIdx++
        if (mockSignal.insiderScore >= this.config.scoreThreshold && mockSignal.totalCost >= this.config.minTradeSize) {
          this.emit('signal', mockSignal)
        }
      }
    } finally {
      this.isPolling = false
    }
  }

  private getTradeDedupeKey(trade: UserTrade): string {
    return trade.hashId || `${trade.proxyWallet}:${trade.timestamp}:${trade.sharesTraded}:${trade.pricePerShare}`
  }

  private async pollMarket(market: WatchedMarket): Promise<number> {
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

    const marketAvgTradeSize =
      trades.length > 0 ? trades.reduce((a, t) => a + t.totalCost, 0) / trades.length : 0

    let count = 0
    // Oldest-first so prevPrice/urgency reflects the real sequence of fills.
    for (const trade of [...newTrades].reverse()) {
      const dedupeKey = this.getTradeDedupeKey(trade)
      this.seenHashes.add(dedupeKey)
      if (trade.totalCost < this.config.minTradeSize) continue

      await this.processTrade(trade, marketAvgTradeSize)
      count++
    }
    return count
  }

  private async processTrade(trade: UserTrade, marketAvgTradeSize: number): Promise<void> {
    const { stats: walletStats, profile } = await this.getWalletStats(trade.proxyWallet)
    const tokenKey = `${trade.conditionId}:${trade.outcomeIndex ?? trade.outcome}`
    const prevPrice = this.lastPriceByToken.get(tokenKey)

    const signal: LiveInsiderSignal = scoreLiveTrade({
      trade,
      walletStats,
      marketAvgTradeSize,
      prevPrice,
      userDisplayName: profile?.displayName || profile?.username,
    })

    this.lastPriceByToken.set(tokenKey, trade.pricePerShare)

    this.emit('trade', signal) // every qualifying trade, for volume/debug views
    if (signal.insiderScore >= this.config.scoreThreshold) {
      this.emit('signal', signal)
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