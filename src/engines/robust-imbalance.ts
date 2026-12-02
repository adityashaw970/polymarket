import type { PriceLevel } from '../types'

/**
 * Spoof-Resistant Robust Orderbook Imbalance, CKS OFI Z-Score & Maker-Pull Detector
 * ==================================================================================
 * Pure leaf module (depends only on `../types`) that transforms raw CLOB depth and
 * trade ticks into manipulation-resistant microstructure signals:
 *   1. Exponential distance decay from midpoint: `exp(-|p - mid| / delta)`
 *   2. Resting level persistence (`age`) with 80%–125% size-stability reset
 *   3. Online distance-bucket cancel-survival probability `(1 - p_cancel)` vs fills
 *   4. Symmetric liquidity-reward farmer discount (`rho = 0.40`) on 1.5¢–6¢ bands
 *   5. Trailing 30s absorbed-fill boost `1 + min(1.5, absorbedUsd * kappa)`
 *   6. Rolling 60-sample Cont-Kukanov-Stoikov (CKS) OFI & z-score ∈ [-4, 4]
 *   7. Sub-500ms maker-pull detection & composite `trust ∈ [0, 1]`
 */

export interface RobustImbalanceConfig {
  /** Exponential price-distance decay scale in probability units (default 0.025 = 2.5¢). */
  distanceDecayDelta?: number
  /** Resting age in ms where persistence multiplier reaches 1.0 (default 4000 ms). */
  persistenceFullMs?: number
  /** Minimum ratio to reference size before persistence resets (default 0.80). */
  sizeStabilityLow?: number
  /** Maximum ratio to reference size before persistence resets (default 1.25). */
  sizeStabilityHigh?: number
  /** Maximum discount applied to symmetric reward-farmer depth (default 0.40). */
  rewardFarmerDiscountRho?: number
  /** Inner distance from mid in probability units for reward-farm band (default 0.015). */
  rewardBandMinDist?: number
  /** Outer distance from mid in probability units for reward-farm band (default 0.06). */
  rewardBandMaxDist?: number
  /** Absorbed USD multiplier kappa; boost = 1 + min(1.5, usd * kappa) (default 0.0025). */
  absorbedBoostKappa?: number
  /** Trailing window for absorbed-fill tracking in ms (default 30000 ms). */
  absorbedWindowMs?: number
  /** Rolling sample count for CKS OFI z-score (default 60). */
  ofiWindowSize?: number
  /** Lookback window for flash maker-pull detection in ms (default 500 ms). */
  makerPullWindowMs?: number
  /** Near-touch depth drop fraction triggering maker-pull alert (default 0.55). */
  makerPullDropFrac?: number
  /** Distance from BBO defining near-touch depth for maker-pull monitoring (default 0.03). */
  nearTouchBand?: number
  /** Max price levels per side evaluated for robust imbalance (default 12). */
  maxLevelsPerSide?: number
}

export interface RobustTradeTick {
  side: 'BUY' | 'SELL'
  price: number
  size: number
  timestamp: number
}

export interface RobustImbalanceInput {
  now: number
  bids: PriceLevel[]
  asks: PriceLevel[]
  recentTrades?: RobustTradeTick[]
  midpoint?: number | null
  spread?: number | null
}

export interface RobustImbalanceReading {
  /** Spoof-resistant weighted imbalance ∈ [-1, 1]. */
  robustImbalance: number
  /** Naive top-N size imbalance ∈ [-1, 1] for comparison/diagnostics. */
  rawImbalance: number
  /** Robust microprice anchored at midpoint ± 0.5 * spread * robustImbalance. */
  microprice: number
  /** Current book midpoint used for calculation. */
  midpoint: number
  /** Microprice minus midpoint in cents, bounded within [-0.5*spreadCents, +0.5*spreadCents]. */
  microMinusMidCents: number
  /** Single-step Cont-Kukanov-Stoikov OFI delta. */
  ofiDelta: number
  /** Rolling CKS OFI z-score clamped to [-4, 4]. */
  ofiZScore: number
  /** Composite signal trust score ∈ [0, 1]. */
  trust: number
  /** True when `trust >= 0.5`. */
  trusted: boolean
  /** Fraction of near-mid band depth attributable to symmetric LP-reward farming ∈ [0, 1]. */
  rewardFarmShare: number
  /** True when >55% of near-touch liquidity vanished within <500ms without fills. */
  makerPullDetected: boolean
  /** Which side experienced a flash maker pull. */
  makerPullSide: 'BID' | 'ASK' | 'NONE'
  /** Trailing 30s USD volume absorbed by resting bids (aggressive sells absorbed). */
  absorbedBidUsd: number
  /** Trailing 30s USD volume absorbed by resting asks (aggressive buys absorbed). */
  absorbedAskUsd: number
  /** Learned online cancel probability near bid touch ∈ [0, 1]. */
  bidCancelRate: number
  /** Learned online cancel probability near ask touch ∈ [0, 1]. */
  askCancelRate: number
  /** Total robust-weighted bid size. */
  weightedBidSize: number
  /** Total robust-weighted ask size. */
  weightedAskSize: number
}

