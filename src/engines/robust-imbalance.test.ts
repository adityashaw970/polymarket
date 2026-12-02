import { describe, expect, it } from 'vitest'
import { RobustImbalanceTracker, computeRobustImbalanceSnapshot } from './robust-imbalance'
import { processMarketWsMessage, projectBook } from '../hooks/usePolymarketLiveStream'

const T0 = 1_796_200_000_000

describe('RobustImbalanceTracker', () => {
  it('heavily discounts brand-new flash spoof walls vs persistent resting liquidity and ramps over 4s', () => {
    const tracker = new RobustImbalanceTracker()
    const baseBids = [{ price: 0.49, size: 100 }]
    const baseAsks = [{ price: 0.51, size: 100 }]

    // Establish baseline and let base levels mature >= 4000ms
    tracker.update({ now: T0, bids: baseBids, asks: baseAsks })
    const matured = tracker.update({ now: T0 + 4500, bids: baseBids, asks: baseAsks })
    expect(matured.robustImbalance).toBeCloseTo(0, 4)

    // Inject brand-new 900-share bid flash wall at t = 4600 (age = 0 -> persistence = 0.2)
    const spoofed = tracker.update({
      now: T0 + 4600,
      bids: [
        { price: 0.49, size: 100 },
        { price: 0.48, size: 900 },
      ],
      asks: baseAsks,
    })

    // Raw imbalance jumps to ~+0.82, while robust stays dramatically muted
    expect(spoofed.rawImbalance).toBeGreaterThan(0.8)
    expect(spoofed.robustImbalance).toBeLessThan(spoofed.rawImbalance - 0.35)

    // After 4200ms without resizing out of 80%-125%, wall earns persistence credit
    const aged = tracker.update({
      now: T0 + 8800,
      bids: [
        { price: 0.49, size: 100 },
        { price: 0.48, size: 900 },
      ],
      asks: baseAsks,
    })
    expect(aged.robustImbalance).toBeGreaterThan(spoofed.robustImbalance + 0.1)

    // Sudden 2x resize (>125% refSize) resets persistence clock back down
    const resized = tracker.update({
      now: T0 + 8900,
      bids: [
        { price: 0.49, size: 100 },
        { price: 0.48, size: 1800 },
      ],
      asks: baseAsks,
    })
    expect(resized.robustImbalance).toBeLessThan(resized.rawImbalance - 0.25)
  })

  it('learns cancel survival online when one side flashes and cancels repeatedly without fills', () => {
    const tracker = new RobustImbalanceTracker()
    let t = T0

    for (let i = 0; i < 12; i++) {
      t += 600
      tracker.update({
        now: t,
        bids: [{ price: 0.49, size: 100 }],
        asks: [{ price: 0.51, size: 500 }],
      })
      t += 600
      // Ask wall repeatedly disappears with zero BUY fills
      tracker.update({
        now: t,
        bids: [{ price: 0.49, size: 100 }],
        asks: [{ price: 0.51, size: 50 }],
      })
    }

    const r = tracker.update({
      now: t + 500,
      bids: [{ price: 0.49, size: 100 }],
      asks: [{ price: 0.51, size: 100 }],
    })

    expect(r.askCancelRate).toBeGreaterThan(r.bidCancelRate + 0.2)
    // With equal 100/100 displayed size, higher ask cancel rate tilts survival toward bids
    expect(r.robustImbalance).toBeGreaterThan(0.1)
  })

  it('discounts symmetric LP reward-farming depth inside 1.5c–6c without erasing near-touch alpha', () => {
    const r = computeRobustImbalanceSnapshot({
      now: T0,
      midpoint: 0.5,
      spread: 0.02,
      bids: [
        { price: 0.49, size: 200 },
        { price: 0.46, size: 2000 }, // 4¢ from mid, mirrored by ask at 0.54
      ],
      asks: [
        { price: 0.51, size: 100 },
        { price: 0.54, size: 2000 },
      ],
    })

    expect(r.rewardFarmShare).toBeGreaterThan(0.95)
    // Near-touch is 200 vs 100; robust should reflect meaningful positive skew rather than getting drowned to ~+2%
    expect(r.rawImbalance).toBeLessThan(0.05)
    expect(r.robustImbalance).toBeGreaterThan(r.rawImbalance + 0.03)
  })

  it('boosts resting side weight on trailing 30s absorbed fills', () => {
    const tracker = new RobustImbalanceTracker()
    const bids = [{ price: 0.49, size: 100 }]
    const asks = [{ price: 0.51, size: 100 }]

    tracker.update({ now: T0, bids, asks })
    const r = tracker.update({
      now: T0 + 1000,
      bids,
      asks,
      recentTrades: [
        { side: 'SELL', price: 0.49, size: 600, timestamp: T0 + 900 },
      ],
    })

    expect(r.absorbedBidUsd).toBeCloseTo(600 * 0.49, 2)
    expect(r.robustImbalance).toBeGreaterThan(0.15)
  })

  it('produces rolling CKS OFI z-score surges bounded within [-4, 4]', () => {
    const tracker = new RobustImbalanceTracker()
    let t = T0

    // Warm up rolling OFI history with tiny oscillations around balanced touch
    for (let i = 0; i < 25; i++) {
      t += 200
      const wobble = i % 2 === 0 ? 5 : -5
      tracker.update({
        now: t,
        bids: [{ price: 0.49, size: 100 + wobble }],
        asks: [{ price: 0.51, size: 100 - wobble }],
      })
    }

    // Sudden massive bid step-up + ask thin-out -> positive OFI z-score spike
    const surge = tracker.update({
      now: t + 200,
      bids: [{ price: 0.50, size: 800 }],
      asks: [{ price: 0.52, size: 20 }],
    })

    expect(surge.ofiDelta).toBeGreaterThan(500)
    expect(surge.ofiZScore).toBeGreaterThan(1.5)
    expect(surge.ofiZScore).toBeLessThanOrEqual(4)
    expect(surge.ofiZScore).toBeGreaterThanOrEqual(-4)
  })

  it('detects unfilled >55% near-touch maker pull within <500ms and penalizes trust', () => {
    const tracker = new RobustImbalanceTracker()
    tracker.update({
      now: T0,
      bids: [{ price: 0.49, size: 300 }],
      asks: [{ price: 0.51, size: 500 }],
    })

    // 250ms later, 80% of ask depth vanishes with zero BUY executions
    const pulled = tracker.update({
      now: T0 + 250,
      bids: [{ price: 0.49, size: 300 }],
      asks: [{ price: 0.51, size: 80 }],
    })

    expect(pulled.makerPullDetected).toBe(true)
    expect(pulled.makerPullSide).toBe('ASK')
    expect(pulled.trust).toBeLessThan(0.6)
  })

  it('keeps microMinusMidCents bounded strictly within ±half-spread across extreme depth skew', () => {
    const spread = 0.04
    const r = computeRobustImbalanceSnapshot({
      now: T0,
      midpoint: 0.60,
      spread,
      bids: [{ price: 0.58, size: 50_000 }],
      asks: [{ price: 0.62, size: 1 }],
    })

    const halfSpreadCents = (spread / 2) * 100
    expect(r.microMinusMidCents).toBeLessThanOrEqual(halfSpreadCents + 1e-6)
    expect(r.microMinusMidCents).toBeGreaterThanOrEqual(-halfSpreadCents - 1e-6)
    expect(r.microprice).toBeGreaterThanOrEqual(0.58)
    expect(r.microprice).toBeLessThanOrEqual(0.62)
  })
})

