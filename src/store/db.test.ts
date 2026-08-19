import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// db.ts resolves its path from env at module load, so the temp dir must be set
// before the dynamic import below.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'polymarket-store-'))
process.env.SIGNAL_DB_DIR = TMP
process.env.SIGNAL_DB_PATH = path.join(TMP, 'test.db')

type Store = typeof import('./db')
let store: Store

beforeAll(async () => {
  store = await import('./db')
})

afterAll(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* temp dir */ }
})

describe('store bootstrap', () => {
  it('opens and reports ready', () => {
    expect(store.isStoreReady()).toBe(true)
    expect(store.storeStats().ready).toBe(true)
  })
})

describe('trade dedupe — the whale double-count fix', () => {
  it('collapses the maker row and taker row of a single on-chain match', () => {
    // This is what the Data API actually returns for ONE match: same transaction
    // hash, two different wallets (which is how "Ryan Nijboer" and "Tommaso
    // Compagnucci" both appeared for the same trade).
    const inserted = store.recordTrades([
      { hashId: '0xmatch1', tokenId: 'tokA', ts: 1_000, side: 'BUY', price: 0.5, size: 10_000, wallet: '0xmaker' },
      { hashId: '0xmatch1', tokenId: 'tokA', ts: 1_000, side: 'SELL', price: 0.5, size: 10_000, wallet: '0xtaker' },
    ])
    expect(inserted).toBe(1)

    const stats = store.getTradeStats('tokA', Number.MAX_SAFE_INTEGER)
    expect(stats.count).toBe(1)
    // Not $10,000 counted twice.
    expect(stats.notionalUsd).toBeCloseTo(5_000, 6)
  })

  it('is idempotent across repeated polls of an overlapping feed page', () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({
      hashId: `0xrepeat${i}`, tokenId: 'tokB', ts: 2_000 + i,
      side: 'BUY', price: 0.4, size: 100, wallet: '0xw',
    }))
    expect(store.recordTrades(rows)).toBe(5)
    expect(store.recordTrades(rows)).toBe(0) // second poll adds nothing
    expect(store.getTradeStats('tokB', Number.MAX_SAFE_INTEGER).count).toBe(5)
  })

  it('separates buy and sell notional for flow', () => {
    store.recordTrades([
      { hashId: '0xf1', tokenId: 'tokC', ts: 3_000, side: 'BUY', price: 0.5, size: 200, wallet: '0xa' },
      { hashId: '0xf2', tokenId: 'tokC', ts: 3_001, side: 'SELL', price: 0.5, size: 100, wallet: '0xb' },
    ])
    const s = store.getTradeStats('tokC', Number.MAX_SAFE_INTEGER)
    expect(s.buyUsd).toBeCloseTo(100, 6)
    expect(s.sellUsd).toBeCloseTo(50, 6)
  })
})

