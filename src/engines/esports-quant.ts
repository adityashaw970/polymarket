// ============================================================================
// ESPORTS QUANT ENGINE — Adversarial Traps, Side-Switch & Event Matrix
// ============================================================================
// Pure, zero-I/O quant intelligence built for Polymarket esports & multi-market
// events:
//   1. Economy / Pistol-Eco Streak Trap (CS2 & Valorant): detects retail
//      over-extrapolation of 3-0 / 0-3 pistol+eco starts vs full-buy equilibrium.
//   2. Map Side-Bias & Half-Time Switch Edge: side-aware MR12 win prob when
//      a team finishes the weak half (e.g. T-side Nuke/Train/Split/Ascent).
//   3. Stream-Delay Snipe vs Maker Quote-Fade: distinguishes stale resting
//      asks (snipe FOK/IOC) from pulled maker quotes (post passive, don't chase).
//   4. Cross-Market Event Coupling Matrix: links Match Winner, Map 1/2/3,
//      Map Handicap (-1.5), and Total Maps (O/U 2.5) to surface the single best
//      BUY/SELL trade across all markets in the event.
// ============================================================================

import { clamp, type ExecutionDecision } from './quant-alpha'
import { estimateInPlayDelayCost, polymarketTakerFeeCents } from './fees'
import { cs2MapWinProb, type MapScoreDistribution } from './esports/cs2-model'
import { valorantMapWinProb } from './esports/valorant-model'
import {
  assessMarketLifecycle,
  extractOutcomeLine,
  parseEsportsMarketKind,
  resolveOutcomeSide,
  type MarketKind,
  type MarketKindTag,
  type MarketLifecycleState,
  type ParseConfidence,
} from './esports/market-kind'

export interface EsportsTrapSignal {
  id: 'PISTOL_ECO_TRAP' | 'SIDE_SWITCH_EDGE' | 'STALE_BOOK_SNIPE' | 'MAKERS_FADED' | 'STRUCTURAL_DISLOCATION'
  title: string
  severity: 'HIGH' | 'MEDIUM' | 'INFO'
  direction: 'BUY' | 'SELL' | 'NEUTRAL'
  edgeCents: number
  detail: string
}

const CT_DEF_BIAS: Record<string, number> = {
  nuke: 0.565,
  train: 0.555,
  split: 0.55,
  ascent: 0.54,
  ancient: 0.54,
  overpass: 0.535,
  vertigo: 0.53,
  anubis: 0.525,
  mirage: 0.52,
  inferno: 0.52,
  bind: 0.52,
  haven: 0.51,
  dust2: 0.51,
  lotus: 0.485,
  fracture: 0.49,
}

/**
 * Side-aware MR12 map probability accounting for half-time swap at round 12,
 * economy-aware round transitions, and proper game-specific OT rules
 * (CS2 MR3 OT vs Valorant win-by-2 OT).
 */
export function sideAwareMr12Prob(
  scoreA: number,
  scoreB: number,
  mapName?: string,
  teamAStartsStrongSide?: boolean | null,
  game: 'cs2' | 'valorant' = 'cs2',
): number {
  if (game === 'valorant') {
    return valorantMapWinProb(scoreA, scoreB, 'unknown', mapName ?? 'default', 1.0, {
      teamAStartsDef: teamAStartsStrongSide,
    })
  }
  return cs2MapWinProb(scoreA, scoreB, 'unknown', mapName ?? 'default', 1.0, {
    teamAStartsCT: teamAStartsStrongSide,
  })
}

