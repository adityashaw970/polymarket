// ============================================================================
// TRUTH ENGINE — LOGIT-SPACE KALMAN FUSION (§4)
// ============================================================================
// Single source of truth for fair value across Live Curve, Live Verdict,
// Reaction Window, and Market Maker:
//   - Fuses book microprice, game-state model, sharp reference odds,
//     aggressor trade VWAP, and structural sibling fair in logit space.
//   - Down-weights the game model automatically whenever FeedLagStats reports
//     `BOOK_LEADS` or calibration reliability < 50%.
//   - Emits `fair ± 80% credible band` (`ci80`, `sigmaCents`) so execution gates
//     require `EV > k * sigmaCents`.
//   - Authorizes `MODEL DISLOCATION` badges ONLY when `modelLeadsBook === true`
//     or out-of-sample reliability >= 55% with >= 10 samples.
// ============================================================================

import type { FeedLagStats } from './feed-lag'
import type { MarketRegime, RegimeAssessment } from './regime'

export type TruthSourceName = 'microprice' | 'game_model' | 'ref_odds' | 'trade_vwap' | 'structural'

export interface TruthSourceBreakdown {
  name: TruthSourceName
  prob: number
  logitVal: number
  noiseR: number
  weight: number
  lagMs: number
  residualCents: number
}

export interface TruthEngineInput {
  now: number
  /** Complement-merged book microprice in (0, 1). */
  microprice: number
  spread: number
  /** Book depth trust in [0.1, 1] (lower when spoofed/thin). */
  bookTrust?: number
  /** Exogenous live game-state model probability (CS2/Val/sports), if available. */
  gameModelProb?: number | null
  /** Sharp external sportsbook / cross-venue reference probability, if available. */
  refOddsProb?: number | null
  /** Recent aggressor-signed trade VWAP in (0, 1), if available. */
  tradeVwapProb?: number | null
  /** Structural fair implied by sibling markets / series tree, if available. */
  structuralProb?: number | null
  /** Measured feed-to-book lag stats from FeedLagTracker. */
  feedLag?: FeedLagStats | null
  /** Empirical out-of-sample model hit rate in [0, 1] (null if unmeasured). */
  modelReliability?: number | null
  /** Number of calibration/session samples backing `modelReliability`. */
  reliabilitySamples?: number
  /** Regime assessment from `detectMarketRegime`. */
  regime: RegimeAssessment
  /** Optional explicit source lags (ms). */
  refOddsLagMs?: number
  gameModelLagMs?: number
}

export interface TruthEstimate {
  fair: number
  /** 80% credible interval [lo, hi] in probability space (0..1). */
  ci80: [number, number]
  /** Posterior uncertainty 1-sigma in cents. */
  sigmaCents: number
  /** Posterior variance in logit^2 units. */
  varianceLogit: number
  sources: TruthSourceBreakdown[]
  regime: MarketRegime
  regimeReason: string
  allowTaker: boolean
  allowPassiveQuoting: boolean
  modelLeadsBook: boolean
  /** True ONLY when modelLeadsBook === true OR (reliabilitySamples >= 10 && modelReliability >= 0.55). */
  dislocationAuthorized: boolean
  /** Shrinkage factor in [0.25, 1.0] for Kelly sizing. */
  kellyShrinkage: number
  updatedAt: number
}

const Q_BASE = 0.0008 // logit^2 / sec baseline diffusion
const Z80 = 1.2816

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function logit(p: number): number {
  const c = clamp(p, 0.005, 0.995)
  return Math.log(c / (1 - c))
}

function invLogit(x: number): number {
  const cx = clamp(x, -8, 8)
  return 1 / (1 + Math.exp(-cx))
}

function validProb(p?: number | null): p is number {
  return typeof p === 'number' && Number.isFinite(p) && p > 0.001 && p < 0.999
}

interface RawMeasurement {
  name: TruthSourceName
  prob: number
  logitVal: number
  noiseR: number
  lagMs: number
}

function buildSourceMeasurements(input: TruthEngineInput): RawMeasurement[] {
  const measurements: RawMeasurement[] = []
  const jumpScale = Math.max(0.5, input.regime.jumpMultiplier)

  // 1. Complement-merged book microprice (always present)
  const micro = validProb(input.microprice) ? input.microprice : 0.5
  const spreadRatio = clamp(Math.max(0.005, input.spread) / 0.02, 0.5, 8.0)
  const trust = clamp(input.bookTrust ?? 0.85, 0.15, 1.0)
  const rMicro = (0.0035 * spreadRatio * spreadRatio) / trust
  measurements.push({
    name: 'microprice',
    prob: micro,
    logitVal: logit(micro),
    noiseR: rMicro,
    lagMs: 0,
  })

  // 2. Exogenous game-state model (lag- and reliability-adjusted)
  if (validProb(input.gameModelProb)) {
    let rGame = 0.014
    if (input.feedLag?.status === 'BOOK_LEADS') {
      rGame *= 9.0
    } else if (input.feedLag?.status === 'FEED_LEADS') {
      rGame *= 0.45
    }

    const relSamples = input.reliabilitySamples ?? 0
    if (relSamples >= 10 && input.modelReliability != null && Number.isFinite(input.modelReliability)) {
      if (input.modelReliability < 0.50) rGame *= 4.0
      else if (input.modelReliability >= 0.60) rGame *= 0.65
    }

    const gameLagMs = Math.max(
      0,
      input.gameModelLagMs ??
        (input.feedLag?.status === 'BOOK_LEADS' && input.feedLag.medianLagMs != null
          ? Math.abs(input.feedLag.medianLagMs)
          : 0),
    )
    rGame += Q_BASE * (gameLagMs / 1000) * jumpScale

    measurements.push({
      name: 'game_model',
      prob: input.gameModelProb,
      logitVal: logit(input.gameModelProb),
      noiseR: rGame,
      lagMs: gameLagMs,
    })
  }

  // 3. Sharp external reference odds
  if (validProb(input.refOddsProb)) {
    const refLagMs = Math.max(0, input.refOddsLagMs ?? 2_000)
    const baseRef =
      input.regime.regime === 'PRE_MATCH'
        ? 0.005
        : input.regime.regime === 'EVENT_SHOCK'
          ? 0.030
          : 0.010
    const rRef = baseRef + Q_BASE * (refLagMs / 1000) * jumpScale
    measurements.push({
      name: 'ref_odds',
      prob: input.refOddsProb,
      logitVal: logit(input.refOddsProb),
      noiseR: rRef,
      lagMs: refLagMs,
    })
  }

  // 4. Recent aggressor-signed trade VWAP
  if (validProb(input.tradeVwapProb)) {
    measurements.push({
      name: 'trade_vwap',
      prob: input.tradeVwapProb,
      logitVal: logit(input.tradeVwapProb),
      noiseR: 0.028,
      lagMs: 0,
    })
  }

  // 5. Structural sibling-market fair
  if (validProb(input.structuralProb)) {
    measurements.push({
      name: 'structural',
      prob: input.structuralProb,
      logitVal: logit(input.structuralProb),
      noiseR: 0.018,
      lagMs: 0,
    })
  }

  return measurements
}

