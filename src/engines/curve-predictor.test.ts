import { describe, expect, it } from 'vitest'
import { computeMobaCausalWinProb, predictProbabilityCurve } from './curve-predictor'
import type { FeedLagStats } from './feed-lag'

function makeFeedLag(status: FeedLagStats['status'], medianLagMs: number): FeedLagStats {
  return {
    status,
    modelLeadsBook: status === 'FEED_LEADS',
    samples: 8,
    medianLagMs,
    meanLagMs: medianLagMs,
    p25LagMs: medianLagMs - 200,
    p75LagMs: medianLagMs + 200,
    lastLagMs: medianLagMs,
    recentPairs: [],
    badgeText: status,
  }
}

describe('predictProbabilityCurve', () => {
  it('predicts CS2 upward trajectory and exact Win/Lose round branches with economy & intra-round state', () => {
    const res = predictProbabilityCurve({
      currentProb: 0.56,
      outcomeName: 'Vitality',
      opponentName: 'NAVI',
      feedLag: makeFeedLag('FEED_LEADS', 1800),
      esports: {
        game: 'cs2',
        teamA: 'Vitality',
        teamB: 'NAVI',
        bestOf: 3,
        mapScore: [0, 0],
        roundScore: [9, 6],
        currentMap: 'nuke',
        teamASide: 'CT',
        economy: { buyTierA: 'FULL', buyTierB: 'ECO' },
        liveRound: { aliveA: 5, aliveB: 3, bombPlanted: false },
        isMapWinnerMarket: true,
      },
      micro: {
        microMinusMidCents: 1.2,
        ofiZScore: 2.1,
        cancelSkew: 0.4,
        bookTrust: 0.9,
      },
    })

    expect(res.domain).toBe('esports_shooter')
    expect(res.leadVerdict).toBe('PRE_MARKET_LEAD')
    expect(res.direction).toBe('UP')
    expect(res.pred60s).toBeGreaterThan(res.currentProb + 0.08)
    expect(res.trajectory).toHaveLength(7)
    expect(res.trajectory[0].dtSec).toBe(0)
    expect(res.trajectory[res.trajectory.length - 1].dtSec).toBe(30)
    expect(res.trajectory[0].mean).toBeCloseTo(0.56, 4)

    // Credible cone must widen monotonically with horizon and stay ordered lo80 <= lo50 <= mean <= hi50 <= hi80
    for (let i = 1; i < res.trajectory.length; i++) {
      const pt = res.trajectory[i]
      expect(pt.lo80).toBeLessThanOrEqual(pt.lo50)
      expect(pt.lo50).toBeLessThanOrEqual(pt.mean)
      expect(pt.mean).toBeLessThanOrEqual(pt.hi50)
      expect(pt.hi50).toBeLessThanOrEqual(pt.hi80)
    }

    // Discrete Win/Lose round branches must bracket the round outcome cleanly
    expect(res.branches).toHaveLength(2)
    const up = res.branches.find((b) => b.id === 'UP_EVENT')!
    const dn = res.branches.find((b) => b.id === 'DOWN_EVENT')!
    expect(up.targetProb).toBeGreaterThan(dn.targetProb)
    expect(up.likelihood).toBeGreaterThan(0.85) // 5v3 CT full vs eco on Nuke!
    expect(up.likelihood + dn.likelihood).toBeCloseTo(1.0, 6)
    expect(res.sensitivities.length).toBeGreaterThanOrEqual(4)
    expect(res.causalParameters.length).toBeGreaterThanOrEqual(3)
  })

  it('strictly damps equilibrium pull when FeedLag reports BOOK_LEADS (free score feed lags makers)', () => {
    const baseInput = {
      currentProb: 0.50,
      outcomeName: 'Team A',
      opponentName: 'Team B',
      esports: {
        game: 'cs2',
        teamA: 'Team A',
        teamB: 'Team B',
        bestOf: 3,
        mapScore: [0, 0] as [number, number],
        roundScore: [10, 6] as [number, number],
        currentMap: 'mirage',
        teamASide: 'CT' as const,
        isMapWinnerMarket: true,
      },
    }

    const leading = predictProbabilityCurve({
      ...baseInput,
      feedLag: makeFeedLag('FEED_LEADS', 2100),
    })
    const lagging = predictProbabilityCurve({
      ...baseInput,
      feedLag: makeFeedLag('BOOK_LEADS', -2400),
    })

    expect(leading.leadVerdict).toBe('PRE_MARKET_LEAD')
    expect(lagging.leadVerdict).toBe('BOOK_LEADS_CAUTION')
    expect(lagging.equilibriumPullStrength).toBeLessThan(leading.equilibriumPullStrength * 0.4)
    expect(lagging.expectedMove60sCents).toBeLessThan(leading.expectedMove60sCents * 0.4)
    expect(lagging.confidence).toBeLessThan(leading.confidence)
  })

  it('handles inverted Outcome 0 (when chart primary outcome is Team B)', () => {
    const res = predictProbabilityCurve({
      currentProb: 0.45,
      outcomeName: 'Underdog B',
      opponentName: 'Favorite A',
      esports: {
        game: 'valorant',
        teamA: 'Favorite A',
        teamB: 'Underdog B',
        bestOf: 3,
        mapScore: [0, 1],
        roundScore: [4, 9],
        currentMap: 'ascent',
        teamASide: 'T',
        invertForOutcome0: true,
        isMapWinnerMarket: false,
      },
    })

    // Team B is up 1-0 in maps and 9-4 in rounds -> Outcome 0 (Team B) should be strongly UP
    expect(res.causalAnchorProb).toBeGreaterThan(0.80)
    expect(res.direction).toBe('UP')
    const up = res.branches.find((b) => b.id === 'UP_EVENT')!
    const dn = res.branches.find((b) => b.id === 'DOWN_EVENT')!
    expect(up.shortLabel).toContain('4-10')
    expect(dn.shortLabel).toContain('5-9')
    expect(up.targetProb).toBeGreaterThan(dn.targetProb)
  })

  it('computes MOBA causal win probability incorporating gold + towers + dragons + baron', () => {
    const goldOnly = computeMobaCausalWinProb('lol', { goldLead: 3000, gameTimeSec: 1500 })
    const withObjectives = computeMobaCausalWinProb('lol', {
      goldLead: 3000,
      gameTimeSec: 1500,
      towersDiff: 3,
      dragonsDiff: 2,
      baronsDiff: 1,
    })
    expect(goldOnly).toBeGreaterThan(0.85)
    expect(withObjectives).toBeGreaterThan(goldOnly + 0.06)

    const pred = predictProbabilityCurve({
      currentProb: 0.62,
      outcomeName: 'T1',
      opponentName: 'GenG',
      esports: {
        game: 'lol',
        teamA: 'T1',
        teamB: 'GenG',
        bestOf: 3,
        mapScore: [0, 0],
        roundScore: [0, 0],
        isMapWinnerMarket: true,
        moba: {
          goldLead: 4500,
          gameTimeSec: 1620,
          towersDiff: 3,
          dragonsDiff: 2,
          baronsDiff: 1,
        },
      },
    })
    expect(pred.domain).toBe('esports_moba')
    expect(pred.direction).toBe('UP')
    expect(pred.branches[0].shortLabel).toContain('Baron')
  })

  it('recognizes Binance direct crypto spot WebSocket as genuine PRE_MARKET_LEAD', () => {
    const pred = predictProbabilityCurve({
      currentProb: 0.52,
      outcomeName: 'Up',
      opponentName: 'Down',
      cryptoLead: {
        asset: 'BTC',
        spotPrice: 98_420,
        strikePrice: 98_200,
        probFromSpot: 0.69,
        sigmaPerSec: 0.00018,
        tauSec: 300,
        latencyMs: 38,
      },
    })

    expect(pred.domain).toBe('crypto_spot')
    expect(pred.leadVerdict).toBe('PRE_MARKET_LEAD')
    expect(pred.direction).toBe('UP')
    expect(pred.pred15s).toBeGreaterThan(0.62)
    expect(pred.causalParameters[0].id).toBe('crypto_binance_spot')
    expect(pred.causalParameters[0].leadStatus).toBe('LEADS_BOOK')
  })
})
