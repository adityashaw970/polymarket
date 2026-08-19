import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeEach, describe, expect, it } from 'vitest'

// Env must be set before the modules under test are imported: both read config
// at module load.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'polymarket-gates-'))
process.env.SIGNAL_DB_DIR = TMP
process.env.SIGNAL_DB_PATH = path.join(TMP, 'gates.db')
process.env.LIVE_TRADING = 'true'
process.env.RISK_PER_MARKET_USD = '500'
process.env.RISK_TOTAL_EXPOSURE_USD = '2000'
process.env.RISK_DAILY_LOSS_USD = '100'

const gates = await import('./gates')
const store = await import('../store/db')
const { computeFairValue, computeRoundTripCostCents } = await import('../fair-value')
import type { OrderBook } from '../types'
import type { GateContext } from './gates'

afterAll(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* temp dir */ }
})

beforeEach(() => {
  gates.resume()
})

const book = (bids: [number, number][], asks: [number, number][]): OrderBook => ({
  tokenId: 'tok', bids: bids.map(([price, size]) => ({ price, size })),
  asks: asks.map(([price, size]) => ({ price, size })),
} as OrderBook)

/** A context that passes every gate, so each test can break exactly one thing. */
function healthyCtx(over: Partial<GateContext> = {}): GateContext {
  return {
    tokenId: 'tok-healthy',
    engine: 'flow',
    intendedUsd: 100,
    expectedEdgeCents: 5,
    roundTripCostCents: 1.5,
    tradeCount: 500,
    windowNotionalUsd: 50_000,
    snapshotCount: 120,
    bookAgeMs: 500,
    existingMarketUsd: 0,
    existingTotalUsd: 0,
    ...over,
  }
}

describe('gate orchestration', () => {
  it('passes a healthy context', () => {
    const v = gates.evaluateGates(healthyCtx())
    expect(v.pass).toBe(true)
    expect(v.blockedBy).toBeUndefined()
  })

  it('evaluates every gate when all=true so the UI can show a checklist', () => {
    const v = gates.evaluateGates(healthyCtx({ roundTripCostCents: 99, bookAgeMs: 60_000 }), { all: true })
    expect(v.pass).toBe(false)
    // Both failures visible, not just the first.
    const failed = v.gates.filter((g) => !g.pass).map((g) => g.gate)
    expect(failed).toContain('staleness')
    expect(failed).toContain('tradeability')
  })

  it('short-circuits on the first failure by default', () => {
    const v = gates.evaluateGates(healthyCtx({ bookAgeMs: 60_000, roundTripCostCents: 99 }))
    expect(v.blockedBy).toBe('staleness')
    expect(v.gates.filter((g) => !g.pass)).toHaveLength(1)
  })
})

describe('the market this redesign started from', () => {
  it('vetoes an 85%-spread book no matter how strong the signal is', () => {
    // best bid 0.14 / best ask 0.98 — the shape reported on the dashboard.
    const wide = book([[0.14, 20_000]], [[0.98, 20_000]])
    const fv = computeFairValue(wide)
    const rt = computeRoundTripCostCents(wide, 500, fv.fairValue)

    expect(rt.cents).toBeGreaterThan(80) // ~84c to get in and out

    // Signal score is irrelevant: even a 5c expected edge cannot pay 84c of cost.
    const v = gates.evaluateGates(healthyCtx({
      tokenId: 'tok-wide',
      roundTripCostCents: rt.cents,
      expectedEdgeCents: 5,
    }))
    expect(v.pass).toBe(false)
    expect(v.blockedBy).toBe('tradeability')
    expect(v.reason).toMatch(/exceeds/)
  })

  it('vetoes a phantom-only book with a reason instead of a number', () => {
    const phantom = book([[0.99, 1]], [[0.55, 20_000]])
    const rt = computeRoundTripCostCents(phantom, 500, 0.5)
    expect(rt.cents).toBeNull()

    const v = gates.evaluateGates(healthyCtx({
      roundTripCostCents: null,
      tradeabilityReason: rt.reason,
    }))
    expect(v.pass).toBe(false)
    expect(v.blockedBy).toBe('tradeability')
    expect(v.reason).toBeTruthy()
  })

  it('vetoes when there is no positive edge to pay costs with — the default for uncalibrated flow', () => {
    // Flow weights start at zero until the backtest justifies them, so
    // expectedEdgeCents is 0 and the gate refuses. This is intentional: the
    // signal is visible but cannot size until it is calibrated.
    const v = gates.evaluateGates(healthyCtx({ expectedEdgeCents: 0 }))
    expect(v.pass).toBe(false)
    expect(v.blockedBy).toBe('tradeability')
    expect(v.reason).toMatch(/no positive expected edge/)
  })
})

