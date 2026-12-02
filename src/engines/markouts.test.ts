import { describe, expect, it } from 'vitest'
import {
  computeMarkoutAnalytics,
  MarkoutTracker,
  type MarkoutTrade,
  type MidPointSample,
} from './markouts'
import { computeFeedLagStats, FeedLagTracker } from './feed-lag'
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

describe('computeMarkoutAnalytics — realized adverse selection', () => {
  it('computes signed 1s/5s/30s/2m markouts, buy/sell splits, and size buckets accurately', () => {
    const t0 = 1_700_000_000_000
    const mids: MidPointSample[] = [
      { ts: t0 + 0, mid: 0.50 },
      { ts: t0 + 1_200, mid: 0.51 },
      { ts: t0 + 5_200, mid: 0.52 },
      { ts: t0 + 30_200, mid: 0.53 },
      { ts: t0 + 120_200, mid: 0.54 },
      { ts: t0 + 250_000, mid: 0.50 },
      { ts: t0 + 251_200, mid: 0.49 },
      { ts: t0 + 255_200, mid: 0.48 },
      { ts: t0 + 280_200, mid: 0.47 },
      { ts: t0 + 370_200, mid: 0.46 },
    ]
    const trades: MarkoutTrade[] = [
      // Informed BUY @ 50c -> mid rises +2c at 5s
      { ts: t0, price: 0.50, size: 100, side: 'BUY' },          // $50 small
      { ts: t0 + 100, price: 0.50, size: 400, side: 'BUY' },    // $200 medium
      // Informed SELL @ 50c -> mid drops -2c at 5s (+2c seller markout)
      { ts: t0 + 250_000, price: 0.50, size: 1200, side: 'SELL' }, // $600 large
      { ts: t0 + 250_100, price: 0.50, size: 1200, side: 'SELL' }, // $600 large
    ]

    const res = computeMarkoutAnalytics(trades, mids)
    expect(res.available).toBe(true)
    expect(res.primaryHorizon).toBe('5s')
    expect(res.primaryMeanCents).toBeCloseTo(2.0, 2)
    expect(res.adverseSelectionCents).toBeCloseTo(2.0, 2)
    expect(res.regime).toBe('TOXIC_TAKER_ONLY')
    expect(res.horizons['5s'].buyMeanCents).toBeCloseTo(2.0, 2)
    expect(res.horizons['5s'].sellMeanCents).toBeCloseTo(2.0, 2)
    expect(res.horizons['30s'].meanCents).toBeCloseTo(3.0, 2)
    expect(res.horizons['2m'].meanCents).toBeCloseTo(4.0, 2)
    expect(res.horizons['5s'].sizeBuckets.find((b) => b.label === 'large')?.samples).toBe(2)
  })

  it('stays WARMING_UP with zero adverse selection until minSamples fills are scored', () => {
    const t0 = 1_700_000_000_000
    const res = computeMarkoutAnalytics(
      [
        { ts: t0, price: 0.50, size: 50, side: 'BUY' },
        { ts: t0 + 1_000, price: 0.50, size: 50, side: 'BUY' },
      ],
      [
        { ts: t0 + 5_000, mid: 0.52 },
        { ts: t0 + 6_000, mid: 0.52 },
      ],
    )
    expect(res.available).toBe(false)
    expect(res.regime).toBe('WARMING_UP')
    expect(res.adverseSelectionCents).toBe(0)
  })

  it('classifies mean-reverting retail flow as CALM_MAKER with zero adverse selection', () => {
    const t0 = 1_700_000_000_000
    const trades: MarkoutTrade[] = []
    const mids: MidPointSample[] = []
    for (let i = 0; i < 10; i++) {
      const ts = t0 + i * 10_000
      // Taker buys at 51c ask -> mid reverts down to 49.5c 5s later (-1.5c markout!)
      trades.push({ ts, price: 0.51, size: 60, side: 'BUY' })
      mids.push({ ts, mid: 0.50 })
      mids.push({ ts: ts + 5_000, mid: 0.495 })
    }

    const res = computeMarkoutAnalytics(trades, mids)
    expect(res.available).toBe(true)
    expect(res.primaryMeanCents).toBeLessThan(0)
    expect(res.adverseSelectionCents).toBe(0)
    expect(res.regime).toBe('CALM_MAKER')
  })

  it('deduplicates streaming trades in MarkoutTracker', () => {
    const t0 = 1_700_000_000_000
    const tracker = new MarkoutTracker()
    const batch: MarkoutTrade[] = [
      { ts: t0, price: 0.50, size: 50, side: 'BUY' },
      { ts: t0 + 10_000, price: 0.50, size: 50, side: 'BUY' },
      { ts: t0 + 20_000, price: 0.50, size: 50, side: 'BUY' },
      { ts: t0 + 30_000, price: 0.50, size: 50, side: 'BUY' },
    ]
    tracker.recordTrades(batch)
    tracker.recordTrades(batch) // Duplicate poll should be ignored
    for (let i = 0; i < 4; i++) {
      tracker.recordMid(t0 + i * 10_000 + 5_000, 0.515)
    }
    const snap = tracker.snapshot()
    expect(snap.totalTradesObserved).toBe(4)
    expect(snap.totalScoredPrimary).toBe(4)
    expect(snap.primaryMeanCents).toBeCloseTo(1.5, 2)
  })
})

