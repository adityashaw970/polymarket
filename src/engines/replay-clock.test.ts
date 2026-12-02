import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'events'
import { afterAll, describe, expect, it } from 'vitest'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'polymarket-replay-'))
process.env.SIGNAL_DB_DIR = TMP
process.env.SIGNAL_DB_PATH = path.join(TMP, 'replay.db')

const dbMod = await import('../store/db')
const recorderMod = await import('../book-recorder')

import type { BookReading, BookState, RawFrameEvent } from '../clob-ws'
import type { RecorderFeed } from '../book-recorder'
import {
  ReplayClock,
  runDeterministicReplay,
  type RecordedEvent,
} from './replay-clock'

afterAll(() => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true })
  } catch {
    /* temp cleanup */
  }
})

class MockRecorderFeed extends EventEmitter implements RecorderFeed {
  connected = true
  tracked: string[] = []
  released: string[] = []
  track(tokenIds: string[]): void { this.tracked.push(...tokenIds) }
  release(tokenIds: string[]): void { this.released.push(...tokenIds) }
  getBook(): BookReading | null { return null }
  bookStatus(): BookState { return 'unknown' }
}

const T0 = 1_796_500_000_000
const TOK = 'tok-replay-yes'
const TOK_NO = 'tok-replay-no'

function makeBookEvent(
  ts: number,
  bid: number,
  ask: number,
  tokenId = TOK,
  bidSize = 400,
  askSize = 400
): RecordedEvent {
  return {
    arrivalTs: ts,
    venueTs: ts - 15,
    kind: 'clob_book',
    scopeId: tokenId,
    payload: {
      event_type: 'book',
      asset_id: tokenId,
      timestamp: String(ts - 15),
      bids: [
        { price: String(bid), size: String(bidSize) },
        { price: String(Number((bid - 0.01).toFixed(3))), size: '600' },
      ],
      asks: [
        { price: String(ask), size: String(askSize) },
        { price: String(Number((ask + 0.01).toFixed(3))), size: '600' },
      ],
    },
  }
}

