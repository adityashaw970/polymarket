// ============================================================================
// CS2 MR12 + MR3 OVERTIME + ECONOMY DP ENGINE
// ============================================================================
// Fixes every flaw in the legacy naive binomial model:
//   1. Side-switch bug: sides flip at round 12 and stay flipped for ALL rounds
//      12..23 (plus MR3 3-round side switches in overtime), rather than reverting
//      after round 12.
//   2. MR3 Overtime rules: 13-12 is NEVER a win in CS2. At 12-12, teams play MR3
//      OT (first to 4 of 6 rounds = 16-x; if 15-15, repeat to 19-x, 22-x...).
//      Solved with exact closed-form absorption P_win / (P_win + P_lose).
//   3. Economy-aware round DP: tracks PISTOL -> ANTI-ECO -> FORCE -> FULL BUY
//      transitions (and loss-bonus recovery), plus live buy/equipment/man-count/
//      bomb-plant state when provided.
//   4. Full score distribution (`finalScoreProbs`), `probRoundHandicap`, and
//      `probTotalRoundsOver` for coupled sub-markets.
// ============================================================================

export const CS2_CT_WIN_RATE: Record<string, number> = {
  nuke: 0.565,
  train: 0.555,
  ancient: 0.54,
  overpass: 0.535,
  anubis: 0.53,
  vertigo: 0.53,
  mirage: 0.52,
  inferno: 0.52,
  dust2: 0.51,
  default: 0.52,
}

export type Cs2BuyTier = 'PISTOL' | 'ECO' | 'FORCE' | 'FULL'

/** 0 = broken/eco, 1 = force/low, 2 = healthy/full buy */
export type Cs2EconTier = 0 | 1 | 2

export interface Cs2LiveEconomy {
  buyTierA?: Cs2BuyTier
  buyTierB?: Cs2BuyTier
  moneyA?: number
  moneyB?: number
  equipA?: number
  equipB?: number
  lossBonusA?: number
  lossBonusB?: number
}

export interface Cs2LiveRoundState {
  aliveA?: number
  aliveB?: number
  bombPlanted?: boolean
  bombTimeSec?: number
  roundTimeSec?: number
}

export interface MapScoreDistribution {
  game: 'cs2' | 'valorant'
  winProbTeamA: number
  probOvertime: number
  /** Terminal score mass `"a-b"` (sums to 1.0). */
  finalScoreProbs: Record<string, number>
  expectedTotalRounds: number
  expectedMarginTeamA: number
  /** Exact probability that `side` covers round handicap `line` (e.g. -3.5, +3.5). */
  probRoundHandicap: (side: 'TEAM_A' | 'TEAM_B', line: number) => number
  /** Exact probability that total map rounds exceed `line` (e.g. 20.5, 21.5). */
  probTotalRoundsOver: (line: number) => number
}

