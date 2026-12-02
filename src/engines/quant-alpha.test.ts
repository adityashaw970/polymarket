import { describe, expect, it } from 'vitest'
import {
  computeEventReactionWindow,
  computeHawkesAndClusters,
  computeKyleLambdaAndAbsorption,
  computeQuantLeadProjection,
  computeVsipAndVpin,
  evaluateExecutionDecision,
  invLogit,
  logit,
  mergeComplementBook,
} from './quant-alpha'
import { computeEdgeSignal } from './edge-detector'
import {
  analyzeEsportsAdversarialTraps,
  computeEventIntel,
  rankEventOpportunities,
  sideAwareMr12Prob,
} from './esports-quant'
import type { OrderBook, UserTrade } from '../types'

const NOW = 1_795_950_000_000

function makeBook(
  tokenId: string,
  bids: [number, number][],
  asks: [number, number][],
  ts = NOW,
): OrderBook {
  return {
    tokenId,
    bids: bids.map(([price, size]) => ({ price, size })),
    asks: asks.map(([price, size]) => ({ price, size })),
    timestamp: ts,
  }
}

function makeTrade(
  side: 'BUY' | 'SELL',
  price: number,
  size: number,
  ts: number,
  wallet = '0xabc',
): UserTrade {
  return {
    proxyWallet: wallet,
    conditionId: 'cond-1',
    marketId: 'mkt-1',
    marketTitle: 'Test',
    outcome: 'Yes',
    side,
    sharesTraded: size,
    pricePerShare: price,
    totalCost: price * size,
    timestamp: ts,
    hashId: `${ts}-${side}-${price}-${size}`,
  }
}

describe('quant-alpha primitives', () => {
  it('round-trips logit and invLogit cleanly', () => {
    for (const p of [0.05, 0.25, 0.5, 0.78, 0.94]) {
      expect(invLogit(logit(p))).toBeCloseTo(p, 5)
    }
  })

  it('merges YES and mirrored NO books to surface cheaper complement route', () => {
    const yesBook = makeBook('yes', [[0.50, 200]], [[0.55, 200]])
    // NO bid @ 0.47 = synthetic YES ask @ 0.53 (2c cheaper than direct YES ask 0.55!)
    const noBook = makeBook('no', [[0.47, 300]], [[0.49, 300]])

    const merged = mergeComplementBook(yesBook, noBook)
    expect(merged.syntheticBestAsk).toBeCloseTo(0.53, 4)
    expect(merged.cheaperBuyRoute).toBe('COMPLEMENT')
    expect(merged.buyImprovementCents).toBeCloseTo(2.0, 2)
  })

  it('detects split-order meta-clusters when whales slice clips within 5s', () => {
    const trades = [
      makeTrade('BUY', 0.52, 150, NOW - 4_000),
      makeTrade('BUY', 0.52, 180, NOW - 3_000),
      makeTrade('BUY', 0.53, 200, NOW - 1_500),
      makeTrade('BUY', 0.53, 170, NOW - 500),
    ]
    const res = computeHawkesAndClusters(trades, NOW, { minClusterUsd: 200 })
    expect(res.metaOrders).toHaveLength(1)
    expect(res.metaOrders[0].side).toBe('BUY')
    expect(res.metaOrders[0].printCount).toBe(4)
    expect(res.clusterNetDirection).toBeGreaterThan(0.8)
    expect(res.hawkesImbalance).toBeGreaterThan(0.2)
  })

  it('separates unsigned VPIN toxicity from directional VSIP', () => {
    const trades = Array.from({ length: 12 }, (_, i) =>
      makeTrade('SELL', 0.50, 200, NOW - (12 - i) * 1_000),
    )
    const flow = computeVsipAndVpin(trades, 10)
    expect(flow.available).toBe(true)
    expect(flow.vpin).toBeGreaterThan(0.9)
    expect(flow.vsip).toBeLessThan(-0.9)
  })

  it('detects hidden BUY iceberg absorption when sells fail to break bid', () => {
    const trades = [
      makeTrade('SELL', 0.50, 200, NOW - 8_000),
      makeTrade('SELL', 0.50, 200, NOW - 6_000),
      makeTrade('SELL', 0.50, 200, NOW - 4_000),
      makeTrade('SELL', 0.50, 200, NOW - 2_000),
    ]
    const kyle = computeKyleLambdaAndAbsorption(
      trades,
      [{ price: 0.50, size: 500 }],
      [{ price: 0.52, size: 300 }],
      NOW,
    )
    expect(kyle.absorptionDetected).toBe(true)
    expect(kyle.absorptionDirection).toBe('BUY')
    expect(kyle.signal).toBeGreaterThan(0.5)
  })

  it('forbids passive maker quoting when VPIN toxicity is high, choosing TAKER or NO_TRADE', () => {
    const book = makeBook('yes', [[0.50, 500]], [[0.53, 500]])
    const highVpinHold = evaluateExecutionDecision({
      book,
      fairProb: 0.52, // inside spread, not enough to cross 53c ask
      vpin: 0.85,
      conviction: 60,
    })
    expect(highVpinHold.vpinRegime).toBe('TOXIC_TAKER_ONLY')
    expect(highVpinHold.action).toBe('NO_TRADE')

    const highVpinTaker = evaluateExecutionDecision({
      book,
      fairProb: 0.58, // clears ask + fee
      vpin: 0.85,
      conviction: 75,
      sweepDetected: true,
    })
    expect(highVpinTaker.action).toBe('TAKER_BUY')
    expect(highVpinTaker.netEdgeCents).toBeGreaterThan(2)
    expect(highVpinTaker.recommendedUsd).toBeGreaterThan(0)
  })

  it('projects Violet Lead higher on clean OFI + ask pull + Hawkes buy burst and resists spoofs', () => {
    const clean = computeQuantLeadProjection({
      bids: [{ price: 0.50, size: 600 }, { price: 0.49, size: 400 }],
      asks: [{ price: 0.52, size: 100 }, { price: 0.53, size: 150 }],
      cleanOfi: 0.7,
      cancelSkew: 0.6,
      bidSpoofScore: 0,
      recentTrades: [
        makeTrade('BUY', 0.52, 300, NOW - 2_000),
        makeTrade('BUY', 0.52, 250, NOW - 500),
      ],
      now: NOW,
    })
    expect(clean.leadProb).toBeGreaterThan(0.515)
    expect(clean.deltaCents).toBeGreaterThan(0.5)

    const spoofed = computeQuantLeadProjection({
      bids: [{ price: 0.50, size: 600 }, { price: 0.49, size: 400 }],
      asks: [{ price: 0.52, size: 100 }, { price: 0.53, size: 150 }],
      cleanOfi: 0.7,
      cancelSkew: 0.6,
      bidSpoofScore: 0.9,
      now: NOW,
    })
    expect(spoofed.confidence).toBeLessThan(clean.confidence)
  })
})

