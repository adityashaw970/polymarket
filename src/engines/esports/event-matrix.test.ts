import { describe, expect, it } from 'vitest'
import {
  computeSeriesTree,
  invertSeriesProbToMapProb,
  rankEventOpportunities,
  type EventMarketCandidate,
} from '../esports-quant'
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

describe('Event Action Matrix — Screenshot 3 Regression Fixture', () => {
  it('never generates fake +98.4c TAKER SELL edges on Map 1/2/3 Rounds Handicap markets at 1-1', () => {
    // Exact reproduction of Screenshot 3:
    // Falcons vs 100 Thieves (BO3), Map score 1-1, currently on Map 3 (Nuke).
    // Previously `/handicap/` matched all five Rounds Handicap markets and applied
    // pSweep = 0.01 against 99.9c settled Map 1/2 bids -> "+98.4c TAKER SELL"!
    const candidates: EventMarketCandidate[] = [
      {
        marketId: 'm-match',
        marketTitle: 'Counter-Strike: Team Falcons vs 100 Thieves (BO3)',
        question: 'Counter-Strike: Team Falcons vs 100 Thieves (BO3)',
        outcomeName: 'Team Falcons',
        outcomes: ['Team Falcons', '100 Thieves'],
        tokenId: 't-match-a',
        bestBid: 0.73,
        bestAsk: 0.75,
        midpoint: 0.74,
        execution: makeNoTradeExec(0.74, 1500),
        conviction: 10,
        vpin: 0.35,
      },
      {
        marketId: 'm-r1',
        marketTitle: 'Map 1 Rounds Handicap: Team Falcons (-6.5) vs 100 Thieves (+6.5)',
        question: 'Map 1 Rounds Handicap: Team Falcons (-6.5) vs 100 Thieves (+6.5)',
        outcomeName: 'Team Falcons',
        outcomes: ['Team Falcons', '100 Thieves'],
        tokenId: 't-r1-a',
        bestBid: 0.999,
        bestAsk: 1.0,
        midpoint: 0.9995,
        execution: makeNoTradeExec(0.999, 5000),
        conviction: 10,
        vpin: 0.2,
      },
      {
        marketId: 'm-r2a',
        marketTitle: 'Map 2 Rounds Handicap: 100 Thieves (-3.5) vs Team Falcons (+3.5)',
        question: 'Map 2 Rounds Handicap: 100 Thieves (-3.5) vs Team Falcons (+3.5)',
        outcomeName: 'Team Falcons',
        outcomes: ['100 Thieves', 'Team Falcons'],
        tokenId: 't-r2a',
        bestBid: 0.999,
        bestAsk: 1.0,
        midpoint: 0.9995,
        execution: makeNoTradeExec(0.999, 5000),
        conviction: 10,
        vpin: 0.2,
      },
      {
        marketId: 'm-r2b',
        marketTitle: 'Map 2 Rounds Handicap: 100 Thieves (-6.5) vs Team Falcons (+6.5)',
        question: 'Map 2 Rounds Handicap: 100 Thieves (-6.5) vs Team Falcons (+6.5)',
        outcomeName: 'Team Falcons',
        outcomes: ['100 Thieves', 'Team Falcons'],
        tokenId: 't-r2b',
        bestBid: 0.999,
        bestAsk: 1.0,
        midpoint: 0.9995,
        execution: makeNoTradeExec(0.999, 5000),
        conviction: 10,
        vpin: 0.2,
      },
      {
        marketId: 'm-r3',
        marketTitle: 'Map 3 Rounds Handicap: Team Falcons (-3.5) vs 100 Thieves (+3.5)',
        question: 'Map 3 Rounds Handicap: Team Falcons (-3.5) vs 100 Thieves (+3.5)',
        outcomeName: 'Team Falcons',
        outcomes: ['Team Falcons', '100 Thieves'],
        tokenId: 't-r3',
        bestBid: 0.28,
        bestAsk: 0.30,
        midpoint: 0.29,
        execution: makeNoTradeExec(0.29, 800),
        conviction: 10,
        vpin: 0.3,
      },
    ]

    const result = rankEventOpportunities({
      candidates,
      matchSeriesProbTeamA: 0.758,
      currentMapProbTeamA: 0.758,
      activeMapNumber: 3,
      teamAName: 'Team Falcons',
      teamBName: '100 Thieves',
      mapScore: [1, 1],
      bestOf: 3,
      bankrollUsd: 500,
      maxTradeUsd: 50,
    })

    // Map 1 and Map 2 round handicaps are cleanly classified as SETTLING
    expect(result.settling.map((s) => s.marketId).sort()).toEqual(['m-r1', 'm-r2a', 'm-r2b'])
    expect(result.settling.every((s) => s.lifecycle === 'SETTLING' && s.action === 'NO_TRADE')).toBe(true)

    // Map 3 round handicap stays ACTIVE, is parsed as ROUND_HANDICAP, and gets NO fake 2-0 sweep fair
    const m3Row = result.ranked.find((r) => r.marketId === 'm-r3')
    expect(m3Row).toBeDefined()
    expect(m3Row!.marketKind.k).toBe('ROUND_HANDICAP')
    expect(m3Row!.action).toBe('NO_TRADE')
    expect(m3Row!.netEdgeCents).toBe(0)
    expect(m3Row!.rationale).not.toContain('2-0 sweep')

    // Zero false structural dislocations, no bogus TOP PICK
    expect(result.structuralDislocations).toHaveLength(0)
    expect(result.bestOpportunity).toBeNull()
  })
})