export interface Cs2ModelInput {
  scoreA: number
  scoreB: number
  mapName?: string
  /** Current side of Team A at `(scoreA, scoreB)`. */
  teamACurrentSide?: 'CT' | 'T' | 'unknown'
  /** Explicit starting side in round 1 (overrides `teamACurrentSide` inference if provided). */
  teamAStartsCT?: boolean | null
  /** Pre-match team strength odds ratio (>1 favors Team A, 1.0 = equal). */
  strengthRatio?: number
  /** Optional pre-match single-map prior for Team A in (0, 1); calibrates strengthRatio if strengthRatio omitted. */
  mapPriorTeamA?: number | null
  economy?: Cs2LiveEconomy | null
  liveRound?: Cs2LiveRoundState | null
  /** Defaults to true. */
  useEconomyModel?: boolean
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function logit(p: number): number {
  const c = clamp(p, 0.005, 0.995)
  return Math.log(c / (1 - c))
}

function invLogit(x: number): number {
  const cx = clamp(x, -10, 10)
  return 1 / (1 + Math.exp(-cx))
}

export function getCs2CtRate(mapName?: string): number {
  if (!mapName) return CS2_CT_WIN_RATE.default
  const key = mapName.toLowerCase().trim()
  return CS2_CT_WIN_RATE[key] ?? CS2_CT_WIN_RATE.default
}

/**
 * Exact CS2 MR12 + MR3 OT terminal check.
 * Returns `1` if Team A has won, `0` if Team B has won, or `null` if still live.
 *
 * Regulation: 13-0 .. 13-11 wins.
 * OT block k (k = 0, 1, ...): base = 12 + 3*k, target = base + 4 (16, 19, 22...).
 */
export function checkCs2Terminal(a: number, b: number): 1 | 0 | null {
  if (a < 0 || b < 0) return null
  if (a < 12 || b < 12) {
    if (a >= 13 && b <= 11) return 1
    if (b >= 13 && a <= 11) return 0
    return null
  }
  // Both >= 12 -> MR3 Overtime
  const k = Math.floor(Math.min(a - 12, b - 12) / 3)
  const base = 12 + 3 * k
  const target = base + 4
  if (a >= target && b <= base + 2) return 1
  if (b >= target && a <= base + 2) return 0
  return null
}

/**
 * Determine whether Team A started Round 1 on CT (`true`), T (`false`), or unknown (`null`).
 */
export function resolveCs2TeamAStartsCT(
  scoreA: number,
  scoreB: number,
  teamACurrentSide?: 'CT' | 'T' | 'unknown',
  teamAStartsCT?: boolean | null,
): boolean | null {
  if (teamAStartsCT === true || teamAStartsCT === false) return teamAStartsCT
  if (teamACurrentSide !== 'CT' && teamACurrentSide !== 'T') return null

  const currentIsCT = teamACurrentSide === 'CT'
  const total = Math.max(0, scoreA + scoreB)

  if (total < 12) return currentIsCT
  if (total < 24) return !currentIsCT

  // In CS2 MR3 OT: rounds 24..26 keep 2nd-half sides (!startsCT), rounds 27..29 flip (startsCT), etc.
  const otBlockHalf = Math.floor((total - 24) / 3)
  const onSecondHalfSide = otBlockHalf % 2 === 0
  return onSecondHalfSide ? !currentIsCT : currentIsCT
}

/** Whether Team A is on CT for round number `total = a + b` given `startsCT`. */
function isTeamAOnCTAtRound(total: number, startsCT: boolean | null): boolean | null {
  if (startsCT === null) return null
  if (total < 12) return startsCT
  if (total < 24) return !startsCT
  const otBlockHalf = Math.floor((total - 24) / 3)
  return otBlockHalf % 2 === 0 ? !startsCT : startsCT
}

function tierValue(t: Cs2BuyTier): number {
  switch (t) {
    case 'ECO':
      return 0
    case 'FORCE':
      return 1
    case 'PISTOL':
      return 1
    case 'FULL':
      return 2
  }
}

/**
 * Compute single-round win probability for Team A given side, map CT rate,
 * team strength ratio, buy-tier matchup, and optional live intra-round state.
 */
export function cs2RoundWinProb(params: {
  aOnCT: boolean | null
  ctRate: number
  strengthRatio: number
  buyA: Cs2BuyTier
  buyB: Cs2BuyTier
  liveRound?: Cs2LiveRoundState | null
}): number {
  const { aOnCT, ctRate, strengthRatio, buyA, buyB, liveRound } = params
  const sideBase = aOnCT === true ? ctRate : aOnCT === false ? 1 - ctRate : 0.5
  const srLogit = Math.log(clamp(strengthRatio, 0.25, 4.0))

  let roundLogit: number
  if (buyA === 'PISTOL' && buyB === 'PISTOL') {
    // Pistol rounds dampen map side bias and depend more loosely on rifle Elo
    roundLogit = 0.5 * logit(sideBase) + 0.85 * srLogit
  } else {
    const buyDiff = tierValue(buyA) - tierValue(buyB)
    roundLogit = logit(sideBase) + srLogit + buyDiff * 1.05
  }

  if (liveRound) {
    if (
      typeof liveRound.aliveA === 'number' &&
      typeof liveRound.aliveB === 'number' &&
      Number.isFinite(liveRound.aliveA) &&
      Number.isFinite(liveRound.aliveB)
    ) {
      const aliveDiff = clamp(liveRound.aliveA, 0, 5) - clamp(liveRound.aliveB, 0, 5)
      roundLogit += aliveDiff * 0.82
    }
    if (liveRound.bombPlanted) {
      // Bomb plant favors T-side (~+0.65 logit)
      if (aOnCT === true) roundLogit -= 0.65
      else if (aOnCT === false) roundLogit += 0.65
    }
  }

  return clamp(invLogit(roundLogit), 0.02, 0.98)
}

function econToBuyTier(roundTotal: number, econ: Cs2EconTier): Cs2BuyTier {
  if (roundTotal === 0 || roundTotal === 12) return 'PISTOL'
  if (econ === 0) return 'ECO'
  if (econ === 1) return 'FORCE'
  return 'FULL'
}

/**
 * CS2 MR12 economy state transition after a round at `total = a + b` resolves.
 * Next round will be `total + 1`.
 */
function nextEconAfterRound(
  winnerEcon: Cs2EconTier,
  loserEcon: Cs2EconTier,
  totalJustPlayed: number,
): [Cs2EconTier, Cs2EconTier] {
  const nextTotal = totalJustPlayed + 1
  if (nextTotal === 12) {
    // Halftime reset (both start fresh pistol)
    return [1, 1]
  }
  if (totalJustPlayed === 0 || totalJustPlayed === 12) {
    // Pistol round winner gets full/SMG vs loser eco in anti-eco round
    return [2, 0]
  }
  const nextWinner: Cs2EconTier = 2
  const nextLoser: Cs2EconTier = loserEcon === 2 ? 1 : loserEcon === 1 ? 0 : 2
  void winnerEcon
  return [nextWinner, nextLoser]
}

function buyTierFromLiveMoney(money?: number, equip?: number): Cs2EconTier | null {
  if (typeof equip === 'number' && Number.isFinite(equip)) {
    if (equip >= 18_000) return 2
    if (equip >= 9_500) return 1
    return 0
  }
  if (typeof money === 'number' && Number.isFinite(money)) {
    if (money >= 3_900) return 2
    if (money >= 2_100) return 1
    return 0
  }
  return null
}

function inferInitialEcon(
  scoreA: number,
  scoreB: number,
  economy?: Cs2LiveEconomy | null,
): { econA: Cs2EconTier; econB: Cs2EconTier; firstBuyA?: Cs2BuyTier; firstBuyB?: Cs2BuyTier } {
  const total = scoreA + scoreB
  const tierToEcon = (b?: Cs2BuyTier): Cs2EconTier | null =>
    b === 'FULL' ? 2 : b === 'FORCE' || b === 'PISTOL' ? 1 : b === 'ECO' ? 0 : null

  const eAFromTier = tierToEcon(economy?.buyTierA) ?? buyTierFromLiveMoney(economy?.moneyA, economy?.equipA)
  const eBFromTier = tierToEcon(economy?.buyTierB) ?? buyTierFromLiveMoney(economy?.moneyB, economy?.equipB)

  let econA: Cs2EconTier = eAFromTier ?? 2
  let econB: Cs2EconTier = eBFromTier ?? 2

  if (eAFromTier == null && eBFromTier == null) {
    if (total === 0 || total === 12) {
      econA = 1
      econB = 1
    } else if (total === 1) {
      if (scoreA === 1 && scoreB === 0) {
        econA = 2
        econB = 0
      } else if (scoreB === 1 && scoreA === 0) {
        econA = 0
        econB = 2
      }
    } else if (total === 13) {
      // Second half anti-eco if we know one team lost round 12? Can't infer solely from total without half score, stay neutral FULL/FULL
      econA = 2
      econB = 2
    }
  }

  return {
    econA,
    econB,
    firstBuyA: economy?.buyTierA,
    firstBuyB: economy?.buyTierB,
  }
}

/**
 * Exact solver for a single CS2 MR3 Overtime block starting from `(a, b)` inside
 * block `k` (`base = 12 + 3*k`, `target = base + 4`, `tie = base + 3`).
 */
function solveCs2OtBlock(params: {
  startA: number
  startB: number
  base: number
  startsCT: boolean | null
  ctRate: number
  strengthRatio: number
  liveRound?: Cs2LiveRoundState | null
}): {
  pWinBlock: number
  pLoseBlock: number
  pTieBlock: number
  terminalDist: Record<string, number>
} {
  const { startA, startB, base, startsCT, ctRate, strengthRatio, liveRound } = params
  const target = base + 4
  const tie = base + 3

  // Forward DP inside this 6-round OT block: keys "a-b" -> mass
  const layer = new Map<string, number>()
  layer.set(`${startA}-${startB}`, 1.0)

  let pWinBlock = 0
  let pLoseBlock = 0
  let pTieBlock = 0
  const terminalDist: Record<string, number> = {}

  const maxSteps = 2 * tie - (startA + startB)
  for (let step = 0; step <= maxSteps; step++) {
    const entries = [...layer.entries()]
    if (entries.length === 0) break
    layer.clear()

    for (const [k, mass] of entries) {
      if (mass <= 1e-13) continue
      const [aStr, bStr] = k.split('-')
      const a = Number(aStr)
      const b = Number(bStr)

      if (a >= target) {
        pWinBlock += mass
        terminalDist[k] = (terminalDist[k] ?? 0) + mass
        continue
      }
      if (b >= target) {
        pLoseBlock += mass
        terminalDist[k] = (terminalDist[k] ?? 0) + mass
        continue
      }
      if (a === tie && b === tie) {
        pTieBlock += mass
        continue
      }

      const roundTotal = a + b
      const aOnCT = isTeamAOnCTAtRound(roundTotal, startsCT)
      const pRound = cs2RoundWinProb({
        aOnCT,
        ctRate,
        strengthRatio,
        buyA: 'FULL',
        buyB: 'FULL',
        liveRound: step === 0 ? liveRound : null,
      })

      const kA = `${a + 1}-${b}`
      const kB = `${a}-${b + 1}`
      layer.set(kA, (layer.get(kA) ?? 0) + mass * pRound)
      layer.set(kB, (layer.get(kB) ?? 0) + mass * (1 - pRound))
    }
  }

  return { pWinBlock, pLoseBlock, pTieBlock, terminalDist }
}

/**
 * Calibrate `strengthRatio` from a 0-0 single-map win probability prior via bisection.
 */
export function strengthRatioFromMapPrior(
  mapPriorTeamA: number,
  game: 'cs2' | 'valorant' = 'cs2',
  mapName?: string,
  teamAStartsCT: boolean | null = null,
): number {
  const target = clamp(mapPriorTeamA, 0.05, 0.95)
  if (Math.abs(target - 0.5) < 1e-4 && teamAStartsCT == null) return 1.0

  let lo = 0.25
  let hi = 4.0
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) * 0.5
    const val =
      game === 'cs2'
        ? cs2MapDistribution({
            scoreA: 0,
            scoreB: 0,
            mapName,
            teamAStartsCT,
            strengthRatio: mid,
          }).winProbTeamA
        : target
    if (val < target) lo = mid
    else hi = mid
  }
  return (lo + hi) * 0.5
}

