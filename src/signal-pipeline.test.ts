import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeEach, describe, expect, it } from 'vitest'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'polymarket-pipeline-'))
process.env.SIGNAL_DB_DIR = TMP
process.env.SIGNAL_DB_PATH = path.join(TMP, 'pipeline.db')

const pipeline = await import('./signal-pipeline')
const store = await import('./store/db')
const gates = await import('./risk/gates')
import type { OrderBook, UserTrade } from './types'

afterAll(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* temp dir */ }
})

beforeEach(() => {
  gates.resume()
  pipeline.resetSnapshotThrottle()
})

const NOW = Date.now()

const book = (
  tokenId: string,
  bids: [number, number][],
  asks: [number, number][],
): OrderBook => ({
  tokenId,
  bids: bids.map(([price, size]) => ({ price, size })),
  asks: asks.map(([price, size]) => ({ price, size })),
  timestamp: NOW,
})

const HEALTHY = (tokenId: string) => book(
  tokenId,
  [[0.52, 2_000], [0.51, 3_000], [0.50, 5_000]],
  [[0.53, 2_000], [0.54, 3_000], [0.55, 5_000]],
)

let seq = 0
function trade(over: Partial<UserTrade> = {}): UserTrade {
  seq++
  return {
    proxyWallet: `0xwallet${seq}`,
    userUsername: `trader${seq}`,
    conditionId: 'cond',
    marketId: 'mkt',
    marketTitle: 'Market',
    outcome: 'Yes',
    side: 'BUY',
    sharesTraded: 100,
    pricePerShare: 0.53,
    totalCost: 53,
    timestamp: NOW - 1_000,
    hashId: `0xhash${seq}`,
    ...over,
  } as UserTrade
}

// ===========================================================================
// The reported bug: one trade counted twice under two trader names
// ===========================================================================

describe('dedupeTrades', () => {
  it('collapses the maker and taker rows of a single match', () => {
    // Exactly the shape reported: one on-chain match, two rows, two names, and a
    // whale count of 2 where the truth is 1.
    const raw = [
      trade({ hashId: '0xmatch', proxyWallet: '0xryan', userUsername: 'Ryan Nijboer', side: 'BUY', sharesTraded: 50_000 }),
      trade({ hashId: '0xmatch', proxyWallet: '0xtommaso', userUsername: 'Tommaso Compagnucci', side: 'SELL', sharesTraded: 50_000 }),
    ]
    const r = pipeline.dedupeTrades(raw)

    expect(r.received).toBe(2)
    expect(r.trades).toHaveLength(1)
    expect(r.collapsed).toBe(1)
    // Opposing sides on one hash: the surviving row's direction is not knowable
    // from this feed, and that is reported rather than papered over.
    expect(r.ambiguousDirection).toBe(1)
  })

  it('halves an 8-row list that is really 4 trades', () => {
    const raw = Array.from({ length: 4 }, (_, i) => [
      trade({ hashId: `0xm${i}`, proxyWallet: `0xmaker${i}`, side: 'BUY' }),
      trade({ hashId: `0xm${i}`, proxyWallet: `0xtaker${i}`, side: 'SELL' }),
    ]).flat()

    const r = pipeline.dedupeTrades(raw)
    expect(r.received).toBe(8)
    expect(r.trades).toHaveLength(4)
    expect(r.collapsed).toBe(4)
  })

  it('is deterministic across repolls regardless of API row order', () => {
    const a = trade({ hashId: '0xm', proxyWallet: '0xaaa' })
    const b = trade({ hashId: '0xm', proxyWallet: '0xbbb' })
    const first = pipeline.dedupeTrades([a, b]).trades[0].proxyWallet
    const second = pipeline.dedupeTrades([b, a]).trades[0].proxyWallet
    expect(first).toBe(second)
    expect(first).toBe('0xaaa')
  })

  it('keeps rows that have no hash rather than discarding real volume', () => {
    const raw = [
      trade({ hashId: '' }),
      trade({ hashId: '' }),
      trade({ hashId: '0xreal' }),
    ]
    const r = pipeline.dedupeTrades(raw)
    expect(r.trades).toHaveLength(3)
    expect(r.collapsed).toBe(0)
  })

  it('leaves a genuinely distinct trade list untouched', () => {
    const raw = Array.from({ length: 6 }, () => trade())
    const r = pipeline.dedupeTrades(raw)
    expect(r.trades).toHaveLength(6)
    expect(r.collapsed).toBe(0)
    expect(r.ambiguousDirection).toBe(0)
  })

  it('returns trades oldest-first so downstream bucketing is chronological', () => {
    const raw = [
      trade({ timestamp: NOW - 1_000 }),
      trade({ timestamp: NOW - 9_000 }),
      trade({ timestamp: NOW - 5_000 }),
    ]
    const ts = pipeline.dedupeTrades(raw).trades.map((t) => t.timestamp)
    expect(ts).toEqual([...ts].sort((a, b) => a - b))
  })
})

// ===========================================================================
// Persistence — the thing that makes a rate of change possible at all
// ===========================================================================

