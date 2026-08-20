// ============================================================================
// ENGINE C — DIRECTIONAL FLOW SIGNAL
// ============================================================================
// This is the engine the request was actually about: read the price graph and the
// buy/sell volume, and say when to trade.
//
// It is deliberately the LAST of the three engines to be trusted with size, and
// the reason is worth stating plainly. I searched the open-source ecosystem for a
// Polymarket bot that makes money from order-flow direction: poly-maker (1.4k*),
// polybot (934*), OctagonAI (369*), the weather bot (591*). Not one of them
// claims profit from predicting direction off the orderbook. The ones with a
// plausible edge are doing market making, structural arbitrage, or carrying an
// exogenous model. The order-flow-only projects are explicitly labelled
// entertainment.
//
// So this engine ships in a specific state: it COMPUTES and DISPLAYS a signal so
// it can be watched and calibrated against real outcomes, but its
// `expectedEdgeCents` is 0 until `FLOW_CALIBRATED=true`, and the tradeability
// gate refuses any order with no positive edge. The signal is visible; it cannot
// size. Turning it on is a deliberate act that requires measured evidence, and the
// instrument that measures it is the TRACK RECORD (`src/track-record.ts`), not
// `scripts/backtest-signal.ts` — that script predates this engine and backtests the
// older imbalance-only signal against Polymarket's price history. The track record
// grades stored signals from THIS engine against fair value one horizon later and
// buckets them by conviction, which is the only thing that can answer "what is a
// point of conviction worth in cents".
//
// What feeds the score, all from real observed data:
//   flowDelta       EWMA of signed trade notional (recent buying vs selling)
//   imbalanceTrend  book imbalance RATE OF CHANGE from the snapshot table — the
//                   "-8% -> -20% in 30s" term that was impossible before storage
//   bucketZ         z-score of the latest volume bucket's imbalance vs its own
//                   history, with a real bucket count behind it
//   whaleNet        net direction of large trades, gated on sample size
//   eventDivergence live-score-implied probability vs market price
//   illiquidity     round-trip cost, as a MULTIPLICATIVE penalty on conviction

