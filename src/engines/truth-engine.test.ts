import { describe, expect, it } from 'vitest'
import { detectMarketRegime } from './regime'
import { fuseTruthEstimate, TruthKalmanFilter } from './truth-engine'
import { computeFeedLagStats } from './feed-lag'
import { computeEventReactionWindow, evaluateExecutionDecision } from './quant-alpha'
import type { OrderBook } from '../types'

function makeBook(
  bids: Array<[number, number]>,
  asks: Array<[number, number]>,
): Pick<OrderBook, 'bids' | 'asks'> {
  return {
    bids: bids.map(([price, size]) => ({ price, size })),
    asks: asks.map(([price, size]) => ({ price, size })),
  }
}

describe('detectMarketRegime', () => {
  it('detects RESOLVED and SETTLING states cleanly', () => {
    expect(
      detectMarketRegime({
        closed: true,
        bestBid: 0.50,
        bestAsk: 0.52,
        midpoint: 0.51,
      }).regime,
    ).toBe('RESOLVED')

    const umaSettling = detectMarketRegime({
      umaResolutionStatus: 'proposed',
      bestBid: 0.94,
      bestAsk: 0.96,
      midpoint: 0.95,
    })
    expect(umaSettling.regime).toBe('SETTLING')
    expect(umaSettling.allowTaker).toBe(false)

    const pinnedSettling = detectMarketRegime({
      bestBid: 0.99,
      bestAsk: 0.999,
      midpoint: 0.9945,
    })
    expect(pinnedSettling.regime).toBe('SETTLING')
  })

  it('triggers EVENT_SHOCK on fresh feed event, sweep, wide spread, or heavy quote pull', () => {
    const delayedShock = detectMarketRegime({
      bestBid: 0.50,
      bestAsk: 0.52,
      midpoint: 0.51,
      isLiveEvent: true,
      msSinceFeedEvent: 1_500,
      secondsDelay: 3,
    })
    expect(delayedShock.regime).toBe('EVENT_SHOCK')
    expect(delayedShock.jumpMultiplier).toBeGreaterThan(4)
    expect(delayedShock.allowTaker).toBe(false)
    expect(delayedShock.allowPassiveQuoting).toBe(false)

    expect(
      detectMarketRegime({
        bestBid: 0.45,
        bestAsk: 0.55,
        midpoint: 0.50,
        cancelSkew: 0.65,
      }).regime,
    ).toBe('EVENT_SHOCK')

    expect(
      detectMarketRegime({
        bestBid: 0.50,
        bestAsk: 0.52,
        midpoint: 0.51,
        isLiveEvent: true,
      }).regime,
    ).toBe('LIVE_CALM')

    expect(
      detectMarketRegime({
        bestBid: 0.50,
        bestAsk: 0.52,
        midpoint: 0.51,
        isLiveEvent: false,
      }).regime,
    ).toBe('PRE_MATCH')
  })
})

