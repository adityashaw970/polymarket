// ============================================================================
// ADVANCED PROBABILITY CURVE PREDICTOR ENGINE
// ============================================================================
// Pure, zero-I/O multi-horizon trajectory & causal scenario-branching predictor
// for Polymarket probability curves (Esports CS2 / Valorant / LoL / Dota 2,
// Crypto Binance-led Up/Down & Strikes, Sports, and General CLOB markets).
//
// Core mathematical design:
//   1. Works strictly in logit space x(t) = logit(p(t)) so probability moves
//      near 5% or 95% respect bounded [0, 1] curvature.
//   2. Separates TWO distinct physical timescales:
//        - Short-horizon microstructure impulse (0..15s, decays exp(-t / tauMicro)):
//          complement-merged (Micro - Mid), spoof-filtered CKS OFI z-score,
//          maker quote-fade (cancelSkew), Hawkes burst pressure, and skill-weighted
//          smart flow — gated by bookTrust and online FactorAttribution admission.
//        - Medium-horizon causal equilibrium pull (5..120s, 1 - exp(-t / tauEq)):
//          pulls toward the Causal Fair Anchor (live economy/side/man-count DP,
//          MOBA gold+objectives model, Binance spot Black-Scholes/TWAP, sharp
//          reference odds, structural sibling fair, and Kalman TruthEstimate),
//          explicitly damped when FeedLag reports `BOOK_LEADS`.
//   3. Emits widening 50% and 80% forecast uncertainty cones via regime-scaled
//      logit Brownian + jump diffusion.
//   4. Computes exact discrete Next-Event Branching Paths for the chart's future
//      zone (e.g. CS2/Val Win Next Round vs Lose Next Round with exact probability
//      and economy/side-switch aware jumps; MOBA objective swings; Crypto ±1σ).
//   5. Ranks strictly the causal parameters deciding the curve right now, their
//      live cents impact, and whether each parameter LEADS or LAGS Polymarket.
// ============================================================================

import { clamp, invLogit, logit } from './quant-alpha'
import {
  checkCs2Terminal,
  cs2MapDistribution,
  cs2RoundWinProb,
  getCs2CtRate,
  resolveCs2TeamAStartsCT,
  type Cs2BuyTier,
  type Cs2LiveEconomy,
  type Cs2LiveRoundState,
} from './esports/cs2-model'
import {
  checkValorantTerminal,
  getValorantDefRate,
  resolveValorantTeamAStartsDef,
  valorantMapDistribution,
} from './esports/valorant-model'
import { computeSeriesTree } from './esports-quant'
import type { FeedLagStats } from './feed-lag'
import type { TruthEstimate } from './truth-engine'
import type { AttributionFactorId, PriceDriversReport } from './factor-attribution'

export type CausalLeadStatus = 'LEADS_BOOK' | 'COINCIDENT' | 'LAGS_BOOK' | 'MANUAL_LIVE'

export type PredictorLeadVerdict =
  | 'PRE_MARKET_LEAD'
  | 'STRUCTURAL_OR_MICRO_LEAD'
  | 'BOOK_LEADS_CAUTION'
  | 'BALANCED_DIFFUSION'

export interface MobaLiveObjectives {
  goldLead?: number | null
  gameTimeSec?: number | null
  towersDiff?: number | null
  dragonsDiff?: number | null
  baronsDiff?: number | null
  killsDiff?: number | null
}

export interface CryptoSpotLeadInput {
  asset: string
  spotPrice: number
  strikePrice: number
  probFromSpot: number
  sigmaPerSec: number
  tauSec: number
  spotMomentumBps?: number
  latencyMs?: number
}

export interface EsportsCausalInput {
  game: 'cs2' | 'valorant' | 'lol' | 'dota2' | string
  teamA: string
  teamB: string
  bestOf: number
  mapScore: [number, number]
  roundScore: [number, number]
  currentMap?: string
  teamASide?: 'CT' | 'T' | 'unknown'
  /** True when the displayed Polymarket market is the currently active Map N Winner rather than Match Winner. */
  isMapWinnerMarket?: boolean
  /** True when outcome 0 on the Polymarket chart corresponds to Team B instead of Team A. */
  invertForOutcome0?: boolean
  /** Sharp sportsbook implied series/map win probability for Team A, if available. */
  sportsbookProbTeamA?: number | null
  /** Live CS2/Valorant economy & buy tier state (from feed or manual fast-stream override). */
  economy?: Cs2LiveEconomy | null
  /** Live CS2/Valorant intra-round state (alive players, bomb planted). */
  liveRound?: Cs2LiveRoundState | null
  /** Live LoL / Dota 2 gold & objective leads. */
  moba?: MobaLiveObjectives | null
  /** True if the user applied a manual live-stream/GOTV intra-round override. */
  hasManualOverride?: boolean
}

export interface MicrostructureLeadInput {
  microMinusMidCents?: number | null
  ofiZScore?: number | null
  cancelSkew?: number | null
  hawkesImbalance?: number | null
  burstSpeedup?: number | null
  smartFlowScore?: number | null
  bookTrust?: number | null
  vpin?: number | null
  spread?: number | null
}

export interface CurvePredictorInput {
  /** Current Polymarket displayed/spot probability for Outcome 0 in (0, 1). */
  currentProb: number
  /** Outcome 0 display name (e.g. Team A name or "Yes" / "Up"). */
  outcomeName: string
  /** Optional sibling / Outcome 1 name. */
  opponentName?: string
  /** Single-truth Kalman posterior (optional). */
  truthEstimate?: TruthEstimate | null
  /** Measured empirical feed-to-book lag stats (optional). */
  feedLag?: FeedLagStats | null
  /** Online factor attribution & IC admission report (optional). */
  priceDrivers?: PriceDriversReport | null
  /** Structural fair probability implied by coupled sibling markets (optional). */
  structuralProb?: number | null
  /** External sharp reference odds for Outcome 0 (optional). */
  refOddsProb?: number | null
  /** Live microstructure precursor signals from sub-100ms CLOB WebSocket. */
  micro?: MicrostructureLeadInput | null
  /** Live esports causal state (CS2, Valorant, LoL, Dota 2). */
  esports?: EsportsCausalInput | null
  /** Live Binance crypto spot lead (for crypto markets). */
  cryptoLead?: CryptoSpotLeadInput | null
  /** Forecast horizon grid in seconds (defaults to [0, 5, 10, 15, 20, 25, 30]). */
  horizonsSec?: number[]
}

export interface PredictedCurvePoint {
  dtSec: number
  label: string
  mean: number
  lo50: number
  hi50: number
  lo80: number
  hi80: number
  deltaFromNowCents: number
}

export interface PredictedEventBranch {
  id: 'UP_EVENT' | 'DOWN_EVENT'
  label: string
  shortLabel: string
  targetProb: number
  deltaCents: number
  /** Estimated likelihood [0, 1] of this discrete event occurring next. */
  likelihood: number
  /** Horizontal horizon (seconds) at which this branch materializes. */
  horizonSec: number
  detail: string
}

