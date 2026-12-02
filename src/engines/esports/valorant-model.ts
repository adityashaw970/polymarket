// ============================================================================
// VALORANT MR12 + WIN-BY-2 OVERTIME + ECONOMY DP ENGINE
// ============================================================================
// Separated cleanly from CS2 MR3 OT rules:
//   - 12 rounds per half, sides switch at round 12
//   - First to 13 wins if ahead by >= 2 (13-0 .. 13-11)
//   - At 12-12, win-by-2 alternating Attack/Defense overtime:
//       deuceProb = (pDef * pAtk) / (pDef * pAtk + (1 - pDef) * (1 - pAtk))
//   - Economy-aware regulation DP (pistol -> anti-eco -> bonus -> full buy)
//   - Full score distribution (`finalScoreProbs`), `probRoundHandicap`, and
//     `probTotalRoundsOver`.
// ============================================================================

import {
  cs2RoundWinProb,
  type Cs2BuyTier,
  type Cs2EconTier,
  type Cs2LiveEconomy,
  type Cs2LiveRoundState,
  type MapScoreDistribution,
} from './cs2-model'

export const VALORANT_DEF_WIN_RATE: Record<string, number> = {
  ascent: 0.54,
  split: 0.55,
  bind: 0.52,
  haven: 0.51,
  icebox: 0.51,
  breeze: 0.52,
  fracture: 0.49,
  pearl: 0.50,
  lotus: 0.48,
  sunset: 0.52,
  abyss: 0.51,
  corrode: 0.52,
  default: 0.52,
}

export interface ValorantModelInput {
  scoreA: number
  scoreB: number
  mapName?: string
  /** Current side of Team A at `(scoreA, scoreB)` (`'CT'` = Defense, `'T'` = Attack). */
  teamACurrentSide?: 'CT' | 'T' | 'unknown'
  /** Explicit starting side on Defense in round 1. */
  teamAStartsDef?: boolean | null
  strengthRatio?: number
  mapPriorTeamA?: number | null
  economy?: Cs2LiveEconomy | null
  liveRound?: Cs2LiveRoundState | null
  useEconomyModel?: boolean
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

export function getValorantDefRate(mapName?: string): number {
  if (!mapName) return VALORANT_DEF_WIN_RATE.default
  const key = mapName.toLowerCase().trim()
  return VALORANT_DEF_WIN_RATE[key] ?? VALORANT_DEF_WIN_RATE.default
}

/** Exact Valorant MR12 + win-by-2 OT terminal check. */
export function checkValorantTerminal(a: number, b: number): 1 | 0 | null {
  if (a < 0 || b < 0) return null
  if (a >= 13 && a - b >= 2) return 1
  if (b >= 13 && b - a >= 2) return 0
  return null
}

/** Determine whether Team A started Round 1 on Defense (`true`), Attack (`false`), or unknown (`null`). */
export function resolveValorantTeamAStartsDef(
  scoreA: number,
  scoreB: number,
  teamACurrentSide?: 'CT' | 'T' | 'unknown',
  teamAStartsDef?: boolean | null,
): boolean | null {
  if (teamAStartsDef === true || teamAStartsDef === false) return teamAStartsDef
  if (teamACurrentSide !== 'CT' && teamACurrentSide !== 'T') return null

  const currentIsDef = teamACurrentSide === 'CT'
  const total = Math.max(0, scoreA + scoreB)
  if (total < 12) return currentIsDef
  if (total < 24) return !currentIsDef
  // In Valorant OT, sides alternate every round starting from round 24
  const otTotal = total - 24
  return otTotal % 2 === 0 ? !currentIsDef : currentIsDef
}

function nextValorantEcon(
  loserEcon: Cs2EconTier,
  totalJustPlayed: number,
): [Cs2EconTier, Cs2EconTier] {
  const nextTotal = totalJustPlayed + 1
  if (nextTotal === 12) return [1, 1]
  if (totalJustPlayed === 0 || totalJustPlayed === 12) return [2, 0]
  const nextWinner: Cs2EconTier = 2
  const nextLoser: Cs2EconTier = loserEcon === 2 ? 1 : loserEcon === 1 ? 0 : 2
  return [nextWinner, nextLoser]
}

function econToBuyTier(roundTotal: number, econ: Cs2EconTier): Cs2BuyTier {
  if (roundTotal === 0 || roundTotal === 12) return 'PISTOL'
  if (econ === 0) return 'ECO'
  if (econ === 1) return 'FORCE'
  return 'FULL'
}

export function valorantStrengthFromMapPrior(
  mapPriorTeamA: number,
  mapName?: string,
  teamAStartsDef: boolean | null = null,
): number {
  const target = clamp(mapPriorTeamA, 0.05, 0.95)
  if (Math.abs(target - 0.5) < 1e-4 && teamAStartsDef == null) return 1.0

  let lo = 0.25
  let hi = 4.0
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) * 0.5
    const val = valorantMapDistribution({
      scoreA: 0,
      scoreB: 0,
      mapName,
      teamAStartsDef,
      strengthRatio: mid,
    }).winProbTeamA
    if (val < target) lo = mid
    else hi = mid
  }
  return (lo + hi) * 0.5
}

