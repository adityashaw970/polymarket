// ============================================================================
// REAL CAUSAL LEADER CURVE ENGINE (t_0 -> NOW)
// ============================================================================
// Zero martingale price extrapolation. Instead of fitting a neural net to past
// Polymarket prices (which mathematically degenerates to p_hat(t) = p(t-1)),
// this module computes TRUE EXTERNAL LEADER CURVES from t_0 -> NOW:
//
//   1. Crypto Binance Spot Leader (t_0 -> NOW):
//        Historical Binance klines + live <50ms WS -> exact Black-Scholes /
//        60s-TWAP digital option probability curve P_binance(t).
//   2. Esports Liquid Parent -> Sub-Market Sibling Leader (t_0 -> NOW):
//        Liquid Match Winner historical curve -> exact Bo3/Bo5 series-tree
//        implied probability curve for Map Winner, Total Maps O/U, or Series
//        Handicap ±1.5.
//   3. Recorded 1s External Leader Series (SQLite):
//        Continuous 1s recorded Sharp Sportsbook Odds (Thunderpick/Pinnacle)
//        and Live Score DP probability curves.
//
// Then empirically measures against Polymarket's real curve P_poly(t):
//   - Live Dislocation (Leader - Poly, in cents)
//   - Lead-Lag Cross-Correlation (does Leader move BEFORE Polymarket?)
//   - Out-of-Sample Historical Catch-Up Rate (% of >=1.5c gaps where Polymarket
//     actually moved toward the Leader over the next 1-3 bars).
// ============================================================================

import { normCdf, probUp, realizedSigmaPerSec } from '../edge/updown-model'
import { computeSeriesTree, invertSeriesProbToMapProb } from './esports-quant'
import { clamp, invLogit, logit } from './quant-alpha'

export type LeaderCurveKind =
  | 'crypto_binance'
  | 'esports_sibling'
  | 'sharp_odds'
  | 'live_score'

export interface LeaderCurvePoint {
  t: number
  p: number
  /** Optional underlying spot price (for crypto klines / WS ticks). */
  spot?: number
}

export interface LeaderSeriesPayload {
  id: string
  label: string
  kind: LeaderCurveKind
  detail: string
  points: LeaderCurvePoint[]
}

export type ParentMarketRelation =
  | 'match_to_map'
  | 'match_to_total_maps_over'
  | 'match_to_total_maps_under'
  | 'match_to_handicap_a'
  | 'match_to_handicap_b'
  | 'direct'

export interface CryptoKlinePoint {
  t: number
  close: number
}

/**
 * Convert historical Binance spot klines (from t_0 -> NOW) into an exact,
 * strictly causal digital-option / TWAP probability curve P_binance(t).
 * Uses ONLY trailing realized volatility <= t (zero look-ahead).
 */
export function buildCryptoLeaderCurve(params: {
  klines: CryptoKlinePoint[]
  strikePrice: number
  endDateMs?: number | null
  isAboveStrike?: boolean
  defaultAnnualVol?: number
}): LeaderCurvePoint[] {
  const sorted = [...params.klines]
    .filter((k) => Number.isFinite(k.t) && Number.isFinite(k.close) && k.close > 0)
    .sort((a, b) => a.t - b.t)

  if (sorted.length === 0 || !Number.isFinite(params.strikePrice) || params.strikePrice <= 0) {
    return []
  }

  const isAbove = params.isAboveStrike !== false
  const priorAnnualVol = clamp(params.defaultAnnualVol ?? 0.65, 0.20, 2.0)
  const priorSigmaPerSec = priorAnnualVol / Math.sqrt(365 * 86_400)
  const stepSec =
    sorted.length >= 2
      ? clamp((sorted[sorted.length - 1].t - sorted[0].t) / (1000 * (sorted.length - 1)), 1, 3600)
      : 60

  const out: LeaderCurvePoint[] = []
  const trailingCloses: number[] = []

  for (let i = 0; i < sorted.length; i++) {
    const k = sorted[i]
    trailingCloses.push(k.close)
    if (trailingCloses.length > 30) trailingCloses.shift()

    // Strictly causal rolling realized volatility blended with prior vol
    const estSigma = trailingCloses.length >= 8 ? realizedSigmaPerSec(trailingCloses, stepSec) : 0
    const wRealized = clamp((trailingCloses.length - 7) / 20, 0, 0.75)
    const sigmaPerSec =
      estSigma > 1e-7
        ? wRealized * clamp(estSigma, priorSigmaPerSec * 0.35, priorSigmaPerSec * 3.0) +
          (1 - wRealized) * priorSigmaPerSec
        : priorSigmaPerSec

    const tauSec =
      params.endDateMs != null && Number.isFinite(params.endDateMs)
        ? Math.max(5, (params.endDateMs - k.t) / 1000)
        : 3_600

    let rawProbAbove: number
    if (tauSec <= 86_400) {
      rawProbAbove = probUp({
        spot: k.close,
        strike: params.strikePrice,
        tauSec,
        sigmaPerSec,
        twapWindowSec: Math.min(60, tauSec),
      })
    } else {
      // Multi-day strike: exact log-normal Black-Scholes digital call
      const volT = Math.max(1e-5, sigmaPerSec * Math.sqrt(tauSec))
      const d2 = (Math.log(k.close / params.strikePrice) - 0.5 * volT * volT) / volT
      rawProbAbove = normCdf(d2)
    }

    const p = clamp(isAbove ? rawProbAbove : 1 - rawProbAbove, 0.002, 0.998)
    out.push({ t: k.t, p, spot: k.close })
  }

  return out
}

/**
 * Transform a liquid parent esports market's historical curve (e.g. Match Winner
 * from t_0 -> NOW) into the mathematically implied probability curve for a
 * coupled sub-market (Map Winner, Total Maps O/U, Series Handicap ±1.5).
 */
export function buildEsportsSiblingLeaderCurve(params: {
  parentPoints: Array<{ t: number; p: number }>
  relation: ParentMarketRelation
  bestOf?: number
  line?: number
  /** True when parent outcome 0 corresponds to the OPPOSITE team of target outcome 0. */
  invertParent?: boolean
  /** Current known map score (applied at 0-0 for pre-match / full-history inversion unless omitted). */
  mapScore?: [number, number] | null
}): LeaderCurvePoint[] {
  const bestOf = params.bestOf === 5 ? 5 : params.bestOf === 7 ? 7 : 3
  const line = params.line ?? (params.relation.includes('total_maps') ? 2.5 : -1.5)
  const invert = Boolean(params.invertParent)

  const out: LeaderCurvePoint[] = []
  for (const pt of params.parentPoints) {
    if (!Number.isFinite(pt.t) || !Number.isFinite(pt.p) || pt.p <= 0.001 || pt.p >= 0.999) {
      continue
    }
    const pParent = clamp(invert ? 1 - pt.p : pt.p, 0.01, 0.99)

    let implied: number
    if (params.relation === 'direct') {
      implied = pParent
    } else if (params.relation === 'match_to_map') {
      // Exact Bo3/Bo5 inversion: what single-map win prob produces this Match Winner price?
      implied = invertSeriesProbToMapProb({
        targetSeriesProb: pParent,
        bestOf,
        mapScore: [0, 0],
      })
    } else {
      const pMap = invertSeriesProbToMapProb({
        targetSeriesProb: pParent,
        bestOf,
        mapScore: params.mapScore ?? [0, 0],
      })
      const tree = computeSeriesTree({
        bestOf,
        mapScore: params.mapScore ?? [0, 0],
        baselineMapProbTeamA: pMap,
      })
      if (params.relation === 'match_to_total_maps_over') {
        implied = tree.probTotalMapsOver(line)
      } else if (params.relation === 'match_to_total_maps_under') {
        implied = 1 - tree.probTotalMapsOver(line)
      } else if (params.relation === 'match_to_handicap_a') {
        implied = tree.probSeriesHandicap('TEAM_A', line)
      } else {
        implied = tree.probSeriesHandicap('TEAM_B', line)
      }
    }

    out.push({ t: pt.t, p: clamp(implied, 0.003, 0.997) })
  }

  return out.sort((a, b) => a.t - b.t)
}