interface LevelPersistenceState {
  firstSeenAt: number
  lastSeenAt: number
  refSize: number
  lastSize: number
}

interface CancelBucketStats {
  cancels: number
  fills: number
}

interface NearDepthSample {
  ts: number
  bidDepth: number
  askDepth: number
}

interface AbsorbedEvent {
  ts: number
  side: 'BID' | 'ASK'
  usd: number
}

const DEFAULT_CONFIG: Required<RobustImbalanceConfig> = {
  distanceDecayDelta: 0.025,
  persistenceFullMs: 4000,
  sizeStabilityLow: 0.80,
  sizeStabilityHigh: 1.25,
  rewardFarmerDiscountRho: 0.40,
  rewardBandMinDist: 0.015,
  rewardBandMaxDist: 0.06,
  absorbedBoostKappa: 0.0025,
  absorbedWindowMs: 30000,
  ofiWindowSize: 60,
  makerPullWindowMs: 500,
  makerPullDropFrac: 0.55,
  nearTouchBand: 0.03,
  maxLevelsPerSide: 12,
}

function clampVal(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo
  return v < lo ? lo : v > hi ? hi : v
}

function roundPriceKey(side: 'B' | 'A', price: number): string {
  return `${side}:${Math.round(price * 10000)}`
}

function bucketIndex(dist: number): number {
  if (dist < 0.015) return 0
  if (dist < 0.04) return 1
  return 2
}

/**
 * Stateful tracker computing spoof-resistant imbalance, CKS OFI z-score,
 * cancel-survival rates, absorbed-fill support, and <500ms maker-pull detection.
 */
export class RobustImbalanceTracker {
  private readonly cfg: Required<RobustImbalanceConfig>
  private readonly levels = new Map<string, LevelPersistenceState>()
  private readonly prevBids = new Map<number, number>()
  private readonly prevAsks = new Map<number, number>()
  private readonly bidBuckets: [CancelBucketStats, CancelBucketStats, CancelBucketStats] = [
    { cancels: 0, fills: 0 },
    { cancels: 0, fills: 0 },
    { cancels: 0, fills: 0 },
  ]
  private readonly askBuckets: [CancelBucketStats, CancelBucketStats, CancelBucketStats] = [
    { cancels: 0, fills: 0 },
    { cancels: 0, fills: 0 },
    { cancels: 0, fills: 0 },
  ]
  private readonly ofiHistory: number[] = []
  private readonly nearDepthHistory: NearDepthSample[] = []
  private readonly absorbedEvents: AbsorbedEvent[] = []
  private readonly seenTradeKeys = new Set<string>()
  private readonly seenTradeOrder: string[] = []

  private prevBestBidPrice: number | null = null
  private prevBestBidSize = 0
  private prevBestAskPrice: number | null = null
  private prevBestAskSize = 0
  private lastPullAt = -Infinity
  private lastPullSide: 'BID' | 'ASK' | 'NONE' = 'NONE'
  private hasBaseline = false
  private lastUpdateAt = 0

