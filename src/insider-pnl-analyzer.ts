// ============================================================================
// INSIDER P&L CURVE ANALYZER
// ============================================================================
// Identifies wallets with "insider-like" P&L curves by analyzing the SHAPE of
// their profit/loss trajectory — not individual trades. A true insider (or
// someone with a real, repeatable edge) shows:
//
//   1. Monotonically rising P&L curve (almost always going up)
//   2. Tiny max drawdown (rarely loses, and when they do, they recover fast)
//   3. High Sharpe-like ratio (consistent returns, low volatility)
//   4. Sustained high win rate across different time windows
//   5. Profits spread across many predictions (not one lucky hit)
//   6. Fast ramp from $0 to high PnL relative to how long they've been active
//
// Compare: a lucky gambler's curve is jagged/random, a market maker's is flat
// with small steady gains, and an insider's is a smooth upward curve.

import type { PnLPoint } from './types'

// ============================================================================
// SHARED HELPERS
// ============================================================================

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0
  return Math.max(0, Math.min(1, v))
}

// ============================================================================
// REAL P&L GRAPH ANALYSIS
// ============================================================================
// These functions analyze the *actual* cumulative-P&L time series that
// Polymarket renders as the profit/loss graph on every profile
// (GET user-pnl?user_address=...&interval=all&fidelity=1d -> PnLPoint[]).
//
// This is what a human means by "you can tell an insider from their graph":
//   • the curve is positive nearly the whole time (little/no red)
//   • it climbs at a steep, sustained angle (not a flat market-maker line)
//   • it almost never draws down hard (no big cliffs)
//   • the climb is *straight* — high R² — not a couple of lucky jumps
// We measure exactly those properties and score them.

export interface RealPnLMetrics {
  /** Number of samples in the P&L series */
  points: number
  /** Calendar days spanned by the series */
  daysActive: number
  /** Current cumulative P&L (last sample) in USD */
  netPnl: number
  /** Highest cumulative P&L ever reached (USD) */
  peakPnl: number
  /** Lowest cumulative P&L ever reached (USD) — negative if they went red */
  troughPnl: number
  /** Fraction of samples where cumulative P&L was >= 0 (0-1). Insider: >0.9 */
  positiveRatio: number
  /** Largest peak-to-trough decline as a fraction of the running peak (0-1). Insider: <0.10 */
  maxDrawdown: number
  /** Same drawdown expressed in USD */
  maxDrawdownUsd: number
  /** How deep the curve ever went below zero, as a fraction of peak (0 = never red) */
  belowZeroDepth: number
  /** Fraction of time windows where the curve rose (0-1). Insider: >0.8 */
  monotonicity: number
  /** Ordinary-least-squares slope of the real curve, USD per day */
  slopePerDay: number
  /** Steepness of the climb in *normalized* space, degrees 0-90. Insider: high */
  slopeAngleDeg: number
  /** R^2 of the straight-line fit (0-1) — how straight/consistent the climb is */
  upSlopeConsistency: number
  /** Slope over roughly the last two weeks, USD per day (are they still climbing?) */
  recentSlopePerDay: number
  /** netPnl / daysActive — average $/day accumulation */
  rampSpeed: number
}

export interface RealCurveScore {
  /** 0-100 confidence that this graph has an insider/edge shape */
  score: number
  grade: 'DEFINITE_INSIDER' | 'LIKELY_INSIDER' | 'POSSIBLE_EDGE' | 'INCONCLUSIVE' | 'NORMAL'
  metrics: RealPnLMetrics
  reasons: string[]
}

