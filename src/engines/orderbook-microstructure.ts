// ============================================================================
// ORDERBOOK MICROSTRUCTURE ENGINE — L2/L3 OFI, SPOOF DETECTION & ABSORPTION
// ============================================================================
// Pure, deterministic microstructure intelligence designed for Polymarket's CLOB:
//
//   1. MULTI-LEVEL ORDER FLOW IMBALANCE (OFI)
//      Measures net resting liquidity changes (bid adds - bid cancels - ask adds
//      + ask cancels) across top K levels. Predicts short-horizon mid-price
//      drift BEFORE trades actually print on the tape.
//
//   2. SPOOF / FLASH-WALL DETECTION (ANTI-BAIT FILTER)
//      Detects large resting orders near the touch that appear and vanish
//      rapidly without matching equivalent aggressive trades. Filters out fake
//      support/resistance so our bot does not chase spoof walls, and flags
//      which side is flashing.
//
//   3. ICEBERG / HIDDEN ABSORPTION DETECTION
//      Detects when aggressive sell trades hit the bid (or buys hit the ask)
//      without depleting resting depth at that price — signaling a hidden
//      institutional buyer/seller absorbing flow.
//
//   4. REAL-TIME BUY/SELL ORDER SURGE
//      Combines WebSocket `last_trade_price` aggressor prints with OFI to detect
//      aggressive buy-order sweeps early.
//
// Zero I/O. Safe for both live WebSocket callbacks and unit tests.

import type { OrderBook, PriceLevel } from '../types'
import type { WsTradeEvent } from '../clob-ws'

export interface MicrostructureConfig {
  /** Number of top levels per side included in weighted OFI (default 5). */
  ofiLevels: number
  /** Minimum USD notional to treat a resting level as a trackable wall (default 100). */
  spoofMinWallUsd: number
  /** Maximum distance from best bid/ask for a wall to count as near-touch (default 0.05). */
  spoofMaxDistFromTouch: number
  /** Time window (ms) in which an unexecuted wall pull counts as a spoof (default 10_000). */
  spoofWindowMs: number
  /** Lookback window (ms) for recent aggressive trade flow & spoof decay (default 15_000). */
  flowWindowMs: number
  /** Minimum aggressive USD volume at touch to trigger absorption check (default 50). */
  absorptionMinVolumeUsd: number
}

export const DEFAULT_MICROSTRUCTURE_CONFIG: MicrostructureConfig = {
  ofiLevels: 5,
  spoofMinWallUsd: 100,
  spoofMaxDistFromTouch: 0.05,
  spoofWindowMs: 10_000,
  flowWindowMs: 15_000,
  absorptionMinVolumeUsd: 50,
}

export interface SpoofEvent {
  side: 'BID' | 'ASK'
  price: number
  peakSize: number
  peakUsd: number
  lifetimeMs: number
  filledShares: number
  detectedAt: number
}

export interface AbsorptionReading {
  direction: 'BUY' | 'SELL' | 'NONE'
  price: number | null
  aggressorVolumeUsd: number
  retainedRatio: number
  strength: number
}

export interface MicrostructureReading {
  tokenId: string
  timestamp: number
  /** Weighted Order Flow Imbalance in [-1, 1]. + = bid pressure / ask pull. */
  ofi: number
  /** Raw unnormalized OFI in shares. */
  rawOfiShares: number
  /** Aggressive buy vs sell tape imbalance in [-1, 1]. */
  aggressorImbalance: number
  /** Recent aggressive buy notional (USD) inside flowWindowMs. */
  aggressiveBuyUsd: number
  /** Recent aggressive sell notional (USD) inside flowWindowMs. */
  aggressiveSellUsd: number
  /** Trades per second inside flowWindowMs. */
  tradeRatePerSec: number
  /** Hidden absorption reading (iceberg detection). */
  absorption: AbsorptionReading
  /** Recent spoofed walls detected inside flowWindowMs. */
  recentSpoofs: SpoofEvent[]
  /** 0..1 spoof intensity on bid vs ask. */
  bidSpoofScore: number
  askSpoofScore: number
  /** Unified directional pressure in [-1, 1] combining OFI, tape, and absorption. */
  netPressure: number
  /** True when a strong clean buy-order wave is detected without bid spoofing. */
  buyOrderDetected: boolean
  /** True when a strong clean sell-order wave is detected without ask spoofing. */
  sellOrderDetected: boolean
  /** False when active spoofing or extreme two-sided chaos makes quoting unsafe. */
  safeToMake: boolean
  reason: string
}

