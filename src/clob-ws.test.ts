import { describe, expect, it } from 'vitest'

import {
  applyBookFrame,
  applyPriceChangeFrame,
  applyLastTradePriceFrame,
  applyTickSizeChangeFrame,
  toOrderBook,
  type BookFrame,
  type LiveBook,
  type PriceChange,
  type PriceChangeFrame,
  type WsTradeEvent,
} from './clob-ws'

// ============================================================================
// THE INVARIANT: the reconstructed book is the venue's book, or it is refused
// ============================================================================
// A delta stream fails silently. Misread `size: "0"` as a zero-size level, skip
// the `asset_id` filter, or swap BUY/SELL, and the result is a complete,
// plausible book that is not the venue's — and every metric on the page inherits
// it without anything throwing.
//
// These frames are the shapes actually observed on
// wss://ws-subscriptions-clob.polymarket.com/ws/market. The reconstruction was
// verified live against REST /book: 47/47 bid levels and 111/112 ask levels
// matched, with identical best bid and ask (the single difference was a change
// that landed between socket close and the refetch).

const A = 'token-a'
const B = 'token-b'
const NOW = 1_700_000_000_000

const trackAll = () => true
const trackOnly = (...ids: string[]) => (t: string) => ids.includes(t)

function bookFrame(assetId: string, bids: [string, string][], asks: [string, string][]): BookFrame {
  return {
    event_type: 'book',
    asset_id: assetId,
    market: '0xmarket',
    timestamp: String(NOW),
    hash: 'h0',
    bids: bids.map(([price, size]) => ({ price, size })),
    asks: asks.map(([price, size]) => ({ price, size })),
    tick_size: '0.001',
    last_trade_price: '0.42',
  }
}

function change(assetId: string, side: 'BUY' | 'SELL', price: string, size: string): PriceChange {
  return { asset_id: assetId, price, size, side, hash: 'h1', best_bid: '0.4', best_ask: '0.41' }
}

function changeFrame(...changes: PriceChange[]): PriceChangeFrame {
  return { event_type: 'price_change', market: '0xmarket', timestamp: String(NOW + 1_000), price_changes: changes }
}

/** A book with two levels per side. */
function seeded(): Map<string, LiveBook> {
  const books = new Map<string, LiveBook>()
  applyBookFrame(books, bookFrame(A, [['0.40', '100'], ['0.39', '200']], [['0.41', '150'], ['0.42', '250']]), trackAll, NOW)
  return books
}

describe('applyBookFrame', () => {
  it('parses string prices and sizes into numbers', () => {
    const b = seeded().get(A)!
    expect(b.bids.get(0.4)).toBe(100)
    expect(b.asks.get(0.41)).toBe(150)
    expect(b.tickSize).toBe(0.001)
    expect(b.lastTradePrice).toBe(0.42)
    expect(b.state).toBe('live')
  })

  it('ignores a frame for a token nobody asked for', () => {
    const books = new Map<string, LiveBook>()
    expect(applyBookFrame(books, bookFrame(B, [['0.4', '1']], []), trackOnly(A), NOW)).toBeNull()
    expect(books.size).toBe(0)
  })

  // A zero-size level in a snapshot is not a level. Keeping it would put a
  // phantom rung in the depth ladder and inflate every liquidity number.
  it('drops zero and unparseable levels rather than storing them as 0', () => {
    const books = new Map<string, LiveBook>()
    applyBookFrame(
      books,
      bookFrame(A, [['0.40', '100'], ['0.39', '0'], ['nonsense', '50']], [['0.41', '']]),
      trackAll,
      NOW
    )
    const b = books.get(A)!
    expect(b.bids.size).toBe(1)
    expect(b.asks.size).toBe(0)
  })

  // The only thing that may clear a desync. Patching a desynced book would make
  // it look repaired while half its levels stayed frozen at the disconnect.
  it('replaces a desynced book outright and marks it live again', () => {
    const books = seeded()
    books.get(A)!.state = 'desynced'
    books.get(A)!.deltasApplied = 99
    applyBookFrame(books, bookFrame(A, [['0.50', '10']], [['0.51', '20']]), trackAll, NOW + 5_000)
    const b = books.get(A)!
    expect(b.state).toBe('live')
    expect(b.deltasApplied).toBe(0)
    expect(b.bids.size).toBe(1)
    expect(b.bids.get(0.4)).toBeUndefined() // old levels gone, not merged
  })

  it('records our clock separately from the venue clock', () => {
    const books = new Map<string, LiveBook>()
    const f = { ...bookFrame(A, [['0.4', '1']], []), timestamp: String(NOW - 90_000) }
    applyBookFrame(books, f, trackAll, NOW)
    const b = books.get(A)!
    // A book the venue last touched 90s ago is a calm market, not a stale copy.
    expect(b.venueTs).toBe(NOW - 90_000)
    expect(b.localTs).toBe(NOW)
  })
})

