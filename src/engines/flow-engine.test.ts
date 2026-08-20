import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeEach, describe, expect, it } from 'vitest'

// The store and the risk module both read config at module load, so env must be
// set before either is imported.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'polymarket-flow-'))
process.env.SIGNAL_DB_DIR = TMP
process.env.SIGNAL_DB_PATH = path.join(TMP, 'flow.db')

const flow = await import('./flow-engine')
const store = await import('../store/db')
const gates = await import('../risk/gates')
import type { OrderBook, UserTrade, VolumeBucket } from '../types'

afterAll(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* temp dir */ }
})

beforeEach(() => {
  gates.resume()
})

// `getTradeStats` / `getSnapshotSeries` window against the real wall clock, so
// fixtures have to sit near it.
const NOW = Date.now()

const book = (bids: [number, number][], asks: [number, number][], tokenId = 'tok'): OrderBook => ({
  tokenId,
  bids: bids.map(([price, size]) => ({ price, size })),
  asks: asks.map(([price, size]) => ({ price, size })),
  timestamp: NOW,
})

/** Healthy two-sided book: 1c spread, deep on both sides. */
const HEALTHY = (tokenId = 'tok') => book(
  [[0.52, 2_000], [0.51, 3_000], [0.50, 5_000], [0.49, 8_000], [0.48, 12_000]],
  [[0.53, 2_000], [0.54, 3_000], [0.55, 5_000], [0.56, 8_000], [0.57, 12_000]],
  tokenId,
)

/** The book shape this redesign started from: 84c to round-trip. */
const WIDE = (tokenId = 'tok-wide') => book([[0.14, 20_000]], [[0.98, 20_000]], tokenId)

let seq = 0
function trade(
  side: 'BUY' | 'SELL',
  shares: number,
  price: number,
  ageMs = 0,
): UserTrade {
  seq++
  return {
    proxyWallet: `0xw${seq}`,
    conditionId: 'cond',
    marketId: 'mkt',
    marketTitle: 'Market',
    outcome: 'Yes',
    side,
    sharesTraded: shares,
    pricePerShare: price,
    totalCost: shares * price,
    timestamp: NOW - ageMs,
    hashId: `0xh${seq}`,
  } as UserTrade
}

/** n same-side trades spread across the last `spanMs`. */
const stream = (n: number, side: 'BUY' | 'SELL', shares = 100, price = 0.53, spanMs = 20_000) =>
  Array.from({ length: n }, (_, i) => trade(side, shares, price, Math.round((spanMs * (n - 1 - i)) / Math.max(1, n - 1))))

const bucket = (imbalance: number): VolumeBucket => ({
  startTime: 0, endTime: 1, buyVolume: 0, sellVolume: 0, imbalance,
})

// ===========================================================================
// computeImbalanceZScore — the 8-sigma-on-100-trades fix
// ===========================================================================

describe('computeImbalanceZScore', () => {
  it('refuses to produce a z-score from a handful of buckets', () => {
    // The dashboard reported 8.0 sigma on a market with 100 lifetime trades.
    // Four buckets cannot support that claim, so the answer is 0, not 8.
    const few = [bucket(0.1), bucket(0.05), bucket(0.0), bucket(0.9)]
    expect(flow.computeImbalanceZScore(few)).toBe(0)
  })

  it('produces a real z-score once there is enough history', () => {
    const buckets = [...Array.from({ length: 20 }, () => bucket(0)), bucket(0.5)]
    // History is all zeros with zero variance — still refuses.
    expect(flow.computeImbalanceZScore(buckets)).toBe(0)

    // Give the history genuine dispersion: alternating +/-0.1 => sd = 0.1.
    const varied = [
      ...Array.from({ length: 20 }, (_, i) => bucket(i % 2 === 0 ? 0.1 : -0.1)),
      bucket(0.5),
    ]
    // latest 0.5, mean 0, sd 0.1 => z = 5
    expect(flow.computeImbalanceZScore(varied)).toBeCloseTo(5, 6)
  })

  it('signs the z-score with the direction of the outlier', () => {
    const varied = (latest: number) => [
      ...Array.from({ length: 20 }, (_, i) => bucket(i % 2 === 0 ? 0.1 : -0.1)),
      bucket(latest),
    ]
    expect(flow.computeImbalanceZScore(varied(0.5))).toBeGreaterThan(0)
    expect(flow.computeImbalanceZScore(varied(-0.5))).toBeLessThan(0)
  })
})