export interface CausalParameterFactor {
  id: string
  name: string
  category: 'GAME_STATE' | 'ECONOMY' | 'CROSS_VENUE' | 'MICROSTRUCTURE' | 'STRUCTURAL' | 'CRYPTO_SPOT'
  liveValue: string
  impactCents: number
  direction: 'UP' | 'DOWN' | 'NEUTRAL'
  leadStatus: CausalLeadStatus
  weightPct: number
  source: string
}

export interface CausalSensitivityItem {
  event: string
  deltaCents: number
  resultingProb: number
  note: string
}

export interface CurvePredictionResult {
  domain: 'esports_shooter' | 'esports_moba' | 'crypto_spot' | 'clob_general'
  currentProb: number
  /** Forecast target at 15s (microstructure + fast feed horizon). */
  pred15s: number
  /** Forecast target at 60s (causal equilibrium horizon). */
  pred60s: number
  /** Expected net move over 60s in cents. */
  expectedMove60sCents: number
  /** Predicted direction over next 15–60s. */
  direction: 'UP' | 'DOWN' | 'FLAT'
  /** Confidence in directional prediction [0, 1]. */
  confidence: number
  /** Exact causal fair anchor before feed-lag damping. */
  causalAnchorProb: number
  /** Effective equilibrium pull weight applied in [0, 1]. */
  equilibriumPullStrength: number
  /** Short-horizon microstructure impulse in cents. */
  microImpulseCents: number
  /** Summary verdict on whether current inputs genuinely lead Polymarket. */
  leadVerdict: PredictorLeadVerdict
  leadHeadline: string
  /** Multi-horizon predicted trajectory with 50% & 80% uncertainty fans. */
  trajectory: PredictedCurvePoint[]
  /** Discrete next-event scenario branches (e.g. Win Round vs Lose Round). */
  branches: PredictedEventBranch[]
  /** Ranked strict causal parameters deciding the probability curve right now. */
  causalParameters: CausalParameterFactor[]
  /** "What moves the curve next?" exact event sensitivity table. */
  sensitivities: CausalSensitivityItem[]
}

const DEFAULT_HORIZONS_SEC = [0, 5, 10, 15, 20, 25, 30]
const Z50 = 0.6745
const Z80 = 1.2816

function formatHorizonLabel(dtSec: number): string {
  if (dtSec <= 0) return 'NOW'
  if (dtSec < 60) return `+${dtSec}s`
  const m = dtSec / 60
  return Number.isInteger(m) ? `+${m}m` : `+${dtSec}s`
}

function validProb(p?: number | null): p is number {
  return typeof p === 'number' && Number.isFinite(p) && p > 0.001 && p < 0.999
}

function dLogitToCents(dLogit: number, baseProb: number): number {
  const p = clamp(baseProb, 0.01, 0.99)
  return dLogit * p * (1 - p) * 100
}

/**
 * Multi-factor MOBA (LoL / Dota 2) single-game win probability combining
 * time-scaled gold lead with structural map objectives (towers, dragons, barons/roshan, kills).
 */
export function computeMobaCausalWinProb(
  game: 'lol' | 'dota2',
  moba: MobaLiveObjectives,
): number {
  const mins = Math.max(5, (moba.gameTimeSec ?? 1200) / 60)
  const gold = moba.goldLead ?? 0
  const baseScale = game === 'lol' ? 3200 : 4200
  const effectiveScale = baseScale * Math.sqrt(Math.max(10, mins) / 25)
  let x = 2.2 * (gold / effectiveScale)

  // Objective advantages carry independent predictive power beyond raw gold
  // (e.g. Dragon Soul point, Baron/Roshan siege buff, exposed inhibitors/rax)
  if (moba.towersDiff != null && Number.isFinite(moba.towersDiff)) {
    x += clamp(moba.towersDiff, -11, 11) * 0.14
  }
  if (moba.dragonsDiff != null && Number.isFinite(moba.dragonsDiff) && game === 'lol') {
    x += clamp(moba.dragonsDiff, -4, 4) * 0.24
  }
  if (moba.baronsDiff != null && Number.isFinite(moba.baronsDiff)) {
    x += clamp(moba.baronsDiff, -3, 3) * 0.42
  }
  if (moba.killsDiff != null && Number.isFinite(moba.killsDiff)) {
    // Small residual kill-tempo factor when goldLead is already present, larger when gold is absent
    const killCoeff = moba.goldLead != null ? 0.03 : 0.14
    x += clamp(moba.killsDiff, -25, 25) * killCoeff
  }

  return clamp(invLogit(x), 0.01, 0.99)
}

/**
 * Resolve exact series or active-map probability for a tactical shooter (CS2 / Valorant)
 * given map score, round score, side, economy, live intra-round state, and baseline map prior.
 */
function evalShooterOutcomeProb(params: {
  game: 'cs2' | 'valorant'
  mapScore: [number, number]
  roundScore: [number, number]
  bestOf: number
  mapName?: string
  teamASide?: 'CT' | 'T' | 'unknown'
  teamAStartsStrong?: boolean | null
  baselineMapProb: number
  economy?: Cs2LiveEconomy | null
  liveRound?: Cs2LiveRoundState | null
  isMapWinnerMarket: boolean
}): { probTeamA: number; mapProbTeamA: number } {
  const {
    game,
    mapScore,
    roundScore,
    bestOf,
    mapName,
    teamASide,
    teamAStartsStrong,
    baselineMapProb,
    economy,
    liveRound,
    isMapWinnerMarket,
  } = params

  const mapDist =
    game === 'valorant'
      ? valorantMapDistribution({
          scoreA: roundScore[0],
          scoreB: roundScore[1],
          mapName,
          teamACurrentSide: teamASide,
          teamAStartsDef: teamAStartsStrong,
          mapPriorTeamA: baselineMapProb,
          economy,
          liveRound,
        })
      : cs2MapDistribution({
          scoreA: roundScore[0],
          scoreB: roundScore[1],
          mapName,
          teamACurrentSide: teamASide,
          teamAStartsCT: teamAStartsStrong,
          mapPriorTeamA: baselineMapProb,
          economy,
          liveRound,
        })

  const mapProbTeamA = mapDist.winProbTeamA
  if (isMapWinnerMarket || bestOf <= 1) {
    return { probTeamA: mapProbTeamA, mapProbTeamA }
  }

  const term =
    game === 'valorant'
      ? checkValorantTerminal(roundScore[0], roundScore[1])
      : checkCs2Terminal(roundScore[0], roundScore[1])

  if (term === 1) {
    const nextTree = computeSeriesTree({
      bestOf,
      mapScore: [mapScore[0] + 1, mapScore[1]],
      baselineMapProbTeamA: baselineMapProb,
    })
    return { probTeamA: nextTree.seriesWinProbA, mapProbTeamA: 1 }
  }
  if (term === 0) {
    const nextTree = computeSeriesTree({
      bestOf,
      mapScore: [mapScore[0], mapScore[1] + 1],
      baselineMapProbTeamA: baselineMapProb,
    })
    return { probTeamA: nextTree.seriesWinProbA, mapProbTeamA: 0 }
  }

  const tree = computeSeriesTree({
    bestOf,
    mapScore,
    currentMapProbTeamA: mapProbTeamA,
    baselineMapProbTeamA: baselineMapProb,
  })
  return { probTeamA: tree.seriesWinProbA, mapProbTeamA }
}

