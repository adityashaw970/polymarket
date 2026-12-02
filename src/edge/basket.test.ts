import { describe, expect, it } from 'vitest'
import {
  binaryBaskets, negRiskBaskets, normalizeBook, takerFeePerShare, takerFeeUsd, walkBasket,
  type Book, type FeeSchedule, type OutcomeBooks,
} from './basket'

const book = (tokenId: string, bids: [number, number][], asks: [number, number][]): Book =>
  normalizeBook(tokenId, bids.map(([price, size]) => ({ price, size })), asks.map(([price, size]) => ({ price, size })))

const FEE5: FeeSchedule = { rate: 0.05, exponent: 1, takerOnly: true }
const FEE1: FeeSchedule = { rate: 0.01, exponent: 1, takerOnly: true }

describe('fees match docs.polymarket.com/trading/fees', () => {
  it('100 shares at 50c, rate 0.05 -> $1.25; rate 0.01 -> $0.25', () => {
    expect(takerFeeUsd(0.5, 100, FEE5)).toBeCloseTo(1.25, 5)
    expect(takerFeeUsd(0.5, 100, FEE1)).toBeCloseTo(0.25, 5)
  })
  it('symmetric: 30c costs the same as 70c (table: $1.05 per 100 at 0.05)', () => {
    expect(takerFeeUsd(0.3, 100, FEE5)).toBeCloseTo(1.05, 5)
    expect(takerFeeUsd(0.7, 100, FEE5)).toBeCloseTo(1.05, 5)
  })
  it('table rounds 99c to $0.05 per 100; raw is 0.0495', () => {
    expect(takerFeeUsd(0.99, 100, FEE5)).toBeCloseTo(0.0495, 5)
  })
  it('fee-free markets and dust round to zero', () => {
    expect(takerFeePerShare(0.5, null)).toBe(0)
    expect(takerFeeUsd(0.999, 0.001, FEE1)).toBe(0)
  })
})

describe('normalizeBook', () => {
  it('sorts asks ascending and bids descending regardless of venue order', () => {
    const b = book('t', [[0.4, 1], [0.45, 2]], [[0.6, 1], [0.55, 3]])
    expect(b.asks.map((l) => l.price)).toEqual([0.55, 0.6])
    expect(b.bids.map((l) => l.price)).toEqual([0.45, 0.4])
  })
})

describe('binary complete-set baskets', () => {
  const m = (yesAsks: [number, number][], noAsks: [number, number][], fee: FeeSchedule | null = null,
    yesBids: [number, number][] = [], noBids: [number, number][] = []): OutcomeBooks => ({
    label: 'M', yes: book('Y', yesBids, yesAsks), no: book('N', noBids, noAsks), fee, minSize: 5,
  })

  it('takes pairs while the marginal pair is profitable and stops at the first that is not', () => {
    // pairs: 0.45+0.50=0.95 (10), then 0.45+0.53=0.98 (10 more), then 0.47+0.55 > 1
    const [buy] = binaryBaskets('c', m([[0.45, 20], [0.47, 50]], [[0.5, 10], [0.53, 10], [0.55, 100]]))
    const r = walkBasket(buy)!
    expect(r.baskets).toBeCloseTo(20, 6)
    expect(r.netProfitUsd).toBeCloseTo(10 * 0.05 + 10 * 0.02, 6)
    expect(r.legs[1].limitPrice).toBe(0.53)
    expect(r.meetsMinSize).toBe(true)
  })

  it('a gross 1c edge is a loss once a 0.05 fee is charged on both legs', () => {
    const [buy] = binaryBaskets('c', m([[0.49, 100]], [[0.5, 100]], FEE5))
    const r = walkBasket(buy)!
    // fee = 0.05*(.49*.51 + .5*.5) = 0.024995 > 0.01 edge
    expect(r.topEdge).toBeCloseTo(0.01 - 0.024995, 6)
    expect(r.baskets).toBe(0)
  })

  it('capital cap limits size and reports cash needed', () => {
    const [buy] = binaryBaskets('c', m([[0.4, 1000]], [[0.5, 1000]]))
    const r = walkBasket(buy, { maxCapitalUsd: 5 })!
    expect(r.capitalUsd).toBeCloseTo(5, 6)
    expect(r.baskets).toBeCloseTo(5 / 0.9, 6)
    expect(r.meetsMinSize).toBe(true)
  })

  it('flags baskets that are below the venue minimum order size', () => {
    const [buy] = binaryBaskets('c', m([[0.4, 1000]], [[0.5, 1000]]))
    expect(walkBasket(buy, { maxCapitalUsd: 2 })!.meetsMinSize).toBe(false)
  })

  it('sell-set: split $1 and sell both legs when bids sum above $1', () => {
    const [, sell] = binaryBaskets('c', m([[0.9, 1]], [[0.9, 1]], null, [[0.55, 10]], [[0.5, 4]]))
    const r = walkBasket(sell)!
    expect(r.baskets).toBeCloseTo(4, 6)
    expect(r.netProfitUsd).toBeCloseTo(4 * 0.05, 6)
    expect(r.capitalUsd).toBeCloseTo(4, 6) // the split cost
  })
})

describe('neg-risk baskets', () => {
  const o = (label: string, yesBid: number, yesAsk: number, noBid: number, noAsk: number, size = 10): OutcomeBooks => ({
    label, fee: null, minSize: 5,
    yes: book(`${label}Y`, [[yesBid, size]], [[yesAsk, size]]),
    no: book(`${label}N`, [[noBid, size]], [[noAsk, size]]),
  })

  it('buy-all-YES pays $1 per set', () => {
    const specs = negRiskBaskets('e', [o('A', 0.2, 0.3, 0.68, 0.7), o('B', 0.3, 0.32, 0.66, 0.68), o('C', 0.3, 0.33, 0.65, 0.67)])
    const r = walkBasket(specs.find((s) => s.kind === 'NR_BUY_ALL_YES')!)!
    expect(r.topEdge).toBeCloseTo(1 - 0.95, 9)
  })

  it('buy-all-NO pays N-1 per set', () => {
    const specs = negRiskBaskets('e', [o('A', 0.2, 0.3, 0.6, 0.62), o('B', 0.3, 0.32, 0.6, 0.62), o('C', 0.3, 0.33, 0.6, 0.62)])
    const r = walkBasket(specs.find((s) => s.kind === 'NR_BUY_ALL_NO')!)!
    expect(r.topEdge).toBeCloseTo(2 - 3 * 0.62, 9)
  })

  it('convert: buy NO_i, sell YES on every other outcome', () => {
    const specs = negRiskBaskets('e', [o('A', 0.1, 0.12, 0.85, 0.86), o('B', 0.5, 0.52, 0.4, 0.5), o('C', 0.4, 0.42, 0.5, 0.6)])
    const conv = specs.find((s) => s.kind === 'NR_CONVERT' && s.key === 'e#0')!
    const r = walkBasket(conv)!
    expect(r.topEdge).toBeCloseTo(0.5 + 0.4 - 0.86, 9)
    expect(r.baskets).toBeCloseTo(10, 9)
  })

  it('returns no specs for a single-outcome event', () => {
    expect(negRiskBaskets('e', [o('A', 0.1, 0.2, 0.8, 0.9)])).toEqual([])
  })

  it('returns null when a leg has no liquidity', () => {
    const empty: OutcomeBooks = { label: 'X', fee: null, yes: book('xy', [], []), no: book('xn', [], []) }
    const specs = negRiskBaskets('e', [o('A', 0.1, 0.2, 0.8, 0.9), empty])
    expect(walkBasket(specs[0])).toBeNull()
  })
})
