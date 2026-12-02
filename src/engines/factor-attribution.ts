/**
 * Factor Attribution Engine, Lead-Lag Cross-Correlation & Feature Admission Gate
 * ===============================================================================
 * Pure leaf module (no imports from other `src/engines/*`) implementing §5 and §9
 * of `docs/ADVANCED_ORDERBOOK_SYSTEM.md`:
 *   1. Resamples irregular ticks into 1-second bars (computing Δlogit changes for
 *      game model and reference odds probabilities).
 *   2. Fits standardized ridge regression with purged walk-forward CV (embargo >= h).
 *   3. Measures Spearman IC, t-statistics, and lead-lag cross-correlation (-10s..+10s).
 *   4. Gates features automatically: IC >= 0.03, |t| >= 3, positive lead lag > 0,
 *      positive out-of-sample incremental R², and multi-week stability.
 *   5. Attributes trailing window midpoint moves into factor cents + unexplained share.
 */

export const ATTRIBUTION_FACTOR_IDS = [
  'gameModel',
  'refOdds',
  'ofiZ',
  'microMinusMid',
  'cancelSkew',
  'smartFlow',
  'structGap',
] as const

export type AttributionFactorId = (typeof ATTRIBUTION_FACTOR_IDS)[number]

export const FACTOR_LABELS: Record<AttributionFactorId, string> = {
  gameModel: 'Game model',
  refOdds: 'Ref odds',
  ofiZ: 'Clean OFI',
  microMinusMid: 'Micro − Mid',
  cancelSkew: 'Cancel skew',
  smartFlow: 'Smart flow',
  structGap: 'Struct gap',
}

export type FeatureAdmissionStatus = 'ADMITTED' | 'WARMING_UP' | 'DEMOTED'

export interface FactorTickInput {
  ts: number
  midpoint: number
  gameModelProb?: number | null
  refOddsProb?: number | null
  ofiZ?: number | null
  microMinusMidCents?: number | null
  cancelSkew?: number | null
  smartFlowScore?: number | null
  structGapCents?: number | null
}

export interface FactorBar {
  /** Unix epoch second (`Math.floor(ts / 1000)`). */
  sec: number
  ts: number
  midpoint: number
  logitMid: number
  values: Partial<Record<AttributionFactorId, number>>
}

export interface FeatureHealthRow {
  id: AttributionFactorId
  label: string
  status: FeatureAdmissionStatus
  ic: number
  tStat: number
  bestLagMs: number
  leadsBook: boolean
  incrementalR2: number
  bestHorizonSec: number
  samples: number
  weeksObserved: number
  weeksPositive: number
  stabilityPassed: boolean
  failReasons: string[]
}

export interface FactorDriverContribution {
  id: AttributionFactorId
  label: string
  contributionCents: number
  shareOfAbsMove: number
  beta: number
  leadMs: number
  ic: number
  tStat: number
  incrementalR2: number
  status: FeatureAdmissionStatus
  failReasons: string[]
}

export interface PriceDriversReport {
  windowSec: number
  totalMoveCents: number
  explainedCents: number
  unexplainedCents: number
  explainedPct: number
  unexplainedShare: number
  privateInfoWarning: boolean
  warmingUp: boolean
  barsCollected: number
  minBarsRequired: number
  activeHorizonSec: number
  modelR2Oos: number
  drivers: FactorDriverContribution[]
  allFeatureHealth: FeatureHealthRow[]
  demotedFactors: AttributionFactorId[]
}

export interface FactorAttributionConfig {
  horizonsSec?: number[]
  attributionWindowSec?: number
  maxBars?: number
  minSamples?: number
  ridgeLambda?: number
  minIc?: number
  minTStat?: number
  minIncrementalR2?: number
  maxLagSec?: number
  cvFolds?: number
  minStableWeeks?: number
}

const DEFAULT_CONFIG: Required<FactorAttributionConfig> = {
  horizonsSec: [1, 5, 30, 120],
  attributionWindowSec: 60,
  maxBars: 600,
  minSamples: 20,
  ridgeLambda: 1.0,
  minIc: 0.03,
  minTStat: 3.0,
  minIncrementalR2: 0.002,
  maxLagSec: 10,
  cvFolds: 5,
  minStableWeeks: 3,
}

const WARMUP_FALLBACK_SCALES: Record<AttributionFactorId, number> = {
  gameModel: 0.45,
  refOdds: 0.25,
  ofiZ: 0.04,
  microMinusMid: 0.35,
  cancelSkew: 0.05,
  smartFlow: 0.06,
  structGap: 0.25,
}