/**
 * Helper: look up online FactorAttribution admission multiplier for a given factor ID.
 * Admitted factors receive a modest boost (1.25x); explicitly DEMOTED factors are
 * attenuated (0.35x) so noisy features stop steering the predicted curve.
 */
function factorGateMultiplier(
  priceDrivers: PriceDriversReport | null | undefined,
  id: AttributionFactorId,
): { mult: number; status: CausalLeadStatus | null } {
  if (!priceDrivers || priceDrivers.warmingUp) {
    return { mult: 1.0, status: null }
  }
  const row = priceDrivers.allFeatureHealth.find((r) => r.id === id)
  if (!row) return { mult: 1.0, status: null }
  if (row.status === 'ADMITTED') {
    return { mult: 1.25, status: row.leadsBook ? 'LEADS_BOOK' : 'COINCIDENT' }
  }
  if (row.status === 'DEMOTED') {
    return { mult: 0.35, status: row.leadsBook ? 'COINCIDENT' : 'LAGS_BOOK' }
  }
  return { mult: 1.0, status: null }
}

/**
 * Predict the exact multi-horizon Polymarket probability curve, uncertainty cone,
 * discrete next-event branching paths, and ranked causal parameters.
 */
export function predictProbabilityCurve(input: CurvePredictorInput): CurvePredictionResult {
  const p0 = clamp(Number.isFinite(input.currentProb) ? input.currentProb : 0.5, 0.005, 0.995)
  const x0 = logit(p0)
  const horizons = (input.horizonsSec && input.horizonsSec.length >= 2 ? input.horizonsSec : DEFAULT_HORIZONS_SEC)
    .slice()
    .sort((a, b) => a - b)

  const esports = input.esports ?? null
  const gameLower = (esports?.game ?? '').toLowerCase()
  const isShooter = Boolean(esports && (gameLower === 'cs2' || gameLower === 'valorant'))
  const isMoba = Boolean(esports && (gameLower === 'lol' || gameLower === 'dota2'))
  const hasCryptoLead = Boolean(input.cryptoLead && validProb(input.cryptoLead.probFromSpot))

  const domain: CurvePredictionResult['domain'] = isShooter
    ? 'esports_shooter'
    : isMoba
      ? 'esports_moba'
      : hasCryptoLead
        ? 'crypto_spot'
        : 'clob_general'

  const alignOutcome0 = (probTeamA: number): number =>
    clamp(esports?.invertForOutcome0 ? 1 - probTeamA : probTeamA, 0.005, 0.995)

  // ── 1. Evaluate Exogenous Causal State Model & Discrete Next-Event Branches ──
  let exoModelProb: number | null = null
  const branches: PredictedEventBranch[] = []
  const sensitivities: CausalSensitivityItem[] = []
  const causalParameters: CausalParameterFactor[] = []

  const feedStatus = input.feedLag?.status ?? 'UNMEASURED'
  const gameLeadStatus: CausalLeadStatus = esports?.hasManualOverride
    ? 'MANUAL_LIVE'
    : feedStatus === 'FEED_LEADS'
      ? 'LEADS_BOOK'
      : feedStatus === 'BOOK_LEADS'
        ? 'LAGS_BOOK'
        : 'COINCIDENT'

  if (isShooter && esports) {
    const shooterGame: 'cs2' | 'valorant' = gameLower === 'valorant' ? 'valorant' : 'cs2'
    const [rA, rB] = esports.roundScore
    const [mA, mB] = esports.mapScore
    const bestOf = esports.bestOf || 3
    const isMapMkt = Boolean(esports.isMapWinnerMarket)
    const startsStrong =
      shooterGame === 'valorant'
        ? resolveValorantTeamAStartsDef(rA, rB, esports.teamASide)
        : resolveCs2TeamAStartsCT(rA, rB, esports.teamASide)

    // Anchor pre-match / 0-0 map strength prior to sharp sportsbook odds OR current Polymarket price
    // so a 63.5% favorite at 0-0 never shows "Win Rd (1-0) -> 60%" (lower than current price!).
    const marketImpliedTeamA = esports.invertForOutcome0 ? 1 - p0 : p0
    const baselineMapProb = validProb(esports.sportsbookProbTeamA) && rA === 0 && rB === 0
      ? clamp(esports.sportsbookProbTeamA, 0.15, 0.85)
      : rA === 0 && rB === 0 && isMapMkt
        ? clamp(marketImpliedTeamA, 0.15, 0.85)
        : 0.50

    const curEval = evalShooterOutcomeProb({
      game: shooterGame,
      mapScore: [mA, mB],
      roundScore: [rA, rB],
      bestOf,
      mapName: esports.currentMap,
      teamASide: esports.teamASide,
      teamAStartsStrong: startsStrong,
      baselineMapProb,
      economy: esports.economy,
      liveRound: esports.liveRound,
      isMapWinnerMarket: isMapMkt,
    })

    exoModelProb = alignOutcome0(curEval.probTeamA)

    // Exact next-round win probability given current side, economy, and live round state
    const ctRate =
      shooterGame === 'valorant'
        ? getValorantDefRate(esports.currentMap)
        : getCs2CtRate(esports.currentMap)
    const aOnCT = esports.teamASide === 'CT' ? true : esports.teamASide === 'T' ? false : null
    const buyA: Cs2BuyTier = esports.economy?.buyTierA ?? (rA + rB === 0 || rA + rB === 12 ? 'PISTOL' : 'FULL')
    const buyB: Cs2BuyTier = esports.economy?.buyTierB ?? (rA + rB === 0 || rA + rB === 12 ? 'PISTOL' : 'FULL')

    const pWinRoundA = cs2RoundWinProb({
      aOnCT,
      ctRate,
      strengthRatio: baselineMapProb / (1 - baselineMapProb),
      buyA,
      buyB,
      liveRound: esports.liveRound,
    })

    // Evaluate Win Round (Team A scores) vs Lose Round (Team B scores)
    const evalWinA = evalShooterOutcomeProb({
      game: shooterGame,
      mapScore: [mA, mB],
      roundScore: [rA + 1, rB],
      bestOf,
      mapName: esports.currentMap,
      teamASide: esports.teamASide,
      teamAStartsStrong: startsStrong,
      baselineMapProb,
      isMapWinnerMarket: isMapMkt,
    })
    const evalLoseA = evalShooterOutcomeProb({
      game: shooterGame,
      mapScore: [mA, mB],
      roundScore: [rA, rB + 1],
      bestOf,
      mapName: esports.currentMap,
      teamASide: esports.teamASide,
      teamAStartsStrong: startsStrong,
      baselineMapProb,
      isMapWinnerMarket: isMapMkt,
    })

    const pOutcome0IfWinA = alignOutcome0(evalWinA.probTeamA)
    const pOutcome0IfLoseA = alignOutcome0(evalLoseA.probTeamA)

    // Align UP branch vs DOWN branch with Outcome 0
    const outcome0WinsWhenAWins = !esports.invertForOutcome0
    const upTarget = outcome0WinsWhenAWins ? pOutcome0IfWinA : pOutcome0IfLoseA
    const downTarget = outcome0WinsWhenAWins ? pOutcome0IfLoseA : pOutcome0IfWinA
    const upLikelihood = outcome0WinsWhenAWins ? pWinRoundA : 1 - pWinRoundA
    const downLikelihood = 1 - upLikelihood

    // Keep discrete next-round branches inside the live 30s visual window
    const roundHorizonSec = esports.liveRound?.bombPlanted ? 20 : 30
    const upScoreLabel = outcome0WinsWhenAWins ? `${rA + 1}-${rB}` : `${rA}-${rB + 1}`
    const downScoreLabel = outcome0WinsWhenAWins ? `${rA}-${rB + 1}` : `${rA + 1}-${rB}`

    branches.push(
      {
        id: 'UP_EVENT',
        label: `${input.outcomeName} wins Rd ${rA + rB + 1} (${upScoreLabel})`,
        shortLabel: `▲ Win Rd (${upScoreLabel})`,
        targetProb: upTarget,
        deltaCents: (upTarget - p0) * 100,
        likelihood: upLikelihood,
        horizonSec: roundHorizonSec,
        detail: `${(upLikelihood * 100).toFixed(0)}% chance · Buy ${buyA}/${buyB}${esports.teamASide && esports.teamASide !== 'unknown' ? ` · ${esports.teamASide}` : ''}`,
      },
      {
        id: 'DOWN_EVENT',
        label: `${input.opponentName || 'Opponent'} wins Rd ${rA + rB + 1} (${downScoreLabel})`,
        shortLabel: `▼ Lose Rd (${downScoreLabel})`,
        targetProb: downTarget,
        deltaCents: (downTarget - p0) * 100,
        likelihood: downLikelihood,
        horizonSec: roundHorizonSec,
        detail: `${(downLikelihood * 100).toFixed(0)}% chance · shifts curve ${(downTarget - p0) * 100 >= 0 ? '+' : ''}${((downTarget - p0) * 100).toFixed(1)}¢`,
      },
    )

    // ── Exact Causal Sensitivities ("What moves the curve next BEFORE retail reacts?") ──
    const baseModelOutcome0 = exoModelProb
    const evalShock = (
      label: string,
      opts: { economy?: Cs2LiveEconomy | null; liveRound?: Cs2LiveRoundState | null },
      note: string,
    ) => {
      const shocked = evalShooterOutcomeProb({
        game: shooterGame,
        mapScore: [mA, mB],
        roundScore: [rA, rB],
        bestOf,
        mapName: esports.currentMap,
        teamASide: esports.teamASide,
        teamAStartsStrong: startsStrong,
        baselineMapProb,
        economy: opts.economy ?? esports.economy,
        liveRound: opts.liveRound ?? esports.liveRound,
        isMapWinnerMarket: isMapMkt,
      })
      const pShock = alignOutcome0(shocked.probTeamA)
      sensitivities.push({
        event: label,
        deltaCents: (pShock - baseModelOutcome0) * 100,
        resultingProb: pShock,
        note,
      })
    }

    // 1. First pick / 5v4 man advantage for Outcome 0
    evalShock(
      `${input.outcomeName} gets opening pick (5v4)`,
      {
        liveRound: outcome0WinsWhenAWins
          ? { aliveA: 5, aliveB: 4, bombPlanted: esports.liveRound?.bombPlanted }
          : { aliveA: 4, aliveB: 5, bombPlanted: esports.liveRound?.bombPlanted },
      },
      'Intra-round kill feed (appears 10-25s before Twitch)',
    )

    // 2. Bomb plant impact
    if (esports.teamASide === 'CT' || esports.teamASide === 'T') {
      evalShock(
        'Bomb planted (post-plant state)',
        {
          liveRound: {
            aliveA: esports.liveRound?.aliveA ?? 4,
            aliveB: esports.liveRound?.aliveB ?? 4,
            bombPlanted: true,
          },
        },
        esports.teamASide === 'T' ? 'Favors T-side (+0.65 logit)' : 'Hurts CT-side (-0.65 logit)',
      )
    }

    // 3. Economy mismatch (Full Buy vs Eco)
    evalShock(
      `${input.outcomeName} Full Buy vs Eco`,
      {
        economy: outcome0WinsWhenAWins
          ? { buyTierA: 'FULL', buyTierB: 'ECO' }
          : { buyTierA: 'ECO', buyTierB: 'FULL' },
      },
      'Visible in freeze-time BEFORE round starts',
    )

    // 4. Next-round terminal jumps
    sensitivities.push(
      {
        event: `Wins Round ${rA + rB + 1} (${upScoreLabel})`,
        deltaCents: (upTarget - baseModelOutcome0) * 100,
        resultingProb: upTarget,
        note: `P = ${(upLikelihood * 100).toFixed(0)}%`,
      },
      {
        event: `Loses Round ${rA + rB + 1} (${downScoreLabel})`,
        deltaCents: (downTarget - baseModelOutcome0) * 100,
        resultingProb: downTarget,
        note: `P = ${(downLikelihood * 100).toFixed(0)}%`,
      },
    )

    // Record Game-State & Economy/Side Causal Parameters
    const neutralNoEcon = evalShooterOutcomeProb({
      game: shooterGame,
      mapScore: [mA, mB],
      roundScore: [rA, rB],
      bestOf,
      mapName: undefined,
      teamASide: 'unknown',
      teamAStartsStrong: null,
      baselineMapProb: 0.5,
      economy: null,
      liveRound: null,
      isMapWinnerMarket: isMapMkt,
    })
    const sideEconDeltaCents = (exoModelProb - alignOutcome0(neutralNoEcon.probTeamA)) * 100

    causalParameters.push({
      id: 'game_state_dp',
      name: `${shooterGame.toUpperCase()} MR12 + Series DP`,
      category: 'GAME_STATE',
      liveValue: `Maps ${mA}-${mB} · Rd ${rA}-${rB} → ${(exoModelProb * 100).toFixed(1)}%`,
      impactCents: (exoModelProb - p0) * 100,
      direction: exoModelProb > p0 + 0.005 ? 'UP' : exoModelProb < p0 - 0.005 ? 'DOWN' : 'NEUTRAL',
      leadStatus: gameLeadStatus,
      weightPct: 0,
      source: esports.hasManualOverride ? 'Manual Live Stream / GOTV' : 'Score WS + BO3.gg',
    })

    if (Math.abs(sideEconDeltaCents) >= 0.3 || esports.economy || esports.liveRound) {
      const econBits: string[] = []
      if (esports.currentMap && esports.currentMap !== 'unknown') econBits.push(esports.currentMap)
      if (esports.teamASide && esports.teamASide !== 'unknown') econBits.push(esports.teamASide)
      if (esports.economy?.buyTierA || esports.economy?.buyTierB) {
        econBits.push(`${buyA} vs ${buyB}`)
      }
      if (esports.liveRound?.aliveA != null && esports.liveRound?.aliveB != null) {
        econBits.push(`${esports.liveRound.aliveA}v${esports.liveRound.aliveB}`)
      }
      if (esports.liveRound?.bombPlanted) econBits.push('Bomb Planted')

      causalParameters.push({
        id: 'economy_side_live',
        name: 'Economy / Side / Live Round',
        category: 'ECONOMY',
        liveValue: econBits.join(' · ') || 'Full Buy Equilibrium',
        impactCents: sideEconDeltaCents,
        direction: sideEconDeltaCents > 0.3 ? 'UP' : sideEconDeltaCents < -0.3 ? 'DOWN' : 'NEUTRAL',
        leadStatus: esports.hasManualOverride ? 'MANUAL_LIVE' : 'LEADS_BOOK',
        weightPct: 0,
        source: 'MR12 Economy + Side-Switch DP',
      })
    }
  } else if (isMoba && esports) {
    const mobaGame: 'lol' | 'dota2' = gameLower === 'dota2' ? 'dota2' : 'lol'
    const moba = esports.moba ?? {}
    const [mA, mB] = esports.mapScore
    const bestOf = esports.bestOf || 3
    const isMapMkt = Boolean(esports.isMapWinnerMarket)

    const curMapProbA = computeMobaCausalWinProb(mobaGame, moba)
    const curSeriesProbA =
      isMapMkt || bestOf <= 1
        ? curMapProbA
        : computeSeriesTree({
            bestOf,
            mapScore: [mA, mB],
            currentMapProbTeamA: curMapProbA,
            baselineMapProbTeamA: 0.5,
          }).seriesWinProbA

    exoModelProb = alignOutcome0(curSeriesProbA)

    // Next-objective / teamfight swing branches (+2500 gold + 1 major objective vs -2500 gold - 1 objective)
    const goldSwing = mobaGame === 'lol' ? 2500 : 3200
    const swingUpMapA = computeMobaCausalWinProb(mobaGame, {
      ...moba,
      goldLead: (moba.goldLead ?? 0) + (esports.invertForOutcome0 ? -goldSwing : goldSwing),
      baronsDiff: (moba.baronsDiff ?? 0) + (esports.invertForOutcome0 ? -1 : 1),
      towersDiff: (moba.towersDiff ?? 0) + (esports.invertForOutcome0 ? -1 : 1),
    })
    const swingDownMapA = computeMobaCausalWinProb(mobaGame, {
      ...moba,
      goldLead: (moba.goldLead ?? 0) + (esports.invertForOutcome0 ? goldSwing : -goldSwing),
      baronsDiff: (moba.baronsDiff ?? 0) + (esports.invertForOutcome0 ? 1 : -1),
      towersDiff: (moba.towersDiff ?? 0) + (esports.invertForOutcome0 ? 1 : -1),
    })

    const mapToSeries = (mpA: number) =>
      isMapMkt || bestOf <= 1
        ? alignOutcome0(mpA)
        : alignOutcome0(
            computeSeriesTree({
              bestOf,
              mapScore: [mA, mB],
              currentMapProbTeamA: mpA,
              baselineMapProbTeamA: 0.5,
            }).seriesWinProbA,
          )

    const upTarget = mapToSeries(swingUpMapA)
    const downTarget = mapToSeries(swingDownMapA)
    const upLikelihood = clamp(0.35 + 0.30 * exoModelProb, 0.25, 0.75)

    const objLabel = mobaGame === 'lol' ? 'Baron/Fight' : 'Roshan/Fight'
    branches.push(
      {
        id: 'UP_EVENT',
        label: `${input.outcomeName} wins ${objLabel} (+${(goldSwing / 1000).toFixed(1)}k gold)`,
        shortLabel: `▲ ${objLabel} +${(goldSwing / 1000).toFixed(1)}k`,
        targetProb: upTarget,
        deltaCents: (upTarget - p0) * 100,
        likelihood: upLikelihood,
        horizonSec: 90,
        detail: `${(upLikelihood * 100).toFixed(0)}% chance · objective + tower + gold swing`,
      },
      {
        id: 'DOWN_EVENT',
        label: `${input.opponentName || 'Opponent'} wins ${objLabel} (−${(goldSwing / 1000).toFixed(1)}k gold)`,
        shortLabel: `▼ ${objLabel} −${(goldSwing / 1000).toFixed(1)}k`,
        targetProb: downTarget,
        deltaCents: (downTarget - p0) * 100,
        likelihood: 1 - upLikelihood,
        horizonSec: 90,
        detail: `${((1 - upLikelihood) * 100).toFixed(0)}% chance · shifts curve ${((downTarget - p0) * 100).toFixed(1)}¢`,
      },
    )

    sensitivities.push(
      {
        event: `${input.outcomeName} wins ${objLabel} (+${(goldSwing / 1000).toFixed(1)}k)`,
        deltaCents: (upTarget - exoModelProb) * 100,
        resultingProb: upTarget,
        note: 'Riot LiveStats / OpenDota updates before stream',
      },
      {
        event: `${input.opponentName || 'Opponent'} wins ${objLabel} (−${(goldSwing / 1000).toFixed(1)}k)`,
        deltaCents: (downTarget - exoModelProb) * 100,
        resultingProb: downTarget,
        note: 'High-impact objective swing',
      },
    )

    const mobaSummaryBits: string[] = []
    if (moba.goldLead != null) {
      mobaSummaryBits.push(`Gold ${moba.goldLead >= 0 ? '+' : ''}${(moba.goldLead / 1000).toFixed(1)}k`)
    }
    if (moba.towersDiff != null && moba.towersDiff !== 0) {
      mobaSummaryBits.push(`Tw ${moba.towersDiff >= 0 ? '+' : ''}${moba.towersDiff}`)
    }
    if (moba.dragonsDiff != null && moba.dragonsDiff !== 0) {
      mobaSummaryBits.push(`Drg ${moba.dragonsDiff >= 0 ? '+' : ''}${moba.dragonsDiff}`)
    }
    if (moba.baronsDiff != null && moba.baronsDiff !== 0) {
      mobaSummaryBits.push(`${mobaGame === 'lol' ? 'Bar' : 'Rosh'} ${moba.baronsDiff >= 0 ? '+' : ''}${moba.baronsDiff}`)
    }

    causalParameters.push({
      id: 'moba_gold_objectives',
      name: `${mobaGame.toUpperCase()} Gold & Objectives`,
      category: 'GAME_STATE',
      liveValue: mobaSummaryBits.join(' · ') || `Maps ${mA}-${mB}`,
      impactCents: (exoModelProb - p0) * 100,
      direction: exoModelProb > p0 + 0.005 ? 'UP' : exoModelProb < p0 - 0.005 ? 'DOWN' : 'NEUTRAL',
      leadStatus: gameLeadStatus,
      weightPct: 0,
      source: mobaGame === 'lol' ? 'Riot LiveStats Window' : 'OpenDota Live Pro',
    })
  } else if (hasCryptoLead && input.cryptoLead) {
    const cl = input.cryptoLead
    exoModelProb = clamp(cl.probFromSpot, 0.005, 0.995)

    // +1 sigma and -1 sigma 60-second Binance spot move branches
    const sigma60 = Math.max(0.0005, cl.sigmaPerSec * Math.sqrt(60))
    const denom = Math.max(1e-6, cl.sigmaPerSec * cl.spotPrice * Math.sqrt(Math.max(10, cl.tauSec)))
    const zNow = (cl.spotPrice - cl.strikePrice) / denom
    const zStep = (cl.spotPrice * sigma60) / denom
    const upTarget = clamp(invLogit(1.7 * (zNow + zStep)), 0.01, 0.99)
    const downTarget = clamp(invLogit(1.7 * (zNow - zStep)), 0.01, 0.99)

    branches.push(
      {
        id: 'UP_EVENT',
        label: `${cl.asset} +1σ spot surge (+${(sigma60 * 100).toFixed(2)}%)`,
        shortLabel: `▲ ${cl.asset} +1σ`,
        targetProb: upTarget,
        deltaCents: (upTarget - p0) * 100,
        likelihood: 0.5,
        horizonSec: 60,
        detail: `Binance WS <50ms lead vs Polymarket Chainlink/CLOB`,
      },
      {
        id: 'DOWN_EVENT',
        label: `${cl.asset} −1σ spot drop (−${(sigma60 * 100).toFixed(2)}%)`,
        shortLabel: `▼ ${cl.asset} −1σ`,
        targetProb: downTarget,
        deltaCents: (downTarget - p0) * 100,
        likelihood: 0.5,
        horizonSec: 60,
        detail: `Spot $${cl.spotPrice.toLocaleString()} vs Strike $${cl.strikePrice.toLocaleString()}`,
      },
    )

    causalParameters.push({
      id: 'crypto_binance_spot',
      name: `${cl.asset} Binance Direct WS`,
      category: 'CRYPTO_SPOT',
      liveValue: `$${cl.spotPrice.toLocaleString(undefined, { maximumFractionDigits: 2 })} → ${(exoModelProb * 100).toFixed(1)}%`,
      impactCents: (exoModelProb - p0) * 100,
      direction: exoModelProb > p0 + 0.004 ? 'UP' : exoModelProb < p0 - 0.004 ? 'DOWN' : 'NEUTRAL',
      leadStatus: 'LEADS_BOOK',
      weightPct: 0,
      source: `Binance aggTrade WS (~${Math.round(cl.latencyMs ?? 45)}ms)`,
    })
  }

  // ── 2. Add External Sharp Odds & Structural Sibling Causal Factors ──
  const refOdds = validProb(input.refOddsProb)
    ? input.refOddsProb
    : validProb(esports?.sportsbookProbTeamA)
      ? alignOutcome0(esports!.sportsbookProbTeamA!)
      : null

  if (refOdds != null) {
    const refGate = factorGateMultiplier(input.priceDrivers, 'refOdds')
    causalParameters.push({
      id: 'sharp_ref_odds',
      name: 'Sharp Book / Cross-Venue Odds',
      category: 'CROSS_VENUE',
      liveValue: `${(refOdds * 100).toFixed(1)}% (Δ${((refOdds - p0) * 100 >= 0 ? '+' : '')}${((refOdds - p0) * 100).toFixed(1)}¢)`,
      impactCents: (refOdds - p0) * 100 * refGate.mult,
      direction: refOdds > p0 + 0.005 ? 'UP' : refOdds < p0 - 0.005 ? 'DOWN' : 'NEUTRAL',
      leadStatus: refGate.status ?? 'LEADS_BOOK',
      weightPct: 0,
      source: 'De-vigged Sportsbook / Exchange',
    })
  }

  if (validProb(input.structuralProb)) {
    const structGate = factorGateMultiplier(input.priceDrivers, 'structGap')
    causalParameters.push({
      id: 'structural_sibling',
      name: 'Sibling Market Coupling',
      category: 'STRUCTURAL',
      liveValue: `Fair ${(input.structuralProb * 100).toFixed(1)}%`,
      impactCents: (input.structuralProb - p0) * 100 * structGate.mult,
      direction: input.structuralProb > p0 + 0.005 ? 'UP' : input.structuralProb < p0 - 0.005 ? 'DOWN' : 'NEUTRAL',
      leadStatus: 'LEADS_BOOK',
      weightPct: 0,
      source: 'BoN Series Tree / NegRisk Parity',
    })
  }

  // ── 3. Short-Horizon Microstructure Impulse (0..15s Leading Book Precursors) ──
  const micro = input.micro ?? {}
  const bookTrust = clamp(micro.bookTrust ?? 0.75, 0.15, 1.0)
  const microMinusMid = Number.isFinite(micro.microMinusMidCents ?? NaN) ? micro.microMinusMidCents! : 0
  const ofiZ = clamp(Number.isFinite(micro.ofiZScore ?? NaN) ? micro.ofiZScore! : 0, -5, 5)
  const cancelSkew = clamp(Number.isFinite(micro.cancelSkew ?? NaN) ? micro.cancelSkew! : 0, -1, 1)
  const hawkes = clamp(Number.isFinite(micro.hawkesImbalance ?? NaN) ? micro.hawkesImbalance! : 0, -1, 1)
  const speedup = clamp(Number.isFinite(micro.burstSpeedup ?? NaN) ? micro.burstSpeedup! : 1, 0.5, 4)
  const smartFlow = clamp(Number.isFinite(micro.smartFlowScore ?? NaN) ? micro.smartFlowScore! : 0, -1, 1)

  const gMicro = factorGateMultiplier(input.priceDrivers, 'microMinusMid')
  const gOfi = factorGateMultiplier(input.priceDrivers, 'ofiZ')
  const gCancel = factorGateMultiplier(input.priceDrivers, 'cancelSkew')
  const gSmart = factorGateMultiplier(input.priceDrivers, 'smartFlow')

  // Convert each microstructure precursor into bounded logit impulse
  const denomSlope = Math.max(0.04, p0 * (1 - p0))
  const microLogit = clamp(((microMinusMid / 100) / denomSlope) * 0.70 * gMicro.mult, -0.25, 0.25) * bookTrust
  const ofiLogit = clamp(ofiZ * 0.045 * gOfi.mult, -0.22, 0.22) * bookTrust
  const cancelLogit = clamp(cancelSkew * 0.14 * gCancel.mult, -0.18, 0.18)
  const hawkesLogit = clamp(hawkes * Math.sqrt(speedup) * 0.09, -0.16, 0.16)
  const smartLogit = clamp(smartFlow * 0.12 * gSmart.mult, -0.16, 0.16)

  const totalMicroLogit = clamp(
    microLogit + ofiLogit + cancelLogit + hawkesLogit + smartLogit,
    -0.42,
    0.42,
  )
  const microImpulseCents = dLogitToCents(totalMicroLogit, p0)

  if (Math.abs(microMinusMid) >= 0.08) {
    causalParameters.push({
      id: 'micro_minus_mid',
      name: 'Merged Microprice − Mid',
      category: 'MICROSTRUCTURE',
      liveValue: `${microMinusMid >= 0 ? '+' : ''}${microMinusMid.toFixed(2)}¢ (Trust ${(bookTrust * 100).toFixed(0)}%)`,
      impactCents: dLogitToCents(microLogit, p0),
      direction: microLogit > 0.005 ? 'UP' : microLogit < -0.005 ? 'DOWN' : 'NEUTRAL',
      leadStatus: gMicro.status ?? 'LEADS_BOOK',
      weightPct: 0,
      source: 'Complement-Merged CLOB WS',
    })
  }
  if (Math.abs(ofiZ) >= 0.4) {
    causalParameters.push({
      id: 'ofi_z',
      name: 'Clean CKS Order Flow (OFI)',
      category: 'MICROSTRUCTURE',
      liveValue: `z = ${ofiZ >= 0 ? '+' : ''}${ofiZ.toFixed(2)}σ`,
      impactCents: dLogitToCents(ofiLogit, p0),
      direction: ofiLogit > 0.005 ? 'UP' : ofiLogit < -0.005 ? 'DOWN' : 'NEUTRAL',
      leadStatus: gOfi.status ?? 'LEADS_BOOK',
      weightPct: 0,
      source: 'Multi-Level CLOB Touch Events',
    })
  }
  if (Math.abs(cancelSkew) >= 0.15) {
    causalParameters.push({
      id: 'cancel_skew',
      name: 'Maker Quote-Fade / Pull',
      category: 'MICROSTRUCTURE',
      liveValue: `${cancelSkew >= 0 ? 'Asks pulling' : 'Bids pulling'} (${(cancelSkew * 100).toFixed(0)}%)`,
      impactCents: dLogitToCents(cancelLogit, p0),
      direction: cancelLogit > 0.005 ? 'UP' : cancelLogit < -0.005 ? 'DOWN' : 'NEUTRAL',
      leadStatus: gCancel.status ?? 'LEADS_BOOK',
      weightPct: 0,
      source: 'Sub-100ms Cancel/Replace Stream',
    })
  }
  if (Math.abs(smartFlow) >= 0.15) {
    causalParameters.push({
      id: 'smart_flow',
      name: 'Skill-Weighted Wallet Flow',
      category: 'MICROSTRUCTURE',
      liveValue: `${smartFlow >= 0 ? '+' : ''}${(smartFlow * 100).toFixed(0)}% CLV net`,
      impactCents: dLogitToCents(smartLogit, p0),
      direction: smartLogit > 0.005 ? 'UP' : smartLogit < -0.005 ? 'DOWN' : 'NEUTRAL',
      leadStatus: gSmart.status ?? 'LEADS_BOOK',
      weightPct: 0,
      source: 'CLV-Proven Wallets',
    })
  }

  // ── 4. Fuse Causal Fair Anchor & Feed-Lag Honesty Damping ──
  const anchorParts: Array<{ x: number; w: number }> = []
  if (exoModelProb != null) {
    const exoWeight =
      hasCryptoLead || esports?.hasManualOverride
        ? 3.2
        : feedStatus === 'FEED_LEADS'
          ? 2.8
          : feedStatus === 'BOOK_LEADS'
            ? 0.35
            : 1.4
    anchorParts.push({ x: logit(exoModelProb), w: exoWeight })
  }
  if (refOdds != null) {
    anchorParts.push({ x: logit(refOdds), w: 1.5 })
  }
  if (validProb(input.structuralProb)) {
    anchorParts.push({ x: logit(input.structuralProb), w: 1.6 })
  }
  if (input.truthEstimate && validProb(input.truthEstimate.fair)) {
    anchorParts.push({ x: logit(input.truthEstimate.fair), w: 2.0 })
  }

  let causalAnchorX = x0
  if (anchorParts.length > 0) {
    let wSum = 0
    let xSum = 0
    for (const part of anchorParts) {
      wSum += part.w
      xSum += part.x * part.w
    }
    causalAnchorX = xSum / wSum
  }
  const causalAnchorProb = clamp(invLogit(causalAnchorX), 0.005, 0.995)

  // How strongly Polymarket is expected to converge to causalAnchorX over the horizon
  const equilibriumPullStrength =
    hasCryptoLead || esports?.hasManualOverride
      ? 0.92
      : feedStatus === 'FEED_LEADS'
        ? 0.85
        : feedStatus === 'BOOK_LEADS'
          ? 0.22
          : validProb(input.structuralProb)
            ? 0.72
            : 0.62

  const tauMicroSec = 12 // microstructure impulse peaks fast & decays over ~12s
  const tauEqSec = hasCryptoLead ? 8 : feedStatus === 'FEED_LEADS' || esports?.hasManualOverride ? 15 : 28

  // Diffusion volatility in logit^2 / sec scaled by regime
  const regime = input.truthEstimate?.regime ?? 'LIVE_CALM'
  const qPerSec =
    regime === 'EVENT_SHOCK'
      ? 0.0038
      : regime === 'PRE_MATCH'
        ? 0.00025
        : regime === 'SETTLING' || regime === 'RESOLVED'
          ? 0.0001
          : domain === 'esports_shooter'
            ? 0.0014
            : domain === 'crypto_spot'
              ? 0.0022
              : 0.0009
  const baseVarLogit = input.truthEstimate?.varianceLogit ?? 0.0025

  // ── 5. Generate Multi-Horizon Trajectory & Credible Fan ──
  const trajectory: PredictedCurvePoint[] = horizons.map((dtSec) => {
    if (dtSec <= 0) {
      return {
        dtSec: 0,
        label: 'NOW',
        mean: p0,
        lo50: p0,
        hi50: p0,
        lo80: p0,
        hi80: p0,
        deltaFromNowCents: 0,
      }
    }

    // Short-horizon impulse builds quickly (1 - exp(-t/2)) and decays with tauMicroSec
    const impulseEnvelope = (1 - Math.exp(-dtSec / 2.5)) * Math.exp(-dtSec / (tauMicroSec * 2.5))
    const eqPull = equilibriumPullStrength * (1 - Math.exp(-dtSec / tauEqSec))

    const xMean = x0 + (causalAnchorX - x0) * eqPull + totalMicroLogit * impulseEnvelope
    const varAtT = baseVarLogit * (1 - Math.exp(-dtSec / 10)) + qPerSec * dtSec
    const stdAtT = Math.sqrt(Math.max(1e-6, varAtT))

    const mean = clamp(invLogit(xMean), 0.003, 0.997)
    const lo50 = clamp(invLogit(xMean - Z50 * stdAtT), 0.002, mean)
    const hi50 = clamp(invLogit(xMean + Z50 * stdAtT), mean, 0.998)
    const lo80 = clamp(invLogit(xMean - Z80 * stdAtT), 0.001, lo50)
    const hi80 = clamp(invLogit(xMean + Z80 * stdAtT), hi50, 0.999)

    return {
      dtSec,
      label: formatHorizonLabel(dtSec),
      mean,
      lo50,
      hi50,
      lo80,
      hi80,
      deltaFromNowCents: (mean - p0) * 100,
    }
  })

  // Fallback +1σ / -1σ branches for general CLOB / sports markets
  if (branches.length === 0) {
    const pt60 = trajectory.find((pt) => pt.dtSec >= 60) ?? trajectory[trajectory.length - 1]
    branches.push(
      {
        id: 'UP_EVENT',
        label: `${input.outcomeName} bullish shock (+1σ)`,
        shortLabel: '▲ Bull Shock',
        targetProb: pt60.hi80,
        deltaCents: (pt60.hi80 - p0) * 100,
        likelihood: 0.35,
        horizonSec: pt60.dtSec,
        detail: `Upper 80% diffusion boundary (${regime})`,
      },
      {
        id: 'DOWN_EVENT',
        label: `${input.outcomeName} bearish shock (−1σ)`,
        shortLabel: '▼ Bear Shock',
        targetProb: pt60.lo80,
        deltaCents: (pt60.lo80 - p0) * 100,
        likelihood: 0.35,
        horizonSec: pt60.dtSec,
        detail: `Lower 80% diffusion boundary (${regime})`,
      },
    )
  }

  // Normalize causal parameter weights by |impactCents| and sort strongest first
  const absImpactSum = causalParameters.reduce((s, f) => s + Math.abs(f.impactCents), 0)
  for (const f of causalParameters) {
    f.weightPct = absImpactSum > 1e-6 ? Math.round((Math.abs(f.impactCents) / absImpactSum) * 100) : 0
  }
  causalParameters.sort((a, b) => Math.abs(b.impactCents) - Math.abs(a.impactCents))

  // Summary horizon readouts
  const pt15 = trajectory.find((pt) => pt.dtSec >= 15) ?? trajectory[trajectory.length - 1]
  const pt60 = trajectory.find((pt) => pt.dtSec >= 60) ?? trajectory[trajectory.length - 1]
  const expectedMove60sCents = (pt60.mean - p0) * 100
  const direction: CurvePredictionResult['direction'] =
    expectedMove60sCents >= 0.6 ? 'UP' : expectedMove60sCents <= -0.6 ? 'DOWN' : 'FLAT'

  // Determine honest Data-Edge Lead Verdict
  let leadVerdict: PredictorLeadVerdict
  let leadHeadline: string

  if (hasCryptoLead) {
    leadVerdict = 'PRE_MARKET_LEAD'
    leadHeadline = `Binance Direct WS leads Polymarket (<50ms spot → ${(expectedMove60sCents >= 0 ? '+' : '')}${expectedMove60sCents.toFixed(1)}¢)`
  } else if (esports?.hasManualOverride) {
    leadVerdict = 'PRE_MARKET_LEAD'
    leadHeadline = `Live intra-round override active (ahead of delayed stream → ${(expectedMove60sCents >= 0 ? '+' : '')}${expectedMove60sCents.toFixed(1)}¢)`
  } else if (feedStatus === 'FEED_LEADS') {
    leadVerdict = 'PRE_MARKET_LEAD'
    leadHeadline = `Score feed leads CLOB by +${((input.feedLag?.medianLagMs ?? 0) / 1000).toFixed(1)}s — genuine pre-move signal`
  } else if (feedStatus === 'BOOK_LEADS') {
    leadVerdict = 'BOOK_LEADS_CAUTION'
    leadHeadline = `CLOB leads free score feed by ${(Math.abs(input.feedLag?.medianLagMs ?? 0) / 1000).toFixed(1)}s — model damped; trade economy/sibling/passive edge only`
  } else if (
    validProb(input.structuralProb) && Math.abs((input.structuralProb - p0) * 100) >= 1.5
  ) {
    leadVerdict = 'STRUCTURAL_OR_MICRO_LEAD'
    leadHeadline = `Sibling market dislocation (${((input.structuralProb - p0) * 100 >= 0 ? '+' : '')}${((input.structuralProb - p0) * 100).toFixed(1)}¢) leads thinner sub-market curve`
  } else if (Math.abs(microImpulseCents) >= 0.7 && bookTrust >= 0.5) {
    leadVerdict = 'STRUCTURAL_OR_MICRO_LEAD'
    leadHeadline = `Microstructure precursors (${microImpulseCents >= 0 ? '+' : ''}${microImpulseCents.toFixed(1)}¢) pulling short-term tick`
  } else {
    leadVerdict = 'BALANCED_DIFFUSION'
    leadHeadline = 'Market near equilibrium — next curve jump governed by discrete event branches'
  }

  // Signal-to-noise confidence in [0.15, 0.95]
  const halfConeCents = Math.max(0.8, ((pt60.hi80 - pt60.lo80) * 100) / 2)
  const snr = Math.abs(expectedMove60sCents) / halfConeCents
  const leadBonus =
    leadVerdict === 'PRE_MARKET_LEAD' ? 0.22 : leadVerdict === 'BOOK_LEADS_CAUTION' ? -0.15 : 0.05
  const confidence = clamp(0.28 + 0.45 * Math.tanh(snr) + leadBonus, 0.15, 0.95)

  return {
    domain,
    currentProb: p0,
    pred15s: pt15.mean,
    pred60s: pt60.mean,
    expectedMove60sCents,
    direction,
    confidence,
    causalAnchorProb,
    equilibriumPullStrength,
    microImpulseCents,
    leadVerdict,
    leadHeadline,
    trajectory,
    branches,
    causalParameters,
    sensitivities,
  }
}