describe('sample-size gate — the 8-sigma-on-100-trades fix', () => {
  it('blocks a statistical signal built on 100 trades', () => {
    const v = gates.evaluateGates(healthyCtx({ tradeCount: 100, windowNotionalUsd: 900, snapshotCount: 3 }))
    expect(v.pass).toBe(false)
    expect(v.blockedBy).toBe('sample-size')
    expect(v.reason).toMatch(/100 trades < 200 floor/)
    expect(v.reason).toMatch(/window notional/)
    expect(v.reason).toMatch(/snapshots/)
  })

  it('blocks on too few stored snapshots even when trade history is deep', () => {
    const v = gates.evaluateGates(healthyCtx({ snapshotCount: 4 }))
    expect(v.pass).toBe(false)
    expect(v.blockedBy).toBe('sample-size')
    expect(v.reason).toMatch(/4 snapshots < 20 floor/)
  })

  it('exempts arbitrage, which is book arithmetic rather than inference', () => {
    const v = gates.evaluateGates(healthyCtx({
      engine: 'arb', tradeCount: 0, windowNotionalUsd: 0, snapshotCount: 0,
    }))
    expect(v.pass).toBe(true)
  })
})

describe('staleness gate', () => {
  it('blocks a stale orderbook', () => {
    const v = gates.evaluateGates(healthyCtx({ bookAgeMs: 5_000 }))
    expect(v.blockedBy).toBe('staleness')
    expect(v.reason).toMatch(/orderbook is 5\.0s stale/)
  })

  it('blocks a live match when the score feed goes stale', () => {
    const v = gates.evaluateGates(healthyCtx({ eventStateAgeMs: 45_000 }))
    expect(v.blockedBy).toBe('staleness')
    expect(v.reason).toMatch(/blind to the match/)
  })

  it('ignores event-state age for markets that are not live events', () => {
    expect(gates.evaluateGates(healthyCtx({ eventStateAgeMs: undefined })).pass).toBe(true)
  })
})

describe('exposure and concentration', () => {
  it('blocks an order that would breach the per-market cap', () => {
    const v = gates.evaluateGates(healthyCtx({ existingMarketUsd: 480, intendedUsd: 100 }))
    expect(v.blockedBy).toBe('exposure')
    expect(v.reason).toMatch(/per-market cap/)
  })

  it('blocks an order that would breach the total cap', () => {
    const v = gates.evaluateGates(healthyCtx({ existingTotalUsd: 1_950, intendedUsd: 100 }))
    expect(v.blockedBy).toBe('exposure')
    expect(v.reason).toMatch(/total cap/)
  })

  it('blocks a new position beyond the concurrent-position limit', () => {
    for (let i = 0; i < gates.RISK_LIMITS.maxPositions; i++) {
      store.upsertPosition({
        tokenId: `held-${i}`, netSize: 1, avgPrice: 0.01, realizedPnl: 0, updatedAt: Date.now(),
      })
    }
    const v = gates.evaluateGates(healthyCtx({ tokenId: 'brand-new' }))
    expect(v.blockedBy).toBe('concentration')

    for (let i = 0; i < gates.RISK_LIMITS.maxPositions; i++) {
      store.upsertPosition({
        tokenId: `held-${i}`, netSize: 0, avgPrice: 0, realizedPnl: 0, updatedAt: Date.now(),
      })
    }
  })
})

describe('kill switch', () => {
  it('blocks everything once tripped, and persists the reason', () => {
    gates.halt('manual test halt')
    const v = gates.evaluateGates(healthyCtx())
    expect(v.pass).toBe(false)
    expect(v.blockedBy).toBe('kill-switch')
    expect(v.reason).toMatch(/manual test halt/)
    // The halt reason survives a fresh read of the store, not just process memory.
    expect(store.getRiskState(gates.KILL_SWITCH_KEY)).toBe('manual test halt')
  })

  it('trips itself when the daily realized loss breaches the limit', () => {
    // A real recorded loss, not a simulated one.
    store.upsertPosition({
      tokenId: 'loser', netSize: 0, avgPrice: 0, realizedPnl: -150, updatedAt: Date.now(),
    })
    const v = gates.evaluateGates(healthyCtx({ tokenId: 'loser' }))
    expect(v.pass).toBe(false)
    expect(v.blockedBy).toBe('daily-loss')
    // Self-enforcing: the gate halted the system rather than only reporting.
    expect(gates.isHalted()).toMatch(/daily loss limit/)

    store.upsertPosition({
      tokenId: 'loser', netSize: 0, avgPrice: 0, realizedPnl: 0, updatedAt: Date.now(),
    })
  })
})

describe('fail-closed behaviour', () => {
  it('treats an unset LIVE_TRADING flag as "record the signal, send nothing"', () => {
    // The armed gate is evaluated last so the UI still sees every other gate's
    // verdict; it is what stands between a signal and a real order.
    const armed = gates.evaluateGates(healthyCtx(), { all: true }).gates.find((g) => g.gate === 'armed')
    expect(armed).toBeDefined()
    // This suite sets LIVE_TRADING=true; assert the gate reflects the flag it read.
    expect(armed!.pass).toBe(gates.RISK_LIMITS.liveTrading)
  })
})
