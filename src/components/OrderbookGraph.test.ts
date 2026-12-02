import { describe, expect, it } from 'vitest'
import { buildCandleDepthWalls, buildDepthCandles } from './OrderbookGraph'

describe('buildDepthCandles', () => {
  it('aggregates price history and trades into chronological OHLCV candles and folds live midpoint', () => {
    const baseMs = Date.parse('2026-12-01T00:00:00Z')
    const history = [
      { t: baseMs + 5_000, p: 0.50 },
      { t: baseMs + 65_000, p: 0.53 },
    ]
    const trades = [
      { price: 0.52, size: 100, side: 'BUY' as const, timestamp: baseMs + 125_000 },
      { price: 0.56, size: 200, side: 'BUY' as const, timestamp: baseMs + 140_000 },
      { price: 0.51, size: 50, side: 'SELL' as const, timestamp: baseMs + 155_000 },
      { price: 0.54, size: 100, side: 'BUY' as const, timestamp: baseMs + 170_000 },
    ]

    const candles = buildDepthCandles(history, trades, 0.55, 60_000, 42, baseMs + 175_000)
    expect(candles).toHaveLength(3)

    // Minute 0: single history sample
    expect(candles[0].open).toBeCloseTo(0.50, 6)
    expect(candles[0].close).toBeCloseTo(0.50, 6)

    // Minute 1: single history sample linked cleanly from minute 0 close -> bullish body 0.50 -> 0.53
    expect(candles[1].open).toBeCloseTo(0.50, 6)
    expect(candles[1].close).toBeCloseTo(0.53, 6)
    expect(candles[1].low).toBeCloseTo(0.50, 6)
    expect(candles[1].high).toBeCloseTo(0.53, 6)

    // Minute 2: multi-tick intraday OHLC + buy/sell notional volume + live midpoint extension
    expect(candles[2].open).toBeCloseTo(0.52, 6)
    expect(candles[2].high).toBeCloseTo(0.56, 6)
    expect(candles[2].low).toBeCloseTo(0.51, 6)
    expect(candles[2].close).toBeCloseTo(0.55, 6)
    expect(candles[2].tradeCount).toBe(4)
    expect(candles[2].buyVolUsd).toBeCloseTo(0.52 * 100 + 0.56 * 200 + 0.54 * 100, 4)
    expect(candles[2].sellVolUsd).toBeCloseTo(0.51 * 50, 4)
  })
})

describe('buildCandleDepthWalls', () => {
  it('merges levels, tracks best quotes, and flags whale resting walls', () => {
    const bids = [
      { price: 0.51, size: 400 },
      { price: 0.51, size: 600 },
      { price: 0.49, size: 2000 },
    ]
    const asks = [
      { price: 0.53, size: 500 },
      { price: 0.55, size: 1500 },
    ]
    const whales = [{ price: 0.49, size: 2000, side: 'BUY' as const, modifiedZ: 4.5 }]

    const model = buildCandleDepthWalls(bids, asks, 0.52, 0.51, 0.53, 0.02, whales)
    expect(model.maxLevelSize).toBe(2000)
    expect(model.bids[0].price).toBe(0.51)
    expect(model.bids[0].size).toBe(1000)
    expect(model.bids[0].isBest).toBe(true)
    expect(model.bids[1].hasWhale).toBe(true)
    expect(model.bids[1].intensity).toBe(1)
    expect(model.asks[0].price).toBe(0.53)
    expect(model.asks[0].isBest).toBe(true)
  })
})
