import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { EventEmitter } from 'events'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'polymarket-recorder-'))
process.env.SIGNAL_DB_DIR = TMP
process.env.SIGNAL_DB_PATH = path.join(TMP, 'recorder.db')

const recorderMod = await import('./book-recorder')
const writer = await import('./store/snapshot-writer')
const store = await import('./store/db')
import type { BookReading, BookState } from './clob-ws'
import type { RecorderFeed } from './book-recorder'
import type { OrderBook } from './types'

afterAll(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* temp dir */ }
})

beforeEach(() => {
  writer.resetSnapshotThrottle()
})

// Anchored to the real clock, because `getSnapshotSeries` filters on
// `ts >= Date.now() - lookback`. A fixed epoch constant would write rows the store
// then declines to read back, and every assertion here would fail for a reason that
// has nothing to do with the recorder.
const NOW = Date.now()

// ============================================================================
// A fake feed, because the rule worth testing is what the recorder REFUSES
// ============================================================================
// The recorder must write nothing for a desynced book — not even a heartbeat row.
// Reproducing that against the real feed means a real disconnect at a real moment,
// so the rule would go untested and rest on the code looking correct. That is
// exactly the reasoning the desync flag exists to reject.

class FakeFeed extends EventEmitter implements RecorderFeed {
  connected = true
  tracked: string[] = []
  released: string[] = []
  private readonly books = new Map<string, BookReading>()
  private readonly states = new Map<string, BookState>()

  track(tokenIds: string[]): void { this.tracked.push(...tokenIds) }
  release(tokenIds: string[]): void { this.released.push(...tokenIds) }

  /** A live book the recorder is allowed to store. */
  setLive(tokenId: string, bid = 0.4, ask = 0.42): void {
    this.states.set(tokenId, 'live')
    this.books.set(tokenId, reading(tokenId, bid, ask))
  }

  /**
   * A book the venue may still be sending us, but which we no longer trust.
   * `getBook` returning null is how the real feed reports this.
   */
  setDesynced(tokenId: string): void {
    this.states.set(tokenId, 'desynced')
    this.books.delete(tokenId)
  }

  getBook(tokenId: string): BookReading | null { return this.books.get(tokenId) ?? null }
  bookStatus(tokenId: string): BookState { return this.states.get(tokenId) ?? 'unknown' }
}

function book(tokenId: string, bid: number, ask: number, ts = NOW): OrderBook {
  return {
    tokenId,
    // Above the $25 phantom floor, so the levels survive `filterPhantomLevels` and
    // fair value is a real number rather than a degenerate one.
    bids: [{ price: bid, size: 5_000 }, { price: bid - 0.01, size: 8_000 }],
    asks: [{ price: ask, size: 5_000 }, { price: ask + 0.01, size: 8_000 }],
    timestamp: ts,
  }
}

function reading(tokenId: string, bid: number, ask: number, ts = NOW): BookReading {
  return {
    book: book(tokenId, bid, ask, ts),
    ageMs: 0,
    quiescenceMs: 0,
    // The recorder does not gate on staleness — it stores whatever the feed hands it
    // as long as the book is synced — so this is present for the type and not read.
    feedAgeMs: 0,
    hash: null,
    tickSize: 0.001,
    lastTradePrice: null,
    deltasApplied: 0,
  }
}

function rows(tokenId: string): number {
  return store.getSnapshotSeries(tokenId, 7 * 24 * 60 * 60 * 1000).length
}

// ============================================================================
// The shared throttle
// ============================================================================