export function safeLogit(p: number): number {
  const clamped = Math.min(0.995, Math.max(0.005, Number.isFinite(p) ? p : 0.5))
  return Math.log(clamped / (1 - clamped))
}

export function dLogitToCents(dLogit: number, mid: number): number {
  const m = Math.min(0.995, Math.max(0.005, Number.isFinite(mid) ? mid : 0.5))
  return dLogit * m * (1 - m) * 100
}

function clampVal(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo
  return v < lo ? lo : v > hi ? hi : v
}

function pearsonCorr(x: number[], y: number[]): number {
  const n = Math.min(x.length, y.length)
  if (n < 3) return 0
  let sx = 0
  let sy = 0
  for (let i = 0; i < n; i++) {
    sx += x[i]
    sy += y[i]
  }
  const mx = sx / n
  const my = sy / n
  let sxy = 0
  let sxx = 0
  let syy = 0
  for (let i = 0; i < n; i++) {
    const dx = x[i] - mx
    const dy = y[i] - my
    sxy += dx * dy
    sxx += dx * dx
    syy += dy * dy
  }
  const denom = Math.sqrt(sxx * syy)
  return denom > 1e-12 ? clampVal(sxy / denom, -1, 1) : 0
}

function averageRanks(values: number[]): number[] {
  const n = values.length
  const indexed = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v)
  const ranks = new Array<number>(n)
  let i = 0
  while (i < n) {
    let j = i + 1
    while (j < n && indexed[j].v === indexed[i].v) j++
    const avgRank = (i + j - 1) / 2 + 1
    for (let k = i; k < j; k++) {
      ranks[indexed[k].i] = avgRank
    }
    i = j
  }
  return ranks
}

/**
 * Computes Spearman rank correlation IC and t-statistic `ic * sqrt((n-2)/(1-ic^2))`.
 */
export function computeSpearmanIC(
  x: number[],
  y: number[]
): { ic: number; tStat: number; n: number } {
  const n = Math.min(x.length, y.length)
  if (n < 4) return { ic: 0, tStat: 0, n }
  const xs = x.slice(0, n)
  const ys = y.slice(0, n)
  const rx = averageRanks(xs)
  const ry = averageRanks(ys)
  const ic = pearsonCorr(rx, ry)
  const denom = Math.max(1e-6, 1 - ic * ic)
  const tStat = ic * Math.sqrt((n - 2) / denom)
  return { ic, tStat, n }
}

/**
 * Cross-correlates `x[t]` vs `dMid[t + lag]` across `lag in [-maxLagSec, +maxLagSec]`.
 * A positive `bestLagSec` means `x` moves BEFORE `dMid` (i.e. `x` leads the book).
 */
export function computeLeadLag(
  x: number[],
  dMid: number[],
  maxLagSec = 10
): {
  bestLagSec: number
  bestLagMs: number
  peakCorr: number
  corrAtZero: number
  leadsBook: boolean
} {
  const n = Math.min(x.length, dMid.length)
  if (n < 6) {
    return { bestLagSec: 0, bestLagMs: 0, peakCorr: 0, corrAtZero: 0, leadsBook: false }
  }

  let bestLagSec = 0
  let bestAbsCorr = -1
  let peakCorr = 0
  let corrAtZero = 0
  let bestNonPosAbsCorr = -1

  for (let lag = -maxLagSec; lag <= maxLagSec; lag++) {
    const start = Math.max(0, -lag)
    const end = Math.min(n, n - lag)
    if (end - start < 5) continue

    const xa: number[] = []
    const ya: number[] = []
    for (let t = start; t < end; t++) {
      xa.push(x[t])
      ya.push(dMid[t + lag])
    }
    const c = pearsonCorr(xa, ya)
    const absC = Math.abs(c)
    if (lag === 0) corrAtZero = c
    if (lag <= 0 && absC > bestNonPosAbsCorr) bestNonPosAbsCorr = absC

    // Prefer smaller |lag| on tiny ties, and require strictly meaningful correlation
    if (absC > bestAbsCorr + 1e-4) {
      bestAbsCorr = absC
      bestLagSec = lag
      peakCorr = c
    }
  }

  const leadsBook =
    bestLagSec > 0 && bestAbsCorr >= 0.03 && bestAbsCorr > bestNonPosAbsCorr + 1e-4

  return {
    bestLagSec,
    bestLagMs: bestLagSec * 1000,
    peakCorr,
    corrAtZero,
    leadsBook,
  }
}

