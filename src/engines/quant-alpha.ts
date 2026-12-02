// ============================================================================
// QUANT ALPHA ENGINE — Institutional Microstructure, Execution & Event Matrix
// ============================================================================
// Pure, zero-I/O, deterministic quant primitives shared between the server
// engines (`edge-detector.ts`, `live-orderbook.ts`) and the sub-100ms browser
// WebSocket stream (`usePolymarketLiveStream.ts`, `LiveProbabilityCurve.tsx`).
//
// Design principles (why this replaces naive heuristics):
//   1. Logit-space projection: probabilities live on (0, 1); a 2c move at 95c is
//      not the same information shock as a 2c move at 50c.
//   2. Complement-merged book: on Polymarket's binary CLOB, YES + NO = $1.00.
//      Ignoring the NO book hides half the liquidity and half the pressure.
//   3. VPIN is UNSIGNED toxicity (adverse selection), never a directional vote.
//      High VPIN forbids passive maker quoting; directional flow comes from
//      recency-weighted VSIP, Hawkes burst intensity, and CKS multi-level OFI.
//   4. Split-order meta-clustering catches whales slicing $2,000 into $150 clips.
//   5. Execution decision outputs exact order type (TAKER vs POST-ONLY MAKER),
//      cheaper route (DIRECT vs COMPLEMENT), limit price, net edge after fees,
//      and depth-capped Quarter-Kelly size.
// ============================================================================

import type { OrderBook, PriceLevel, UserTrade } from '../types'
import {
  checkMinOrderSize,
  computeMakerQuotePrice,
  estimateInPlayDelayCost,
  getPolymarketDisplayedPrice,
  polymarketTakerFeeCents,
  roundToTick,
} from './fees'
import type { MarkoutSummary } from './markouts'
import type { FeedLagStats } from './feed-lag'
import type { MarketRegime } from './regime'
import type { TruthEstimate } from './truth-engine'

const EPS = 1e-9

export const clamp = (v: number, lo: number, hi: number): number =>
  v < lo ? lo : v > hi ? hi : v

export function logit(p: number): number {
  const c = clamp(p, 0.005, 0.995)
  return Math.log(c / (1 - c))
}

export function invLogit(x: number): number {
  const cx = clamp(x, -8, 8)
  return 1 / (1 + Math.exp(-cx))
}

/** Polymarket quadratic taker fee model in cents/share (`feeRate * p * (1 - p) * 100`, 0 for maker). */
export function estimateTakerFeeCents(price: number, takerFeeBps = 100): number {
  return polymarketTakerFeeCents(price, takerFeeBps)
}

// ---------------------------------------------------------------------------
// 1. Complement-Merged Synthetic Book (YES + mirrored NO)
// ---------------------------------------------------------------------------

export interface MergedComplementBook {
  bids: PriceLevel[]
  asks: PriceLevel[]
  directBestBid: number
  directBestAsk: number
  syntheticBestBid: number
  syntheticBestAsk: number
  syntheticSpread: number
  /** True when buying YES via selling NO (or vice versa) beats the direct book. */
  cheaperBuyRoute: 'DIRECT' | 'COMPLEMENT'
  cheaperSellRoute: 'DIRECT' | 'COMPLEMENT'
  buyImprovementCents: number
  sellImprovementCents: number
  /** >0 means YES+NO asks < $1 (complete-set arb), <0 means overround. */
  parityResidualCents: number
  mergedImbalance: number
}

function mergeSameSideLevels(levels: PriceLevel[], desc: boolean): PriceLevel[] {
  const map = new Map<number, number>()
  for (const l of levels) {
    if (!Number.isFinite(l.price) || !Number.isFinite(l.size) || l.price <= 0 || l.price >= 1 || l.size <= EPS) continue
    const key = Math.round(l.price * 10_000) / 10_000
    map.set(key, (map.get(key) ?? 0) + l.size)
  }
  const out = Array.from(map, ([price, size]) => ({ price, size }))
  out.sort((a, b) => (desc ? b.price - a.price : a.price - b.price))
  return out
}

/**
 * Merge a target token's book with its complementary outcome's mirrored book.
 * A NO ask at `q` is a synthetic YES bid at `1 - q`.
 * A NO bid at `q` is a synthetic YES ask at `1 - q`.
 */
export function mergeComplementBook(
  book: Pick<OrderBook, 'bids' | 'asks'>,
  complementBook?: Pick<OrderBook, 'bids' | 'asks'> | null,
): MergedComplementBook {
  const directBids = mergeSameSideLevels(book.bids ?? [], true)
  const directAsks = mergeSameSideLevels(book.asks ?? [], false)
  const directBestBid = directBids[0]?.price ?? 0
  const directBestAsk = directAsks[0]?.price ?? 1

  if (!complementBook) {
    const spread = Math.max(0, directBestAsk - directBestBid)
    const mid = directBestBid > 0 && directBestAsk < 1 ? (directBestBid + directBestAsk) / 2 : 0.5
    const press = computeDistanceWeightedPressure(directBids, directAsks, mid, spread)
    return {
      bids: directBids,
      asks: directAsks,
      directBestBid,
      directBestAsk,
      syntheticBestBid: directBestBid,
      syntheticBestAsk: directBestAsk,
      syntheticSpread: spread,
      cheaperBuyRoute: 'DIRECT',
      cheaperSellRoute: 'DIRECT',
      buyImprovementCents: 0,
      sellImprovementCents: 0,
      parityResidualCents: 0,
      mergedImbalance: press.weightedImbalance,
    }
  }

  const noBids = mergeSameSideLevels(complementBook.bids ?? [], true)
  const noAsks = mergeSameSideLevels(complementBook.asks ?? [], false)
  const noBestBid = noBids[0]?.price ?? 0
  const noBestAsk = noAsks[0]?.price ?? 1

  // Mirror NO asks -> YES bids, NO bids -> YES asks
  const mirroredBids: PriceLevel[] = noAsks.map((l) => ({
    price: clamp(Math.round((1 - l.price) * 10_000) / 10_000, 0.001, 0.999),
    size: l.size,
  }))
  const mirroredAsks: PriceLevel[] = noBids.map((l) => ({
    price: clamp(Math.round((1 - l.price) * 10_000) / 10_000, 0.001, 0.999),
    size: l.size,
  }))

  const mergedBids = mergeSameSideLevels([...directBids, ...mirroredBids], true)
  const mergedAsks = mergeSameSideLevels([...directAsks, ...mirroredAsks], false)
  const syntheticBestBid = mergedBids[0]?.price ?? 0
  const syntheticBestAsk = mergedAsks[0]?.price ?? 1
  const syntheticSpread = Math.max(0, syntheticBestAsk - syntheticBestBid)

  const mirrorBestAsk = mirroredAsks[0]?.price ?? 1
  const mirrorBestBid = mirroredBids[0]?.price ?? 0

  const buyImprovementCents = Math.max(0, (directBestAsk - mirrorBestAsk) * 100)
  const sellImprovementCents = Math.max(0, (mirrorBestBid - directBestBid) * 100)

  const parityResidualCents =
    directBestAsk < 1 && noBestAsk < 1 ? (1.0 - (directBestAsk + noBestAsk)) * 100 : 0

  const mid =
    syntheticBestBid > 0 && syntheticBestAsk < 1
      ? (syntheticBestBid + syntheticBestAsk) / 2
      : 0.5
  const press = computeDistanceWeightedPressure(mergedBids, mergedAsks, mid, syntheticSpread)

  return {
    bids: mergedBids,
    asks: mergedAsks,
    directBestBid,
    directBestAsk,
    syntheticBestBid,
    syntheticBestAsk,
    syntheticSpread,
    cheaperBuyRoute: buyImprovementCents >= 0.05 ? 'COMPLEMENT' : 'DIRECT',
    cheaperSellRoute: sellImprovementCents >= 0.05 ? 'COMPLEMENT' : 'DIRECT',
    buyImprovementCents,
    sellImprovementCents,
    parityResidualCents,
    mergedImbalance: press.weightedImbalance,
  }
}

// ---------------------------------------------------------------------------
// 2. Exponential Distance-Decayed Book Pressure & Microprice
// ---------------------------------------------------------------------------

export interface BookPressureMetrics {
  microprice: number
  weightedBidUsd: number
  weightedAskUsd: number
  /** [-1, +1] exponential distance-decayed notional imbalance. */
  weightedImbalance: number
  /** Asymmetry in near-touch concentration (positive = bids tighter than asks). */
  nearTouchSkew: number
}

