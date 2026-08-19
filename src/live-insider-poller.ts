// ============================================================================
// LIVE LARGE-VOLUME TRADE ANALYSER — POLLER
// ============================================================================
// The CLOB WebSocket streams price/orderbook events but not trader identity,
// so wallet-attributed live trades have to come from the Data API's /trades
// endpoint. This poller reads the GLOBAL recent-trades feed (no user/market
// filter), dedupes new fills by hashId, keeps only the ones at/above a
// SHARE-count floor, and emits them as plain `LargeTrade` events.
//
// There is NO scoring, NO coordination detection, and NO paper trading. The
// panel that consumes this stream (`InsiderWatchPanel`) is a pure large-volume
// analyser over real live fills — it lazily expands any row into that trader's
// real profile (win rate, join date, prediction count, per-window P&L graphs)
// through `/api/insider-watch/trader-detail`.
//
// It's a singleton (getLargeVolumePoller) so one poll loop is shared across all
// SSE clients in the process instead of one loop per connected browser tab. The
// loop only runs while there is at least one subscriber.
//
// HONESTY NOTE: every emitted trade is a real observed fill from the Data API.
// There is no synthesized/"demo" flow — if the feed is quiet the stream is
// simply empty. Nothing here fabricates trades, prices, or trader stats.

import { EventEmitter } from 'events'

import { cache } from './cache'
import { LARGE_VOLUME_DEFAULTS } from './constants'
import { polymarketAPI } from './polymarket-api'
import type { LargeTrade, LargeVolumeWatchConfig, UserTrade } from './types'

/** Time-bounded set used to dedupe recently-seen trade hashes. */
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

/**
 * Map a raw Data-API trade to the honest `LargeTrade` shape the panel renders.
 * Module-level so both the live poll loop and the historical backfill
 * (`getRecentLargeBuys`) produce identical records. Display name is enriched
 * lazily on row expansion (trader-detail), never fabricated here.
 */
function toLargeTrade(t: UserTrade): LargeTrade {
  return {
    wallet: t.proxyWallet,
    userUsername: t.userUsername,
    userDisplayName: undefined,
    conditionId: t.conditionId,
    marketId: t.marketId,
    marketTitle: t.marketTitle,
    outcome: t.outcome,
    side: t.side,
    price: t.pricePerShare,
    sharesTraded: t.sharesTraded,
    totalCost: t.totalCost,
    timestamp: t.timestamp,
    hashId: t.hashId,
    asset: t.asset,
    outcomeIndex: t.outcomeIndex,
  }
}

export class LargeVolumePoller extends EventEmitter {
  // The emit floor is the UNION of every subscriber's threshold: it can only be
  // lowered (so it always emits enough for the most permissive subscriber), and
  // each SSE connection filters back up to its own exact threshold.
  private minShares: number
  private readonly pollIntervalMs: number
  private readonly feedLimit: number
  private timer: ReturnType<typeof setInterval> | null = null
  private isPolling = false
  private readonly seenHashes = new ExpiringSet(LARGE_VOLUME_DEFAULTS.SEEN_HASH_TTL_MS)
  private listenerCount_ = 0

  constructor(config: LargeVolumeWatchConfig = {}) {
    super()
    this.minShares = Math.max(1, config.minShares ?? LARGE_VOLUME_DEFAULTS.MIN_SHARES)
    this.pollIntervalMs = config.pollIntervalMs ?? LARGE_VOLUME_DEFAULTS.POLL_INTERVAL_MS
    this.feedLimit = config.feedLimit ?? LARGE_VOLUME_DEFAULTS.FEED_LIMIT
  }

  /** Lower the emit floor if a subscriber wants a smaller threshold than the current one. */
  updateConfig(config: LargeVolumeWatchConfig = {}): void {
    if (config.minShares !== undefined && config.minShares > 0 && config.minShares < this.minShares) {
      this.minShares = config.minShares
    }
  }

  get shareFloor(): number {
    return this.minShares
  }

  /** Called by each SSE connection; the poll loop only runs while >0 subscribers. */
  addSubscriber(): void {
    this.listenerCount_++
    if (this.listenerCount_ === 1) this.start()
  }

  removeSubscriber(): void {
    this.listenerCount_ = Math.max(0, this.listenerCount_ - 1)
    if (this.listenerCount_ === 0) this.stop()
  }

