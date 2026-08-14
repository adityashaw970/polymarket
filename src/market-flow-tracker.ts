// ============================================================================
// MARKET FLOW TRACKER — COORDINATION / CLUSTER DETECTION
// ============================================================================
// A single whale is ambiguous (could be a market maker, a hedge, a degen).
// The far stronger *live* footprint of informed money is several distinct
// wallets — especially freshly funded ones — converging on the SAME outcome,
// on the SAME side, inside a short window.
//
// This module keeps a small rolling ring-buffer of recent fills per outcome
// token and, for any given trade, reports how crowded and how "fresh" that
// side of that outcome currently is. The poller feeds every observed fill in
// here (recordFill) and asks for context right before scoring (getContext).
//
// It holds no network state and is deliberately cheap: bounded per-token
// buffers, lazy time-window filtering, and idle-token eviction so a
// long-running process doesn't accumulate unbounded history.

import { COORDINATION_DEFAULTS } from './constants'
import { CoordinationContext } from './types'

export interface FlowFill {
  wallet: string
  side: 'BUY' | 'SELL'
  notional: number // USD totalCost of the fill
  isFresh: boolean // wallet looked new/thin at observation time
  timestamp: number
}

interface TokenBucket {
  fills: FlowFill[] // append-only within window, capped by MAX_TRACKED_FILLS_PER_TOKEN
  lastActivity: number
}

/** Key a market outcome uniquely: conditionId + outcome label/index. */
export function flowTokenKey(conditionId: string, outcomeKey: string | number): string {
  return `${conditionId}:${outcomeKey}`
}

export class MarketFlowTracker {
  private readonly windowMs: number
  private readonly buckets = new Map<string, TokenBucket>()
  private lastSweep = 0

  constructor(windowMs: number = COORDINATION_DEFAULTS.WINDOW_MS) {
    this.windowMs = windowMs
  }

  /**
   * Record a fill against its outcome token. `now` is injectable so the poller
   * can pass a single consistent timestamp for a batch of trades.
   */
  recordFill(
    conditionId: string,
    outcomeKey: string | number,
    fill: FlowFill,
    now: number = Date.now()
  ): void {
    const key = flowTokenKey(conditionId, outcomeKey)
    let bucket = this.buckets.get(key)
    if (!bucket) {
      bucket = { fills: [], lastActivity: now }
      this.buckets.set(key, bucket)
    }
    bucket.fills.push(fill)
    bucket.lastActivity = now

    // Bound memory: drop the oldest fills beyond the per-token cap.
    if (bucket.fills.length > COORDINATION_DEFAULTS.MAX_TRACKED_FILLS_PER_TOKEN) {
      bucket.fills.splice(0, bucket.fills.length - COORDINATION_DEFAULTS.MAX_TRACKED_FILLS_PER_TOKEN)
    }

    this.maybeSweep(now)
  }

  /**
   * Coordination context for one outcome, relative to a given side/timestamp.
   * `sameDirectionRatio` is the share of in-window notional flowing the SAME
   * side as `side`, so a split cluster (both sides active) scores low.
   * Returns null when there isn't a real cluster yet.
   */
  getContext(
    conditionId: string,
    outcomeKey: string | number,
    outcome: string,
    side: 'BUY' | 'SELL',
    now: number = Date.now()
  ): CoordinationContext | null {
    const key = flowTokenKey(conditionId, outcomeKey)
    const bucket = this.buckets.get(key)
    if (!bucket) return null

    const cutoff = now - this.windowMs
    const inWindow = bucket.fills.filter((f) => f.timestamp >= cutoff)
    if (inWindow.length === 0) return null

    const distinctWallets = new Set(inWindow.map((f) => f.wallet)).size
    const freshWallets = new Set(inWindow.filter((f) => f.isFresh).map((f) => f.wallet)).size

    const combinedNotional = inWindow.reduce((sum, f) => sum + f.notional, 0)
    const sameSideNotional = inWindow
      .filter((f) => f.side === side)
      .reduce((sum, f) => sum + f.notional, 0)
    const sameDirectionRatio = combinedNotional > 0 ? sameSideNotional / combinedNotional : 0

    // Not a cluster until enough distinct wallets are involved.
    if (distinctWallets < COORDINATION_DEFAULTS.MIN_CLUSTER_WALLETS) return null

    let firstSeenAt = inWindow[0].timestamp
    let lastSeenAt = inWindow[0].timestamp
    for (const f of inWindow) {
      if (f.timestamp < firstSeenAt) firstSeenAt = f.timestamp
      if (f.timestamp > lastSeenAt) lastSeenAt = f.timestamp
    }

    return {
      conditionId,
      outcome,
      windowMs: this.windowMs,
      distinctWallets,
      freshWallets,
      combinedNotional,
      sameDirectionRatio,
      firstSeenAt,
      lastSeenAt,
    }
  }

  /** Periodically evict idle tokens so memory stays bounded on a long run. */
  private maybeSweep(now: number): void {
    if (now - this.lastSweep < 60_000) return
    this.lastSweep = now
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.lastActivity > COORDINATION_DEFAULTS.TOKEN_IDLE_TTL_MS) {
        this.buckets.delete(key)
      }
    }
  }

  /** Test/diagnostic helper. */
  trackedTokenCount(): number {
    return this.buckets.size
  }
}
