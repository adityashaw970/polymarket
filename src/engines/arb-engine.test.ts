import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeEach, describe, expect, it } from 'vitest'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'polymarket-arb-'))
process.env.SIGNAL_DB_DIR = TMP
process.env.SIGNAL_DB_PATH = path.join(TMP, 'arb.db')
process.env.LIVE_TRADING = 'true'
process.env.RISK_PER_MARKET_USD = '500'
process.env.RISK_TOTAL_EXPOSURE_USD = '2000'

const arb = await import('./arb-engine')
const gates = await import('../risk/gates')
const { computeArbitrage } = await import('../arbitrage-scanner')
import type { OrderBook } from '../types'
import type { ArbCosts } from './arb-engine'

afterAll(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* temp dir */ }
})

beforeEach(() => {
  gates.resume()
})

const book = (
  tokenId: string,
  asks: [number, number][],
  bids: [number, number][] = [],
): OrderBook => ({
  tokenId,
  asks: asks.map(([price, size]) => ({ price, size })),
  bids: bids.map(([price, size]) => ({ price, size })),
  timestamp: Date.now(),
})

/** Zero-fee costs, so a test can isolate one cost at a time. */
const NO_COSTS: ArbCosts = {
  takerFeeBps: 0, gasUsdPerOrder: 0, redeemGasUsd: 0, safetyMarginCents: 0,
}

// A fat, deep 10c arb: 0.40 + 0.50 = 0.90 per pair.
const FAT_YES = book('yes', [[0.40, 10_000]], [[0.39, 10_000]])
const FAT_NO = book('no', [[0.50, 10_000]], [[0.49, 10_000]])

// A tiny top level over a much worse ladder — the shape that breaks top-of-book sizing.
const THIN_TOP_YES = book('yes', [[0.40, 10], [0.48, 10_000]], [[0.39, 10_000]])
const THIN_TOP_NO = book('no', [[0.50, 10], [0.51, 10_000]], [[0.49, 10_000]])

// A 0.5c arb — exactly the scanner's default minEdge threshold.
const MARGINAL_YES = book('yes', [[0.495, 100]], [[0.49, 10_000]])
const MARGINAL_NO = book('no', [[0.50, 100]], [[0.495, 10_000]])

describe('no opportunity', () => {
  it('returns null when the pair costs a dollar or more', () => {
    expect(arb.planArbitrage('c', book('yes', [[0.51, 100]]), book('no', [[0.50, 100]]))).toBeNull()
    expect(arb.planArbitrage('c', book('yes', [[0.60, 100]]), book('no', [[0.60, 100]]))).toBeNull()
  })

  it('returns null when either side has no asks', () => {
    expect(arb.planArbitrage('c', book('yes', []), FAT_NO)).toBeNull()
    expect(arb.planArbitrage('c', FAT_YES, book('no', []))).toBeNull()
  })

  it('ignores levels priced at or above $1, which cannot be part of a set', () => {
    const junk = book('yes', [[1.0, 10_000], [0.40, 10_000]], [[0.39, 100]])
    const p = arb.planArbitrage('c', junk, FAT_NO, { costs: NO_COSTS })!
    expect(p.bestPairCost).toBeCloseTo(0.90, 6)
  })
})

describe('a healthy arb', () => {
  it('sizes to the capital cap and prices every cost', () => {
    const p = arb.planArbitrage('cond-1', FAT_YES, FAT_NO, { maxCapitalUsd: 25 })!

    expect(p.capitalUsd).toBeCloseTo(25, 6)
    expect(p.pairs).toBeCloseTo(25 / 0.90, 4)
    // Both legs buy the same number of shares — that is what makes it a set.
    expect(p.yes.shares).toBe(p.pairs)
    expect(p.no.shares).toBe(p.pairs)
    expect(p.avgPairCost).toBeCloseTo(0.90, 6)

    // gross = pairs - capital; net subtracts gas and the safety margin.
    expect(p.grossProfitUsd).toBeCloseTo(p.pairs - 25, 6)
    expect(p.gasUsd).toBeCloseTo(0.07, 6)
    expect(p.safetyUsd).toBeCloseTo(0.01 * p.pairs, 6)
    expect(p.netProfitUsd).toBeCloseTo(p.grossProfitUsd - p.gasUsd - p.safetyUsd, 6)
    expect(p.viable).toBe(true)
    expect(p.reason).toMatch(/net \$/)
  })

  it('posts limit prices at the worst level it walked, so cost cannot exceed plan', () => {
    const p = arb.planArbitrage('c', THIN_TOP_YES, THIN_TOP_NO, { maxCapitalUsd: 25, costs: NO_COSTS })!
    expect(p.yes.limitPrice).toBeCloseTo(0.48, 6)
    expect(p.no.limitPrice).toBeCloseTo(0.51, 6)
    // VWAP sits between the top and the limit, because both levels were taken.
    expect(p.yes.vwap).toBeGreaterThan(0.40)
    expect(p.yes.vwap).toBeLessThan(0.48)
  })

  it('never deploys more than the capital cap', () => {
    for (const cap of [1, 5, 10, 100, 1_000]) {
      const p = arb.planArbitrage('c', FAT_YES, FAT_NO, { maxCapitalUsd: cap, minNetProfitUsd: 0 })!
      expect(p.capitalUsd).toBeLessThanOrEqual(cap + 1e-9)
    }
  })
})