// ===========================================================================
// computeWhaleNetDirection — sample-size floor
// ===========================================================================

describe('computeWhaleNetDirection', () => {
  it('is unavailable on the 100-trade market that produced the 8-sigma reading', () => {
    const trades = [...stream(99, 'BUY', 10), trade('BUY', 50_000, 0.53)]
    expect(trades).toHaveLength(100)
    const r = flow.computeWhaleNetDirection(trades)
    expect(r.available).toBe(false)
    expect(r.value).toBe(0)
    expect(r.whaleCount).toBe(0)
  })

  it('reports net BUY when the outsized trades are buys', () => {
    const trades = [...stream(200, 'BUY', 10), ...stream(20, 'SELL', 10), trade('BUY', 100_000, 0.53)]
    const r = flow.computeWhaleNetDirection(trades)
    expect(r.available).toBe(true)
    expect(r.whaleCount).toBeGreaterThan(0)
    expect(r.value).toBeGreaterThan(0.9)
  })

  it('reports net SELL when the outsized trades are sells', () => {
    const trades = [...stream(200, 'BUY', 10), trade('SELL', 100_000, 0.53)]
    const r = flow.computeWhaleNetDirection(trades)
    expect(r.available).toBe(true)
    expect(r.value).toBeLessThan(-0.9)
  })

  it('stays in [-1, 1] when whales trade both ways', () => {
    const trades = [
      ...stream(200, 'BUY', 10),
      trade('BUY', 60_000, 0.53),
      trade('SELL', 40_000, 0.53),
    ]
    const r = flow.computeWhaleNetDirection(trades)
    expect(r.value).toBeGreaterThan(0)
    expect(r.value).toBeLessThanOrEqual(1)
  })
})

// ===========================================================================
// The headline behaviour: conviction cannot survive an untradeable book
// ===========================================================================

describe('illiquidity penalty', () => {
  it('zeroes the score on the 84c-round-trip book even with unanimous buying', () => {
    const trades = stream(300, 'BUY', 500, 0.98)
    const s = flow.computeFlowSignal({ book: WIDE(), trades, now: NOW })

    // The flow term itself is maxed out: every trade in the window was a buy.
    const flowTerm = s.terms.find((t) => t.name === 'flowDelta')!
    expect(flowTerm.value).toBeGreaterThan(0.9)

    // And it buys nothing, because the book costs more to cross than any edge.
    expect(s.roundTripCostCents).toBeGreaterThan(80)
    expect(s.illiquidityPenalty).toBe(1)
    expect(s.score).toBe(0)
  })

  it('applies a proportional penalty on a healthy 1c book', () => {
    const trades = stream(300, 'BUY', 100, 0.53)
    const s = flow.computeFlowSignal({ book: HEALTHY(), trades, now: NOW })
    expect(s.roundTripCostCents).toBeCloseTo(1, 1)
    expect(s.illiquidityPenalty).toBeCloseTo(0.1, 2)
    expect(s.score).toBeGreaterThan(0)
  })

  it('treats a non-round-trippable book as maximum penalty, not as missing data', () => {
    // Phantom-only ask side: nothing fillable, so there is no cost number at all.
    const phantom = book([[0.52, 2_000]], [[0.99, 1]], 'tok-phantom')
    const s = flow.computeFlowSignal({ book: phantom, trades: stream(50, 'BUY'), now: NOW })
    expect(s.roundTripCostCents).toBeNull()
    expect(s.tradeabilityReason).toBeTruthy()
    expect(s.illiquidityPenalty).toBe(1)
    expect(s.score).toBe(0)
  })
})

// ===========================================================================
// Composite construction
// ===========================================================================