export function valorantMapDistribution(input: ValorantModelInput): MapScoreDistribution {
  const scoreA = Math.max(0, Math.floor(input.scoreA))
  const scoreB = Math.max(0, Math.floor(input.scoreB))
  const defRate = getValorantDefRate(input.mapName)
  const startsDef = resolveValorantTeamAStartsDef(
    scoreA,
    scoreB,
    input.teamACurrentSide,
    input.teamAStartsDef,
  )

  const strengthRatio =
    input.strengthRatio != null && Number.isFinite(input.strengthRatio)
      ? clamp(input.strengthRatio, 0.25, 4.0)
      : input.mapPriorTeamA != null && Number.isFinite(input.mapPriorTeamA)
        ? valorantStrengthFromMapPrior(input.mapPriorTeamA, input.mapName, startsDef)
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
      game: 'valorant',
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

  const term = checkValorantTerminal(scoreA, scoreB)
  if (term !== null) {
    return makeDist(term, scoreA >= 12 && scoreB >= 12 ? 1 : 0, { [`${scoreA}-${scoreB}`]: 1.0 })
  }

  // Exact OT round probabilities (Valorant OT gives 5000 credits = full buy every round)
  const pDefA = cs2RoundWinProb({
    aOnCT: startsDef === null ? null : true,
    ctRate: defRate,
    strengthRatio,
    buyA: 'FULL',
    buyB: 'FULL',
  })
  const pAtkA = cs2RoundWinProb({
    aOnCT: startsDef === null ? null : false,
    ctRate: defRate,
    strengthRatio,
    buyA: 'FULL',
    buyB: 'FULL',
  })

  const winPair = pDefA * pAtkA
  const losePair = (1 - pDefA) * (1 - pAtkA)
  const tiePair = pDefA * (1 - pAtkA) + (1 - pDefA) * pAtkA
  const deuceProb = winPair + losePair > 1e-12 ? winPair / (winPair + losePair) : 0.5

  const unrollOtFromDeuce = (kBase: number, mass: number, out: Record<string, number>): void => {
    if (mass <= 1e-13) return
    let curMass = mass
    let k = kBase
    for (let step = 0; step < 3; step++) {
      const winKey = `${k + 2}-${k}`
      const loseKey = `${k}-${k + 2}`
      out[winKey] = (out[winKey] ?? 0) + curMass * winPair
      out[loseKey] = (out[loseKey] ?? 0) + curMass * losePair
      curMass *= tiePair
      k += 1
    }
    if (curMass > 1e-13) {
      out[`${k + 2}-${k}`] = (out[`${k + 2}-${k}`] ?? 0) + curMass * deuceProb
      out[`${k}-${k + 2}`] = (out[`${k}-${k + 2}`] ?? 0) + curMass * (1 - deuceProb)
    }
  }

  // Inside OT (both >= 12)
  if (scoreA >= 12 && scoreB >= 12) {
    const diff = scoreA - scoreB
    const finalScoreProbs: Record<string, number> = {}
    if (diff === 0) {
      unrollOtFromDeuce(scoreA, 1.0, finalScoreProbs)
      return makeDist(deuceProb, 1.0, finalScoreProbs)
    }
    const otTotal = (scoreA - 12) + (scoreB - 12)
    const nextAOnDef = startsDef === null ? null : otTotal % 2 === 0 ? !startsDef : startsDef
    const pNext = cs2RoundWinProb({
      aOnCT: nextAOnDef,
      ctRate: defRate,
      strengthRatio,
      buyA: 'FULL',
      buyB: 'FULL',
      liveRound: input.liveRound,
    })

    if (diff === 1) {
      finalScoreProbs[`${scoreA + 1}-${scoreB}`] = pNext
      unrollOtFromDeuce(scoreA, 1 - pNext, finalScoreProbs)
      return makeDist(pNext + (1 - pNext) * deuceProb, 1.0, finalScoreProbs)
    }
    // diff === -1
    finalScoreProbs[`${scoreA}-${scoreB + 1}`] = 1 - pNext
    unrollOtFromDeuce(scoreB, pNext, finalScoreProbs)
    return makeDist(pNext * deuceProb, 1.0, finalScoreProbs)
  }

  // Regulation forward DP
  const useEcon = input.useEconomyModel !== false
  const total0 = scoreA + scoreB
  let initEconA: Cs2EconTier = total0 === 0 || total0 === 12 ? 1 : 2
  let initEconB: Cs2EconTier = total0 === 0 || total0 === 12 ? 1 : 2
  if (total0 === 1) {
    if (scoreA === 1 && scoreB === 0) {
      initEconA = 2
      initEconB = 0
    } else if (scoreB === 1 && scoreA === 0) {
      initEconA = 0
      initEconB = 2
    }
  }
  const tierToEcon = (b?: Cs2BuyTier): Cs2EconTier | null =>
    b === 'FULL' ? 2 : b === 'FORCE' || b === 'PISTOL' ? 1 : b === 'ECO' ? 0 : null
  if (tierToEcon(input.economy?.buyTierA) != null) initEconA = tierToEcon(input.economy?.buyTierA)!
  if (tierToEcon(input.economy?.buyTierB) != null) initEconB = tierToEcon(input.economy?.buyTierB)!

  const pack = (a: number, b: number, eA: Cs2EconTier, eB: Cs2EconTier): number =>
    ((a * 16 + b) * 4 + eA) * 4 + eB

  let states = new Map<number, number>()
  states.set(pack(scoreA, scoreB, initEconA, initEconB), 1.0)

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
        finalScoreProbs[`${a}-${b}`] = (finalScoreProbs[`${a}-${b}`] ?? 0) + mass
        continue
      }
      if (b >= 13 && a <= 11) {
        finalScoreProbs[`${a}-${b}`] = (finalScoreProbs[`${a}-${b}`] ?? 0) + mass
        continue
      }
      if (a === 12 && b === 12) {
        otMass += mass
        continue
      }

      const roundTotal = a + b
      const aOnDef = startsDef === null ? null : roundTotal < 12 ? startsDef : !startsDef
      const buyA =
        step === 0 && input.economy?.buyTierA
          ? input.economy.buyTierA
          : useEcon
            ? econToBuyTier(roundTotal, eA)
            : 'FULL'
      const buyB =
        step === 0 && input.economy?.buyTierB
          ? input.economy.buyTierB
          : useEcon
            ? econToBuyTier(roundTotal, eB)
            : 'FULL'

      const pRound = cs2RoundWinProb({
        aOnCT: aOnDef,
        ctRate: defRate,
        strengthRatio,
        buyA,
        buyB,
        liveRound: step === 0 ? input.liveRound : null,
      })

      const [nextAIfWin, nextBIfALose] = useEcon ? nextValorantEcon(eB, roundTotal) : [2 as Cs2EconTier, 2 as Cs2EconTier]
      const [nextBIfWin, nextAIfBLose] = useEcon ? nextValorantEcon(eA, roundTotal) : [2 as Cs2EconTier, 2 as Cs2EconTier]

      const cA = pack(a + 1, b, nextAIfWin, nextBIfALose)
      const cB = pack(a, b + 1, nextAIfBLose, nextBIfWin)
      nextStates.set(cA, (nextStates.get(cA) ?? 0) + mass * pRound)
      nextStates.set(cB, (nextStates.get(cB) ?? 0) + mass * (1 - pRound))
    }

    states = nextStates
  }

  unrollOtFromDeuce(12, otMass, finalScoreProbs)
  return makeDist(regWinA + otMass * deuceProb, otMass, finalScoreProbs)
}

export function valorantMapWinProb(
  scoreA: number,
  scoreB: number,
  teamACurrentSide: 'CT' | 'T' | 'unknown' = 'unknown',
  mapName: string = 'default',
  strengthRatio: number = 1.0,
  opts?: {
    teamAStartsDef?: boolean | null
    mapPriorTeamA?: number | null
    economy?: Cs2LiveEconomy | null
    liveRound?: Cs2LiveRoundState | null
    useEconomyModel?: boolean
  },
): number {
  return valorantMapDistribution({
    scoreA,
    scoreB,
    mapName,
    teamACurrentSide,
    teamAStartsDef: opts?.teamAStartsDef,
    strengthRatio: opts?.mapPriorTeamA != null ? undefined : strengthRatio,
    mapPriorTeamA: opts?.mapPriorTeamA,
    economy: opts?.economy,
    liveRound: opts?.liveRound,
    useEconomyModel: opts?.useEconomyModel,
  }).winProbTeamA
}