describe('snapshot persistence', () => {
  it('writes a snapshot on the first poll of a token', () => {
    const r = pipeline.processToken(HEALTHY('tok-first'), [], { now: NOW })
    expect(r.snapshotWritten).toBe(true)
    expect(store.getSnapshotSeries('tok-first', 60_000)).toHaveLength(1)
  })

  it('does not write an identical row on every 1s poll', () => {
    const b = HEALTHY('tok-static')
    // Ten polls one second apart against an unchanged book.
    for (let i = 0; i < 10; i++) {
      pipeline.processToken(b, [], { now: NOW + i * 1_000 })
    }
    const series = store.getSnapshotSeries('tok-static', 60_000)
    // The 5s heartbeat leaves a trail without inflating the sample count tenfold.
    expect(series.length).toBeGreaterThanOrEqual(2)
    expect(series.length).toBeLessThanOrEqual(4)
  })

  // The floor is 1s, not zero. The poll path could never fire faster than that,
  // but the book recorder streaming the same token can fire six times a second,
  // and both share this throttle — so the granularity of "immediately" is one
  // second. What the test still pins is that a real change is not suppressed until
  // the 5s heartbeat.
  it('writes immediately when the book actually changes', () => {
    pipeline.processToken(HEALTHY('tok-moving'), [], { now: NOW })
    const moved = book('tok-moving', [[0.51, 2_000], [0.50, 3_000]], [[0.54, 2_000], [0.55, 3_000]])
    const r = pipeline.processToken(moved, [], { now: NOW + 1_000 })
    expect(r.snapshotWritten).toBe(true)
    expect(store.getSnapshotSeries('tok-moving', 60_000)).toHaveLength(2)
  })

  // Two writers, one row. Without a shared throttle a token that is both polled
  // and recorded gets two rows a second apart computed from different flow
  // windows, and `snapshots.fair_value` ends up carrying two definitions.
  it('suppresses a second writer inside the same second', () => {
    const b = HEALTHY('tok-shared')
    expect(pipeline.processToken(b, [], { now: NOW }).snapshotWritten).toBe(true)
    expect(pipeline.processToken(b, [], { now: NOW + 200 }).snapshotWritten).toBe(false)
    expect(store.getSnapshotSeries('tok-shared', 60_000)).toHaveLength(1)
  })
})

describe('trade persistence', () => {
  it('reports only genuinely new trades, so a repoll adds nothing', () => {
    const b = HEALTHY('tok-trades')
    const trades = [
      trade({ hashId: '0xp1', sharesTraded: 1_000 }),
      trade({ hashId: '0xp2', sharesTraded: 2_000 }),
    ]
    const first = pipeline.processToken(b, trades, { now: NOW })
    expect(first.newTrades).toBe(2)

    const second = pipeline.processToken(b, trades, { now: NOW + 1_000 })
    expect(second.newTrades).toBe(0)
  })

  it('never stores the double-counted notional', () => {
    const b = HEALTHY('tok-notional')
    pipeline.processToken(b, [
      trade({ hashId: '0xdupe', proxyWallet: '0xmaker', side: 'BUY', sharesTraded: 10_000, pricePerShare: 0.5 }),
      trade({ hashId: '0xdupe', proxyWallet: '0xtaker', side: 'SELL', sharesTraded: 10_000, pricePerShare: 0.5 }),
    ], { now: NOW })

    const stats = store.getTradeStats('tok-notional', 60_000)
    expect(stats.count).toBe(1)
    // $5,000 of volume changed hands, not $10,000.
    expect(stats.notionalUsd).toBeCloseTo(5_000, 6)
  })
})

// ===========================================================================
// The rate of change a stateless dashboard cannot produce
// ===========================================================================

describe('rate of change across polls', () => {
  it('turns a sequence of polls into a real imbalance trend', () => {
    const TOK = 'tok-derivative'
    // Ask side thickens over 24s: bid/ask imbalance slides negative.
    for (let i = 0; i < 12; i++) {
      const askSize = 2_000 + i * 1_200
      pipeline.processToken(
        book(TOK, [[0.52, 2_000], [0.51, 3_000]], [[0.53, askSize], [0.54, askSize]]),
        [],
        { now: NOW - 24_000 + i * 2_000 },
      )
    }

    const final = pipeline.processToken(
      book(TOK, [[0.52, 2_000], [0.51, 3_000]], [[0.53, 16_000], [0.54, 16_000]]),
      [],
      { now: NOW },
    )

    const trend = final.signal.terms.find((t) => t.name === 'imbalanceTrend')!
    expect(trend.available).toBe(true)
    // Depth piling up on the ask side is a negative imbalance trend.
    expect(trend.value).toBeLessThan(0)
    expect(final.signal.snapshotCount).toBeGreaterThan(5)
    expect(trend.detail).toMatch(/snapshots/)
  })
})

// ===========================================================================
// Output shape the panel consumes
// ===========================================================================