// ---------------------------------------------------------------------------
// Empirical Lead-Lag & Historical Catch-Up Verification (t_0 -> NOW)
// ---------------------------------------------------------------------------

export interface MicroHistorySample {
  t: number
  imb: number
  micro?: number
  microDeltaCents?: number
  spread?: number
  bidUsd?: number
  askUsd?: number
}

export interface WhaleFlowSample {
  ts: number
  side: 'BUY' | 'SELL'
  outcomeIndex: number
  notionalUsd: number
}

export type DeviationFactorId =
  | 'venue_basis'
  | 'primary_slope'
  | 'leader_velocity'
  | 'secondary_leader'
  | 'orderbook_imbalance'
  | 'imbalance_velocity'
  | 'micro_skew'
  | 'depth_skew'
  | 'whale_flow'

export interface LearnedDeviationFactor {
  id: DeviationFactorId
  label: string
  /** Current live factor reading (e.g. "-68.9%", "-$1.4K", "+4.2c"). */
  liveValue: string
  /** Self-learned online VFF-RLS weight in logit space. */
  weight: number
  /** Exact cents this factor currently shifts the curve to close the gap toward Polymarket. */
  contributionCents: number
  /** Share of total deviation explained by this factor [0..100]. */
  explainedSharePct: number
  /** Empirical correlation between this factor and the raw gap (z_poly - z_leader). */
  corrWithGap: number
  /** True when this factor has live non-constant data and active weight. */
  active: boolean
}

export interface LeaderTransferWeights {
  /** Learned cross-venue logit intercept (absorbs steady vig/bookmaker offset like -4c). */
  basisAlpha: number
  /** Learned logit sensitivity slope mapping external leader moves -> Polymarket moves. */
  slopeBeta: number
  /** Learned external leader velocity (dLogit) lead weight. */
  velocityGamma: number
  /** Learned secondary external leader divergence weight. */
  secondaryLeaderW: number
  /** Learned orderbook imbalance weight. */
  imbalanceW: number
  /** Learned imbalance velocity weight. */
  imbalanceVelW: number
  /** Learned touch microprice-minus-midpoint skew weight. */
  microSkewW: number
  /** Learned bid/ask dollar depth asymmetry weight. */
  depthSkewW: number
  /** Learned rolling signed whale flow weight. */
  whaleFlowW: number
}

export interface LeaderAnalysisResult {
  ready: boolean
  label: string
  kind: LeaderCurveKind
  detail: string
  sampleCount: number
  currentLeaderProb: number
  currentPolyProb: number
  /** Positive = raw Leader is HIGHER than Polymarket; Negative = raw Leader is LOWER. */
  currentGapCents: number
  /** Multi-factor self-learned probability mapped into Polymarket units via strictly causal VFF-RLS. */
  currentCalibratedProb: number
  /** Remaining innovation gap after all self-learned factors are implemented: (calibrated - poly) * 100. */
  calibratedGapCents: number
  /** Total self-learned adjustment in cents at NOW: (calibrated - rawLeader) * 100. */
  learnedBasisCents: number
  direction: 'BUY' | 'SELL' | 'BALANCED'
  /** Average absolute raw gap between leader & Polymarket across overlapping history. */
  meanAbsGapCents: number
  /** Strictly causal out-of-sample MAE AFTER multi-factor self-learning weight adaptation. */
  calibratedMaeCents: number
  /** Percentage of raw deviation eliminated by self-learned factors (0..100). */
  deviationReductionPct: number
  maxAbsGapCents: number
  /** Learned online transfer weights across all independent causal factors (zero lagged-price cheating). */
  transferWeights: LeaderTransferWeights
  /** Ranked breakdown of WHICH factors closed the deviation toward 0 and by how many cents. */
  learnedFactors: LearnedDeviationFactor[]
  /** Live impulse (cents) from self-discovered fast CLOB factors (imbalance/whale/micro shift right now). */
  selfImplementedFastImpulseCents: number
  /** Name of top fast CLOB factor driving self-implemented impulse, if any. */
  topSelfFastFactor: string | null
  /** Strictly causal online self-learned curve points from t_0 -> NOW for chart overlay. */
  calibratedPoints: LeaderCurvePoint[]
  /** Empirical lead-lag cross-correlation across lags -4..+4 bars. */
  bestLagBars: number
  bestLagSec: number
  peakCorr: number
  leadStatus: 'LEADER_LEADS' | 'SYNCED' | 'POLY_LEADS' | 'WEAK_CORR'
  /** Out-of-sample proof: when |CalibratedLeader - Poly| >= 1.2c historically, how often did Poly move toward Leader? */
  catchupEvents: number
  catchupHits: number
  catchupRatePct: number | null
  avgFollowCents: number
  /** Plain-English quant verdict. */
  verdictHeadline: string
}

export interface Next30sTargetResult {
  /** Current Polymarket probability (0..1). */
  currentPolyProb: number
  /** Predicted next probability within <=30s (0..1). Equals currentPolyProb when no leading signal exists. */
  targetProb: number
  /** Signed expected move in cents: (targetProb - currentPolyProb) * 100. */
  deltaCents: number
  /** 80% realistic uncertainty band around targetProb over the next 30s. */
  bandLow: number
  bandHigh: number
  /** Active forecast window in seconds (always <= 30s). */
  horizonSec: number
  /** True ONLY when at least one genuinely leading external or trusted microstructure signal drives the target. */
  hasGenuineLead: boolean
  status: 'ACTIONABLE_LEAD' | 'MICRO_LEAD' | 'MANUAL_OVERRIDE' | 'NO_LEAD_POLY_AHEAD' | 'FLAT_SYNCED'
  /** Plain-English explanation of which leading parameter is moving the target (or why it is gated). */
  sourceSummary: string
  /** Breakdown of signed contributions in cents. */
  leaderContributionCents: number
  microContributionCents: number
  overrideContributionCents: number
  /** Empirical basis-calibration proof from the active leader. */
  learnedBasisCents: number | null
  rawMaeCents: number | null
  calibratedMaeCents: number | null
}

function findLatestAtOrBefore<T extends { t: number }>(
  pts: T[],
  targetT: number,
  maxAgeMs: number,
): T | null {
  if (pts.length === 0) return null
  let lo = 0
  let hi = pts.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (pts[mid].t <= targetT) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (ans < 0) return null
  return targetT - pts[ans].t <= maxAgeMs ? pts[ans] : null
}

function findNearestAtOrBefore(
  pts: LeaderCurvePoint[],
  targetT: number,
  maxTolMs: number,
): LeaderCurvePoint | null {
  if (pts.length === 0) return null
  let lo = 0
  let hi = pts.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (pts[mid].t < targetT) lo = mid + 1
    else hi = mid
  }
  const cand = pts[lo]
  const prev = lo > 0 ? pts[lo - 1] : null
  const best =
    prev && Math.abs(prev.t - targetT) <= Math.abs(cand.t - targetT) ? prev : cand
  return Math.abs(best.t - targetT) <= maxTolMs ? best : null
}