describe('writeSnapshot throttle', () => {
  const fv = (tokenId: string, hash: string, fairValue = 0.41) => ({
    tokenId, bestBid: 0.4, bestAsk: 0.42, spread: 0.02, midpoint: 0.41,
    microPrice: fairValue, fairValue, flowImbalance: 0, imbalanceTop10: 0,
    bidUsd10: 1_000, askUsd10: 1_000, realBidLevels: 2, realAskLevels: 2,
    phantomBids: 0, phantomAsks: 0, bookHash: hash,
  })

  it('always lands the first row for a token', () => {
    expect(writer.writeSnapshot(fv('w-first', 'h1'), 'poll', NOW)).toBe('written')
    expect(rows('w-first')).toBe(1)
  })

  // Two writers, one row. A token that is both polled and recorded would otherwise
  // get two rows a second apart from different flow windows, and `fair_value` would
  // carry two definitions interleaved.
  it('throttles a second writer inside the minimum interval', () => {
    writer.writeSnapshot(fv('w-race', 'h1'), 'recorder', NOW)
    expect(writer.writeSnapshot(fv('w-race', 'h2', 0.45), 'poll', NOW + 200)).toBe('throttled')
    expect(rows('w-race')).toBe(1)
  })

  it('skips an identical book until the heartbeat comes due', () => {
    writer.writeSnapshot(fv('w-static', 'same'), 'recorder', NOW)
    expect(writer.writeSnapshot(fv('w-static', 'same'), 'recorder', NOW + 2_000)).toBe('unchanged')
    expect(writer.writeSnapshot(fv('w-static', 'same'), 'heartbeat', NOW + 5_000)).toBe('written')
    expect(rows('w-static')).toBe(2)
  })

  it('writes a changed book as soon as the interval allows', () => {
    writer.writeSnapshot(fv('w-move', 'h1'), 'recorder', NOW)
    expect(writer.writeSnapshot(fv('w-move', 'h2', 0.5), 'recorder', NOW + 1_000)).toBe('written')
    expect(rows('w-move')).toBe(2)
  })

  it('attributes rows to the writer that produced them', () => {
    writer.writeSnapshot(fv('w-src', 'h1'), 'poll', NOW)
    writer.writeSnapshot(fv('w-src', 'h2'), 'recorder', NOW + 1_000)
    writer.writeSnapshot(fv('w-src', 'h2'), 'heartbeat', NOW + 6_000)
    const s = writer.cadenceStats('w-src', 20_000)
    expect(s.bySource).toEqual({ poll: 1, recorder: 1, heartbeat: 1 })
    expect(s.written).toBe(3)
  })
})

// ============================================================================
// Cadence — the statistic that found the bug, now reported
// ============================================================================

