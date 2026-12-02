import { describe, expect, it } from 'vitest'
import {
  checkMinOrderSize,
  computeMakerQuotePrice,
  estimateInPlayDelayCost,
  getPolymarketDisplayedPrice,
  polymarketEffectiveFeePct,
  polymarketMakerFeeCents,
  polymarketTakerFeeCents,
  polymarketTakerFeeUsd,
  resolveMarketFriction,
  roundToTick,
} from './fees'
import { computeEventReactionWindow, evaluateExecutionDecision } from './quant-alpha'
import { analyzeEsportsAdversarialTraps } from './esports-quant'
import { processMarketWsMessage, projectBook } from '../hooks/usePolymarketLiveStream'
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

describe('Polymarket quadratic taker fee curve', () => {
  it('peaks strictly at p = 0.50 and is symmetric around 0.50', () => {
    const bps = 500 // 5% sports feeRate
    const at50 = polymarketTakerFeeCents(0.50, bps)
    expect(at50).toBeCloseTo(1.25, 6) // 0.05 * 0.5 * 0.5 * 100 = 1.25c/share

    expect(polymarketTakerFeeCents(0.10, bps)).toBeCloseTo(0.45, 6)
    expect(polymarketTakerFeeCents(0.90, bps)).toBeCloseTo(0.45, 6)
    expect(polymarketTakerFeeCents(0.25, bps)).toBeCloseTo(polymarketTakerFeeCents(0.75, bps), 8)
    expect(at50).toBeGreaterThan(polymarketTakerFeeCents(0.40, bps))
    expect(at50).toBeGreaterThan(polymarketTakerFeeCents(0.60, bps))
  })

  it('computes exact USD fee for 100 shares in sports markets and returns 0 when fee-free or maker', () => {
    expect(polymarketTakerFeeUsd(0.50, 100, 500)).toBeCloseTo(1.25, 6)
    expect(polymarketTakerFeeUsd(0.10, 100, 500)).toBeCloseTo(0.45, 6)
    expect(polymarketTakerFeeCents(0.50, 0)).toBe(0)
    expect(polymarketMakerFeeCents(0.50)).toBe(0)
    // Effective fee % of spent capital: feeRate * (1 - p) -> 5% * 0.5 = 2.5% at 50c
    expect(polymarketEffectiveFeePct(0.50, 500)).toBeCloseTo(2.5, 6)
  })
})

describe('resolveMarketFriction precedence & normalization', () => {
  it('follows WS_LIVE > CLOB_API > GAMMA > CATEGORY_DEFAULT for feeRateBps', () => {
    expect(
      resolveMarketFriction({
        wsFeeRateBps: 500,
        clobTakerBaseFeeBps: 300,
        gammaFeeRateBps: 100,
        categoryHint: 'GENERAL',
      }),
    ).toMatchObject({ takerFeeRateBps: 500, feeSource: 'WS_LIVE' })

    expect(
      resolveMarketFriction({
        wsFeeRateBps: null,
        clobTakerBaseFeeBps: 300,
        gammaFeeRateBps: 100,
        categoryHint: 'GENERAL',
      }),
    ).toMatchObject({ takerFeeRateBps: 300, feeSource: 'CLOB_API' })

    expect(
      resolveMarketFriction({
        wsFeeRateBps: null,
        clobTakerBaseFeeBps: null,
        gammaFeeRateBps: 150,
        categoryHint: 'ESPORTS',
      }),
    ).toMatchObject({ takerFeeRateBps: 150, feeSource: 'GAMMA' })

    expect(
      resolveMarketFriction({
        wsFeeRateBps: null,
        clobTakerBaseFeeBps: null,
        gammaFeeRateBps: null,
        categoryHint: 'ESPORTS',
      }),
    ).toMatchObject({ takerFeeRateBps: 500, feeSource: 'CATEGORY_DEFAULT' })
  })

  it('preserves explicit 0 fee from WS or CLOB without falling back to category default', () => {
    const res = resolveMarketFriction({
      wsFeeRateBps: 0,
      clobTakerBaseFeeBps: 500,
      categoryHint: 'SPORTS',
    })
    expect(res.takerFeeRateBps).toBe(0)
    expect(res.feeSource).toBe('WS_LIVE')
  })

  it('normalizes rewardsMaxSpread from cents (>1) to decimal and resolves tick/delay/minShares', () => {
    const res = resolveMarketFriction({
      wsTickSize: 0.001,
      clobTickSize: 0.01,
      clobMinOrderShares: 10,
      clobSecondsDelay: 3,
      rewardsMaxSpread: 3.5,
      rewardsMinSize: 20,
      negRisk: true,
    })
    expect(res.tickSize).toBe(0.001)
    expect(res.minOrderShares).toBe(10)
    expect(res.secondsDelay).toBe(3)
    expect(res.rewardsMaxSpread).toBeCloseTo(0.035, 6)
    expect(res.rewardsMinSize).toBe(20)
    expect(res.negRisk).toBe(true)
  })
})