describe('composite score', () => {
  it('does not let a single live input reach a firing score', () => {
    // Fresh token: no stored snapshots, no event feed, too few trades for whales,
    // and $1.6k of volume means the buckets are too small for a z-score. Only
    // flowDelta is available, and it is maxed out.
    const trades = stream(30, 'BUY', 100, 0.53)
    const s = flow.computeFlowSignal({ book: HEALTHY('tok-lonely'), trades, now: NOW })

    expect(s.termsAvailable).toBe(1)
    expect(s.terms.find((t) => t.name === 'flowDelta')!.value).toBeGreaterThan(0.9)
    // 0.30 of weight over a 0.5 floor => raw <= 0.6 => score below the 70 enter line.
    expect(s.raw).toBeLessThanOrEqual(0.61)
    expect(s.score).toBeLessThan(70)
  })

  it('refuses a bucket z-score built from buckets too small to mean anything', () => {
    // 100 trades at $53 => $5.3k, so suggestBucketSize lands at ~$133 and produces
    // 40 buckets holding two or three trades each. The count clears the 21-bucket
    // floor; the buckets themselves do not clear the notional floor. Before this
    // gate existed, alternating BUY/SELL composition across those tiny buckets
    // produced a confident BUY on a perfectly balanced tape.
    const balanced = [
      ...stream(50, 'BUY', 100, 0.53, 10_000),
      ...stream(50, 'SELL', 100, 0.53, 10_000),
    ]
    const s = flow.computeFlowSignal({ book: HEALTHY('tok-tiny'), trades: balanced, now: NOW })
    const term = s.terms.find((t) => t.name === 'bucketZ')!

    expect(s.bucketCount).toBeGreaterThanOrEqual(21)
    expect(term.available).toBe(false)
    expect(term.detail).toMatch(/below the \$250 floor/)
    expect(s.imbalanceZScore).toBe(0)
  })

  it('uses the bucket z-score once the buckets are individually substantial', () => {
    // $15.9k of volume => ~$400 buckets, comfortably over the floor.
    const s = flow.computeFlowSignal({
      book: HEALTHY('tok-bigbuckets'), trades: stream(300, 'BUY', 100, 0.53), now: NOW,
    })
    const term = s.terms.find((t) => t.name === 'bucketZ')!
    expect(term.available).toBe(true)
    expect(term.detail).toMatch(/bucket imbalance z=/)
  })

  it('marks unavailable terms explicitly instead of scoring them as neutral data', () => {
    const s = flow.computeFlowSignal({ book: HEALTHY('tok-unavail'), trades: [], now: NOW })
    const byName = Object.fromEntries(s.terms.map((t) => [t.name, t]))

    expect(byName.eventDivergence.available).toBe(false)
    expect(byName.eventDivergence.detail).toMatch(/no live event state/)
    expect(byName.bucketZ.available).toBe(false)
    expect(byName.bucketZ.detail).toMatch(/need 21 before a z-score means anything/)
    expect(byName.whaleNet.detail).toMatch(/sample too small/)
    expect(byName.imbalanceTrend.detail).toMatch(/no stored snapshots/)

    // Every unavailable term contributes exactly nothing.
    for (const t of s.terms) if (!t.available) expect(t.contribution).toBe(0)
    expect(s.direction).toBe('FLAT')
    expect(s.score).toBe(0)
  })

  it('signs direction from the flow, and calls a balanced book FLAT', () => {
    const buyHeavy = flow.computeFlowSignal({
      book: HEALTHY('tok-buy'), trades: stream(100, 'BUY', 100, 0.53), now: NOW,
    })
    expect(buyHeavy.direction).toBe('BUY')
    expect(buyHeavy.raw).toBeGreaterThan(0)

    const sellHeavy = flow.computeFlowSignal({
      book: HEALTHY('tok-sell'), trades: stream(100, 'SELL', 100, 0.52), now: NOW,
    })
    expect(sellHeavy.direction).toBe('SELL')
    expect(sellHeavy.raw).toBeLessThan(0)

    // Equal notional both ways at the same ages cancels out.
    const balanced = flow.computeFlowSignal({
      book: HEALTHY('tok-flat'),
      trades: [
        ...stream(50, 'BUY', 100, 0.53, 10_000),
        ...stream(50, 'SELL', 100, 0.53, 10_000),
      ],
      now: NOW,
    })
    expect(balanced.direction).toBe('FLAT')
  })
})