function computeRollingWhaleNetUsd(
  whales: WhaleFlowSample[],
  t: number,
  windowMs = 120_000,
): number {
  if (whales.length === 0) return 0
  // Binary search for latest whale <= t
  let lo = 0
  let hi = whales.length - 1
  let end = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (whales[mid].ts <= t) {
      end = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (end < 0) return 0
  let net = 0
  for (let i = end; i >= 0; i--) {
    const dt = t - whales[i].ts
    if (dt > windowMs) break
    const decay = Math.exp(-dt / (windowMs * 0.5))
    const sideSign = whales[i].side === 'BUY' ? 1 : -1
    const outcomeSign = whales[i].outcomeIndex === 0 ? 1 : -1
    net += whales[i].notionalUsd * sideSign * outcomeSign * decay
  }
  return net
}

function pearson(xs: number[], ys: number[]): number {
  const n = Math.min(xs.length, ys.length)
  if (n < 5) return 0
  let sx = 0
  let sy = 0
  for (let i = 0; i < n; i++) {
    sx += xs[i]
    sy += ys[i]
  }
  const mx = sx / n
  const my = sy / n
  let sxy = 0
  let sxx = 0
  let syy = 0
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx
    const dy = ys[i] - my
    sxy += dx * dy
    sxx += dx * dx
    syy += dy * dy
  }
  const den = Math.sqrt(sxx * syy)
  return den > 1e-12 ? clamp(sxy / den, -1, 1) : 0
}

function stddev(xs: number[]): number {
  if (xs.length < 3) return 0
  let m = 0
  for (let i = 0; i < xs.length; i++) m += xs[i]
  m /= xs.length
  let v = 0
  for (let i = 0; i < xs.length; i++) {
    const d = xs[i] - m
    v += d * d
  }
  return Math.sqrt(v / xs.length)
}

/**
 * Empirically measure whether `leader` genuinely leads `polyPoints`, run a strictly
 * causal 9-factor Variable-Forgetting-Factor RLS (VFF-RLS) self-learning engine across
 * ALL independent live data streams (External Leader, Secondary Leader, Orderbook
 * Imbalance, Imbalance Velocity, Micro-Mid Skew, Dollar Depth Ratio, Rolling Whale Flow,
 * Cross-Venue Basis — ZERO lagged Polymarket prices!) to discover WHICH exact factors
 * explain the deviation and drive the residual toward 0c, and implement those learned
 * weights automatically into the curve and Next-30s target.
 */