export function computeDistanceWeightedPressure(
  bids: PriceLevel[],
  asks: PriceLevel[],
  midpoint: number,
  spread: number,
  minLevelUsd = 10,
): BookPressureMetrics {
  const realBids = bids.filter((l) => l.price > 0 && l.size > 0 && l.price * l.size >= minLevelUsd)
  const realAsks = asks.filter((l) => l.price > 0 && l.size > 0 && l.price * l.size >= minLevelUsd)

  const bList = realBids.length > 0 ? realBids : bids
  const aList = realAsks.length > 0 ? realAsks : asks

  const bestBid = bList[0]?.price ?? 0
  const bestAsk = aList[0]?.price ?? 1
  const mid = Number.isFinite(midpoint) && midpoint > 0 && midpoint < 1
    ? midpoint
    : (bestBid > 0 && bestAsk < 1 ? (bestBid + bestAsk) / 2 : 0.5)
  const scale = Math.max(spread, 0.015)

  // L1-L3 inverse-depth microprice
  const b1 = bList[0]?.size ?? 0
  const a1 = aList[0]?.size ?? 0
  const microprice =
    bestBid > 0 && bestAsk < 1 && b1 + a1 > EPS
      ? (bestBid * a1 + bestAsk * b1) / (b1 + a1)
      : mid

  let weightedBidUsd = 0
  let weightedAskUsd = 0
  let nearBidUsd = 0
  let nearAskUsd = 0

  for (let i = 0; i < Math.min(15, bList.length); i++) {
    const l = bList[i]
    const usd = l.price * l.size
    const dist = Math.max(0, mid - l.price) / scale
    const w = Math.exp(-0.85 * dist)
    weightedBidUsd += usd * w
    if (dist <= 1.5) nearBidUsd += usd
  }
  for (let i = 0; i < Math.min(15, aList.length); i++) {
    const l = aList[i]
    const usd = l.price * l.size
    const dist = Math.max(0, l.price - mid) / scale
    const w = Math.exp(-0.85 * dist)
    weightedAskUsd += usd * w
    if (dist <= 1.5) nearAskUsd += usd
  }

  const totalW = weightedBidUsd + weightedAskUsd
  const weightedImbalance = totalW > EPS ? clamp((weightedBidUsd - weightedAskUsd) / totalW, -1, 1) : 0
  const nearTotal = nearBidUsd + nearAskUsd
  const nearTouchSkew = nearTotal > EPS ? clamp((nearBidUsd - nearAskUsd) / nearTotal, -1, 1) : 0

  return {
    microprice,
    weightedBidUsd,
    weightedAskUsd,
    weightedImbalance,
    nearTouchSkew,
  }
}

// ---------------------------------------------------------------------------
// 3. Hawkes Exponential Flow Intensity & Split-Order Meta-Clustering
// ---------------------------------------------------------------------------

export interface MetaOrderCluster {
  side: 'BUY' | 'SELL'
  startTs: number
  endTs: number
  totalUsd: number
  totalShares: number
  avgPrice: number
  printCount: number
  uniqueWallets: number
}

export interface HawkesAndClusterMetrics {
  /** Signed Hawkes burst pressure in [-1, 1] (+ = aggressive buy acceleration). */
  hawkesImbalance: number
  /** Burst ratio: fast arrival intensity vs slow baseline (>= 1 means accelerating). */
  burstSpeedup: number
  /** Fast 6s weighted buy USD/sec vs sell USD/sec. */
  fastBuyRate: number
  fastSellRate: number
  /** Split-order institutional sweeps (consecutive same-side prints within 5s). */
  metaOrders: MetaOrderCluster[]
  /** Net direction of split-order & outlier clusters in [-1, 1]. */
  clusterNetDirection: number
  /** Total notional of qualifying split/whale clusters (USD). */
  clusterTotalUsd: number
  /** Fraction [0, 1] of recent flow that looks two-sided / self-offsetting. */
  twoSidedChurnRatio: number
}

export function computeHawkesAndClusters(
  trades: Array<Pick<UserTrade, 'side' | 'pricePerShare' | 'sharesTraded' | 'timestamp' | 'proxyWallet'>>,
  now: number,
  opts: {
    fastTauMs?: number
    slowTauMs?: number
    clusterGapMs?: number
    minClusterUsd?: number
  } = {},
): HawkesAndClusterMetrics {
  const fastTauMs = opts.fastTauMs ?? 6_000
  const slowTauMs = opts.slowTauMs ?? 60_000
  const clusterGapMs = opts.clusterGapMs ?? 5_000
  const minClusterUsd = opts.minClusterUsd ?? 200

  if (trades.length === 0) {
    return {
      hawkesImbalance: 0,
      burstSpeedup: 1,
      fastBuyRate: 0,
      fastSellRate: 0,
      metaOrders: [],
      clusterNetDirection: 0,
      clusterTotalUsd: 0,
      twoSidedChurnRatio: 0,
    }
  }

  const sorted = [...trades].sort((a, b) => a.timestamp - b.timestamp)

  let fastBuySqrt = 0
  let fastSellSqrt = 0
  let slowTotalSqrt = 0
  let fastBuyUsd = 0
  let fastSellUsd = 0

  // Meta-order clustering across consecutive same-side fills within `clusterGapMs`
  const rawClusters: Array<{
    side: 'BUY' | 'SELL'
    startTs: number
    endTs: number
    totalUsd: number
    totalShares: number
    printCount: number
    wallets: Set<string>
  }> = []

  for (const t of sorted) {
    const price = t.pricePerShare
    const shares = t.sharesTraded
    if (!Number.isFinite(price) || !Number.isFinite(shares) || price <= 0 || shares <= 0) continue
    const usd = price * shares
    const age = Math.max(0, now - t.timestamp)
    const side: 'BUY' | 'SELL' = (t.side ?? '').toUpperCase() === 'SELL' ? 'SELL' : 'BUY'

    // Weight by sqrt(usd) so 100x $1 wash trades don't overpower real size
    const mag = Math.sqrt(usd)
    if (age <= fastTauMs * 8) {
      const wFast = Math.exp(-age / fastTauMs)
      if (side === 'BUY') {
        fastBuySqrt += mag * wFast
        fastBuyUsd += usd * wFast
      } else {
        fastSellSqrt += mag * wFast
        fastSellUsd += usd * wFast
      }
    }
    if (age <= slowTauMs * 6) {
      slowTotalSqrt += mag * Math.exp(-age / slowTauMs)
    }

    // Cluster consecutive same-side trades
    const last = rawClusters[rawClusters.length - 1]
    if (last && last.side === side && t.timestamp - last.endTs <= clusterGapMs) {
      last.endTs = t.timestamp
      last.totalUsd += usd
      last.totalShares += shares
      last.printCount++
      if (t.proxyWallet) last.wallets.add(t.proxyWallet)
    } else {
      const wallets = new Set<string>()
      if (t.proxyWallet) wallets.add(t.proxyWallet)
      rawClusters.push({
        side,
        startTs: t.timestamp,
        endTs: t.timestamp,
        totalUsd: usd,
        totalShares: shares,
        printCount: 1,
        wallets,
      })
    }
  }

  const fastTotalSqrt = fastBuySqrt + fastSellSqrt
  const rawDir = fastTotalSqrt > EPS ? (fastBuySqrt - fastSellSqrt) / fastTotalSqrt : 0
  const fastRatePerSec = fastTotalSqrt / (fastTauMs / 1000)
  const slowRatePerSec = Math.max(EPS, slowTotalSqrt / (slowTauMs / 1000))
  const burstSpeedup = slowTotalSqrt > EPS ? fastRatePerSec / slowRatePerSec : 1
  const burstConfidence = clamp((burstSpeedup - 0.5) / 2.5, 0.25, 1)
  const hawkesImbalance = clamp(rawDir * burstConfidence, -1, 1)

  const fastBuyRate = fastBuyUsd / (fastTauMs / 1000)
  const fastSellRate = fastSellUsd / (fastTauMs / 1000)
  const twoSidedChurnRatio =
    fastBuyUsd + fastSellUsd > EPS
      ? (2 * Math.min(fastBuyUsd, fastSellUsd)) / (fastBuyUsd + fastSellUsd)
      : 0

  const metaOrders: MetaOrderCluster[] = rawClusters
    .filter((c) => c.totalUsd >= minClusterUsd)
    .map((c) => ({
      side: c.side,
      startTs: c.startTs,
      endTs: c.endTs,
      totalUsd: c.totalUsd,
      totalShares: c.totalShares,
      avgPrice: c.totalShares > 0 ? c.totalUsd / c.totalShares : 0,
      printCount: c.printCount,
      uniqueWallets: c.wallets.size,
    }))

  let clusterSigned = 0
  let clusterTotalUsd = 0
  for (const m of metaOrders) {
    const recency = Math.exp(-Math.max(0, now - m.endTs) / 180_000)
    const wUsd = m.totalUsd * recency
    clusterSigned += (m.side === 'BUY' ? 1 : -1) * wUsd
    clusterTotalUsd += m.totalUsd
  }
  const denom = metaOrders.reduce(
    (s, m) => s + m.totalUsd * Math.exp(-Math.max(0, now - m.endTs) / 180_000),
    0,
  )
  const clusterNetDirection = denom > EPS ? clamp(clusterSigned / denom, -1, 1) : 0

  return {
    hawkesImbalance,
    burstSpeedup,
    fastBuyRate,
    fastSellRate,
    metaOrders,
    clusterNetDirection,
    clusterTotalUsd,
    twoSidedChurnRatio,
  }
}