describe('In-play delay, displayed-price rule, tick rounding, and min order size', () => {
  it('increases delay cost, lowers fillProb, and blocks sniping when secondsDelay >= 2', () => {
    const d0 = estimateInPlayDelayCost({ secondsDelay: 0, spread: 0.02, toxicity: 0.4 })
    const d1 = estimateInPlayDelayCost({ secondsDelay: 1, spread: 0.02, toxicity: 0.4 })
    const d3 = estimateInPlayDelayCost({ secondsDelay: 3, spread: 0.02, toxicity: 0.4 })

    expect(d0.delayCostCents).toBe(0)
    expect(d0.canSnipeStaleBook).toBe(true)
    expect(d1.canSnipeStaleBook).toBe(true)
    expect(d3.canSnipeStaleBook).toBe(false)
    expect(d3.delayCostCents).toBeGreaterThan(d1.delayCostCents)
    expect(d3.takerFillProb).toBeLessThan(d1.takerFillProb)
  })

  it('switches displayedPrice to LAST_TRADE with chartPaintRisk when spread > 10c', () => {
    const tight = getPolymarketDisplayedPrice({ bestBid: 0.45, bestAsk: 0.55, lastTradePrice: 0.70 })
    expect(tight.mode).toBe('MIDPOINT')
    expect(tight.displayedPrice).toBeCloseTo(0.50, 6)
    expect(tight.chartPaintRisk).toBe(false)

    const wide = getPolymarketDisplayedPrice({ bestBid: 0.40, bestAsk: 0.60, lastTradePrice: 0.72 })
    expect(wide.mode).toBe('LAST_TRADE')
    expect(wide.displayedPrice).toBeCloseTo(0.72, 6)
    expect(wide.chartPaintRisk).toBe(true)
  })

  it('rounds prices and builds maker quotes for both 0.01 and 0.001 tick sizes', () => {
    expect(roundToTick(0.514, 0.01)).toBe(0.51)
    expect(roundToTick(0.9544, 0.001)).toBe(0.954)

    expect(computeMakerQuotePrice({ side: 'BUY', bestBid: 0.50, bestAsk: 0.52, tickSize: 0.01 })).toBe(0.51)
    expect(computeMakerQuotePrice({ side: 'BUY', bestBid: 0.50, bestAsk: 0.51, tickSize: 0.01 })).toBe(0.50)

    expect(computeMakerQuotePrice({ side: 'BUY', bestBid: 0.950, bestAsk: 0.954, tickSize: 0.001 })).toBe(0.951)
    expect(computeMakerQuotePrice({ side: 'SELL', bestBid: 0.950, bestAsk: 0.954, tickSize: 0.001 })).toBe(0.953)
  })

  it('enforces CLOB minimum share threshold in checkMinOrderSize', () => {
    const fail = checkMinOrderSize(2.0, 0.50, 5) // 4 shares < 5
    expect(fail.ok).toBe(false)
    expect(fail.minUsdRequired).toBe(2.5)

    const pass = checkMinOrderSize(3.0, 0.50, 5) // 6 shares >= 5
    expect(pass.ok).toBe(true)
  })
})