const EPS = 1e-9
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

function sortedBids(levels: PriceLevel[]): PriceLevel[] {
  return [...levels].filter(l => l.price > 0 && l.size > EPS).sort((a, b) => b.price - a.price)
}

function sortedAsks(levels: PriceLevel[]): PriceLevel[] {
  return [...levels].filter(l => l.price > 0 && l.size > EPS).sort((a, b) => a.price - b.price)
}

/**
 * Multi-level Cont-Kukanov-Stoikov Order Flow Imbalance (OFI) between two books.
 *
 * For each level rank i = 0..K-1 (decayed by 1 / (1 + i)):
 *   Bid contribution e_b:
 *     + currBidSize          if currBidPrice > prevBidPrice
 *     + (currBidSize - prev) if currBidPrice === prevBidPrice
 *     - prevBidSize          if currBidPrice < prevBidPrice
 *   Ask contribution e_a:
 *     - currAskSize          if currAskPrice < prevAskPrice
 *     + (prevAskSize - curr) if currAskPrice === prevAskPrice
 *     + prevAskSize          if currAskPrice > prevAskPrice
 *
 * Notice the sign: bid increase OR ask decrease/lift adds POSITIVE pressure (+).
 */
export function computeMultiLevelOFI(
  prevBook: OrderBook,
  currBook: OrderBook,
  levels = 5,
): { rawOfiShares: number; normalizedOfi: number } {
  const prevBids = sortedBids(prevBook.bids).slice(0, levels)
  const currBids = sortedBids(currBook.bids).slice(0, levels)
  const prevAsks = sortedAsks(prevBook.asks).slice(0, levels)
  const currAsks = sortedAsks(currBook.asks).slice(0, levels)

  let ofi = 0
  let denom = 0

  for (let i = 0; i < levels; i++) {
    const w = 1 / (1 + i)
    const pb = prevBids[i]
    const cb = currBids[i]
    if (pb || cb) {
      let eb = 0
      if (!pb && cb) eb = cb.size
      else if (pb && !cb) eb = -pb.size
      else if (pb && cb) {
        if (cb.price > pb.price + EPS) eb = cb.size
        else if (cb.price < pb.price - EPS) eb = -pb.size
        else eb = cb.size - pb.size
      }
      ofi += w * eb
      denom += w * ((pb?.size ?? 0) + (cb?.size ?? 0)) * 0.5
    }

    const pa = prevAsks[i]
    const ca = currAsks[i]
    if (pa || ca) {
      let ea = 0
      if (!pa && ca) ea = -ca.size
      else if (pa && !ca) ea = pa.size
      else if (pa && ca) {
        if (ca.price < pa.price - EPS) ea = -ca.size
        else if (ca.price > pa.price + EPS) ea = pa.size
        else ea = pa.size - ca.size
      }
      ofi += w * ea
      denom += w * ((pa?.size ?? 0) + (ca?.size ?? 0)) * 0.5
    }
  }

  const normalized = denom > EPS ? clamp(ofi / denom, -1, 1) : 0
  return { rawOfiShares: ofi, normalizedOfi: normalized }
}

interface TrackedWall {
  side: 'BID' | 'ASK'
  price: number
  peakSize: number
  lastSize: number
  appearedAt: number
  lastSeenAt: number
}

interface TrackedTouch {
  price: number
  side: 'BID' | 'ASK'
  peakSize: number
  firstSeenAt: number
  lastSeenAt: number
}

/**
 * Stateful per-token microstructure tracker.
 * Feed every WebSocket book snapshot/update and trade print into `update(...)`.
 */
export class BookMicrostructureTracker {
  private readonly cfg: MicrostructureConfig
  private prevBook: OrderBook | null = null
  private readonly walls = new Map<string, TrackedWall>()
  private readonly touchHistory = new Map<string, TrackedTouch>()
  private readonly spoofs: SpoofEvent[] = []
  private readonly ofiEmaDecay = 0.45
  private ofiEma = 0