describe('computeFeedLagStats & FeedLagTracker — score feed vs CLOB lag', () => {
  it('detects FEED_LEADS when CLOB book consistently jumps ~1.8s AFTER feed events', () => {
    const t0 = 1_700_000_000_000
    const stats = computeFeedLagStats(
      [
        { ts: t0, label: '8-6' },
        { ts: t0 + 40_000, label: '9-6' },
        { ts: t0 + 80_000, label: '10-6' },
      ],
      [
        { ts: t0 + 1_800, deltaMidCents: 4.5, midAfter: 0.65 },
        { ts: t0 + 41_900, deltaMidCents: 4.0, midAfter: 0.69 },
        { ts: t0 + 81_700, deltaMidCents: 3.5, midAfter: 0.725 },
      ],
    )
    expect(stats.status).toBe('FEED_LEADS')
    expect(stats.modelLeadsBook).toBe(true)
    expect(stats.samples).toBe(3)
    expect(stats.medianLagMs).toBe(1800)
    expect(stats.badgeText).toContain('ahead of book')
  })

  it('detects BOOK_LEADS when CLOB book jumps ~2.3s BEFORE free feed updates', () => {
    const t0 = 1_700_000_000_000
    const tracker = new FeedLagTracker({ minJumpCents: 1.8 })
    tracker.recordMidUpdate(t0, 0.50)
    tracker.recordMidUpdate(t0 + 1_000, 0.55) // Book jumps +5c at t0 + 1s
    tracker.recordFeedEvent(t0 + 3_300, '7-6') // Feed catches up 2.3s later

    tracker.recordMidUpdate(t0 + 30_000, 0.55)
    tracker.recordMidUpdate(t0 + 31_000, 0.61) // Book jumps +6c at t0 + 31s
    tracker.recordFeedEvent(t0 + 33_300, '8-6') // Feed catches up 2.3s later

    const stats = tracker.snapshot()
    expect(stats.status).toBe('BOOK_LEADS')
    expect(stats.modelLeadsBook).toBe(false)
    expect(stats.medianLagMs).toBe(-2300)
    expect(stats.badgeText).toContain('behind book')
  })

  it('reports SYNCED within +-300ms and UNMEASURED with <2 samples', () => {
    const t0 = 1_700_000_000_000
    const one = computeFeedLagStats(
      [{ ts: t0, label: '1-0' }],
      [{ ts: t0 + 1_000, deltaMidCents: 3, midAfter: 0.53 }],
    )
    expect(one.status).toBe('UNMEASURED')
    expect(one.modelLeadsBook).toBe(false)

    const synced = computeFeedLagStats(
      [
        { ts: t0, label: '1-0' },
        { ts: t0 + 30_000, label: '2-0' },
      ],
      [
        { ts: t0 + 120, deltaMidCents: 3, midAfter: 0.53 },
        { ts: t0 + 29_900, deltaMidCents: 3, midAfter: 0.56 },
      ],
    )
    expect(synced.status).toBe('SYNCED')
    expect(synced.modelLeadsBook).toBe(false)
  })
})