export function analyzeEsportsAdversarialTraps(params: {
  game?: string
  mapName?: string
  roundScore?: [number, number] | null
  mapScore?: [number, number] | null
  bestOf?: number
  teamAStartsStrongSide?: boolean | null
  marketMidProb: number
  bestBid: number
  bestAsk: number
  exogenousProb?: number | null
  fillableAskUsd?: number
  fillableBidUsd?: number
  cancelSkew?: number
  secondsDelay?: number
  /** Empirical feed-lag verdict: suppress STALE_BOOK_SNIPE when BOOK_LEADS (our free feed is slower than Polymarket). */
  feedLagStatus?: 'FEED_LEADS' | 'SYNCED' | 'BOOK_LEADS' | 'INSUFFICIENT' | 'UNMEASURED' | string | null
  feedLagMs?: number | null
}): EsportsTrapSignal[] {
  const traps: EsportsTrapSignal[] = []
  const game = (params.game ?? '').toLowerCase()
  const isTacticalShooter = game === 'cs2' || game === 'valorant'
  const spread = Math.max(0, params.bestAsk - params.bestBid)
  const delay = estimateInPlayDelayCost({ secondsDelay: params.secondsDelay ?? 0, spread })

  if (isTacticalShooter && params.roundScore) {
    const [rA, rB] = params.roundScore
    const totalRounds = rA + rB

    const shooterGame: 'cs2' | 'valorant' = game === 'valorant' ? 'valorant' : 'cs2'

    // 1. Pistol / Eco Overreaction Trap
    if ((totalRounds >= 2 && totalRounds <= 4) || (totalRounds >= 13 && totalRounds <= 15)) {
      const econFair = sideAwareMr12Prob(rA, rB, params.mapName, params.teamAStartsStrongSide, shooterGame)
      const diffCents = (econFair - params.marketMidProb) * 100
      if (Math.abs(diffCents) >= 3.0) {
        traps.push({
          id: 'PISTOL_ECO_TRAP',
          title: 'Pistol / Anti-Eco Overreaction',
          severity: Math.abs(diffCents) >= 5 ? 'HIGH' : 'MEDIUM',
          direction: diffCents > 0 ? 'BUY' : 'SELL',
          edgeCents: diffCents,
          detail: `Score ${rA}-${rB} is early-half eco-correlated; damped fair ${(econFair * 100).toFixed(1)}% vs market ${(params.marketMidProb * 100).toFixed(1)}%`,
        })
      }
    }

    // 2. Half-Time Side Bias Edge
    const mapKey = (params.mapName ?? '').toLowerCase().trim()
    const strongRate = CT_DEF_BIAS[mapKey]
    if (strongRate && strongRate >= 0.535 && totalRounds >= 6 && totalRounds <= 13) {
      const sideFair = sideAwareMr12Prob(rA, rB, params.mapName, params.teamAStartsStrongSide, shooterGame)
      const symmetricFair = sideAwareMr12Prob(rA, rB, undefined, null, shooterGame)
      const sideBiasCents = (sideFair - symmetricFair) * 100
      if (Math.abs(sideBiasCents) >= 1.5) {
        traps.push({
          id: 'SIDE_SWITCH_EDGE',
          title: `${params.mapName} Side-Switch Bias`,
          severity: 'MEDIUM',
          direction: sideBiasCents > 0 ? 'BUY' : 'SELL',
          edgeCents: sideBiasCents,
          detail: `${params.mapName} favors CT/Def (${(strongRate * 100).toFixed(0)}%); half-switch adjusts fair value by ${sideBiasCents > 0 ? '+' : ''}${sideBiasCents.toFixed(1)}¢`,
        })
      }
    }
  }

  // 3. Stream-Delay Snipe vs Maker Quote-Fade
  // Never emit a stale-book snipe if our score feed empirically LAGS the CLOB (BOOK_LEADS / lag < -0.5s),
  // or at tactical-shooter Rd 0-0 (map break / pre-pistol where neutral model vs book is map-veto pricing, not stale rounds).
  const bookAheadOfFeed =
    params.feedLagStatus === 'BOOK_LEADS' ||
    (params.feedLagMs != null && Number.isFinite(params.feedLagMs) && params.feedLagMs < -500)
  const isPrePistolZeroZero =
    isTacticalShooter &&
    params.roundScore != null &&
    params.roundScore[0] === 0 &&
    params.roundScore[1] === 0

  if (
    params.exogenousProb != null &&
    Number.isFinite(params.exogenousProb) &&
    !bookAheadOfFeed &&
    !isPrePistolZeroZero
  ) {
    const buyEdgeCents = (params.exogenousProb - params.bestAsk) * 100
    const sellEdgeCents = (params.bestBid - params.exogenousProb) * 100

    if (buyEdgeCents >= 2.2) {
      const staleDepth = params.fillableAskUsd ?? 0
      const makersPulled = spread >= 0.06 || staleDepth < 25 || (params.cancelSkew ?? 0) > 0.35
      const blockedByDelay = !delay.canSnipeStaleBook
      traps.push({
        id: makersPulled || blockedByDelay ? 'MAKERS_FADED' : 'STALE_BOOK_SNIPE',
        title: makersPulled
          ? 'Makers Already Pulled Asks'
          : blockedByDelay
            ? 'In-Play Delay Blocks Snipe'
            : 'Stale Ask Snipe Window',
        severity: 'HIGH',
        direction: 'BUY',
        edgeCents: buyEdgeCents,
        detail: makersPulled
          ? `Live score is +${buyEdgeCents.toFixed(1)}¢ above ask, but spread is ${(spread * 100).toFixed(1)}¢ / thin ($${staleDepth.toFixed(0)}). Post passive below ${(params.exogenousProb * 100).toFixed(1)}¢ instead of chasing.`
          : blockedByDelay
            ? `Live score is +${buyEdgeCents.toFixed(1)}¢ above ask, but ${delay.secondsDelay}s in-play order delay locks takers — post passive below ${(params.exogenousProb * 100).toFixed(1)}¢ instead of FOK/IOC.`
            : `Live score implies ${(params.exogenousProb * 100).toFixed(1)}% vs stale ask ${(params.bestAsk * 100).toFixed(1)}¢ ($${staleDepth.toFixed(0)} resting) — snipe FOK/IOC before stream catches up.`,
      })
    } else if (sellEdgeCents >= 2.2) {
      const staleDepth = params.fillableBidUsd ?? 0
      const makersPulled = spread >= 0.06 || staleDepth < 25 || (params.cancelSkew ?? 0) < -0.35
      const blockedByDelay = !delay.canSnipeStaleBook
      traps.push({
        id: makersPulled || blockedByDelay ? 'MAKERS_FADED' : 'STALE_BOOK_SNIPE',
        title: makersPulled
          ? 'Makers Already Pulled Bids'
          : blockedByDelay
            ? 'In-Play Delay Blocks Snipe'
            : 'Stale Bid Dump Window',
        severity: 'HIGH',
        direction: 'SELL',
        edgeCents: -sellEdgeCents,
        detail: makersPulled
          ? `Live score is ${sellEdgeCents.toFixed(1)}¢ below bid, but bid depth is thin ($${staleDepth.toFixed(0)}). Post passive ask above ${(params.exogenousProb * 100).toFixed(1)}¢.`
          : blockedByDelay
            ? `Live score is ${sellEdgeCents.toFixed(1)}¢ below bid, but ${delay.secondsDelay}s in-play order delay locks takers — post passive ask above ${(params.exogenousProb * 100).toFixed(1)}¢.`
            : `Live score implies ${(params.exogenousProb * 100).toFixed(1)}% vs stale bid ${(params.bestBid * 100).toFixed(1)}¢ ($${staleDepth.toFixed(0)} resting) — hit bid FOK/IOC.`,
      })
    }
  }

  return traps
}

// ---------------------------------------------------------------------------
// Cross-Market Event Matrix ("Which Market in This Event to Buy/Sell")
// ---------------------------------------------------------------------------

export const DEFAULT_KIND_RELIABILITY: Record<MarketKindTag, number> = {
  MATCH_WINNER: 0.90,
  MAP_WINNER: 0.85,
  TOTAL_MAPS: 0.85,
  SERIES_HANDICAP: 0.85,
  ROUND_HANDICAP: 0.35,
  TOTAL_ROUNDS: 0.35,
  KILL_HANDICAP: 0.30,
  TOTAL_KILLS: 0.30,
  PISTOL: 0.30,
  FIRST_BLOOD: 0.25,
  OVERTIME: 0.35,
  OTHER: 0.50,
}

export type PolymarketDisplayAction = 'BUY' | 'BUY_COMPLEMENT' | 'SELL_REDUCE' | 'HOLD'

export interface EventMarketCandidate {
  marketId: string
  marketTitle: string
  question: string
  outcomeName: string
  tokenId: string
  bestBid: number
  bestAsk: number
  midpoint: number
  /** Optional sibling outcome name (e.g. "100 Thieves" or "Under 2.5") for BUY COMPLEMENT semantics. */
  complementOutcomeName?: string | null
  /** Optional Gamma structured metadata used by the typed MarketKind parser & lifecycle filter. */
  groupItemTitle?: string | null
  sportsMarketType?: string | null
  umaResolutionStatus?: string | null
  line?: number | null
  active?: boolean
  closed?: boolean
  outcomes?: string[] | null
  /** Market-specific taker fee rate in bps (e.g. 500 = 5% sports feeRate); falls back to sports default if omitted. */
  feeRateBps?: number | null
  /** Live in-play marketable order delay in seconds (reduces taker fill probability). */
  secondsDelay?: number | null
  /** Current user inventory in shares for this outcome (>0 allows SELL_REDUCE instead of BUY_COMPLEMENT). */
  heldShares?: number
  /** Market-wide structural fair value if derivable from Match/Map coupling. */
  structuralFairProb?: number | null
  structuralNote?: string
  execution: ExecutionDecision
  conviction: number
  vpin: number
}