// ===========================================================================
// The imbalance-trend term — the derivative that was impossible before storage
// ===========================================================================

describe('imbalanceTrend from stored snapshots', () => {
  const TOK = 'tok-trend'

  function snap(ts: number, imb: number, fv: number) {
    store.recordSnapshot({
      tokenId: TOK, ts, mid: 0.525, fairValue: fv, microPrice: fv, imbTop10: imb,
      bidUsd10: 10_000, askUsd10: 10_000, spread: 0.01, bestBid: 0.52, bestAsk: 0.53,
      bookHash: `h${ts}`,
    })
  }

  it('reads a -8% -> -20% slide as a negative trend term with a real sample count', () => {
    // Ten snapshots over 20s walking imbalance from -8% to -20%.
    for (let i = 0; i < 10; i++) {
      snap(NOW - 20_000 + i * 2_000, -0.08 - (0.12 * i) / 9, 0.53 - 0.001 * i)
    }

    const s = flow.computeFlowSignal({ book: HEALTHY(TOK), trades: [], now: NOW })
    const term = s.terms.find((t) => t.name === 'imbalanceTrend')!

    expect(term.available).toBe(true)
    expect(term.value).toBeLessThan(0)
    // -0.12 change over a 0.15 saturation => -0.8
    expect(term.value).toBeCloseTo(-0.8, 2)
    expect(term.detail).toMatch(/-8% -> -20%/)
    expect(term.detail).toMatch(/10 snapshots/)
    expect(s.snapshotCount).toBe(10)
    expect(s.direction).toBe('SELL')
  })

  it('widens the window rather than going blind when the poll cadence is slow', () => {
    // The exact situation that killed this term in production: a 38-market event
    // takes ~35s per request, so snapshots land ~45s apart and a fixed 30s lookback
    // never holds two of them. Storage had 7 rows spanning ~274s the whole time.
    const TOK3 = 'tok-slow-cadence'
    for (let i = 0; i < 7; i++) {
      store.recordSnapshot({
        tokenId: TOK3, ts: NOW - 274_000 + i * 45_000, mid: 0.525,
        fairValue: 0.53, microPrice: 0.53, imbTop10: -0.08 - (0.12 * i) / 6,
        bidUsd10: 10_000, askUsd10: 10_000, spread: 0.01, bestBid: 0.52, bestAsk: 0.53,
        bookHash: `slow${i}`,
      })
    }

    const s = flow.computeFlowSignal({ book: HEALTHY(TOK3), trades: [], now: NOW })
    const term = s.terms.find((t) => t.name === 'imbalanceTrend')!

    // Available at all — which it was not before, on any busy event.
    expect(term.available).toBe(true)
    expect(s.trendWindowWidened).toBe(true)
    // Narrowest window that held the 3-sample floor: 120s lookback, 3 rows, 90s span.
    expect(s.snapshotCount).toBe(3)
    expect(s.trendWindowUsedMs).toBe(90_000)
    // -16% -> -20% over 90s is -4%, de-rated to -1.33% per 30s, over a 0.15
    // saturation => -0.089. Directionally right, and honestly small: a slide that
    // took 90s is not the same claim as the same slide in 30.
    expect(term.value).toBeCloseTo(-0.0889, 3)
    expect(term.detail).toMatch(/de-rated/)
    expect(term.detail).toMatch(/over 90s \(3 snapshots\)/)
  })

  it('refuses to call two snapshots a trend', () => {
    // Two rows are a difference. Reporting a direction off them is how a dashboard
    // manufactures confidence from a sample of one interval.
    const TOK4 = 'tok-two-rows'
    for (let i = 0; i < 2; i++) {
      store.recordSnapshot({
        tokenId: TOK4, ts: NOW - 200_000 + i * 100_000, mid: 0.5,
        fairValue: 0.5, microPrice: 0.5, imbTop10: -0.05 + 0.4 * i,
        bidUsd10: 10_000, askUsd10: 10_000, spread: 0.01, bestBid: 0.52, bestAsk: 0.53,
        bookHash: `two${i}`,
      })
    }

    const s = flow.computeFlowSignal({ book: HEALTHY(TOK4), trades: [], now: NOW })
    const term = s.terms.find((t) => t.name === 'imbalanceTrend')!

    expect(term.available).toBe(false)
    expect(term.value).toBe(0)
    expect(term.contribution).toBe(0)
    // The count is disclosed, so "unavailable" is distinguishable from "flat".
    expect(term.detail).toMatch(/only 2 snapshots/)
    expect(term.detail).toMatch(/need 3 before a change is a trend/)
  })

  it('saturates rather than exploding on a violent swing', () => {
    const TOK2 = 'tok-swing'
    for (let i = 0; i < 5; i++) {
      store.recordSnapshot({
        tokenId: TOK2, ts: NOW - 10_000 + i * 2_000, mid: 0.5,
        fairValue: 0.5, microPrice: 0.5, imbTop10: -0.9 + 0.45 * i,
        bidUsd10: 10_000, askUsd10: 10_000, spread: 0.01, bestBid: 0.52, bestAsk: 0.53,
        bookHash: `s${i}`,
      })
    }
    const s = flow.computeFlowSignal({ book: HEALTHY(TOK2), trades: [], now: NOW })
    const term = s.terms.find((t) => t.name === 'imbalanceTrend')!
    // Raw change is +1.8, which over a 0.15 saturation is +12 — clamped to 1.
    expect(term.value).toBe(1)
  })
})