describe('applyPriceChangeFrame', () => {
  it('adds and updates levels on the correct side', () => {
    const books = seeded()
    applyPriceChangeFrame(books, changeFrame(
      change(A, 'BUY', '0.40', '500'),   // update
      change(A, 'BUY', '0.38', '75'),    // new level
      change(A, 'SELL', '0.41', '10'),   // update
    ), NOW + 1_000)
    const b = books.get(A)!
    expect(b.bids.get(0.4)).toBe(500)
    expect(b.bids.get(0.38)).toBe(75)
    expect(b.asks.get(0.41)).toBe(10)
    expect(b.deltasApplied).toBe(3)
  })

  // The single most consequential convention in the file. Read as a level of
  // size zero instead of a removal, the book keeps every rung it has ever had
  // and the depth ladder only ever grows.
  it('treats size 0 as a removal, not a zero-size level', () => {
    const books = seeded()
    applyPriceChangeFrame(books, changeFrame(change(A, 'BUY', '0.40', '0')), NOW + 1_000)
    const b = books.get(A)!
    expect(b.bids.has(0.4)).toBe(false)
    expect(b.bids.size).toBe(1)
  })

  // Subscribing to one asset delivers price changes for BOTH outcomes of the
  // market in the same frames — 1436 of each in a 30s probe. Applying the
  // complement's changes would mix the opposite outcome's levels into this book.
  it('ignores changes for a token it is not tracking', () => {
    const books = seeded()
    applyPriceChangeFrame(books, changeFrame(
      change(B, 'BUY', '0.59', '9999'),
      change(A, 'BUY', '0.40', '111'),
    ), NOW + 1_000)
    const b = books.get(A)!
    expect(b.bids.get(0.59)).toBeUndefined()
    expect(b.bids.get(0.4)).toBe(111)
    expect(b.deltasApplied).toBe(1)
    expect(books.has(B)).toBe(false)
  })

  // The whole point of the desync flag. Resuming deltas against a book that
  // missed updates builds a book that never existed at any instant: some levels
  // current, some frozen at the drop, nothing throwing.
  it('refuses to patch a desynced book', () => {
    const books = seeded()
    books.get(A)!.state = 'desynced'
    const touched = applyPriceChangeFrame(books, changeFrame(change(A, 'BUY', '0.40', '999')), NOW + 1_000)
    expect(touched).toEqual([])
    expect(books.get(A)!.bids.get(0.4)).toBe(100) // untouched
  })

  it('skips a change with an unparseable price or size instead of guessing', () => {
    const books = seeded()
    applyPriceChangeFrame(books, changeFrame(
      change(A, 'BUY', 'abc', '10'),
      change(A, 'BUY', '0.40', 'xyz'),
    ), NOW + 1_000)
    const b = books.get(A)!
    expect(b.bids.get(0.4)).toBe(100)
    expect(b.deltasApplied).toBe(0)
  })

  // Returns one entry per APPLIED change, not per distinct token — deduping is
  // the caller's job, and the feed does it so one book emit covers a whole frame.
  // Asserted explicitly so nobody dedupes it here and silently changes the count
  // a caller might be reading.
  it('returns one entry per applied change, across both tokens, duplicates included', () => {
    const books = seeded()
    applyBookFrame(books, bookFrame(B, [['0.59', '10']], []), trackAll, NOW)
    const touched = applyPriceChangeFrame(books, changeFrame(
      change(A, 'BUY', '0.40', '1'),
      change(A, 'BUY', '0.39', '2'),
      change(B, 'BUY', '0.59', '3'),
    ), NOW + 1_000)
    expect(touched).toEqual([A, A, B])
    expect(new Set(touched)).toEqual(new Set([A, B]))
  })

  it('advances both clocks as deltas land', () => {
    const books = seeded()
    applyPriceChangeFrame(books, changeFrame(change(A, 'BUY', '0.40', '1')), NOW + 7_000)
    const b = books.get(A)!
    expect(b.localTs).toBe(NOW + 7_000)
    expect(b.venueTs).toBe(NOW + 1_000)
  })
})