function solveLinearSystem(A: number[][], b: number[]): number[] {
  const p = A.length
  const M = A.map((row, i) => [...row, b[i]])

  for (let col = 0; col < p; col++) {
    let pivotRow = col
    let maxAbs = Math.abs(M[col][col])
    for (let r = col + 1; r < p; r++) {
      const a = Math.abs(M[r][col])
      if (a > maxAbs) {
        maxAbs = a
        pivotRow = r
      }
    }
    if (pivotRow !== col) {
      const tmp = M[col]
      M[col] = M[pivotRow]
      M[pivotRow] = tmp
    }
    const diag = M[col][col]
    if (Math.abs(diag) < 1e-12) continue
    for (let j = col; j <= p; j++) M[col][j] /= diag
    for (let r = 0; r < p; r++) {
      if (r === col) continue
      const factor = M[r][col]
      if (Math.abs(factor) < 1e-15) continue
      for (let j = col; j <= p; j++) {
        M[r][j] -= factor * M[col][j]
      }
    }
  }

  return M.map((row) => (Number.isFinite(row[p]) ? row[p] : 0))
}

/**
 * Fits standardized linear ridge regression `y = intercept + X * betas`.
 * Constant or near-zero-variance columns receive `beta = 0`.
 */
export function solveRidgeRegression(
  X: number[][],
  y: number[],
  lambda = 1.0
): {
  intercept: number
  betas: number[]
  predict: (row: number[]) => number
} {
  const n = X.length
  const p = n > 0 ? X[0].length : 0
  if (n === 0 || p === 0 || y.length !== n) {
    return { intercept: 0, betas: new Array(p).fill(0), predict: () => 0 }
  }

  let yMean = 0
  for (let i = 0; i < n; i++) yMean += y[i]
  yMean /= n

  const means = new Array<number>(p).fill(0)
  const stds = new Array<number>(p).fill(0)

  for (let j = 0; j < p; j++) {
    let s = 0
    for (let i = 0; i < n; i++) s += X[i][j]
    means[j] = s / n
    let vs = 0
    for (let i = 0; i < n; i++) {
      const d = X[i][j] - means[j]
      vs += d * d
    }
    stds[j] = Math.sqrt(vs / n)
  }

  const activeCols: number[] = []
  for (let j = 0; j < p; j++) {
    if (stds[j] > 1e-9) activeCols.push(j)
  }

  if (activeCols.length === 0) {
    return {
      intercept: yMean,
      betas: new Array(p).fill(0),
      predict: () => yMean,
    }
  }

  const k = activeCols.length
  const A: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0))
  const rhs = new Array<number>(k).fill(0)

  for (let i = 0; i < n; i++) {
    const yc = y[i] - yMean
    for (let a = 0; a < k; a++) {
      const colA = activeCols[a]
      const za = (X[i][colA] - means[colA]) / stds[colA]
      rhs[a] += za * yc
      for (let b = a; b < k; b++) {
        const colB = activeCols[b]
        const zb = (X[i][colB] - means[colB]) / stds[colB]
        A[a][b] += za * zb
      }
    }
  }

  const effLambda = Math.max(1e-6, lambda)
  for (let a = 0; a < k; a++) {
    A[a][a] += effLambda
    for (let b = 0; b < a; b++) A[a][b] = A[b][a]
  }

  const wStd = solveLinearSystem(A, rhs)
  const betas = new Array<number>(p).fill(0)
  let intercept = yMean

  for (let a = 0; a < k; a++) {
    const col = activeCols[a]
    const bRaw = wStd[a] / stds[col]
    betas[col] = bRaw
    intercept -= bRaw * means[col]
  }

  return {
    intercept,
    betas,
    predict: (row: number[]) => {
      let sum = intercept
      for (let j = 0; j < p; j++) sum += betas[j] * (row[j] ?? 0)
      return sum
    },
  }
}

/**
 * Expanding-window purged walk-forward cross-validation with `embargo >= h` bars
 * between each training fold's end and the test fold's start.
 */