describe('usePolymarketLiveStream robust-imbalance integration', () => {
  it('populates robustImbalance, microMinusMidCents, robustTrust, and ofiZScore via projectBook', () => {
    const books = new Map()
    const tracked = new Set(['tok-robust'])

    processMarketWsMessage(
      JSON.stringify({
        event_type: 'book',
        asset_id: 'tok-robust',
        timestamp: String(T0),
        bids: [
          { price: '0.60', size: '250' },
          { price: '0.59', size: '150' },
        ],
        asks: [
          { price: '0.62', size: '120' },
          { price: '0.63', size: '180' },
        ],
      }),
      books,
      tracked,
      T0,
    )

    const projected = projectBook('tok-robust', books.get('tok-robust')!)
    expect(Number.isFinite(projected.robustImbalance)).toBe(true)
    expect(projected.robustImbalance).toBeGreaterThan(-1)
    expect(projected.robustImbalance).toBeLessThan(1)
    expect(projected.robustTrust).toBeGreaterThan(0.4)
    expect(Math.abs(projected.microMinusMidCents)).toBeLessThanOrEqual(projected.spread * 50 + 1e-6)
    expect(projected.makerPullSide).toBe('NONE')
    expect(projected.rewardFarmShare).toBeGreaterThanOrEqual(0)
    expect(projected.rewardFarmShare).toBeLessThanOrEqual(1)
  })
})