import {
  computeFairValue,
  computeRoundTripCostCents,
  type FairValue,
} from '../fair-value'
import { detectSweep } from '../sweep-detector'
import { bucketTradesByVolume, suggestBucketSize } from '../volume-bucketed-flow'
import { getSnapshotDelta, getTradeStats, type SnapshotDelta } from '../store/db'
import { isHalted } from '../risk/gates'
import type { OrderBook, SweepEvent, UserTrade, VolumeBucket } from '../types'
import type { SignalDirection } from './hysteresis'

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function envNum(key: string, fallback: number): number {
  const raw = process.env[key]
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

/**
 * Term weights.
 *
 * These are PROVISIONAL and shape the displayed score only. They were chosen for
 * plausibility, not fitted to outcomes, which is exactly the mistake the old
 * `compositeImbalanceScore` made. They do not translate into an expected edge
 * until `FLOW_CALIBRATED=true`.
 */
export const FLOW_WEIGHTS = {
  flowDelta: envNum('FLOW_W_FLOW_DELTA', 0.30),
  imbalanceTrend: envNum('FLOW_W_IMB_TREND', 0.25),
  bucketZ: envNum('FLOW_W_BUCKET_Z', 0.15),
  whaleNet: envNum('FLOW_W_WHALE_NET', 0.15),
  eventDivergence: envNum('FLOW_W_EVENT_DIV', 0.15),
} as const

export const FLOW_CONFIG = {
  /** Set true ONLY after backtest evidence. Gates expectedEdgeCents. */
  calibrated: process.env.FLOW_CALIBRATED === 'true',
  /**
   * Cents of expected edge at score 100, measured from backtest. Stays 0 until
   * someone has actually measured it.
   */
  edgeCentsAtScore100: envNum('FLOW_EDGE_CENTS_AT_100', 0),
  /** Preferred lookback for the imbalance-trend term. */
  trendWindowMs: envNum('FLOW_TREND_WINDOW_MS', 30_000),
  /**
   * Widest lookback the trend term will fall back to.
   *
   * The preferred 30s window only holds two samples if we are actually polling
   * faster than every 15s. On a 38-market event one request takes ~35s, which left
   * the term permanently reading "not enough stored snapshots yet" — a weight of
   * 0.25 silently dead, and no way to tell that from a genuinely flat market. So the
   * window widens until it holds enough samples, and the term reports the window it
   * actually used. A trend over 4 minutes is a weaker claim than one over 30
   * seconds, but it is a real one, and saying which was measured keeps it honest.
   */
  trendWindowMaxMs: envNum('FLOW_TREND_WINDOW_MAX_MS', 300_000),
  /** Snapshots the trend term needs before it will report a direction. */
  trendMinSamples: envNum('FLOW_TREND_MIN_SAMPLES', 3),
  /** Imbalance change that saturates the trend term. */
  trendSaturation: envNum('FLOW_TREND_SATURATION', 0.15),
  /**
   * Smallest fair-value move, in probability, that can be called a trend.
   *
   * 0.005 is half a cent — five minimum ticks on a 0.001-tick market. Below this the
   * move is not worth a label whatever shape it has, because it cannot cover the
   * spread it would take to act on.
   */
  regimeMinMoveProb: envNum('FLOW_REGIME_MIN_MOVE_PROB', 0.005),
  /**
   * Directionality required for TRENDING: |net move| / distance travelled.
   *
   * 0.6 means at least 60% of the price's travel went one way. A market that ticked
   * up and back down covers distance without displacement and scores near 0.
   */
  regimeMinEfficiency: envNum('FLOW_REGIME_MIN_EFFICIENCY', 0.6),
  /** Lookback for trade stats and bucketing. */
  tradeWindowMs: envNum('FLOW_TRADE_WINDOW_MS', 30 * 60_000),
  /** Notional z-score threshold above which a trade counts as a whale. */
  whaleZThreshold: envNum('FLOW_WHALE_Z', 2),
  /** A sweep within this window puts the market in the EVENT regime. */
  sweepRecencyMs: envNum('FLOW_SWEEP_RECENCY_MS', 30_000),
  /** Round-trip cents that fully cancels conviction. */
  illiquiditySaturationCents: envNum('FLOW_ILLIQUIDITY_SATURATION_CENTS', 10),
  /** Reference size used for cost measurement. */
  probeSizeUsd: envNum('FLOW_PROBE_SIZE_USD', 500),
  /**
   * Minimum notional per volume bucket before the bucket z-score is trusted.
   *
   * `suggestBucketSize` targets ~40 buckets but floors at $50, so a thin market
   * produces plenty of buckets that each hold two or three trades. The count then
   * clears a "21 buckets" check while the z-score is measuring nothing but which
   * side happened to land last. This floor is the same $10k window notional the
   * risk layer requires, expressed per bucket ($10,000 / 40).
   */
  minBucketNotionalUsd: envNum('FLOW_MIN_BUCKET_NOTIONAL_USD', 250),
  /** Buckets of history required behind the latest one. */
  minBuckets: envNum('FLOW_MIN_BUCKETS', 21),
  /** |raw| below this is FLAT rather than a weak direction. */
  flatEpsilon: envNum('FLOW_FLAT_EPSILON', 0.02),
  /**
   * Floor on the divisor when renormalizing by available weight.
   *
   * Renormalization exists so a missing live-score feed does not halve an
   * otherwise strong signal. Taken literally it also means ONE available term at
   * full strength scores 100, which is worse than the problem it solves. This
   * floor caps that: with only flowDelta live (weight 0.30) the best achievable
   * raw is 0.30/0.5 = 0.6, which sits below the 70 enter threshold, so a lone
   * input cannot fire a signal by itself.
   */
  minAvailableWeight: envNum('FLOW_MIN_AVAILABLE_WEIGHT', 0.5),
} as const

export type Regime = 'QUIET' | 'TRENDING' | 'EVENT' | 'REDUCE_ONLY' | 'HALTED'

export interface SignalTerm {
  name: string
  /** Normalized contribution in [-1, 1]. Positive favours BUY. */
  value: number
  weight: number
  /** Weighted contribution, value * weight. */
  contribution: number
  /** Whether real data backed this term. */
  available: boolean
  detail: string
}

export interface FlowEngineSignal {
  tokenId: string
  timestamp: number
  direction: SignalDirection
  /** Unsigned conviction, 0-100. */
  score: number
  /** Signed pre-penalty composite in [-1, 1]. */
  raw: number
  terms: SignalTerm[]
  /** Terms with real data behind them, out of `terms.length`. */
  termsAvailable: number
  /** Summed weight of available terms — the honest confidence in the composite. */
  availableWeight: number
  regime: Regime
  /** Multiplicative conviction penalty from round-trip cost, 0-1. */
  illiquidityPenalty: number
  roundTripCostCents: number | null
  tradeabilityReason?: string
  fairValue: FairValue
  /** Volume buckets behind the z-score — the honest sample count. */
  bucketCount: number
  imbalanceZScore: number
  recentSweep: SweepEvent | null
  tradeCount: number
  windowNotionalUsd: number
  snapshotCount: number
  /**
   * Span the trend term actually measured over, ms; null when it had no snapshots.
   *
   * Reported because it is not fixed: the window widens until it holds enough
   * samples, so "imbalance fell 12%" means something different at 30s than at 280s.
   */
  trendWindowUsedMs: number | null
  /** True when the preferred window was too narrow to fill and had to be widened. */
  trendWindowWidened: boolean
  /** 0 unless FLOW_CALIBRATED — what the tradeability gate spends. */
  expectedEdgeCents: number
  /** Present when the engine is knowingly running uncalibrated. */
  calibrationWarning?: string
}

export interface FlowEngineInput {
  book: OrderBook
  /** Deduped trades for THIS token only. */
  trades: UserTrade[]
  /** Snapshot of the book before the newest trade, for sweep detection. */
  bookBeforeLastTrade?: OrderBook | null
  /** Score-implied probability from a live event feed, 0-1. */
  eventImpliedProb?: number | null
  now?: number
}

// ---------------------------------------------------------------------------
// Term helpers
// ---------------------------------------------------------------------------

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

/**
 * z-score of the most recent bucket's imbalance against the distribution of the
 * buckets before it.
 *
 * Returns 0 with fewer than 20 prior buckets. That floor is the fix for the
 * reported 8.0-sigma reading: a z-score computed against 4 observations is not a
 * measurement, and the old code had no floor at all.
 */
export function computeImbalanceZScore(buckets: VolumeBucket[], minHistory = 20): number {
  if (buckets.length < minHistory + 1) return 0
  const history = buckets.slice(0, -1).map((b) => b.imbalance).filter(Number.isFinite)
  const latest = buckets[buckets.length - 1].imbalance
  if (history.length < minHistory || !Number.isFinite(latest)) return 0

  const mean = history.reduce((a, b) => a + b, 0) / history.length
  const variance = history.reduce((acc, v) => acc + (v - mean) ** 2, 0) / history.length
  const sd = Math.sqrt(variance)
  if (sd < 1e-9) return 0
  return (latest - mean) / sd
}

/**
 * Net direction of outsized trades, weighted by notional, in [-1, 1].
 *
 * Requires `minTrades` observations before returning anything. Without that floor
 * a market with 100 lifetime trades yields a confident whale reading from a
 * handful of samples.
 */
export function computeWhaleNetDirection(
  trades: UserTrade[],
  zThreshold = FLOW_CONFIG.whaleZThreshold,
  minTrades = 200,
): { value: number; whaleCount: number; available: boolean } {
  if (trades.length < minTrades) return { value: 0, whaleCount: 0, available: false }

  const notionals = trades.map((t) => t.sharesTraded * t.pricePerShare).filter((n) => Number.isFinite(n) && n > 0)
  if (notionals.length < minTrades) return { value: 0, whaleCount: 0, available: false }

  const mean = notionals.reduce((a, b) => a + b, 0) / notionals.length
  const sd = Math.sqrt(notionals.reduce((acc, v) => acc + (v - mean) ** 2, 0) / notionals.length)
  if (sd < 1e-9) return { value: 0, whaleCount: 0, available: false }

  let signed = 0
  let total = 0
  let whaleCount = 0
  for (const t of trades) {
    const n = t.sharesTraded * t.pricePerShare
    if (!Number.isFinite(n) || n <= 0) continue
    if ((n - mean) / sd < zThreshold) continue
    whaleCount++
    const side = (t.side ?? '').toUpperCase()
    const sign = side === 'BUY' ? 1 : side === 'SELL' ? -1 : 0
    signed += sign * n
    total += n
  }
  if (total <= 0) return { value: 0, whaleCount, available: whaleCount > 0 }
  return { value: clamp(signed / total, -1, 1), whaleCount, available: true }
}

/** Most recent sweep within the recency window, or null. */
function findRecentSweep(
  trades: UserTrade[],
  bookBefore: OrderBook | null | undefined,
  now: number,
): SweepEvent | null {
  if (!bookBefore) return null
  const recent = trades
    .filter((t) => now - t.timestamp <= FLOW_CONFIG.sweepRecencyMs)
    .sort((a, b) => b.timestamp - a.timestamp)
  for (const t of recent) {
    const sweep = detectSweep(t, bookBefore)
    if (sweep) return sweep
  }
  return null
}

/**
 * The imbalance trend, over the narrowest stored window that actually holds enough
 * samples to be a trend.
 *
 * A fixed 30s lookback sounds right and is wrong in practice. It only fills if we
 * poll faster than every 15s, and one request over a 38-market event takes ~35s. So
 * on exactly the busy events that matter the term read "not enough stored snapshots
 * yet" forever: a 0.25 weight — the second-largest — silently absent, and no way to
 * distinguish that from a genuinely flat book. Storage had 7 snapshots per token
 * spanning 274s the whole time; the window was the only thing too narrow to see them.
 *
 * Two honesty rules apply to the widened result:
 *
 *   1. A move measured over 300s is a weaker claim than the same move over 30s, so
 *      it is DE-RATED to a per-preferred-window rate. 15% over 300s becomes 1.5%
 *      per 30s, and the saturation constant keeps meaning what it meant.
 *   2. That scaling never runs the other way. Two snapshots 200ms apart would
 *      otherwise extrapolate a 5% blip into 750%/30s, so a window narrower than the
 *      preferred one is used as-is. Attenuate long windows, never amplify short ones.
 */
export function computeTrendWindow(
  tokenId: string,
  read: (tokenId: string, lookbackMs: number) => SnapshotDelta | null = getSnapshotDelta,
): { delta: SnapshotDelta | null; widened: boolean; normalizedChange: number } {
  const preferred = FLOW_CONFIG.trendWindowMs
  const max = Math.max(preferred, FLOW_CONFIG.trendWindowMaxMs)
  const need = Math.max(2, FLOW_CONFIG.trendMinSamples)

  let best: SnapshotDelta | null = null
  let widened = false
  // Doubling rather than a fine sweep: each attempt is an indexed query, and the
  // point is to find *a* usable window quickly, not the optimal one.
  for (let lookback = preferred; ; lookback *= 2) {
    const capped = Math.min(lookback, max)
    const delta = read(tokenId, capped)
    if (delta) {
      best = delta
      widened = capped > preferred
      if (delta.samples >= need) break
    }
    if (capped >= max) break
  }

  if (!best) return { delta: null, widened: false, normalizedChange: 0 }

  // `windowMs` is the span between the oldest and newest row actually returned, not
  // the lookback asked for — so this de-rates by what was measured, not by what was
  // requested.
  const scale = best.windowMs > preferred ? preferred / best.windowMs : 1
  return { delta: best, widened, normalizedChange: best.imbalanceChange * scale }
}

/**
 * Which regime the market is in.
 *
 * The TRENDING test used to be `|fairValueChange| > 2 * fairValueStdDev`, which is
 * not a test at all. For any monotone series the net change is ~3.5x the population
 * std-dev regardless of magnitude, so the condition is satisfied by construction the
 * moment a price drifts in one direction — a book that crept a single tick over ten
 * minutes with zero trades was labelled TRENDING. Probed live: markets showing
 * `imbalance -88% -> -88%` and 0 trades in 30 minutes, badged TRENDING.
 *
 * Two independent conditions now have to hold, and each rules out a different way
 * of being wrong:
 *
 *   SIZE   the net move clears an absolute floor, so a sub-tick wobble is never a
 *          trend no matter how clean it looks.
 *   SHAPE  the move is DIRECTIONAL — net displacement over distance travelled
 *          (Kaufman efficiency). 1.0 is a straight line, ~0 is a price that
 *          round-trips back to where it started. Std-dev cannot see the difference.
 */
function classifyRegime(
  delta: SnapshotDelta | null,
  sweep: SweepEvent | null,
  minSnapshots: number,
): Regime {
  const halted = isHalted()
  if (halted) return 'HALTED'
  if (sweep) return 'EVENT'
  if (!delta || delta.samples < minSnapshots) return 'QUIET'

  const move = Math.abs(delta.fairValueChange)
  if (move < FLOW_CONFIG.regimeMinMoveProb) return 'QUIET'
  // A flat path travels no distance, so there is no direction to measure.
  if (delta.fairValuePathLength < 1e-9) return 'QUIET'
  const efficiency = move / delta.fairValuePathLength
  return efficiency >= FLOW_CONFIG.regimeMinEfficiency ? 'TRENDING' : 'QUIET'
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

/**
 * Compute the directional flow signal for one token.
 *
 * Pure with respect to the caller: it reads persisted history via the store but
 * writes nothing and places no orders. The caller runs `evaluateGates` and
 * decides.
 */
export function computeFlowSignal(input: FlowEngineInput): FlowEngineSignal {
  const now = input.now ?? Date.now()
  const { book, trades } = input
  const tokenId = book.tokenId

  const fairValue = computeFairValue(book, trades, now)
  const rt = computeRoundTripCostCents(book, FLOW_CONFIG.probeSizeUsd, fairValue.fairValue)

  const stats = getTradeStats(tokenId, FLOW_CONFIG.tradeWindowMs)
  const trend = computeTrendWindow(tokenId)
  const delta = trend.delta
  const snapshotCount = delta?.samples ?? 0

  const bucketSize = suggestBucketSize(trades)
  const buckets = trades.length > 0 ? bucketTradesByVolume(trades, bucketSize) : []
  const imbalanceZScore = computeImbalanceZScore(buckets, FLOW_CONFIG.minBuckets - 1)
  const bucketsUsable =
    buckets.length >= FLOW_CONFIG.minBuckets && bucketSize >= FLOW_CONFIG.minBucketNotionalUsd
  const sweep = findRecentSweep(trades, input.bookBeforeLastTrade, now)

  // --- Terms -------------------------------------------------------------
  const terms: SignalTerm[] = []

  const pushTerm = (
    name: keyof typeof FLOW_WEIGHTS,
    value: number,
    available: boolean,
    detail: string,
  ) => {
    const weight = FLOW_WEIGHTS[name]
    const v = available ? clamp(value, -1, 1) : 0
    terms.push({ name, value: v, weight, contribution: v * weight, available, detail })
  }

  pushTerm(
    'flowDelta',
    fairValue.flowImbalance,
    trades.length > 0,
    trades.length > 0
      ? `EWMA signed flow ${(fairValue.flowImbalance * 100).toFixed(0)}% over ${trades.length} trades`
      : 'no trades in window',
  )

  // A single pair of snapshots is a difference, not a trend. Below the sample floor
  // the term is reported UNAVAILABLE with the count, rather than contributing a
  // direction that two rows cannot support.
  const trendUsable = delta != null && delta.samples >= Math.max(2, FLOW_CONFIG.trendMinSamples)
  const trendValue = trend.normalizedChange / FLOW_CONFIG.trendSaturation
  pushTerm(
    'imbalanceTrend',
    trendValue,
    trendUsable,
    !delta
      ? 'no stored snapshots for this token yet'
      : !trendUsable
        ? `only ${delta.samples} snapshots in the last ${(FLOW_CONFIG.trendWindowMaxMs / 1000).toFixed(0)}s — ` +
          `need ${Math.max(2, FLOW_CONFIG.trendMinSamples)} before a change is a trend`
        : `imbalance ${(delta.oldest.imbTop10 * 100).toFixed(0)}% -> ${(delta.newest.imbTop10 * 100).toFixed(0)}% ` +
          `over ${(delta.windowMs / 1000).toFixed(0)}s (${delta.samples} snapshots)` +
          (trend.widened
            ? `, de-rated to ${(trend.normalizedChange * 100).toFixed(1)}% per ${(FLOW_CONFIG.trendWindowMs / 1000).toFixed(0)}s ` +
              'because the window had to widen past the preferred one to fill'
            : ''),
  )

  pushTerm(
    'bucketZ',
    imbalanceZScore / 3,
    bucketsUsable,
    bucketsUsable
      ? `bucket imbalance z=${imbalanceZScore.toFixed(2)} over ${buckets.length} buckets ($${Math.round(bucketSize)} each)`
      : buckets.length < FLOW_CONFIG.minBuckets
        ? `only ${buckets.length} volume buckets — need ${FLOW_CONFIG.minBuckets} before a z-score means anything`
        : `buckets are only $${Math.round(bucketSize)} each — below the $${FLOW_CONFIG.minBucketNotionalUsd} floor, ` +
          'so the z-score would be measuring noise rather than flow',
  )

  const whale = computeWhaleNetDirection(trades)
  pushTerm(
    'whaleNet',
    whale.value,
    whale.available,
    whale.available
      ? `${whale.whaleCount} outsized trades, net ${(whale.value * 100).toFixed(0)}% ${whale.value >= 0 ? 'buy' : 'sell'}`
      : `sample too small for whale z-scores (${trades.length} trades)`,
  )

  const divergence = input.eventImpliedProb != null
    ? (input.eventImpliedProb - fairValue.fairValue) / 0.10
    : 0
  pushTerm(
    'eventDivergence',
    divergence,
    input.eventImpliedProb != null,
    input.eventImpliedProb != null
      ? `live event implies ${(input.eventImpliedProb * 100).toFixed(1)}% vs market ${(fairValue.fairValue * 100).toFixed(1)}%`
      : 'no live event state for this market',
  )

  // --- Composite ---------------------------------------------------------
  // Renormalize by the weight of AVAILABLE terms only, so a missing live-score
  // feed does not silently halve the score of an otherwise strong signal — but
  // never divide by less than `minAvailableWeight`, so a single live input cannot
  // reach a firing score on its own.
  const availableWeight = terms.filter((t) => t.available).reduce((s, t) => s + t.weight, 0)
  const divisor = Math.max(availableWeight, FLOW_CONFIG.minAvailableWeight)
  const rawSum = terms.reduce((s, t) => s + t.contribution, 0)
  const raw = availableWeight > 0 ? clamp(rawSum / divisor, -1, 1) : 0

  const illiquidityPenalty = rt.cents == null
    ? 1 // not round-trippable: conviction is worthless here
    : clamp(rt.cents / FLOW_CONFIG.illiquiditySaturationCents, 0, 1)

  const score = clamp(Math.abs(raw) * (1 - illiquidityPenalty) * 100, 0, 100)
  const direction: SignalDirection =
    Math.abs(raw) < FLOW_CONFIG.flatEpsilon ? 'FLAT' : raw > 0 ? 'BUY' : 'SELL'

  const regime = classifyRegime(delta, sweep, 5)

  // --- Expected edge -----------------------------------------------------
  // The gate that stands between this signal and a real order. Zero until the
  // backtest has produced a measured edge, which makes every flow order fail the
  // tradeability gate by construction.
  const expectedEdgeCents = FLOW_CONFIG.calibrated
    ? (score / 100) * FLOW_CONFIG.edgeCentsAtScore100
    : 0

  return {
    tokenId,
    timestamp: now,
    direction,
    score,
    raw,
    terms,
    termsAvailable: terms.filter((t) => t.available).length,
    availableWeight,
    regime,
    illiquidityPenalty,
    roundTripCostCents: rt.cents,
    tradeabilityReason: rt.reason,
    fairValue,
    bucketCount: buckets.length,
    // Reported as 0 when the buckets are not usable, so the panel never shows a
    // z-score the engine itself refused to act on.
    imbalanceZScore: bucketsUsable ? imbalanceZScore : 0,
    recentSweep: sweep,
    // Windowed count, NOT max(windowed, tape length). This used to take the larger
    // of the two, which let a 3-hour-old tape supply the trade count while
    // `windowNotionalUsd` described only the last 30 minutes — so the sample-size
    // gate compared a count against a notional from a different window and could be
    // talked into passing by stale history. Both numbers now describe one window.
    tradeCount: stats.count,
    windowNotionalUsd: stats.notionalUsd,
    snapshotCount,
    trendWindowUsedMs: delta?.windowMs ?? null,
    trendWindowWidened: trend.widened,
    expectedEdgeCents,
    calibrationWarning: FLOW_CONFIG.calibrated
      ? undefined
      : 'UNCALIBRATED — signal is display-only. Calibrate from the track record ' +
        '(/api/signals/track-record): it grades every stored signal against fair value one ' +
        'horizon later and buckets the result by conviction. Set FLOW_EDGE_CENTS_AT_100 from the ' +
        'top bucket\'s mean edge, and FLOW_CALIBRATED=true only once that bucket is ' +
        'distinguishable from a lower one. scripts/backtest-signal.ts does NOT measure this — it ' +
        'backtests the older imbalance-only signal against price history.',
  }
}