// ===========================================================================
// The adaptive window search, isolated from the store
// ===========================================================================

describe('computeTrendWindow', () => {
  /** Minimal SnapshotDelta — only the fields the window search reads. */
  const delta = (samples: number, windowMs: number, imbalanceChange: number) => ({
    tokenId: 'tok', windowMs, samples, imbalanceChange,
    fairValueChange: 0, midChange: 0, bidDepthChange: 0, askDepthChange: 0,
    fairValueStdDev: 0, fairValuePathLength: 0,
    oldest: {} as never, newest: {} as never,
  })

  it('does not widen when the preferred window already fills', () => {
    const asked: number[] = []
    const r = flow.computeTrendWindow('tok', (_t, ms) => {
      asked.push(ms)
      return delta(8, 28_000, 0.06)
    })
    expect(asked).toEqual([30_000])
    expect(r.widened).toBe(false)
    // Inside the preferred window nothing is rescaled.
    expect(r.normalizedChange).toBeCloseTo(0.06, 6)
  })

  it('doubles the lookback until the sample floor is met, then stops', () => {
    const asked: number[] = []
    const r = flow.computeTrendWindow('tok', (_t, ms) => {
      asked.push(ms)
      return ms >= 120_000 ? delta(4, 100_000, 0.10) : delta(2, ms, 0.10)
    })
    expect(asked).toEqual([30_000, 60_000, 120_000])
    expect(r.widened).toBe(true)
    expect(r.delta?.samples).toBe(4)
  })

  it('de-rates a long window to a per-preferred-window rate', () => {
    // 15% over 300s is 1.5% per 30s. Reporting the 15% would let a slow drift score
    // like a fast one, which is the whole reason the saturation constant exists.
    const r = flow.computeTrendWindow('tok', () => delta(6, 300_000, 0.15))
    expect(r.normalizedChange).toBeCloseTo(0.015, 6)
  })

  it('never scales a short window UP', () => {
    // Two snapshots 200ms apart would extrapolate a 5% blip to 750% per 30s. The
    // rescale is one-directional on purpose: attenuate long windows, never amplify
    // short ones.
    const r = flow.computeTrendWindow('tok', () => delta(5, 200, 0.05))
    expect(r.normalizedChange).toBeCloseTo(0.05, 6)
  })

  it('gives up at the configured maximum instead of searching forever', () => {
    const asked: number[] = []
    const r = flow.computeTrendWindow('tok', (_t, ms) => {
      asked.push(ms)
      return delta(2, ms, 0.02) // never reaches the 3-sample floor
    })
    expect(asked).toEqual([30_000, 60_000, 120_000, 240_000, 300_000])
    // The best it found is still returned, so the caller can report the real count
    // and mark the term unavailable rather than say "no snapshots".
    expect(r.delta?.samples).toBe(2)
  })

  it('returns nothing when the token has no stored history at all', () => {
    const r = flow.computeTrendWindow('tok', () => null)
    expect(r.delta).toBeNull()
    expect(r.normalizedChange).toBe(0)
    expect(r.widened).toBe(false)
  })
})