export interface RankedEventOpportunity {
  marketId: string
  marketTitle: string
  outcomeName: string
  tokenId: string
  /** Strict parsed market classification (prevents round handicaps from matching series sweeps). */
  marketKind: MarketKind
  marketKindBadge: string
  parseConfidence: ParseConfidence
  /** Lifecycle status: ACTIVE, SETTLING (finished map / terminal boundary / UMA), RESOLVED, ILLIQUID. */
  lifecycle: MarketLifecycleState
  lifecycleReason: string | null
  /** True when model disagrees with a deep book (>15¢ vs >=$500 depth) -> blocked from TOP PICK. */
  suspect: boolean
  suspectReason: string | null
  action: ExecutionDecision['action']
  direction: 'BUY' | 'SELL' | 'HOLD'
  route: 'DIRECT' | 'COMPLEMENT'
  /** Polymarket-native action: cannot short without inventory -> SELL YES renders as BUY COMPLEMENT. */
  polymarketAction: PolymarketDisplayAction
  /** Human-facing action label (e.g. "TAKER BUY", "BUY NO", "BUY 100 Thieves", "SELL (REDUCE)"). */
  displayAction: string
  /** Execution price corresponding to `displayAction` (e.g. 1 - bestBid for BUY_COMPLEMENT). */
  displayPrice: number
  complementOutcomeName: string | null
  targetPrice: number
  fairProb: number
  netEdgeCents: number
  /** Expected value in USD at `recommendedUsd` after fees. */
  expectedValueUsd: number
  /** Estimated probability of fill accounting for taker/maker mode and in-play delay. */
  fillProb: number
  /** Calibration reliability weight [0..1] for this market kind. */
  reliability: number
  recommendedUsd: number
  fillableNearTouchUsd: number
  conviction: number
  vpin: number
  structuralNote?: string
  rationale: string
  rankScore: number
}

export interface SeriesTreeSummary {
  bestOf: number
  mapsToWin: number
  mapScore: [number, number]
  baselineMapProbTeamA: number
  activeMapProbTeamA: number
  seriesWinProbA: number
  seriesWinProbB: number
  /** Exact probability mass for each terminal series score key `"a-b"`, sums to 1.0. */
  finalScoreProbs: Record<string, number>
  /** Exact probability that total maps played exceeds `line` (e.g. 2.5, 3.5, 4.5). */
  probTotalMapsOver: (line: number) => number
  /** Exact probability that `side` covers map handicap `line` (e.g. -1.5, +1.5, -2.5). */
  probSeriesHandicap: (side: 'TEAM_A' | 'TEAM_B', line: number) => number
}

/**
 * Compute exact final-score probability distribution for a BoN series (Bo3 / Bo5)
 * starting from `(mA, mB)`, using `activeMapProb` for the live map and per-map
 * priors (or `baselineMapProb`) for all remaining undecided maps.
 */
export function computeSeriesTree(params: {
  bestOf?: number
  mapScore?: [number, number] | null
  currentMapProbTeamA?: number | null
  baselineMapProbTeamA: number
  mapPriorsTeamA?: Array<number | null | undefined> | null
}): SeriesTreeSummary {
  const bestOf = params.bestOf === 5 ? 5 : params.bestOf === 7 ? 7 : 3
  const mapsToWin = Math.ceil(bestOf / 2)
  const mA = Math.max(0, params.mapScore?.[0] ?? 0)
  const mB = Math.max(0, params.mapScore?.[1] ?? 0)
  const startPlayed = mA + mB
  const baseP = clamp(params.baselineMapProbTeamA, 0.005, 0.995)
  const activeP =
    params.currentMapProbTeamA != null && Number.isFinite(params.currentMapProbTeamA)
      ? clamp(params.currentMapProbTeamA, 0.005, 0.995)
      : clamp(params.mapPriorsTeamA?.[startPlayed] ?? baseP, 0.005, 0.995)

  const finalScoreProbs: Record<string, number> = {}

  const walk = (a: number, b: number, weight: number): void => {
    if (weight <= 0) return
    if (a >= mapsToWin || b >= mapsToWin) {
      const key = `${a}-${b}`
      finalScoreProbs[key] = (finalScoreProbs[key] ?? 0) + weight
      return
    }
    const mapIdx = a + b
    let p: number
    if (mapIdx === startPlayed && params.currentMapProbTeamA != null && Number.isFinite(params.currentMapProbTeamA)) {
      p = activeP
    } else if (params.mapPriorsTeamA?.[mapIdx] != null && Number.isFinite(params.mapPriorsTeamA[mapIdx]!)) {
      p = clamp(params.mapPriorsTeamA[mapIdx]!, 0.005, 0.995)
    } else {
      p = baseP
    }
    walk(a + 1, b, weight * p)
    walk(a, b + 1, weight * (1 - p))
  }

  walk(mA, mB, 1.0)

  let seriesWinProbA = 0
  for (const [key, prob] of Object.entries(finalScoreProbs)) {
    const [aStr] = key.split('-')
    if (Number(aStr) >= mapsToWin) seriesWinProbA += prob
  }
  seriesWinProbA = clamp(seriesWinProbA, 0, 1)

  const probTotalMapsOver = (line: number): number => {
    let acc = 0
    for (const [key, prob] of Object.entries(finalScoreProbs)) {
      const [aStr, bStr] = key.split('-')
      if (Number(aStr) + Number(bStr) > line) acc += prob
    }
    return clamp(acc, 0, 1)
  }

  const probSeriesHandicap = (side: 'TEAM_A' | 'TEAM_B', line: number): number => {
    let acc = 0
    for (const [key, prob] of Object.entries(finalScoreProbs)) {
      const [aStr, bStr] = key.split('-')
      const a = Number(aStr)
      const b = Number(bStr)
      const margin = side === 'TEAM_A' ? a - b : b - a
      if (margin + line > 0) acc += prob
    }
    return clamp(acc, 0, 1)
  }

  return {
    bestOf,
    mapsToWin,
    mapScore: [mA, mB],
    baselineMapProbTeamA: baseP,
    activeMapProbTeamA: activeP,
    seriesWinProbA,
    seriesWinProbB: 1 - seriesWinProbA,
    finalScoreProbs,
    probTotalMapsOver,
    probSeriesHandicap,
  }
}