  constructor(config: Partial<MicrostructureConfig> = {}) {
    this.cfg = { ...DEFAULT_MICROSTRUCTURE_CONFIG, ...config }
  }

  private wallKey(side: 'BID' | 'ASK', price: number): string {
    return `${side}:${price.toFixed(4)}`
  }

  /**
   * Process the latest book and recent aggressive trades, returning an
   * actionable `MicrostructureReading`.
   */
  update(
    book: OrderBook,
    recentTrades: WsTradeEvent[],
    now = book.timestamp || Date.now(),
  ): MicrostructureReading {
    const bids = sortedBids(book.bids)
    const asks = sortedAsks(book.asks)
    const bestBid = bids[0]?.price ?? 0
    const bestAsk = asks[0]?.price ?? 1

    // 1. Multi-level OFI
    let rawOfiShares = 0
    let instOfi = 0
    if (this.prevBook) {
      const res = computeMultiLevelOFI(this.prevBook, { ...book, bids, asks }, this.cfg.ofiLevels)
      rawOfiShares = res.rawOfiShares
      instOfi = res.normalizedOfi
      this.ofiEma = this.ofiEmaDecay * instOfi + (1 - this.ofiEmaDecay) * this.ofiEma
    }

    // 2. Recent aggressive trade window
    const windowStart = now - this.cfg.flowWindowMs
    const windowTrades = recentTrades.filter(t => (t.localTs || t.venueTs) >= windowStart && (t.localTs || t.venueTs) <= now)

    let aggressiveBuyUsd = 0
    let aggressiveSellUsd = 0
    for (const t of windowTrades) {
      const usd = t.price * t.size
      if (t.side === 'BUY') aggressiveBuyUsd += usd
      else aggressiveSellUsd += usd
    }
    const totalAggUsd = aggressiveBuyUsd + aggressiveSellUsd
    const aggressorImbalance = totalAggUsd > EPS
      ? clamp((aggressiveBuyUsd - aggressiveSellUsd) / totalAggUsd, -1, 1)
      : 0
    const tradeRatePerSec = windowTrades.length / (this.cfg.flowWindowMs / 1000)

    // 3. Spoof / Flash-Wall detection
    this.detectWallsAndSpoofs(bids, asks, bestBid, bestAsk, windowTrades, now)
    // Prune old spoofs
    while (this.spoofs.length > 0 && now - this.spoofs[0].detectedAt > this.cfg.flowWindowMs) {
      this.spoofs.shift()
    }

    const bidSpoofs = this.spoofs.filter(s => s.side === 'BID')
    const askSpoofs = this.spoofs.filter(s => s.side === 'ASK')
    const bidSpoofScore = clamp(bidSpoofs.length * 0.45, 0, 1)
    const askSpoofScore = clamp(askSpoofs.length * 0.45, 0, 1)

    // 4. Iceberg / Hidden Absorption detection (rolling touch baseline, not single-frame delta)
    this.updateTouchHistory(bestBid, bids[0]?.size ?? 0, bestAsk, asks[0]?.size ?? 0, now)
    const absorption = this.detectAbsorption(bids, asks, bestBid, bestAsk, windowTrades, now)

    // 5. Combine into clean directional pressure
    // Penalize OFI if the pushing side is actively spoofing
    const cleanOfi = this.ofiEma > 0
      ? this.ofiEma * (1 - bidSpoofScore * 0.8)
      : this.ofiEma * (1 - askSpoofScore * 0.8)

    const absTerm = absorption.direction === 'BUY'
      ? absorption.strength
      : absorption.direction === 'SELL'
        ? -absorption.strength
        : 0

    const netPressure = clamp(
      0.45 * cleanOfi + 0.35 * aggressorImbalance + 0.20 * absTerm,
      -1,
      1,
    )

    const buyOrderDetected = netPressure >= 0.30 && bidSpoofScore < 0.45 && (aggressiveBuyUsd > 0 || cleanOfi >= 0.35)
    const sellOrderDetected = netPressure <= -0.30 && askSpoofScore < 0.45 && (aggressiveSellUsd > 0 || cleanOfi <= -0.35)
    const safeToMake = bidSpoofScore < 0.45 && askSpoofScore < 0.45 && Math.abs(netPressure) < 0.75

    const reasons: string[] = []
    if (Math.abs(cleanOfi) >= 0.2) reasons.push(`OFI=${(cleanOfi * 100).toFixed(0)}%`)
    if (totalAggUsd >= 10) reasons.push(`tape=$${aggressiveBuyUsd.toFixed(0)}B/$${aggressiveSellUsd.toFixed(0)}S`)
    if (absorption.direction !== 'NONE') reasons.push(`${absorption.direction} absorption @${absorption.price?.toFixed(3)}`)
    if (bidSpoofScore >= 0.45) reasons.push(`BID spoof warning (${bidSpoofs.length})`)
    if (askSpoofScore >= 0.45) reasons.push(`ASK spoof warning (${askSpoofs.length})`)

    this.prevBook = { ...book, bids, asks, timestamp: now }

    return {
      tokenId: book.tokenId,
      timestamp: now,
      ofi: cleanOfi,
      rawOfiShares,
      aggressorImbalance,
      aggressiveBuyUsd,
      aggressiveSellUsd,
      tradeRatePerSec,
      absorption,
      recentSpoofs: [...this.spoofs],
      bidSpoofScore,
      askSpoofScore,
      netPressure,
      buyOrderDetected,
      sellOrderDetected,
      safeToMake,
      reason: reasons.length > 0 ? reasons.join(', ') : 'balanced book',
    }
  }