// ===========================================================================
// Fix 1 — average pair cost at size, not the top-of-book headline
// ===========================================================================

describe('average pair cost at size', () => {
  it('prices the whole sweep, not the tiny top level', () => {
    const p = arb.planArbitrage('c', THIN_TOP_YES, THIN_TOP_NO, { maxCapitalUsd: 25, costs: NO_COSTS })!

    // Top of book looks like a 10c edge...
    expect(p.bestPairCost).toBeCloseTo(0.90, 6)
    // ...but only 10 pairs exist there; the rest cost 0.99, so the real average is
    // far worse and the honest edge is a fraction of the headline.
    expect(p.avgPairCost).toBeGreaterThan(0.95)
    expect(p.avgPairCost).toBeLessThan(0.96)

    const headlineEdgeCents = (1 - p.bestPairCost) * 100
    const realEdgeCents = (1 - p.avgPairCost) * 100
    expect(headlineEdgeCents).toBeCloseTo(10, 6)
    expect(realEdgeCents).toBeLessThan(5)
  })
})

// ===========================================================================
// Fix 2 — the marginal stopping rule
// ===========================================================================

describe('marginal stopping rule', () => {
  const withFee = (bps: number): ArbCosts => ({ ...NO_COSTS, takerFeeBps: bps })

  it('walks past a 0.99 pair when there is no fee', () => {
    const p = arb.planArbitrage('c', THIN_TOP_YES, THIN_TOP_NO, {
      maxCapitalUsd: 25, costs: withFee(0),
    })!
    // Took the 10 top pairs plus a slice of the 0.99 level.
    expect(p.pairs).toBeGreaterThan(10)
  })

  it('stops at the top level when a 2% fee makes the 0.99 pair unprofitable', () => {
    const p = arb.planArbitrage('c', THIN_TOP_YES, THIN_TOP_NO, {
      maxCapitalUsd: 25, costs: withFee(200), minNetProfitUsd: 0,
    })!
    // 1/1.02 = 0.9804, so a 0.99 pair is refused. Only the 10 real pairs remain.
    expect(p.pairs).toBeCloseTo(10, 6)
    expect(p.capitalUsd).toBeCloseTo(9.0, 6)
    // The old rule (pairCost < 1) would have taken those losing pairs.
    expect(p.avgPairCost).toBeCloseTo(0.90, 6)
  })

  it('refuses the whole opportunity when even the top pair loses money after fees', () => {
    // 0.995 pair with a 2% fee: 1/1.02 = 0.9804, so there is nothing to take.
    expect(arb.planArbitrage('c', MARGINAL_YES, MARGINAL_NO, { costs: withFee(200) })).toBeNull()
  })
})

describe('fee shape', () => {
  it('charges less near the extremes, following min(price, 1 - price)', () => {
    const extreme = arb.takerFeeUsd(0.02, 100, 200)
    const middle = arb.takerFeeUsd(0.50, 100, 200)
    expect(extreme).toBeCloseTo(0.04, 6)
    expect(middle).toBeCloseTo(1.00, 6)
    expect(extreme).toBeLessThan(middle)
  })

  it('is symmetric about 0.50', () => {
    expect(arb.takerFeeUsd(0.10, 100, 200)).toBeCloseTo(arb.takerFeeUsd(0.90, 100, 200), 9)
  })

  it('is zero when no fee rate is configured', () => {
    expect(arb.takerFeeUsd(0.5, 1_000, 0)).toBe(0)
  })
})

// ===========================================================================
// Fix 3 — leg risk
// ===========================================================================