describe('fuseTruthEstimate & TruthKalmanFilter — lag-aware logit Kalman fusion', () => {
  it('down-weights game_model when BOOK_LEADS and authorizes dislocation ONLY when FEED_LEADS or calibrated', () => {
    const now = 1_700_000_000_000
    const regime = detectMarketRegime({
      bestBid: 0.90,
      bestAsk: 0.92,
      midpoint: 0.91,
      isLiveEvent: true,
    })

    // Screenshot 2 scenario: book is at 91c, lagging free feed says 84.7% (-2.3s behind book)
    const bookLeads = computeFeedLagStats(
      [
        { ts: now - 30_000, label: '8-6' },
        { ts: now - 10_000, label: '9-6' },
      ],
      [
        { ts: now - 32_300, deltaMidCents: 4, midAfter: 0.87 },
        { ts: now - 12_300, deltaMidCents: 4, midAfter: 0.91 },
      ],
    )
    const estLagging = fuseTruthEstimate({
      now,
      microprice: 0.91,
      spread: 0.02,
      gameModelProb: 0.847,
      feedLag: bookLeads,
      regime,
    })
    expect(estLagging.modelLeadsBook).toBe(false)
    expect(estLagging.dislocationAuthorized).toBe(false)
    // Fair remains anchored near 91c book instead of getting dragged to 84.7%
    expect(estLagging.fair).toBeGreaterThan(0.895)
    const wGameLag = estLagging.sources.find((s) => s.name === 'game_model')!.weight
    const wMicroLag = estLagging.sources.find((s) => s.name === 'microprice')!.weight
    expect(wMicroLag).toBeGreaterThan(wGameLag * 5)

    // When feed genuinely leads book (+1.8s), model weight increases & dislocation is authorized
    const feedLeads = computeFeedLagStats(
      [
        { ts: now - 30_000, label: '8-6' },
        { ts: now - 10_000, label: '9-6' },
      ],
      [
        { ts: now - 28_200, deltaMidCents: 4, midAfter: 0.87 },
        { ts: now - 8_200, deltaMidCents: 4, midAfter: 0.91 },
      ],
    )
    const estLeading = fuseTruthEstimate({
      now,
      microprice: 0.91,
      spread: 0.02,
      gameModelProb: 0.847,
      feedLag: feedLeads,
      regime,
    })
    expect(estLeading.modelLeadsBook).toBe(true)
    expect(estLeading.dislocationAuthorized).toBe(true)
    expect(estLeading.fair).toBeLessThan(estLagging.fair)
  })

  it('authorizes dislocation on >=55% reliability (>=10 samples) and penalizes 41% reliability', () => {
    const now = 1_700_000_000_000
    const regime = detectMarketRegime({
      bestBid: 0.60,
      bestAsk: 0.62,
      midpoint: 0.61,
      isLiveEvent: true,
    })

    const badCal = fuseTruthEstimate({
      now,
      microprice: 0.61,
      spread: 0.02,
      gameModelProb: 0.72,
      modelReliability: 0.41,
      reliabilitySamples: 50,
      regime,
    })
    expect(badCal.dislocationAuthorized).toBe(false)
    expect(badCal.kellyShrinkage).toBe(0.45)

    const goodCal = fuseTruthEstimate({
      now,
      microprice: 0.61,
      spread: 0.02,
      gameModelProb: 0.72,
      modelReliability: 0.66,
      reliabilitySamples: 50,
      regime,
    })
    expect(goodCal.dislocationAuthorized).toBe(true)
    expect(goodCal.kellyShrinkage).toBeGreaterThanOrEqual(0.66)
  })

  it('shrinks uncertainty across LIVE_CALM ticks and reacts rapidly in EVENT_SHOCK', () => {
    const kf = new TruthKalmanFilter()
    const t0 = 1_700_000_000_000
    const calm = detectMarketRegime({ bestBid: 0.59, bestAsk: 0.61, midpoint: 0.60, isLiveEvent: true })

    const e1 = kf.update({ now: t0, microprice: 0.60, spread: 0.02, regime: calm })
    const e2 = kf.update({ now: t0 + 1_000, microprice: 0.60, spread: 0.02, regime: calm })
    const e3 = kf.update({ now: t0 + 2_000, microprice: 0.60, spread: 0.02, regime: calm })
    expect(e3.sigmaCents).toBeLessThan(e1.sigmaCents)
    expect(e3.ci80[0]).toBeLessThan(e3.fair)
    expect(e3.ci80[1]).toBeGreaterThan(e3.fair)
    expect(e2.fair).toBeCloseTo(0.60, 3)

    // Shock to 0.72 with EVENT_SHOCK regime
    const shock = detectMarketRegime({
      bestBid: 0.70,
      bestAsk: 0.74,
      midpoint: 0.72,
      isLiveEvent: true,
      msSinceFeedEvent: 500,
    })
    const e4 = kf.update({
      now: t0 + 5_000,
      microprice: 0.72,
      spread: 0.04,
      gameModelProb: 0.74,
      regime: shock,
    })
    expect(e4.fair).toBeGreaterThan(0.66)
    expect(e4.sigmaCents).toBeGreaterThan(e3.sigmaCents)
  })
})