// ---------------------------------------------------------------------------
// 4. True Unsigned VPIN + Recency-Weighted Directional VSIP
// ---------------------------------------------------------------------------

export interface VolumeFlowMetrics {
  /** Unsigned VPIN toxicity in [0, 1]. High = informed adverse selection (DO NOT MAKE). */
  vpin: number
  /** Recency-weighted directional Volume-Synchronized Informed Pressure in [-1, 1]. */
  vsip: number
  bucketCount: number
  bucketSizeUsd: number
  available: boolean
}

export function computeVsipAndVpin(
  trades: Array<Pick<UserTrade, 'side' | 'pricePerShare' | 'sharesTraded' | 'timestamp'>>,
  trailingLimit = 12,
  explicitBucketSize?: number,
  windowMs = 900_000,
): VolumeFlowMetrics {
  if (trades.length === 0) {
    return { vpin: 0, vsip: 0, bucketCount: 0, bucketSizeUsd: 0, available: false }
  }

  const allSorted = [...trades].sort((a, b) => a.timestamp - b.timestamp)
  const latestTs = allSorted[allSorted.length - 1].timestamp
  const recentWindow =
    latestTs > 0 && windowMs > 0
      ? allSorted.filter((t) => latestTs - t.timestamp <= windowMs)
      : allSorted
  const sorted = recentWindow.length >= 4 ? recentWindow : allSorted

  const notionals: number[] = []
  let totalNotional = 0
  for (const t of sorted) {
    const n = t.pricePerShare * t.sharesTraded
    if (Number.isFinite(n) && n > 0) {
      totalNotional += n
      notionals.push(n)
    }
  }
  if (totalNotional <= EPS) {
    return { vpin: 0, vsip: 0, bucketCount: 0, bucketSizeUsd: 0, available: false }
  }

  let bucketSizeUsd: number
  if (explicitBucketSize && explicitBucketSize > 0) {
    bucketSizeUsd = explicitBucketSize
  } else if (notionals.length >= 6) {
    const s = [...notionals].sort((a, b) => a - b)
    const med = s.length % 2 === 1 ? s[s.length >> 1] : (s[(s.length >> 1) - 1] + s[s.length >> 1]) / 2
    // Stable bucket size anchored to typical clip size so adding 1 trade never rescales historical buckets
    const stable = clamp(med * 4, 50, 2_000)
    bucketSizeUsd = Math.min(stable, Math.max(50, totalNotional / 6))
  } else {
    bucketSizeUsd = Math.max(50, totalNotional / 40)
  }

  const buckets: Array<{ buy: number; sell: number }> = []
  let buyAcc = 0
  let sellAcc = 0
  for (const t of sorted) {
    const n = t.pricePerShare * t.sharesTraded
    if (!Number.isFinite(n) || n <= 0) continue
    const side = (t.side ?? '').toUpperCase()
    if (side === 'BUY') buyAcc += n
    else if (side === 'SELL') sellAcc += n
    else continue

    if (buyAcc + sellAcc >= bucketSizeUsd) {
      buckets.push({ buy: buyAcc, sell: sellAcc })
      buyAcc = 0
      sellAcc = 0
    }
  }

  // Include partial current bucket if we have meaningful volume and few completed buckets
  if (buckets.length === 0 && buyAcc + sellAcc >= 25) {
    buckets.push({ buy: buyAcc, sell: sellAcc })
  }

  if (buckets.length === 0) {
    return { vpin: 0, vsip: 0, bucketCount: 0, bucketSizeUsd, available: false }
  }

  const start = Math.max(0, buckets.length - trailingLimit)
  const slice = buckets.slice(start)
  let absSum = 0
  let volSum = 0
  let weightedNet = 0
  let weightVol = 0

  for (let i = 0; i < slice.length; i++) {
    const b = slice[i]
    const tot = b.buy + b.sell
    const diff = b.buy - b.sell
    absSum += Math.abs(diff)
    volSum += tot

    // Recency weighting inside trailing buckets (newest bucket gets 2x weight of oldest)
    const recencyW = Math.exp(-0.18 * (slice.length - 1 - i))
    weightedNet += diff * recencyW
    weightVol += tot * recencyW
  }

  const vpin = volSum > EPS ? clamp(absSum / volSum, 0, 1) : 0
  const vsip = weightVol > EPS ? clamp(weightedNet / weightVol, -1, 1) : 0
  return {
    vpin,
    vsip,
    bucketCount: slice.length,
    bucketSizeUsd,
    available: true,
  }
}

// ---------------------------------------------------------------------------
// 5. Kyle's Lambda & Effort-vs-Result (Absorption vs Vacuum)
// ---------------------------------------------------------------------------

export interface KyleAbsorptionMetrics {
  /** Signed directional conviction from price-impact / absorption in [-1, 1]. */
  signal: number
  /** Logit price change per $1,000 net flow. */
  kyleLambda: number
  /** True when heavy flow hit the touch without breaking price (hidden iceberg). */
  absorptionDetected: boolean
  absorptionDirection: 'BUY' | 'SELL' | 'NONE'
  /** True when net flow moved price aggressively on thin opposing depth. */
  vacuumBreakout: boolean
  available: boolean
}

export function computeKyleLambdaAndAbsorption(
  trades: Array<Pick<UserTrade, 'side' | 'pricePerShare' | 'sharesTraded' | 'timestamp'>>,
  bids: PriceLevel[],
  asks: PriceLevel[],
  now: number,
  windowMs = 60_000,
): KyleAbsorptionMetrics {
  const recent = trades
    .filter((t) => now - t.timestamp <= windowMs && t.pricePerShare > 0 && t.sharesTraded > 0)
    .sort((a, b) => a.timestamp - b.timestamp)

  if (recent.length < 4) {
    return {
      signal: 0,
      kyleLambda: 0,
      absorptionDetected: false,
      absorptionDirection: 'NONE',
      vacuumBreakout: false,
      available: false,
    }
  }

  const pStart = recent[0].pricePerShare
  const pEnd = recent[recent.length - 1].pricePerShare
  const dLogit = logit(pEnd) - logit(pStart)

  let signedUsd = 0
  let totalUsd = 0
  for (const t of recent) {
    const usd = t.pricePerShare * t.sharesTraded
    signedUsd += (t.side === 'BUY' ? 1 : -1) * usd
    totalUsd += usd
  }

  if (totalUsd < 50) {
    return {
      signal: 0,
      kyleLambda: 0,
      absorptionDetected: false,
      absorptionDirection: 'NONE',
      vacuumBreakout: false,
      available: false,
    }
  }

  const flowInK = signedUsd / 1000
  const kyleLambda = Math.abs(flowInK) > 0.05 ? dLogit / flowInK : 0

  const bestBidUsd = bids[0] ? bids[0].price * bids[0].size : 0
  const bestAskUsd = asks[0] ? asks[0].price * asks[0].size : 0

  // Absorption: strong one-sided aggressive flow ($200+), yet price refused to move against the absorber
  let absorptionDetected = false
  let absorptionDirection: 'BUY' | 'SELL' | 'NONE' = 'NONE'
  let signal = 0

  const flowRatio = signedUsd / totalUsd
  if (signedUsd <= -200 && flowRatio <= -0.35 && dLogit >= -0.03 && bestBidUsd >= 50) {
    // Sellers pounded the bid, bid held -> hidden BUYER absorbing
    absorptionDetected = true
    absorptionDirection = 'BUY'
    signal = clamp(Math.abs(flowRatio) * 0.85, 0, 1)
  } else if (signedUsd >= 200 && flowRatio >= 0.35 && dLogit <= 0.03 && bestAskUsd >= 50) {
    // Buyers lifted the ask, ask held -> hidden SELLER absorbing
    absorptionDetected = true
    absorptionDirection = 'SELL'
    signal = -clamp(Math.abs(flowRatio) * 0.85, 0, 1)
  } else {
    // Normal impact: positive Kyle's lambda confirms informed directional continuation
    const impactConfirm =
      kyleLambda > 0
        ? clamp(Math.tanh(signedUsd / 600) * clamp(kyleLambda / 0.5, 0.2, 1), -1, 1)
        : clamp(Math.tanh(signedUsd / 1000) * 0.3, -1, 1)
    signal = impactConfirm
  }

  const vacuumBreakout = !absorptionDetected && kyleLambda > 0.4 && Math.abs(dLogit) >= 0.06

  return {
    signal,
    kyleLambda,
    absorptionDetected,
    absorptionDirection,
    vacuumBreakout,
    available: true,
  }
}