describe('processToken output', () => {
  it('returns the full gate checklist rather than only the first failure', () => {
    const r = pipeline.processToken(HEALTHY('tok-checklist'), [], { now: NOW, bookAgeMs: 60_000 })
    const names = r.gates.gates.map((g) => g.gate)
    expect(names).toContain('staleness')
    expect(names).toContain('tradeability')
    expect(names).toContain('sample-size')
    expect(names).toContain('armed')
    expect(r.gates.pass).toBe(false)
  })

  it('cannot pass the gates while the flow engine is uncalibrated', () => {
    const trades = Array.from({ length: 300 }, (_, i) =>
      trade({ hashId: `0xcal${i}`, timestamp: NOW - i * 50, sharesTraded: 500 }))
    const r = pipeline.processToken(HEALTHY('tok-uncal'), trades, { now: NOW, bookAgeMs: 100 })
    expect(r.signal.expectedEdgeCents).toBe(0)
    expect(r.gates.pass).toBe(false)
    expect(r.gates.blockedBy).toBe('tradeability')
  })

  it('quotes a cost ladder in cents versus fair value, not a percentage', () => {
    const r = pipeline.processToken(HEALTHY('tok-ladder'), [], { now: NOW })
    expect(r.costLadder.map((c) => c.sizeUsd)).toEqual([100, 500, 1_000, 5_000])

    const small = r.costLadder[0]
    expect(small.buyCostCents).not.toBeNull()
    expect(small.buyFillRatio).toBeCloseTo(1, 6)
    // Buying at 0.53 against a ~0.525 fair value is about half a cent.
    expect(small.buyCostCents!).toBeGreaterThan(0)
    expect(small.buyCostCents!).toBeLessThan(2)
  })

  it('varies the cost ladder with size, unlike the flat percentage it replaces', () => {
    // A shallow book: $100 fills at the top, $5,000 cannot.
    const shallow = book('tok-shallow', [[0.52, 300]], [[0.53, 300]])
    const r = pipeline.processToken(shallow, [], { now: NOW })
    const [smallest, , , largest] = r.costLadder

    expect(smallest.buyFillRatio).toBeCloseTo(1, 6)
    expect(largest.buyFillRatio).toBeLessThan(1)
    expect(largest.buyCostCents).toBeNull()
    expect(largest.reason).toBeTruthy()
  })

  it('reports the dedupe result so the panel can disclose it', () => {
    const r = pipeline.processToken(HEALTHY('tok-disclose'), [
      trade({ hashId: '0xd1', proxyWallet: '0xa', side: 'BUY' }),
      trade({ hashId: '0xd1', proxyWallet: '0xb', side: 'SELL' }),
      trade({ hashId: '0xd2' }),
    ], { now: NOW })
    expect(r.dedupe.received).toBe(3)
    expect(r.dedupe.collapsed).toBe(1)
    expect(r.dedupe.trades).toHaveLength(2)
  })

  // This used to assert the opposite — that every poll stored a signal row "for
  // later calibration". It did, and that was the bug: 512 rows accumulated from
  // observations 21s apart, none of which any streak was ever built from, and the
  // table looked like a working pipeline while grading as nothing. Signal rows are
  // written by `src/signal-runner.ts` now, from the observations that actually fed
  // the state machine, and a row written here would be a row with no streak behind
  // it. See the module header for the measurement.
  it('stores no signal row of its own', () => {
    const TOK = 'tok-recorded'
    pipeline.processToken(HEALTHY(TOK), [trade({ hashId: '0xsig' })], { now: NOW })
    expect(store.getRecentSignals(10, TOK)).toHaveLength(0)
  })

  // Trades are the exception, and the asymmetry is deliberate: the CLOB market
  // stream carries no trader-attributed fills, so this is the only path that can
  // store them and the whale term is exactly as fresh as the last poll.
  it('still stores the trades, because nothing else can', () => {
    const TOK = 'tok-trades-only'
    const r = pipeline.processToken(HEALTHY(TOK), [trade({ hashId: '0xt1' })], { now: NOW })
    expect(r.newTrades).toBe(1)
    expect(store.getTrades(TOK, 60_000)).toHaveLength(1)
  })

  it('reports an unevaluated token as unevaluated rather than as a weak signal', () => {
    const r = pipeline.processToken(HEALTHY('tok-unevaluated'), [], { now: NOW })

    expect(r.evaluation.by).toBe('none')
    expect(r.evaluation.score).toBeNull()
    expect(r.evaluation.observations).toBe(0)
    expect(r.evaluation.streakable).toBeNull()
    expect(r.evaluation.reason).toBeTruthy()

    // `0/0`, not `0/5`. A real streak always carries the configured denominator, so
    // this is unmistakably "nobody counted" rather than "counted to zero" — the two
    // rendered identically for the entire period the composite could not arm.
    expect(r.hysteresis.progress).toBe('0/0')
    expect(r.hysteresis.active).toBe(false)
    expect(r.hysteresis.transition).toBe('none')
    expect(r.hysteresis.reason).toMatch(/not being evaluated/)
  })
})