  private detectWallsAndSpoofs(
    bids: PriceLevel[],
    asks: PriceLevel[],
    bestBid: number,
    bestAsk: number,
    windowTrades: WsTradeEvent[],
    now: number,
  ): void {
    const activeKeys = new Set<string>()

    const inspectSide = (levels: PriceLevel[], side: 'BID' | 'ASK', touch: number) => {
      for (const l of levels) {
        if (Math.abs(l.price - touch) > this.cfg.spoofMaxDistFromTouch) continue
        const usd = l.price * l.size
        const key = this.wallKey(side, l.price)
        const existing = this.walls.get(key)

        if (usd >= this.cfg.spoofMinWallUsd) {
          activeKeys.add(key)
          if (!existing) {
            this.walls.set(key, {
              side,
              price: l.price,
              peakSize: l.size,
              lastSize: l.size,
              appearedAt: now,
              lastSeenAt: now,
            })
          } else {
            existing.peakSize = Math.max(existing.peakSize, l.size)
            existing.lastSize = l.size
            existing.lastSeenAt = now
          }
        }
      }
    }

    if (bestBid > 0) inspectSide(bids, 'BID', bestBid)
    if (bestAsk < 1) inspectSide(asks, 'ASK', bestAsk)

    // Check tracked walls that disappeared or collapsed by >=70% without matching fills
    for (const [key, wall] of this.walls.entries()) {
      const currentLevel = (wall.side === 'BID' ? bids : asks).find(l => Math.abs(l.price - wall.price) < 1e-6)
      const currSize = currentLevel?.size ?? 0

      if (currSize <= wall.peakSize * 0.30) {
        const lifetimeMs = now - wall.appearedAt
        const filledShares = windowTrades
          .filter(t => (t.localTs || t.venueTs) >= wall.appearedAt && Math.abs(t.price - wall.price) <= 0.002)
          .reduce((s, t) => s + t.size, 0)

        const missingShares = wall.peakSize - currSize
        const canceledShares = Math.max(0, missingShares - filledShares)

        if (
          lifetimeMs > 0 &&
          lifetimeMs <= this.cfg.spoofWindowMs &&
          canceledShares >= wall.peakSize * 0.65 &&
          canceledShares * wall.price >= this.cfg.spoofMinWallUsd * 0.65
        ) {
          this.spoofs.push({
            side: wall.side,
            price: wall.price,
            peakSize: wall.peakSize,
            peakUsd: wall.peakSize * wall.price,
            lifetimeMs,
            filledShares,
            detectedAt: now,
          })
        }
        this.walls.delete(key)
      } else if (!activeKeys.has(key) && now - wall.lastSeenAt > this.cfg.spoofWindowMs) {
        this.walls.delete(key)
      }
    }
  }

