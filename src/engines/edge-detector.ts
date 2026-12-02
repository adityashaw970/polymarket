// ============================================================================
// EDGE DETECTOR — QUANT MICROSTRUCTURE & EXECUTION ALPHA ENGINE
// ============================================================================
// Pure, synchronous microstructure & alternate-data alpha engine that turns
// raw L2 orderbook state, historical book snapshots, trade tape, and optional
// complementary-token pricing into:
//   - 8 non-redundant, spoof-filtered directional factors in [-1, 1]
//   - Logit-space Quant Lead fair probability (driving the Violet Line)
//   - Exact Execution Decision: TAKER_BUY / TAKER_SELL / MAKER_BUY / MAKER_SELL / HOLD,
//     cheaper route (DIRECT vs COMPLEMENT), target limit price, net edge after
//     fees, and depth-capped Quarter-Kelly size.
//   - Unsigned VPIN adverse-selection regime & actionable microstructure alerts.
//
// Zero I/O, deterministic, safe for server APIs and unit tests.
// ============================================================================

import type { OrderBook, OrderBookSnapshot, SweepEvent, UserTrade } from '../types'
import { computeFairValue, computeRoundTripCostCents, type FairValue } from '../fair-value'
import { detectSweep } from '../sweep-detector'
import type { MarketFriction } from './fees'
import type { MarkoutSummary } from './markouts'
import type { TruthEstimate } from './truth-engine'
import {
  computeMultiLevelOFI,
  BookMicrostructureTracker,
  type AbsorptionReading,
} from './orderbook-microstructure'
import {
  clamp,
  computeDistanceWeightedPressure,
  computeHawkesAndClusters,
  computeKyleLambdaAndAbsorption,
  computeQuantLeadProjection,
  computeVsipAndVpin,
  evaluateExecutionDecision,
  mergeComplementBook,
  type ExecutionDecision,
  type MetaOrderCluster,
  type QuantLeadResult,
  type VpinRegime,
} from './quant-alpha'

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

/** Identifier for each of the 8 microstructure / alternate-data signals. */
export type EdgeSignalName =
  | 'vpin'
  | 'bookPressureGradient'
  | 'tradeArrivalIntensity'
  | 'sweepMomentum'
  | 'whaleAccumulation'
  | 'imbalancePersistence'
  | 'priceVolumeDivergence'
  | 'crossTokenCorrelation'

/** Net directional verdict emitted by the edge detector. */
export type EdgeDirection = 'BUY' | 'SELL' | 'HOLD'

/** Urgency classification governing how quickly an edge should be acted upon. */
export type EdgeTiming = 'IMMEDIATE' | 'URGENT' | 'WATCH' | 'HOLD'

/** Alert category emitted on extreme or compounding microstructure conditions. */
export type EdgeAlertType =
  | 'HIGH_CONVICTION_TIMING'
  | 'WHALE_ACCUMULATION'
  | 'VPIN_SPIKE'
  | 'SWEEP_CONTINUATION'
  | 'SPOOF_TRAP'
  | 'ICEBERG_ABSORPTION'

/** Alert severity level. */
export type EdgeAlertSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM'

/** Snapshot type accepted for historical book gradient, OFI, and sweeps. */
export type BookSnapshotLike = OrderBook | OrderBookSnapshot

export interface EdgeSignalTerm {
  name: EdgeSignalName
  label: string
  value: number
  weight: number
  contribution: number
  available: boolean
  detail: string
}

export interface EdgeAlert {
  type: EdgeAlertType
  severity: EdgeAlertSeverity
  direction: 'BUY' | 'SELL' | 'NEUTRAL'
  message: string
  timestamp: number
  metrics?: Record<string, number | string>
}

export interface EdgeDetectorConfig {
  weights?: Partial<Record<EdgeSignalName, number>>
  minAvailableWeight?: number
  vpinBuckets?: number
  bucketSizeUsd?: number
  whaleMinNotionalUsd?: number
  imbalanceThreshold?: number
  imbalanceDecayMs?: number
  sweepContinuationWindowMs?: number
  sweepRecencyMs?: number
  probeSizeUsd?: number
  illiquiditySaturationCents?: number
  flatEpsilon?: number
  bankrollUsd?: number
  maxTradeUsd?: number
}

export interface EdgeDetectorInput {
  book: OrderBook
  trades: UserTrade[]
  previousBooks?: BookSnapshotLike[]
  bookBeforeLastTrade?: OrderBook | null
  complementBook?: OrderBook | null
  complementPrice?: number | null
  /** Optional exogenous model probability (e.g. live esports/sports score model). */
  exogenousProb?: number | null
  /** Live market mechanical friction (dynamic fee rate, tick size, in-play order delay, min shares). */
  friction?: Partial<MarketFriction>
  /** Latest executed trade price (used for Polymarket's >10c spread displayed-price rule). */
  lastTradePrice?: number | null
  /** Realized trade markouts (replaces saturated raw VPIN when available). */
  markoutSummary?: MarkoutSummary | null
  /** Optional unified logit-Kalman TruthEstimate (overrides QuantLead fair when supplied). */
  truthEstimate?: TruthEstimate | null
  now?: number
  config?: EdgeDetectorConfig
}

