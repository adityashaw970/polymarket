import { describe, expect, it } from 'vitest'
import {
  checkCs2Terminal,
  cs2MapDistribution,
  cs2MapWinProb,
  cs2RoundWinProb,
  resolveCs2TeamAStartsCT,
} from './cs2-model'
import { valorantMapDistribution, valorantMapWinProb } from './valorant-model'
import { rankEventOpportunities, type EventMarketCandidate } from '../esports-quant'
import type { ExecutionDecision } from '../quant-alpha'

function makeNoTradeExec(fair = 0.5, touchUsd = 300): ExecutionDecision {
  return {
    action: 'NO_TRADE',
    direction: 'HOLD',
    route: 'DIRECT',
    fairProb: fair,
    targetPrice: fair,
    executableVwap: fair,
    slippageCents: 0,
    grossEdgeCents: 0,
    costHurdleCents: 1,
    netEdgeCents: 0,
    recommendedUsd: 0,
    fillableNearTouchUsd: touchUsd,
    vpinRegime: 'BALANCED',
    takeProfitPrice: null,
    invalidationPrice: null,
    rationale: 'fair',
  }
}

describe('CS2 side-switch recursion fix', () => {
  it('flips sides at round 12 and keeps them flipped across ALL rounds 12..23', () => {
    // On CT-favored Nuke (56.5% CT), at 6-6, 7-7, 10-10 Team A starting T-side now plays ALL
    // remaining regulation rounds on CT and must be strictly favored over starting CT-side.
    for (const score of [6, 7, 10]) {
      const startedT = cs2MapWinProb(score, score, 'unknown', 'nuke', 1.0, { teamAStartsCT: false })
      const startedCT = cs2MapWinProb(score, score, 'unknown', 'nuke', 1.0, { teamAStartsCT: true })
      expect(startedT).toBeGreaterThan(startedCT + 0.03)
    }
  })

  it('infers starting side consistently from current side in 2nd half and OT', () => {
    expect(resolveCs2TeamAStartsCT(6, 6, 'CT')).toBe(false)
    expect(resolveCs2TeamAStartsCT(7, 7, 'T')).toBe(true)
    // Round 24..26 (first half of OT1) stays on 2nd-half sides (!startsCT)
    expect(resolveCs2TeamAStartsCT(12, 12, 'CT')).toBe(false)
    // Round 27..29 (second half of OT1) flips back to startsCT
    expect(resolveCs2TeamAStartsCT(14, 13, 'CT')).toBe(true)

    const viaCurrent = cs2MapWinProb(6, 6, 'CT', 'nuke', 1.0)
    const viaStarts = cs2MapWinProb(6, 6, 'unknown', 'nuke', 1.0, { teamAStartsCT: false })
    expect(viaCurrent).toBeCloseTo(viaStarts, 8)
  })
})

describe('CS2 MR3 Overtime rules (fixes 13-12 win bug)', () => {
  it('treats 13-12, 14-12, 15-12, 15-15, and 16-15 as LIVE (never 1.0)', () => {
    for (const [a, b] of [
      [12, 12],
      [13, 12],
      [14, 12],
      [15, 12],
      [15, 15],
      [16, 15],
    ]) {
      expect(checkCs2Terminal(a, b)).toBeNull()
      const p = cs2MapWinProb(a, b, 'CT', 'nuke', 1.0)
      expect(p).toBeGreaterThan(0.05)
      expect(p).toBeLessThan(0.995)
    }
  })

  it('terminates at 16-12, 16-13, 16-14, 19-16 (and 0 at mirror losses)', () => {
    for (const [a, b] of [
      [16, 12],
      [16, 13],
      [16, 14],
      [19, 16],
    ]) {
      expect(checkCs2Terminal(a, b)).toBe(1)
      expect(cs2MapWinProb(a, b, 'CT', 'nuke')).toBe(1)
      expect(checkCs2Terminal(b, a)).toBe(0)
      expect(cs2MapWinProb(b, a, 'CT', 'nuke')).toBe(0)
    }
  })

  it('prices 12-12 and 15-15 identically at 0.50 for equal teams on any CT-biased map', () => {
    const p12 = cs2MapWinProb(12, 12, 'CT', 'nuke', 1.0)
    const p15 = cs2MapWinProb(15, 15, 'T', 'nuke', 1.0)
    expect(p12).toBeCloseTo(0.5, 6)
    expect(p15).toBeCloseTo(0.5, 6)
  })

  it('separates Valorant win-by-2 OT from CS2 MR3 OT cleanly', () => {
    // At 13-12, Valorant is 1 round from winning by 2; CS2 still needs 3 rounds to hit 16
    const val13_12 = valorantMapWinProb(13, 12, 'CT', 'ascent', 1.0)
    const cs2_13_12 = cs2MapWinProb(13, 12, 'CT', 'nuke', 1.0)
    expect(val13_12).toBeGreaterThan(0.70)
    expect(val13_12).toBeGreaterThan(cs2_13_12)

    // At 14-12, Valorant is finished (1.0), CS2 is still live (< 1.0)
    expect(valorantMapWinProb(14, 12, 'CT', 'ascent')).toBe(1)
    expect(cs2MapWinProb(14, 12, 'CT', 'nuke')).toBeLessThan(1)
  })
})

