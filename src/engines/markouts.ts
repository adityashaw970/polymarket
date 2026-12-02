// ============================================================================
// REALIZED MARKOUT ANALYTICS ENGINE (§8.2)
// ============================================================================
// Replaces saturated raw VPIN (`96%` artifact on thin prediction-market books)
// with empirical signed trade markouts across 1s / 5s / 30s / 2m horizons:
//
//   markout_h = s * (mid_{t + h} - p_fill) * 100  (cents),  s = +1 BUY / -1 SELL
//
// Positive taker markout = informed aggressive flow picking off makers
//   -> high adverse selection reserve `AS_h` -> avoid passive quoting.
// Zero / negative taker markout = uninformed/mean-reverting flow
//   -> safe for passive market making (`CALM_MAKER`) even when trade count is low.
//
// Pure leaf module (zero imports from other engines).
// ============================================================================

export type MarkoutHorizonLabel = '1s' | '5s' | '30s' | '2m'

export const MARKOUT_HORIZONS: ReadonlyArray<{ label: MarkoutHorizonLabel; ms: number }> = [
  { label: '1s', ms: 1_000 },
  { label: '5s', ms: 5_000 },
  { label: '30s', ms: 30_000 },
  { label: '2m', ms: 120_000 },
]

export interface MidPointSample {
  ts: number
  mid: number
}

export interface MarkoutTrade {
  ts: number
  price: number
  size: number
  side: 'BUY' | 'SELL'
}

export interface SizeBucketStats {
  label: 'small' | 'medium' | 'large'
  samples: number
  meanCents: number
}

export interface HorizonMarkoutStats {
  label: MarkoutHorizonLabel
  horizonMs: number
  samples: number
  meanCents: number
  medianCents: number
  volumeWeightedCents: number
  buyMeanCents: number | null
  sellMeanCents: number | null
  informedHitRate: number
  sizeBuckets: SizeBucketStats[]
}

export type MarkoutRegime = 'WARMING_UP' | 'CALM_MAKER' | 'BALANCED' | 'TOXIC_TAKER_ONLY'

export interface MarkoutSummary {
  available: boolean
  primaryHorizon: MarkoutHorizonLabel
  primaryMeanCents: number
  primaryMedianCents: number
  primaryVolumeWeightedCents: number
  /** Realized adverse selection reserve AS_h in cents (>= 0). */
  adverseSelectionCents: number
  /** Empirical percentile [0..100] blended with absolute adverse-selection curve. */
  toxicityPercentile: number
  regime: MarkoutRegime
  totalTradesObserved: number
  totalScoredPrimary: number
  horizons: Record<MarkoutHorizonLabel, HorizonMarkoutStats>
  detail: string
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function medianOf(sorted: number[]): number {
  if (sorted.length === 0) return 0
  const mid = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5
}

/**
 * Binary-search `sortedMids` for the future midpoint at `targetTs = tradeTs + horizonMs`.
 * Accepts the first sample at/after `targetTs` if within `maxAfterSlop`, or a close
 * preceding sample inside `[tradeTs + 0.7*h, targetTs]` if no later sample arrived in time.
 */
function lookupFutureMid(
  sortedMids: MidPointSample[],
  tradeTs: number,
  horizonMs: number,
): number | null {
  const n = sortedMids.length
  if (n === 0) return null
  const targetTs = tradeTs + horizonMs
  const maxAfterSlop = Math.max(3_000, horizonMs * 0.5)
  const minBeforeTs = tradeTs + horizonMs * 0.7

  let lo = 0
  let hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (sortedMids[mid].ts < targetTs) lo = mid + 1
    else hi = mid
  }

  const atOrAfter = sortedMids[lo]
  if (atOrAfter && atOrAfter.ts >= targetTs && atOrAfter.ts - targetTs <= maxAfterSlop) {
    return atOrAfter.mid
  }

  // Fallback to preceding sample inside [tradeTs + 0.7*h, targetTs]
  const prevIdx = atOrAfter && atOrAfter.ts >= targetTs ? lo - 1 : lo
  if (prevIdx >= 0) {
    const prev = sortedMids[prevIdx]
    if (prev.ts >= minBeforeTs && prev.ts <= targetTs + maxAfterSlop) {
      return prev.mid
    }
  }
  return null
}

function emptyHorizonStats(label: MarkoutHorizonLabel, horizonMs: number): HorizonMarkoutStats {
  return {
    label,
    horizonMs,
    samples: 0,
    meanCents: 0,
    medianCents: 0,
    volumeWeightedCents: 0,
    buyMeanCents: null,
    sellMeanCents: null,
    informedHitRate: 0,
    sizeBuckets: [
      { label: 'small', samples: 0, meanCents: 0 },
      { label: 'medium', samples: 0, meanCents: 0 },
      { label: 'large', samples: 0, meanCents: 0 },
    ],
  }
}