/**
 * Invert `seriesWinProb(mA, mB, bestOf, p) = targetSeriesProb` via bisection
 * to recover the implied single-map win probability `p` from any series score
 * (fixes the old bug that assumed `pMapA = seriesProb` whenever score != 0-0).
 */
export function invertSeriesProbToMapProb(params: {
  targetSeriesProb: number
  bestOf?: number
  mapScore?: [number, number] | null
  currentMapProbTeamA?: number | null
}): number {
  const bestOf = params.bestOf === 5 ? 5 : params.bestOf === 7 ? 7 : 3
  const mapsToWin = Math.ceil(bestOf / 2)
  const mA = Math.max(0, params.mapScore?.[0] ?? 0)
  const mB = Math.max(0, params.mapScore?.[1] ?? 0)
  const target = clamp(params.targetSeriesProb, 0.01, 0.99)

  // Decider map (e.g. 1-1 in Bo3 or 2-2 in Bo5): single map prob IS the series prob
  if (mA === mapsToWin - 1 && mB === mapsToWin - 1) {
    return target
  }

  // Check if seriesWinProb is monotonic in baselineMapProbTeamA
  const evalAt = (pBase: number): number =>
    computeSeriesTree({
      bestOf,
      mapScore: [mA, mB],
      currentMapProbTeamA: params.currentMapProbTeamA,
      baselineMapProbTeamA: pBase,
    }).seriesWinProbA

  const loVal = evalAt(0.01)
  const hiVal = evalAt(0.99)
  // If target is outside reachable bounds given fixed currentMapProb, fall back to symmetric inversion
  const useCurrent = params.currentMapProbTeamA != null && target >= loVal && target <= hiVal

  let lo = 0.01
  let hi = 0.99
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) * 0.5
    const val = computeSeriesTree({
      bestOf,
      mapScore: [mA, mB],
      currentMapProbTeamA: useCurrent ? params.currentMapProbTeamA : null,
      baselineMapProbTeamA: mid,
    }).seriesWinProbA
    if (val < target) lo = mid
    else hi = mid
  }
  return (lo + hi) * 0.5
}

/** Quarter-Kelly sizing in USD capped by near-touch liquidity and maxTradeUsd. */
function structuralQuarterKellyUsd(params: {
  winProb: number
  entryPrice: number
  fillableNearTouchUsd: number
  bankrollUsd: number
  maxTradeUsd: number
}): number {
  const p = clamp(params.winProb, 0.005, 0.995)
  const c = clamp(params.entryPrice, 0.005, 0.995)
  if (p <= c) return 0
  const fullKelly = (p - c) / (1 - c)
  const qkUsd = params.bankrollUsd * fullKelly * 0.25
  const depthCap = Math.max(5, params.fillableNearTouchUsd * 0.4)
  return Math.round(clamp(qkUsd, 0, Math.min(params.maxTradeUsd, depthCap)))
}

export interface EventMatrixResult {
  bestOpportunity: RankedEventOpportunity | null
  ranked: RankedEventOpportunity[]
  /** Markets filtered out because their map finished, boundary is pinned, or UMA is settling. */
  settling: RankedEventOpportunity[]
  /** Active markets whose structural edge tripped the sanity cap (>15¢ vs deep book). */
  suspect: RankedEventOpportunity[]
  structuralDislocations: Array<{ marketTitle: string; outcomeName: string; edgeCents: number; note: string }>
  seriesTree: SeriesTreeSummary | null
}

/**
 * Derive structural fair probabilities across coupled sub-markets inside a
 * Bo3/Bo5 esports event (`Match Winner`, `Map N Winner`, `Series Handicap ±1.5`,
 * `Total Maps O/U 2.5/3.5`) using a typed MarketKind parser, lifecycle filter,
 * exact path-sum series tree, sanity cap, Polymarket complement semantics, and
 * `EV_USD * P(fill) * reliability(kind)` ranking.
 */
