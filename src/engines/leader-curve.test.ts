import { describe, expect, it } from 'vitest'
import {
  analyzeLeaderVsPolymarket,
  buildCryptoLeaderCurve,
  buildEsportsSiblingLeaderCurve,
  computeNext30sTargetProb,
} from './leader-curve'
import { analyzeEsportsAdversarialTraps } from './esports-quant'

describe('Real Causal Leader Curve Engine', () => {
  it('converts historical Binance spot klines from t_0 -> NOW into exact digital-option probability curve', () => {
    const t0 = 1_700_000_000_000
    const endDateMs = t0 + 3_600_000
    const strikePrice = 100_000
    const klines = Array.from({ length: 40 }, (_, i) => ({
      t: t0 + i * 60_000,
      close: 99_200 + i * 50, // rises steadily from $99.2k -> $101.15k across $100k strike
    }))

    const curve = buildCryptoLeaderCurve({
      klines,
      strikePrice,
      endDateMs,
      isAboveStrike: true,
    })

    expect(curve).toHaveLength(40)
    expect(curve[0].p).toBeLessThan(0.45)
    expect(curve[curve.length - 1].p).toBeGreaterThan(0.75)
    // Monotonic upward trend as spot crosses strike
    expect(curve[39].p).toBeGreaterThan(curve[20].p)
    expect(curve[20].p).toBeGreaterThan(curve[0].p)
  })

  it('inverts liquid Match Winner curve from t_0 -> NOW into implied Map Winner, O/U 2.5, and -1.5 Handicap curves', () => {
    const t0 = 1_700_000_000_000
    const matchWinnerCurve = [
      { t: t0, p: 0.50 },
      { t: t0 + 60_000, p: 0.65 },
      { t: t0 + 120_000, p: 0.784 }, // Bo3 series prob for pMap = 0.70 -> 0.7^2 * (3 - 2*0.7) = 0.784
    ]

    const mapImplied = buildEsportsSiblingLeaderCurve({
      parentPoints: matchWinnerCurve,
      relation: 'match_to_map',
      bestOf: 3,
    })
    expect(mapImplied[0].p).toBeCloseTo(0.50, 2)
    expect(mapImplied[2].p).toBeCloseTo(0.70, 2)

    const over25 = buildEsportsSiblingLeaderCurve({
      parentPoints: matchWinnerCurve,
      relation: 'match_to_total_maps_over',
      bestOf: 3,
      line: 2.5,
    })
    // At pMap = 0.5 -> P(3 maps) = 2 * 0.5 * 0.5 = 0.50; at pMap = 0.7 -> 2 * 0.7 * 0.3 = 0.42
    expect(over25[0].p).toBeCloseTo(0.50, 2)
    expect(over25[2].p).toBeCloseTo(0.42, 2)

    const sweepHandicap = buildEsportsSiblingLeaderCurve({
      parentPoints: matchWinnerCurve,
      relation: 'match_to_handicap_a',
      bestOf: 3,
      line: -1.5,
    })
    // At pMap = 0.7 -> P(2-0 sweep) = 0.49
    expect(sweepHandicap[2].p).toBeCloseTo(0.49, 2)
  })

  it('empirically detects LEADER_LEADS and proves high catch-up hit rate when Polymarket lags leader by 1 bar', () => {
    const t0 = 1_700_000_000_000
    const leaderPts = Array.from({ length: 50 }, (_, i) => ({
      t: t0 + i * 5_000,
      p: Math.max(0.15, Math.min(0.85, 0.50 + 0.22 * Math.sin(i * 0.35))),
    }))
    // Polymarket lags the external leader by 1 bar (5 seconds)
    const polyPts = leaderPts.map((pt, i) => ({
      t: pt.t,
      p: i === 0 ? pt.p : leaderPts[i - 1].p,
    }))

    const analysis = analyzeLeaderVsPolymarket({
      leader: {
        id: 'binance_btc',
        label: 'Binance BTC Spot',
        kind: 'crypto_binance',
        detail: 'BTCUSDT -> TWAP digital prob',
        points: leaderPts,
      },
      polyPoints: polyPts,
    })

    expect(analysis.ready).toBe(true)
    expect(analysis.leadStatus).toBe('LEADER_LEADS')
    expect(analysis.bestLagBars).toBe(1)
    expect(analysis.bestLagSec).toBe(5)
    expect(analysis.peakCorr).toBeGreaterThan(0.95)
    expect(analysis.catchupEvents).toBeGreaterThanOrEqual(5)
    expect(analysis.catchupRatePct).toBeGreaterThanOrEqual(85)
  })

  it('removes steady cross-venue basis offset (-4c) via online RLS while surfacing genuine sudden external moves', () => {
    const t0 = 1_700_000_000_000
    // Simulate BO3 Sharp Odds sitting ~4c below Polymarket across 30 aligned 5s ticks
    const leaderPts = Array.from({ length: 30 }, (_, i) => ({
      t: t0 + i * 5_000,
      p: 0.56 + (i / 29) * 0.05, // 56.0% -> 61.0%
    }))
    const polyPts = leaderPts.map((pt) => ({
      t: pt.t,
      p: pt.p + 0.04, // steady +4.0c venue basis offset (60.0% -> 65.0%)
    }))

    const steady = analyzeLeaderVsPolymarket({
      leader: {
        id: 'sharp_odds',
        label: 'Sharp Sportsbook Odds (BO3)',
        kind: 'sharp_odds',
        detail: '1s recorded',
        points: leaderPts,
      },
      polyPoints: polyPts,
      currentPolyProb: 0.65,
      currentLeaderProb: 0.61,
    })

    expect(steady.ready).toBe(true)
    expect(steady.meanAbsGapCents).toBeGreaterThan(3.5)
    // Online basis calibration collapses the steady 4c offset down toward 0c
    expect(steady.calibratedMaeCents).toBeLessThan(1.0)
    expect(Math.abs(steady.calibratedGapCents)).toBeLessThan(0.8)
    expect(steady.learnedBasisCents).toBeGreaterThan(3.0)
    expect(steady.direction).toBe('BALANCED')

    // Now simulate a genuine sudden +5c jump in the leader at NOW while Poly is still at 65.0%
    const jumped = analyzeLeaderVsPolymarket({
      leader: {
        id: 'sharp_odds',
        label: 'Sharp Sportsbook Odds (BO3)',
        kind: 'sharp_odds',
        detail: '1s recorded',
        points: leaderPts,
      },
      polyPoints: polyPts,
      currentPolyProb: 0.65,
      currentLeaderProb: 0.66, // +5c jump from 61% -> 66%, so calibrated target is ~70%
    })
    expect(jumped.calibratedGapCents).toBeGreaterThan(3.5)
    expect(jumped.direction).toBe('BUY')
  })

  it('computes explicit Next-30s target when leader leads and gates to NO_LEAD_POLY_AHEAD when Polymarket leads free feed', () => {
    const t0 = 1_700_000_000_000
    // Case A: Polymarket moves FIRST, free esports feed lags by 1 bar
    const polyLeadsPts = Array.from({ length: 40 }, (_, i) => ({
      t: t0 + i * 5_000,
      p: Math.max(0.15, Math.min(0.85, 0.50 + 0.18 * Math.sin(i * 0.4))),
    }))
    const laggingFeedPts = polyLeadsPts.map((pt, i) => ({
      t: pt.t,
      p: i === 0 ? pt.p : polyLeadsPts[i - 1].p,
    }))
    const lagAnalysis = analyzeLeaderVsPolymarket({
      leader: {
        id: 'sharp_odds',
        label: 'Sharp Sportsbook Odds (BO3)',
        kind: 'sharp_odds',
        detail: '1s recorded',
        points: laggingFeedPts,
      },
      polyPoints: polyLeadsPts,
      currentPolyProb: 0.645,
      currentLeaderProb: 0.59,
    })
    expect(lagAnalysis.leadStatus).toBe('POLY_LEADS')

    const gatedTarget = computeNext30sTargetProb({
      currentPolyProb: 0.645,
      leaderAnalysis: lagAnalysis,
      feedLagStatus: 'BOOK_LEADS',
      feedLagMs: -3800,
      micro: { bookTrust: 0.13, microMinusMidCents: 0.3, ofiZScore: 0.0 },
    })
    expect(gatedTarget.hasGenuineLead).toBe(false)
    expect(gatedTarget.status).toBe('NO_LEAD_POLY_AHEAD')
    expect(gatedTarget.deltaCents).toBeCloseTo(0, 4)
    expect(gatedTarget.targetProb).toBeCloseTo(0.645, 4)

    // Case B: Binance spot leads Polymarket -> explicit directional Next-30s target
    const cryptoPts = Array.from({ length: 40 }, (_, i) => ({
      t: t0 + i * 5_000,
      p: Math.max(0.15, Math.min(0.85, 0.50 + 0.20 * Math.sin(i * 0.35))),
    }))
    const laggedPolyPts = cryptoPts.map((pt, i) => ({
      t: pt.t,
      p: i === 0 ? pt.p : cryptoPts[i - 1].p,
    }))
    const leadAnalysis = analyzeLeaderVsPolymarket({
      leader: {
        id: 'crypto_binance',
        label: 'Binance BTC Spot',
        kind: 'crypto_binance',
        detail: 'WS',
        points: cryptoPts,
      },
      polyPoints: laggedPolyPts,
      currentPolyProb: 0.55,
      currentLeaderProb: 0.61,
    })
    const liveTarget = computeNext30sTargetProb({
      currentPolyProb: 0.55,
      leaderAnalysis: leadAnalysis,
    })
    expect(liveTarget.hasGenuineLead).toBe(true)
    expect(liveTarget.status).toBe('ACTIONABLE_LEAD')
    expect(liveTarget.targetProb).toBeGreaterThan(0.58)
    expect(liveTarget.deltaCents).toBeGreaterThan(3.0)
  })

  it('suppresses false STALE_BOOK_SNIPE alerts when BOOK_LEADS or at CS2 Rd 0-0 map break', () => {
    const trapsBookLeads = analyzeEsportsAdversarialTraps({
      game: 'cs2',
      mapName: 'nuke',
      roundScore: [5, 4],
      mapScore: [1, 1],
      bestOf: 3,
      marketMidProb: 0.645,
      bestBid: 0.64,
      bestAsk: 0.65,
      exogenousProb: 0.554,
      fillableBidUsd: 1019,
      feedLagStatus: 'BOOK_LEADS',
      feedLagMs: -3800,
    })
    expect(trapsBookLeads.some((t) => t.id === 'STALE_BOOK_SNIPE')).toBe(false)

    const trapsZeroZero = analyzeEsportsAdversarialTraps({
      game: 'cs2',
      mapName: 'nuke',
      roundScore: [0, 0],
      mapScore: [1, 1],
      bestOf: 3,
      marketMidProb: 0.645,
      bestBid: 0.64,
      bestAsk: 0.65,
      exogenousProb: 0.554,
      fillableBidUsd: 1019,
      feedLagStatus: 'SYNCED',
      feedLagMs: 0,
    })
    expect(trapsZeroZero.some((t) => t.id === 'STALE_BOOK_SNIPE')).toBe(false)
  })

  it('discovers WHICH factor (Orderbook Imbalance + Whale Flow) drives the deviation and self-implements weights to shrink gap toward 0c', () => {
    const t0 = 1_700_000_000_000
    // External leader stays around 65%, while Polymarket moves strongly with Orderbook Imbalance (-0.70 -> +0.70)
    const leaderPts = Array.from({ length: 40 }, (_, i) => ({
      t: t0 + i * 2_000,
      p: 0.65 + 0.02 * Math.sin(i * 0.2),
    }))
    const microHistory = leaderPts.map((pt, i) => {
      const imb = i < 20 ? 0.55 * Math.sin(i * 0.5) : -0.70 // crashes to -70% in second half (like user's screenshot!)
      return {
        t: pt.t,
        imb,
        microDeltaCents: imb * 1.4,
        spread: 0.02,
        bidUsd: imb >= 0 ? 1200 : 250,
        askUsd: imb >= 0 ? 250 : 1200,
      }
    })
    // True Polymarket curve = leader shifted strongly by orderbook imbalance
    const polyPts = leaderPts.map((pt, i) => {
      const imb = microHistory[i].imb
      const zLdr = Math.log(pt.p / (1 - pt.p))
      const zPoly = zLdr + 0.65 * imb
      const pPoly = 1 / (1 + Math.exp(-zPoly))
      return { t: pt.t, p: pPoly }
    })

    const curPoly = polyPts[polyPts.length - 1].p
    const curLeader = leaderPts[leaderPts.length - 1].p
    const analysis = analyzeLeaderVsPolymarket({
      leader: {
        id: 'sharp_odds',
        label: 'Sharp Sportsbook Odds (BO3)',
        kind: 'sharp_odds',
        detail: '1s recorded',
        points: leaderPts,
      },
      polyPoints: polyPts,
      currentPolyProb: curPoly,
      currentLeaderProb: curLeader,
      microHistory,
      currentMicro: {
        imb: -0.70,
        microDeltaCents: -1.0,
        bidUsd: 250,
        askUsd: 1200,
      },
    })

    expect(analysis.ready).toBe(true)
    // Raw leader had a huge ~8-10c gap; multi-factor self-learner collapses MAE dramatically toward 0
    expect(analysis.meanAbsGapCents).toBeGreaterThan(5.0)
    expect(analysis.calibratedMaeCents).toBeLessThan(analysis.meanAbsGapCents * 0.45)
    expect(analysis.deviationReductionPct).toBeGreaterThanOrEqual(55)
    expect(Math.abs(analysis.calibratedGapCents)).toBeLessThan(2.5)

    // Orderbook Imbalance is discovered as an active negative contributor explaining the downward gap
    const imbFactor = analysis.learnedFactors.find((f) => f.id === 'orderbook_imbalance')
    expect(imbFactor).toBeDefined()
    expect(imbFactor!.active).toBe(true)
    expect(imbFactor!.corrWithGap).toBeGreaterThan(0.75)
    expect(imbFactor!.contributionCents).toBeLessThan(-1.5)
  })
})