describe('cadenceStats', () => {
  const fv = (tokenId: string, hash: string) => ({
    tokenId, bestBid: 0.4, bestAsk: 0.42, spread: 0.02, midpoint: 0.41,
    microPrice: 0.41, fairValue: 0.41, flowImbalance: 0, imbalanceTop10: 0,
    bidUsd10: 1_000, askUsd10: 1_000, realBidLevels: 2, realAskLevels: 2,
    phantomBids: 0, phantomAsks: 0, bookHash: hash,
  })

  /** Write `n` rows `gapMs` apart, each with a distinct book. */
  function writeSeries(tokenId: string, n: number, gapMs: number, from = NOW): void {
    for (let i = 0; i < n; i++) writer.writeSnapshot(fv(tokenId, `h${i}`), 'recorder', from + i * gapMs)
  }

  it('reports nothing until there are two rows to measure a gap between', () => {
    writer.writeSnapshot(fv('c-one', 'h0'), 'recorder', NOW)
    const s = writer.cadenceStats('c-one', 20_000)
    expect(s.written).toBe(1)
    expect(s.medianGapMs).toBeNull()
    // Not `false`. One row is an unmeasured cadence, not a failing one, and the two
    // must not render the same.
    expect(s.scoreable).toBeNull()
  })

  it('measures the gap distribution of a 1s series', () => {
    writeSeries('c-dense', 20, 1_000)
    const s = writer.cadenceStats('c-dense', 20_000)
    expect(s.gapSample).toBe(19)
    expect(s.medianGapMs).toBe(1_000)
    expect(s.p90GapMs).toBe(1_000)
    expect(s.scoreable).toBe(true)
  })

  // The regression this whole change exists to prevent. 20.9s median against a 20s
  // tolerance is what made zero of 24 episodes scoreable.
  it('calls a 21s cadence unscoreable against a 20s tolerance', () => {
    writeSeries('c-sparse', 10, 21_000)
    const s = writer.cadenceStats('c-sparse', 20_000)
    expect(s.medianGapMs).toBe(21_000)
    expect(s.scoreable).toBe(false)
  })

  // The p90, not the median, because pairing fails on the gap it lands in rather
  // than the typical one. A fifth of the sample stalling is a fifth of every
  // measurement lost, and the median would call it healthy at 1s.
  it('fails a mostly-dense series that stalls in a fifth of the sample', () => {
    const t = 'c-stall'
    for (let i = 0; i < 16; i++) writer.writeSnapshot(fv(t, `a${i}`), 'recorder', NOW + i * 1_000)
    for (let i = 1; i <= 4; i++) {
      writer.writeSnapshot(fv(t, `b${i}`), 'recorder', NOW + 15_000 + i * 61_000)
    }
    const s = writer.cadenceStats(t, 20_000)
    expect(s.medianGapMs).toBe(1_000)
    expect(s.p90GapMs).toBe(61_000)
    expect(s.scoreable).toBe(false)
  })

  // The honest limit of a p90: it tolerates a tenth of the sample by construction,
  // so a rare stall passes the verdict. That is why `maxGapMs` sits next to it
  // rather than the verdict alone — the pairing losses still surface in the track
  // record's unresolved counts, and this is where the cause is visible.
  it('passes a rare stall but still shows it in the max', () => {
    const t = 'c-rare'
    for (let i = 0; i < 19; i++) writer.writeSnapshot(fv(t, `a${i}`), 'recorder', NOW + i * 1_000)
    writer.writeSnapshot(fv(t, 'late'), 'recorder', NOW + 18_000 + 61_000)
    const s = writer.cadenceStats(t, 20_000)
    expect(s.p90GapMs).toBe(1_000)
    expect(s.scoreable).toBe(true)
    expect(s.maxGapMs).toBe(61_000)
  })

  it('summarizes across tokens without hiding the unmeasured ones', () => {
    writeSeries('c-a', 10, 1_000)
    writeSeries('c-b', 10, 30_000)
    writer.writeSnapshot(fv('c-c', 'only'), 'recorder', NOW)
    const o = writer.overallCadence(20_000)
    expect(o.tokens).toBe(3)
    expect(o.measuredTokens).toBe(2) // c-c has one row, so no gap to measure
    expect(o.scoreableTokens).toBe(1)
    expect(o.medianOfMediansMs).not.toBeNull()
  })

  // The median of medians is a per-EVENT summary and a bad per-MARKET one. Observed
  // live on a tennis event: ten dead or near-resolved books at the 5s heartbeat
  // outvoted the one token with a moving book writing at ~1s, so the summary read 5s
  // for a market trading at 1s. `worstP90Ms` is what survives that averaging.
  it('surfaces the worst token rather than letting quiet ones outvote it', () => {
    for (let i = 0; i < 8; i++) writeSeries(`c-quiet${i}`, 6, 5_000)
    writeSeries('c-busy', 20, 1_000)
    writeSeries('c-broken', 6, 45_000)

    const o = writer.overallCadence(20_000)
    expect(o.medianOfMediansMs).toBe(5_000) // the quiet majority
    // The one token that cannot be graded is still visible, and by how much.
    expect(o.worstP90Ms).toBe(45_000)
    expect(o.scoreableTokens).toBe(9)
    expect(o.measuredTokens).toBe(10)
  })

  it('reports no worst gap when nothing has been measured', () => {
    writer.writeSnapshot(fv('c-single', 'h0'), 'recorder', NOW)
    // Not 0 — a zero gap would read as a perfect cadence rather than as no data.
    expect(writer.overallCadence(20_000).worstP90Ms).toBeNull()
  })
})

// ============================================================================
// The recorder
// ============================================================================