  private updateTouchHistory(
    bestBid: number,
    bestBidSize: number,
    bestAsk: number,
    bestAskSize: number,
    now: number,
  ): void {
    const recordTouch = (side: 'BID' | 'ASK', price: number, size: number) => {
      if (price <= 0 || price >= 1 || size <= EPS) return
      const key = this.wallKey(side, price)
      const prev = this.touchHistory.get(key)
      if (!prev || now - prev.lastSeenAt > this.cfg.flowWindowMs) {
        this.touchHistory.set(key, { price, side, peakSize: size, firstSeenAt: now, lastSeenAt: now })
      } else {
        prev.peakSize = Math.max(prev.peakSize, size)
        prev.lastSeenAt = now
      }
    }
    recordTouch('BID', bestBid, bestBidSize)
    recordTouch('ASK', bestAsk, bestAskSize)

    for (const [k, v] of this.touchHistory.entries()) {
      if (now - v.lastSeenAt > this.cfg.flowWindowMs) {
        this.touchHistory.delete(k)
      }
    }
  }

  private detectAbsorption(
    bids: PriceLevel[],
    asks: PriceLevel[],
    bestBid: number,
    bestAsk: number,
    windowTrades: WsTradeEvent[],
    now: number,
  ): AbsorptionReading {
    const empty: AbsorptionReading = {
      direction: 'NONE',
      price: null,
      aggressorVolumeUsd: 0,
      retainedRatio: 0,
      strength: 0,
    }
    if (!this.prevBook || windowTrades.length === 0) return empty

    // Bid absorption: heavy aggressive SELL prints near bestBid while bid depth stays intact/replenished
    if (bestBid > 0 && bids.length > 0) {
      const tracked = this.touchHistory.get(this.wallKey('BID', bestBid))
      const baselineSize = tracked?.peakSize ?? (this.prevBook.bids.find(b => Math.abs(b.price - bestBid) < 1e-6)?.size ?? 0)
      const sinceTs = tracked?.firstSeenAt ?? (now - this.cfg.flowWindowMs)
      const currBidAtTouch = bids[0]?.size ?? 0
      const sellsAtBid = windowTrades.filter(t => {
        const ts = t.localTs || t.venueTs
        return ts >= sinceTs && t.side === 'SELL' && t.price <= bestBid + 0.002
      })
      const sellShares = sellsAtBid.reduce((s, t) => s + t.size, 0)
      const sellUsd = sellsAtBid.reduce((s, t) => s + t.price * t.size, 0)

      if (sellUsd >= this.cfg.absorptionMinVolumeUsd && baselineSize > EPS && currBidAtTouch >= baselineSize * 0.70) {
        const absorbedRatio = sellShares / Math.max(baselineSize, 1)
        if (absorbedRatio >= 0.35) {
          return {
            direction: 'BUY',
            price: bestBid,
            aggressorVolumeUsd: sellUsd,
            retainedRatio: currBidAtTouch / baselineSize,
            strength: clamp(absorbedRatio, 0, 1),
          }
        }
      }
    }

    // Ask absorption: heavy aggressive BUY prints near bestAsk while ask depth stays intact/replenished
    if (bestAsk < 1 && asks.length > 0) {
      const tracked = this.touchHistory.get(this.wallKey('ASK', bestAsk))
      const baselineSize = tracked?.peakSize ?? (this.prevBook.asks.find(a => Math.abs(a.price - bestAsk) < 1e-6)?.size ?? 0)
      const sinceTs = tracked?.firstSeenAt ?? (now - this.cfg.flowWindowMs)
      const currAskAtTouch = asks[0]?.size ?? 0
      const buysAtAsk = windowTrades.filter(t => {
        const ts = t.localTs || t.venueTs
        return ts >= sinceTs && t.side === 'BUY' && t.price >= bestAsk - 0.002
      })
      const buyShares = buysAtAsk.reduce((s, t) => s + t.size, 0)
      const buyUsd = buysAtAsk.reduce((s, t) => s + t.price * t.size, 0)

      if (buyUsd >= this.cfg.absorptionMinVolumeUsd && baselineSize > EPS && currAskAtTouch >= baselineSize * 0.70) {
        const absorbedRatio = buyShares / Math.max(baselineSize, 1)
        if (absorbedRatio >= 0.35) {
          return {
            direction: 'SELL',
            price: bestAsk,
            aggressorVolumeUsd: buyUsd,
            retainedRatio: currAskAtTouch / baselineSize,
            strength: clamp(absorbedRatio, 0, 1),
          }
        }
      }
    }

    return empty
  }
}