describe('toOrderBook', () => {
  // Every consumer indexes bids[0] as the best bid. Returned unsorted, a penny
  // bid sits at the top of the book and every spread on the page inverts.
  it('sorts bids high-to-low and asks low-to-high', () => {
    const books = new Map<string, LiveBook>()
    applyBookFrame(
      books,
      // Deliberately out of order, the way a delta-patched Map ends up.
      bookFrame(A, [['0.001', '99999'], ['0.40', '100'], ['0.39', '200']], [['0.99', '5'], ['0.41', '150']]),
      trackAll,
      NOW
    )
    const ob = toOrderBook(books.get(A)!)
    expect(ob.bids.map((l) => l.price)).toEqual([0.4, 0.39, 0.001])
    expect(ob.asks.map((l) => l.price)).toEqual([0.41, 0.99])
    expect(ob.bids[0].price).toBeLessThan(ob.asks[0].price)
  })

  it('survives a one-sided book without inventing the other side', () => {
    const books = new Map<string, LiveBook>()
    applyBookFrame(books, bookFrame(A, [['0.40', '100']], []), trackAll, NOW)
    const ob = toOrderBook(books.get(A)!)
    expect(ob.bids).toHaveLength(1)
    expect(ob.asks).toEqual([])
  })

  it('stamps our clock, so downstream staleness measures our copy', () => {
    const books = new Map<string, LiveBook>()
    applyBookFrame(books, { ...bookFrame(A, [['0.4', '1']], []), timestamp: String(NOW - 60_000) }, trackAll, NOW)
    expect(toOrderBook(books.get(A)!).timestamp).toBe(NOW)
  })

  // A book reconstructed by deltas is only trustworthy if removals actually
  // remove. This is the end-to-end version of the size-0 test.
  it('reconstructs a book through a realistic delta sequence', () => {
    const books = seeded()
    applyPriceChangeFrame(books, changeFrame(
      change(A, 'BUY', '0.40', '0'),      // best bid lifted
      change(A, 'BUY', '0.395', '80'),    // new best bid appears
      change(A, 'SELL', '0.41', '0'),     // best ask taken
      change(A, 'SELL', '0.405', '30'),   // new best ask
    ), NOW + 1_000)
    const ob = toOrderBook(books.get(A)!)
    expect(ob.bids[0]).toEqual({ price: 0.395, size: 80 })
    expect(ob.asks[0]).toEqual({ price: 0.405, size: 30 })
    expect(ob.bids.some((l) => l.price === 0.4)).toBe(false)
    expect(ob.asks.some((l) => l.price === 0.41)).toBe(false)
  })
})

describe('custom feature WS frames (last_trade_price & tick_size_change)', () => {
  it('records aggressive trade prints and updates lastTradePrice', () => {
    const books = seeded()
    const trades = new Map<string, WsTradeEvent[]>()
    const ev = applyLastTradePriceFrame(
      books,
      trades,
      {
        event_type: 'last_trade_price',
        asset_id: A,
        price: '0.41',
        size: '75.5',
        side: 'BUY',
        fee_rate_bps: '150',
        timestamp: String(NOW + 2_000),
      },
      trackAll,
      NOW + 2_000,
    )
    expect(ev).not.toBeNull()
    expect(ev?.side).toBe('BUY')
    expect(ev?.size).toBe(75.5)
    expect(ev?.feeRateBps).toBe(150)
    expect(books.get(A)?.lastTradePrice).toBe(0.41)
    expect(trades.get(A)).toHaveLength(1)
  })

  it('updates dynamic tickSize on tick_size_change frames', () => {
    const books = seeded()
    const res = applyTickSizeChangeFrame(
      books,
      {
        event_type: 'tick_size_change',
        asset_id: A,
        old_tick_size: '0.01',
        new_tick_size: '0.001',
      },
      NOW + 3_000,
    )
    expect(res?.newTick).toBe(0.001)
    expect(books.get(A)?.tickSize).toBe(0.001)
  })
})