// ===========================================================================
// Live event state
// ===========================================================================

describe('eventDivergence', () => {
  it('reads a score-implied edge as a directional term', () => {
    const s = flow.computeFlowSignal({
      book: HEALTHY('tok-event'), trades: [], eventImpliedProb: 0.75, now: NOW,
    })
    const term = s.terms.find((t) => t.name === 'eventDivergence')!
    expect(term.available).toBe(true)
    // Live event says 75%, market says ~52.5% — a 22.5pt gap saturates the term.
    expect(term.value).toBe(1)
    expect(term.detail).toMatch(/live event implies 75\.0% vs market/)
    expect(s.direction).toBe('BUY')
  })

  it('flips direction when the market is priced above the live-implied probability', () => {
    const s = flow.computeFlowSignal({
      book: HEALTHY('tok-event2'), trades: [], eventImpliedProb: 0.30, now: NOW,
    })
    expect(s.direction).toBe('SELL')
  })
})

// ===========================================================================
// Regime
// ===========================================================================

describe('regime classification', () => {
  it('reports HALTED above everything else when the kill switch is tripped', () => {
    gates.halt('test halt')
    const s = flow.computeFlowSignal({ book: HEALTHY('tok-halt'), trades: stream(50, 'BUY'), now: NOW })
    expect(s.regime).toBe('HALTED')
    gates.resume()
  })

  it('reports EVENT when a recent trade swept multiple levels', () => {
    const before = HEALTHY('tok-sweep')
    // 6,000 shares eats 0.53 (2k) and 0.54 (3k) and bites into 0.55.
    const sweeper = trade('BUY', 6_000, 0.55, 5_000)
    const s = flow.computeFlowSignal({
      book: before, trades: [sweeper], bookBeforeLastTrade: before, now: NOW,
    })
    expect(s.recentSweep).not.toBeNull()
    expect(s.recentSweep!.levelsWalked).toBeGreaterThan(1)
    expect(s.regime).toBe('EVENT')
  })

  it('ignores a sweep that is no longer recent', () => {
    const before = HEALTHY('tok-oldsweep')
    const stale = trade('BUY', 6_000, 0.55, 120_000) // 2 minutes ago
    const s = flow.computeFlowSignal({
      book: before, trades: [stale], bookBeforeLastTrade: before, now: NOW,
    })
    expect(s.recentSweep).toBeNull()
    expect(s.regime).not.toBe('EVENT')
  })

  it('is QUIET on a token with no stored history', () => {
    const s = flow.computeFlowSignal({ book: HEALTHY('tok-fresh'), trades: [], now: NOW })
    expect(s.regime).toBe('QUIET')
  })

  it('reports TRENDING when the move is both big enough and directional', () => {
    const TOK = 'tok-trending'
    // Nine tightly clustered samples, then a decisive break upward.
    for (let i = 0; i < 9; i++) {
      store.recordSnapshot({
        tokenId: TOK, ts: NOW - 20_000 + i * 1_000, mid: 0.5,
        fairValue: 0.500 + (i % 2) * 0.0005, microPrice: 0.5, imbTop10: 0,
        bidUsd10: 10_000, askUsd10: 10_000, spread: 0.01, bestBid: 0.52, bestAsk: 0.53,
        bookHash: `t${i}`,
      })
    }
    store.recordSnapshot({
      tokenId: TOK, ts: NOW - 1_000, mid: 0.5, fairValue: 0.53, microPrice: 0.53, imbTop10: 0,
      bidUsd10: 10_000, askUsd10: 10_000, spread: 0.01, bestBid: 0.52, bestAsk: 0.53,
      bookHash: 't-break',
    })
    const s = flow.computeFlowSignal({ book: HEALTHY(TOK), trades: [], now: NOW })
    // 3c net move, 3.4c travelled — 88% efficient, and far above the half-cent floor.
    expect(s.regime).toBe('TRENDING')
  })

  it('does not call a sub-tick creep a trend', () => {
    // The exact false positive observed live: a book at 98.8c that drifted a tenth of
    // a cent with zero trades, badged TRENDING. A monotone series always has
    // |net change| > 2 std-dev, so the old variance test had no magnitude floor and
    // this was labelled a trend by construction.
    const TOK = 'tok-creep'
    for (let i = 0; i < 6; i++) {
      store.recordSnapshot({
        tokenId: TOK, ts: NOW - 60_000 + i * 10_000, mid: 0.988,
        fairValue: 0.9880 + i * 0.0002, microPrice: 0.988, imbTop10: -0.88,
        bidUsd10: 10_000, askUsd10: 10_000, spread: 0.002, bestBid: 0.987, bestAsk: 0.989,
        bookHash: `creep${i}`,
      })
    }
    const s = flow.computeFlowSignal({ book: HEALTHY(TOK), trades: [], now: NOW })
    // Perfectly directional — efficiency is 1.0 — and still not a trend, because
    // 0.1c cannot pay for the spread it would take to act on it.
    expect(s.regime).toBe('QUIET')
  })

  it('does not call a round trip a trend, however far the price travelled', () => {
    // Up 8c and back down to 0.7c above where it started. The displacement clears
    // the magnitude floor; the shape does not, and this is what the efficiency
    // ratio is for — 15c of travel bought 0.7c of progress.
    const TOK = 'tok-roundtrip'
    const path = [0.50, 0.53, 0.56, 0.58, 0.55, 0.52, 0.507]
    path.forEach((fv, i) => {
      store.recordSnapshot({
        tokenId: TOK, ts: NOW - 70_000 + i * 10_000, mid: fv,
        fairValue: fv, microPrice: fv, imbTop10: 0,
        bidUsd10: 10_000, askUsd10: 10_000, spread: 0.01, bestBid: 0.52, bestAsk: 0.53,
        bookHash: `rt${i}`,
      })
    })
    const s = flow.computeFlowSignal({ book: HEALTHY(TOK), trades: [], now: NOW })
    expect(s.regime).toBe('QUIET')
  })
})