describe('Integration: Markout replaces saturated raw VPIN & FeedLag blocks stale snipes', () => {
  it('allows passive MAKER_BUY when markout is CALM_MAKER even if raw VPIN is 96%', () => {
    const book = makeBook([[0.48, 500]], [[0.52, 500]])
    const calmMarkout = computeMarkoutAnalytics(
      Array.from({ length: 6 }, (_, i) => ({
        ts: 1_700_000_000_000 + i * 10_000,
        price: 0.51,
        size: 60,
        side: 'BUY' as const,
      })),
      Array.from({ length: 6 }, (_, i) => ({
        ts: 1_700_000_000_000 + i * 10_000 + 5_000,
        mid: 0.495,
      })),
    )
    expect(calmMarkout.regime).toBe('CALM_MAKER')

    // With saturated raw VPIN = 0.96 and NO markout, maker is blocked
    const vpinBlocked = evaluateExecutionDecision({
      book,
      fairProb: 0.525,
      vpin: 0.96,
      conviction: 60,
      takerFeeBps: 500,
      bankrollUsd: 500,
      maxTradeUsd: 100,
    })
    expect(vpinBlocked.action).toBe('NO_TRADE')

    // With CALM_MAKER markout override, passive MAKER_BUY @ 49c proceeds cleanly!
    const markoutAllowed = evaluateExecutionDecision({
      book,
      fairProb: 0.525,
      vpin: 0.96,
      conviction: 60,
      takerFeeBps: 500,
      bankrollUsd: 500,
      maxTradeUsd: 100,
      markoutSummary: calmMarkout,
    })
    expect(markoutAllowed.action).toBe('MAKER_BUY')
    expect(markoutAllowed.toxicitySource).toBe('MARKOUT')
    expect(markoutAllowed.vpinRegime).toBe('CALM_MAKER')
  })

  it('charges empirical adverseSelectionCents against maker edge', () => {
    const book = makeBook([[0.48, 500]], [[0.52, 500]])
    // Balanced markout with ~0.45c positive adverse selection
    const mids: MidPointSample[] = []
    const trades: MarkoutTrade[] = []
    for (let i = 0; i < 8; i++) {
      const ts = 1_700_000_000_000 + i * 10_000
      trades.push({ ts, price: 0.50, size: 100, side: 'BUY' })
      mids.push({ ts: ts + 5_000, mid: 0.5045 })
    }
    const mk = computeMarkoutAnalytics(trades, mids)
    expect(mk.available).toBe(true)
    expect(mk.adverseSelectionCents).toBeCloseTo(0.45, 2)

    const dec = evaluateExecutionDecision({
      book,
      fairProb: 0.525, // Maker bid @ 49c -> gross +3.5c - 0.45c AS = +3.05c net
      vpin: 0.40,
      conviction: 60,
      takerFeeBps: 500,
      bankrollUsd: 500,
      maxTradeUsd: 100,
      markoutSummary: mk,
    })
    expect(dec.action).toBe('MAKER_BUY')
    expect(dec.adverseSelectionCents).toBeCloseTo(0.45, 2)
    expect(dec.netEdgeCents).toBeCloseTo(3.05, 1)
  })

  it('suppresses SNIPE_OPEN in computeEventReactionWindow when feedLag is BOOK_LEADS', () => {
    const now = 1_700_000_000_000
    const bookLagStats = computeFeedLagStats(
      [
        { ts: now - 30_000, label: '8-6' },
        { ts: now - 10_000, label: '9-6' },
      ],
      [
        { ts: now - 32_300, deltaMidCents: 4, midAfter: 0.65 },
        { ts: now - 12_300, deltaMidCents: 4, midAfter: 0.69 },
      ],
    )
    expect(bookLagStats.status).toBe('BOOK_LEADS')

    const win = computeEventReactionWindow({
      now,
      lastEventChangeAt: now - 1_500,
      lastBookMoveAt: now - 5_000,
      exogenousProb: 0.65,
      bestBid: 0.55,
      bestAsk: 0.57,
      fillableBidUsd: 300,
      fillableAskUsd: 300,
      cancelSkew: 0,
      feedLag: bookLagStats,
    })
    expect(win.state).toBe('MAKERS_FADED')
    expect(win.detail).toContain('behind book')
  })
})
