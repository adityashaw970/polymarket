import { describe, expect, it } from 'vitest'
import {
  computeMakerQuotes,
  evaluateGreenBookHedge,
  roundDownToTick,
  roundUpToTick,
} from './market-maker'
import type { MicrostructureReading } from './orderbook-microstructure'

function cleanMicro(overrides: Partial<MicrostructureReading> = {}): MicrostructureReading {
  return {
    tokenId: 't1',
    timestamp: 1_700_000_000_000,
    ofi: 0,
    rawOfiShares: 0,
    aggressorImbalance: 0,
    aggressiveBuyUsd: 0,
    aggressiveSellUsd: 0,
    tradeRatePerSec: 0,
    absorption: { direction: 'NONE', price: null, aggressorVolumeUsd: 0, retainedRatio: 0, strength: 0 },
    recentSpoofs: [],
    bidSpoofScore: 0,
    askSpoofScore: 0,
    netPressure: 0,
    buyOrderDetected: false,
    sellOrderDetected: false,
    safeToMake: true,
    reason: 'balanced book',
    ...overrides,
  }
}

describe('tick rounding', () => {
  it('aligns prices to 0.01 and 0.001 grids cleanly', () => {
    expect(roundDownToTick(0.537, 0.01)).toBeCloseTo(0.53, 6)
    expect(roundUpToTick(0.531, 0.01)).toBeCloseTo(0.54, 6)
    expect(roundDownToTick(0.9748, 0.001)).toBeCloseTo(0.974, 6)
    expect(roundUpToTick(0.9741, 0.001)).toBeCloseTo(0.975, 6)
  })
})

describe('computeMakerQuotes', () => {
  it('quotes passive two-sided liquidity around fair value inside reward spread', () => {
    const q = computeMakerQuotes({
      tokenId: 't1',
      fairValue: 0.50,
      bestBid: 0.48,
      bestAsk: 0.52,
      tickSize: 0.01,
      rewardMaxSpread: 0.03,
      microstructure: cleanMicro(),
    })

    expect(q.bidEnabled).toBe(true)
    expect(q.askEnabled).toBe(true)
    expect(q.bidPrice).toBeGreaterThanOrEqual(0.48)
    expect(q.askPrice).toBeLessThanOrEqual(0.52)
    expect(q.bidPrice!).toBeLessThan(q.askPrice!)
    expect(q.qualifiesForRewards).toBe(true)
  })

  it('skews quotes downward when holding large positive inventory', () => {
    const neutral = computeMakerQuotes({
      tokenId: 't1',
      fairValue: 0.50,
      bestBid: 0.47,
      bestAsk: 0.53,
      inventoryShares: 0,
      maxInventoryShares: 100,
    })
    const longInv = computeMakerQuotes({
      tokenId: 't1',
      fairValue: 0.50,
      bestBid: 0.47,
      bestAsk: 0.53,
      inventoryShares: 80,
      maxInventoryShares: 100,
    })

    expect(longInv.reservationPrice).toBeLessThan(neutral.reservationPrice)
    expect(longInv.askPrice!).toBeLessThanOrEqual(neutral.askPrice!)
  })

  it('pulls the exposed ask side during an aggressive buy wave and bid during bid spoofing', () => {
    const buyWave = computeMakerQuotes({
      tokenId: 't1',
      fairValue: 0.50,
      bestBid: 0.48,
      bestAsk: 0.52,
      microstructure: cleanMicro({ buyOrderDetected: true, netPressure: 0.6 }),
    })
    expect(buyWave.askEnabled).toBe(false)
    expect(buyWave.bidEnabled).toBe(true)

    const bidSpoof = computeMakerQuotes({
      tokenId: 't1',
      fairValue: 0.50,
      bestBid: 0.48,
      bestAsk: 0.52,
      microstructure: cleanMicro({ bidSpoofScore: 0.9, safeToMake: false }),
    })
    expect(bidSpoof.bidEnabled).toBe(false)
  })
})

describe('evaluateGreenBookHedge', () => {
  it('picks SELL_EXISTING when bestBid locks higher guaranteed profit than opposite ask', () => {
    const res = evaluateGreenBookHedge({
      tokenId: 'yes',
      oppositeTokenId: 'no',
      shares: 100,
      entryPrice: 0.55,
      currentBestBid: 0.78,
      oppositeBestAsk: 0.25,
      fee: null,
    })
    expect(res.shouldHedge).toBe(true)
    expect(res.action).toBe('SELL_EXISTING')
    expect(res.lockedProfitUsd).toBeCloseTo(23, 2)
  })

  it('picks BUY_OPPOSITE complete-set lock when opposite ask is cheaper than selling into thin bid', () => {
    const res = evaluateGreenBookHedge({
      tokenId: 'yes',
      oppositeTokenId: 'no',
      shares: 100,
      entryPrice: 0.55,
      currentBestBid: 0.62, // +$7 direct
      oppositeBestAsk: 0.28, // 1 - 0.55 - 0.28 = +$17 guaranteed complete-set lock!
      fee: null,
    })
    expect(res.shouldHedge).toBe(true)
    expect(res.action).toBe('BUY_OPPOSITE')
    expect(res.hedgeTokenId).toBe('no')
    expect(res.lockedProfitUsd).toBeCloseTo(17, 2)
  })

  it('holds when position is not yet in guaranteed profit', () => {
    const res = evaluateGreenBookHedge({
      tokenId: 'yes',
      oppositeTokenId: 'no',
      shares: 100,
      entryPrice: 0.60,
      currentBestBid: 0.58,
      oppositeBestAsk: 0.45,
      fee: null,
    })
    expect(res.shouldHedge).toBe(false)
    expect(res.action).toBe('HOLD')
  })
})