// ---------------------------------------------------------------------------
// 6. Quant Violet Line Projection (Logit-Space Multi-Factor Lead Probability)
// ---------------------------------------------------------------------------

export interface QuantLeadInput {
  bids: PriceLevel[]
  asks: PriceLevel[]
  complementBook?: Pick<OrderBook, 'bids' | 'asks'> | null
  /** Multi-level OFI EMA in [-1, 1] from live microstructure tracker. */
  cleanOfi?: number
  /** Quote cancel asymmetry in [-1, 1] (+ = asks pulling faster than bids). */
  cancelSkew?: number
  /** Bid/Ask spoof scores in [0, 1]. */
  bidSpoofScore?: number
  askSpoofScore?: number
  /** Absorption reading direction & strength. */
  absorptionDir?: 'BUY' | 'SELL' | 'NONE'
  absorptionStrength?: number
  /** Recent trades for Hawkes + VSIP flow. */
  recentTrades?: Array<Pick<UserTrade, 'side' | 'pricePerShare' | 'sharesTraded' | 'timestamp' | 'proxyWallet'>>
  /** Optional exogenous model anchor (live sports/esports score prob). */
  exogenousProb?: number | null
  now?: number
}

export interface QuantLeadResult {
  /** Projected short-horizon probability (the Violet Line). */
  leadProb: number
  /** Delta vs direct midpoint, in cents. */
  deltaCents: number
  /** Logit-space composite score in [-1, 1]. */
  compositePressure: number
  /** Confidence [0, 1] based on signal agreement and low spoof noise. */
  confidence: number
  /** Complement-merged microprice. */
  microprice: number
  /** Distance-decayed book imbalance [-1, 1]. */
  weightedImbalance: number
  /** Hawkes burst imbalance [-1, 1]. */
  hawkesImbalance: number
  /** Unsigned VPIN toxicity [0, 1]. */
  vpin: number
  /** Concise human-readable drivers explaining the projection. */
  drivers: string[]
}

export function computeQuantLeadProjection(input: QuantLeadInput): QuantLeadResult {
  const now = input.now ?? Date.now()
  const merged = mergeComplementBook({ bids: input.bids, asks: input.asks }, input.complementBook)
  const directBestBid = merged.directBestBid
  const directBestAsk = merged.directBestAsk
  const directMid =
    directBestBid > 0 && directBestAsk < 1
      ? (directBestBid + directBestAsk) / 2
      : (merged.syntheticBestBid > 0 && merged.syntheticBestAsk < 1
          ? (merged.syntheticBestBid + merged.syntheticBestAsk) / 2
          : 0.5)

  const pressure = computeDistanceWeightedPressure(
    merged.bids,
    merged.asks,
    directMid,
    merged.syntheticSpread,
  )

  const trades = input.recentTrades ?? []
  const hawkes = computeHawkesAndClusters(trades, now)
  const flowVol = computeVsipAndVpin(trades, 10)

  const bidSpoof = clamp(input.bidSpoofScore ?? 0, 0, 1)
  const askSpoof = clamp(input.askSpoofScore ?? 0, 0, 1)

  // De-weight book pressure when the pushing side has active flash-wall spoofs
  const cleanImb =
    pressure.weightedImbalance > 0
      ? pressure.weightedImbalance * (1 - bidSpoof * 0.8)
      : pressure.weightedImbalance * (1 - askSpoof * 0.8)

  const cleanOfi = clamp(input.cleanOfi ?? 0, -1, 1)
  const cancelSkew = clamp(input.cancelSkew ?? 0, -1, 1)
  const absTerm =
    input.absorptionDir === 'BUY'
      ? clamp(input.absorptionStrength ?? 0, 0, 1)
      : input.absorptionDir === 'SELL'
        ? -clamp(input.absorptionStrength ?? 0, 0, 1)
        : 0

  // Blend real-time microstructure signals into unified pressure in [-1, 1]
  const compositePressure = clamp(
    0.28 * cleanOfi +
      0.24 * cleanImb +
      0.20 * hawkes.hawkesImbalance +
      0.13 * cancelSkew +
      0.08 * (flowVol.available ? flowVol.vsip : 0) +
      0.07 * absTerm,
    -1,
    1,
  )

  // Logit shift scales with spread + VPIN toxicity (toxic flow moves fair value further)
  const spreadFactor = clamp(merged.syntheticSpread / 0.04, 0.35, 2.2)
  const toxicityBoost = 1 + flowVol.vpin * 0.55
  const baseLogit = logit(pressure.microprice)
  const logitShift = compositePressure * 0.14 * spreadFactor * toxicityBoost

  let projected = invLogit(baseLogit + logitShift)

  // Gentle pull toward exogenous live-match anchor when one exists (capped to keep Violet responsive to CLOB)
  if (input.exogenousProb != null && Number.isFinite(input.exogenousProb)) {
    const exo = clamp(input.exogenousProb, 0.01, 0.99)
    // Only pull when microstructure and exogenous direction do not strongly contradict, or softly 15%
    projected = invLogit(0.85 * logit(projected) + 0.15 * logit(exo))
  }

  projected = clamp(projected, 0.001, 0.999)
  const deltaCents = (projected - directMid) * 100

  // Agreement / confidence
  const signs = [cleanOfi, cleanImb, hawkes.hawkesImbalance, cancelSkew].filter((v) => Math.abs(v) >= 0.1)
  const sameSign =
    signs.length > 0 && compositePressure !== 0
      ? signs.filter((v) => Math.sign(v) === Math.sign(compositePressure)).length / signs.length
      : 0.3
  const spoofPenalty = Math.max(bidSpoof, askSpoof) * 0.45
  const confidence = clamp(sameSign * (0.4 + 0.6 * Math.abs(compositePressure)) - spoofPenalty, 0, 1)

  const drivers: string[] = [`Micro ${(pressure.microprice * 100).toFixed(1)}¢`]
  if (Math.abs(cleanOfi) >= 0.12) drivers.push(`OFI ${cleanOfi > 0 ? '+' : ''}${(cleanOfi * 100).toFixed(0)}%`)
  if (Math.abs(cancelSkew) >= 0.15) {
    drivers.push(cancelSkew > 0 ? 'Ask Pull' : 'Bid Pull')
  }
  if (Math.abs(hawkes.hawkesImbalance) >= 0.15) {
    drivers.push(`Hawkes ${hawkes.hawkesImbalance > 0 ? 'Buy' : 'Sell'} ${hawkes.burstSpeedup.toFixed(1)}x`)
  }
  if (flowVol.available && flowVol.vpin >= 0.65) {
    drivers.push(`VPIN ${(flowVol.vpin * 100).toFixed(0)}%`)
  }
  if (input.absorptionDir && input.absorptionDir !== 'NONE') {
    drivers.push(`${input.absorptionDir} Iceberg`)
  }
  if (bidSpoof >= 0.45 || askSpoof >= 0.45) {
    drivers.push('⚠ Spoof Filter')
  }

  return {
    leadProb: projected,
    deltaCents,
    compositePressure,
    confidence,
    microprice: pressure.microprice,
    weightedImbalance: cleanImb,
    hawkesImbalance: hawkes.hawkesImbalance,
    vpin: flowVol.vpin,
    drivers,
  }
}

// ---------------------------------------------------------------------------
// 7. Actionable Execution Decision (BUY / SELL / MAKER / HOLD)
// ---------------------------------------------------------------------------

export type ExecutionAction =
  | 'TAKER_BUY'
  | 'TAKER_SELL'
  | 'MAKER_BUY'
  | 'MAKER_SELL'
  | 'NO_TRADE'

export type VpinRegime =
  | 'CALM_MAKER'
  | 'BALANCED'
  | 'TOXIC_TAKER_ONLY'
  | 'CHAOS_STAND_ASIDE'