  constructor(config: RobustImbalanceConfig = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...config }
  }

  /** Resets all stateful tracking (useful on market switch or full book re-sync). */
  reset(): void {
    this.levels.clear()
    this.prevBids.clear()
    this.prevAsks.clear()
    for (const b of this.bidBuckets) {
      b.cancels = 0
      b.fills = 0
    }
    for (const b of this.askBuckets) {
      b.cancels = 0
      b.fills = 0
    }
    this.ofiHistory.length = 0
    this.nearDepthHistory.length = 0
    this.absorbedEvents.length = 0
    this.seenTradeKeys.clear()
    this.seenTradeOrder.length = 0
    this.prevBestBidPrice = null
    this.prevBestBidSize = 0
    this.prevBestAskPrice = null
    this.prevBestAskSize = 0
    this.lastPullAt = -Infinity
    this.lastPullSide = 'NONE'
    this.hasBaseline = false
    this.lastUpdateAt = 0
  }

  update(input: RobustImbalanceInput): RobustImbalanceReading {
    const now = Number.isFinite(input.now) ? input.now : Date.now()
    const bids = input.bids
      .filter((l) => l.size > 0 && l.price > 0 && l.price < 1)
      .slice()
      .sort((a, b) => b.price - a.price)
      .slice(0, this.cfg.maxLevelsPerSide)
    const asks = input.asks
      .filter((l) => l.size > 0 && l.price > 0 && l.price < 1)
      .slice()
      .sort((a, b) => a.price - b.price)
      .slice(0, this.cfg.maxLevelsPerSide)

    const bestBid = bids[0] ?? null
    const bestAsk = asks[0] ?? null

    const rawMid =
      input.midpoint != null && Number.isFinite(input.midpoint) && input.midpoint > 0 && input.midpoint < 1
        ? input.midpoint
        : bestBid && bestAsk
          ? (bestBid.price + bestAsk.price) / 2
          : bestBid
            ? Math.min(0.999, bestBid.price + 0.005)
            : bestAsk
              ? Math.max(0.001, bestAsk.price - 0.005)
              : 0.5

    const midpoint = clampVal(rawMid, 0.001, 0.999)
    const spread =
      input.spread != null && Number.isFinite(input.spread) && input.spread >= 0
        ? input.spread
        : bestBid && bestAsk
          ? Math.max(0, bestAsk.price - bestBid.price)
          : 0.01

    // 1. Extract newly arrived trades since previous tick
    const newTrades = this.ingestNewTrades(now, input.recentTrades ?? [])

    // 2. Update online cancel vs fill statistics per side & distance bucket
    const { recentSellVol, recentBuyVol } = this.updateCancelSurvivalAndAbsorption(
      now,
      midpoint,
      bids,
      asks,
      newTrades
    )

    // 3. Update per-level persistence states
    this.updateLevelPersistence(now, bids, asks)

    // 4. Compute CKS OFI delta & rolling z-score
    const { ofiDelta, ofiZScore } = this.updateOfi(bestBid, bestAsk)

    // 5. Compute near-touch depth & check <500ms maker-pull event
    const nearBidDepth = bids
      .filter((l) => (bestBid ? bestBid.price - l.price : midpoint - l.price) <= this.cfg.nearTouchBand)
      .reduce((s, l) => s + l.size, 0)
    const nearAskDepth = asks
      .filter((l) => (bestAsk ? l.price - bestAsk.price : l.price - midpoint) <= this.cfg.nearTouchBand)
      .reduce((s, l) => s + l.size, 0)

    const { makerPullDetected, makerPullSide } = this.updateMakerPull(
      now,
      nearBidDepth,
      nearAskDepth,
      recentBuyVol,
      recentSellVol
    )

    // 6. Compute symmetric liquidity-reward farmer share in [rewardBandMinDist, rewardBandMaxDist]
    const bandBidDepth = bids
      .filter((l) => {
        const d = Math.abs(midpoint - l.price)
        return d >= this.cfg.rewardBandMinDist && d <= this.cfg.rewardBandMaxDist
      })
      .reduce((s, l) => s + l.size, 0)
    const bandAskDepth = asks
      .filter((l) => {
        const d = Math.abs(l.price - midpoint)
        return d >= this.cfg.rewardBandMinDist && d <= this.cfg.rewardBandMaxDist
      })
      .reduce((s, l) => s + l.size, 0)

    const symmetricBandDepth = Math.min(bandBidDepth, bandAskDepth)
    const totalBandDepth = bandBidDepth + bandAskDepth
    const rewardFarmShare = totalBandDepth > 0 ? clampVal((2 * symmetricBandDepth) / totalBandDepth, 0, 1) : 0

    // 7. Trailing absorbed USD sums for resting bids (aggressive sells absorbed) and resting asks (aggressive buys absorbed)
    const { absorbedBidUsd, absorbedAskUsd } = this.getTrailingAbsorbedUsd(now)
    const bidAbsorbBoost = 1 + Math.min(1.5, absorbedBidUsd * this.cfg.absorbedBoostKappa)
    const askAbsorbBoost = 1 + Math.min(1.5, absorbedAskUsd * this.cfg.absorbedBoostKappa)

    // 8. Compute robust level weights on each side
    let weightedBidSize = 0
    let weightedAskSize = 0
    let rawBidSize = 0
    let rawAskSize = 0
    let bidQualityAccum = 0
    let askQualityAccum = 0

    for (const lvl of bids) {
      rawBidSize += lvl.size
      const dist = Math.max(0, midpoint - lvl.price)
      const distDecay = Math.exp(-dist / this.cfg.distanceDecayDelta)
      const st = this.levels.get(roundPriceKey('B', lvl.price))
      const ageMs = st ? Math.max(0, now - st.firstSeenAt) : 0
      // Persistence factor ramps cleanly from 0.20 (brand new flash order) -> 1.0 over persistenceFullMs
      const persistence = this.hasBaseline
        ? 0.2 + 0.8 * clampVal(ageMs / this.cfg.persistenceFullMs, 0, 1)
        : 0.75
      const survival = this.getSurvivalProbability('BID', bucketIndex(dist))
      const inRewardBand = dist >= this.cfg.rewardBandMinDist && dist <= this.cfg.rewardBandMaxDist
      const rewardMult = inRewardBand ? 1 - this.cfg.rewardFarmerDiscountRho * rewardFarmShare : 1
      const w = lvl.size * distDecay * persistence * survival * rewardMult * bidAbsorbBoost
      weightedBidSize += w
      bidQualityAccum += lvl.size * distDecay * persistence * survival
    }

    for (const lvl of asks) {
      rawAskSize += lvl.size
      const dist = Math.max(0, lvl.price - midpoint)
      const distDecay = Math.exp(-dist / this.cfg.distanceDecayDelta)
      const st = this.levels.get(roundPriceKey('A', lvl.price))
      const ageMs = st ? Math.max(0, now - st.firstSeenAt) : 0
      const persistence = this.hasBaseline
        ? 0.2 + 0.8 * clampVal(ageMs / this.cfg.persistenceFullMs, 0, 1)
        : 0.75
      const survival = this.getSurvivalProbability('ASK', bucketIndex(dist))
      const inRewardBand = dist >= this.cfg.rewardBandMinDist && dist <= this.cfg.rewardBandMaxDist
      const rewardMult = inRewardBand ? 1 - this.cfg.rewardFarmerDiscountRho * rewardFarmShare : 1
      const w = lvl.size * distDecay * persistence * survival * rewardMult * askAbsorbBoost
      weightedAskSize += w
      askQualityAccum += lvl.size * distDecay * persistence * survival
    }

    const totalRaw = rawBidSize + rawAskSize
    const rawImbalance = totalRaw > 0 ? clampVal((rawBidSize - rawAskSize) / totalRaw, -1, 1) : 0

    const totalWeighted = weightedBidSize + weightedAskSize
    const robustImbalance =
      totalWeighted > 0 ? clampVal((weightedBidSize - weightedAskSize) / totalWeighted, -1, 1) : 0

    // 9. Microprice guaranteed bounded inside [midpoint - 0.5*spread, midpoint + 0.5*spread]
    const halfSpread = 0.5 * spread
    const microprice = clampVal(midpoint + halfSpread * robustImbalance, 0.001, 0.999)
    const microMinusMidCents = clampVal((microprice - midpoint) * 100, -halfSpread * 100, halfSpread * 100)

    // 10. Trust score ∈ [0, 1]
    const rawDecayedTotal =
      bids.reduce((s, l) => s + l.size * Math.exp(-Math.max(0, midpoint - l.price) / this.cfg.distanceDecayDelta), 0) +
      asks.reduce((s, l) => s + l.size * Math.exp(-Math.max(0, l.price - midpoint) / this.cfg.distanceDecayDelta), 0)

    const persistenceSurvivalRatio =
      rawDecayedTotal > 0 ? clampVal((bidQualityAccum + askQualityAccum) / rawDecayedTotal, 0, 1) : 0
    const spreadPenalty = spread > 0.08 ? clampVal((spread - 0.08) * 3, 0, 0.45) : 0
    const pullPenalty = makerPullDetected ? 0.35 : 0
    const twoSidedBonus = bestBid && bestAsk ? 1 : 0.35

    let trust = persistenceSurvivalRatio * twoSidedBonus - spreadPenalty - pullPenalty
    if (!bestBid && !bestAsk) trust = 0
    trust = clampVal(trust, 0, 1)

    const bidCancelRate = 1 - this.getSurvivalProbability('BID', 0)
    const askCancelRate = 1 - this.getSurvivalProbability('ASK', 0)

    this.hasBaseline = true
    this.lastUpdateAt = now

    return {
      robustImbalance,
      rawImbalance,
      microprice,
      midpoint,
      microMinusMidCents,
      ofiDelta,
      ofiZScore,
      trust,
      trusted: trust >= 0.5,
      rewardFarmShare,
      makerPullDetected,
      makerPullSide,
      absorbedBidUsd,
      absorbedAskUsd,
      bidCancelRate,
      askCancelRate,
      weightedBidSize,
      weightedAskSize,
    }
  }

  private ingestNewTrades(now: number, trades: RobustTradeTick[]): RobustTradeTick[] {
    const fresh: RobustTradeTick[] = []
    for (const t of trades) {
      if (!(t.size > 0) || !(t.price > 0) || t.price >= 1) continue
      const key = `${t.timestamp}:${t.side}:${Math.round(t.price * 10000)}:${Math.round(t.size * 100)}`
      if (this.seenTradeKeys.has(key)) continue
      this.seenTradeKeys.add(key)
      this.seenTradeOrder.push(key)
      fresh.push(t)
    }
    while (this.seenTradeOrder.length > 400) {
      const oldest = this.seenTradeOrder.shift()
      if (oldest) this.seenTradeKeys.delete(oldest)
    }

    // Prune absorbed events outside trailing window
    const cutoff = now - this.cfg.absorbedWindowMs
    while (this.absorbedEvents.length > 0 && this.absorbedEvents[0].ts < cutoff) {
      this.absorbedEvents.shift()
    }
    return fresh
  }

  private updateCancelSurvivalAndAbsorption(
    now: number,
    midpoint: number,
    bids: PriceLevel[],
    asks: PriceLevel[],
    newTrades: RobustTradeTick[]
  ): { recentSellVol: number; recentBuyVol: number } {
    // Decay historical counts gently (~half-life ~150 updates) so tracker adapts online
    const decay = 0.995
    for (let i = 0; i < 3; i++) {
      this.bidBuckets[i].cancels *= decay
      this.bidBuckets[i].fills *= decay
      this.askBuckets[i].cancels *= decay
      this.askBuckets[i].fills *= decay
    }

    // Group fresh trades by side & rounded tick price
    const sellVolByTick = new Map<number, number>()
    const buyVolByTick = new Map<number, number>()
    let recentSellVol = 0
    let recentBuyVol = 0

    for (const t of newTrades) {
      const tick = Math.round(t.price * 10000)
      if (t.side === 'SELL') {
        recentSellVol += t.size
        sellVolByTick.set(tick, (sellVolByTick.get(tick) ?? 0) + t.size)
      } else {
        recentBuyVol += t.size
        buyVolByTick.set(tick, (buyVolByTick.get(tick) ?? 0) + t.size)
      }
    }

    const currBidMap = new Map<number, number>()
    for (const l of bids) currBidMap.set(Math.round(l.price * 10000), l.size)
    const currAskMap = new Map<number, number>()
    for (const l of asks) currAskMap.set(Math.round(l.price * 10000), l.size)

    if (this.hasBaseline) {
      for (const [tick, prevSize] of this.prevBids.entries()) {
        const currSize = currBidMap.get(tick) ?? 0
        const drop = Math.max(0, prevSize - currSize)
        const traded = sellVolByTick.get(tick) ?? 0
        const price = tick / 10000
        const dist = Math.max(0, midpoint - price)
        const bi = bucketIndex(dist)

        if (drop > 0) {
          const filled = Math.min(drop, traded)
          const cancelled = Math.max(0, drop - traded)
          this.bidBuckets[bi].fills += filled
          this.bidBuckets[bi].cancels += cancelled
        } else if (traded > 0 && currSize > 0) {
          // Aggressive sells hit bid and bid replenished / held firm -> strong fill survival
          this.bidBuckets[bi].fills += traded
        }
      }

      for (const [tick, prevSize] of this.prevAsks.entries()) {
        const currSize = currAskMap.get(tick) ?? 0
        const drop = Math.max(0, prevSize - currSize)
        const traded = buyVolByTick.get(tick) ?? 0
        const price = tick / 10000
        const dist = Math.max(0, price - midpoint)
        const bi = bucketIndex(dist)

        if (drop > 0) {
          const filled = Math.min(drop, traded)
          const cancelled = Math.max(0, drop - traded)
          this.askBuckets[bi].fills += filled
          this.askBuckets[bi].cancels += cancelled
        } else if (traded > 0 && currSize > 0) {
          this.askBuckets[bi].fills += traded
        }
      }
    }

    // Record absorbed fills: aggressive trades absorbed by resting liquidity still standing
    for (const t of newTrades) {
      const tick = Math.round(t.price * 10000)
      if (t.side === 'SELL') {
        const remainingBid = currBidMap.get(tick) ?? 0
        if (remainingBid > 0 || (bids[0] && bids[0].price >= t.price - 0.005)) {
          this.absorbedEvents.push({ ts: t.timestamp || now, side: 'BID', usd: t.size * t.price })
        }
      } else {
        const remainingAsk = currAskMap.get(tick) ?? 0
        if (remainingAsk > 0 || (asks[0] && asks[0].price <= t.price + 0.005)) {
          this.absorbedEvents.push({ ts: t.timestamp || now, side: 'ASK', usd: t.size * t.price })
        }
      }
    }

    this.prevBids.clear()
    for (const [k, v] of currBidMap.entries()) this.prevBids.set(k, v)
    this.prevAsks.clear()
    for (const [k, v] of currAskMap.entries()) this.prevAsks.set(k, v)

    return { recentSellVol, recentBuyVol }
  }

  private getSurvivalProbability(side: 'BID' | 'ASK', bucket: number): number {
    const b = side === 'BID' ? this.bidBuckets[bucket] : this.askBuckets[bucket]
    // Weak Bayesian prior favoring neutral survival until cancels accumulate
    const priorCancels = 25
    const priorFills = 75
    const total = b.cancels + b.fills + priorCancels + priorFills
    const pCancel = total > 0 ? (b.cancels + priorCancels) / total : 0.25
    return clampVal(1 - pCancel, 0.1, 1)
  }

  private getTrailingAbsorbedUsd(now: number): { absorbedBidUsd: number; absorbedAskUsd: number } {
    const cutoff = now - this.cfg.absorbedWindowMs
    let absorbedBidUsd = 0
    let absorbedAskUsd = 0
    for (const ev of this.absorbedEvents) {
      if (ev.ts < cutoff) continue
      if (ev.side === 'BID') absorbedBidUsd += ev.usd
      else absorbedAskUsd += ev.usd
    }
    return { absorbedBidUsd, absorbedAskUsd }
  }

  private updateLevelPersistence(now: number, bids: PriceLevel[], asks: PriceLevel[]): void {
    const activeKeys = new Set<string>()

    const upsert = (side: 'B' | 'A', lvl: PriceLevel) => {
      const key = roundPriceKey(side, lvl.price)
      activeKeys.add(key)
      const prev = this.levels.get(key)
      if (!prev) {
        this.levels.set(key, {
          firstSeenAt: now,
          lastSeenAt: now,
          refSize: lvl.size,
          lastSize: lvl.size,
        })
        return
      }
      const ratio = prev.refSize > 0 ? lvl.size / prev.refSize : 1
      if (ratio < this.cfg.sizeStabilityLow || ratio > this.cfg.sizeStabilityHigh) {
        // Materially resized -> reset persistence clock
        prev.firstSeenAt = now
        prev.refSize = lvl.size
      }
      prev.lastSeenAt = now
      prev.lastSize = lvl.size
    }

    for (const l of bids) upsert('B', l)
    for (const l of asks) upsert('A', l)

    // Remove vanished levels immediately so re-appearing spoof walls restart from age 0
    for (const key of this.levels.keys()) {
      if (!activeKeys.has(key)) {
        this.levels.delete(key)
      }
    }
  }

  private updateOfi(
    bestBid: PriceLevel | null,
    bestAsk: PriceLevel | null
  ): { ofiDelta: number; ofiZScore: number } {
    let ofiDelta = 0
    const bPrice = bestBid?.price ?? null
    const bSize = bestBid?.size ?? 0
    const aPrice = bestAsk?.price ?? null
    const aSize = bestAsk?.size ?? 0

    if (this.hasBaseline && bPrice !== null && this.prevBestBidPrice !== null) {
      let dBid = 0
      if (bPrice > this.prevBestBidPrice) dBid = bSize
      else if (bPrice === this.prevBestBidPrice) dBid = bSize - this.prevBestBidSize
      else dBid = -this.prevBestBidSize

      let dAsk = 0
      if (aPrice !== null && this.prevBestAskPrice !== null) {
        if (aPrice < this.prevBestAskPrice) dAsk = aSize
        else if (aPrice === this.prevBestAskPrice) dAsk = aSize - this.prevBestAskSize
        else dAsk = -this.prevBestAskSize
      }

      ofiDelta = dBid - dAsk
      this.ofiHistory.push(ofiDelta)
      while (this.ofiHistory.length > this.cfg.ofiWindowSize) {
        this.ofiHistory.shift()
      }
    }

    this.prevBestBidPrice = bPrice
    this.prevBestBidSize = bSize
    this.prevBestAskPrice = aPrice
    this.prevBestAskSize = aSize

    if (this.ofiHistory.length < 5) {
      return { ofiDelta, ofiZScore: 0 }
    }

    const n = this.ofiHistory.length
    let sum = 0
    for (const v of this.ofiHistory) sum += v
    const mean = sum / n
    let varSum = 0
    for (const v of this.ofiHistory) {
      const diff = v - mean
      varSum += diff * diff
    }
    const std = Math.sqrt(varSum / n)
    const z = std > 1e-6 ? (ofiDelta - mean) / std : 0
    return {
      ofiDelta,
      ofiZScore: clampVal(z, -4, 4),
    }
  }

  private updateMakerPull(
    now: number,
    bidDepth: number,
    askDepth: number,
    recentBuyVol: number,
    recentSellVol: number
  ): { makerPullDetected: boolean; makerPullSide: 'BID' | 'ASK' | 'NONE' } {
    this.nearDepthHistory.push({ ts: now, bidDepth, askDepth })
    const cutoff = now - this.cfg.makerPullWindowMs
    while (this.nearDepthHistory.length > 1 && this.nearDepthHistory[0].ts < cutoff) {
      this.nearDepthHistory.shift()
    }

    let peakBid = bidDepth
    let peakAsk = askDepth
    for (const sample of this.nearDepthHistory) {
      if (sample.ts >= cutoff) {
        if (sample.bidDepth > peakBid) peakBid = sample.bidDepth
        if (sample.askDepth > peakAsk) peakAsk = sample.askDepth
      }
    }

    const bidDrop = peakBid - bidDepth
    const askDrop = peakAsk - askDepth
    const bidDropFrac = peakBid > 1e-6 ? bidDrop / peakBid : 0
    const askDropFrac = peakAsk > 1e-6 ? askDrop / peakAsk : 0

    // Genuine fills explain at most recentSellVol (for bids) or recentBuyVol (for asks)
    const bidUnfilledDrop = peakBid > 1e-6 && bidDropFrac >= this.cfg.makerPullDropFrac && recentSellVol < bidDrop * 0.25
    const askUnfilledDrop = peakAsk > 1e-6 && askDropFrac >= this.cfg.makerPullDropFrac && recentBuyVol < askDrop * 0.25

    if (bidUnfilledDrop || askUnfilledDrop) {
      this.lastPullAt = now
      this.lastPullSide =
        bidUnfilledDrop && (!askUnfilledDrop || bidDropFrac >= askDropFrac) ? 'BID' : 'ASK'
    }

    const active = now - this.lastPullAt <= this.cfg.makerPullWindowMs && this.lastPullSide !== 'NONE'
    if (!active) {
      this.lastPullSide = 'NONE'
    }
    return {
      makerPullDetected: active,
      makerPullSide: active ? this.lastPullSide : 'NONE',
    }
  }
}

/** Stateless single-snapshot helper for one-off evaluations or unit checks. */
export function computeRobustImbalanceSnapshot(
  input: RobustImbalanceInput,
  config?: RobustImbalanceConfig
): RobustImbalanceReading {
  return new RobustImbalanceTracker(config).update(input)
}