describe('CS2 economy DP & intra-round state', () => {
  it('boosts round & map win prob strongly for FULL vs ECO and intra-round 5v3 + bomb plant', () => {
    const pFullVsEco = cs2RoundWinProb({
      aOnCT: false,
      ctRate: 0.52,
      strengthRatio: 1.0,
      buyA: 'FULL',
      buyB: 'ECO',
    })
    expect(pFullVsEco).toBeGreaterThan(0.84)

    const mapFull = cs2MapWinProb(8, 8, 'T', 'mirage', 1.0, {
      economy: { buyTierA: 'FULL', buyTierB: 'FULL' },
    })
    const mapAdvantage = cs2MapWinProb(8, 8, 'T', 'mirage', 1.0, {
      economy: { buyTierA: 'FULL', buyTierB: 'ECO' },
    })
    expect(mapAdvantage - mapFull).toBeGreaterThan(0.04)

    const mapClutch = cs2MapWinProb(10, 10, 'T', 'mirage', 1.0, {
      economy: { buyTierA: 'FULL', buyTierB: 'FULL' },
      liveRound: { aliveA: 5, aliveB: 3, bombPlanted: true },
    })
    const mapBehind = cs2MapWinProb(10, 10, 'T', 'mirage', 1.0, {
      economy: { buyTierA: 'FULL', buyTierB: 'FULL' },
      liveRound: { aliveA: 3, aliveB: 5, bombPlanted: false },
    })
    expect(mapClutch).toBeGreaterThan(mapBehind + 0.10)
  })

  it('calibrates 0-0 map win prob from mapPriorTeamA', () => {
    const p = cs2MapWinProb(0, 0, 'unknown', 'mirage', 1.0, { mapPriorTeamA: 0.65 })
    expect(p).toBeCloseTo(0.65, 2)
  })

  it('dampens 3-0 early pistol/eco streak below naive i.i.d. coin flip', () => {
    const withEcon = cs2MapWinProb(3, 0, 'CT', 'mirage', 1.0, { useEconomyModel: true })
    const noEcon = cs2MapWinProb(3, 0, 'CT', 'mirage', 1.0, { useEconomyModel: false })
    expect(withEcon).toBeLessThan(noEcon)
    expect(withEcon).toBeGreaterThan(0.60)
    expect(withEcon).toBeLessThan(0.75)
  })
})