export interface ExecutionDecision {
  action: ExecutionAction
  direction: 'BUY' | 'SELL' | 'HOLD'
  route: 'DIRECT' | 'COMPLEMENT'
  /** Fair value estimate used for pricing (0..1). */
  fairProb: number
  /** Exact recommended limit price (0..1). */
  targetPrice: number
  /** Size-aware executable VWAP across the merged book for `recommendedUsd` (0..1). */
  executableVwap: number
  /** Slippage of executable VWAP vs touch in cents (>= 0). */
  slippageCents: number
  /** Gross edge vs executable price in cents. */
  grossEdgeCents: number
  /** Estimated fee + slippage hurdle in cents. */
  costHurdleCents: number
  /** Net expected edge in cents after fees & spread. */
  netEdgeCents: number
  /** Recommended Quarter-Kelly USD size capped by fillable depth. */
  recommendedUsd: number
  /** Maximum depth fillable within 2 ticks of touch (USD). */
  fillableNearTouchUsd: number
  vpinRegime: VpinRegime
  /** Take-profit exit target when mean-reverting or after stream catches up. */
  takeProfitPrice: number | null
  invalidationPrice: number | null
  rationale: string
  /** Taker fee charged in cents/share (`0` for maker actions). */
  feeCents?: number
  /** Resolved taker fee rate in basis points for this market. */
  feeRateBps?: number
  /** Expected adverse drift cost in cents during live in-play `secondsDelay`. */
  delayCostCents?: number
  /** Live in-play marketable order delay in seconds (`0` when instant). */
  secondsDelay?: number
  /** Active minimum tick size (`0.01` or `0.001`). */
  tickSize?: number
  /** Polymarket displayed-price mode (`MIDPOINT` when spread <= 10c, else `LAST_TRADE`). */
  displayedPriceMode?: 'MIDPOINT' | 'LAST_TRADE'
  /** Realized adverse selection reserve in cents/share (`AS_h`) charged to makers. */
  adverseSelectionCents?: number
  /** Whether toxicity regime was derived from realized trade markouts or VPIN fallback. */
  toxicitySource?: 'MARKOUT' | 'VPIN_FALLBACK'
  /** Truth Engine 80% credible band [lo, hi] in probability space (0..1). */
  fairBand80?: [number, number]
  /** Truth Engine posterior 1-sigma uncertainty in cents. */
  fairSigmaCents?: number
  /** Active market regime detected by `detectMarketRegime`. */
  regime?: MarketRegime
}

function walkMergedLevelsUsd(
  levels: PriceLevel[],
  targetUsd: number,
): { vwap: number | null; filledUsd: number; worstPrice: number | null } {
  if (levels.length === 0 || targetUsd <= 0) {
    return { vwap: null, filledUsd: 0, worstPrice: null }
  }
  let remainingUsd = targetUsd
  let spentUsd = 0
  let shares = 0
  let worstPrice: number | null = null
  for (const l of levels) {
    if (l.price <= 0 || l.price >= 1 || l.size <= EPS) continue
    const levelUsd = l.price * l.size
    const takeUsd = Math.min(remainingUsd, levelUsd)
    const takeShares = takeUsd / l.price
    spentUsd += takeUsd
    shares += takeShares
    remainingUsd -= takeUsd
    worstPrice = l.price
    if (remainingUsd <= 0.01) break
  }
  if (shares <= EPS) return { vwap: null, filledUsd: 0, worstPrice: null }
  return { vwap: spentUsd / shares, filledUsd: spentUsd, worstPrice }
}

function nearTouchUsd(levels: PriceLevel[], touch: number, maxTicksDist = 0.02): number {
  let usd = 0
  for (const l of levels) {
    if (l.price <= 0 || l.size <= 0) continue
    if (Math.abs(l.price - touch) <= maxTicksDist + 1e-9) {
      usd += l.price * l.size
    }
  }
  return usd
}