export function purgedWalkForwardCV(
  X: number[][],
  y: number[],
  embargoBars: number,
  lambda = 1.0,
  nFolds = 5
): { r2Oos: number; nTest: number } {
  const n = Math.min(X.length, y.length)
  const embargo = Math.max(1, embargoBars)
  if (n < 12 + embargo) return { r2Oos: 0, nTest: 0 }

  const minTrain = Math.max(8, Math.floor(n * 0.35))
  const availTest = n - minTrain - embargo
  if (availTest < 4) return { r2Oos: 0, nTest: 0 }

  const folds = Math.max(2, Math.min(nFolds, Math.floor(availTest / 2)))
  const foldSize = Math.max(2, Math.floor(availTest / folds))

  const preds: number[] = []
  const actuals: number[] = []

  for (let f = 0; f < folds; f++) {
    const testStart = minTrain + embargo + f * foldSize
    const testEnd = f === folds - 1 ? n : Math.min(n, testStart + foldSize)
    const trainEnd = testStart - embargo
    if (trainEnd < 8 || testEnd <= testStart) continue

    const model = solveRidgeRegression(X.slice(0, trainEnd), y.slice(0, trainEnd), lambda)
    for (let i = testStart; i < testEnd; i++) {
      preds.push(model.predict(X[i]))
      actuals.push(y[i])
    }
  }

  if (actuals.length < 4) return { r2Oos: 0, nTest: actuals.length }

  let meanY = 0
  for (const a of actuals) meanY += a
  meanY /= actuals.length

  let sse = 0
  let sst = 0
  for (let i = 0; i < actuals.length; i++) {
    const err = actuals[i] - preds[i]
    const dev = actuals[i] - meanY
    sse += err * err
    sst += dev * dev
  }

  if (sst <= 1e-12) return { r2Oos: 0, nTest: actuals.length }
  return {
    r2Oos: clampVal(1 - sse / sst, -1, 1),
    nTest: actuals.length,
  }
}

function buildHorizonDataset(
  bars: FactorBar[],
  horizon: number,
  factors: AttributionFactorId[]
): { X: number[][]; y: number[] } {
  const X: number[][] = []
  const y: number[] = []
  for (let i = 0; i + horizon < bars.length; i++) {
    const row = factors.map((id) => bars[i].values[id] ?? 0)
    const dLogit = bars[i + horizon].logitMid - bars[i].logitMid
    X.push(row)
    y.push(dLogit)
  }
  return { X, y }
}

/**
 * Evaluates all 7 candidate factors across horizons, lead-lag cross-correlation,
 * purged walk-forward incremental R², and multi-week stability, then attributes the
 * trailing `attributionWindowSec` midpoint move using admitted factors.
 */