/** Ordinary least-squares fit. Returns slope, intercept and R^2. */
function linregress(xs: number[], ys: number[]): { slope: number; intercept: number; r2: number } {
  const n = xs.length
  if (n < 2) return { slope: 0, intercept: ys[0] ?? 0, r2: 0 }

  let sumX = 0
  let sumY = 0
  for (let i = 0; i < n; i++) {
    sumX += xs[i]
    sumY += ys[i]
  }
  const meanX = sumX / n
  const meanY = sumY / n

  let sxx = 0
  let sxy = 0
  let syy = 0
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX
    const dy = ys[i] - meanY
    sxx += dx * dx
    sxy += dx * dy
    syy += dy * dy
  }

  if (sxx <= 0) return { slope: 0, intercept: meanY, r2: 0 }

  const slope = sxy / sxx
  const intercept = meanY - slope * meanX
  // R^2 = (explained variance) / (total variance)
  const r2 = syy > 0 ? clamp01((sxy * sxy) / (sxx * syy)) : 0
  return { slope, intercept, r2 }
}

const MS_PER_DAY = 24 * 60 * 60 * 1000

/**
 * Analyze the shape of a wallet's REAL cumulative-P&L graph.
 * `series` must be the raw PnLPoint[] from getUserPnLSeries (t in ms, p in USD);
 * it is sorted defensively here.
 */
export function analyzeRealPnLCurve(series: PnLPoint[]): RealPnLMetrics {
  const pts = [...series].filter(p => Number.isFinite(p.t) && Number.isFinite(p.p) && p.t > 0)
    .sort((a, b) => a.t - b.t)

  const empty: RealPnLMetrics = {
    points: 0,
    daysActive: 0,
    netPnl: 0,
    peakPnl: 0,
    troughPnl: 0,
    positiveRatio: 0,
    maxDrawdown: 1,
    maxDrawdownUsd: 0,
    belowZeroDepth: 0,
    monotonicity: 0,
    slopePerDay: 0,
    slopeAngleDeg: 0,
    upSlopeConsistency: 0,
    recentSlopePerDay: 0,
    rampSpeed: 0,
  }
  if (pts.length < 2) {
    if (pts.length === 1) empty.netPnl = pts[0].p
    return empty
  }

  const first = pts[0]
  const last = pts[pts.length - 1]
  const daysActive = Math.max(1 / 24, (last.t - first.t) / MS_PER_DAY)

  const netPnl = last.p
  let peakPnl = pts[0].p
  let troughPnl = pts[0].p
  let positiveCount = 0
  for (const pt of pts) {
    if (pt.p > peakPnl) peakPnl = pt.p
    if (pt.p < troughPnl) troughPnl = pt.p
    if (pt.p >= 0) positiveCount++
  }
  const positiveRatio = positiveCount / pts.length

  // Max drawdown against the running peak.
  let runningPeak = pts[0].p
  let maxDrawdownUsd = 0
  for (const pt of pts) {
    if (pt.p > runningPeak) runningPeak = pt.p
    const dd = runningPeak - pt.p
    if (dd > maxDrawdownUsd) maxDrawdownUsd = dd
  }
  const maxDrawdown = peakPnl > 0 ? clamp01(maxDrawdownUsd / peakPnl) : 1
  const belowZeroDepth = troughPnl < 0 ? clamp01(-troughPnl / Math.max(peakPnl, 1)) : 0

  // Monotonicity — fraction of evenly spaced windows that closed higher.
  const windowSize = Math.max(1, Math.min(20, Math.floor(pts.length * 0.05)))
  let ups = 0
  let windows = 0
  for (let i = windowSize; i < pts.length; i += windowSize) {
    if (pts[i].p > pts[i - windowSize].p) ups++
    windows++
  }
  const monotonicity = windows > 0 ? ups / windows : (last.p > first.p ? 1 : 0)

  // Real-units slope + straightness (R^2), fit over days-since-start.
  const daysAxis = pts.map(p => (p.t - first.t) / MS_PER_DAY)
  const pnlAxis = pts.map(p => p.p)
  const fit = linregress(daysAxis, pnlAxis)
  const slopePerDay = fit.slope
  const upSlopeConsistency = fit.r2

  // Normalized steepness: x in [0,1] across the span, y in [0,1] against peak.
  const peakForNorm = Math.max(peakPnl, 1)
  const xNorm = daysAxis.map(d => d / daysActive)
  const yNorm = pnlAxis.map(p => p / peakForNorm)
  const normFit = linregress(xNorm, yNorm)
  const slopeAngleDeg = Math.max(0, Math.min(90, (Math.atan(normFit.slope) * 180) / Math.PI))

  // Recent slope — last ~14 days of samples.
  const recentCutoff = last.t - 14 * MS_PER_DAY
  const recentIdx: number[] = []
  for (let i = 0; i < pts.length; i++) if (pts[i].t >= recentCutoff) recentIdx.push(i)
  let recentSlopePerDay = slopePerDay
  if (recentIdx.length >= 2) {
    const rx = recentIdx.map(i => daysAxis[i])
    const ry = recentIdx.map(i => pnlAxis[i])
    recentSlopePerDay = linregress(rx, ry).slope
  }

  const rampSpeed = netPnl / daysActive

  return {
    points: pts.length,
    daysActive,
    netPnl,
    peakPnl,
    troughPnl,
    positiveRatio,
    maxDrawdown,
    maxDrawdownUsd,
    belowZeroDepth,
    monotonicity,
    slopePerDay,
    slopeAngleDeg,
    upSlopeConsistency,
    recentSlopePerDay,
    rampSpeed,
  }
}