export function evaluateExecutionDecision(params: {
  book: Pick<OrderBook, 'bids' | 'asks'>
  complementBook?: Pick<OrderBook, 'bids' | 'asks'> | null
  fairProb: number
  vpin: number
  conviction: number
  bidSpoofScore?: number
  askSpoofScore?: number
  sweepDetected?: boolean
  exogenousEdgeCents?: number | null
  bankrollUsd?: number
  maxTradeUsd?: number
  takerFeeBps?: number
  tickSize?: number
  secondsDelay?: number
  minOrderShares?: number
  lastTradePrice?: number | null
  markoutSummary?: MarkoutSummary | null
  truthEstimate?: TruthEstimate | null
  uncertaintyK?: number
}): ExecutionDecision {
  const bankrollUsd = params.bankrollUsd ?? 250
  const maxTradeUsd = params.maxTradeUsd ?? 50
  const feeBps = params.takerFeeBps ?? 100
  const tickSize = params.tickSize && params.tickSize > 0 ? params.tickSize : 0.01
  const minOrderShares = params.minOrderShares && params.minOrderShares > 0 ? params.minOrderShares : 5
  const bidSpoof = params.bidSpoofScore ?? 0
  const askSpoof = params.askSpoofScore ?? 0
  const truth = params.truthEstimate ?? null
  const useMarkout = Boolean(params.markoutSummary?.available)
  const toxicitySource: 'MARKOUT' | 'VPIN_FALLBACK' = useMarkout ? 'MARKOUT' : 'VPIN_FALLBACK'
  const toxicityScalar = useMarkout
    ? clamp(params.markoutSummary!.toxicityPercentile / 100, 0, 1)
    : clamp(params.vpin, 0, 1)
  const makerAsReserve = useMarkout
    ? Math.max(0.15, params.markoutSummary!.adverseSelectionCents)
    : 0.15

  const merged = mergeComplementBook(params.book, params.complementBook)
  const bestBid = merged.syntheticBestBid
  const bestAsk = merged.syntheticBestAsk
  const spread = merged.syntheticSpread
  const fair = clamp(truth ? truth.fair : params.fairProb, 0.005, 0.995)
  const bandHurdleCents = truth ? Math.max(1.0, (params.uncertaintyK ?? 0.75) * truth.sigmaCents) : 1.0
  const allowTaker = truth ? truth.allowTaker : true
  const allowMaker = truth ? truth.allowPassiveQuoting : true
  const truthMeta = truth
    ? {
        fairBand80: truth.ci80,
        fairSigmaCents: truth.sigmaCents,
        regime: truth.regime,
      }
    : {}

  const delay = estimateInPlayDelayCost({
    secondsDelay: params.secondsDelay ?? 0,
    spread,
    toxicity: toxicityScalar,
  })
  const disp = getPolymarketDisplayedPrice({
    bestBid,
    bestAsk,
    lastTradePrice: params.lastTradePrice,
  })

  let vpinRegime: VpinRegime = 'BALANCED'
  if (bidSpoof >= 0.6 && askSpoof >= 0.6) {
    vpinRegime = 'CHAOS_STAND_ASIDE'
  } else if (useMarkout) {
    const mReg = params.markoutSummary!.regime
    if (mReg === 'TOXIC_TAKER_ONLY') vpinRegime = 'TOXIC_TAKER_ONLY'
    else if (mReg === 'CALM_MAKER' && spread >= Math.max(0.015, tickSize * 1.5)) vpinRegime = 'CALM_MAKER'
    else vpinRegime = 'BALANCED'
  } else if (params.vpin >= 0.72) {
    vpinRegime = 'TOXIC_TAKER_ONLY'
  } else if (params.vpin <= 0.45 && spread >= Math.max(0.015, tickSize * 1.5)) {
    vpinRegime = 'CALM_MAKER'
  }

  if (bestBid <= 0 || bestAsk >= 1 || spread > 0.20) {
    return {
      action: 'NO_TRADE',
      direction: 'HOLD',
      route: 'DIRECT',
      fairProb: fair,
      targetPrice: fair,
      executableVwap: fair,
      slippageCents: 0,
      grossEdgeCents: 0,
      costHurdleCents: spread * 100,
      netEdgeCents: 0,
      recommendedUsd: 0,
      fillableNearTouchUsd: 0,
      vpinRegime: 'CHAOS_STAND_ASIDE',
      takeProfitPrice: null,
      invalidationPrice: null,
      rationale: spread > 0.20 ? `Spread too wide (${(spread * 100).toFixed(1)}¢)` : 'Book empty / one-sided',
      feeCents: 0,
      feeRateBps: feeBps,
      delayCostCents: delay.delayCostCents,
      secondsDelay: delay.secondsDelay,
      tickSize,
      displayedPriceMode: disp.mode,
      adverseSelectionCents: makerAsReserve,
      toxicitySource,
      ...truthMeta,
    }
  }

  if (truth && (truth.regime === 'RESOLVED' || truth.regime === 'SETTLING')) {
    return {
      action: 'NO_TRADE',
      direction: 'HOLD',
      route: 'DIRECT',
      fairProb: fair,
      targetPrice: (bestBid + bestAsk) / 2,
      executableVwap: (bestBid + bestAsk) / 2,
      slippageCents: 0,
      grossEdgeCents: 0,
      costHurdleCents: spread * 100,
      netEdgeCents: 0,
      recommendedUsd: 0,
      fillableNearTouchUsd: 0,
      vpinRegime,
      takeProfitPrice: null,
      invalidationPrice: null,
      rationale: `Market is ${truth.regime} — ${truth.regimeReason}`,
      feeCents: 0,
      feeRateBps: feeBps,
      delayCostCents: delay.delayCostCents,
      secondsDelay: delay.secondsDelay,
      tickSize,
      displayedPriceMode: disp.mode,
      adverseSelectionCents: makerAsReserve,
      toxicitySource,
      ...truthMeta,
    }
  }

  const buyTakerFee = estimateTakerFeeCents(bestAsk, feeBps)
  const sellTakerFee = estimateTakerFeeCents(bestBid, feeBps)

  // Gross & net edges vs immediate touch (including quadratic taker fee + live delay drift)
  const takerBuyGross = (fair - bestAsk) * 100
  const takerSellGross = (bestBid - fair) * 100
  const takerBuyNet = takerBuyGross - buyTakerFee - delay.delayCostCents - 0.25
  const takerSellNet = takerSellGross - sellTakerFee - delay.delayCostCents - 0.25

  // Maker quote prices respecting dynamic CLOB tick size (0.01 or 0.001) & empirical AS reserve
  const makerBidPrice = computeMakerQuotePrice({ side: 'BUY', bestBid, bestAsk, tickSize })
  const makerAskPrice = computeMakerQuotePrice({ side: 'SELL', bestBid, bestAsk, tickSize })
  const makerBuyNet = (fair - makerBidPrice) * 100 - makerAsReserve
  const makerSellNet = (makerAskPrice - fair) * 100 - makerAsReserve

  const fillableAskUsd = nearTouchUsd(merged.asks, bestAsk)
  const fillableBidUsd = nearTouchUsd(merged.bids, bestBid)

  const isBuyPreferred = fair > (bestBid + bestAsk) / 2
  const midRef = (bestBid + bestAsk) * 0.5
  const kellyFair = truth ? clamp(midRef + truth.kellyShrinkage * (fair - midRef), 0.005, 0.995) : fair
  const absExo = Math.abs(params.exogenousEdgeCents ?? 0)
  // When in-play delay locks takers >= 2s, prefer passive quoting unless toxicity/edge forces urgency
  const urgentTaker = delay.canSnipeStaleBook
    ? toxicityScalar >= 0.62 || Boolean(params.sweepDetected) || absExo >= 3.0
    : toxicityScalar >= 0.72 || absExo >= 5.0

  // Quarter-Kelly sizing
  const kellySize = (winProb: number, entryPrice: number, capDepth: number, toxicPenalty = 1): number => {
    const p = clamp(winProb, 0.01, 0.99)
    const c = clamp(entryPrice, 0.01, 0.99)
    if (p <= c) return 0
    const fullKelly = (p - c) / (1 - c)
    const quarterKellyUsd = bankrollUsd * fullKelly * 0.25 * toxicPenalty
    return Math.round(clamp(quarterKellyUsd, 0, Math.min(maxTradeUsd, Math.max(5, capDepth * 0.4))))
  }

  const applyMinOrderSize = (
    usd: number,
    execPrice: number,
    capDepth: number,
  ): { ok: boolean; usd: number; minUsdRequired: number } => {
    const chk = checkMinOrderSize(usd, execPrice, minOrderShares)
    if (chk.ok) return { ok: true, usd, minUsdRequired: chk.minUsdRequired }
    const maxAllowed = Math.min(maxTradeUsd, Math.max(0, capDepth * 0.4))
    const bumped = Math.ceil(chk.minUsdRequired)
    if (usd > 0 && bumped <= maxAllowed && bumped <= bankrollUsd) {
      return { ok: true, usd: bumped, minUsdRequired: chk.minUsdRequired }
    }
    return { ok: false, usd: 0, minUsdRequired: chk.minUsdRequired }
  }

  if (vpinRegime === 'CHAOS_STAND_ASIDE') {
    return {
      action: 'NO_TRADE',
      direction: 'HOLD',
      route: 'DIRECT',
      fairProb: fair,
      targetPrice: (bestBid + bestAsk) / 2,
      executableVwap: (bestBid + bestAsk) / 2,
      slippageCents: 0,
      grossEdgeCents: 0,
      costHurdleCents: 0,
      netEdgeCents: 0,
      recommendedUsd: 0,
      fillableNearTouchUsd: Math.min(fillableAskUsd, fillableBidUsd),
      vpinRegime,
      takeProfitPrice: null,
      invalidationPrice: null,
      rationale: 'Two-sided spoofing detected — stand aside',
      feeCents: 0,
      feeRateBps: feeBps,
      delayCostCents: delay.delayCostCents,
      secondsDelay: delay.secondsDelay,
      tickSize,
      displayedPriceMode: disp.mode,
      ...truthMeta,
    }
  }

  const takerNetBar = delay.canSnipeStaleBook ? 2.2 : 2.5
  let minOrderBlockNote: string | null = null
  let regimeOrBandNote: string | null = null

  if (isBuyPreferred) {
    if (allowTaker && takerBuyNet >= 1.2 && (urgentTaker || takerBuyNet >= takerNetBar) && bidSpoof < 0.6) {
      const rawSize = kellySize(kellyFair, bestAsk, fillableAskUsd, 1)
      const walk = walkMergedLevelsUsd(merged.asks, Math.max(5, rawSize))
      const vwap = walk.vwap ?? bestAsk
      const slipCents = Math.max(0, (vwap - bestAsk) * 100)
      const vwapFee = estimateTakerFeeCents(vwap, feeBps)
      const vwapNet = (fair - vwap) * 100 - vwapFee - delay.delayCostCents - 0.25
      const minCheck = applyMinOrderSize(Math.min(rawSize, Math.round(walk.filledUsd)), vwap, fillableAskUsd)
      if (vwapNet >= bandHurdleCents && rawSize > 0 && minCheck.ok) {
        const takeProfitPrice = roundToTick(clamp(fair - tickSize * 0.5, vwap + tickSize, 0.995), tickSize)
        const delayTag = delay.secondsDelay > 0 ? ` + ${delay.delayCostCents.toFixed(1)}¢ delay` : ''
        return {
          action: 'TAKER_BUY',
          direction: 'BUY',
          route: merged.cheaperBuyRoute,
          fairProb: fair,
          targetPrice: roundToTick(walk.worstPrice ?? bestAsk, tickSize),
          executableVwap: vwap,
          slippageCents: slipCents,
          grossEdgeCents: (fair - vwap) * 100,
          costHurdleCents: vwapFee + delay.delayCostCents + 0.25 + slipCents,
          netEdgeCents: vwapNet,
          recommendedUsd: minCheck.usd,
          fillableNearTouchUsd: fillableAskUsd,
          vpinRegime,
          takeProfitPrice,
          invalidationPrice: roundToTick(clamp(bestBid - Math.max(0.02, spread), 0.001, 0.999), tickSize),
          rationale:
            merged.cheaperBuyRoute === 'COMPLEMENT'
              ? `Sweep via SELL NO (${merged.buyImprovementCents.toFixed(1)}¢ cheaper than YES ask, VWAP ${(vwap * 100).toFixed(1)}¢)`
              : `Taker BUY VWAP ${(vwap * 100).toFixed(1)}¢ clears ${vwapFee.toFixed(1)}¢ fee${delayTag} (+${vwapNet.toFixed(1)}¢ net)`,
          feeCents: vwapFee,
          feeRateBps: feeBps,
          delayCostCents: delay.delayCostCents,
          secondsDelay: delay.secondsDelay,
          tickSize,
          displayedPriceMode: disp.mode,
          adverseSelectionCents: makerAsReserve,
          toxicitySource,
          ...truthMeta,
        }
      }
      if (vwapNet >= 1.0 && vwapNet < bandHurdleCents && truth) {
        regimeOrBandNote = `Net edge (${vwapNet.toFixed(1)}¢) inside 80% fair uncertainty band (±${truth.sigmaCents.toFixed(1)}¢)`
      } else if (vwapNet >= 1.0 && rawSize > 0 && !minCheck.ok) {
        minOrderBlockNote = `Size below CLOB ${minOrderShares}-share minimum ($${minCheck.minUsdRequired.toFixed(2)} req)`
      }
    } else if (!allowTaker && takerBuyNet >= 1.2 && truth) {
      regimeOrBandNote = `${truth.regime} (${truth.regimeReason}) blocks delayed taker orders`
    }
    if (allowMaker && makerBuyNet >= bandHurdleCents && vpinRegime !== 'TOXIC_TAKER_ONLY' && bidSpoof < 0.5 && params.conviction >= 25) {
      const rawMakerSize = kellySize(kellyFair, makerBidPrice, fillableAskUsd, 1 - toxicityScalar * 0.4)
      const minCheck = applyMinOrderSize(rawMakerSize, makerBidPrice, Math.max(fillableBidUsd, fillableAskUsd))
      if (minCheck.ok) {
        const takeProfitPrice = roundToTick(clamp(Math.max(fair, bestAsk), makerBidPrice + tickSize, 0.995), tickSize)
        const safetyLabel = useMarkout
          ? `${params.markoutSummary!.primaryHorizon} mk ${params.markoutSummary!.primaryMeanCents >= 0 ? '+' : ''}${params.markoutSummary!.primaryMeanCents.toFixed(2)}¢ safe`
          : `VPIN ${(params.vpin * 100).toFixed(0)}% safe`
        return {
          action: 'MAKER_BUY',
          direction: 'BUY',
          route: 'DIRECT',
          fairProb: fair,
          targetPrice: makerBidPrice,
          executableVwap: makerBidPrice,
          slippageCents: 0,
          grossEdgeCents: (fair - makerBidPrice) * 100,
          costHurdleCents: makerAsReserve,
          netEdgeCents: makerBuyNet,
          recommendedUsd: minCheck.usd,
          fillableNearTouchUsd: fillableBidUsd,
          vpinRegime,
          takeProfitPrice,
          invalidationPrice: roundToTick(clamp(makerBidPrice - 0.03, 0.001, 0.999), tickSize),
          rationale: `Post-Only Maker BID @ ${(makerBidPrice * 100).toFixed(1)}¢ (0% fee, ${safetyLabel})`,
          feeCents: 0,
          feeRateBps: feeBps,
          delayCostCents: 0,
          secondsDelay: delay.secondsDelay,
          tickSize,
          displayedPriceMode: disp.mode,
          adverseSelectionCents: makerAsReserve,
          toxicitySource,
          ...truthMeta,
        }
      }
      minOrderBlockNote = `Maker size below CLOB ${minOrderShares}-share minimum ($${minCheck.minUsdRequired.toFixed(2)} req)`
    } else if (!allowMaker && makerBuyNet >= 1.0 && truth && !regimeOrBandNote) {
      regimeOrBandNote = `${truth.regime} (${truth.regimeReason}) — pull passive quotes`
    } else if (makerBuyNet >= 1.0 && makerBuyNet < bandHurdleCents && truth && !regimeOrBandNote) {
      regimeOrBandNote = `Maker edge (${makerBuyNet.toFixed(1)}¢) inside 80% fair uncertainty band (±${truth.sigmaCents.toFixed(1)}¢)`
    }
  } else {
    if (allowTaker && takerSellNet >= 1.2 && (urgentTaker || takerSellNet >= takerNetBar) && askSpoof < 0.6) {
      const rawSize = kellySize(1 - kellyFair, 1 - bestBid, fillableBidUsd, 1)
      const walk = walkMergedLevelsUsd(merged.bids, Math.max(5, rawSize))
      const vwap = walk.vwap ?? bestBid
      const slipCents = Math.max(0, (bestBid - vwap) * 100)
      const vwapFee = estimateTakerFeeCents(vwap, feeBps)
      const vwapNet = (vwap - fair) * 100 - vwapFee - delay.delayCostCents - 0.25
      const minCheck = applyMinOrderSize(Math.min(rawSize, Math.round(walk.filledUsd)), 1 - vwap, fillableBidUsd)
      if (vwapNet >= bandHurdleCents && rawSize > 0 && minCheck.ok) {
        const takeProfitPrice = roundToTick(clamp(fair + tickSize * 0.5, 0.005, vwap - tickSize), tickSize)
        const delayTag = delay.secondsDelay > 0 ? ` + ${delay.delayCostCents.toFixed(1)}¢ delay` : ''
        return {
          action: 'TAKER_SELL',
          direction: 'SELL',
          route: merged.cheaperSellRoute,
          fairProb: fair,
          targetPrice: roundToTick(walk.worstPrice ?? bestBid, tickSize),
          executableVwap: vwap,
          slippageCents: slipCents,
          grossEdgeCents: (vwap - fair) * 100,
          costHurdleCents: vwapFee + delay.delayCostCents + 0.25 + slipCents,
          netEdgeCents: vwapNet,
          recommendedUsd: minCheck.usd,
          fillableNearTouchUsd: fillableBidUsd,
          vpinRegime,
          takeProfitPrice,
          invalidationPrice: roundToTick(clamp(bestAsk + Math.max(0.02, spread), 0.001, 0.999), tickSize),
          rationale:
            merged.cheaperSellRoute === 'COMPLEMENT'
              ? `Sell via BUY NO (${merged.sellImprovementCents.toFixed(1)}¢ better than hitting YES bid, VWAP ${(vwap * 100).toFixed(1)}¢)`
              : `Taker SELL VWAP ${(vwap * 100).toFixed(1)}¢ clears ${vwapFee.toFixed(1)}¢ fee${delayTag} (+${vwapNet.toFixed(1)}¢ net)`,
          feeCents: vwapFee,
          feeRateBps: feeBps,
          delayCostCents: delay.delayCostCents,
          secondsDelay: delay.secondsDelay,
          tickSize,
          displayedPriceMode: disp.mode,
          adverseSelectionCents: makerAsReserve,
          toxicitySource,
          ...truthMeta,
        }
      }
      if (vwapNet >= 1.0 && vwapNet < bandHurdleCents && truth) {
        regimeOrBandNote = `Net edge (${vwapNet.toFixed(1)}¢) inside 80% fair uncertainty band (±${truth.sigmaCents.toFixed(1)}¢)`
      } else if (vwapNet >= 1.0 && rawSize > 0 && !minCheck.ok) {
        minOrderBlockNote = `Size below CLOB ${minOrderShares}-share minimum ($${minCheck.minUsdRequired.toFixed(2)} req)`
      }
    } else if (!allowTaker && takerSellNet >= 1.2 && truth) {
      regimeOrBandNote = `${truth.regime} (${truth.regimeReason}) blocks delayed taker orders`
    }
    if (allowMaker && makerSellNet >= bandHurdleCents && vpinRegime !== 'TOXIC_TAKER_ONLY' && askSpoof < 0.5 && params.conviction >= 25) {
      const rawMakerSize = kellySize(1 - kellyFair, 1 - makerAskPrice, fillableBidUsd, 1 - toxicityScalar * 0.4)
      const minCheck = applyMinOrderSize(rawMakerSize, 1 - makerAskPrice, Math.max(fillableAskUsd, fillableBidUsd))
      if (minCheck.ok) {
        const takeProfitPrice = roundToTick(clamp(Math.min(fair, bestBid), 0.005, makerAskPrice - tickSize), tickSize)
        const safetyLabel = useMarkout
          ? `${params.markoutSummary!.primaryHorizon} mk ${params.markoutSummary!.primaryMeanCents >= 0 ? '+' : ''}${params.markoutSummary!.primaryMeanCents.toFixed(2)}¢ safe`
          : `VPIN ${(params.vpin * 100).toFixed(0)}% safe`
        return {
          action: 'MAKER_SELL',
          direction: 'SELL',
          route: 'DIRECT',
          fairProb: fair,
          targetPrice: makerAskPrice,
          executableVwap: makerAskPrice,
          slippageCents: 0,
          grossEdgeCents: (makerAskPrice - fair) * 100,
          costHurdleCents: makerAsReserve,
          netEdgeCents: makerSellNet,
          recommendedUsd: minCheck.usd,
          fillableNearTouchUsd: fillableAskUsd,
          vpinRegime,
          takeProfitPrice,
          invalidationPrice: roundToTick(clamp(makerAskPrice + 0.03, 0.001, 0.999), tickSize),
          rationale: `Post-Only Maker ASK @ ${(makerAskPrice * 100).toFixed(1)}¢ (0% fee, ${safetyLabel})`,
          feeCents: 0,
          feeRateBps: feeBps,
          delayCostCents: 0,
          secondsDelay: delay.secondsDelay,
          tickSize,
          displayedPriceMode: disp.mode,
          adverseSelectionCents: makerAsReserve,
          toxicitySource,
          ...truthMeta,
        }
      }
      minOrderBlockNote = `Maker size below CLOB ${minOrderShares}-share minimum ($${minCheck.minUsdRequired.toFixed(2)} req)`
    } else if (!allowMaker && makerSellNet >= 1.0 && truth && !regimeOrBandNote) {
      regimeOrBandNote = `${truth.regime} (${truth.regimeReason}) — pull passive quotes`
    } else if (makerSellNet >= 1.0 && makerSellNet < bandHurdleCents && truth && !regimeOrBandNote) {
      regimeOrBandNote = `Maker edge (${makerSellNet.toFixed(1)}¢) inside 80% fair uncertainty band (±${truth.sigmaCents.toFixed(1)}¢)`
    }
  }

  const bestNet = Math.max(takerBuyNet, takerSellNet, makerBuyNet, makerSellNet)
  const relevantTakerFee = isBuyPreferred ? buyTakerFee : sellTakerFee
  return {
    action: 'NO_TRADE',
    direction: 'HOLD',
    route: 'DIRECT',
    fairProb: fair,
    targetPrice: (bestBid + bestAsk) / 2,
    executableVwap: (bestBid + bestAsk) / 2,
    slippageCents: 0,
    grossEdgeCents: Math.max(takerBuyGross, takerSellGross),
    costHurdleCents: relevantTakerFee + delay.delayCostCents + 0.25,
    netEdgeCents: bestNet,
    recommendedUsd: 0,
    fillableNearTouchUsd: Math.min(fillableAskUsd, fillableBidUsd),
    vpinRegime,
    takeProfitPrice: null,
    invalidationPrice: null,
    rationale:
      regimeOrBandNote
        ? regimeOrBandNote
        : minOrderBlockNote
          ? minOrderBlockNote
          : vpinRegime === 'TOXIC_TAKER_ONLY' && bestNet < 1.2
            ? useMarkout
              ? `Adverse ${params.markoutSummary!.primaryHorizon} markout (${params.markoutSummary!.primaryMeanCents >= 0 ? '+' : ''}${params.markoutSummary!.primaryMeanCents.toFixed(2)}¢, P${params.markoutSummary!.toxicityPercentile.toFixed(0)}) — toxic flow, edge too thin`
              : `High VPIN (${(params.vpin * 100).toFixed(0)}%) — toxic flow, edge too thin to cross spread`
            : delay.secondsDelay >= 2 && bestNet < 1.2
              ? `${delay.secondsDelay}s in-play delay + fee hurdle (${(relevantTakerFee + delay.delayCostCents).toFixed(1)}¢) exceeds gross edge`
              : `Net edge (${bestNet.toFixed(1)}¢) below execution hurdle`,
    feeCents: relevantTakerFee,
    feeRateBps: feeBps,
    delayCostCents: delay.delayCostCents,
    secondsDelay: delay.secondsDelay,
    tickSize,
    displayedPriceMode: disp.mode,
    adverseSelectionCents: makerAsReserve,
    toxicitySource,
    ...truthMeta,
  }
}