export function runBatchFactorAttribution(
  bars: FactorBar[],
  config: FactorAttributionConfig = {},
  weeklyBars?: FactorBar[][]
): PriceDriversReport {
  const cfg = { ...DEFAULT_CONFIG, ...config }
  const horizons = cfg.horizonsSec.slice().sort((a, b) => a - b)
  const supportedHorizons = horizons.filter((h) => bars.length >= cfg.minSamples + h)
  const warmingUp = supportedHorizons.length === 0

  const lastBar = bars[bars.length - 1]
  const windowStartSec = lastBar ? lastBar.sec - cfg.attributionWindowSec : 0
  let startBar = lastBar
  for (let i = 0; i < bars.length; i++) {
    if (bars[i].sec >= windowStartSec) {
      startBar = bars[i]
      break
    }
  }

  const totalMoveCents =
    lastBar && startBar ? (lastBar.midpoint - startBar.midpoint) * 100 : 0
  const avgMid =
    lastBar && startBar ? clampVal((lastBar.midpoint + startBar.midpoint) / 2, 0.01, 0.99) : 0.5

  // Count non-null observations per factor
  const sampleCountMap = new Map<AttributionFactorId, number>()
  for (const id of ATTRIBUTION_FACTOR_IDS) {
    let cnt = 0
    for (const b of bars) {
      if (b.values[id] != null && Number.isFinite(b.values[id]!)) cnt++
    }
    sampleCountMap.set(id, cnt)
  }

  const activeFactors = ATTRIBUTION_FACTOR_IDS.filter(
    (id) => (sampleCountMap.get(id) ?? 0) >= Math.min(cfg.minSamples, 5)
  )

  // Compute backward 1s Δlogit(mid) series (`dMid[t] = logitMid[t] - logitMid[t-1]`,
  // aligned with `x[t]` so lag > 0 strictly measures x[t] predicting future Δmid[t+lag])
  const dMidBack1s: number[] = []
  for (let i = 1; i < bars.length; i++) {
    dMidBack1s.push(bars[i].logitMid - bars[i - 1].logitMid)
  }

  const allFeatureHealth: FeatureHealthRow[] = []

  if (warmingUp) {
    for (const id of ATTRIBUTION_FACTOR_IDS) {
      const samples = sampleCountMap.get(id) ?? 0
      allFeatureHealth.push({
        id,
        label: FACTOR_LABELS[id],
        status: 'WARMING_UP',
        ic: 0,
        tStat: 0,
        bestLagMs: 0,
        leadsBook: false,
        incrementalR2: 0,
        bestHorizonSec: horizons[0] ?? 1,
        samples,
        weeksObserved: 0,
        weeksPositive: 0,
        stabilityPassed: true,
        failReasons: [`Warming up (${samples}/${cfg.minSamples} samples)`],
      })
    }

    const drivers: FactorDriverContribution[] = []
    if (lastBar && startBar && bars.length >= 2) {
      const startIdx = Math.max(0, bars.indexOf(startBar))
      const windowBars = bars.slice(startIdx)
      for (const hRow of allFeatureHealth) {
        if (hRow.samples === 0) continue
        let sumVal = 0
        let count = 0
        for (const wb of windowBars) {
          const v = wb.values[hRow.id]
          if (v != null && Number.isFinite(v)) {
            sumVal += v
            count++
          }
        }
        if (count === 0) continue
        // Diff inputs (gameModel/refOdds) accumulate; level inputs average
        const isDiff = hRow.id === 'gameModel' || hRow.id === 'refOdds'
        const effectiveSignal = isDiff ? sumVal : sumVal / count
        const contributionCents =
          effectiveSignal * WARMUP_FALLBACK_SCALES[hRow.id] * (hRow.id === 'microMinusMid' || hRow.id === 'structGap' ? 1 : avgMid * (1 - avgMid) * 100)
        drivers.push({
          id: hRow.id,
          label: hRow.label,
          contributionCents,
          shareOfAbsMove: Math.abs(totalMoveCents) > 0.05 ? Math.abs(contributionCents) / Math.abs(totalMoveCents) : 0,
          beta: WARMUP_FALLBACK_SCALES[hRow.id],
          leadMs: 0,
          ic: 0,
          tStat: 0,
          incrementalR2: 0,
          status: 'WARMING_UP',
          failReasons: hRow.failReasons,
        })
      }
      drivers.sort((a, b) => Math.abs(b.contributionCents) - Math.abs(a.contributionCents))
    }

    const explainedCents = drivers.reduce((s, d) => s + d.contributionCents, 0)
    const unexplainedCents = totalMoveCents - explainedCents
    const absTotal = Math.max(0.25, Math.abs(totalMoveCents))
    const explainedPct = clampVal((1 - Math.abs(unexplainedCents) / absTotal) * 100, 0, 100)
    const unexplainedShare = clampVal(Math.abs(unexplainedCents) / absTotal, 0, 1)

    return {
      windowSec: cfg.attributionWindowSec,
      totalMoveCents,
      explainedCents,
      unexplainedCents,
      explainedPct,
      unexplainedShare,
      privateInfoWarning: false,
      warmingUp: true,
      barsCollected: bars.length,
      minBarsRequired: cfg.minSamples + (horizons[0] ?? 1),
      activeHorizonSec: horizons[0] ?? 1,
      modelR2Oos: 0,
      drivers,
      allFeatureHealth,
      demotedFactors: [],
    }
  }

  // Evaluate each factor across supported horizons
  const cvCacheByHorizon = new Map<number, { fullR2: number }>()
  const getFullCvForHorizon = (h: number): number => {
    const cached = cvCacheByHorizon.get(h)
    if (cached) return cached.fullR2
    if (activeFactors.length === 0) {
      cvCacheByHorizon.set(h, { fullR2: 0 })
      return 0
    }
    const { X, y } = buildHorizonDataset(bars, h, activeFactors)
    const { r2Oos } = purgedWalkForwardCV(X, y, h, cfg.ridgeLambda, cfg.cvFolds)
    cvCacheByHorizon.set(h, { fullR2: r2Oos })
    return r2Oos
  }

  for (const id of ATTRIBUTION_FACTOR_IDS) {
    const samples = sampleCountMap.get(id) ?? 0
    const label = FACTOR_LABELS[id]

    if (samples < cfg.minSamples) {
      allFeatureHealth.push({
        id,
        label,
        status: 'DEMOTED',
        ic: 0,
        tStat: 0,
        bestLagMs: 0,
        leadsBook: false,
        incrementalR2: 0,
        bestHorizonSec: supportedHorizons[0],
        samples,
        weeksObserved: 0,
        weeksPositive: 0,
        stabilityPassed: false,
        failReasons: [`Insufficient samples (${samples}/${cfg.minSamples})`],
      })
      continue
    }

    // 1. Best horizon by |tStat| of Spearman IC
    let bestH = supportedHorizons[0]
    let bestIc = 0
    let bestT = 0
    let bestAbsT = -1

    for (const h of supportedHorizons) {
      const xs: number[] = []
      const ys: number[] = []
      for (let i = 0; i + h < bars.length; i++) {
        const v = bars[i].values[id]
        if (v == null || !Number.isFinite(v)) continue
        xs.push(v)
        ys.push(bars[i + h].logitMid - bars[i].logitMid)
      }
      const res = computeSpearmanIC(xs, ys)
      if (Math.abs(res.tStat) > bestAbsT) {
        bestAbsT = Math.abs(res.tStat)
        bestIc = res.ic
        bestT = res.tStat
        bestH = h
      }
    }

    // 2. Lead-lag correlation vs 1s backward Δlogit(mid) (`x[t]` vs `logit[t+lag]-logit[t+lag-1]`)
    const xSeries1s = bars.slice(1).map((b) => b.values[id] ?? 0)
    const ll = computeLeadLag(xSeries1s, dMidBack1s, cfg.maxLagSec)

    // 3. Out-of-sample purged walk-forward incremental R² at factor's best horizon
    const fullR2AtH = getFullCvForHorizon(bestH)
    const withoutJ = activeFactors.filter((f) => f !== id)
    let withoutR2 = 0
    if (withoutJ.length > 0) {
      const ds = buildHorizonDataset(bars, bestH, withoutJ)
      withoutR2 = purgedWalkForwardCV(ds.X, ds.y, bestH, cfg.ridgeLambda, cfg.cvFolds).r2Oos
    }
    const incrementalR2 = fullR2AtH - withoutR2

    // 4. Optional multi-week IC sign consistency check (§9 requirement #4)
    let weeksObserved = 0
    let weeksPositive = 0
    let stabilityPassed = true
    if (weeklyBars && weeklyBars.length > 0) {
      const overallSign = bestIc >= 0 ? 1 : -1
      weeksObserved = weeklyBars.length
      for (const wb of weeklyBars) {
        const xs: number[] = []
        const ys: number[] = []
        for (let i = 0; i + bestH < wb.length; i++) {
          const v = wb[i].values[id]
          if (v == null || !Number.isFinite(v)) continue
          xs.push(v)
          ys.push(wb[i + bestH].logitMid - wb[i].logitMid)
        }
        const wkIc = computeSpearmanIC(xs, ys)
        if (wkIc.n >= 6 && wkIc.ic * overallSign >= cfg.minIc) {
          weeksPositive++
        }
      }
      if (weeklyBars.length >= cfg.minStableWeeks && weeksPositive < cfg.minStableWeeks) {
        stabilityPassed = false
      }
    }

    const failReasons: string[] = []
    if (Math.abs(bestIc) < cfg.minIc) failReasons.push(`IC ${bestIc.toFixed(3)} < ${cfg.minIc}`)
    if (Math.abs(bestT) < cfg.minTStat) failReasons.push(`|t| ${Math.abs(bestT).toFixed(2)} < ${cfg.minTStat}`)
    if (!ll.leadsBook) failReasons.push(`Does not lead book (lag ${(ll.bestLagMs / 1000).toFixed(1)}s)`)
    if (incrementalR2 < cfg.minIncrementalR2) {
      failReasons.push(`Inc R² ${incrementalR2.toFixed(4)} < ${cfg.minIncrementalR2}`)
    }
    if (!stabilityPassed) {
      failReasons.push(`Unstable across weeks (${weeksPositive}/${weeksObserved})`)
    }

    const status: FeatureAdmissionStatus = failReasons.length === 0 ? 'ADMITTED' : 'DEMOTED'
    allFeatureHealth.push({
      id,
      label,
      status,
      ic: bestIc,
      tStat: bestT,
      bestLagMs: ll.bestLagMs,
      leadsBook: ll.leadsBook,
      incrementalR2,
      bestHorizonSec: bestH,
      samples,
      weeksObserved,
      weeksPositive,
      stabilityPassed,
      failReasons,
    })
  }

  // Pick overall best CV horizon
  let activeHorizonSec = supportedHorizons[0]
  let modelR2Oos = -Infinity
  for (const h of supportedHorizons) {
    const r2 = getFullCvForHorizon(h)
    if (r2 > modelR2Oos) {
      modelR2Oos = r2
      activeHorizonSec = h
    }
  }
  if (!Number.isFinite(modelR2Oos)) modelR2Oos = 0

  const admittedRows = allFeatureHealth.filter((r) => r.status === 'ADMITTED')
  const demotedFactors = allFeatureHealth
    .filter((r) => r.status === 'DEMOTED')
    .map((r) => r.id)

  const drivers: FactorDriverContribution[] = []
  if (admittedRows.length > 0 && bars.length >= 4 && lastBar && startBar) {
    // Fit lag-aligned 1s ridge regression on ADMITTED factors: since `bestLagSec = L >= 1`
    // pairs `x[t]` with `logit[t+L] - logit[t+L-1]`, return `logit[u+1] - logit[u]` aligns with `x[u + 1 - L]`.
    const lagByFactor = new Map<AttributionFactorId, number>()
    let maxLookback = 0
    for (const row of admittedRows) {
      const lag = Math.max(1, Math.round(row.bestLagMs / 1000))
      const lookback = lag - 1
      lagByFactor.set(row.id, lookback)
      if (lookback > maxLookback) maxLookback = lookback
    }

    const fitX: number[][] = []
    const fitY: number[] = []
    for (let t = maxLookback; t + 1 < bars.length; t++) {
      fitX.push(
        admittedRows.map((row) => {
          const lookback = lagByFactor.get(row.id) ?? 0
          return bars[t - lookback]?.values[row.id] ?? 0
        })
      )
      fitY.push(bars[t + 1].logitMid - bars[t].logitMid)
    }

    const ridge = solveRidgeRegression(fitX, fitY, cfg.ridgeLambda)
    const startIdx = Math.max(maxLookback, bars.indexOf(startBar))

    admittedRows.forEach((row, j) => {
      const beta = ridge.betas[j] ?? 0
      const lookback = lagByFactor.get(row.id) ?? 0
      let sumDLogit = 0
      for (let t = startIdx; t + 1 < bars.length; t++) {
        const xVal = bars[t - lookback]?.values[row.id] ?? 0
        sumDLogit += beta * xVal
      }
      const contributionCents = dLogitToCents(sumDLogit, avgMid)
      drivers.push({
        id: row.id,
        label: row.label,
        contributionCents,
        shareOfAbsMove:
          Math.abs(totalMoveCents) > 0.05
            ? Math.abs(contributionCents) / Math.abs(totalMoveCents)
            : 0,
        beta,
        leadMs: row.bestLagMs,
        ic: row.ic,
        tStat: row.tStat,
        incrementalR2: row.incrementalR2,
        status: row.status,
        failReasons: row.failReasons,
      })
    })
    drivers.sort((a, b) => Math.abs(b.contributionCents) - Math.abs(a.contributionCents))
  }

  const explainedCents = drivers.reduce((s, d) => s + d.contributionCents, 0)
  const unexplainedCents = totalMoveCents - explainedCents
  const absTotal = Math.max(0.25, Math.abs(totalMoveCents))
  const unexplainedShare = clampVal(Math.abs(unexplainedCents) / absTotal, 0, 1)
  const explainedPct = clampVal((1 - unexplainedShare) * 100, 0, 100)
  const privateInfoWarning = Math.abs(totalMoveCents) >= 1.5 && unexplainedShare >= 0.45

  return {
    windowSec: cfg.attributionWindowSec,
    totalMoveCents,
    explainedCents,
    unexplainedCents,
    explainedPct,
    unexplainedShare,
    privateInfoWarning,
    warmingUp: false,
    barsCollected: bars.length,
    minBarsRequired: cfg.minSamples + (horizons[0] ?? 1),
    activeHorizonSec,
    modelR2Oos,
    drivers,
    allFeatureHealth,
    demotedFactors,
  }
}