export function rankEventOpportunities(params: {
  candidates: EventMarketCandidate[]
  matchSeriesProbTeamA?: number | null
  currentMapProbTeamA?: number | null
  activeMapNumber?: number | null
  teamAName?: string
  teamBName?: string
  mapScore?: [number, number] | null
  bestOf?: number | null
  /** Optional per-map baseline win priors for Team A (index 0 = Map 1). */
  mapPriorsTeamA?: Array<number | null | undefined> | null
  bankrollUsd?: number
  maxTradeUsd?: number
  /** Sanity cap: |edge| above this (cents) vs >= suspectMinDepthUsd is flagged MODEL_SUSPECT. */
  suspectEdgeCapCents?: number
  suspectMinDepthUsd?: number
  /** Optional calibrated reliability overrides per MarketKindTag (0..1). */
  reliabilityByKind?: Partial<Record<MarketKindTag, number>>
  /** Optional full score distribution for the live map (prices ROUND_HANDICAP, TOTAL_ROUNDS, OVERTIME). */
  activeMapDistribution?: MapScoreDistribution | null
}): EventMatrixResult {
  const {
    candidates,
    matchSeriesProbTeamA,
    currentMapProbTeamA,
    activeMapNumber,
    teamAName,
    teamBName,
    mapScore,
    bestOf = 3,
    mapPriorsTeamA,
    bankrollUsd = 250,
    maxTradeUsd = 50,
    suspectEdgeCapCents = 15,
    suspectMinDepthUsd = 500,
    reliabilityByKind,
    activeMapDistribution,
  } = params

  const structuralDislocations: Array<{ marketTitle: string; outcomeName: string; edgeCents: number; note: string }> = []

  // Pre-parse every candidate's MarketKind once & index sibling outcome names per market
  const parsedList = candidates.map((c) => ({
    c,
    parsed: parseEsportsMarketKind({
      marketTitle: c.marketTitle,
      question: c.question,
      groupItemTitle: c.groupItemTitle,
      sportsMarketType: c.sportsMarketType,
      line: c.line,
      outcomes: c.outcomes,
    }),
  }))

  const outcomesByMarket = new Map<string, string[]>()
  for (const { c } of parsedList) {
    const arr = outcomesByMarket.get(c.marketId) ?? []
    if (!arr.includes(c.outcomeName)) arr.push(c.outcomeName)
    outcomesByMarket.set(c.marketId, arr)
  }

  // Infer anchor series prob from exogenous matchSeriesProbTeamA or the Match Winner market
  let anchorSeriesProb = matchSeriesProbTeamA ?? null
  if (anchorSeriesProb == null) {
    const matchWinner = parsedList.find(({ c, parsed }) => {
      if (parsed.kind.k !== 'MATCH_WINNER') return false
      if (c.midpoint <= 0.01 || c.midpoint >= 0.99) return false
      if (teamAName) {
        return resolveOutcomeSide({ outcomeName: c.outcomeName, teamAName, teamBName }) === 'TEAM_A'
      }
      return true
    })
    if (matchWinner) {
      anchorSeriesProb = matchWinner.c.midpoint
    }
  }

  // Build exact series tree when we have either an anchor series prob or live map prob
  let seriesTree: SeriesTreeSummary | null = null
  if (anchorSeriesProb != null || currentMapProbTeamA != null) {
    const baselineMapProbTeamA =
      anchorSeriesProb != null
        ? invertSeriesProbToMapProb({
            targetSeriesProb: anchorSeriesProb,
            bestOf: bestOf ?? 3,
            mapScore,
            currentMapProbTeamA,
          })
        : clamp(currentMapProbTeamA ?? 0.5, 0.05, 0.95)

    seriesTree = computeSeriesTree({
      bestOf: bestOf ?? 3,
      mapScore,
      currentMapProbTeamA,
      baselineMapProbTeamA,
      mapPriorsTeamA,
    })
  }

  const allEvaluated: RankedEventOpportunity[] = parsedList.map(({ c, parsed }) => {
    const { kind } = parsed
    const lifecycle = assessMarketLifecycle({
      kind,
      active: c.active ?? true,
      closed: c.closed ?? false,
      umaResolutionStatus: c.umaResolutionStatus,
      bestBid: c.bestBid,
      bestAsk: c.bestAsk,
      midpoint: c.midpoint,
      activeMapNumber,
      mapScore,
      bestOf,
    })

    const reliability = clamp(
      reliabilityByKind?.[kind.k] ?? DEFAULT_KIND_RELIABILITY[kind.k] ?? 0.5,
      0.05,
      1.0,
    )

    // Determine complement outcome name if binary market
    const marketOutcomes = c.outcomes && c.outcomes.length >= 2 ? c.outcomes : (outcomesByMarket.get(c.marketId) ?? [])
    const complementOutcomeName =
      c.complementOutcomeName ??
      marketOutcomes.find((o) => o.toLowerCase() !== c.outcomeName.toLowerCase()) ??
      null

    // Non-active markets (SETTLING, RESOLVED, ILLIQUID) never get structural trades or actionable status
    if (lifecycle.state !== 'ACTIVE') {
      return {
        marketId: c.marketId,
        marketTitle: c.marketTitle,
        outcomeName: c.outcomeName,
        tokenId: c.tokenId,
        marketKind: kind,
        marketKindBadge: parsed.badge,
        parseConfidence: parsed.confidence,
        lifecycle: lifecycle.state,
        lifecycleReason: lifecycle.reason,
        suspect: false,
        suspectReason: null,
        action: 'NO_TRADE',
        direction: 'HOLD',
        route: 'DIRECT',
        polymarketAction: 'HOLD',
        displayAction: lifecycle.state,
        displayPrice: c.midpoint,
        complementOutcomeName,
        targetPrice: c.midpoint,
        fairProb: c.midpoint,
        netEdgeCents: 0,
        expectedValueUsd: 0,
        fillProb: 0,
        reliability,
        recommendedUsd: 0,
        fillableNearTouchUsd: c.execution.fillableNearTouchUsd,
        conviction: 0,
        vpin: c.vpin,
        structuralNote: undefined,
        rationale: lifecycle.reason ?? lifecycle.state,
        rankScore: 0,
      }
    }

    // ── Derive structural fair ONLY for kinds with exact analytical coupling ──
    let structuralFair: number | null = c.structuralFairProb ?? null
    let structuralNote: string | undefined = c.structuralNote

    const side = resolveOutcomeSide({
      outcomeName: c.outcomeName,
      teamAName,
      teamBName,
    })

    if (structuralFair == null && seriesTree != null) {
      if (
        kind.k === 'MAP_WINNER' &&
        currentMapProbTeamA != null &&
        activeMapNumber != null &&
        kind.map === activeMapNumber &&
        (side === 'TEAM_A' || side === 'TEAM_B')
      ) {
        structuralFair = side === 'TEAM_A' ? currentMapProbTeamA : 1 - currentMapProbTeamA
        structuralNote = `Live Map ${activeMapNumber} model implies ${(structuralFair * 100).toFixed(1)}%`
      } else if (kind.k === 'TOTAL_MAPS') {
        const probOver = seriesTree.probTotalMapsOver(kind.line)
        if (side === 'OVER' || side === 'YES') {
          structuralFair = probOver
          structuralNote = `Bo${seriesTree.bestOf} tree implies ${(structuralFair * 100).toFixed(1)}% (vs mkt ${(c.midpoint * 100).toFixed(1)}%)`
        } else if (side === 'UNDER' || side === 'NO') {
          structuralFair = 1 - probOver
          structuralNote = `Bo${seriesTree.bestOf} tree implies ${(structuralFair * 100).toFixed(1)}% (vs mkt ${(c.midpoint * 100).toFixed(1)}%)`
        }
      } else if (kind.k === 'SERIES_HANDICAP' && (side === 'TEAM_A' || side === 'TEAM_B')) {
        // Resolve the exact signed line for THIS outcome token
        const outcomeExplicitLine = extractOutcomeLine(c.outcomeName)
        let effectiveLine: number | null = outcomeExplicitLine
        if (effectiveLine == null) {
          if (kind.team) {
            const kindTeamSide = resolveOutcomeSide({
              outcomeName: kind.team,
              teamAName,
              teamBName,
            })
            if (kindTeamSide === side) {
              effectiveLine = kind.line
            } else if (kindTeamSide === 'TEAM_A' || kindTeamSide === 'TEAM_B') {
              effectiveLine = -kind.line
            }
          } else if (side === 'TEAM_A') {
            effectiveLine = kind.line
          }
        }
        if (effectiveLine != null && (Math.abs(effectiveLine) === 1.5 || Math.abs(effectiveLine) === 2.5)) {
          structuralFair = seriesTree.probSeriesHandicap(side, effectiveLine)
          const lineLabel = `${effectiveLine > 0 ? '+' : ''}${effectiveLine}`
          structuralNote = `Bo${seriesTree.bestOf} series tree (${lineLabel} maps) implies ${(structuralFair * 100).toFixed(1)}%`
        }
      }
    }

    // Derive exact round-level derivative fair values ONLY when `activeMapDistribution` is supplied for the live map
    if (structuralFair == null && activeMapDistribution != null) {
      const kindMap = 'map' in kind ? kind.map : null
      const targetsActiveMap =
        kindMap == null ? (bestOf === 1 || activeMapNumber == null) : activeMapNumber != null && kindMap === activeMapNumber

      if (targetsActiveMap) {
        if (kind.k === 'OVERTIME') {
          if (side === 'YES' || side === 'OVER') {
            structuralFair = activeMapDistribution.probOvertime
          } else if (side === 'NO' || side === 'UNDER') {
            structuralFair = 1 - activeMapDistribution.probOvertime
          }
          if (structuralFair != null) {
            structuralNote = `Live Map ${activeMapNumber ?? 1} DP implies ${(structuralFair * 100).toFixed(1)}% OT`
          }
        } else if (kind.k === 'TOTAL_ROUNDS') {
          const pOver = activeMapDistribution.probTotalRoundsOver(kind.line)
          if (side === 'OVER' || side === 'YES') {
            structuralFair = pOver
          } else if (side === 'UNDER' || side === 'NO') {
            structuralFair = 1 - pOver
          }
          if (structuralFair != null) {
            structuralNote = `Live Map ${activeMapNumber ?? 1} DP implies ${(structuralFair * 100).toFixed(1)}% (O/U ${kind.line} rds)`
          }
        } else if (kind.k === 'ROUND_HANDICAP' && (side === 'TEAM_A' || side === 'TEAM_B')) {
          const outcomeExplicitLine = extractOutcomeLine(c.outcomeName)
          let effectiveLine: number | null = outcomeExplicitLine
          if (effectiveLine == null) {
            if (kind.team) {
              const kindTeamSide = resolveOutcomeSide({
                outcomeName: kind.team,
                teamAName,
                teamBName,
              })
              if (kindTeamSide === side) effectiveLine = kind.line
              else if (kindTeamSide === 'TEAM_A' || kindTeamSide === 'TEAM_B') effectiveLine = -kind.line
            } else if (side === 'TEAM_A') {
              effectiveLine = kind.line
            }
          }
          if (effectiveLine != null) {
            structuralFair = activeMapDistribution.probRoundHandicap(side, effectiveLine)
            const lineLabel = `${effectiveLine > 0 ? '+' : ''}${effectiveLine}`
            structuralNote = `Live Map ${activeMapNumber ?? 1} DP (${lineLabel} rds) implies ${(structuralFair * 100).toFixed(1)}%`
          }
        }
      }
    }

    // ── Sanity Cap: flag extreme disagreement against a deep resting book ────
    let suspect = false
    let suspectReason: string | null = null
    const touchDepth = c.execution.fillableNearTouchUsd

    if (structuralFair != null) {
      const midDisagreementCents = Math.abs(structuralFair - c.midpoint) * 100
      if (midDisagreementCents > suspectEdgeCapCents && touchDepth >= suspectMinDepthUsd) {
        suspect = true
        suspectReason = `MODEL SUSPECT: fair ${(structuralFair * 100).toFixed(1)}% vs deep book ${(c.midpoint * 100).toFixed(1)}¢ ($${touchDepth.toFixed(0)} at touch, Δ${midDisagreementCents.toFixed(1)}¢ > ${suspectEdgeCapCents}¢ cap)`
      }
    }

    let netEdgeCents = c.execution.netEdgeCents
    let fairProb = c.execution.fairProb
    let direction = c.execution.direction
    let action = c.execution.action
    let targetPrice = c.execution.targetPrice
    let rationale = c.execution.rationale
    let recommendedUsd = c.execution.recommendedUsd

    const spread = Math.max(0, c.bestAsk - c.bestBid)
    const delayInfo = estimateInPlayDelayCost({
      secondsDelay: c.secondsDelay ?? 0,
      spread,
      toxicity: c.vpin,
    })

    if (suspect) {
      netEdgeCents = 0
      fairProb = structuralFair ?? c.midpoint
      direction = 'HOLD'
      action = 'NO_TRADE'
      targetPrice = c.midpoint
      recommendedUsd = 0
      rationale = suspectReason!
    } else if (structuralFair != null) {
      const feeBps = c.feeRateBps ?? 300
      const buyFee = polymarketTakerFeeCents(c.bestAsk, feeBps)
      const sellFee = polymarketTakerFeeCents(c.bestBid, feeBps)
      const structBuyEdge = (structuralFair - c.bestAsk) * 100 - buyFee - delayInfo.delayCostCents - 0.25
      const structSellEdge = (c.bestBid - structuralFair) * 100 - sellFee - delayInfo.delayCostCents - 0.25

      if (structBuyEdge >= 2.5 && structBuyEdge > netEdgeCents) {
        netEdgeCents = structBuyEdge
        fairProb = structuralFair
        direction = 'BUY'
        action = 'TAKER_BUY'
        targetPrice = c.bestAsk
        recommendedUsd = structuralQuarterKellyUsd({
          winProb: structuralFair,
          entryPrice: c.bestAsk,
          fillableNearTouchUsd: touchDepth,
          bankrollUsd,
          maxTradeUsd,
        })
        rationale = structuralNote || rationale
        structuralDislocations.push({
          marketTitle: c.marketTitle,
          outcomeName: c.outcomeName,
          edgeCents: structBuyEdge,
          note: structuralNote || '',
        })
      } else if (structSellEdge >= 2.5 && structSellEdge > netEdgeCents) {
        netEdgeCents = structSellEdge
        fairProb = structuralFair
        direction = 'SELL'
        action = 'TAKER_SELL'
        targetPrice = c.bestBid
        recommendedUsd = structuralQuarterKellyUsd({
          winProb: 1 - structuralFair,
          entryPrice: 1 - c.bestBid,
          fillableNearTouchUsd: touchDepth,
          bankrollUsd,
          maxTradeUsd,
        })
        rationale = structuralNote || rationale
        structuralDislocations.push({
          marketTitle: c.marketTitle,
          outcomeName: c.outcomeName,
          edgeCents: -structSellEdge,
          note: structuralNote || '',
        })
      }
    }

    // Also apply sanity cap to non-structural execution decisions if an upstream fair exploded
    if (!suspect && action !== 'NO_TRADE') {
      const execMidDisagreement = Math.abs(fairProb - c.midpoint) * 100
      if (execMidDisagreement > suspectEdgeCapCents && touchDepth >= suspectMinDepthUsd) {
        suspect = true
        suspectReason = `MODEL SUSPECT: fair ${(fairProb * 100).toFixed(1)}% vs deep book ${(c.midpoint * 100).toFixed(1)}¢ ($${touchDepth.toFixed(0)} at touch)`
        action = 'NO_TRADE'
        direction = 'HOLD'
        netEdgeCents = 0
        recommendedUsd = 0
        rationale = suspectReason
      }
    }

    // ── Polymarket Execution Semantics (No naked shorting -> BUY COMPLEMENT) ─
    let polymarketAction: PolymarketDisplayAction = 'HOLD'
    let displayAction = 'NO TRADE'
    let displayPrice = targetPrice
    let route: 'DIRECT' | 'COMPLEMENT' = c.execution.route

    if (action !== 'NO_TRADE') {
      const isMaker = action === 'MAKER_BUY' || action === 'MAKER_SELL'
      if (direction === 'BUY') {
        polymarketAction = 'BUY'
        displayAction = isMaker ? 'MAKER BUY' : 'TAKER BUY'
        displayPrice = targetPrice
      } else if (direction === 'SELL') {
        if ((c.heldShares ?? 0) > 0) {
          polymarketAction = 'SELL_REDUCE'
          displayAction = isMaker ? 'MAKER SELL (REDUCE)' : 'SELL (REDUCE)'
          displayPrice = targetPrice
        } else {
          polymarketAction = 'BUY_COMPLEMENT'
          route = 'COMPLEMENT'
          displayPrice = clamp(1 - targetPrice, 0.001, 0.999)
          const compLabel = complementOutcomeName ? complementOutcomeName : 'NO'
          displayAction = isMaker ? `MAKER BUY ${compLabel}` : `BUY ${compLabel}`
        }
      }
    } else if (suspect) {
      displayAction = 'MODEL SUSPECT'
    }

    // ── Institutional Ranking: EV_USD * P(fill) * reliability(kind) ──────────
    const isTaker = action === 'TAKER_BUY' || action === 'TAKER_SELL'
    const isMaker = action === 'MAKER_BUY' || action === 'MAKER_SELL'
    const fillProb =
      action === 'NO_TRADE'
        ? 0
        : isTaker
          ? delayInfo.takerFillProb
          : isMaker
            ? 0.45
            : 0

    const execPrice = clamp(displayPrice, 0.01, 0.99)
    const expectedValueUsd =
      action !== 'NO_TRADE' && recommendedUsd > 0 && netEdgeCents > 0
        ? (netEdgeCents / 100) * (recommendedUsd / execPrice)
        : 0

    // Primary sort key = EV_USD * P(fill) * reliability; small secondary key for non-actionable rows
    const rankScore =
      action !== 'NO_TRADE' && expectedValueUsd > 0
        ? 1000 + expectedValueUsd * fillProb * reliability * 100
        : suspect
          ? -100
          : Math.max(-50, netEdgeCents) * reliability

    return {
      marketId: c.marketId,
      marketTitle: c.marketTitle,
      outcomeName: c.outcomeName,
      tokenId: c.tokenId,
      marketKind: kind,
      marketKindBadge: parsed.badge,
      parseConfidence: parsed.confidence,
      lifecycle: lifecycle.state,
      lifecycleReason: lifecycle.reason,
      suspect,
      suspectReason,
      action,
      direction,
      route,
      polymarketAction,
      displayAction,
      displayPrice,
      complementOutcomeName,
      targetPrice,
      fairProb,
      netEdgeCents,
      expectedValueUsd,
      fillProb,
      reliability,
      recommendedUsd,
      fillableNearTouchUsd: touchDepth,
      conviction: c.conviction,
      vpin: c.vpin,
      structuralNote,
      rationale,
      rankScore,
    }
  })

  const settling = allEvaluated.filter((r) => r.lifecycle !== 'ACTIVE')
  const activeOnly = allEvaluated.filter((r) => r.lifecycle === 'ACTIVE')
  const suspectList = activeOnly.filter((r) => r.suspect)

  activeOnly.sort((a, b) => b.rankScore - a.rankScore)
  const bestOpportunity =
    activeOnly.find(
      (r) =>
        r.lifecycle === 'ACTIVE' &&
        !r.suspect &&
        r.action !== 'NO_TRADE' &&
        r.netEdgeCents >= 1.0 &&
        r.recommendedUsd > 0,
    ) ?? null

  return {
    bestOpportunity,
    ranked: activeOnly,
    settling,
    suspect: suspectList,
    structuralDislocations,
    seriesTree,
  }
}