describe('Integration: TruthEstimate gates Live Verdict & unifies fair value', () => {
  it('blocks SETTLING markets and delayed EVENT_SHOCK takers', () => {
    const now = 1_700_000_000_000
    const book = makeBook([[0.50, 1000]], [[0.52, 1000]])

    const settlingTruth = fuseTruthEstimate({
      now,
      microprice: 0.99,
      spread: 0.01,
      regime: detectMarketRegime({ bestBid: 0.988, bestAsk: 0.998, midpoint: 0.993 }),
    })
    const settlingDec = evaluateExecutionDecision({
      book,
      fairProb: settlingTruth.fair,
      vpin: 0.3,
      conviction: 80,
      truthEstimate: settlingTruth,
    })
    expect(settlingDec.action).toBe('NO_TRADE')
    expect(settlingDec.rationale).toContain('SETTLING')

    const shockTruth = fuseTruthEstimate({
      now,
      microprice: 0.51,
      spread: 0.02,
      gameModelProb: 0.65,
      feedLag: computeFeedLagStats(
        [{ ts: now - 30_000, label: 'a' }, { ts: now - 10_000, label: 'b' }],
        [{ ts: now - 28_000, deltaMidCents: 4, midAfter: 0.51 }, { ts: now - 8_000, deltaMidCents: 4, midAfter: 0.51 }],
      ),
      regime: detectMarketRegime({
        bestBid: 0.50,
        bestAsk: 0.52,
        midpoint: 0.51,
        isLiveEvent: true,
        msSinceFeedEvent: 1_000,
        secondsDelay: 3,
      }),
    })
    const shockDec = evaluateExecutionDecision({
      book,
      fairProb: shockTruth.fair,
      vpin: 0.4,
      conviction: 80,
      secondsDelay: 3,
      truthEstimate: shockTruth,
    })
    expect(shockDec.action).toBe('NO_TRADE')
    expect(shockDec.regime).toBe('EVENT_SHOCK')
  })

  it('enforces EV > k * sigmaCents uncertainty band gate and shrinks Kelly size', () => {
    const now = 1_700_000_000_000
    const book = makeBook([[0.48, 2000]], [[0.52, 2000]])
    const calm = detectMarketRegime({ bestBid: 0.48, bestAsk: 0.52, midpoint: 0.50, isLiveEvent: true })

    // Wide uncertainty (wide spread / noisy model -> high sigmaCents) blocks small +2c maker edge
    const noisyTruth = fuseTruthEstimate({
      now,
      microprice: 0.512, // +2.2c above 49c maker bid -> ~2.05c net
      spread: 0.14,
      bookTrust: 0.2,
      regime: calm,
    })
    expect(noisyTruth.sigmaCents).toBeGreaterThan(3.5)

    const blocked = evaluateExecutionDecision({
      book,
      fairProb: noisyTruth.fair,
      vpin: 0.30,
      conviction: 70,
      takerFeeBps: 0,
      bankrollUsd: 1000,
      maxTradeUsd: 200,
      truthEstimate: noisyTruth,
    })
    expect(blocked.action).toBe('NO_TRADE')
    expect(blocked.rationale).toContain('uncertainty band')

    // Tight uncertainty + authorized dislocation executes with shrunk Kelly vs unshrunk
    const tightTruth = fuseTruthEstimate({
      now,
      microprice: 0.515,
      spread: 0.02,
      bookTrust: 0.95,
      gameModelProb: 0.58,
      feedLag: computeFeedLagStats(
        [{ ts: now - 30_000, label: 'a' }, { ts: now - 10_000, label: 'b' }],
        [{ ts: now - 28_000, deltaMidCents: 4, midAfter: 0.51 }, { ts: now - 8_000, deltaMidCents: 4, midAfter: 0.515 }],
      ),
      regime: calm,
    })
    const allowed = evaluateExecutionDecision({
      book,
      fairProb: tightTruth.fair,
      vpin: 0.30,
      conviction: 70,
      takerFeeBps: 0,
      bankrollUsd: 1000,
      maxTradeUsd: 200,
      truthEstimate: tightTruth,
    })
    expect(allowed.action).toBe('MAKER_BUY')
    expect(allowed.fairProb).toBeCloseTo(tightTruth.fair, 6)
    expect(allowed.fairBand80).toEqual(tightTruth.ci80)

    // Single-truth consistency with computeEventReactionWindow
    const rx = computeEventReactionWindow({
      now,
      lastEventChangeAt: null,
      lastBookMoveAt: now - 20_000,
      exogenousProb: tightTruth.fair,
      bestBid: 0.48,
      bestAsk: 0.52,
      fillableBidUsd: 500,
      fillableAskUsd: 500,
      cancelSkew: 0,
    })
    expect(rx.direction === 'HOLD' || rx.direction === allowed.direction).toBe(true)
  })
})
