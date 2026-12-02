import { describe, expect, it } from 'vitest'
import { computeBehaviouralBiases } from './behavioural-biases'
import {
  computeCrossVenueConsensus,
  devigPower,
  devigShin,
  evaluateNegRiskConsistency,
} from './cross-venue-negrisk'
import { computeMakerQuotes, estimateQueueFillProbability } from './market-maker'
import type { MarkoutSummary } from './markouts'
import type { TruthEstimate } from './truth-engine'

function makeTruth(overrides: Partial<TruthEstimate> = {}): TruthEstimate {
  return {
    fair: 0.60,
    ci80: [0.58, 0.62],
    sigmaCents: 1.5,
    varianceLogit: 0.002,
    sources: [],
    regime: 'LIVE_CALM',
    regimeReason: 'Calm market',
    allowTaker: true,
    allowPassiveQuoting: true,
    modelLeadsBook: true,
    dislocationAuthorized: true,
    kellyShrinkage: 0.8,
    updatedAt: 1_796_600_000_000,
    ...overrides,
  }
}

function makeMarkouts(overrides: Partial<MarkoutSummary> = {}): MarkoutSummary {
  const zeroH = {
    label: '5s' as const,
    horizonMs: 5000,
    samples: 10,
    meanCents: 0,
    medianCents: 0,
    volumeWeightedCents: 0,
    buyMeanCents: 0,
    sellMeanCents: 0,
    informedHitRate: 0.4,
    sizeBuckets: [],
  }
  return {
    available: true,
    primaryHorizon: '5s',
    primaryMeanCents: 0.1,
    primaryMedianCents: 0.05,
    primaryVolumeWeightedCents: 0.1,
    adverseSelectionCents: 0.1,
    toxicityPercentile: 25,
    regime: 'CALM_MAKER',
    totalTradesObserved: 15,
    totalScoredPrimary: 10,
    horizons: {
      '1s': { ...zeroH, label: '1s', horizonMs: 1000 },
      '5s': zeroH,
      '30s': { ...zeroH, label: '30s', horizonMs: 30000 },
      '2m': { ...zeroH, label: '2m', horizonMs: 120000 },
    },
    detail: 'Calm maker regime',
    ...overrides,
  }
}