  private start(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.pollOnce()
    }, this.pollIntervalMs)
    void this.pollOnce()
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private dedupeKey(t: UserTrade): string {
    return t.hashId || `${t.proxyWallet}:${t.timestamp}:${t.sharesTraded}:${t.pricePerShare}`
  }

  private async pollOnce(): Promise<void> {
    if (this.isPolling) return
    this.isPolling = true
    try {
      let trades: UserTrade[] = []
      try {
        // Global feed: no `user`/`market` filter => most recent fills across
        // every market, newest-first.
        trades = await polymarketAPI.getTrades({
          limit: this.feedLimit,
          sortBy: 'timestamp',
          sortDirection: 'desc',
        })
      } catch {
        // Honest failure: emit nothing this cycle rather than fabricate fills.
        return
      }

      // Oldest-first so the dedupe set fills chronologically and the client
      // receives events in trade order (it renders newest at the top).
      for (const t of [...trades].reverse()) {
        const key = this.dedupeKey(t)
        if (this.seenHashes.has(key)) continue
        this.seenHashes.add(key)
        // BUY only: in a prediction market a SELL presupposes an earlier BUY, so
        // buys are the true entry signal. Sells are never surfaced here.
        if (t.side !== 'BUY') continue
        if (!Number.isFinite(t.sharesTraded) || t.sharesTraded < this.minShares) continue
        this.emit('trade', toLargeTrade(t))
      }
    } finally {
      this.isPolling = false
    }
  }
}

let sharedPoller: LargeVolumePoller | null = null

/** Shared poller instance for the process (one poll loop, many SSE subscribers). */
export function getLargeVolumePoller(config?: LargeVolumeWatchConfig): LargeVolumePoller {
  if (!sharedPoller) {
    sharedPoller = new LargeVolumePoller(config)
  } else if (config) {
    sharedPoller.updateConfig(config)
  }
  return sharedPoller
}

/**
 * Fetch RECENT large BUY fills from the global trades feed so the live panel can
 * show PAST large buys immediately on connect — not only fills observed after
 * the SSE connection opened. Pages the global /trades feed filtered to BUY,
 * keeps fills at/above `minShares`, dedupes by hashId, and stops once `target`
 * is reached (or the feed runs out). Returns them OLDEST-FIRST so a client that
 * prepends `[trade, ...prev]` ends with the newest buy on top — the same
 * ordering the live poll loop emits in.
 *
 * Honest + bounded: history depth is limited by how far back the global feed
 * goes, so a quiet stretch yields a short list, never padded. It is independent
 * of the poller's `seenHashes` (so it never suppresses live emission to other
 * subscribers); the client dedupes any overlap with the live burst by row key.
 * Cached briefly per (minShares, paging) so repeat connections are cheap.
 */
export async function getRecentLargeBuys(
  minShares: number,
  { maxPages = 12, target = 200 }: { maxPages?: number; target?: number } = {},
): Promise<LargeTrade[]> {
  const floor = Math.max(1, minShares)
  const cacheKey = `recent-large-buys:${floor}:${maxPages}:${target}`
  const cached = cache.get<LargeTrade[]>(cacheKey)
  if (cached) return cached

  const feedLimit = LARGE_VOLUME_DEFAULTS.FEED_LIMIT
  const seen = new Set<string>()
  const collected: LargeTrade[] = []

  for (let p = 0; p < maxPages && collected.length < target; p++) {
    let trades: UserTrade[]
    try {
      trades = await polymarketAPI.getTrades({
        limit: feedLimit,
        offset: p * feedLimit,
        side: 'BUY',
        sortBy: 'timestamp',
        sortDirection: 'desc',
      })
    } catch {
      break // honest: stop the backfill on failure rather than fabricate history
    }
    if (trades.length === 0) break // reached the end of the feed

    for (const t of trades) {
      // Defensive: honor BUY-only even if the API ignores the `side` filter.
      if (t.side !== 'BUY') continue
      if (!Number.isFinite(t.sharesTraded) || t.sharesTraded < floor) continue
      const key = t.hashId || `${t.proxyWallet}:${t.timestamp}:${t.sharesTraded}:${t.pricePerShare}`
      if (seen.has(key)) continue
      seen.add(key)
      collected.push(toLargeTrade(t))
      if (collected.length >= target) break
    }
  }

  // The feed is newest-first; reverse to oldest-first so the client's prepend
  // leaves the newest buy at the top (matching the live poller's emit order).
  collected.reverse()
  cache.set(cacheKey, collected, 25_000)
  return collected
}