describe('Score distribution & coupled derivative markets', () => {
  it('conserves probability mass to 1.0 across regulation and OT states (CS2 & Valorant)', () => {
    for (const [a, b] of [
      [0, 0],
      [8, 6],
      [11, 11],
      [12, 12],
      [13, 12],
    ]) {
      const dist = cs2MapDistribution({ scoreA: a, scoreB: b, mapName: 'nuke', teamACurrentSide: 'CT' })
      const sum = Object.values(dist.finalScoreProbs).reduce((s, p) => s + p, 0)
      expect(sum).toBeCloseTo(1.0, 9)

      const sumWin = Object.entries(dist.finalScoreProbs)
        .filter(([k]) => {
          const [sa, sb] = k.split('-').map(Number)
          return sa > sb
        })
        .reduce((s, [, p]) => s + p, 0)
      expect(sumWin).toBeCloseTo(dist.winProbTeamA, 8)
      expect(dist.probRoundHandicap('TEAM_A', -3.5) + dist.probRoundHandicap('TEAM_B', 3.5)).toBeCloseTo(1.0, 9)
    }

    const valDist = valorantMapDistribution({ scoreA: 12, scoreB: 12, mapName: 'ascent', teamACurrentSide: 'CT' })
    const valSum = Object.values(valDist.finalScoreProbs).reduce((s, p) => s + p, 0)
    expect(valSum).toBeCloseTo(1.0, 9)
  })

  it('prices Total Rounds O/U, Overtime, and active Round Handicaps logically', () => {
    const tied11 = cs2MapDistribution({ scoreA: 11, scoreB: 11, mapName: 'mirage' })
    const tied11NoEcon = cs2MapDistribution({ scoreA: 11, scoreB: 11, mapName: 'mirage', useEconomyModel: false })
    expect(tied11.probTotalRoundsOver(21.5)).toBeCloseTo(1.0, 9) // Minimum 24 rounds
    expect(tied11NoEcon.probOvertime).toBeCloseTo(0.5, 6)
    // With economy DP, winning 11-11 -> 12-11 puts loser on a force buy, lowering OT prob (~26% < 50%)
    expect(tied11.probOvertime).toBeGreaterThan(0.20)
    expect(tied11.probOvertime).toBeLessThan(0.35)

    const blowout = cs2MapDistribution({ scoreA: 10, scoreB: 2, mapName: 'mirage' })
    expect(blowout.probTotalRoundsOver(21.5)).toBeLessThan(0.25)
    expect(blowout.probRoundHandicap('TEAM_A', -4.5)).toBeGreaterThan(0.75)

    // Wire into rankEventOpportunities via activeMapDistribution
    const candidates: EventMarketCandidate[] = [
      {
        marketId: 'm-ot',
        marketTitle: 'Will Map 3 go to Overtime?',
        question: 'Will Map 3 go to Overtime?',
        outcomeName: 'Yes',
        outcomes: ['Yes', 'No'],
        tokenId: 't-ot',
        bestBid: 0.14,
        bestAsk: 0.16,
        midpoint: 0.15,
        feeRateBps: 500,
        execution: makeNoTradeExec(0.15, 300),
        conviction: 30,
        vpin: 0.2,
      },
      {
        marketId: 'm-r1',
        marketTitle: 'Map 1 Rounds Handicap: Team A (-3.5) vs Team B (+3.5)',
        question: 'Map 1 Rounds Handicap: Team A (-3.5) vs Team B (+3.5)',
        outcomeName: 'Team A',
        outcomes: ['Team A', 'Team B'],
        tokenId: 't-r1',
        bestBid: 0.999,
        bestAsk: 1.0,
        midpoint: 0.9995,
        execution: makeNoTradeExec(0.999, 1000),
        conviction: 10,
        vpin: 0.2,
      },
    ]

    const ranked = rankEventOpportunities({
      candidates,
      activeMapNumber: 3,
      teamAName: 'Team A',
      teamBName: 'Team B',
      mapScore: [1, 1],
      bestOf: 3,
      activeMapDistribution: tied11,
      bankrollUsd: 500,
      maxTradeUsd: 100,
    })

    // Finished Map 1 round handicap stays SETTLING; active Map 3 OT market is priced ~50% vs 36c ask
    expect(ranked.settling.map((s) => s.marketId)).toEqual(['m-r1'])
    expect(ranked.bestOpportunity?.marketId).toBe('m-ot')
    expect(ranked.bestOpportunity?.fairProb).toBeCloseTo(tied11.probOvertime, 2)
    expect(ranked.bestOpportunity?.direction).toBe('BUY')
  })
})