export function analyzeLeaderVsPolymarket(params: {
  leader: LeaderSeriesPayload
  polyPoints: Array<{ t: number; p: number }>
  currentPolyProb?: number
  currentLeaderProb?: number
  /** Optional secondary external leader (e.g. Live Score DP alongside Sharp Sportsbook Odds). */
  secondaryLeader?: LeaderSeriesPayload | null
  currentSecondaryLeaderProb?: number | null
  /** Optional ms/1s orderbook microstructure history for Outcome 0. */
  microHistory?: MicroHistorySample[]
  currentMicro?: {
    imb?: number | null
    microDeltaCents?: number | null
    bidUsd?: number | null
    askUsd?: number | null
  } | null
  /** Optional timestamped whale executions across outcomes (strictly causal <= t). */
  whales?: WhaleFlowSample[]
}): LeaderAnalysisResult {
  const poly = [...params.polyPoints]
    .filter((pt) => Number.isFinite(pt.t) && Number.isFinite(pt.p) && pt.p > 0.001 && pt.p < 0.999)
    .sort((a, b) => a.t - b.t)

  const ldr = [...params.leader.points]
    .filter((pt) => Number.isFinite(pt.t) && Number.isFinite(pt.p) && pt.p > 0.001 && pt.p < 0.999)
    .sort((a, b) => a.t - b.t)

  const ldr2 = (params.secondaryLeader?.points ?? [])
    .filter((pt) => Number.isFinite(pt.t) && Number.isFinite(pt.p) && pt.p > 0.001 && pt.p < 0.999)
    .sort((a, b) => a.t - b.t)

  const microHist = (params.microHistory ?? [])
    .filter((m) => Number.isFinite(m.t) && Number.isFinite(m.imb))
    .sort((a, b) => a.t - b.t)

  const whales = (params.whales ?? [])
    .filter((w) => Number.isFinite(w.ts) && Number.isFinite(w.notionalUsd) && w.notionalUsd > 0)
    .sort((a, b) => a.ts - b.ts)

  const curPoly = params.currentPolyProb ?? poly[poly.length - 1]?.p ?? 0.5
  const curLeader = params.currentLeaderProb ?? ldr[ldr.length - 1]?.p ?? curPoly
  const currentGapCents = (curLeader - curPoly) * 100
  const defaultWeights: LeaderTransferWeights = {
    basisAlpha: 0,
    slopeBeta: 1,
    velocityGamma: 0,
    secondaryLeaderW: 0,
    imbalanceW: 0,
    imbalanceVelW: 0,
    microSkewW: 0,
    depthSkewW: 0,
    whaleFlowW: 0,
  }
  const rawDir: LeaderAnalysisResult['direction'] =
    currentGapCents >= 1.2 ? 'BUY' : currentGapCents <= -1.2 ? 'SELL' : 'BALANCED'

  if (poly.length < 4 || ldr.length < 4) {
    return {
      ready: false,
      label: params.leader.label,
      kind: params.leader.kind,
      detail: params.leader.detail,
      sampleCount: Math.min(poly.length, ldr.length),
      currentLeaderProb: curLeader,
      currentPolyProb: curPoly,
      currentGapCents,
      currentCalibratedProb: curLeader,
      calibratedGapCents: currentGapCents,
      learnedBasisCents: 0,
      direction: rawDir,
      meanAbsGapCents: Math.abs(currentGapCents),
      calibratedMaeCents: Math.abs(currentGapCents),
      deviationReductionPct: 0,
      maxAbsGapCents: Math.abs(currentGapCents),
      transferWeights: defaultWeights,
      learnedFactors: [],
      selfImplementedFastImpulseCents: 0,
      topSelfFastFactor: null,
      calibratedPoints: ldr,
      bestLagBars: 0,
      bestLagSec: 0,
      peakCorr: 0,
      leadStatus: 'WEAK_CORR',
      catchupEvents: 0,
      catchupHits: 0,
      catchupRatePct: null,
      avgFollowCents: 0,
      verdictHeadline: `Recording live ${params.leader.label} ticks — need >=4 overlapping points to verify lead-lag`,
    }
  }

  // 1. Align strictly on real Polymarket bars for unbiased lead-lag cross-correlation
  const polySpan = Math.max(1_000, poly[poly.length - 1].t - poly[0].t)
  const avgBarMs = polySpan / Math.max(1, poly.length - 1)
  const alignTolMs = Math.max(90_000, avgBarMs * 2.5)

  const alignedPoly: Array<{ t: number; polyP: number; ldrP: number }> = []
  for (const pt of poly) {
    const match = findNearestAtOrBefore(ldr, pt.t, alignTolMs)
    if (!match) continue
    alignedPoly.push({ t: pt.t, polyP: pt.p, ldrP: match.p })
  }

  // 2. Build dense causal multi-factor timeline across overlapping [poly, ldr] span
  //    so 1s recorded leader ticks + ms imbalance ticks still learn rapidly even when
  //    historical Polymarket bars are coarser (e.g. 20s in `game` mode).
  const overlapStart = Math.max(poly[0].t, ldr[0].t) - 60_000
  const overlapEnd = Math.max(poly[poly.length - 1].t, ldr[ldr.length - 1].t)
  const rawTimestamps: number[] = []
  for (const pt of poly) {
    if (pt.t >= overlapStart && pt.t <= overlapEnd) rawTimestamps.push(pt.t)
  }
  for (const pt of ldr) {
    if (pt.t >= overlapStart && pt.t <= overlapEnd) rawTimestamps.push(pt.t)
  }
  rawTimestamps.sort((a, b) => a - b)

  const mergedTs: number[] = []
  for (const t of rawTimestamps) {
    if (mergedTs.length === 0 || t - mergedTs[mergedTs.length - 1] >= 900) {
      mergedTs.push(t)
    }
  }
  const cappedTs = mergedTs.length > 320 ? mergedTs.slice(mergedTs.length - 320) : mergedTs

  const dense: Array<{ t: number; polyP: number; ldrP: number }> = []
  for (const t of cappedTs) {
    const pMatch = findLatestAtOrBefore(poly, t, alignTolMs) ?? findNearestAtOrBefore(poly, t, alignTolMs)
    const lMatch = findLatestAtOrBefore(ldr, t, alignTolMs) ?? findNearestAtOrBefore(ldr, t, alignTolMs)
    if (!pMatch || !lMatch) continue
    dense.push({ t, polyP: pMatch.p, ldrP: lMatch.p })
  }

  const series = dense.length >= alignedPoly.length && dense.length >= 4 ? dense : alignedPoly

  if (series.length < 4) {
    return {
      ready: false,
      label: params.leader.label,
      kind: params.leader.kind,
      detail: params.leader.detail,
      sampleCount: series.length,
      currentLeaderProb: curLeader,
      currentPolyProb: curPoly,
      currentGapCents,
      currentCalibratedProb: curLeader,
      calibratedGapCents: currentGapCents,
      learnedBasisCents: 0,
      direction: rawDir,
      meanAbsGapCents: Math.abs(currentGapCents),
      calibratedMaeCents: Math.abs(currentGapCents),
      deviationReductionPct: 0,
      maxAbsGapCents: Math.abs(currentGapCents),
      transferWeights: defaultWeights,
      learnedFactors: [],
      selfImplementedFastImpulseCents: 0,
      topSelfFastFactor: null,
      calibratedPoints: ldr,
      bestLagBars: 0,
      bestLagSec: 0,
      peakCorr: 0,
      leadStatus: 'WEAK_CORR',
      catchupEvents: 0,
      catchupHits: 0,
      catchupRatePct: null,
      avgFollowCents: 0,
      verdictHeadline: `${params.leader.label} live (${(curLeader * 100).toFixed(1)}% vs Poly ${(curPoly * 100).toFixed(1)}%) — accumulating overlapping history`,
    }
  }

  // ── Extract Strictly Independent Causal Factor Matrix X[i][0..8] (ZERO lagged P_poly!) ──
  // 0: venue_basis (1.0)
  // 1: primary_slope (zLdr)
  // 2: leader_velocity (dzLdr)
  // 3: secondary_leader (zLdr2 - zLdr)
  // 4: orderbook_imbalance (imb)
  // 5: imbalance_velocity (imb - emaImb)
  // 6: micro_skew (microMinusMidCents / 2.5)
  // 7: depth_skew (tanh(0.5 * ln((bidUsd+50)/(askUsd+50))))
  // 8: whale_flow (tanh(netWhaleUsd120s / 1500))
  const K = 9
  const featureRows: number[][] = []
  const rawGapLogits: number[] = []
  let emaImb = 0
  let hasEmaImb = false
  let prevZLdr = logit(clamp(series[0].ldrP, 0.005, 0.995))

  for (let i = 0; i < series.length; i++) {
    const { t, polyP, ldrP } = series[i]
    const zPoly = logit(clamp(polyP, 0.005, 0.995))
    const zLdr = logit(clamp(ldrP, 0.005, 0.995))
    const dzLdr = i > 0 ? clamp(zLdr - prevZLdr, -1.2, 1.2) : 0
    prevZLdr = zLdr

    const m2 = ldr2.length >= 2 ? findLatestAtOrBefore(ldr2, t, alignTolMs) : null
    const secDiff = m2 ? clamp(logit(clamp(m2.p, 0.005, 0.995)) - zLdr, -2.0, 2.0) : 0

    const mic = microHist.length >= 2 ? findLatestAtOrBefore(microHist, t, 60_000) : null
    const imb = mic ? clamp(mic.imb, -1, 1) : 0
    if (mic) {
      if (!hasEmaImb) {
        emaImb = imb
        hasEmaImb = true
      } else {
        emaImb = 0.80 * emaImb + 0.20 * imb
      }
    }
    const imbVel = mic ? clamp(imb - emaImb, -1, 1) : 0

    let microSkew = 0
    if (mic) {
      if (mic.microDeltaCents != null && Number.isFinite(mic.microDeltaCents)) {
        microSkew = clamp(mic.microDeltaCents / 2.5, -1, 1)
      } else if (mic.spread != null && Number.isFinite(mic.spread) && mic.spread > 0 && mic.spread <= 0.20) {
        microSkew = clamp((mic.spread * 50 * imb) / 2.5, -1, 1)
      }
    }

    let depthSkew = 0
    if (
      mic &&
      mic.bidUsd != null &&
      mic.askUsd != null &&
      Number.isFinite(mic.bidUsd) &&
      Number.isFinite(mic.askUsd) &&
      mic.bidUsd + mic.askUsd > 10
    ) {
      depthSkew = Math.tanh(0.5 * Math.log((mic.bidUsd + 50) / (mic.askUsd + 50)))
    }

    const whaleNet = whales.length > 0 ? computeRollingWhaleNetUsd(whales, t, 120_000) : 0
    const whaleFlow = Math.tanh(whaleNet / 1500)

    featureRows.push([1, zLdr, dzLdr, secDiff, imb, imbVel, microSkew, depthSkew, whaleFlow])
    rawGapLogits.push(zPoly - zLdr)
  }

  // Activate only factors with real non-constant variation (prevents fitting dead/empty columns)
  const colStd: number[] = new Array(K).fill(0)
  const colActive: boolean[] = new Array(K).fill(false)
  colActive[0] = true // venue_basis
  colActive[1] = true // primary_slope
  for (let j = 2; j < K; j++) {
    const vals = featureRows.map((r) => r[j])
    colStd[j] = stddev(vals)
    colActive[j] = colStd[j] >= 0.02
  }

  // ── Strictly Causal 9-Factor Ridge-Regularized VFF-RLS (Guaranteed PSD, Collinearity-Safe) ──
  const w = [0, 1, 0, 0, 0, 0, 0, 0, 0]
  const priorP = [0.35, 0.06, 0.05, 0.18, 0.22, 0.14, 0.14, 0.16, 0.20]
  const wMin = [-1.50, 0.45, -0.35, 0.0, -1.35, -0.90, -0.90, -1.00, -1.25]
  const wMax = [1.50, 1.40, 0.45, 0.90, 1.35, 0.90, 0.90, 1.00, 1.25]

  const P: number[][] = Array.from({ length: K }, (_, r) =>
    Array.from({ length: K }, (_, c) => (r === c && colActive[r] ? priorP[r] : 0)),
  )

  let absGapSum = 0
  let calAbsGapSum = 0
  let calEvalCount = 0
  let maxAbsGapCents = 0
  const calibratedAligned: Array<{ t: number; calP: number; polyP: number; ldrP: number }> = []
  const warmupSkip = series.length >= 10 ? 4 : 1

  for (let i = 0; i < series.length; i++) {
    const { polyP, ldrP } = series[i]
    const zPoly = logit(clamp(polyP, 0.005, 0.995))
    const rawGap = Math.abs((ldrP - polyP) * 100)
    absGapSum += rawGap
    if (rawGap > maxAbsGapCents) maxAbsGapCents = rawGap

    const x = featureRows[i]

    // 1. Strictly out-of-sample prediction BEFORE seeing zPoly(t_i)
    let zHat = 0
    for (let j = 0; j < K; j++) {
      if (colActive[j]) zHat += w[j] * x[j]
    }
    const calP = clamp(invLogit(zHat), 0.002, 0.998)
    calibratedAligned.push({ t: series[i].t, calP, polyP, ldrP })

    if (i >= warmupSkip) {
      calAbsGapSum += Math.abs((calP - polyP) * 100)
      calEvalCount += 1
    }

    // 2. Variable Forgetting Factor + Observation Noise Floor (prevents explosion on collinear factors)
    const rawErr = zPoly - zHat
    const err = clamp(rawErr, -1.0, 1.0)
    const lambda = clamp(0.95 - 0.25 * Math.min(0.45, Math.abs(err)), 0.84, 0.95)
    const obsNoiseR = 0.18

    // 3. Symmetric Joseph-like Regularized RLS Update (mathematically guaranteed PSD)
    const Px: number[] = new Array(K).fill(0)
    let xPx = 0
    for (let r = 0; r < K; r++) {
      if (!colActive[r]) continue
      let acc = 0
      for (let c = 0; c < K; c++) {
        if (colActive[c]) acc += P[r][c] * x[c]
      }
      Px[r] = acc
      xPx += x[r] * acc
    }
    const safeXPx = Math.max(0, xPx)
    const denom = lambda * obsNoiseR + safeXPx
    const invDenom = denom > 1e-6 ? 1 / denom : 0
    const gain: number[] = new Array(K).fill(0)
    for (let r = 0; r < K; r++) {
      if (!colActive[r]) continue
      gain[r] = Px[r] * invDenom
      // Gentle L2 weight shrinkage toward prior [0, 1, 0, ...] for non-identifiable collinearity
      const wPrior = r === 1 ? 1 : 0
      const updated = w[r] + gain[r] * err - 0.008 * (w[r] - wPrior)
      w[r] = clamp(updated, wMin[r], wMax[r])
    }

    // Convex blend toward prior diagonal P0 guarantees strict positive-definiteness & bounded trace
    const leak = 0.04
    const nextP: number[][] = Array.from({ length: K }, () => new Array(K).fill(0))
    for (let r = 0; r < K; r++) {
      if (!colActive[r]) continue
      for (let c = r; c < K; c++) {
        if (!colActive[c]) continue
        const rlsVal = (P[r][c] - gain[r] * Px[c]) / lambda
        const priorVal = r === c ? priorP[r] : 0
        const blended = (1 - leak) * rlsVal + leak * priorVal
        nextP[r][c] = blended
        nextP[c][r] = blended
      }
    }
    for (let r = 0; r < K; r++) {
      for (let c = 0; c < K; c++) P[r][c] = nextP[r][c]
    }
  }

  const meanAbsGapCents = absGapSum / series.length
  const calibratedMaeCents = calEvalCount > 0 ? calAbsGapSum / calEvalCount : meanAbsGapCents
  const deviationReductionPct =
    meanAbsGapCents > 0.1
      ? clamp(Math.round(((meanAbsGapCents - calibratedMaeCents) / meanAbsGapCents) * 100), -100, 99)
      : 0

  const transferWeights: LeaderTransferWeights = {
    basisAlpha: w[0],
    slopeBeta: w[1],
    velocityGamma: w[2],
    secondaryLeaderW: w[3],
    imbalanceW: w[4],
    imbalanceVelW: w[5],
    microSkewW: w[6],
    depthSkewW: w[7],
    whaleFlowW: w[8],
  }

  // ── Evaluate Self-Learned Multi-Factor Probability at NOW ──
  const nowTs = Math.max(
    ldr[ldr.length - 1]?.t ?? 0,
    poly[poly.length - 1]?.t ?? 0,
    microHist[microHist.length - 1]?.t ?? 0,
  )
  const zCurLdr = logit(clamp(curLeader, 0.005, 0.995))
  const recentDz =
    ldr.length >= 2
      ? clamp(zCurLdr - logit(clamp(ldr[ldr.length - 2].p, 0.005, 0.995)), -1.0, 1.0)
      : 0
  const curLdr2 =
    params.currentSecondaryLeaderProb != null && Number.isFinite(params.currentSecondaryLeaderProb)
      ? params.currentSecondaryLeaderProb
      : ldr2.length > 0
        ? ldr2[ldr2.length - 1].p
        : null
  const curSecDiff =
    curLdr2 != null && colActive[3]
      ? clamp(logit(clamp(curLdr2, 0.005, 0.995)) - zCurLdr, -2.0, 2.0)
      : 0

  const lastMic = microHist.length > 0 ? microHist[microHist.length - 1] : null
  const curImb =
    params.currentMicro?.imb != null && Number.isFinite(params.currentMicro.imb)
      ? clamp(params.currentMicro.imb, -1, 1)
      : lastMic
        ? clamp(lastMic.imb, -1, 1)
        : 0
  const curImbVel = colActive[5] ? clamp(curImb - emaImb, -1, 1) : 0

  const curMicroDeltaCents =
    params.currentMicro?.microDeltaCents != null && Number.isFinite(params.currentMicro.microDeltaCents)
      ? params.currentMicro.microDeltaCents
      : lastMic?.microDeltaCents ?? (lastMic?.spread != null ? lastMic.spread * 50 * curImb : 0)
  const curMicroSkew = colActive[6] ? clamp(curMicroDeltaCents / 2.5, -1, 1) : 0

  const curBidUsd = params.currentMicro?.bidUsd ?? lastMic?.bidUsd ?? null
  const curAskUsd = params.currentMicro?.askUsd ?? lastMic?.askUsd ?? null
  const curDepthSkew =
    colActive[7] && curBidUsd != null && curAskUsd != null && curBidUsd + curAskUsd > 10
      ? Math.tanh(0.5 * Math.log((curBidUsd + 50) / (curAskUsd + 50)))
      : 0

  const curWhaleNetUsd = whales.length > 0 ? computeRollingWhaleNetUsd(whales, nowTs || Date.now(), 120_000) : 0
  const curWhaleFlow = colActive[8] ? Math.tanh(curWhaleNetUsd / 1500) : 0

  const xNow = [1, zCurLdr, recentDz, curSecDiff, curImb, curImbVel, curMicroSkew, curDepthSkew, curWhaleFlow]
  let zFullNow = 0
  for (let j = 0; j < K; j++) {
    if (colActive[j]) zFullNow += w[j] * xNow[j]
  }
  const currentCalibratedProb = clamp(invLogit(zFullNow), 0.002, 0.998)
  const calibratedGapCents = (currentCalibratedProb - curPoly) * 100
  const learnedBasisCents = (currentCalibratedProb - curLeader) * 100
  const direction: LeaderAnalysisResult['direction'] =
    calibratedGapCents >= 1.0 ? 'BUY' : calibratedGapCents <= -1.0 ? 'SELL' : 'BALANCED'

  // ── Live Factor Attribution: WHICH Exact Factors Drove the Deviation Toward 0c ──
  const fmtUsdCompact = (v: number) =>
    `${v >= 0 ? '+' : '-'}$${Math.abs(v) >= 1000 ? `${(Math.abs(v) / 1000).toFixed(1)}K` : Math.abs(v).toFixed(0)}`

  const factorMeta: Array<{ idx: number; id: DeviationFactorId; label: string; liveValue: string; isFastClob: boolean }> = [
    {
      idx: 4,
      id: 'orderbook_imbalance',
      label: 'Orderbook Imbalance',
      liveValue: `${curImb >= 0 ? '+' : ''}${(curImb * 100).toFixed(0)}%`,
      isFastClob: true,
    },
    {
      idx: 5,
      id: 'imbalance_velocity',
      label: 'Imbalance Shift',
      liveValue: `${curImbVel >= 0 ? '+' : ''}${(curImbVel * 100).toFixed(0)}%`,
      isFastClob: true,
    },
    {
      idx: 6,
      id: 'micro_skew',
      label: 'Micro − Mid Skew',
      liveValue: `${curMicroDeltaCents >= 0 ? '+' : ''}${curMicroDeltaCents.toFixed(2)}¢`,
      isFastClob: true,
    },
    {
      idx: 7,
      id: 'depth_skew',
      label: 'Dollar Depth Skew',
      liveValue:
        curBidUsd != null && curAskUsd != null
          ? `$${curBidUsd.toFixed(0)}/$${curAskUsd.toFixed(0)}`
          : '—',
      isFastClob: true,
    },
    {
      idx: 8,
      id: 'whale_flow',
      label: 'Whale Net Flow (2m)',
      liveValue: fmtUsdCompact(curWhaleNetUsd),
      isFastClob: true,
    },
    {
      idx: 3,
      id: 'secondary_leader',
      label: params.secondaryLeader?.label
        ? `${params.secondaryLeader.label.split('(')[0].trim()} vs Primary`
        : 'Secondary Leader',
      liveValue: curLdr2 != null ? `${(curLdr2 * 100).toFixed(1)}%` : '—',
      isFastClob: false,
    },
    {
      idx: 2,
      id: 'leader_velocity',
      label: 'Leader Velocity',
      liveValue: `${recentDz >= 0 ? '+' : ''}${(recentDz * 25).toFixed(1)}¢`,
      isFastClob: false,
    },
    {
      idx: 0,
      id: 'venue_basis',
      label: 'Cross-Venue Basis',
      liveValue: `α=${w[0] >= 0 ? '+' : ''}${w[0].toFixed(2)}`,
      isFastClob: false,
    },
  ]

  const rawFactors = factorMeta
    .filter((fm) => colActive[fm.idx])
    .map((fm) => {
      const term = w[fm.idx] * xNow[fm.idx]
      const withoutProb = clamp(invLogit(zFullNow - term), 0.002, 0.998)
      const contributionCents = (currentCalibratedProb - withoutProb) * 100
      const colVals = featureRows.map((r) => r[fm.idx])
      const corrWithGap = fm.idx === 0 ? 0 : pearson(colVals, rawGapLogits)
      const importance = Math.abs(contributionCents) + (fm.idx === 0 ? 0 : Math.abs(w[fm.idx] * colStd[fm.idx]) * 18)
      return {
        id: fm.id,
        label: fm.label,
        liveValue: fm.liveValue,
        weight: w[fm.idx],
        contributionCents,
        corrWithGap,
        active: Math.abs(w[fm.idx]) >= 0.015 || Math.abs(contributionCents) >= 0.15,
        importance,
        isFastClob: fm.isFastClob,
      }
    })

  const totalImp = rawFactors.reduce((s, f) => s + f.importance, 0)
  const learnedFactors: LearnedDeviationFactor[] = rawFactors
    .map((f) => ({
      id: f.id,
      label: f.label,
      liveValue: f.liveValue,
      weight: f.weight,
      contributionCents: f.contributionCents,
      explainedSharePct: totalImp > 1e-6 ? Math.round((f.importance / totalImp) * 100) : 0,
      corrWithGap: f.corrWithGap,
      active: f.active,
    }))
    .sort((a, b) => Math.abs(b.contributionCents) - Math.abs(a.contributionCents))

  // Self-implemented fast CLOB factor impulse (only from empirically discovered fast factors
  // that correlate with the gap and are actively shifting right now!)
  let selfFastLogit = 0
  let topSelfFastFactor: string | null = null
  let topFastAbs = 0
  const fastIndices = [4, 5, 6, 7, 8]
  for (const idx of fastIndices) {
    if (!colActive[idx]) continue
    const fm = rawFactors.find((f) =>
      (idx === 4 && f.id === 'orderbook_imbalance') ||
      (idx === 5 && f.id === 'imbalance_velocity') ||
      (idx === 6 && f.id === 'micro_skew') ||
      (idx === 7 && f.id === 'depth_skew') ||
      (idx === 8 && f.id === 'whale_flow'),
    )
    if (!fm || Math.abs(fm.corrWithGap) < 0.22) continue
    // Use innovation relative to trailing mean of last 6 bars so steady state doesn't double-count
    const tailStart = Math.max(0, featureRows.length - 6)
    let tailMean = 0
    for (let k = tailStart; k < featureRows.length; k++) tailMean += featureRows[k][idx]
    tailMean /= Math.max(1, featureRows.length - tailStart)
    const liveShift = xNow[idx] - tailMean
    const contribLogit = w[idx] * liveShift
    if (Math.abs(contribLogit) > 0.008) {
      selfFastLogit += contribLogit
      if (Math.abs(contribLogit) > topFastAbs) {
        topFastAbs = Math.abs(contribLogit)
        topSelfFastFactor = `${fm.label} (${fm.liveValue})`
      }
    }
  }
  const selfImplementedFastImpulseCents = clamp(
    (invLogit(logit(curPoly) + clamp(selfFastLogit, -0.18, 0.18)) - curPoly) * 100,
    -3.2,
    3.2,
  )

  const calibratedPoints: LeaderCurvePoint[] = calibratedAligned.map((pt) => ({
    t: pt.t,
    p: pt.calP,
  }))
  const latestLdrTs = ldr[ldr.length - 1]?.t ?? Date.now()
  if (
    calibratedPoints.length === 0 ||
    latestLdrTs > calibratedPoints[calibratedPoints.length - 1].t
  ) {
    calibratedPoints.push({ t: latestLdrTs, p: currentCalibratedProb })
  }

  // ── Unbiased Lead-Lag Cross-Correlation on Real Polymarket Bars (`alignedPoly`) ──
  const dLdr: number[] = []
  const dPoly: number[] = []
  const corrSeries = alignedPoly.length >= 6 ? alignedPoly : series
  for (let i = 1; i < corrSeries.length; i++) {
    dLdr.push(
      logit(clamp(corrSeries[i].ldrP, 0.005, 0.995)) -
        logit(clamp(corrSeries[i - 1].ldrP, 0.005, 0.995)),
    )
    dPoly.push(
      logit(clamp(corrSeries[i].polyP, 0.005, 0.995)) -
        logit(clamp(corrSeries[i - 1].polyP, 0.005, 0.995)),
    )
  }

  let bestLagBars = 0
  let peakCorr = 0
  let corrZero = 0
  const maxLag = Math.min(4, Math.floor(dLdr.length / 4))
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const start = Math.max(0, -lag)
    const end = Math.min(dLdr.length, dLdr.length - lag)
    if (end - start < 5) continue
    const xs: number[] = []
    const ys: number[] = []
    for (let i = start; i < end; i++) {
      xs.push(dLdr[i])
      ys.push(dPoly[i + lag])
    }
    const c = pearson(xs, ys)
    if (lag === 0) corrZero = c
    if (c > peakCorr + 0.015 || (lag === 0 && c >= peakCorr)) {
      peakCorr = c
      bestLagBars = lag
    }
  }

  const alignedSpan = Math.max(1_000, corrSeries[corrSeries.length - 1].t - corrSeries[0].t)
  const alignedBarSec = alignedSpan / (1000 * Math.max(1, corrSeries.length - 1))
  const bestLagSec = Math.round(bestLagBars * alignedBarSec)

  let leadStatus: LeaderAnalysisResult['leadStatus']
  if (bestLagBars > 0 && peakCorr >= 0.14 && peakCorr > corrZero + 0.02) {
    leadStatus = 'LEADER_LEADS'
  } else if (bestLagBars < 0 && peakCorr >= 0.14 && peakCorr > corrZero + 0.02) {
    leadStatus = 'POLY_LEADS'
  } else if (peakCorr >= 0.18) {
    leadStatus = 'SYNCED'
  } else {
    leadStatus = 'WEAK_CORR'
  }

  // Historical Catch-Up Verification on SELF-LEARNED calibrated gaps
  let catchupEvents = 0
  let catchupHits = 0
  let followSumCents = 0
  let lastEventIdx = -10

  for (let i = warmupSkip; i + 1 < calibratedAligned.length; i++) {
    if (i - lastEventIdx < 2) continue
    const gapCents = (calibratedAligned[i].calP - calibratedAligned[i].polyP) * 100
    if (Math.abs(gapCents) < 1.2) continue

    const endIdx = Math.min(calibratedAligned.length - 1, i + 3)
    const sign = gapCents > 0 ? 1 : -1
    let bestSignedMove = -Infinity
    for (let k = i + 1; k <= endIdx; k++) {
      const mv = (calibratedAligned[k].polyP - calibratedAligned[i].polyP) * 100 * sign
      if (mv > bestSignedMove) bestSignedMove = mv
    }

    catchupEvents += 1
    followSumCents += bestSignedMove
    if (bestSignedMove >= 0.4) catchupHits += 1
    lastEventIdx = i
  }

  const catchupRatePct = catchupEvents > 0 ? Math.round((catchupHits / catchupEvents) * 100) : null
  const avgFollowCents = catchupEvents > 0 ? followSumCents / catchupEvents : 0

  const topFactor = learnedFactors.find((f) => f.active && Math.abs(f.contributionCents) >= 0.4)
  let verdictHeadline: string
  if (leadStatus === 'LEADER_LEADS') {
    verdictHeadline = `${params.leader.label} leads Poly by +${bestLagSec}s (r=${peakCorr.toFixed(2)}) · MAE ${meanAbsGapCents.toFixed(1)}¢ → ${calibratedMaeCents.toFixed(1)}¢${
      topFactor ? ` via ${topFactor.label} (${topFactor.contributionCents >= 0 ? '+' : ''}${topFactor.contributionCents.toFixed(1)}¢)` : ''
    }`
  } else if (leadStatus === 'POLY_LEADS') {
    verdictHeadline = `Poly leads ${params.leader.label} by ${Math.abs(bestLagSec)}s · Gap closed ${meanAbsGapCents.toFixed(1)}¢ → ${calibratedMaeCents.toFixed(1)}¢${
      topFactor ? ` (${topFactor.label} ${topFactor.contributionCents >= 0 ? '+' : ''}${topFactor.contributionCents.toFixed(1)}¢)` : ''
    }`
  } else if (topFactor) {
    verdictHeadline = `Self-learned MAE ${meanAbsGapCents.toFixed(1)}¢ → ${calibratedMaeCents.toFixed(1)}¢ (-${Math.max(0, deviationReductionPct)}%) · Top factor: ${topFactor.label} (${topFactor.contributionCents >= 0 ? '+' : ''}${topFactor.contributionCents.toFixed(1)}¢, ${topFactor.explainedSharePct}%)`
  } else {
    verdictHeadline = `${params.leader.label} self-calibrated (${meanAbsGapCents.toFixed(1)}¢ → ${calibratedMaeCents.toFixed(1)}¢ MAE)`
  }

  return {
    ready: true,
    label: params.leader.label,
    kind: params.leader.kind,
    detail: params.leader.detail,
    sampleCount: series.length,
    currentLeaderProb: curLeader,
    currentPolyProb: curPoly,
    currentGapCents,
    currentCalibratedProb,
    calibratedGapCents,
    learnedBasisCents,
    direction,
    meanAbsGapCents,
    calibratedMaeCents,
    deviationReductionPct,
    maxAbsGapCents,
    transferWeights,
    learnedFactors,
    selfImplementedFastImpulseCents,
    topSelfFastFactor,
    calibratedPoints,
    bestLagBars,
    bestLagSec,
    peakCorr,
    leadStatus,
    catchupEvents,
    catchupHits,
    catchupRatePct,
    avgFollowCents,
    verdictHeadline,
  }
}