describe('ReplayClock & event-sourced storage (§8.1)', () => {
  it('advances monotonically, dispatches virtual timers in exact chronological order, and cancels safely', () => {
    const clock = new ReplayClock(1_000)
    const fired: string[] = []

    clock.schedule(500, () => fired.push(`A@${clock.now()}`))
    const cancelB = clock.schedule(300, () => fired.push(`B@${clock.now()}`))
    clock.schedule(500, () => fired.push(`C@${clock.now()}`))
    clock.schedule(100, () => fired.push(`D@${clock.now()}`))

    cancelB()
    clock.advance(400)
    expect(clock.now()).toBe(1_400)
    expect(fired).toEqual(['D@1100'])

    clock.set(900) // Monotonic guard ignores backward set
    expect(clock.now()).toBe(1_400)

    clock.set(1_600)
    expect(fired).toEqual(['D@1100', 'A@1500', 'C@1500'])
  })

  it('persists raw wire frames and queries them chronologically from SQLite', () => {
    expect(dbMod.isStoreReady()).toBe(true)

    const inserted = dbMod.recordRawFramesBatch([
      {
        arrivalTs: T0 + 200,
        venueTs: T0 + 180,
        kind: 'feed_score',
        scopeId: TOK,
        payload: { gameModelProb: 0.58, scoreSig: 'R5' },
      },
      {
        arrivalTs: T0 + 100,
        venueTs: T0 + 85,
        kind: 'clob_book',
        scopeId: TOK,
        payload: { bids: [{ price: '0.50', size: '300' }], asks: [{ price: '0.52', size: '300' }] },
      },
      {
        arrivalTs: T0 + 300,
        venueTs: T0 + 290,
        kind: 'clob_book',
        scopeId: 'other-tok',
        payload: { bids: [{ price: '0.40', size: '100' }], asks: [{ price: '0.42', size: '100' }] },
      },
    ])
    expect(inserted).toBe(3)

    const rows = dbMod.getRawFrames({
      scopeIds: [TOK],
      sinceTs: T0,
      untilTs: T0 + 500,
    })
    expect(rows).toHaveLength(2)
    expect(rows[0].kind).toBe('clob_book')
    expect(rows[1].kind).toBe('feed_score')
    expect((rows[1].payload as { scoreSig: string }).scoreSig).toBe('R5')
  })

  it('captures leased raw_frame WS events and feed events via BookRecorder while ignoring unleased tokens', () => {
    const feed = new MockRecorderFeed()
    const recorder = new recorderMod.BookRecorder(feed)
    const leasedTok = 'tok-recorder-leased'
    recorder.renew([leasedTok], T0)

    const evLeased: RawFrameEvent = {
      scopeId: leasedTok,
      kind: 'clob_last_trade_price',
      frame: { price: '0.61', size: '50', side: 'BUY' },
      arrivalTs: T0 + 50,
      venueTs: T0 + 40,
    }
    const evUnleased: RawFrameEvent = {
      scopeId: 'tok-not-leased',
      kind: 'clob_last_trade_price',
      frame: { price: '0.61', size: '50', side: 'BUY' },
      arrivalTs: T0 + 60,
      venueTs: T0 + 50,
    }
    feed.emit('raw_frame', evLeased)
    feed.emit('raw_frame', evUnleased)

    recorder.recordFeedEvent(leasedTok, 'feed_score', { gameModelProb: 0.63, scoreSig: '10-8' }, T0 + 70)

    const status = recorder.status(20_000, T0 + 100)
    expect(status.tokens[0].rawFrames).toBe(1)

    const stored = dbMod.getRawFrames({ scopeIds: [leasedTok] })
    expect(stored.map((r) => r.kind)).toEqual(['clob_last_trade_price', 'feed_score'])
    expect(dbMod.getRawFrames({ scopeIds: ['tok-not-leased'] })).toHaveLength(0)
  })

  it('produces identical byte-for-byte results on repeated runs even when input events arrive unsorted', () => {
    const events: RecordedEvent[] = [
      makeBookEvent(T0, 0.49, 0.51),
      {
        seq: 1,
        arrivalTs: T0 + 1_000,
        kind: 'feed_score',
        scopeId: TOK,
        payload: { gameModelProb: 0.58, scoreSig: 'R1', isLive: true },
      },
      {
        seq: 2,
        arrivalTs: T0 + 2_000,
        kind: 'clob_price_change',
        scopeId: TOK,
        payload: {
          price_changes: [
            { asset_id: TOK, price: '0.53', size: '450', side: 'BUY', best_bid: '0.53', best_ask: '0.55' },
            { asset_id: TOK, price: '0.55', size: '350', side: 'SELL', best_bid: '0.53', best_ask: '0.55' },
          ],
        },
      },
      {
        seq: 3,
        arrivalTs: T0 + 2_500,
        kind: 'clob_last_trade_price',
        scopeId: TOK,
        payload: {
          price: '0.55',
          size: '120',
          side: 'BUY',
          proxyWallet: '0xAlpha',
          traderName: 'Alpha',
          hashId: 'h1',
        },
      },
      makeBookEvent(T0 + 32_000, 0.55, 0.57),
    ]

    const shuffled = [events[3], events[0], events[4], events[1], events[2]]
    const run1 = runDeterministicReplay(events, { tokenId: TOK, category: 'ESPORTS', evalHorizonMs: 30_000 })
    const run2 = runDeterministicReplay(shuffled, { tokenId: TOK, category: 'ESPORTS', evalHorizonMs: 30_000 })

    expect(run1).toEqual(run2)
    expect(run1.eventsProcessed).toBe(5)
    expect(run1.stepsCount).toBeGreaterThanOrEqual(4)
  })

  it('beats raw midpoint on 30s log-loss when live game feed genuinely leads CLOB repricing (P2 benchmark)', () => {
    const events: RecordedEvent[] = []
    // Build a 4-minute esports match where team A climbs from 50% -> 82% in realistic score jumps,
    // and the CLOB midpoint follows 2.5s–20s later.
    const schedule = [
      { tSec: 0, feedProb: 0.50, mid: 0.50, sig: 'M1-0-0' },
      { tSec: 20, feedProb: 0.58, mid: 0.50, sig: 'M1-1-0' },
      { tSec: 23, feedProb: 0.58, mid: 0.56, sig: 'M1-1-0' },
      { tSec: 45, feedProb: 0.66, mid: 0.56, sig: 'M1-2-0' },
      { tSec: 48, feedProb: 0.66, mid: 0.64, sig: 'M1-2-0' },
      { tSec: 75, feedProb: 0.74, mid: 0.64, sig: 'M1-3-0' },
      { tSec: 78, feedProb: 0.74, mid: 0.72, sig: 'M1-3-0' },
      { tSec: 105, feedProb: 0.80, mid: 0.72, sig: 'M1-4-0' },
      { tSec: 108, feedProb: 0.80, mid: 0.79, sig: 'M1-4-0' },
      { tSec: 135, feedProb: 0.84, mid: 0.79, sig: 'M1-5-0' },
      { tSec: 138, feedProb: 0.84, mid: 0.83, sig: 'M1-5-0' },
      { tSec: 168, feedProb: 0.85, mid: 0.84, sig: 'M1-5-0' },
      { tSec: 200, feedProb: 0.85, mid: 0.85, sig: 'M1-5-0' },
    ]

    for (let i = 0; i < schedule.length; i++) {
      const pt = schedule[i]
      const ts = T0 + pt.tSec * 1_000
      events.push(
        makeBookEvent(ts, Number((pt.mid - 0.01).toFixed(3)), Number((pt.mid + 0.01).toFixed(3)))
      )
      events.push({
        arrivalTs: ts + 50,
        kind: 'feed_score',
        scopeId: TOK,
        payload: { gameModelProb: pt.feedProb, scoreSig: pt.sig, isLive: true },
      })
    }

    const res = runDeterministicReplay(events, {
      tokenId: TOK,
      category: 'ESPORTS',
      evalHorizonMs: 30_000,
      disagreementMinCents: 1.5,
    })

    expect(res.feedLag.modelLeadsBook).toBe(true)
    expect(res.feedLag.medianLagMs).toBeGreaterThanOrEqual(2_000)
    expect(res.calibration.scoredSteps).toBeGreaterThan(8)
    expect(res.calibration.truthBeatsMidOnLogLoss).toBe(true)
    expect(res.calibration.logLossImprovement).toBeGreaterThan(0)
    expect(res.calibration.disagreementCount).toBeGreaterThanOrEqual(2)
    expect(res.calibration.truthRightPct!).toBeGreaterThanOrEqual(70)
  })

  it('honestly reports failure on log-loss & disagreement scorecard when feed model is systematically wrong', () => {
    const events: RecordedEvent[] = []
    // CLOB climbs from 0.52 -> 0.80, while broken model insists probability is dropping to 0.30
    for (let sec = 0; sec <= 180; sec += 10) {
      const mid = Number((0.52 + (sec / 180) * 0.28).toFixed(3))
      const badModel = Number((0.46 - (sec / 180) * 0.16).toFixed(3))
      const ts = T0 + sec * 1_000
      events.push(makeBookEvent(ts, mid - 0.01, mid + 0.01))
      events.push({
        arrivalTs: ts + 20,
        kind: 'feed_score',
        scopeId: TOK,
        payload: { gameModelProb: badModel, scoreSig: `S-${sec}`, isLive: true },
      })
    }

    const res = runDeterministicReplay(events, {
      tokenId: TOK,
      category: 'ESPORTS',
      evalHorizonMs: 30_000,
      disagreementMinCents: 1.5,
    })

    expect(res.calibration.scoredSteps).toBeGreaterThan(5)
    expect(res.calibration.truthBeatsMidOnLogLoss).toBe(false)
    expect(res.calibration.disagreementCount).toBeGreaterThan(0)
    expect(res.calibration.truthRightPct!).toBeLessThan(40)
  })

  it('reconstructs complement NO + YES books, markouts, walletSkill, priceDrivers, and reliability bins', () => {
    const events: RecordedEvent[] = []
    for (let i = 0; i < 30; i++) {
      const ts = T0 + i * 2_000
      const p = Number((0.50 + i * 0.005).toFixed(3))
      // Primary YES book
      events.push(makeBookEvent(ts, p - 0.01, p + 0.01, TOK))
      // Complement NO book (mirrored around 1 - p)
      events.push(makeBookEvent(ts + 10, Number((1 - p - 0.01).toFixed(3)), Number((1 - p + 0.01).toFixed(3)), TOK_NO))
      events.push({
        arrivalTs: ts + 20,
        kind: 'feed_odds',
        scopeId: TOK,
        payload: { refOddsProb: Math.min(0.95, p + 0.02), source: 'pinnacle' },
      })
      if (i % 3 === 0) {
        events.push({
          arrivalTs: ts + 30,
          kind: 'clob_last_trade_price',
          scopeId: TOK,
          payload: {
            price: String(p + 0.01),
            size: '150',
            side: 'BUY',
            proxyWallet: '0xSharpTest',
            traderName: 'SharpTest',
            hashId: `hash-${i}`,
          },
        })
      }
    }

    const res = runDeterministicReplay(events, {
      tokenId: TOK,
      complementTokenId: TOK_NO,
      category: 'SPORTS',
      evalHorizonMs: 20_000,
    })

    expect(res.finalMid).toBeGreaterThan(0.6)
    expect(res.finalTruth).not.toBeNull()
    expect(res.walletSkill.uniqueWallets).toBe(1)
    expect(res.priceDrivers?.barsCollected).toBeGreaterThan(20)
    expect(res.calibration.reliabilityBins).toHaveLength(10)
    expect(res.markouts.totalTradesObserved).toBeGreaterThan(5)
  })
})