describe('edge-detector integration', () => {
  it('produces unified 8-term edge, quantLead, and execution plan', () => {
    const prev = makeBook('tok-a', [[0.49, 100], [0.48, 200]], [[0.52, 400], [0.53, 300]], NOW - 5_000)
    const curr = makeBook('tok-a', [[0.50, 600], [0.49, 400]], [[0.52, 80], [0.53, 150]], NOW)
    const trades = Array.from({ length: 12 }, (_, i) =>
      makeTrade('BUY', 0.52, 150, NOW - (12 - i) * 800),
    )

    const res = computeEdgeSignal({
      book: curr,
      trades,
      previousBooks: [prev],
      bookBeforeLastTrade: prev,
      exogenousProb: 0.62,
      now: NOW,
    })

    expect(res.direction).toBe('BUY')
    expect(res.terms).toHaveLength(8)
    expect(res.quantLead.leadProb).toBeGreaterThan(0.52)
    expect(res.execution.action).toBe('TAKER_BUY')
    expect(res.execution.recommendedUsd).toBeGreaterThan(0)
  })
})

describe('esports-quant adversarial & event matrix', () => {
  it('accounts for Nuke CT side bias when trailing on T-side before half swap', () => {
    const tSideDown = sideAwareMr12Prob(4, 8, 'Nuke', false) // Team A started T-side, swapping to 56.5% CT!
    const ctSideDown = sideAwareMr12Prob(4, 8, 'Nuke', true) // Team A already burned CT-side
    expect(tSideDown).toBeGreaterThan(ctSideDown + 0.05)
  })

  it('flags pistol/eco overreaction and stale-ask snipe windows', () => {
    const traps = analyzeEsportsAdversarialTraps({
      game: 'cs2',
      mapName: 'Mirage',
      roundScore: [3, 0],
      marketMidProb: 0.78, // Retail over-extrapolated 3-0 pistol+eco start
      bestBid: 0.77,
      bestAsk: 0.79,
      exogenousProb: 0.65,
      fillableBidUsd: 200,
    })
    const ids = traps.map((t) => t.id)
    expect(ids).toContain('PISTOL_ECO_TRAP')
    expect(ids).toContain('STALE_BOOK_SNIPE')
  })

  it('detects Bo3 structural dislocation on Over 2.5 Maps and ranks event opportunities', () => {
    const noTradeExec = {
      action: 'NO_TRADE' as const,
      direction: 'HOLD' as const,
      route: 'DIRECT' as const,
      fairProb: 0.75,
      targetPrice: 0.75,
      executableVwap: 0.75,
      slippageCents: 0,
      grossEdgeCents: 0,
      costHurdleCents: 1,
      netEdgeCents: 0,
      recommendedUsd: 0,
      fillableNearTouchUsd: 200,
      vpinRegime: 'BALANCED' as const,
      takeProfitPrice: null,
      invalidationPrice: null,
      rationale: 'fair',
    }
    const { bestOpportunity, structuralDislocations } = rankEventOpportunities({
      matchSeriesProbTeamA: 0.75,
      teamAName: 'Vitality',
      mapScore: [0, 0],
      candidates: [
        {
          marketId: 'm1',
          marketTitle: 'Match Winner',
          question: 'Vitality vs FaZe',
          outcomeName: 'Vitality',
          tokenId: 't1',
          bestBid: 0.74,
          bestAsk: 0.76,
          midpoint: 0.75,
          execution: noTradeExec,
          conviction: 10,
          vpin: 0.3,
        },
        {
          marketId: 'm2',
          marketTitle: 'Total Maps Over/Under 2.5',
          question: 'Over 2.5 Maps',
          outcomeName: 'Over 2.5',
          tokenId: 't2',
          bestBid: 0.56,
          bestAsk: 0.58, // Way too high vs Bo3 structural fair (~44%)!
          midpoint: 0.57,
          execution: { ...noTradeExec, fairProb: 0.57, fillableNearTouchUsd: 300 },
          conviction: 20,
          vpin: 0.3,
        },
      ],
    })

    expect(structuralDislocations.length).toBeGreaterThan(0)
    expect(bestOpportunity?.marketId).toBe('m2')
    expect(bestOpportunity?.direction).toBe('SELL')
  })

  it('computes executable VWAP across multiple ask levels and sets takeProfitPrice', () => {
    const book = makeBook(
      'yes',
      [[0.49, 200]],
      [[0.51, 20], [0.53, 200]], // only $10.20 at 51c; rest walks into 53c!
    )
    const dec = evaluateExecutionDecision({
      book,
      fairProb: 0.60,
      vpin: 0.55,
      conviction: 80,
      bankrollUsd: 500,
      maxTradeUsd: 50,
      sweepDetected: true,
    })
    expect(dec.action).toBe('TAKER_BUY')
    expect(dec.executableVwap).toBeGreaterThan(0.51)
    expect(dec.slippageCents).toBeGreaterThan(0)
    expect(dec.takeProfitPrice).not.toBeNull()
  })

  it('detects SNIPE_OPEN when score moved after last book update with stale resting asks', () => {
    const win = computeEventReactionWindow({
      now: NOW,
      lastEventChangeAt: NOW - 2_500,
      lastBookMoveAt: NOW - 8_000,
      exogenousProb: 0.64,
      bestBid: 0.55,
      bestAsk: 0.57,
      fillableBidUsd: 200,
      fillableAskUsd: 180,
      cancelSkew: 0.05,
    })
    expect(win.state).toBe('SNIPE_OPEN')
    expect(win.direction).toBe('BUY')
    expect(win.isBookStaleAfterEvent).toBe(true)
    expect(win.edgeCents).toBeCloseTo(7, 1)
  })

  it('computes event-level smart imbalance without YES/NO cancellation and surfaces complete-set arb', () => {
    const intel = computeEventIntel([
      {
        marketId: 'm1',
        marketTitle: 'Match Winner',
        outcomeIndex: 0,
        outcomeName: 'Team A',
        bestBid: 0.48,
        bestAsk: 0.50,
        realBidDepthUsd: 800,
        realAskDepthUsd: 200,
        weightedImbalance: 0.60,
        ofiScore: 0.50,
        bidSpoofScore: 0,
        askSpoofScore: 0,
        whaleNetUsd: 1200,
        whaleTotalUsd: 1200,
        clusterCount: 2,
        outlierCount: 1,
        vpin: 0.5,
      },
      {
        marketId: 'm1',
        marketTitle: 'Match Winner',
        outcomeIndex: 1,
        outcomeName: 'Team B',
        bestBid: 0.45,
        bestAsk: 0.47, // 0.50 + 0.47 = 0.97 => +3c complete-set arb!
        realBidDepthUsd: 200,
        realAskDepthUsd: 800,
        weightedImbalance: -0.60,
        ofiScore: -0.50,
        bidSpoofScore: 0,
        askSpoofScore: 0,
        whaleNetUsd: -1200,
        whaleTotalUsd: 1200,
        clusterCount: 2,
        outlierCount: 1,
        vpin: 0.5,
      },
    ])
    expect(intel.smartImbalance).toBeCloseTo(0.60, 2)
    expect(intel.completeSetArb?.underroundCents).toBeCloseTo(3.0, 1)
    expect(intel.dominantWhaleDirection).toBe('BUY')
    expect(intel.whaleBookAlignment).toBe('CONFIRMING')
  })
})