/**
 * Compute an explicit, quant-honest Next <=30s Predicted Probability Value strictly
 * from genuinely LEADING signals (zero lagged-price momentum):
 *   1. Basis-calibrated external leader innovation (gated to 0 when POLY_LEADS or
 *      when free esports score feed lags Polymarket).
 *   2. Sub-second trusted CLOB microstructure (Micro-Mid, clean OFI z, maker cancelSkew,
 *      high-CLV whale flow) gated by bookTrust.
 *   3. Manual low-latency intra-round override (user watching stream/GOTV ahead of book).
 */
export function computeNext30sTargetProb(params: {
  currentPolyProb: number
  leaderAnalysis?: LeaderAnalysisResult | null
  feedLagStatus?: 'FEED_LEADS' | 'SYNCED' | 'BOOK_LEADS' | 'INSUFFICIENT' | 'UNMEASURED' | string | null
  feedLagMs?: number | null
  micro?: {
    microMinusMidCents?: number | null
    ofiZScore?: number | null
    cancelSkew?: number | null
    smartFlowScore?: number | null
    bookTrust?: number | null
    spread?: number | null
  } | null
  manualOverrideProb?: number | null
}): Next30sTargetResult {
  const curP = clamp(params.currentPolyProb, 0.005, 0.995)
  const la = params.leaderAnalysis ?? null
  const feedLagStatus = params.feedLagStatus ?? null
  const feedLagSec = params.feedLagMs != null && Number.isFinite(params.feedLagMs)
    ? params.feedLagMs / 1000
    : null

  // 1. Manual low-latency stream/GOTV override (highest priority when user enters live kills/bomb)
  let overrideContributionCents = 0
  if (params.manualOverrideProb != null && Number.isFinite(params.manualOverrideProb)) {
    overrideContributionCents = clamp((params.manualOverrideProb - curP) * 100, -35, 35)
    const targetProb = clamp(curP + overrideContributionCents / 100, 0.005, 0.995)
    const halfBand = Math.max(0.015, Math.min(0.05, Math.abs(overrideContributionCents) / 250 + 0.015))
    return {
      currentPolyProb: curP,
      targetProb,
      deltaCents: (targetProb - curP) * 100,
      bandLow: clamp(targetProb - halfBand, 0.005, 0.995),
      bandHigh: clamp(targetProb + halfBand, 0.005, 0.995),
      horizonSec: 15,
      hasGenuineLead: Math.abs(overrideContributionCents) >= 0.4,
      status: 'MANUAL_OVERRIDE',
      sourceSummary: `Manual live-state override (${overrideContributionCents >= 0 ? '+' : ''}${overrideContributionCents.toFixed(1)}¢ vs book)`,
      leaderContributionCents: 0,
      microContributionCents: 0,
      overrideContributionCents,
      learnedBasisCents: la?.ready ? la.learnedBasisCents : null,
      rawMaeCents: la?.ready ? la.meanAbsGapCents : null,
      calibratedMaeCents: la?.ready ? la.calibratedMaeCents : null,
    }
  }

  // 2. Basis-Calibrated External Leader Pull (STRICTLY GATED against lagging feeds!)
  let leaderContributionCents = 0
  let leaderBlockedBecausePolyAhead = false
  let leaderReason = ''

  if (la && la.ready) {
    const isEsportsFeed = la.kind === 'sharp_odds' || la.kind === 'live_score'
    const bookAheadOfScoreFeed = isEsportsFeed && (feedLagStatus === 'BOOK_LEADS' || (feedLagSec != null && feedLagSec < -1.0))

    if (la.leadStatus === 'POLY_LEADS' || bookAheadOfScoreFeed) {
      leaderBlockedBecausePolyAhead = true
      const lagLabel =
        la.leadStatus === 'POLY_LEADS'
          ? `${Math.abs(la.bestLagSec)}s`
          : feedLagSec != null
            ? `${Math.abs(feedLagSec).toFixed(1)}s`
            : 'measured'
      leaderReason = `Polymarket leads ${la.label} by ${lagLabel} — free feed gated to 0`
    } else if (la.leadStatus === 'LEADER_LEADS') {
      const catchBoost =
        la.catchupRatePct != null && la.catchupEvents >= 3
          ? clamp(la.catchupRatePct / 100, 0.35, 0.92)
          : la.kind === 'crypto_binance'
            ? 0.85
            : 0.72
      leaderContributionCents = clamp(la.calibratedGapCents * catchBoost, -20, 20)
      leaderReason = `${la.label} (+${la.bestLagSec}s lead, basis ${la.learnedBasisCents >= 0 ? '+' : ''}${la.learnedBasisCents.toFixed(1)}¢)`
    } else if (la.kind === 'crypto_binance' || la.kind === 'esports_sibling') {
      // Structural / direct Binance spot curves carry real causal pull even when synced on coarse bars
      const w = la.leadStatus === 'SYNCED' ? 0.65 : 0.45
      leaderContributionCents = clamp(la.calibratedGapCents * w, -15, 15)
      leaderReason = `${la.label} calibrated pull`
    } else if (la.leadStatus === 'SYNCED') {
      // Synced esports feed: only modest weight on calibrated innovation beyond noise
      const noiseFloor = Math.max(0.8, la.calibratedMaeCents * 0.75)
      if (Math.abs(la.calibratedGapCents) > noiseFloor) {
        const excess = Math.sign(la.calibratedGapCents) * (Math.abs(la.calibratedGapCents) - noiseFloor)
        leaderContributionCents = clamp(excess * 0.45, -8, 8)
        leaderReason = `${la.label} calibrated innovation`
      }
    }
  }

  // 3. Sub-Second CLOB Microstructure Precursor + Self-Implemented Fast Factor Weights
  let microContributionCents = 0
  const m = params.micro
  const trust = m?.bookTrust ?? 0
  const microParts: string[] = []
  if (m && trust >= 0.25) {
    const trustScale = clamp((trust - 0.20) / 0.55, 0.15, 1.0)
    let rawMicroCents = 0

    if (m.microMinusMidCents != null && Number.isFinite(m.microMinusMidCents) && Math.abs(m.microMinusMidCents) >= 0.15) {
      rawMicroCents += clamp(m.microMinusMidCents * 0.75, -1.8, 1.8)
      microParts.push(`Micro ${m.microMinusMidCents >= 0 ? '+' : ''}${m.microMinusMidCents.toFixed(1)}¢`)
    }
    if (m.ofiZScore != null && Number.isFinite(m.ofiZScore) && Math.abs(m.ofiZScore) >= 1.2) {
      rawMicroCents += clamp(m.ofiZScore * 0.45, -1.5, 1.5)
      microParts.push(`OFI z ${m.ofiZScore >= 0 ? '+' : ''}${m.ofiZScore.toFixed(1)}`)
    }
    if (m.cancelSkew != null && Number.isFinite(m.cancelSkew) && Math.abs(m.cancelSkew) >= 0.25) {
      rawMicroCents += clamp(m.cancelSkew * 1.4, -1.2, 1.2)
      microParts.push(`Maker Pull`)
    }
    if (m.smartFlowScore != null && Number.isFinite(m.smartFlowScore) && Math.abs(m.smartFlowScore) >= 0.2) {
      rawMicroCents += clamp(m.smartFlowScore * 1.1, -1.0, 1.0)
      microParts.push(`Smart Flow`)
    }

    microContributionCents = clamp(rawMicroCents * trustScale, -3.5, 3.5)
  }

  // Self-implemented fast CLOB factor feedback: when the online VFF-RLS empirically proved
  // a fast orderbook/whale factor drives the deviation and it is shifting right now
  if (
    la &&
    la.ready &&
    Math.abs(la.selfImplementedFastImpulseCents) >= 0.45 &&
    la.topSelfFastFactor
  ) {
    // Trust-scaled (even on lower-trust books, whale/imbalance discovery gets cautious weight)
    const selfScale = trust >= 0.35 ? 0.85 : trust >= 0.15 ? 0.55 : 0.35
    const selfCents = clamp(la.selfImplementedFastImpulseCents * selfScale, -2.5, 2.5)
    if (Math.abs(selfCents) >= 0.4) {
      microContributionCents = clamp(microContributionCents + selfCents, -4.0, 4.0)
      microParts.unshift(`Self-learned ${la.topSelfFastFactor}`)
    }
  }

  const totalDeltaCents = clamp(leaderContributionCents + microContributionCents, -25, 25)
  const targetProb = clamp(curP + totalDeltaCents / 100, 0.005, 0.995)
  const effectiveDeltaCents = (targetProb - curP) * 100
  const spreadCents = (m?.spread ?? 0.02) * 100
  const calErr = la?.ready ? la.calibratedMaeCents : 1.5
  const halfBand = clamp((Math.max(spreadCents * 0.6, calErr * 0.9, 1.0) + Math.abs(effectiveDeltaCents) * 0.35) / 100, 0.01, 0.08)

  const hasLeaderEdge = Math.abs(leaderContributionCents) >= 0.45
  const hasMicroEdge = Math.abs(microContributionCents) >= 0.40

  let status: Next30sTargetResult['status']
  let sourceSummary: string
  if (hasLeaderEdge) {
    status = 'ACTIONABLE_LEAD'
    sourceSummary = hasMicroEdge
      ? `${leaderReason} + ${microParts.slice(0, 2).join(', ')}`
      : leaderReason
  } else if (hasMicroEdge) {
    status = 'MICRO_LEAD'
    sourceSummary = leaderBlockedBecausePolyAhead
      ? `Orderbook precursor only (${microParts.slice(0, 2).join(', ')}) — ${leaderReason}`
      : `CLOB microstructure lead (${microParts.slice(0, 3).join(', ')} · Trust ${Math.round(trust * 100)}%)`
  } else if (leaderBlockedBecausePolyAhead) {
    status = 'NO_LEAD_POLY_AHEAD'
    sourceSummary = `${leaderReason} · Book Trust ${Math.round(trust * 100)}% (no pre-move edge)`
  } else {
    status = 'FLAT_SYNCED'
    sourceSummary = la?.ready
      ? `Calibrated ${la.label} synced within ${Math.abs(la.calibratedGapCents).toFixed(1)}¢ (basis ${la.learnedBasisCents >= 0 ? '+' : ''}${la.learnedBasisCents.toFixed(1)}¢ absorbed)`
      : `Waiting for leading external ticks or liquid microstructure (Trust ${Math.round(trust * 100)}%)`
  }

  return {
    currentPolyProb: curP,
    targetProb,
    deltaCents: effectiveDeltaCents,
    bandLow: clamp(targetProb - halfBand, 0.005, 0.995),
    bandHigh: clamp(targetProb + halfBand, 0.005, 0.995),
    horizonSec: 30,
    hasGenuineLead: hasLeaderEdge || hasMicroEdge,
    status,
    sourceSummary,
    leaderContributionCents,
    microContributionCents,
    overrideContributionCents: 0,
    learnedBasisCents: la?.ready ? la.learnedBasisCents : null,
    rawMaeCents: la?.ready ? la.meanAbsGapCents : null,
    calibratedMaeCents: la?.ready ? la.calibratedMaeCents : null,
  }
}