/**
 * Compute realized signed trade markouts across 1s / 5s / 30s / 2m horizons.
 */
export function computeMarkoutAnalytics(
  trades: MarkoutTrade[],
  midSeries: MidPointSample[],
  opts?: { minSamples?: number },
): MarkoutSummary {
  const minSamples = Math.max(2, opts?.minSamples ?? 4)
  const validMids = midSeries
    .filter((m) => Number.isFinite(m.ts) && Number.isFinite(m.mid) && m.mid > 0 && m.mid < 1)
    .sort((a, b) => a.ts - b.ts)

  const validTrades = trades
    .filter(
      (t) =>
        Number.isFinite(t.ts) &&
        Number.isFinite(t.price) &&
        t.price > 0 &&
        t.price < 1 &&
        Number.isFinite(t.size) &&
        t.size > 0 &&
        (t.side === 'BUY' || t.side === 'SELL'),
    )
    .sort((a, b) => a.ts - b.ts)

  const horizons = {} as Record<MarkoutHorizonLabel, HorizonMarkoutStats>
  const rawScoredByHorizon = {} as Record<MarkoutHorizonLabel, number[]>

  for (const h of MARKOUT_HORIZONS) {
    if (validMids.length === 0 || validTrades.length === 0) {
      horizons[h.label] = emptyHorizonStats(h.label, h.ms)
      rawScoredByHorizon[h.label] = []
      continue
    }

    const markouts: number[] = []
    const buyMks: number[] = []
    const sellMks: number[] = []
    const smallMks: number[] = []
    const medMks: number[] = []
    const largeMks: number[] = []
    let sumWeighted = 0
    let sumUsd = 0
    let informedHits = 0

    for (const t of validTrades) {
      const futureMid = lookupFutureMid(validMids, t.ts, h.ms)
      if (futureMid == null) continue
      const sign = t.side === 'BUY' ? 1 : -1
      const mkCents = sign * (futureMid - t.price) * 100
      const usd = t.price * t.size

      markouts.push(mkCents)
      sumWeighted += mkCents * usd
      sumUsd += usd
      if (mkCents > 0.25) informedHits++

      if (t.side === 'BUY') buyMks.push(mkCents)
      else sellMks.push(mkCents)

      if (usd < 100) smallMks.push(mkCents)
      else if (usd < 500) medMks.push(mkCents)
      else largeMks.push(mkCents)
    }

    rawScoredByHorizon[h.label] = markouts
    if (markouts.length === 0) {
      horizons[h.label] = emptyHorizonStats(h.label, h.ms)
      continue
    }

    const avg = (arr: number[]): number => arr.reduce((s, v) => s + v, 0) / arr.length
    const sorted = [...markouts].sort((a, b) => a - b)

    horizons[h.label] = {
      label: h.label,
      horizonMs: h.ms,
      samples: markouts.length,
      meanCents: Number(avg(markouts).toFixed(3)),
      medianCents: Number(medianOf(sorted).toFixed(3)),
      volumeWeightedCents: Number((sumUsd > 0 ? sumWeighted / sumUsd : avg(markouts)).toFixed(3)),
      buyMeanCents: buyMks.length > 0 ? Number(avg(buyMks).toFixed(3)) : null,
      sellMeanCents: sellMks.length > 0 ? Number(avg(sellMks).toFixed(3)) : null,
      informedHitRate: Number((informedHits / markouts.length).toFixed(3)),
      sizeBuckets: [
        { label: 'small', samples: smallMks.length, meanCents: smallMks.length ? Number(avg(smallMks).toFixed(2)) : 0 },
        { label: 'medium', samples: medMks.length, meanCents: medMks.length ? Number(avg(medMks).toFixed(2)) : 0 },
        { label: 'large', samples: largeMks.length, meanCents: largeMks.length ? Number(avg(largeMks).toFixed(2)) : 0 },
      ],
    }
  }

  // Primary horizon selection: prefer 5s, fall back to 30s or 1s if sparse
  const primaryLabel: MarkoutHorizonLabel =
    horizons['5s'].samples >= minSamples
      ? '5s'
      : horizons['30s'].samples >= minSamples
        ? '30s'
        : horizons['1s'].samples >= minSamples
          ? '1s'
          : '5s'

  const primary = horizons[primaryLabel]
  const available = primary.samples >= minSamples

  if (!available) {
    return {
      available: false,
      primaryHorizon: primaryLabel,
      primaryMeanCents: 0,
      primaryMedianCents: 0,
      primaryVolumeWeightedCents: 0,
      adverseSelectionCents: 0,
      toxicityPercentile: 0,
      regime: 'WARMING_UP',
      totalTradesObserved: validTrades.length,
      totalScoredPrimary: primary.samples,
      horizons,
      detail: `Scoring ${primaryLabel} markouts (${primary.samples}/${minSamples} fills needed)`,
    }
  }

  const adverseSelectionCents = Number(Math.max(0, primary.volumeWeightedCents).toFixed(2))

  // Blend empirical rolling-window percentile with smooth logistic adverse-selection scale
  // so a uniformly toxic tape (+2c every fill) still registers near P90+ instead of P50.
  const absLogisticPct = 100 / (1 + Math.exp(-(primary.meanCents - 0.25) / 0.65))
  const series = rawScoredByHorizon[primaryLabel]
  let toxicityPercentile: number
  if (series.length >= 8) {
    const winLen = Math.min(5, Math.floor(series.length / 2))
    const windowMeans: number[] = []
    for (let i = winLen - 1; i < series.length; i++) {
      let s = 0
      for (let j = i - winLen + 1; j <= i; j++) s += series[j]
      windowMeans.push(s / winLen)
    }
    const trailingMean = windowMeans[windowMeans.length - 1]
    const leCount = windowMeans.filter((m) => m <= trailingMean).length
    const empiricalPct = (leCount / windowMeans.length) * 100
    toxicityPercentile = Number(clamp(0.45 * empiricalPct + 0.55 * absLogisticPct, 0, 100).toFixed(1))
  } else {
    toxicityPercentile = Number(clamp(absLogisticPct, 0, 100).toFixed(1))
  }

  let regime: MarkoutRegime = 'BALANCED'
  if (toxicityPercentile >= 78 && primary.meanCents >= 0.6) {
    regime = 'TOXIC_TAKER_ONLY'
  } else if (toxicityPercentile <= 42 || primary.meanCents <= 0.1) {
    regime = 'CALM_MAKER'
  }

  const signStr = primary.meanCents >= 0 ? '+' : ''
  const detail = `${primaryLabel} markout ${signStr}${primary.meanCents.toFixed(2)}¢ (P${toxicityPercentile.toFixed(0)} · AS ${adverseSelectionCents.toFixed(2)}¢ across ${primary.samples} fills)`

  return {
    available: true,
    primaryHorizon: primaryLabel,
    primaryMeanCents: primary.meanCents,
    primaryMedianCents: primary.medianCents,
    primaryVolumeWeightedCents: primary.volumeWeightedCents,
    adverseSelectionCents,
    toxicityPercentile,
    regime,
    totalTradesObserved: validTrades.length,
    totalScoredPrimary: primary.samples,
    horizons,
    detail,
  }
}