describe('snapshot time series — what the stateless dashboard could not do', () => {
  const snap = (ts: number, fairValue: number, imb: number, tokenId = 'tokTS') => ({
    tokenId, ts, mid: fairValue, fairValue, microPrice: fairValue,
    imbTop10: imb, bidUsd10: 5_000, askUsd10: 4_000, spread: 0.01,
    bestBid: fairValue - 0.005, bestAsk: fairValue + 0.005, bookHash: `h${ts}`,
  })

  it('returns null with fewer than 2 samples instead of a fake zero', () => {
    expect(store.getSnapshotDelta('tokEmpty', 60_000)).toBeNull()
    // One sample is still not a rate of change.
    store.recordSnapshot(snap(Date.now(), 0.5, 0, 'tokEmpty'))
    expect(store.getSnapshotDelta('tokEmpty', 60_000)).toBeNull()
  })

  it('computes rate-of-change across the window', () => {
    const now = Date.now()
    store.recordSnapshot(snap(now - 30_000, 0.40, -0.08))
    store.recordSnapshot(snap(now - 15_000, 0.44, -0.14))
    store.recordSnapshot(snap(now - 1_000, 0.48, -0.20))

    const d = store.getSnapshotDelta('tokTS', 60_000)
    expect(d).not.toBeNull()
    expect(d!.samples).toBe(3)
    // The exact signal that was impossible before: imbalance -8% -> -20%.
    expect(d!.imbalanceChange).toBeCloseTo(-0.12, 6)
    expect(d!.fairValueChange).toBeCloseTo(0.08, 6)
    expect(d!.fairValueStdDev).toBeGreaterThan(0)
    // Straight-line climb, so distance travelled equals net displacement.
    expect(d!.fairValuePathLength).toBeCloseTo(0.08, 6)
  })

  it('separates distance travelled from net displacement', () => {
    // The two numbers the regime classifier needs to tell a trend from a round trip.
    // Std-dev cannot: it describes spread around a mean, not direction of travel.
    const now = Date.now()
    const TOK = 'tokPath'
    store.recordSnapshot(snap(now - 30_000, 0.50, 0, TOK))
    store.recordSnapshot(snap(now - 20_000, 0.56, 0, TOK))
    store.recordSnapshot(snap(now - 10_000, 0.50, 0, TOK))

    const d = store.getSnapshotDelta(TOK, 60_000)!
    expect(d.fairValueChange).toBeCloseTo(0, 6)   // went nowhere
    expect(d.fairValuePathLength).toBeCloseTo(0.12, 6) // travelled 12c doing it
  })

  it('returns the series oldest-first so derivatives have the right sign', () => {
    const series = store.getSnapshotSeries('tokTS', 60_000)
    expect(series.length).toBeGreaterThanOrEqual(3)
    for (let i = 1; i < series.length; i++) {
      expect(series[i].ts).toBeGreaterThanOrEqual(series[i - 1].ts)
    }
  })
})

describe('risk state persistence', () => {
  it('round-trips a value and survives being re-read', () => {
    expect(store.getRiskState('halted')).toBeNull()
    store.setRiskState('halted', 'daily-loss-limit')
    expect(store.getRiskState('halted')).toBe('daily-loss-limit')
    store.setRiskState('halted', 'false')
    expect(store.getRiskState('halted')).toBe('false')
  })
})

describe('order and fill audit trail', () => {
  it('records an order, updates its status, and attributes a fill', () => {
    store.recordOrder({
      id: 'ord-1', tokenId: 'tokA', ts: Date.now(), side: 'BUY', price: 0.5,
      size: 100, orderType: 'FOK', clobId: null, status: 'PENDING',
      rawJson: '{}', engine: 'arb',
    })
    expect(store.getOpenOrders().some((o) => o.id === 'ord-1')).toBe(true)

    store.updateOrderStatus('ord-1', 'FILLED', 'clob-abc')
    expect(store.getOpenOrders().some((o) => o.id === 'ord-1')).toBe(false)

    store.recordFill({ orderId: 'ord-1', ts: Date.now(), price: 0.5, size: 100, fee: 0.1 })
    const pnl = store.getRealizedPnl(0)
    expect(pnl.fills).toBe(1)
    expect(pnl.grossUsd).toBeCloseTo(50, 6)
    expect(pnl.feesUsd).toBeCloseTo(0.1, 6)
  })

  it('records blocked signals too, so vetoes are auditable', () => {
    store.recordSignal({
      tokenId: 'tokA', ts: Date.now(), direction: 'BUY', score: 82,
      gatesJson: JSON.stringify([{ gate: 'tradeability', pass: false, reason: 'round-trip 43c' }]),
      regime: 'QUIET', acted: false, engine: 'flow',
    })
    const recent = store.getRecentSignals(10, 'tokA')
    expect(recent).toHaveLength(1)
    expect(recent[0].acted).toBe(false)
    expect(recent[0].score).toBe(82)
    expect(JSON.parse(recent[0].gatesJson)[0].pass).toBe(false)
  })
})
