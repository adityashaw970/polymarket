import { describe, expect, it } from 'vitest'

import {
  computeFairValue,
  computeFlowImbalance,
  computeMicroPrice,
  computeRoundTripCostCents,
  computeTradeability,
  filterPhantomLevels,
} from './fair-value'
import type { OrderBook } from './types'

const book = (bids: [number, number][], asks: [number, number][]): OrderBook => ({
  tokenId: 'tok',
  bids: bids.map(([price, size]) => ({ price, size })),
  asks: asks.map(([price, size]) => ({ price, size })),
} as OrderBook)

/**
 * The book shape that produced the reported bug: a 1-lot phantom bid at 0.99
 * with a large gap down to the only real level. The OLD formula computed
 * (bestBid - vwap) / bestBid against that phantom, so every order size that
 * cleared 1 share averaged into the same level and printed an identical ~75.5%.
 */
const DEGENERATE = book(
  [[0.99, 1], [0.242, 50_000]],
  [[0.995, 1], [0.98, 40_000]],
)

const HEALTHY = book(
  [[0.52, 2_000], [0.51, 3_000], [0.50, 5_000], [0.49, 8_000], [0.48, 12_000]],
  [[0.53, 2_000], [0.54, 3_000], [0.55, 5_000], [0.56, 8_000], [0.57, 12_000]],
)

const SIZES = [100, 500, 1_000, 5_000]

/** The old implementation, kept verbatim to prove the regression is real. */
function legacySellSlippagePercent(bids: { price: number; size: number }[], orderSizeUsd: number): number {
  const bestBid = bids[0].price
  let remaining = orderSizeUsd
  let shares = 0
  let revenue = 0
  for (const level of bids) {
    if (remaining <= 0) break
    const levelValue = level.size * level.price
    if (levelValue >= remaining) {
      shares += remaining / level.price
      revenue += remaining
      remaining = 0
    } else {
      shares += level.size
      revenue += levelValue
      remaining -= levelValue
    }
  }
  if (shares === 0) return 0
  return Math.max(0, ((bestBid - revenue / shares) / bestBid) * 100)
}

describe('the reported bug', () => {
  it('reproduces the old flat ~75% SELL slippage across a 50x range of order sizes', () => {
    const legacy = SIZES.map((s) => legacySellSlippagePercent(DEGENERATE.bids, s))
    // The reported symptom: ~75% at $100 AND at $5,000. A 50x size increase moves
    // the number by less than a single percentage point, so it carries no
    // information about size at all.
    for (const v of legacy) expect(v).toBeGreaterThan(70)
    expect(Math.max(...legacy) - Math.min(...legacy)).toBeLessThan(1)
  })

  it('drops the phantom level so the real best bid is used', () => {
    const real = filterPhantomLevels(DEGENERATE.bids)
    expect(real).toHaveLength(1)
    expect(real[0].price).toBe(0.242)
  })

  it('now prices against the real level instead of the phantom', () => {
    // The $12,100 resting at 0.242 genuinely IS fillable, so the honest answer is
    // "yes, tradeable, at 0.242" — not a 75% slippage figure quoted against a
    // 1-lot quote at 0.99 that nobody can sell into.
    for (const size of SIZES) {
      const t = computeTradeability(DEGENERATE.bids, 'SELL', size, 0.242)
      expect(t.tradeable).toBe(true)
      expect(t.vwap).toBeCloseTo(0.242, 6)
      // Cost is now ~0 against real fair value, where the old metric said 75%.
      expect(Math.abs(t.costVsFairValueCents!)).toBeLessThan(0.01)
    }
  })

  it('refuses to quote at all when EVERY level is a phantom', () => {
    const phantomOnly = book([[0.99, 1], [0.98, 2]], [[0.995, 1]])
    const t = computeTradeability(phantomOnly.bids, 'SELL', 1_000, 0.5)
    expect(t.tradeable).toBe(false)
    expect(t.vwap).toBeNull()
    expect(t.reason).toMatch(/untradeable: top-of-book notional/)
  })
})