describe('BookRecorder leases', () => {
  it('subscribes newly leased tokens once and renews the rest silently', () => {
    const feed = new FakeFeed()
    const rec = new recorderMod.BookRecorder(feed)
    expect(rec.renew(['t1', 't2'], NOW)).toEqual(['t1', 't2'])
    expect(rec.renew(['t2', 't3'], NOW + 1_000)).toEqual(['t3'])
    // 't2' is subscribed once, not twice — a re-lease is a renewal, not a new stream.
    expect(feed.tracked).toEqual(['t1', 't2', 't3'])
    expect(rec.tracked.sort()).toEqual(['t1', 't2', 't3'])
  })

  it('ignores empty token ids rather than leasing a blank', () => {
    const feed = new FakeFeed()
    const rec = new recorderMod.BookRecorder(feed)
    expect(rec.renew(['', 't1'], NOW)).toEqual(['t1'])
    expect(feed.tracked).toEqual(['t1'])
  })

  // The lease has to outlive the gaps between requests, or a tab switch punches a
  // hole in the series the track record reads.
  it('keeps recording through a renewal gap and releases only after the TTL', () => {
    const feed = new FakeFeed()
    const rec = new recorderMod.BookRecorder(feed)
    rec.renew(['t1'], NOW)

    rec.tickNow(NOW + 60_000)
    expect(rec.tracked).toEqual(['t1'])
    expect(feed.released).toEqual([])

    rec.tickNow(NOW + 299_000)
    expect(rec.tracked).toEqual(['t1'])

    rec.tickNow(NOW + 300_001)
    expect(rec.tracked).toEqual([])
    expect(feed.released).toEqual(['t1'])
  })

  it('renewing before expiry extends the lease', () => {
    const feed = new FakeFeed()
    const rec = new recorderMod.BookRecorder(feed)
    rec.renew(['t1'], NOW)
    rec.renew(['t1'], NOW + 200_000)
    rec.tickNow(NOW + 300_001)
    expect(rec.tracked).toEqual(['t1'])
    rec.tickNow(NOW + 500_002)
    expect(rec.tracked).toEqual([])
  })
})

describe('BookRecorder heartbeat', () => {
  it('writes a row for a live book that has gone quiet', () => {
    const feed = new FakeFeed()
    feed.setLive('hb-live')
    const rec = new recorderMod.BookRecorder(feed)
    rec.renew(['hb-live'], NOW)

    rec.tickNow(NOW + 1_000)
    expect(rows('hb-live')).toBe(1)

    // Inside the heartbeat window: no second row for an unchanged book.
    rec.tickNow(NOW + 3_000)
    expect(rows('hb-live')).toBe(1)

    rec.tickNow(NOW + 7_000)
    expect(rows('hb-live')).toBe(2)
  })

  // THE RULE. A desynced book is a mix of current and frozen levels — a book that
  // never existed at any instant. Storing it would put a plausible fiction in the
  // series that every downstream metric then computes off. A gap is visible; this
  // would not be.
  it('writes nothing at all for a desynced book', () => {
    const feed = new FakeFeed()
    feed.setDesynced('hb-desync')
    const rec = new recorderMod.BookRecorder(feed)
    rec.renew(['hb-desync'], NOW)

    rec.tickNow(NOW + 1_000)
    rec.tickNow(NOW + 10_000)
    rec.tickNow(NOW + 60_000)
    expect(rows('hb-desync')).toBe(0)
    expect(rec.status(20_000, NOW + 60_000).tokens[0].bookState).toBe('desynced')
  })

  // The series must resume on its own once the feed re-syncs, without anything
  // having to notice and clear a flag by hand.
  it('resumes recording once a fresh snapshot clears the desync', () => {
    const feed = new FakeFeed()
    feed.setDesynced('hb-recover')
    const rec = new recorderMod.BookRecorder(feed)
    rec.renew(['hb-recover'], NOW)
    rec.tickNow(NOW + 1_000)
    expect(rows('hb-recover')).toBe(0)

    feed.setLive('hb-recover')
    rec.tickNow(NOW + 2_000)
    expect(rows('hb-recover')).toBe(1)
  })

  it('writes nothing for a token it has no book for yet', () => {
    const feed = new FakeFeed()
    const rec = new recorderMod.BookRecorder(feed)
    rec.renew(['hb-none'], NOW)
    rec.tickNow(NOW + 6_000)
    expect(rows('hb-none')).toBe(0)
    expect(rec.status(20_000, NOW).tokens[0].bookState).toBe('unknown')
  })
})