describe('Cross-venue de-vig & negRisk consistency (§8.4 & §8.6)', () => {
  it('computes exact Shin and Power de-vig probabilities summing to 1 and shifting longshots down vs naive scaling', () => {
    // Favourite 1.25 (0.80 implied) vs Longshot 4.00 (0.25 implied), sum = 1.05
    const odds = [1.25, 4.0]
    const prop = [0.8 / 1.05, 0.25 / 1.05] // [0.7619, 0.2381]
    const shin = devigShin(odds)
    const power = devigPower(odds)

    expect(shin[0] + shin[1]).toBeCloseTo(1, 7)
    expect(power[0] + power[1]).toBeCloseTo(1, 7)
    // Both Shin and Power trim more vig from the longshot than proportional normalization
    expect(shin[1]).toBeLessThan(prop[1])
    expect(power[1]).toBeLessThan(prop[1])
    expect(shin[0]).toBeGreaterThan(prop[0])
  })

  it('gates cross-venue consensus edge on quadratic fee and lead-lag direction', () => {
    const quotes = [
      { source: 'pinnacle', decimalOdds: [1.50, 2.75], targetIndex: 0 }, // Shin ~0.642
      { source: 'betfair', decimalOdds: [1.52, 2.72], targetIndex: 0 },
    ]

    const leading = computeCrossVenueConsensus({
      quotes,
      polymarketMid: 0.58,
      polymarketFeeRate: 0.02,
      method: 'shin',
      venueLeadMs: 1_500,
    })
    expect(leading.consensusProb).toBeGreaterThan(0.62)
    expect(leading.netEdgeCents).toBeGreaterThan(2)
    expect(leading.actionableLead).toBe(true)

    const lagging = computeCrossVenueConsensus({
      quotes,
      polymarketMid: 0.58,
      polymarketFeeRate: 0.02,
      method: 'shin',
      venueLeadMs: -800,
    })
    expect(lagging.crossVenueLeads).toBe(false)
    expect(lagging.actionableLead).toBe(false)
  })

  it('detects Buy-All-YES set arbs and negRisk Convert arbs while rejecting fee-eroded arbs', () => {
    // 3 mutually exclusive outcomes asking 0.30 + 0.32 + 0.33 = 0.95 -> +5¢ Buy-Set arb
    const buySet = evaluateNegRiskConsistency({
      negRiskEnabled: true,
      legs: [
        { marketId: 'm1', label: 'A', bestBid: 0.29, bestAsk: 0.30, askSize: 80 },
        { marketId: 'm2', label: 'B', bestBid: 0.31, bestAsk: 0.32, askSize: 90 },
        { marketId: 'm3', label: 'C', bestBid: 0.32, bestAsk: 0.33, askSize: 60 },
      ],
    })
    expect(buySet.buySetArb).toBe(true)
    expect(buySet.recommendedRoute).toBe('BUY_SET')
    expect(buySet.buySetNetEdgeCents).toBeCloseTo(5.0, 2)
    expect(buySet.legResiduals).toHaveLength(3)

    // Convert arb: bids sum to 0.35 + 0.36 + 0.35 = 1.06 -> +6¢ convert arb
    const convertSet = evaluateNegRiskConsistency({
      negRiskEnabled: true,
      convertAdapterSupported: true,
      legs: [
        { marketId: 'm1', label: 'A', bestBid: 0.35, bestAsk: 0.37, bidSize: 40 },
        { marketId: 'm2', label: 'B', bestBid: 0.36, bestAsk: 0.38, bidSize: 55 },
        { marketId: 'm3', label: 'C', bestBid: 0.35, bestAsk: 0.37, bidSize: 70 },
      ],
    })
    expect(convertSet.convertArb).toBe(true)
    expect(convertSet.recommendedRoute).toBe('CONVERT_SELL')
    expect(convertSet.convertNetEdgeCents).toBeCloseTo(6.0, 2)

    // Thin 1¢ discount wiped out by 2% fees across 3 legs
    const eroded = evaluateNegRiskConsistency({
      negRiskEnabled: true,
      legs: [
        { marketId: 'm1', label: 'A', bestBid: 0.32, bestAsk: 0.33, feeRate: 0.025, askSize: 50 },
        { marketId: 'm2', label: 'B', bestBid: 0.32, bestAsk: 0.33, feeRate: 0.025, askSize: 50 },
        { marketId: 'm3', label: 'C', bestBid: 0.32, bestAsk: 0.33, feeRate: 0.025, askSize: 50 },
      ],
    })
    expect(eroded.buySetArb).toBe(false)
    expect(eroded.hasArbitrage).toBe(false)
  })
})

describe('Behavioural biases engine (Factor #9)', () => {
  it('applies negative FLB shift to longshots and positive shift to heavy favourites', () => {
    const longshot = computeBehaviouralBiases({ midpoint: 0.10, category: 'GENERAL' })
    const favorite = computeBehaviouralBiases({ midpoint: 0.90, category: 'GENERAL' })

    expect(longshot.flbAdjustmentCents).toBeLessThan(-1)
    expect(favorite.flbAdjustmentCents).toBeGreaterThan(1)
  })

  it('detects retail overreaction fades but suppresses them when sharp wallets or private info align', () => {
    const fade = computeBehaviouralBiases({
      midpoint: 0.56,
      midMoveCents: 6.0,
      modelMoveCents: 0.5,
      sharpWalletFlowAligned: false,
      privateInfoWarning: false,
    })
    expect(fade.tradeableFade).toBe(true)
    expect(fade.overreactionFadeCents).toBeLessThan(-2)
    expect(fade.suppressedByInformedFlow).toBe(false)

    const suppressed = computeBehaviouralBiases({
      midpoint: 0.56,
      midMoveCents: 6.0,
      modelMoveCents: 0.5,
      sharpWalletFlowAligned: true,
      privateInfoWarning: false,
    })
    expect(suppressed.suppressedByInformedFlow).toBe(true)
    expect(suppressed.tradeableFade).toBe(false)
    expect(suppressed.overreactionFadeCents).toBe(0)
  })

  it('flags imminent psychological round-number breakouts under heavy OFI pressure', () => {
    const res = computeBehaviouralBiases({
      midpoint: 0.745,
      bestBid: 0.74,
      bestAsk: 0.75,
      ofiZ: 2.4,
    })
    expect(res.roundNumberWall).not.toBeNull()
    expect(res.roundNumberWall!.level).toBe(0.75)
    expect(res.roundNumberWall!.breakoutImminent).toBe(true)
    expect(res.roundNumberWall!.breakoutDirection).toBe('UP')
  })
})