// ===========================================================================
// The calibration lock — this is what stops the signal from sizing
// ===========================================================================

describe('calibration lock', () => {
  it('reports zero expected edge and says why, while uncalibrated', () => {
    const s = flow.computeFlowSignal({
      book: HEALTHY('tok-cal'), trades: stream(300, 'BUY', 100, 0.53), now: NOW,
    })
    expect(flow.FLOW_CONFIG.calibrated).toBe(false)
    expect(s.expectedEdgeCents).toBe(0)
    expect(s.calibrationWarning).toMatch(/UNCALIBRATED/)
    // Names the instrument that can actually measure the edge. It used to point at
    // scripts/backtest-signal.ts, which predates this engine and backtests the older
    // imbalance-only signal against price history — so following the instruction
    // could never produce a FLOW_EDGE_CENTS_AT_100 for this composite.
    expect(s.calibrationWarning).toMatch(/track-record/)
    expect(s.calibrationWarning).toMatch(/FLOW_EDGE_CENTS_AT_100/)
  })

  it('cannot clear the risk gates, no matter how strong the score looks', () => {
    // Everything the gates need, taken straight from the engine output.
    const s = flow.computeFlowSignal({
      book: HEALTHY('tok-gate'), trades: stream(300, 'BUY', 100, 0.53),
      eventImpliedProb: 0.95, now: NOW,
    })
    const verdict = gates.evaluateGates({
      tokenId: s.tokenId,
      engine: 'flow',
      intendedUsd: 1,
      expectedEdgeCents: s.expectedEdgeCents,
      roundTripCostCents: s.roundTripCostCents,
      tradeabilityReason: s.tradeabilityReason,
      tradeCount: s.tradeCount,
      windowNotionalUsd: s.windowNotionalUsd,
      snapshotCount: s.snapshotCount,
      bookAgeMs: 0,
    })
    expect(verdict.pass).toBe(false)
    expect(verdict.blockedBy).toBe('tradeability')
    expect(verdict.reason).toMatch(/no positive expected edge/)
  })
})