describe('BookRecorder frames', () => {
  it('records a book emit for a leased token', () => {
    const feed = new FakeFeed()
    feed.setLive('fr-live')
    const rec = new recorderMod.BookRecorder(feed)
    rec.renew(['fr-live'], NOW)
    feed.emit('book', 'fr-live', reading('fr-live', 0.4, 0.42))
    expect(rows('fr-live')).toBe(1)
    expect(rec.status(20_000, NOW).tokens[0].frames).toBe(1)
  })

  // A frame for a token whose lease lapsed must not resurrect it. The feed and the
  // recorder expire independently, so this window is real.
  it('ignores a book emit for a token it no longer leases', () => {
    const feed = new FakeFeed()
    const rec = new recorderMod.BookRecorder(feed)
    rec.renew(['fr-gone'], NOW)
    rec.tickNow(NOW + 300_001)
    feed.emit('book', 'fr-gone', reading('fr-gone', 0.4, 0.42))
    expect(rows('fr-gone')).toBe(0)
  })

  it('counts desyncs against the lease without writing anything', () => {
    const feed = new FakeFeed()
    feed.setLive('fr-desync')
    const rec = new recorderMod.BookRecorder(feed)
    rec.renew(['fr-desync'], NOW)
    feed.emit('desync', 'fr-desync', 'socket closed (code 1006)')
    feed.emit('desync', 'fr-desync', 'socket closed (code 1006)')
    const st = rec.status(20_000, NOW).tokens[0]
    expect(st.desyncs).toBe(2)
    expect(st.written).toBe(0)
  })

  // A lapsed lease that comes back must not inherit the old gap. An hour of not
  // being watched is not an hour of failed recording, and reporting it as one would
  // make the cadence readout say the recorder is broken when it was simply idle.
  it('forgets a lapsed token’s cadence history', () => {
    const feed = new FakeFeed()
    feed.setLive('fr-release')
    const rec = new recorderMod.BookRecorder(feed)
    rec.renew(['fr-release'], NOW)
    rec.tickNow(NOW + 1_000)
    expect(writer.cadenceStats('fr-release', 20_000).written).toBe(1)

    rec.tickNow(NOW + 300_001)
    expect(writer.cadenceStats('fr-release', 20_000).written).toBe(0)
    expect(writer.cadenceStats('fr-release', 20_000).lastWriteAt).toBeNull()
  })
})

describe('BookRecorder status', () => {
  it('reports the tolerance-relative verdict, not a raw gap', () => {
    const feed = new FakeFeed()
    feed.setLive('st-1')
    const rec = new recorderMod.BookRecorder(feed)
    rec.renew(['st-1'], NOW)
    // Ten heartbeat rows 6s apart: dense enough for a 20s tolerance, not a 5s one.
    for (let i = 1; i <= 10; i++) rec.tickNow(NOW + i * 6_000)

    expect(rec.status(20_000, NOW).tokens[0].scoreable).toBe(true)
    expect(rec.status(5_000, NOW).tokens[0].scoreable).toBe(false)
  })

  it('carries the lease clock so a stalled recorder can be told from an idle one', () => {
    const feed = new FakeFeed()
    const rec = new recorderMod.BookRecorder(feed)
    rec.renew(['st-2'], NOW)
    const st = rec.status(20_000, NOW + 10_000).tokens[0]
    expect(st.recordingForMs).toBe(10_000)
    expect(st.leaseExpiresInMs).toBe(290_000)
    expect(st.lastFrameAt).toBeNull()
  })
})