/**
 * Stateful per-token markout ring buffer for live CLOB WS + trade tape tracking.
 */
export class MarkoutTracker {
  private readonly maxMids: number
  private readonly maxTrades: number
  private mids: MidPointSample[] = []
  private trades: MarkoutTrade[] = []
  private seenTradeKeys = new Set<string>()

  constructor(opts?: { maxMids?: number; maxTrades?: number }) {
    this.maxMids = opts?.maxMids ?? 2_400
    this.maxTrades = opts?.maxTrades ?? 400
  }

  recordMid(ts: number, mid: number): void {
    if (!Number.isFinite(ts) || !Number.isFinite(mid) || mid <= 0 || mid >= 1) return
    const last = this.mids[this.mids.length - 1]
    if (last && ts < last.ts) return
    if (last && ts - last.ts < 200 && Math.abs(mid - last.mid) < 0.002) return

    this.mids.push({ ts, mid })
    if (this.mids.length > this.maxMids) {
      this.mids.shift()
    }
  }

  recordTrades(trades: MarkoutTrade[]): void {
    for (const t of trades) {
      if (
        !Number.isFinite(t.ts) ||
        !Number.isFinite(t.price) ||
        t.price <= 0 ||
        t.price >= 1 ||
        !Number.isFinite(t.size) ||
        t.size <= 0
      ) {
        continue
      }
      const key = `${t.ts}-${t.price.toFixed(4)}-${t.size.toFixed(2)}-${t.side}`
      if (this.seenTradeKeys.has(key)) continue
      this.seenTradeKeys.add(key)
      this.trades.push(t)
    }

    if (this.trades.length > this.maxTrades) {
      this.trades.sort((a, b) => a.ts - b.ts)
      const dropped = this.trades.splice(0, this.trades.length - this.maxTrades)
      for (const d of dropped) {
        this.seenTradeKeys.delete(`${d.ts}-${d.price.toFixed(4)}-${d.size.toFixed(2)}-${d.side}`)
      }
    }
  }

  snapshot(opts?: { minSamples?: number }): MarkoutSummary {
    return computeMarkoutAnalytics(this.trades, this.mids, opts)
  }

  reset(): void {
    this.mids = []
    this.trades = []
    this.seenTradeKeys.clear()
  }
}