// ---------------------------------------------------------------------------
// Institutional Event-Level Book Imbalance & Whale/Split-Cluster Intelligence
// ---------------------------------------------------------------------------
// Replaces naive arithmetic averaging of YES+NO tokens (which always cancels to
// ~0% across binary pairs) with liquidity-weighted, spoof-filtered primary-leg
// directional pressure and real whale/meta-order USD flow across the event.

export interface EventTokenIntelInput {
  marketId: string
  marketTitle: string
  outcomeIndex: number
  outcomeName: string
  bestBid: number
  bestAsk: number
  realBidDepthUsd: number
  realAskDepthUsd: number
  weightedImbalance: number
  ofiScore: number
  bidSpoofScore: number
  askSpoofScore: number
  whaleNetUsd: number
  whaleTotalUsd: number
  clusterCount: number
  outlierCount: number
  vpin: number
}

export interface EventIntelSummary {
  /** Liquidity-weighted, spoof-discounted directional book skew across active primary legs [-1, +1]. */
  smartImbalance: number
  /** Confidence-weighted OFI across active primary legs [-1, +1]. */
  eventOfi: number
  /** Market & outcome showing the cleanest, strongest real book imbalance. */
  strongestSkew: {
    marketId: string
    marketTitle: string
    outcomeName: string
    imbalance: number
    ofi: number
    realDepthUsd: number
  } | null
  /** Best complete-set YES+NO ask underround arb across binary markets in this event (cents), or null. */
  completeSetArb: {
    marketId: string
    marketTitle: string
    underroundCents: number
    yesAsk: number
    noAsk: number
  } | null
  /** Number of active markets with active flash-wall spoofs. */
  activeSpoofMarkets: number
  /** Total real liquidity across active primary legs (USD). */
  totalRealDepthUsd: number
  /** Total whale + split-cluster notional across all active markets (USD). */
  totalWhaleClusterUsd: number
  /** Net signed whale + split-cluster flow favoring the dominant side (USD). */
  netWhaleClusterUsd: number
  clusterCount: number
  outlierCount: number
  dominantWhaleDirection: 'BUY' | 'SELL' | 'MIXED' | 'QUIET'
  dominantWhaleTarget: {
    marketId: string
    marketTitle: string
    outcomeName: string
    netUsd: number
  } | null
  whaleBookAlignment: 'CONFIRMING' | 'ABSORBING' | 'DIVERGENT' | 'QUIET'
}

