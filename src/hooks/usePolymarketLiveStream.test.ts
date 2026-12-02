import { describe, expect, it } from 'vitest'
import { processMarketWsMessage, projectBook } from './usePolymarketLiveStream'

const TOK = 'tok-1'
const NOW = 1_795_949_500_000

describe('processMarketWsMessage', () => {
  it('reconstructs book, price_change, best_bid_ask, and last_trade_price in ms', () => {
    const books = new Map()
    const tracked = new Set([TOK])

    // 1. Initial snapshot
    processMarketWsMessage(
      JSON.stringify({
        event_type: 'book',
        asset_id: TOK,
        timestamp: String(NOW - 25),
        bids: [{ price: '0.80', size: '100' }],
        asks: [{ price: '0.82', size: '120' }],
        tick_size: '0.01',
        last_trade_price: '0.81',
      }),
      books,
      tracked,
      NOW,
    )

    // 2. Price delta + removal
    processMarketWsMessage(
      JSON.stringify({
        event_type: 'price_change',
        timestamp: String(NOW + 15),
        price_changes: [
          { asset_id: TOK, price: '0.80', size: '0', side: 'BUY' },
          { asset_id: TOK, price: '0.81', size: '250', side: 'BUY', best_bid: '0.81', best_ask: '0.82' },
        ],
      }),
      books,
      tracked,
      NOW + 20,
    )

    // 3. Aggressive trade print
    const res = processMarketWsMessage(
      JSON.stringify({
        event_type: 'last_trade_price',
        asset_id: TOK,
        price: '0.82',
        size: '45',
        side: 'BUY',
        timestamp: String(NOW + 30),
      }),
      books,
      tracked,
      NOW + 35,
    )

    expect(res.touched.has(TOK)).toBe(true)
    const b = books.get(TOK)!
    expect(b.bids.has(0.80)).toBe(false)
    expect(b.bids.get(0.81)).toBe(250)
    expect(b.lastTradePrice).toBe(0.82)
    expect(b.recentTrades).toHaveLength(1)

    // 4. Microprice & OFI lead shift ahead of midpoint on strong bid-side pressure
    const projected = projectBook(TOK, b)
    expect(projected.midpoint).toBeCloseTo(0.815, 4)
    expect(projected.bestAsk).toBe(0.82)
    expect(projected.ofiScore).toBeGreaterThan(0.2)
    expect(projected.leadProb).toBeGreaterThan(projected.midpoint)
  })

  it('prunes stale crossed levels when price_change updates best_bid and best_ask', () => {
    const books = new Map()
    const tracked = new Set([TOK])

    processMarketWsMessage(
      JSON.stringify({
        event_type: 'book',
        asset_id: TOK,
        timestamp: String(NOW),
        bids: [{ price: '0.70', size: '100' }, { price: '0.80', size: '50' }],
        asks: [{ price: '0.72', size: '40' }, { price: '0.82', size: '120' }],
      }),
      books,
      tracked,
      NOW,
    )

    // Venue sends authoritative BBO 0.80 / 0.82 -> stale 0.72 ask must be pruned
    processMarketWsMessage(
      JSON.stringify({
        event_type: 'price_change',
        timestamp: String(NOW + 50),
        price_changes: [
          { asset_id: TOK, price: '0.80', size: '150', side: 'BUY', best_bid: '0.80', best_ask: '0.82' },
        ],
      }),
      books,
      tracked,
      NOW + 50,
    )

    const projected = projectBook(TOK, books.get(TOK)!)
    expect(projected.bestBid).toBeCloseTo(0.80, 4)
    expect(projected.bestAsk).toBeCloseTo(0.82, 4)
    expect(projected.midpoint).toBeCloseTo(0.81, 4)
  })
})