function finalizeEstimate(
  xHat: number,
  varianceLogit: number,
  measurements: RawMeasurement[],
  input: TruthEngineInput,
): TruthEstimate {
  const safeVar = clamp(varianceLogit, 0.0003, 2.0)
  const stdLogit = Math.sqrt(safeVar)
  const fair = clamp(invLogit(xHat), 0.002, 0.998)
  const lo = clamp(invLogit(xHat - Z80 * stdLogit), 0.001, fair)
  const hi = clamp(invLogit(xHat + Z80 * stdLogit), fair, 0.999)
  const sigmaCents = Number((((hi - lo) / (2 * Z80)) * 100).toFixed(2))

  let invSum = 0
  for (const m of measurements) invSum += 1 / m.noiseR
  const sources: TruthSourceBreakdown[] = measurements.map((m) => ({
    name: m.name,
    prob: m.prob,
    logitVal: Number(m.logitVal.toFixed(4)),
    noiseR: Number(m.noiseR.toFixed(5)),
    weight: Number((invSum > 0 ? (1 / m.noiseR) / invSum : 0).toFixed(3)),
    lagMs: m.lagMs,
    residualCents: Number(((m.prob - fair) * 100).toFixed(2)),
  }))

  const modelLeadsBook = Boolean(input.feedLag?.modelLeadsBook)
  const relSamples = input.reliabilitySamples ?? 0
  const rel = input.modelReliability
  const calibratedEnough = relSamples >= 10 && rel != null && Number.isFinite(rel) && rel >= 0.55
  const dislocationAuthorized = modelLeadsBook || calibratedEnough

  const kellyShrinkage = dislocationAuthorized
    ? clamp(rel != null && relSamples >= 10 ? rel : 0.75, 0.5, 1.0)
    : 0.45

  return {
    fair,
    ci80: [lo, hi],
    sigmaCents,
    varianceLogit: Number(safeVar.toFixed(6)),
    sources,
    regime: input.regime.regime,
    regimeReason: input.regime.reason,
    allowTaker: input.regime.allowTaker,
    allowPassiveQuoting: input.regime.allowPassiveQuoting,
    modelLeadsBook,
    dislocationAuthorized,
    kellyShrinkage: Number(kellyShrinkage.toFixed(3)),
    updatedAt: input.now,
  }
}

/**
 * Stateless precision-weighted logit-space fusion across all available truth sources.
 */
export function fuseTruthEstimate(input: TruthEngineInput): TruthEstimate {
  const measurements = buildSourceMeasurements(input)
  let invSum = 0
  let weightedSum = 0
  for (const m of measurements) {
    const invR = 1 / m.noiseR
    invSum += invR
    weightedSum += m.logitVal * invR
  }
  const xHat = invSum > 0 ? weightedSum / invSum : 0
  const varianceLogit = invSum > 0 ? 1 / invSum : 0.05
  return finalizeEstimate(xHat, varianceLogit, measurements, input)
}

/**
 * Stateful sequential logit-space Kalman filter with regime-scaled jump diffusion.
 */
export class TruthKalmanFilter {
  private state: { x: number; P: number; lastTs: number } | null = null

  update(input: TruthEngineInput): TruthEstimate {
    const measurements = buildSourceMeasurements(input)

    if (!this.state) {
      const init = fuseTruthEstimate(input)
      this.state = {
        x: logit(init.fair),
        P: clamp(init.varianceLogit, 0.0003, 2.0),
        lastTs: input.now,
      }
      return init
    }

    const dtSec = clamp((input.now - this.state.lastTs) / 1000, 0.05, 30)
    let xCur = this.state.x
    let pCur = clamp(
      this.state.P + Q_BASE * dtSec * Math.max(0.25, input.regime.jumpMultiplier),
      0.0004,
      2.0,
    )

    for (const m of measurements) {
      const k = pCur / (pCur + m.noiseR)
      xCur = xCur + k * (m.logitVal - xCur)
      pCur = (1 - k) * pCur
    }

    pCur = clamp(pCur, 0.0003, 2.0)
    this.state = { x: xCur, P: pCur, lastTs: input.now }
    return finalizeEstimate(xCur, pCur, measurements, input)
  }

  reset(): void {
    this.state = null
  }
}