/**
 * Stateful streaming tracker that resamples live ticks into 1-second bars and
 * caches full ridge / CV evaluation so 20Hz UI updates remain < 0.1ms.
 */
export class FactorAttributionTracker {
  private readonly cfg: Required<FactorAttributionConfig>
  private readonly bars: FactorBar[] = []
  private lastGameProb: number | null = null
  private lastRefProb: number | null = null
  private lastGameBarSec: number | null = null
  private lastRefBarSec: number | null = null
  private lastEvaluatedSec: number | null = null
  private cachedReport: PriceDriversReport | null = null

  constructor(config: FactorAttributionConfig = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...config }
  }

  reset(): void {
    this.bars.length = 0
    this.lastGameProb = null
    this.lastRefProb = null
    this.lastGameBarSec = null
    this.lastRefBarSec = null
    this.lastEvaluatedSec = null
    this.cachedReport = null
  }

  getBars(): FactorBar[] {
    return this.bars.slice()
  }

  update(tick: FactorTickInput): PriceDriversReport {
    const ts = Number.isFinite(tick.ts) ? tick.ts : Date.now()
    const sec = Math.floor(ts / 1000)
    const midpoint = clampVal(tick.midpoint, 0.005, 0.995)
    const logitMid = safeLogit(midpoint)

    const prevBar = this.bars[this.bars.length - 1]
    const isSameSec = prevBar != null && prevBar.sec === sec

    // Convert probability feeds to Δlogit deltas per new second
    let gameDelta: number | undefined
    if (tick.gameModelProb != null && Number.isFinite(tick.gameModelProb)) {
      if (this.lastGameProb == null) {
        gameDelta = 0
        this.lastGameProb = tick.gameModelProb
        this.lastGameBarSec = sec
      } else if (this.lastGameBarSec === sec) {
        // Keep delta anchored to prior bar within the same 1s bucket
        const priorLogit = safeLogit(this.lastGameProb)
        gameDelta = safeLogit(tick.gameModelProb) - priorLogit
      } else {
        gameDelta = safeLogit(tick.gameModelProb) - safeLogit(this.lastGameProb)
        this.lastGameProb = tick.gameModelProb
        this.lastGameBarSec = sec
      }
    }

    let refDelta: number | undefined
    if (tick.refOddsProb != null && Number.isFinite(tick.refOddsProb)) {
      if (this.lastRefProb == null) {
        refDelta = 0
        this.lastRefProb = tick.refOddsProb
        this.lastRefBarSec = sec
      } else if (this.lastRefBarSec === sec) {
        const priorLogit = safeLogit(this.lastRefProb)
        refDelta = safeLogit(tick.refOddsProb) - priorLogit
      } else {
        refDelta = safeLogit(tick.refOddsProb) - safeLogit(this.lastRefProb)
        this.lastRefProb = tick.refOddsProb
        this.lastRefBarSec = sec
      }
    }

    const values: Partial<Record<AttributionFactorId, number>> = isSameSec ? { ...prevBar.values } : {}
    if (gameDelta != null) values.gameModel = gameDelta
    if (refDelta != null) values.refOdds = refDelta
    if (tick.ofiZ != null && Number.isFinite(tick.ofiZ)) values.ofiZ = tick.ofiZ
    if (tick.microMinusMidCents != null && Number.isFinite(tick.microMinusMidCents)) {
      values.microMinusMid = tick.microMinusMidCents
    }
    if (tick.cancelSkew != null && Number.isFinite(tick.cancelSkew)) values.cancelSkew = tick.cancelSkew
    if (tick.smartFlowScore != null && Number.isFinite(tick.smartFlowScore)) {
      values.smartFlow = tick.smartFlowScore
    }
    if (tick.structGapCents != null && Number.isFinite(tick.structGapCents)) {
      values.structGap = tick.structGapCents
    }

    if (isSameSec) {
      prevBar.ts = ts
      prevBar.midpoint = midpoint
      prevBar.logitMid = logitMid
      prevBar.values = values
    } else {
      // Drop out-of-order stale past ticks cleanly
      if (prevBar && sec < prevBar.sec && this.cachedReport) {
        return this.cachedReport
      }
      this.bars.push({ sec, ts, midpoint, logitMid, values })
      while (this.bars.length > this.cfg.maxBars) {
        this.bars.shift()
      }
    }

    // Recompute full ridge/CV once per new 1-second bar (or before first report)
    if (this.lastEvaluatedSec !== sec || !this.cachedReport) {
      this.lastEvaluatedSec = sec
      this.cachedReport = runBatchFactorAttribution(this.bars, this.cfg)
    }

    return this.cachedReport
  }
}