// ---------------------------------------------------------------------------
// 8. Feed-to-Book Latency Reaction Window (Exact Moment to Snipe vs Wait)
// ---------------------------------------------------------------------------

export type ReactionWindowState =
  | 'SNIPE_OPEN'
  | 'MAKERS_FADED'
  | 'MODEL_EDGE'
  | 'PRICED_IN'
  | 'IDLE'

export interface EventReactionWindow {
  state: ReactionWindowState
  direction: 'BUY' | 'SELL' | 'HOLD'
  edgeCents: number
  msSinceEvent: number | null
  msSinceBookMove: number | null
  /** Positive when the live score changed AFTER the book last moved (stale quotes!). */
  isBookStaleAfterEvent: boolean
  detail: string
}

export function computeEventReactionWindow(params: {
  now: number
  lastEventChangeAt: number | null
  lastBookMoveAt: number | null
  exogenousProb: number | null
  bestBid: number
  bestAsk: number
  fillableBidUsd: number
  fillableAskUsd: number
  cancelSkew: number
  snipeWindowMs?: number
  secondsDelay?: number
  feedLag?: FeedLagStats | null
}): EventReactionWindow {
  const snipeWindowMs = params.snipeWindowMs ?? 15_000
  const spread = Math.max(0, params.bestAsk - params.bestBid)
  const delay = estimateInPlayDelayCost({ secondsDelay: params.secondsDelay ?? 0, spread })
  const msSinceEvent =
    params.lastEventChangeAt != null && params.lastEventChangeAt > 0
      ? Math.max(0, params.now - params.lastEventChangeAt)
      : null
  const msSinceBookMove =
    params.lastBookMoveAt != null && params.lastBookMoveAt > 0
      ? Math.max(0, params.now - params.lastBookMoveAt)
      : null

  if (params.exogenousProb == null || !Number.isFinite(params.exogenousProb) || params.bestBid <= 0 || params.bestAsk >= 1) {
    return {
      state: 'IDLE',
      direction: 'HOLD',
      edgeCents: 0,
      msSinceEvent,
      msSinceBookMove,
      isBookStaleAfterEvent: false,
      detail: 'Awaiting live match feed & two-sided CLOB depth',
    }
  }

  const buyEdge = (params.exogenousProb - params.bestAsk) * 100
  const sellEdge = (params.bestBid - params.exogenousProb) * 100
  const direction: 'BUY' | 'SELL' | 'HOLD' =
    buyEdge >= 1.8 && buyEdge >= sellEdge ? 'BUY' : sellEdge >= 1.8 ? 'SELL' : 'HOLD'
  const edgeCents = direction === 'BUY' ? buyEdge : direction === 'SELL' ? sellEdge : 0

  const isFreshEvent = msSinceEvent != null && msSinceEvent <= snipeWindowMs
  const isBookStaleAfterEvent =
    params.lastEventChangeAt != null &&
    (params.lastBookMoveAt == null || params.lastEventChangeAt > params.lastBookMoveAt)

  if (direction === 'HOLD') {
    return {
      state: isFreshEvent ? 'PRICED_IN' : 'IDLE',
      direction: 'HOLD',
      edgeCents: 0,
      msSinceEvent,
      msSinceBookMove,
      isBookStaleAfterEvent: false,
      detail: isFreshEvent
        ? `Event ${(msSinceEvent! / 1000).toFixed(1)}s ago already priced into touch`
        : 'Market touch aligned with live model',
    }
  }

  const touchDepth = direction === 'BUY' ? params.fillableAskUsd : params.fillableBidUsd
  const makersPulled =
    spread >= 0.06 ||
    touchDepth < 25 ||
    (direction === 'BUY' ? params.cancelSkew > 0.35 : params.cancelSkew < -0.35)

  if (makersPulled) {
    return {
      state: 'MAKERS_FADED',
      direction,
      edgeCents,
      msSinceEvent,
      msSinceBookMove,
      isBookStaleAfterEvent,
      detail: `Makers pulled ${direction === 'BUY' ? 'asks' : 'bids'} ($${touchDepth.toFixed(0)} left, ${(spread * 100).toFixed(1)}¢ spread) — post passive inside spread`,
    }
  }

  if (isFreshEvent || isBookStaleAfterEvent) {
    if (params.feedLag?.status === 'BOOK_LEADS' && params.feedLag.medianLagMs != null) {
      return {
        state: 'MAKERS_FADED',
        direction,
        edgeCents,
        msSinceEvent,
        msSinceBookMove,
        isBookStaleAfterEvent,
        detail: `Feed is ${(Math.abs(params.feedLag.medianLagMs) / 1000).toFixed(1)}s behind book (n=${params.feedLag.samples}) — book already reacts first, do not snipe`,
      }
    }
    if (!delay.canSnipeStaleBook) {
      return {
        state: 'MAKERS_FADED',
        direction,
        edgeCents,
        msSinceEvent,
        msSinceBookMove,
        isBookStaleAfterEvent,
        detail: `${delay.secondsDelay}s in-play order delay locks takers — post passive inside spread instead of FOK/IOC sniping`,
      }
    }
    return {
      state: 'SNIPE_OPEN',
      direction,
      edgeCents,
      msSinceEvent,
      msSinceBookMove,
      isBookStaleAfterEvent,
      detail: `${msSinceEvent != null ? `${(msSinceEvent / 1000).toFixed(1)}s post-event` : 'Stale book'}: +${edgeCents.toFixed(1)}¢ vs $${touchDepth.toFixed(0)} resting at touch`,
    }
  }

  return {
    state: 'MODEL_EDGE',
    direction,
    edgeCents,
    msSinceEvent,
    msSinceBookMove,
    isBookStaleAfterEvent: false,
    detail: `Persistent +${edgeCents.toFixed(1)}¢ model dislocation ($${touchDepth.toFixed(0)} at touch)`,
  }
}
