// ============================================================================
// FAIR VALUE + TRADEABILITY — the two honest numbers
// ============================================================================
// Replaces two metrics that looked informative and were not:
//
//   * `compositeImbalanceScore` — a 0.6/0.4 blend of imbalance and net flow that
//     was never calibrated against forward returns. It produced a confident
//     0-100 number with no evidence behind it.
//   * `slippagePercent` — measured against `bids[0]` / `asks[0]`. The ladder walk
//     itself is correct, but quoting a percentage against a phantom top-of-book
//     level is how the SELL column printed 75.563% at $100, $500, $1k AND $5k:
//     once any size clears the 1-lot phantom, every order averages into the same
//     next level, so the VWAP is identical at every size. The number was real
//     arithmetic about a price nobody can trade against.
//
// What replaces them:
//
//   microPrice — depth-weighted, phantom levels excluded. Weighted by the
//                OPPOSITE side's notional, because size resting on the ask is
//                what pushes the clearing price down toward the bid.
//   fairValue  — microPrice nudged inside the spread by recent signed trade flow.
//   Tradeability — achievable VWAP, fill ratio, cost measured against fairValue,
//                and round-trip cost in cents. Plus a hard `tradeable` boolean
//                with a human-readable reason, so a degenerate book reports
//                "untradeable: top-of-book notional $0.60 < $25 floor" instead of
//                a meaningless percentage.
//
// Round-trip cost is the number that actually decides whether a signal is worth
// acting on: if it costs 43c to get in and out, a 3c edge is a losing trade no
// matter how strong the signal looks.

import type { OrderBook, PriceLevel, UserTrade } from './types'

type AnyLevel = { price: number; size: number }

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/**
 * A resting level worth less than this is treated as noise, not liquidity.
 * $25 is deliberately low enough to keep genuine retail depth and high enough to
 * drop the 1-lot phantom quotes that broke the slippage column.
 */
export const PHANTOM_LEVEL_MIN_USD = Number(process.env.PHANTOM_LEVEL_MIN_USD ?? 25)

/** Levels included in depth-weighted calculations. */
export const DEPTH_LEVELS = 10

/** Half-life of the signed-flow EWMA. */
export const FLOW_HALFLIFE_MS = 60_000

/**
 * How far back a caller must read trades to reproduce `computeFlowImbalance`.
 *
 * Derived from the half-life rather than picked: past eight half-lives a trade's
 * weight is under 0.4%, and `computeFlowImbalance` drops it outright. Exported so
 * the recorder's store query and the decay cutoff cannot drift apart — a shorter
 * read would silently compute a different fair value from the same trades.
 */
export const FLOW_LOOKBACK_MS = FLOW_HALFLIFE_MS * 8

/** How far flow is allowed to move fair value, as a fraction of the half-spread. */
export const FLOW_TILT_K = 0.5

export interface Tradeability {
  /** Size requested, in USD. */
  requestedUsd: number
  /** USD actually fillable against real levels. */
  filledUsd: number
  /** filledUsd / requestedUsd, 0-1. */
  fillRatio: number
  /** Shares obtained (BUY) or sold (SELL). */
  shares: number
  /** Volume-weighted average execution price. Null when nothing is fillable. */
  vwap: number | null
  /** Cost vs fair value in CENTS. Positive = worse than fair. */
  costVsFairValueCents: number | null
  /**
   * Whether this size can be executed at all, and against liquidity worth
   * quoting a price about. When false, `reason` says why — never a number.
   */
  tradeable: boolean
  reason?: string
}

export interface FairValue {
  tokenId: string
  bestBid: number
  bestAsk: number
  /** Spread across REAL levels (phantoms excluded). */
  spread: number
  midpoint: number
  microPrice: number
  fairValue: number
  /** Signed flow imbalance in [-1, 1]; +1 = all recent notional was buying. */
  flowImbalance: number
  /** Top-10 notional imbalance in [-1, 1] over real levels. */
  imbalanceTop10: number
  bidUsd10: number
  askUsd10: number
  /** Real (non-phantom) level counts. */
  realBidLevels: number
  realAskLevels: number
  /** Phantom levels dropped, per side. */
  phantomBids: number
  phantomAsks: number
  /** Cheap fingerprint of the top levels — distinguishes a real change from a re-poll. */
  bookHash: string
}

// ---------------------------------------------------------------------------
// Level filtering
// ---------------------------------------------------------------------------

/** Drop levels whose notional is below the phantom floor, and any non-positive size/price. */
export function filterPhantomLevels<T extends AnyLevel>(levels: T[], minUsd = PHANTOM_LEVEL_MIN_USD): T[] {
  return levels.filter((l) =>
    Number.isFinite(l.price) && Number.isFinite(l.size) &&
    l.price > 0 && l.size > 0 && l.price * l.size >= minUsd)
}

function notional(levels: AnyLevel[], take = DEPTH_LEVELS): number {
  return levels.slice(0, take).reduce((s, l) => s + l.price * l.size, 0)
}