describe('computeTradeability on a healthy book', () => {
  it('fills completely and reports a VWAP that worsens monotonically with size', () => {
    const fv = computeFairValue(HEALTHY).fairValue
    const results = SIZES.map((s) => computeTradeability(HEALTHY.asks, 'BUY', s, fv))

    for (const r of results) {
      expect(r.tradeable).toBe(true)
      expect(r.fillRatio).toBeCloseTo(1, 6)
      expect(r.vwap).not.toBeNull()
    }
    for (let i = 1; i < results.length; i++) {
      // Paying up for more size can never get cheaper.
      expect(results[i].vwap!).toBeGreaterThanOrEqual(results[i - 1].vwap! - 1e-9)
    }
  })

  it('quotes cost against fair value, not against top of book', () => {
    const fv = computeFairValue(HEALTHY).fairValue
    const buy = computeTradeability(HEALTHY.asks, 'BUY', 1_000, fv)
    // Buying above fair value is a positive cost, and it is small on a tight book.
    expect(buy.costVsFairValueCents).toBeGreaterThan(0)
    expect(buy.costVsFairValueCents!).toBeLessThan(5)
  })

  it('marks a size larger than the book as untradeable rather than partially filled', () => {
    const t = computeTradeability(HEALTHY.asks, 'BUY', 5_000_000, 0.53)
    expect(t.tradeable).toBe(false)
    expect(t.fillRatio).toBeLessThan(1)
    expect(t.reason).toMatch(/fillable/)
  })
})

describe('round-trip cost — the hurdle a signal must clear', () => {
  it('is a couple of cents on a tight book', () => {
    const fv = computeFairValue(HEALTHY).fairValue
    const rt = computeRoundTripCostCents(HEALTHY, 1_000, fv)
    expect(rt.cents).not.toBeNull()
    expect(rt.cents!).toBeGreaterThan(0)
    expect(rt.cents!).toBeLessThan(5)
  })

  it('is enormous on the degenerate book — the honest veto signal', () => {
    // Buy at the real ask (0.98), sell at the real bid (0.242) => ~74c round trip.
    // No directional edge survives that, which is exactly what the risk gate needs
    // to see. The old 75%-slippage number pointed at the same problem but was not
    // in units anything could act on.
    const rt = computeRoundTripCostCents(DEGENERATE, 1_000, 0.5)
    expect(rt.cents).not.toBeNull()
    expect(rt.cents!).toBeGreaterThan(70)
  })

  it('is null when a side is phantom-only and cannot be round-tripped', () => {
    const phantomBids = book([[0.99, 1]], [[0.55, 20_000]])
    const rt = computeRoundTripCostCents(phantomBids, 1_000, 0.5)
    expect(rt.cents).toBeNull()
    expect(rt.reason).toBeTruthy()
  })

  it('is enormous on a wide book, which is what must veto a trade', () => {
    const wide = book([[0.14, 20_000]], [[0.98, 20_000]])
    const rt = computeRoundTripCostCents(wide, 1_000, 0.5)
    expect(rt.cents).not.toBeNull()
    // ~84c to get in and out. No directional edge survives that.
    expect(rt.cents!).toBeGreaterThan(80)
  })
})

describe('micro price', () => {
  it('stays inside the real spread', () => {
    const mp = computeMicroPrice(HEALTHY.bids, HEALTHY.asks)
    expect(mp).toBeGreaterThanOrEqual(0.52)
    expect(mp).toBeLessThanOrEqual(0.53)
  })

  it('leans toward the bid when asks carry more notional', () => {
    const askHeavy = book([[0.50, 100]], [[0.51, 100_000]])
    const mp = computeMicroPrice(askHeavy.bids, askHeavy.asks)
    expect(mp).toBeLessThan(0.505)
  })

  it('ignores phantom levels when computing fair value', () => {
    const fv = computeFairValue(DEGENERATE)
    expect(fv.phantomBids).toBe(1)
    expect(fv.phantomAsks).toBe(1)
    expect(fv.bestBid).toBe(0.242)
    expect(fv.bestAsk).toBe(0.98)
  })
})

describe('flow imbalance', () => {
  const now = 1_000_000

  it('is +1 when all recent notional is buying, -1 when all selling', () => {
    const buys = [{ side: 'BUY', price: 0.5, size: 100, ts: now - 1_000 }]
    const sells = [{ side: 'SELL', price: 0.5, size: 100, ts: now - 1_000 }]
    expect(computeFlowImbalance(buys, now)).toBeCloseTo(1, 6)
    expect(computeFlowImbalance(sells, now)).toBeCloseTo(-1, 6)
  })

  it('weights by notional, so one large buy outweighs many tiny sells', () => {
    const trades = [
      { side: 'BUY', price: 0.5, size: 20_000, ts: now - 1_000 },
      ...Array.from({ length: 50 }, (_, i) => ({ side: 'SELL', price: 0.5, size: 10, ts: now - 1_000 - i })),
    ]
    expect(computeFlowImbalance(trades, now)).toBeGreaterThan(0.9)
  })

  it('decays old trades toward zero influence', () => {
    const stale = [{ side: 'BUY', price: 0.5, size: 100, ts: now - 60_000 * 20 }]
    expect(computeFlowImbalance(stale, now)).toBe(0)
  })

  it('is 0 with no trades — not a fabricated lean', () => {
    expect(computeFlowImbalance([], now)).toBe(0)
  })
})