describe('Friction integration in execution decisions, reaction window, traps, and WS stream', () => {
  it('uses 0.001 tickSize in MAKER quotes near extremes and records fee & delay metadata', () => {
    const book = makeBook(
      [[0.950, 1000]],
      [[0.956, 1000]],
    )
    const dec = evaluateExecutionDecision({
      book,
      fairProb: 0.972,
      vpin: 0.30,
      conviction: 60,
      takerFeeBps: 500,
      tickSize: 0.001,
      secondsDelay: 0,
      bankrollUsd: 500,
      maxTradeUsd: 100,
    })
    expect(dec.action).toBe('MAKER_BUY')
    expect(dec.targetPrice).toBe(0.951)
    expect(dec.feeRateBps).toBe(500)
    expect(dec.tickSize).toBe(0.001)
  })

  it('blocks marginal taker trade under 5% sports feeRate + 3s delay when 0% fee would take', () => {
    const book = makeBook(
      [[0.49, 1000]],
      [[0.51, 1000]],
    )
    const zeroFeeInstant = evaluateExecutionDecision({
      book,
      fairProb: 0.535, // +2.5c gross above 51c ask
      vpin: 0.50,
      conviction: 65,
      sweepDetected: true,
      takerFeeBps: 0,
      secondsDelay: 0,
      bankrollUsd: 500,
      maxTradeUsd: 100,
    })
    const sportsDelayed = evaluateExecutionDecision({
      book,
      fairProb: 0.535, // +2.5c gross - ~1.25c fee - ~1.0c delay = <0.3c net!
      vpin: 0.50,
      conviction: 65,
      sweepDetected: true,
      takerFeeBps: 500,
      secondsDelay: 3,
      bankrollUsd: 500,
      maxTradeUsd: 100,
    })

    expect(zeroFeeInstant.action).toBe('TAKER_BUY')
    // Under 5% fee + 3s in-play delay, taker is blocked and falls back to passive MAKER_BUY
    expect(sportsDelayed.action).toBe('MAKER_BUY')
    expect(sportsDelayed.secondsDelay).toBe(3)

    // When VPIN is toxic (no passive quoting) and delay+fee eat the edge, returns NO_TRADE with delayCostCents > 0
    const toxicDelayed = evaluateExecutionDecision({
      book,
      fairProb: 0.535,
      vpin: 0.78,
      conviction: 65,
      sweepDetected: true,
      takerFeeBps: 500,
      secondsDelay: 3,
      bankrollUsd: 500,
      maxTradeUsd: 100,
    })
    expect(toxicDelayed.action).toBe('NO_TRADE')
    expect(toxicDelayed.delayCostCents).toBeGreaterThan(0)
  })

  it('suppresses SNIPE_OPEN and STALE_BOOK_SNIPE when secondsDelay >= 2', () => {
    const now = 1_700_000_000_000
    const win = computeEventReactionWindow({
      now,
      lastEventChangeAt: now - 2_000,
      lastBookMoveAt: now - 8_000,
      exogenousProb: 0.65,
      bestBid: 0.55,
      bestAsk: 0.57,
      fillableBidUsd: 300,
      fillableAskUsd: 300,
      cancelSkew: 0,
      secondsDelay: 3,
    })
    expect(win.state).toBe('MAKERS_FADED')
    expect(win.detail).toContain('order delay')

    const traps = analyzeEsportsAdversarialTraps({
      game: 'cs2',
      marketMidProb: 0.56,
      bestBid: 0.55,
      bestAsk: 0.57,
      exogenousProb: 0.65,
      fillableAskUsd: 300,
      fillableBidUsd: 300,
      cancelSkew: 0,
      secondsDelay: 3,
    })
    expect(traps.some((t) => t.id === 'STALE_BOOK_SNIPE')).toBe(false)
    expect(traps.some((t) => t.id === 'MAKERS_FADED' && t.title.includes('Delay'))).toBe(true)
  })

  it('captures live fee_rate_bps from WS last_trade_price frames into LiveTokenStreamState', () => {
    const books = new Map()
    const tracked = new Set(['tok-yes'])
    processMarketWsMessage(
      JSON.stringify([
        {
          event_type: 'book',
          asset_id: 'tok-yes',
          bids: [{ price: '0.49', size: '500' }],
          asks: [{ price: '0.51', size: '500' }],
          tick_size: '0.01',
          timestamp: '1700000000000',
        },
        {
          event_type: 'last_trade_price',
          asset_id: 'tok-yes',
          price: '0.50',
          size: '40',
          side: 'BUY',
          fee_rate_bps: '500',
          timestamp: '1700000000500',
        },
      ]),
      books,
      tracked,
      1700000000600,
    )

    const projected = projectBook('tok-yes', books.get('tok-yes')!)
    expect(projected.feeRateBps).toBe(500)
    expect(projected.tickSize).toBe(0.01)
    expect(projected.recentTrades[0].feeRateBps).toBe(500)
  })
})