/** Order-insensitive-enough fingerprint of the visible book. */
export function bookFingerprint(bids: AnyLevel[], asks: AnyLevel[]): string {
  const part = (ls: AnyLevel[]) =>
    ls.slice(0, 5).map((l) => `${l.price.toFixed(4)}:${l.size.toFixed(2)}`).join(',')
  return `${part(bids)}|${part(asks)}`
}

// ---------------------------------------------------------------------------
// Micro price / fair value
// ---------------------------------------------------------------------------

/**
 * Depth-weighted micro price over real levels.
 *
 * Weighted by the opposite side's notional: heavy asks mean the true clearing
 * price sits nearer the bid, and vice versa. Falls back to the plain midpoint
 * when one side has no real depth.
 */
export function computeMicroPrice(realBids: AnyLevel[], realAsks: AnyLevel[]): number {
  const bestBid = realBids[0]?.price
  const bestAsk = realAsks[0]?.price
  if (bestBid == null && bestAsk == null) return 0.5
  if (bestBid == null) return bestAsk as number
  if (bestAsk == null) return bestBid

  const bidUsd = notional(realBids)
  const askUsd = notional(realAsks)
  const total = bidUsd + askUsd
  if (total <= 0) return (bestBid + bestAsk) / 2
  return (bestBid * askUsd + bestAsk * bidUsd) / total
}

/**
 * The minimum a trade has to look like for flow purposes.
 *
 * Named because two callers now supply it from different sources — the poll path
 * from live Data-API rows, the book recorder from stored rows — and fair value has
 * to mean the same thing in both, or the snapshot column mixes two definitions and
 * the track record measures the mixture rather than the signal.
 */
export interface FlowTrade { side: string; price: number; size: number; ts: number }

/**
 * EWMA of signed trade notional, in [-1, 1].
 *
 * Exponential decay by trade age (half-life `FLOW_HALFLIFE_MS`) and weighting by
 * notional, so one $10k buy outweighs fifty $5 buys — which is the whole point
 * of watching flow rather than trade count.
 */
export function computeFlowImbalance(
  trades: FlowTrade[],
  now = Date.now(),
  halfLifeMs = FLOW_HALFLIFE_MS,
): number {
  let signed = 0
  let total = 0
  for (const t of trades) {
    const n = t.price * t.size
    if (!Number.isFinite(n) || n <= 0) continue
    const age = now - t.ts
    if (age < 0 || age > halfLifeMs * 8) continue // beyond 8 half-lives the weight is ~0
    const w = Math.pow(0.5, age / halfLifeMs)
    const side = (t.side || '').toUpperCase()
    const sign = side === 'BUY' ? 1 : side === 'SELL' ? -1 : 0
    if (sign === 0) continue
    signed += sign * n * w
    total += n * w
  }
  if (total <= 0) return 0
  return Math.max(-1, Math.min(1, signed / total))
}

/** Normalize a `UserTrade` into the shape `computeFlowImbalance` expects. */
export function toFlowTrades(trades: UserTrade[]): FlowTrade[] {
  return trades.map((t) => ({
    side: t.side ?? '',
    price: t.pricePerShare,
    size: t.sharesTraded,
    ts: t.timestamp,
  }))
}

/**
 * Compute fair value for one book.
 *
 * Flow tilts the price INSIDE the spread — bounded by `[bestBid, bestAsk]` — so
 * fair value can never be a price that the book itself contradicts. On a book
 * with an 85% spread the bound is nearly vacuous, which is honest: fair value is
 * genuinely unknowable there, and `computeTradeability` is what refuses the trade.
 */
export function computeFairValue(
  book: OrderBook,
  recentTrades: UserTrade[] = [],
  now = Date.now(),
): FairValue {
  return computeFairValueFromFlow(book, toFlowTrades(recentTrades), now)
}

/**
 * Same computation, for callers whose trades are already in flow shape.
 *
 * Exists so the book recorder can price the streamed book from STORED trade rows
 * without a round trip through `UserTrade`. Both paths land here, which is the
 * point: `snapshots.fair_value` has exactly one definition no matter which writer
 * produced the row.
 */
export function computeFairValueFromFlow(
  book: OrderBook,
  flowTrades: FlowTrade[] = [],
  now = Date.now(),
): FairValue {
  const rawBids = [...(book.bids ?? [])] as PriceLevel[]
  const rawAsks = [...(book.asks ?? [])] as PriceLevel[]
  const realBids = filterPhantomLevels(rawBids)
  const realAsks = filterPhantomLevels(rawAsks)

  const bestBid = realBids[0]?.price ?? 0
  const bestAsk = realAsks[0]?.price ?? 1
  const spread = Math.max(0, bestAsk - bestBid)
  const midpoint = (bestBid + bestAsk) / 2
  const microPrice = computeMicroPrice(realBids, realAsks)

  const flowImbalance = computeFlowImbalance(flowTrades, now)
  const tilt = FLOW_TILT_K * flowImbalance * (spread / 2)
  const fairValue = realBids.length && realAsks.length
    ? Math.min(bestAsk, Math.max(bestBid, microPrice + tilt))
    : microPrice

  const bidUsd10 = notional(realBids)
  const askUsd10 = notional(realAsks)
  const denom = bidUsd10 + askUsd10

  return {
    tokenId: book.tokenId,
    bestBid,
    bestAsk,
    spread,
    midpoint,
    microPrice,
    fairValue,
    flowImbalance,
    imbalanceTop10: denom > 0 ? (bidUsd10 - askUsd10) / denom : 0,
    bidUsd10,
    askUsd10,
    realBidLevels: realBids.length,
    realAskLevels: realAsks.length,
    phantomBids: rawBids.length - realBids.length,
    phantomAsks: rawAsks.length - realAsks.length,
    bookHash: bookFingerprint(rawBids, rawAsks),
  }
}