export interface EdgeDetectorResult {
  tokenId: string
  timestamp: number
  direction: EdgeDirection
  conviction: number
  rawComposite: number
  timing: EdgeTiming
  terms: EdgeSignalTerm[]
  termsAvailable: number
  availableWeight: number
  illiquidityPenalty: number
  roundTripCostCents: number | null
  tradeabilityReason?: string
  fairValue: FairValue
  /** Unsigned VPIN toxicity in [0, 1] — adverse selection risk, NOT direction. */
  vpin: number
  vpinRegime: VpinRegime
  recentSweep: SweepEvent | null
  sweepContinuationCount: number
  whaleCount: number
  whaleNetUsd: number
  whaleTotalUsd: number
  metaOrders: MetaOrderCluster[]
  bidSpoofScore: number
  askSpoofScore: number
  absorption: AbsorptionReading
  /** Logit-space quant lead fair probability (drives Violet prediction curve). */
  quantLead: QuantLeadResult
  /** Exact actionable execution decision (TAKER/MAKER/HOLD, price, route, Kelly size). */
  execution: ExecutionDecision
  alerts: EdgeAlert[]
}

// ---------------------------------------------------------------------------
// Defaults & Helpers
// ---------------------------------------------------------------------------

/** Quant-calibrated weights summing to 1.0 across the 8 non-redundant terms. */
export const EDGE_WEIGHTS: Record<EdgeSignalName, number> = {
  vpin: 0.14,                 // VSIP recency-weighted volume-bucketed informed flow
  bookPressureGradient: 0.18, // Spoof-filtered Cont-Kukanov-Stoikov L1-L5 OFI + depth gradient
  tradeArrivalIntensity: 0.14,// Hawkes sqrt(USD) burst arrival acceleration
  sweepMomentum: 0.14,        // Book sweep + continuation vs vacuum exhaustion
  whaleAccumulation: 0.14,    // MAD outlier prints + 5s split-order meta-clusters
  imbalancePersistence: 0.10, // Complement-merged exponential distance-decayed book pressure
  priceVolumeDivergence: 0.10,// Kyle's lambda price impact + hidden iceberg absorption
  crossTokenCorrelation: 0.06,// Complement routing advantage & parity residual
}

export const EDGE_DEFAULT_CONFIG = {
  minAvailableWeight: 0.45,
  vpinBuckets: 12,
  whaleMinNotionalUsd: 250,
  imbalanceThreshold: 0.2,
  imbalanceDecayMs: 60_000,
  sweepContinuationWindowMs: 10_000,
  sweepRecencyMs: 60_000,
  probeSizeUsd: 100,
  illiquiditySaturationCents: 10,
  flatEpsilon: 0.04,
  bankrollUsd: 250,
  maxTradeUsd: 50,
} as const

interface NormalizedBookMetrics {
  timestamp: number
  bidDepthUsd: number
  askDepthUsd: number
  imbalance: number
  orderBook: OrderBook | null
}

function isOrderBook(snap: BookSnapshotLike): snap is OrderBook {
  return Array.isArray((snap as OrderBook).bids) && Array.isArray((snap as OrderBook).asks)
}

function extractBookMetrics(snap: BookSnapshotLike): NormalizedBookMetrics {
  if (isOrderBook(snap)) {
    let bidUsd = 0
    for (let i = 0; i < snap.bids.length; i++) {
      const l = snap.bids[i]
      if (l.price > 0 && l.size > 0) bidUsd += l.price * l.size
    }
    let askUsd = 0
    for (let i = 0; i < snap.asks.length; i++) {
      const l = snap.asks[i]
      if (l.price > 0 && l.size > 0) askUsd += l.price * l.size
    }
    const total = bidUsd + askUsd
    const imbalance =
      typeof (snap as OrderBookSnapshot).imbalance === 'number' &&
      Number.isFinite((snap as OrderBookSnapshot).imbalance)
        ? clamp((snap as OrderBookSnapshot).imbalance, -1, 1)
        : total > 0
          ? (bidUsd - askUsd) / total
          : 0
    return { timestamp: snap.timestamp, bidDepthUsd: bidUsd, askDepthUsd: askUsd, imbalance, orderBook: snap }
  }

  const mid = Number.isFinite(snap.midpoint) && snap.midpoint > 0 ? snap.midpoint : 0.5
  const bidUsd = Math.max(0, snap.totalBidSize) * mid
  const askUsd = Math.max(0, snap.totalAskSize) * mid
  const total = bidUsd + askUsd
  const imbalance = Number.isFinite(snap.imbalance)
    ? clamp(snap.imbalance, -1, 1)
    : total > 0
      ? (bidUsd - askUsd) / total
      : 0

  return { timestamp: snap.timestamp, bidDepthUsd: bidUsd, askDepthUsd: askUsd, imbalance, orderBook: null }
}

function sortChronologicalTrades(trades: UserTrade[]): UserTrade[] {
  for (let i = 1; i < trades.length; i++) {
    if (trades[i].timestamp < trades[i - 1].timestamp) {
      return [...trades].sort((a, b) => a.timestamp - b.timestamp)
    }
  }
  return trades
}

function buildSortedBookTimeline(
  previousBooks: BookSnapshotLike[] | undefined,
  currentBook: OrderBook,
): NormalizedBookMetrics[] {
  const list: NormalizedBookMetrics[] = []
  if (previousBooks && previousBooks.length > 0) {
    for (let i = 0; i < previousBooks.length; i++) {
      const m = extractBookMetrics(previousBooks[i])
      if (Number.isFinite(m.timestamp)) list.push(m)
    }
  }
  list.push(extractBookMetrics(currentBook))
  for (let i = 1; i < list.length; i++) {
    if (list[i].timestamp < list[i - 1].timestamp) {
      list.sort((a, b) => a.timestamp - b.timestamp)
      break
    }
  }
  return list
}