describe('computeSeriesTree & invertSeriesProbToMapProb — exact path-sum consistency', () => {
  it('conserves probability mass to 1.0 across all Bo3 scores with distinct live vs baseline map probs', () => {
    const scores: Array<[number, number]> = [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ]
    for (const mapScore of scores) {
      const tree = computeSeriesTree({
        bestOf: 3,
        mapScore,
        currentMapProbTeamA: 0.72,
        baselineMapProbTeamA: 0.55,
      })
      const totalMass = Object.values(tree.finalScoreProbs).reduce((s, p) => s + p, 0)
      expect(totalMass).toBeCloseTo(1.0, 10)
      expect(tree.seriesWinProbA + tree.seriesWinProbB).toBeCloseTo(1.0, 10)
      // Complementary handicaps sum to 1 identically
      expect(tree.probSeriesHandicap('TEAM_A', -1.5) + tree.probSeriesHandicap('TEAM_B', 1.5)).toBeCloseTo(1.0, 10)
      expect(tree.probSeriesHandicap('TEAM_B', -1.5) + tree.probSeriesHandicap('TEAM_A', 1.5)).toBeCloseTo(1.0, 10)
    }
  })

  it('recovers exact single-map prob p=0.50 from 1-0 score when series prob is 0.75 (fixes old mid-series bug)', () => {
    // At 1-0 with equal teams (p=0.50), P(A wins Bo3) = 0.50 + 0.50 * 0.50 = 0.75.
    // Old code mistakenly set pMapA = 0.75!
    const implied = invertSeriesProbToMapProb({
      targetSeriesProb: 0.75,
      bestOf: 3,
      mapScore: [1, 0],
    })
    expect(implied).toBeCloseTo(0.50, 3)
  })

  it('computes exact Bo5 probabilities for ±1.5, ±2.5, and O/U 3.5 / 4.5 maps', () => {
    const tree = computeSeriesTree({
      bestOf: 5,
      mapScore: [0, 0],
      baselineMapProbTeamA: 0.5,
    })
    const totalMass = Object.values(tree.finalScoreProbs).reduce((s, p) => s + p, 0)
    expect(totalMass).toBeCloseTo(1.0, 10)
    expect(tree.seriesWinProbA).toBeCloseTo(0.5, 6)
    // 3-0 sweep at p=0.5 is 1/8 = 0.125
    expect(tree.probSeriesHandicap('TEAM_A', -2.5)).toBeCloseTo(0.125, 6)
    // 3-0 (1/8) + 3-1 (3/16) = 5/16 = 0.3125
    expect(tree.probSeriesHandicap('TEAM_A', -1.5)).toBeCloseTo(0.3125, 6)
    // Over 3.5 maps = 1 - P(3-0) - P(0-3) = 1 - 0.25 = 0.75
    expect(tree.probTotalMapsOver(3.5)).toBeCloseTo(0.75, 6)
    // Over 4.5 maps = P(5 maps) = C(4,2) * 0.5^4 = 6/16 = 0.375
    expect(tree.probTotalMapsOver(4.5)).toBeCloseTo(0.375, 6)
  })
})