export function computeEventIntel(tokens: EventTokenIntelInput[]): EventIntelSummary {
  if (tokens.length === 0) {
    return {
      smartImbalance: 0,
      eventOfi: 0,
      strongestSkew: null,
      completeSetArb: null,
      activeSpoofMarkets: 0,
      totalRealDepthUsd: 0,
      totalWhaleClusterUsd: 0,
      netWhaleClusterUsd: 0,
      clusterCount: 0,
      outlierCount: 0,
      dominantWhaleDirection: 'QUIET',
      dominantWhaleTarget: null,
      whaleBookAlignment: 'QUIET',
    }
  }

  // Group by marketId so binary YES/NO pairs don't cancel each other out
  const byMarket = new Map<string, EventTokenIntelInput[]>()
  for (const t of tokens) {
    const arr = byMarket.get(t.marketId) ?? []
    arr.push(t)
    byMarket.set(t.marketId, arr)
  }

  let imbWeightedSum = 0
  let ofiWeightedSum = 0
  let weightSum = 0
  let totalRealDepthUsd = 0
  let activeSpoofMarkets = 0

  let strongestSkew: EventIntelSummary['strongestSkew'] = null
  let strongestAbsScore = 0

  let completeSetArb: EventIntelSummary['completeSetArb'] = null

  let totalWhaleClusterUsd = 0
  let netWhaleClusterUsd = 0
  let clusterCount = 0
  let outlierCount = 0
  let dominantWhaleTarget: EventIntelSummary['dominantWhaleTarget'] = null
  let maxWhaleAbs = 0

  for (const [marketId, mTokens] of byMarket.entries()) {
    // Check binary complete-set arbitrage: bestAsk(A) + bestAsk(B) < $1.00
    if (mTokens.length === 2) {
      const a0 = mTokens[0].bestAsk
      const a1 = mTokens[1].bestAsk
      if (a0 > 0 && a0 < 1 && a1 > 0 && a1 < 1) {
        const underroundCents = (1 - (a0 + a1)) * 100
        if (underroundCents >= 0.4 && (!completeSetArb || underroundCents > completeSetArb.underroundCents)) {
          completeSetArb = {
            marketId,
            marketTitle: mTokens[0].marketTitle,
            underroundCents,
            yesAsk: a0,
            noAsk: a1,
          }
        }
      }
    }

    // Use primary outcome (index 0) per market to avoid binary cancellation
    const primary = mTokens.find((t) => t.outcomeIndex === 0) ?? mTokens[0]
    const depthUsd = Math.max(0, primary.realBidDepthUsd + primary.realAskDepthUsd)
    totalRealDepthUsd += depthUsd

    const maxSpoof = Math.max(primary.bidSpoofScore, primary.askSpoofScore)
    if (maxSpoof >= 0.45) activeSpoofMarkets++

    const spoofDiscount =
      primary.weightedImbalance > 0
        ? 1 - primary.bidSpoofScore * 0.75
        : 1 - primary.askSpoofScore * 0.75
    const cleanImb = clamp(primary.weightedImbalance * spoofDiscount, -1, 1)
    const cleanOfi = clamp(primary.ofiScore * spoofDiscount, -1, 1)

    const w = Math.sqrt(Math.max(10, depthUsd))
    imbWeightedSum += cleanImb * w
    ofiWeightedSum += cleanOfi * w
    weightSum += w

    const strength = Math.abs(0.6 * cleanImb + 0.4 * cleanOfi)
    if (depthUsd >= 25 && strength > strongestAbsScore) {
      strongestAbsScore = strength
      strongestSkew = {
        marketId,
        marketTitle: primary.marketTitle,
        outcomeName: primary.outcomeName,
        imbalance: cleanImb,
        ofi: cleanOfi,
        realDepthUsd: depthUsd,
      }
    }

    // Whale / split-cluster flow: pick the more active leg per market to avoid double-counting complement fills
    const whaleLeg = [...mTokens].sort((a, b) => b.whaleTotalUsd - a.whaleTotalUsd)[0]
    if (whaleLeg && whaleLeg.whaleTotalUsd > 0) {
      totalWhaleClusterUsd += whaleLeg.whaleTotalUsd
      // Normalize sign to primary outcome orientation when binary
      const signFlip = mTokens.length === 2 && whaleLeg.outcomeIndex === 1 ? -1 : 1
      netWhaleClusterUsd += whaleLeg.whaleNetUsd * signFlip
      clusterCount += whaleLeg.clusterCount
      outlierCount += whaleLeg.outlierCount

      if (Math.abs(whaleLeg.whaleNetUsd) > maxWhaleAbs) {
        maxWhaleAbs = Math.abs(whaleLeg.whaleNetUsd)
        dominantWhaleTarget = {
          marketId,
          marketTitle: whaleLeg.marketTitle,
          outcomeName: whaleLeg.outcomeName,
          netUsd: whaleLeg.whaleNetUsd,
        }
      }
    }
  }

  const smartImbalance = weightSum > 0 ? clamp(imbWeightedSum / weightSum, -1, 1) : 0
  const eventOfi = weightSum > 0 ? clamp(ofiWeightedSum / weightSum, -1, 1) : 0

  let dominantWhaleDirection: EventIntelSummary['dominantWhaleDirection'] = 'QUIET'
  if (totalWhaleClusterUsd >= 100) {
    const netRatio = Math.abs(netWhaleClusterUsd) / totalWhaleClusterUsd
    if (netRatio < 0.2) dominantWhaleDirection = 'MIXED'
    else dominantWhaleDirection = netWhaleClusterUsd > 0 ? 'BUY' : 'SELL'
  }

  let whaleBookAlignment: EventIntelSummary['whaleBookAlignment'] = 'QUIET'
  if (dominantWhaleDirection === 'BUY' || dominantWhaleDirection === 'SELL') {
    const wSign = netWhaleClusterUsd > 0 ? 1 : -1
    const bSign = smartImbalance > 0.08 ? 1 : smartImbalance < -0.08 ? -1 : 0
    if (bSign === 0) whaleBookAlignment = 'ABSORBING'
    else if (wSign === bSign) whaleBookAlignment = 'CONFIRMING'
    else whaleBookAlignment = 'DIVERGENT'
  } else if (dominantWhaleDirection === 'MIXED') {
    whaleBookAlignment = 'DIVERGENT'
  }

  return {
    smartImbalance,
    eventOfi,
    strongestSkew,
    completeSetArb,
    activeSpoofMarkets,
    totalRealDepthUsd,
    totalWhaleClusterUsd,
    netWhaleClusterUsd,
    clusterCount,
    outlierCount,
    dominantWhaleDirection,
    dominantWhaleTarget,
    whaleBookAlignment,
  }
}