// Weights for the real-graph score. Positive-only + steep slope are what the
// user explicitly asked to rank on, so they carry the most weight.
const REAL_CURVE_WEIGHTS = {
  POSITIVE: 0.25, // curve stays in the green
  DRAWDOWN: 0.20, // never craters
  SLOPE: 0.25, // steep, not flat
  MONO: 0.15, // keeps climbing
  CONSISTENCY: 0.15, // straight line, not two lucky jumps
} as const

const realWeightSum = Object.values(REAL_CURVE_WEIGHTS).reduce((a, b) => a + b, 0)
if (Math.abs(realWeightSum - 1.0) > 0.001) {
  throw new Error(`Real curve weights do not sum to 1.0: ${realWeightSum}`)
}

/**
 * Score the shape of a real P&L graph (0-100) for insider/edge characteristics.
 */
export function scoreRealPnLCurve(m: RealPnLMetrics): RealCurveScore {
  // Component scores, each 0-100.
  // Positive ratio: 0.60 -> 0, 1.00 -> 100.
  const positiveScore = clamp01((m.positiveRatio - 0.6) / 0.4) * 100
  // Drawdown: 0 -> 100, 0.40 -> 0.
  const ddScore = clamp01(1 - m.maxDrawdown / 0.4) * 100
  // Slope angle: 5deg -> 0, 40deg -> 100.
  const slopeScore = clamp01((m.slopeAngleDeg - 5) / 35) * 100
  // Monotonicity: 0.5 -> 0, 0.95 -> 100.
  const monoScore = clamp01((m.monotonicity - 0.5) / 0.45) * 100
  // Straightness (R^2): already 0-1.
  const consistencyScore = clamp01(m.upSlopeConsistency) * 100

  const composite =
    positiveScore * REAL_CURVE_WEIGHTS.POSITIVE +
    ddScore * REAL_CURVE_WEIGHTS.DRAWDOWN +
    slopeScore * REAL_CURVE_WEIGHTS.SLOPE +
    monoScore * REAL_CURVE_WEIGHTS.MONO +
    consistencyScore * REAL_CURVE_WEIGHTS.CONSISTENCY

  let bonus = 0
  if (m.netPnl > 50000 && m.positiveRatio > 0.9) bonus += 8
  if (m.maxDrawdown < 0.05 && m.positiveRatio > 0.85) bonus += 8
  if (m.slopePerDay > 0 && m.recentSlopePerDay > m.slopePerDay * 1.2) bonus += 4

  let penalty = 0
  if (m.points < 14) penalty += 20 // barely any graph to read
  else if (m.points < 30) penalty += 10
  if (m.netPnl <= 0) penalty += 40 // a losing curve can't be an insider shape
  if (m.belowZeroDepth > 0.25) penalty += 10 // spent real time deep in the red

  const score = Math.round(Math.max(0, Math.min(100, composite + bonus - penalty)))

  let grade: RealCurveScore['grade']
  if (score >= 80) grade = 'DEFINITE_INSIDER'
  else if (score >= 65) grade = 'LIKELY_INSIDER'
  else if (score >= 50) grade = 'POSSIBLE_EDGE'
  else if (score >= 35) grade = 'INCONCLUSIVE'
  else grade = 'NORMAL'

  const reasons: string[] = []
  if (m.positiveRatio >= 0.95) reasons.push(`P&L stayed positive ${(m.positiveRatio * 100).toFixed(0)}% of the time — essentially never in the red`)
  else if (m.positiveRatio >= 0.8) reasons.push(`P&L positive ${(m.positiveRatio * 100).toFixed(0)}% of the time`)
  if (m.maxDrawdown < 0.05 && m.peakPnl > 0) reasons.push(`Barely any drawdown — worst dip was ${(m.maxDrawdown * 100).toFixed(1)}% off peak`)
  else if (m.maxDrawdown < 0.15 && m.peakPnl > 0) reasons.push(`Small drawdowns — worst was ${(m.maxDrawdown * 100).toFixed(0)}% off peak`)
  if (m.slopeAngleDeg >= 30) reasons.push(`Steep, sustained climb (${m.slopeAngleDeg.toFixed(0)}° normalized slope)`)
  else if (m.slopeAngleDeg >= 15) reasons.push(`Clear upward slope (${m.slopeAngleDeg.toFixed(0)}° normalized)`)
  if (m.monotonicity >= 0.8) reasons.push(`Curve rises in ${(m.monotonicity * 100).toFixed(0)}% of time windows`)
  if (m.upSlopeConsistency >= 0.9) reasons.push(`Remarkably straight climb (R²=${m.upSlopeConsistency.toFixed(2)}) — not one lucky jump`)
  else if (m.upSlopeConsistency >= 0.75) reasons.push(`Consistent climb (R²=${m.upSlopeConsistency.toFixed(2)})`)
  if (m.slopePerDay > 0 && m.recentSlopePerDay > m.slopePerDay * 1.2) reasons.push('Still accelerating — recent gains outpace the lifetime average')
  if (m.netPnl > 0 && m.daysActive >= 1) reasons.push(`Net +$${Math.round(m.netPnl).toLocaleString()} over ${Math.round(m.daysActive)} days ($${Math.round(m.rampSpeed).toLocaleString()}/day)`)

  // Warnings
  if (m.points < 14) reasons.push(`⚠ Only ${m.points} P&L samples — shape may be unreliable`)
  if (m.netPnl <= 0) reasons.push('⚠ Net P&L is not positive')
  if (m.belowZeroDepth > 0.25) reasons.push('⚠ Spent real time meaningfully in the red')

  return { score, grade, metrics: m, reasons }
}