describe('Queue, TruthEngine & Markout-Aware Maker Engine (§8.3)', () => {
  it('computes monotonic queue fill probability from flow, cancels, and queue depth', () => {
    const frontQueue = estimateQueueFillProbability(40, 2.0, 0.5, 60)
    const deepQueue = estimateQueueFillProbability(800, 2.0, 0.5, 60)
    expect(frontQueue).toBeGreaterThan(deepQueue)
    expect(frontQueue).toBeGreaterThan(0.8)
    expect(deepQueue).toBeLessThan(0.25)
  })

  it('anchors to TruthEstimate, widens for adverse selection, and earns positive EV in calm reward books', () => {
    const plan = computeMakerQuotes({
      tokenId: 't-calm',
      fairValue: 0.50,
      bestBid: 0.57,
      bestAsk: 0.63,
      tickSize: 0.01,
      rewardMaxSpread: 0.04,
      quoteUsd: 25,
      expectedRewardDailyUsd: 8,
      truthEstimate: makeTruth({ fair: 0.60, sigmaCents: 0.8 }),
      markoutSummary: makeMarkouts({ adverseSelectionCents: 0.15 }),
      queueAheadBidUsd: 50,
      queueAheadAskUsd: 50,
      orderFlowRateUsdPerSec: 3,
      cancelRatePerSec: 1,
    })

    expect(plan.pulledByRegime).toBe(false)
    expect(plan.bidEnabled).toBe(true)
    expect(plan.askEnabled).toBe(true)
    // Reservation anchored around TruthEngine 0.60 rather than stale 0.50 fairValue
    expect(plan.reservationPrice).toBeCloseTo(0.60, 2)
    expect(plan.qualifiesForRewards).toBe(true)
    expect(plan.makerEv.positiveEv).toBe(true)
    expect(plan.makerEv.netMakerEvCents).toBeGreaterThan(0.5)
  })

  it('pulls both sides immediately under EVENT_SHOCK, toxic markouts, or large sibling jumps', () => {
    const shock = computeMakerQuotes({
      tokenId: 't-shock',
      fairValue: 0.55,
      bestBid: 0.53,
      bestAsk: 0.57,
      truthEstimate: makeTruth({ fair: 0.55, regime: 'EVENT_SHOCK', allowPassiveQuoting: false }),
      markoutSummary: makeMarkouts(),
    })
    expect(shock.pulledByRegime).toBe(true)
    expect(shock.bidEnabled).toBe(false)
    expect(shock.askEnabled).toBe(false)

    const siblingShock = computeMakerQuotes({
      tokenId: 't-sib',
      fairValue: 0.55,
      bestBid: 0.53,
      bestAsk: 0.57,
      truthEstimate: makeTruth({ fair: 0.55 }),
      markoutSummary: makeMarkouts(),
      siblingJumpCents: 4.5,
    })
    expect(siblingShock.pulledByRegime).toBe(true)
    expect(siblingShock.bidEnabled).toBe(false)
    expect(siblingShock.askEnabled).toBe(false)
  })
})