// ---------------------------------------------------------------------------
// Tradeability
// ---------------------------------------------------------------------------

/**
 * Walk one side of the book for `sizeUsd` and report what is actually achievable.
 *
 * `side`:
 *   'BUY'  — walk asks ascending (paying up)
 *   'SELL' — walk bids descending (hitting down)
 *
 * Cost is quoted against `fairValue`, not against top-of-book, which is the
 * substantive fix. A degenerate book returns `tradeable: false` plus a reason.
 */
export function computeTradeability(
  levels: AnyLevel[],
  side: 'BUY' | 'SELL',
  sizeUsd: number,
  fairValue: number | null,
  minLevelUsd = PHANTOM_LEVEL_MIN_USD,
): Tradeability {
  const empty: Tradeability = {
    requestedUsd: sizeUsd, filledUsd: 0, fillRatio: 0, shares: 0,
    vwap: null, costVsFairValueCents: null, tradeable: false,
  }
  if (sizeUsd <= 0) return { ...empty, reason: 'size must be > 0' }

  const raw = (levels ?? []).filter((l) => l.price > 0 && l.size > 0)
  if (raw.length === 0) return { ...empty, reason: 'no resting liquidity on this side' }

  const real = filterPhantomLevels(raw, minLevelUsd)
  if (real.length === 0) {
    const topUsd = raw[0].price * raw[0].size
    return {
      ...empty,
      reason: `untradeable: top-of-book notional $${topUsd.toFixed(2)} < $${minLevelUsd} floor ` +
              `(${raw.length} phantom level${raw.length === 1 ? '' : 's'} only)`,
    }
  }

  // Defensive re-sort: BUY walks cheapest-ask first, SELL walks highest-bid first.
  const ladder = side === 'BUY'
    ? [...real].sort((a, b) => a.price - b.price)
    : [...real].sort((a, b) => b.price - a.price)

  let remaining = sizeUsd
  let shares = 0
  let cash = 0
  for (const level of ladder) {
    if (remaining <= 0) break
    const levelUsd = level.price * level.size
    if (levelUsd >= remaining) {
      shares += remaining / level.price
      cash += remaining
      remaining = 0
    } else {
      shares += level.size
      cash += levelUsd
      remaining -= levelUsd
    }
  }

  if (shares <= 0) return { ...empty, reason: 'nothing fillable at this size' }

  const filledUsd = sizeUsd - remaining
  const fillRatio = filledUsd / sizeUsd
  const vwap = cash / shares

  // BUY: paying more than fair is a cost. SELL: receiving less than fair is a cost.
  const costVsFairValueCents = fairValue != null && fairValue > 0
    ? (side === 'BUY' ? (vwap - fairValue) : (fairValue - vwap)) * 100
    : null

  let tradeable = true
  let reason: string | undefined
  if (fillRatio < 0.999) {
    tradeable = false
    reason = `only ${(fillRatio * 100).toFixed(1)}% of $${sizeUsd.toLocaleString()} is fillable ` +
             `($${filledUsd.toFixed(0)} of real depth)`
  }

  return { requestedUsd: sizeUsd, filledUsd, fillRatio, shares, vwap, costVsFairValueCents, tradeable, reason }
}

/**
 * Cost in CENTS to enter and exit `sizeUsd` immediately: ask VWAP minus bid VWAP.
 *
 * This is the hurdle every directional signal has to clear. Returns null when
 * either leg is untradeable — the honest answer for a book you cannot round-trip.
 */
export function computeRoundTripCostCents(
  book: OrderBook,
  sizeUsd: number,
  fairValue: number | null,
): { cents: number | null; buy: Tradeability; sell: Tradeability; reason?: string } {
  const buy = computeTradeability(book.asks ?? [], 'BUY', sizeUsd, fairValue)
  const sell = computeTradeability(book.bids ?? [], 'SELL', sizeUsd, fairValue)
  if (!buy.tradeable || !sell.tradeable || buy.vwap == null || sell.vwap == null) {
    return { cents: null, buy, sell, reason: buy.reason ?? sell.reason ?? 'book not round-trippable' }
  }
  return { cents: (buy.vwap - sell.vwap) * 100, buy, sell }
}