/**
 * Hard gate for the "positive-only, high-angle, not flat/negative" list the
 * user asked for. Returns true only when the graph is unambiguously an
 * upward, mostly-green, non-flat curve.
 */
export function isInsiderShapeCurve(m: RealPnLMetrics): boolean {
  return (
    m.netPnl > 0 &&
    m.positiveRatio >= 0.75 &&
    m.maxDrawdown <= 0.35 &&
    m.slopeAngleDeg >= 6 &&
    m.points >= 10
  )
}

/**
 * Downsample a P&L series to at most `maxPoints` evenly-spaced cumulative
 * values for a compact sparkline. Always keeps the first and last sample.
 */
export function downsamplePnLSeries(series: PnLPoint[], maxPoints = 48): number[] {
  const pts = [...series].filter(p => Number.isFinite(p.p) && Number.isFinite(p.t) && p.t > 0)
    .sort((a, b) => a.t - b.t)
  if (pts.length === 0) return []
  if (pts.length <= maxPoints) return pts.map(p => p.p)

  const out: number[] = []
  const step = (pts.length - 1) / (maxPoints - 1)
  for (let i = 0; i < maxPoints; i++) {
    const idx = Math.round(i * step)
    out.push(pts[Math.min(idx, pts.length - 1)].p)
  }
  return out
}