describe('Sanity Cap, Polymarket Complement Semantics & EV Ranking', () => {
  it('flags >15c disagreement vs >=$500 depth as MODEL_SUSPECT and blocks TOP PICK', () => {
    const result = rankEventOpportunities({
      matchSeriesProbTeamA: 0.80,
      teamAName: 'Vitality',
      teamBName: 'FaZe',
      mapScore: [0, 0],
      bestOf: 3,
      candidates: [
        {
          marketId: 'm-hcp',
          marketTitle: 'Map Handicap: Vitality (-1.5) vs FaZe (+1.5)',
          question: 'Map Handicap: Vitality (-1.5) vs FaZe (+1.5)',
          outcomeName: 'Vitality',
          outcomes: ['Vitality', 'FaZe'],
          tokenId: 't-hcp',
          // Structural 2-0 fair for P_series=0.80 (pMap~0.713) is ~50.8%.
          // Book sits deeply at 75c ($1200 at touch) -> ~24c disagreement -> MODEL_SUSPECT!
          bestBid: 0.74,
          bestAsk: 0.76,
          midpoint: 0.75,
          execution: makeNoTradeExec(0.75, 1200),
          conviction: 40,
          vpin: 0.3,
        },
      ],
    })

    expect(result.suspect).toHaveLength(1)
    expect(result.suspect[0].suspect).toBe(true)
    expect(result.suspect[0].displayAction).toBe('MODEL SUSPECT')
    expect(result.suspect[0].action).toBe('NO_TRADE')
    expect(result.bestOpportunity).toBeNull()
  })

  it('routes SELL YES with zero inventory as BUY COMPLEMENT @ (1 - bestBid) and computes real Kelly & EV', () => {
    const result = rankEventOpportunities({
      matchSeriesProbTeamA: 0.75, // pMap ~ 0.674, P(Over 2.5) = 2 * 0.674 * 0.326 ~ 44.0%
      teamAName: 'Vitality',
      teamBName: 'FaZe',
      mapScore: [0, 0],
      bestOf: 3,
      bankrollUsd: 500,
      maxTradeUsd: 100,
      candidates: [
        {
          marketId: 'm-ou',
          marketTitle: 'Total Maps Over/Under 2.5',
          question: 'Over 2.5 Maps',
          outcomeName: 'Over 2.5',
          outcomes: ['Over 2.5', 'Under 2.5'],
          tokenId: 't-over',
          bestBid: 0.56,
          bestAsk: 0.58,
          midpoint: 0.57,
          feeRateBps: 500, // 5% sports taker feeRate -> 5% * 0.56 * 0.44 = 1.23c
          execution: makeNoTradeExec(0.57, 400),
          conviction: 30,
          vpin: 0.25,
        },
      ],
    })

    expect(result.bestOpportunity).not.toBeNull()
    const pick = result.bestOpportunity!
    expect(pick.direction).toBe('SELL')
    expect(pick.polymarketAction).toBe('BUY_COMPLEMENT')
    expect(pick.displayAction).toBe('BUY Under 2.5')
    expect(pick.displayPrice).toBeCloseTo(0.44, 4)
    expect(pick.recommendedUsd).toBeGreaterThan(0)
    expect(pick.expectedValueUsd).toBeGreaterThan(0)
  })

  it('uses SELL_REDUCE when user holds inventory on the outcome', () => {
    const result = rankEventOpportunities({
      matchSeriesProbTeamA: 0.75,
      teamAName: 'Vitality',
      teamBName: 'FaZe',
      mapScore: [0, 0],
      candidates: [
        {
          marketId: 'm-ou',
          marketTitle: 'Total Maps Over/Under 2.5',
          question: 'Over 2.5 Maps',
          outcomeName: 'Over 2.5',
          outcomes: ['Over 2.5', 'Under 2.5'],
          tokenId: 't-over',
          bestBid: 0.56,
          bestAsk: 0.58,
          midpoint: 0.57,
          heldShares: 100,
          execution: makeNoTradeExec(0.57, 400),
          conviction: 30,
          vpin: 0.25,
        },
      ],
    })

    expect(result.bestOpportunity?.polymarketAction).toBe('SELL_REDUCE')
    expect(result.bestOpportunity?.displayAction).toBe('SELL (REDUCE)')
    expect(result.bestOpportunity?.displayPrice).toBeCloseTo(0.56, 4)
  })

  it('penalizes fillProb when live in-play secondsDelay > 0', () => {
    const baseCandidate: EventMarketCandidate = {
      marketId: 'm-ou',
      marketTitle: 'Total Maps Over/Under 2.5',
      question: 'Over 2.5 Maps',
      outcomeName: 'Over 2.5',
      outcomes: ['Over 2.5', 'Under 2.5'],
      tokenId: 't-over',
      bestBid: 0.56,
      bestAsk: 0.58,
      midpoint: 0.57,
      execution: makeNoTradeExec(0.57, 400),
      conviction: 30,
      vpin: 0.25,
    }

    const noDelay = rankEventOpportunities({
      matchSeriesProbTeamA: 0.75,
      mapScore: [0, 0],
      candidates: [{ ...baseCandidate, secondsDelay: 0 }],
    })
    const liveDelay = rankEventOpportunities({
      matchSeriesProbTeamA: 0.75,
      mapScore: [0, 0],
      candidates: [{ ...baseCandidate, secondsDelay: 3 }],
    })

    expect(liveDelay.bestOpportunity!.fillProb).toBeLessThan(noDelay.bestOpportunity!.fillProb)
    expect(liveDelay.bestOpportunity!.rankScore).toBeLessThan(noDelay.bestOpportunity!.rankScore)
  })
})