function median(values: number[]): number {
  if (values.length === 0) return 0
  const s = [...values].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

// ---------------------------------------------------------------------------
// Signal Helpers
// ---------------------------------------------------------------------------

/**
 * Multi-level OFI + Depth Gradient across L2 snapshots (falls back to snapshot
 * depth gradient when L2 history is unavailable), penalized by spoof score.
 */
function computeOfiAndGradient(
  timeline: NormalizedBookMetrics[],
  sortedTrades: UserTrade[],
  currentBook: OrderBook,
): {
  value: number
  ofi: number
  netRatePerSec: number
  pairs: number
  bidSpoofScore: number
  askSpoofScore: number
  cancelSkew: number
  absorption: AbsorptionReading
  available: boolean
} {
  const l2Snaps = timeline.map((m) => m.orderBook).filter((b): b is OrderBook => b !== null)
  const tracker = new BookMicrostructureTracker({ flowWindowMs: 20_000 })
  let lastReading = null
  for (let i = 0; i < l2Snaps.length; i++) {
    const ob = l2Snaps[i]
    const wsTrades = sortedTrades
      .filter((t) => t.timestamp <= ob.timestamp && t.timestamp >= ob.timestamp - 20_000)
      .map((t) => ({
        tokenId: currentBook.tokenId,
        side: t.side,
        price: t.pricePerShare,
        size: t.sharesTraded,
        feeRateBps: 0,
        venueTs: t.timestamp,
        localTs: t.timestamp,
      }))
    lastReading = tracker.update(ob, wsTrades, ob.timestamp)
  }

  // Also compute CKS OFI directly on last two L2 snapshots + snapshot depth gradient
  let cksOfi = lastReading?.ofi ?? 0
  if (l2Snaps.length >= 2) {
    const prevOb = l2Snaps[l2Snaps.length - 2]
    const currOb = l2Snaps[l2Snaps.length - 1]
    const cks = computeMultiLevelOFI(prevOb, currOb, 5)
    cksOfi = 0.65 * cks.normalizedOfi + 0.35 * cksOfi
  }

  let pairs = 0
  let weightedGradSum = 0
  let weightSum = 0
  const endTs = timeline[timeline.length - 1]?.timestamp ?? 0

  for (let i = 1; i < timeline.length; i++) {
    const prev = timeline[i - 1]
    const curr = timeline[i]
    const dtSec = (curr.timestamp - prev.timestamp) / 1000
    if (dtSec <= 0) continue

    const dBidRate = (curr.bidDepthUsd - prev.bidDepthUsd) / (Math.max(prev.bidDepthUsd, 1) * dtSec)
    const dAskRate = (curr.askDepthUsd - prev.askDepthUsd) / (Math.max(prev.askDepthUsd, 1) * dtSec)
    const netRate = dBidRate - dAskRate
    const ageMs = Math.max(0, endTs - curr.timestamp)
    const w = Math.exp(-ageMs / 60_000)
    weightedGradSum += netRate * w
    weightSum += w
    pairs++
  }

  const avgNetRate = weightSum > 0 ? weightedGradSum / weightSum : 0
  const gradNorm = clamp(Math.tanh(avgNetRate / 0.025), -1, 1)

  const bidSpoof = lastReading?.bidSpoofScore ?? 0
  const askSpoof = lastReading?.askSpoofScore ?? 0

  let combined = l2Snaps.length >= 2 ? 0.65 * cksOfi + 0.35 * gradNorm : gradNorm
  if (combined > 0) combined *= 1 - bidSpoof * 0.75
  else if (combined < 0) combined *= 1 - askSpoof * 0.75

  // Estimate quote cancel skew from depth rate asymmetry when no trades occurred
  const cancelSkew = clamp(gradNorm * 0.6 + cksOfi * 0.4, -1, 1)

  return {
    value: clamp(combined, -1, 1),
    ofi: cksOfi,
    netRatePerSec: avgNetRate,
    pairs,
    bidSpoofScore: bidSpoof,
    askSpoofScore: askSpoof,
    cancelSkew,
    absorption: lastReading?.absorption ?? {
      direction: 'NONE',
      price: null,
      aggressorVolumeUsd: 0,
      retainedRatio: 0,
      strength: 0,
    },
    available: timeline.length >= 2 && (pairs > 0 || l2Snaps.length >= 2),
  }
}

function computeSweepMomentum(
  sortedTrades: UserTrade[],
  timeline: NormalizedBookMetrics[],
  bookBeforeLastTrade: OrderBook | null | undefined,
  now: number,
  recencyMs: number,
  continuationWindowMs: number,
): {
  value: number
  recentSweep: SweepEvent | null
  continuationCount: number
  opposingCount: number
  available: boolean
} {
  const priorBooks: OrderBook[] = []
  for (let i = 0; i < timeline.length - 1; i++) {
    const ob = timeline[i].orderBook
    if (ob) priorBooks.push(ob)
  }
  if (bookBeforeLastTrade) {
    priorBooks.push(bookBeforeLastTrade)
    priorBooks.sort((a, b) => a.timestamp - b.timestamp)
  }

  if (priorBooks.length === 0) {
    return { value: 0, recentSweep: null, continuationCount: 0, opposingCount: 0, available: false }
  }

  const canDetectAgainst = (trade: UserTrade, ob: OrderBook): boolean => {
    const levels = trade.side === 'BUY' ? ob.asks : ob.bids
    return levels.length > 0 && levels[0].price > 0
  }

  let bPtr = 0
  let latestSweep: SweepEvent | null = null
  let sweepTradeIdx = -1
  let lastSweptBook: OrderBook | null = null

  for (let i = 0; i < sortedTrades.length; i++) {
    const t = sortedTrades[i]
    if (now - t.timestamp > recencyMs || t.timestamp > now) continue
    while (bPtr + 1 < priorBooks.length && priorBooks[bPtr + 1].timestamp <= t.timestamp) {
      bPtr++
    }
    const candidateBook = priorBooks[bPtr]
    if (candidateBook !== lastSweptBook && candidateBook.timestamp <= t.timestamp && canDetectAgainst(t, candidateBook)) {
      const sw = detectSweep(t, candidateBook)
      if (sw) {
        latestSweep = sw
        sweepTradeIdx = i
        lastSweptBook = candidateBook
      }
    }
  }

  if (!latestSweep && bookBeforeLastTrade) {
    for (let i = sortedTrades.length - 1; i >= 0; i--) {
      const t = sortedTrades[i]
      if (now - t.timestamp > recencyMs) break
      if (canDetectAgainst(t, bookBeforeLastTrade)) {
        const sw = detectSweep(t, bookBeforeLastTrade)
        if (sw) {
          latestSweep = sw
          sweepTradeIdx = i
          break
        }
      }
    }
  }

  if (!latestSweep) {
    return { value: 0, recentSweep: null, continuationCount: 0, opposingCount: 0, available: true }
  }

  let continuationCount = 0
  let opposingCount = 0
  const horizonTs = latestSweep.timestamp + continuationWindowMs

  for (let i = sweepTradeIdx + 1; i < sortedTrades.length; i++) {
    const t = sortedTrades[i]
    if (t.timestamp > horizonTs) break
    if (t.timestamp < latestSweep.timestamp) continue
    if (t.side === latestSweep.side) continuationCount++
    else opposingCount++
  }

  const totalFollow = continuationCount + opposingCount
  const netRatio = totalFollow > 0 ? (continuationCount - opposingCount) / totalFollow : 1
  const ageDecay = Math.exp(-Math.max(0, now - latestSweep.timestamp) / 30_000)
  const rawMag = (0.35 + Math.min(continuationCount, 4) * 0.1625) * Math.max(0, netRatio) * ageDecay
  const dir = latestSweep.side === 'BUY' ? 1 : -1

  return {
    value: clamp(dir * rawMag, -1, 1),
    recentSweep: latestSweep,
    continuationCount,
    opposingCount,
    available: true,
  }
}

function computeWhaleAndClusterSignal(
  sortedTrades: UserTrade[],
  whaleMinNotionalUsd: number,
  hawkes: ReturnType<typeof computeHawkesAndClusters>,
): {
  value: number
  whaleCount: number
  netWhaleUsd: number
  totalWhaleUsd: number
  available: boolean
} {
  const n = sortedTrades.length
  if (n < 5) {
    return { value: 0, whaleCount: 0, netWhaleUsd: 0, totalWhaleUsd: 0, available: false }
  }

  const notionals = sortedTrades
    .map((t) => t.sharesTraded * t.pricePerShare)
    .filter((v) => Number.isFinite(v) && v > 0)
  if (notionals.length < 5) {
    return { value: 0, whaleCount: 0, netWhaleUsd: 0, totalWhaleUsd: 0, available: false }
  }

  // Robust MAD outlier detection (immune to one huge print distorting its own baseline)
  const med = median(notionals)
  const mad = median(notionals.map((v) => Math.abs(v - med)))
  const scale = mad > 1e-9 ? 1.4826 * mad : 0
  const absFloor = Math.max(whaleMinNotionalUsd, med * 3)

  let signedUsd = 0
  let totalUsd = 0
  let whaleCount = 0

  for (const t of sortedTrades) {
    const notional = t.sharesTraded * t.pricePerShare
    if (!Number.isFinite(notional) || notional <= 0) continue
    const modZ = scale > 0 ? (notional - med) / scale : 0
    const isOutlier = notional >= absFloor || (n >= 20 && modZ >= 3.5 && notional >= 100)
    if (!isOutlier) continue

    whaleCount++
    signedUsd += (t.side === 'BUY' ? 1 : -1) * notional
    totalUsd += notional
  }

  const singlePrintDir = totalUsd > 0 ? clamp(signedUsd / totalUsd, -1, 1) : 0
  // Blend single-print outliers with 5s split-order meta-clusters, discounted for two-sided churn
  const hasClusters = hawkes.metaOrders.length > 0
  let blended = singlePrintDir
  let clusterSignedUsd = 0
  for (const m of hawkes.metaOrders) {
    clusterSignedUsd += (m.side === 'BUY' ? 1 : -1) * m.totalUsd
  }
  if (hasClusters && whaleCount > 0) {
    blended = 0.55 * singlePrintDir + 0.45 * hawkes.clusterNetDirection
  } else if (hasClusters) {
    blended = hawkes.clusterNetDirection
    whaleCount = hawkes.metaOrders.length
    totalUsd = hawkes.clusterTotalUsd
    signedUsd = clusterSignedUsd
  }

  const effectiveTotalUsd = Math.max(totalUsd, hawkes.clusterTotalUsd)
  const effectiveNetUsd = Math.abs(signedUsd) >= Math.abs(clusterSignedUsd) ? signedUsd : clusterSignedUsd

  // Penalize two-sided wash/hedge churn
  const cleanBlended = blended * (1 - hawkes.twoSidedChurnRatio * 0.45)

  return {
    value: clamp(cleanBlended, -1, 1),
    whaleCount,
    netWhaleUsd: effectiveNetUsd,
    totalWhaleUsd: effectiveTotalUsd,
    available: true,
  }
}

// ---------------------------------------------------------------------------
// Main Engine
// ---------------------------------------------------------------------------

export function computeEdgeSignal(input: EdgeDetectorInput): EdgeDetectorResult {
  const { book, trades } = input
  const now = input.now ?? (book.timestamp > 0 ? book.timestamp : Date.now())
  const cfgIn = input.config ?? {}

  const weights: Record<EdgeSignalName, number> = {
    ...EDGE_WEIGHTS,
    ...(cfgIn.weights ?? {}),
  }
  const minAvailableWeight = cfgIn.minAvailableWeight ?? EDGE_DEFAULT_CONFIG.minAvailableWeight
  const vpinBuckets = cfgIn.vpinBuckets ?? EDGE_DEFAULT_CONFIG.vpinBuckets
  const whaleMinNotionalUsd = cfgIn.whaleMinNotionalUsd ?? EDGE_DEFAULT_CONFIG.whaleMinNotionalUsd
  const sweepContinuationWindowMs =
    cfgIn.sweepContinuationWindowMs ?? EDGE_DEFAULT_CONFIG.sweepContinuationWindowMs
  const sweepRecencyMs = cfgIn.sweepRecencyMs ?? EDGE_DEFAULT_CONFIG.sweepRecencyMs
  const probeSizeUsd = cfgIn.probeSizeUsd ?? EDGE_DEFAULT_CONFIG.probeSizeUsd
  const illiquiditySaturationCents =
    cfgIn.illiquiditySaturationCents ?? EDGE_DEFAULT_CONFIG.illiquiditySaturationCents
  const flatEpsilon = cfgIn.flatEpsilon ?? EDGE_DEFAULT_CONFIG.flatEpsilon

  const fairValue = computeFairValue(book, trades, now)
  const rt = computeRoundTripCostCents(book, probeSizeUsd, fairValue.fairValue)

  const sortedTrades = sortChronologicalTrades(trades)
  const timeline = buildSortedBookTimeline(input.previousBooks, book)

  // 1. Volume-Synchronized Informed Pressure (VSIP) + Unsigned VPIN Toxicity
  const vsipRes = computeVsipAndVpin(sortedTrades, vpinBuckets, cfgIn.bucketSizeUsd)

  // 2. Spoof-Filtered Multi-Level OFI + Book Pressure Gradient + Absorption
  const ofiGradRes = computeOfiAndGradient(timeline, sortedTrades, book)

  // 3. Hawkes Exponential Flow Burst & Split-Order Meta-Clusters
  const hawkesRes = computeHawkesAndClusters(sortedTrades, now)

  // 4. Sweep Momentum & Vacuum
  const sweepRes = computeSweepMomentum(
    sortedTrades,
    timeline,
    input.bookBeforeLastTrade,
    now,
    sweepRecencyMs,
    sweepContinuationWindowMs,
  )

  // 5. Whale Outliers + Split-Order Meta-Clusters
  const whaleRes = computeWhaleAndClusterSignal(sortedTrades, whaleMinNotionalUsd, hawkesRes)

  // 6. Complement-Merged Distance-Decayed Book Pressure
  const mergedBook = mergeComplementBook(book, input.complementBook)
  const pressureMetrics = computeDistanceWeightedPressure(
    mergedBook.bids,
    mergedBook.asks,
    fairValue.midpoint,
    Math.max(mergedBook.syntheticSpread, fairValue.spread),
  )
  const cleanBookPressure =
    pressureMetrics.weightedImbalance > 0
      ? pressureMetrics.weightedImbalance * (1 - ofiGradRes.bidSpoofScore * 0.75)
      : pressureMetrics.weightedImbalance * (1 - ofiGradRes.askSpoofScore * 0.75)
  const bookAvail = mergedBook.bids.length > 0 && mergedBook.asks.length > 0

  // 7. Kyle's Lambda & Effort-vs-Result (Absorption)
  const kyleRes = computeKyleLambdaAndAbsorption(
    sortedTrades,
    book.bids ?? [],
    book.asks ?? [],
    now,
  )
  // Combine trade-tape Kyle absorption with L2 touch absorption if detected
  const l2AbsVal =
    ofiGradRes.absorption.direction === 'BUY'
      ? ofiGradRes.absorption.strength
      : ofiGradRes.absorption.direction === 'SELL'
        ? -ofiGradRes.absorption.strength
        : 0
  const kyleOrAbsVal =
    Math.abs(l2AbsVal) >= 0.35
      ? l2AbsVal
      : kyleRes.available
        ? kyleRes.signal
        : 0
  const kyleAvail = Math.abs(l2AbsVal) >= 0.35 || kyleRes.available

  // 8. Complement Route & Parity Residual (ONLY directional when genuine arb or 0.5c+ route edge exists)
  let crossVal = 0
  let crossAvail = false
  let crossDetail = 'complementary token book not provided'
  if (input.complementBook) {
    crossAvail = true
    if (mergedBook.parityResidualCents >= 0.3) {
      // Complete-set underround: buying YES is undervalued vs parity
      crossVal = clamp(mergedBook.parityResidualCents / 3.0, 0, 1)
      crossDetail = `YES+NO underround +${mergedBook.parityResidualCents.toFixed(2)}¢ arb`
    } else if (mergedBook.buyImprovementCents >= 0.4 || mergedBook.sellImprovementCents >= 0.4) {
      // Complement offers better execution price in the direction of net improvement
      crossVal = clamp((mergedBook.buyImprovementCents - mergedBook.sellImprovementCents) / 3.0, -1, 1)
      crossDetail =
        mergedBook.buyImprovementCents >= mergedBook.sellImprovementCents
          ? `SELL NO route saves +${mergedBook.buyImprovementCents.toFixed(1)}¢ vs YES ask`
          : `BUY NO route yields +${mergedBook.sellImprovementCents.toFixed(1)}¢ vs YES bid`
    } else {
      crossVal = 0
      crossDetail = `Parity tight (${mergedBook.parityResidualCents.toFixed(1)}¢); merged spread ${(mergedBook.syntheticSpread * 100).toFixed(1)}¢`
    }
  } else if (input.complementPrice != null && Number.isFinite(input.complementPrice)) {
    crossAvail = true
    const devCents = (1.0 - (fairValue.fairValue + input.complementPrice)) * 100
    crossVal = devCents > 0.5 ? clamp(devCents / 4.0, 0, 1) : 0
    crossDetail = `YES+NO sum ${(fairValue.fairValue + input.complementPrice).toFixed(4)} (${devCents.toFixed(1)}¢)`
  }

  const terms: EdgeSignalTerm[] = []
  const pushTerm = (
    name: EdgeSignalName,
    label: string,
    value: number,
    available: boolean,
    detail: string,
  ) => {
    const w = weights[name]
    const v = available ? clamp(value, -1, 1) : 0
    terms.push({ name, label, value: v, weight: w, contribution: v * w, available, detail })
  }

  pushTerm(
    'vpin',
    'Informed Flow (VSIP / VPIN)',
    vsipRes.vsip,
    vsipRes.available,
    vsipRes.available
      ? `VSIP ${vsipRes.vsip >= 0 ? '+' : ''}${(vsipRes.vsip * 100).toFixed(0)}% · VPIN ${(vsipRes.vpin * 100).toFixed(0)}% toxicity (${vsipRes.bucketCount} bkts)`
      : 'insufficient volume to form VPIN buckets',
  )

  pushTerm(
    'bookPressureGradient',
    'Spoof-Adj OFI & Gradient',
    ofiGradRes.value,
    ofiGradRes.available,
    ofiGradRes.available
      ? `OFI ${(ofiGradRes.ofi * 100).toFixed(0)}% · dDepth ${(ofiGradRes.netRatePerSec * 100).toFixed(1)}%/s${
          Math.max(ofiGradRes.bidSpoofScore, ofiGradRes.askSpoofScore) >= 0.45 ? ' (spoof-penalized)' : ''
        }`
      : 'need >= 2 book snapshots for OFI & gradient',
  )

  pushTerm(
    'tradeArrivalIntensity',
    'Hawkes Flow Burst',
    hawkesRes.hawkesImbalance,
    sortedTrades.length >= 3,
    sortedTrades.length >= 3
      ? `Hawkes ${hawkesRes.hawkesImbalance >= 0 ? '+' : ''}${(hawkesRes.hawkesImbalance * 100).toFixed(0)}% · ${hawkesRes.burstSpeedup.toFixed(1)}x speedup ($${hawkesRes.fastBuyRate.toFixed(0)}B/$${hawkesRes.fastSellRate.toFixed(0)}S per s)`
      : 'need >= 3 trades for Hawkes intensity',
  )

  pushTerm(
    'sweepMomentum',
    'Sweep & Vacuum',
    sweepRes.value,
    sweepRes.available,
    !sweepRes.available
      ? 'no prior L2 book snapshot for sweep detection'
      : sweepRes.recentSweep
        ? `${sweepRes.recentSweep.side} sweep (${sweepRes.recentSweep.levelsWalked} lvls), ${sweepRes.continuationCount} cont / ${sweepRes.opposingCount} opp`
        : 'no sweep in recency window',
  )

  pushTerm(
    'whaleAccumulation',
    'Whales & Split Clusters',
    whaleRes.value,
    whaleRes.available,
    whaleRes.available
      ? whaleRes.whaleCount > 0 || hawkesRes.metaOrders.length > 0
        ? `${whaleRes.whaleCount} outlier(s), ${hawkesRes.metaOrders.length} split-cluster(s) ($${Math.round(Math.max(whaleRes.totalWhaleUsd, hawkesRes.clusterTotalUsd))})`
        : 'no whale outliers or split clusters'
      : 'need >= 5 trades for whale baseline',
  )

  pushTerm(
    'imbalancePersistence',
    'Distance-Weighted Depth',
    cleanBookPressure,
    bookAvail,
    bookAvail
      ? `merged book imb ${cleanBookPressure >= 0 ? '+' : ''}${(cleanBookPressure * 100).toFixed(0)}% (near-touch skew ${(pressureMetrics.nearTouchSkew * 100).toFixed(0)}%)`
      : 'book missing bids or asks',
  )

  pushTerm(
    'priceVolumeDivergence',
    'Kyle λ & Absorption',
    kyleOrAbsVal,
    kyleAvail,
    kyleAvail
      ? Math.abs(l2AbsVal) >= 0.35
        ? `${ofiGradRes.absorption.direction} iceberg absorption @ ${ofiGradRes.absorption.price?.toFixed(3)}`
        : kyleRes.absorptionDetected
          ? `${kyleRes.absorptionDirection} tape absorption (λ=${kyleRes.kyleLambda.toFixed(2)})`
          : `Kyle λ=${kyleRes.kyleLambda.toFixed(2)}${kyleRes.vacuumBreakout ? ' (vacuum)' : ''}`
      : 'insufficient recent flow for Kyle λ / absorption',
  )

  pushTerm(
    'crossTokenCorrelation',
    'Complement Route & Parity',
    crossVal,
    crossAvail,
    crossDetail,
  )

  // Composite score & illiquidity penalty
  let availableWeight = 0
  let termsAvailable = 0
  let weightedSum = 0
  for (const t of terms) {
    if (t.available) {
      availableWeight += t.weight
      termsAvailable++
    }
    weightedSum += t.contribution
  }

  const divisor = Math.max(availableWeight, minAvailableWeight)
  const rawComposite = availableWeight > 0 ? clamp(weightedSum / divisor, -1, 1) : 0
  const illiquidityPenalty =
    rt.cents == null ? 1 : clamp(rt.cents / illiquiditySaturationCents, 0, 1)

  const conviction = clamp(Math.abs(rawComposite) * (1 - illiquidityPenalty) * 100, 0, 100)
  const direction: EdgeDirection =
    Math.abs(rawComposite) < flatEpsilon ? 'HOLD' : rawComposite > 0 ? 'BUY' : 'SELL'

  // Quant Lead Probability (Logit-Space Violet Line)
  const quantLead = computeQuantLeadProjection({
    bids: book.bids ?? [],
    asks: book.asks ?? [],
    complementBook: input.complementBook,
    cleanOfi: ofiGradRes.value,
    cancelSkew: ofiGradRes.cancelSkew,
    bidSpoofScore: ofiGradRes.bidSpoofScore,
    askSpoofScore: ofiGradRes.askSpoofScore,
    absorptionDir:
      ofiGradRes.absorption.direction !== 'NONE'
        ? ofiGradRes.absorption.direction
        : kyleRes.absorptionDirection,
    absorptionStrength: Math.max(ofiGradRes.absorption.strength, Math.abs(kyleOrAbsVal)),
    recentTrades: sortedTrades,
    exogenousProb: input.exogenousProb,
    now,
  })

  // Exact Execution Decision (TAKER / MAKER / HOLD, target price, route, Kelly size)
  const exoEdgeCents =
    input.exogenousProb != null && Number.isFinite(input.exogenousProb)
      ? (input.exogenousProb - fairValue.midpoint) * 100
      : null

  const execution = evaluateExecutionDecision({
    book,
    complementBook: input.complementBook,
    fairProb: input.truthEstimate ? input.truthEstimate.fair : quantLead.leadProb,
    vpin: vsipRes.vpin,
    conviction,
    bidSpoofScore: ofiGradRes.bidSpoofScore,
    askSpoofScore: ofiGradRes.askSpoofScore,
    sweepDetected: sweepRes.recentSweep !== null,
    exogenousEdgeCents: exoEdgeCents,
    bankrollUsd: cfgIn.bankrollUsd ?? EDGE_DEFAULT_CONFIG.bankrollUsd,
    maxTradeUsd: cfgIn.maxTradeUsd ?? EDGE_DEFAULT_CONFIG.maxTradeUsd,
    takerFeeBps: input.friction?.takerFeeRateBps,
    tickSize: input.friction?.tickSize,
    secondsDelay: input.friction?.secondsDelay,
    minOrderShares: input.friction?.minOrderShares,
    lastTradePrice: input.lastTradePrice,
    markoutSummary: input.markoutSummary,
    truthEstimate: input.truthEstimate,
  })

  // Timing urgency
  const hasVpinSpike = vsipRes.available && vsipRes.vpin > 0.7
  const hasSweep = sweepRes.recentSweep !== null
  const hasWhale = whaleRes.available && (whaleRes.whaleCount > 0 || hawkesRes.metaOrders.length > 0) && Math.abs(whaleRes.value) >= 0.45

  let timing: EdgeTiming
  if (illiquidityPenalty >= 1 || direction === 'HOLD' || execution.action === 'NO_TRADE') {
    timing = conviction >= 35 && direction !== 'HOLD' && illiquidityPenalty < 1 ? 'WATCH' : 'HOLD'
  } else if ((execution.action === 'TAKER_BUY' || execution.action === 'TAKER_SELL') && (hasSweep || hasVpinSpike || execution.netEdgeCents >= 3.0)) {
    timing = 'IMMEDIATE'
  } else if (conviction >= 55 || execution.netEdgeCents >= 2.0) {
    timing = 'URGENT'
  } else if (conviction >= 25) {
    timing = 'WATCH'
  } else {
    timing = 'HOLD'
  }

  // Alerts
  const alerts: EdgeAlert[] = []
  const alertDir: 'BUY' | 'SELL' | 'NEUTRAL' = direction === 'HOLD' ? 'NEUTRAL' : direction

  if (execution.action !== 'NO_TRADE' && execution.netEdgeCents >= 1.5) {
    alerts.push({
      type: 'HIGH_CONVICTION_TIMING',
      severity: timing === 'IMMEDIATE' ? 'CRITICAL' : 'HIGH',
      direction: execution.direction === 'HOLD' ? 'NEUTRAL' : execution.direction,
      message: `${execution.action.replace('_', ' ')} @ ${(execution.targetPrice * 100).toFixed(1)}¢ (+${execution.netEdgeCents.toFixed(1)}¢ net, $${execution.recommendedUsd} size) — ${execution.rationale}`,
      timestamp: now,
      metrics: {
        netEdgeCents: Number(execution.netEdgeCents.toFixed(2)),
        targetPrice: Number(execution.targetPrice.toFixed(4)),
        recommendedUsd: execution.recommendedUsd,
      },
    })
  }

  if (ofiGradRes.bidSpoofScore >= 0.45 || ofiGradRes.askSpoofScore >= 0.45) {
    const spoofSide = ofiGradRes.bidSpoofScore >= ofiGradRes.askSpoofScore ? 'BID' : 'ASK'
    alerts.push({
      type: 'SPOOF_TRAP',
      severity: 'HIGH',
      direction: alertDir,
      message: `${spoofSide} flash-wall spoofing detected — do NOT chase fake ${spoofSide.toLowerCase()} depth`,
      timestamp: now,
      metrics: {
        bidSpoofScore: Number(ofiGradRes.bidSpoofScore.toFixed(2)),
        askSpoofScore: Number(ofiGradRes.askSpoofScore.toFixed(2)),
      },
    })
  }

  if (Math.abs(l2AbsVal) >= 0.35 || kyleRes.absorptionDetected) {
    const absDir = ofiGradRes.absorption.direction !== 'NONE' ? ofiGradRes.absorption.direction : kyleRes.absorptionDirection
    if (absDir !== 'NONE') {
      alerts.push({
        type: 'ICEBERG_ABSORPTION',
        severity: 'HIGH',
        direction: absDir,
        message: `Hidden ${absDir} iceberg absorbing aggressive counter-flow without breaking price`,
        timestamp: now,
      })
    }
  }

  if (
    whaleRes.available &&
    ((whaleRes.whaleCount >= 2 && Math.abs(whaleRes.value) >= 0.55) ||
      (hawkesRes.metaOrders.length >= 1 && hawkesRes.clusterTotalUsd >= 800 && Math.abs(whaleRes.value) >= 0.6))
  ) {
    const whaleDir: 'BUY' | 'SELL' = whaleRes.value >= 0 ? 'BUY' : 'SELL'
    alerts.push({
      type: 'WHALE_ACCUMULATION',
      severity: 'HIGH',
      direction: whaleDir,
      message: `Whale/Split-Order ${whaleDir} accumulation: $${Math.round(Math.max(whaleRes.totalWhaleUsd, hawkesRes.clusterTotalUsd))} net ${(whaleRes.value * 100).toFixed(0)}%`,
      timestamp: now,
      metrics: {
        whaleCount: whaleRes.whaleCount,
        splitClusters: hawkesRes.metaOrders.length,
      },
    })
  }

  if (hasVpinSpike) {
    const vpinDir: 'BUY' | 'SELL' | 'NEUTRAL' =
      vsipRes.vsip > 0.15 ? 'BUY' : vsipRes.vsip < -0.15 ? 'SELL' : 'NEUTRAL'
    alerts.push({
      type: 'VPIN_SPIKE',
      severity: vsipRes.vpin > 0.85 ? 'CRITICAL' : 'HIGH',
      direction: vpinDir,
      message: `VPIN toxicity ${(vsipRes.vpin * 100).toFixed(1)}% (adverse selection HIGH — passive makers disable quotes; VSIP ${vsipRes.vsip >= 0 ? '+' : ''}${(vsipRes.vsip * 100).toFixed(0)}%)`,
      timestamp: now,
      metrics: {
        vpin: Number(vsipRes.vpin.toFixed(4)),
        vsip: Number(vsipRes.vsip.toFixed(4)),
        bucketCount: vsipRes.bucketCount,
      },
    })
  }

  if (sweepRes.recentSweep && sweepRes.continuationCount >= 1) {
    alerts.push({
      type: 'SWEEP_CONTINUATION',
      severity: sweepRes.continuationCount >= 3 ? 'CRITICAL' : 'HIGH',
      direction: sweepRes.recentSweep.side,
      message: `${sweepRes.recentSweep.side} book sweep (${sweepRes.recentSweep.levelsWalked} levels) + ${sweepRes.continuationCount} continuation print(s)`,
      timestamp: now,
      metrics: {
        levelsWalked: sweepRes.recentSweep.levelsWalked,
        continuationCount: sweepRes.continuationCount,
        sweepNotionalUsd: Math.round(sweepRes.recentSweep.notional),
      },
    })
  }

  return {
    tokenId: book.tokenId,
    timestamp: now,
    direction,
    conviction,
    rawComposite,
    timing,
    terms,
    termsAvailable,
    availableWeight,
    illiquidityPenalty,
    roundTripCostCents: rt.cents,
    tradeabilityReason: rt.reason,
    fairValue,
    vpin: vsipRes.vpin,
    vpinRegime: execution.vpinRegime,
    recentSweep: sweepRes.recentSweep,
    sweepContinuationCount: sweepRes.continuationCount,
    whaleCount: whaleRes.whaleCount,
    whaleNetUsd: whaleRes.netWhaleUsd,
    whaleTotalUsd: whaleRes.totalWhaleUsd,
    metaOrders: hawkesRes.metaOrders,
    bidSpoofScore: ofiGradRes.bidSpoofScore,
    askSpoofScore: ofiGradRes.askSpoofScore,
    absorption: ofiGradRes.absorption,
    quantLead,
    execution,
    alerts,
  }
}