describe('leg risk', () => {
  it('quantifies what a hung leg costs to unwind', () => {
    const p = arb.planArbitrage('c', FAT_YES, FAT_NO, { maxCapitalUsd: 25 })!
    // Buy YES at 0.40, unwind into a 0.39 bid: 1c per share.
    expect(p.unwindLossUsd).toBeCloseTo(p.pairs * 0.01, 4)
    expect(p.yes.unwindBid).toBeCloseTo(0.39, 6)
    expect(p.no.unwindBid).toBeCloseTo(0.49, 6)
    expect(p.viable).toBe(true)
  })

  it('vetoes an arb whose unwind risk dwarfs its profit', () => {
    // Same 10c arb, but the YES side has no bid to speak of: getting out costs 35c
    // a share if the NO leg fails to fill.
    const noBidYes = book('yes', [[0.40, 10_000]], [[0.05, 10_000]])
    const p = arb.planArbitrage('c', noBidYes, FAT_NO, { maxCapitalUsd: 25 })!

    expect(p.netProfitUsd).toBeGreaterThan(0)
    expect(p.unwindLossUsd).toBeGreaterThan(p.netProfitUsd * 3)
    expect(p.viable).toBe(false)
    expect(p.reason).toMatch(/leg risk too high/)
  })

  it('treats a leg with no bid at all as fully at risk', () => {
    const noBidYes = book('yes', [[0.40, 10_000]], [])
    const p = arb.planArbitrage('c', noBidYes, FAT_NO, { maxCapitalUsd: 25 })!
    expect(p.yes.unwindBid).toBe(0)
    expect(p.unwindLossUsd).toBeCloseTo(p.pairs * 0.40, 4)
    expect(p.viable).toBe(false)
  })
})

// ===========================================================================
// The head-to-head: same books, same capital, opposite conclusions
// ===========================================================================

describe('versus the existing scanner', () => {
  it('turns the scanner\'s +$0.50 "risk-free profit" into a real -$0.57 loss', () => {
    const market = {
      conditionId: 'c', marketId: 'm', slug: 's', title: 't', question: 'q',
      volume24hr: 0, liquidity: 0, endDate: '', outcomes: ['Yes', 'No'],
    }

    // The scanner clears its 0.5c minEdge and reports gross profit.
    const scanned = computeArbitrage(market, MARGINAL_YES, MARGINAL_NO)!
    expect(scanned).not.toBeNull()
    expect(scanned.edge).toBeCloseTo(0.005, 6)
    expect(scanned.maxPairs).toBeCloseTo(100, 6)
    expect(scanned.capitalToCapture).toBeCloseTo(99.5, 6)
    expect(scanned.maxProfit).toBeCloseTo(0.50, 6)

    // The engine, given the same books and the same $99.50 of capital, prices gas
    // and the safety margin and finds the trade underwater.
    const planned = arb.planArbitrage('c', MARGINAL_YES, MARGINAL_NO, { maxCapitalUsd: 100 })!
    expect(planned.pairs).toBeCloseTo(100, 6)
    expect(planned.capitalUsd).toBeCloseTo(99.5, 6)
    expect(planned.grossProfitUsd).toBeCloseTo(0.50, 6)
    expect(planned.netProfitUsd).toBeCloseTo(0.50 - 0.07 - 1.00, 6)
    expect(planned.netProfitUsd).toBeLessThan(0)
    expect(planned.viable).toBe(false)
    expect(planned.reason).toMatch(/safety margin/)
  })
})

// ===========================================================================
// Risk integration
// ===========================================================================

describe('risk gate integration', () => {
  it('clears the gates on a fat arb, exempt from the sample-size floor', () => {
    const p = arb.planArbitrage('c', FAT_YES, FAT_NO, { maxCapitalUsd: 25 })!
    const ctx = arb.toGateContext(p, 200)

    // No trade history at all, which would block any statistical engine.
    expect(ctx.tradeCount).toBe(0)
    expect(ctx.snapshotCount).toBe(0)
    expect(ctx.engine).toBe('arb')

    const v = gates.evaluateGates(ctx)
    expect(v.pass).toBe(true)
  })

  it('is still blocked by staleness, because a stale book is not an arb', () => {
    const p = arb.planArbitrage('c', FAT_YES, FAT_NO, { maxCapitalUsd: 25 })!
    const v = gates.evaluateGates(arb.toGateContext(p, 30_000))
    expect(v.blockedBy).toBe('staleness')
  })

  it('is blocked when overhead eats too much of the gross edge', () => {
    const p = arb.planArbitrage('c', MARGINAL_YES, MARGINAL_NO, {
      maxCapitalUsd: 100, minNetProfitUsd: 0,
    })!
    const v = gates.evaluateGates(arb.toGateContext(p, 200))
    expect(v.pass).toBe(false)
    expect(v.blockedBy).toBe('tradeability')
  })

  it('is blocked by the kill switch like everything else', () => {
    gates.halt('test')
    const p = arb.planArbitrage('c', FAT_YES, FAT_NO, { maxCapitalUsd: 25 })!
    expect(gates.evaluateGates(arb.toGateContext(p, 200)).blockedBy).toBe('kill-switch')
    gates.resume()
  })
})
