import { describe, expect, it } from 'vitest'
import {
  BookMicrostructureTracker,
  computeMultiLevelOFI,
} from './orderbook-microstructure'
import type { OrderBook } from '../types'
import type { WsTradeEvent } from '../clob-ws'

const T = 'token-1'
const NOW = 1_700_000_000_000

function makeBook(
  bids: [number, number][],
  asks: [number, number][],
  timestamp = NOW,
): OrderBook {
  return {
    tokenId: T,
    bids: bids.map(([price, size]) => ({ price, size })),
    asks: asks.map(([price, size]) => ({ price, size })),
    timestamp,
  }
}

function makeTrade(
  side: 'BUY' | 'SELL',
  price: number,
  size: number,
  ts = NOW,
): WsTradeEvent {
  return {
    tokenId: T,
    side,
    price,
    size,
    feeRateBps: 0,
    venueTs: ts,
    localTs: ts,
  }
}

describe('computeMultiLevelOFI', () => {
  it('produces positive OFI when bids thicken and asks shrink', () => {
    const prev = makeBook([[0.50, 100], [0.49, 200]], [[0.52, 100], [0.53, 200]])
    const curr = makeBook([[0.50, 350], [0.49, 200]], [[0.52, 30], [0.53, 200]])
    const { rawOfiShares, normalizedOfi } = computeMultiLevelOFI(prev, curr)
    expect(rawOfiShares).toBeGreaterThan(0)
    expect(normalizedOfi).toBeGreaterThan(0.3)
  })

  it('produces negative OFI when best bid drops and asks step down', () => {
    const prev = makeBook([[0.51, 200], [0.50, 200]], [[0.52, 100], [0.53, 200]])
    const curr = makeBook([[0.50, 200]], [[0.515, 180], [0.52, 100]])
    const { rawOfiShares, normalizedOfi } = computeMultiLevelOFI(prev, curr)
    expect(rawOfiShares).toBeLessThan(0)
    expect(normalizedOfi).toBeLessThan(0)
  })
})

describe('BookMicrostructureTracker', () => {
  it('flags a spoofed flash wall that appears near touch and vanishes without trades', () => {
    const tracker = new BookMicrostructureTracker({ spoofMinWallUsd: 100, spoofWindowMs: 10_000 })
    tracker.update(makeBook([[0.50, 50]], [[0.52, 50]], NOW), [], NOW)
    // Huge $500 bid wall flashes at 0.51
    tracker.update(makeBook([[0.51, 1000], [0.50, 50]], [[0.52, 50]], NOW + 1_000), [], NOW + 1_000)
    // Wall pulled 2s later with zero trades
    const reading = tracker.update(makeBook([[0.50, 50]], [[0.52, 50]], NOW + 3_000), [], NOW + 3_000)

    expect(reading.recentSpoofs).toHaveLength(1)
    expect(reading.recentSpoofs[0].side).toBe('BID')
    expect(reading.bidSpoofScore).toBeGreaterThanOrEqual(0.45)
    expect(reading.safeToMake).toBe(false)
  })

  it('does NOT flag a wall as spoofed when it disappears due to actual fills', () => {
    const tracker = new BookMicrostructureTracker({ spoofMinWallUsd: 100, spoofWindowMs: 10_000 })
    tracker.update(makeBook([[0.50, 50]], [[0.52, 50]], NOW), [], NOW)
    tracker.update(makeBook([[0.51, 400], [0.50, 50]], [[0.52, 50]], NOW + 1_000), [], NOW + 1_000)
    // Wall gets filled by aggressive sells
    const trades = [makeTrade('SELL', 0.51, 380, NOW + 2_000)]
    const reading = tracker.update(makeBook([[0.50, 50]], [[0.52, 50]], NOW + 2_500), trades, NOW + 2_500)

    expect(reading.recentSpoofs).toHaveLength(0)
    expect(reading.bidSpoofScore).toBe(0)
  })

  it('detects hidden BUY absorption when heavy sells hit bid without depleting size', () => {
    const tracker = new BookMicrostructureTracker({ absorptionMinVolumeUsd: 50 })
    tracker.update(makeBook([[0.50, 200]], [[0.52, 200]], NOW), [], NOW)
    const sells = [
      makeTrade('SELL', 0.50, 120, NOW + 1_000),
      makeTrade('SELL', 0.50, 100, NOW + 2_000),
    ]
    // Bid at 0.50 actually grew/refilled despite $110 of sells hitting it
    const reading = tracker.update(makeBook([[0.50, 210]], [[0.52, 200]], NOW + 2_500), sells, NOW + 2_500)
    expect(reading.absorption.direction).toBe('BUY')
    expect(reading.absorption.price).toBe(0.50)
    expect(reading.absorption.strength).toBeGreaterThan(0.5)
  })

  it('detects clean buy order wave from OFI + aggressive buyer prints', () => {
    const tracker = new BookMicrostructureTracker()
    tracker.update(makeBook([[0.50, 100]], [[0.52, 200]], NOW), [], NOW)
    const buys = [makeTrade('BUY', 0.52, 150, NOW + 500)]
    const reading = tracker.update(makeBook([[0.50, 300], [0.49, 200]], [[0.52, 60]], NOW + 1_000), buys, NOW + 1_000)
    expect(reading.buyOrderDetected).toBe(true)
    expect(reading.sellOrderDetected).toBe(false)
    expect(reading.netPressure).toBeGreaterThan(0.3)
  })
})