/**
 * Build the complete CS2 MR12 + MR3 OT + economy score distribution & win probability.
 */
export function cs2MapDistribution(input: Cs2ModelInput): MapScoreDistribution {
  const scoreA = Math.max(0, Math.floor(input.scoreA))
  const scoreB = Math.max(0, Math.floor(input.scoreB))
  const ctRate = getCs2CtRate(input.mapName)
  const startsCT = resolveCs2TeamAStartsCT(
    scoreA,
    scoreB,
    input.teamACurrentSide,
    input.teamAStartsCT,
  )

  const strengthRatio =
    input.strengthRatio != null && Number.isFinite(input.strengthRatio)
      ? clamp(input.strengthRatio, 0.25, 4.0)
      : input.mapPriorTeamA != null && Number.isFinite(input.mapPriorTeamA)
        ? strengthRatioFromMapPrior(input.mapPriorTeamA, 'cs2', input.mapName, startsCT)
        : 1.0

  const makeDist = (
    winProbTeamA: number,
    probOvertime: number,
    finalScoreProbs: Record<string, number>,
  ): MapScoreDistribution => {
    let expectedTotalRounds = 0
    let expectedMarginTeamA = 0
    for (const [key, p] of Object.entries(finalScoreProbs)) {
      const [aStr, bStr] = key.split('-')
      const a = Number(aStr)
      const b = Number(bStr)
      expectedTotalRounds += (a + b) * p
      expectedMarginTeamA += (a - b) * p
    }
    return {
      game: 'cs2',
      winProbTeamA: clamp(winProbTeamA, 0, 1),
      probOvertime: clamp(probOvertime, 0, 1),
      finalScoreProbs,
      expectedTotalRounds,
      expectedMarginTeamA,
      probRoundHandicap: (side, line) => {
        let acc = 0
        for (const [key, p] of Object.entries(finalScoreProbs)) {
          const [aStr, bStr] = key.split('-')
          const a = Number(aStr)
          const b = Number(bStr)
          const margin = side === 'TEAM_A' ? a - b : b - a
          if (margin + line > 0) acc += p
        }
        return clamp(acc, 0, 1)
      },
      probTotalRoundsOver: (line) => {
        let acc = 0
        for (const [key, p] of Object.entries(finalScoreProbs)) {
          const [aStr, bStr] = key.split('-')
          if (Number(aStr) + Number(bStr) > line) acc += p
        }
        return clamp(acc, 0, 1)
      },
    }
  }

  // 1. Already terminal?
  const term = checkCs2Terminal(scoreA, scoreB)
  if (term !== null) {
    return makeDist(term, scoreA >= 12 && scoreB >= 12 ? 1 : 0, { [`${scoreA}-${scoreB}`]: 1.0 })
  }

  // Precompute steady-state win probability from ANY OT tie (base, base)
  // Note: because OT blocks alternate 3+3 sides symmetrically every 6 rounds,
  // a fresh OT block from (12, 12) has identical pWinBlock/pLoseBlock to (15, 15), (18, 18), etc.!
  const freshOt = solveCs2OtBlock({
    startA: 12,
    startB: 12,
    base: 12,
    startsCT,
    ctRate,
    strengthRatio,
    liveRound: null,
  })
  const otDenom = freshOt.pWinBlock + freshOt.pLoseBlock
  const pTieWinA = otDenom > 1e-12 ? freshOt.pWinBlock / otDenom : 0.5

  const unrollOtIntoDist = (
    startA: number,
    startB: number,
    otMass: number,
    out: Record<string, number>,
    useLiveFirstRound: boolean,
  ): number => {
    if (otMass <= 1e-13) return 0
    const k0 = Math.floor(Math.min(startA - 12, startB - 12) / 3)
    const base0 = 12 + 3 * k0
    const blk0 = solveCs2OtBlock({
      startA,
      startB,
      base: base0,
      startsCT,
      ctRate,
      strengthRatio,
      liveRound: useLiveFirstRound ? input.liveRound : null,
    })

    for (const [key, p] of Object.entries(blk0.terminalDist)) {
      out[key] = (out[key] ?? 0) + otMass * p
    }

    // Exact win prob from this OT entry
    const exactWin = otMass * (blk0.pWinBlock + blk0.pTieBlock * pTieWinA)

    // Unroll 2nd OT block explicitly for score-distribution fidelity (totals / handicaps)
    const tie0Mass = otMass * blk0.pTieBlock
    if (tie0Mass > 1e-12) {
      const base1 = base0 + 3
      const blk1 = solveCs2OtBlock({
        startA: base1,
        startB: base1,
        base: base1,
        startsCT,
        ctRate,
        strengthRatio,
        liveRound: null,
      })
      for (const [key, p] of Object.entries(blk1.terminalDist)) {
        out[key] = (out[key] ?? 0) + tie0Mass * p
      }
      // Fold tiny 3+ OT tail into representative OT2+ scores (base1+7 vs base1+5) preserving exact pTieWinA
      const tailMass = tie0Mass * blk1.pTieBlock
      if (tailMass > 1e-13) {
        const winKey = `${base1 + 7}-${base1 + 5}`
        const loseKey = `${base1 + 5}-${base1 + 7}`
        out[winKey] = (out[winKey] ?? 0) + tailMass * pTieWinA
        out[loseKey] = (out[loseKey] ?? 0) + tailMass * (1 - pTieWinA)
      }
    }

    return exactWin
  }

  // 2. Currently inside OT (both >= 12)
  if (scoreA >= 12 && scoreB >= 12) {
    const finalScoreProbs: Record<string, number> = {}
    const winProb = unrollOtIntoDist(scoreA, scoreB, 1.0, finalScoreProbs, true)
    return makeDist(winProb, 1.0, finalScoreProbs)
  }

  // 3. Regulation forward DP with economy state `(a, b, econA, econB)`
  const useEcon = input.useEconomyModel !== false
  const init = inferInitialEcon(scoreA, scoreB, input.economy)

  // State key: pack (a, b, econA, econB) as single integer for ultra-fast lookup
  const pack = (a: number, b: number, eA: Cs2EconTier, eB: Cs2EconTier): number =>
    ((a * 16 + b) * 4 + eA) * 4 + eB

  let states = new Map<number, number>()
  states.set(pack(scoreA, scoreB, init.econA, init.econB), 1.0)

  const finalScoreProbs: Record<string, number> = {}
  let regWinA = 0
  let otMass = 0

  const maxRegSteps = 24 - (scoreA + scoreB)
  for (let step = 0; step <= maxRegSteps; step++) {
    if (states.size === 0) break
    const nextStates = new Map<number, number>()

    for (const [code, mass] of states.entries()) {
      if (mass <= 1e-13) continue
      const eB = (code & 3) as Cs2EconTier
      const eA = ((code >> 2) & 3) as Cs2EconTier
      const ab = code >> 4
      const b = ab & 15
      const a = ab >> 4

      if (a >= 13 && b <= 11) {
        regWinA += mass
        const k = `${a}-${b}`
        finalScoreProbs[k] = (finalScoreProbs[k] ?? 0) + mass
        continue
      }
      if (b >= 13 && a <= 11) {
        const k = `${a}-${b}`
        finalScoreProbs[k] = (finalScoreProbs[k] ?? 0) + mass
        continue
      }
      if (a === 12 && b === 12) {
        otMass += mass
        continue
      }

      const roundTotal = a + b
      const aOnCT = isTeamAOnCTAtRound(roundTotal, startsCT)
      const buyA =
        step === 0 && init.firstBuyA
          ? init.firstBuyA
          : useEcon
            ? econToBuyTier(roundTotal, eA)
            : 'FULL'
      const buyB =
        step === 0 && init.firstBuyB
          ? init.firstBuyB
          : useEcon
            ? econToBuyTier(roundTotal, eB)
            : 'FULL'

      const pRound = cs2RoundWinProb({
        aOnCT,
        ctRate,
        strengthRatio,
        buyA,
        buyB,
        liveRound: step === 0 ? input.liveRound : null,
      })

      const [nextAIfWin, nextBIfALose] = useEcon ? nextEconAfterRound(eA, eB, roundTotal) : [2 as Cs2EconTier, 2 as Cs2EconTier]
      const [nextBIfWin, nextAIfBLose] = useEcon ? nextEconAfterRound(eB, eA, roundTotal) : [2 as Cs2EconTier, 2 as Cs2EconTier]

      const codeWinA = pack(a + 1, b, nextAIfWin, nextBIfALose)
      const codeWinB = pack(a, b + 1, nextAIfBLose, nextBIfWin)
      nextStates.set(codeWinA, (nextStates.get(codeWinA) ?? 0) + mass * pRound)
      nextStates.set(codeWinB, (nextStates.get(codeWinB) ?? 0) + mass * (1 - pRound))
    }

    states = nextStates
  }

  const otWinA = unrollOtIntoDist(12, 12, otMass, finalScoreProbs, false)
  return makeDist(regWinA + otWinA, otMass, finalScoreProbs)
}

/**
 * Convenience scalar wrapper matching `cs2WinProbability` signature with optional
 * economy / live-round / starting-side metadata.
 */
export function cs2MapWinProb(
  scoreA: number,
  scoreB: number,
  teamACurrentSide: 'CT' | 'T' | 'unknown' = 'unknown',
  mapName: string = 'default',
  strengthRatio: number = 1.0,
  opts?: {
    teamAStartsCT?: boolean | null
    mapPriorTeamA?: number | null
    economy?: Cs2LiveEconomy | null
    liveRound?: Cs2LiveRoundState | null
    useEconomyModel?: boolean
  },
): number {
  return cs2MapDistribution({
    scoreA,
    scoreB,
    mapName,
    teamACurrentSide,
    teamAStartsCT: opts?.teamAStartsCT,
    strengthRatio: opts?.mapPriorTeamA != null ? undefined : strengthRatio,
    mapPriorTeamA: opts?.mapPriorTeamA,
    economy: opts?.economy,
    liveRound: opts?.liveRound,
    useEconomyModel: opts?.useEconomyModel,
  }).winProbTeamA
}
