// ============================================================================
// BOOK RECORDER — decouples the snapshot series from HTTP request latency
// ============================================================================
// SERVER ONLY. Statically imports the store.
//
// THE BUG THIS CLOSES. Snapshots were written by `/api/live-orderbook`, so their
// cadence was the route's latency: 3–8s on a 6-token event, ~52s on a 12-token
// one, because the route fetches books, trades, prices and metadata per token and
// the pipeline only writes when the request finishes. The dashboard's 1s
// `setInterval` fired into in-flight requests regardless, so they queued and the
// effective cadence was route latency while the UI drew a 1s refresh ring.
//
// Measured consequence, not a theoretical one: 20.9s median gap against a 20s
// pairing tolerance, so ZERO of 24 recorded episodes could be scored. The
// composite was unfalsifiable.
//
// THE FIX IS THE DECOUPLING, NOT THE SPEED. Recording now runs off the CLOB
// WebSocket on its own clock, so it continues at ~6 book updates a second whether
// or not anyone is polling, whether the route is slow, and between page renders.
// A faster poll loop would not have fixed this; the writes were downstream of the
// wrong thing.
//
// LEASES, NOT SUBSCRIBERS. The insider poller runs while an SSE client is
// connected, which is right for a live feed. It is wrong here: the track record
// needs a continuous series, and a user switching tabs for thirty seconds must not
// punch a hole in it. So a caller RENEWS a lease with a TTL, recording continues
// through the gaps between requests, and it stops a few minutes after anyone stops
// asking. Unbounded recording is the other failure — a socket left open for a
// market the user closed an hour ago.
//
// WHAT IT REFUSES TO DO. A desynced book gets no rows at all, including no
// heartbeat rows. After a reconnect, deltas resumed against a pre-disconnect book
// describe a book that never existed at any instant, and storing that is worse
// than storing nothing: the gap is visible, the fiction is not.

import { getClobFeed, type BookReading, type BookState, type RawFrameEvent } from './clob-ws'
import { FLOW_LOOKBACK_MS, computeFairValueFromFlow } from './fair-value'
import { getTrades, recordRawFrame } from './store/db'
import {
  cadenceStats,
  forgetToken,
  heartbeatDue,
  overallCadence,
  writeSnapshot,
  type CadenceStats,
} from './store/snapshot-writer'
import type { FlowTrade } from './fair-value'

function envNum(key: string, fallback: number): number {
  const raw = process.env[key]
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

/**
 * How long a renewal keeps a token recorded.
 *
 * Long enough that the gaps between dashboard polls, a tab switch, or a slow
 * request never interrupt the series; short enough that a market nobody is looking
 * at stops costing a socket. Five minutes also exceeds the 120s scoring horizon, so
 * a signal recorded at the end of a lease still gets its exit price.
 */
const LEASE_MS = envNum('RECORDER_LEASE_MS', 300_000)

/**
 * How often leases are swept and heartbeat rows written.
 *
 * Sub-second would be pointless: the write throttle floors gaps at 1s anyway, and
 * a quiet book only needs a row every `SNAPSHOT_HEARTBEAT_MS`.
 */
const TICK_MS = envNum('RECORDER_TICK_MS', 1_000)

/**
 * Cached flow trades per token, so a 6/s stream does not mean 6 SQLite reads a
 * second per token. Strictly fresher than its own source: trades only enter the
 * store on the poll path, which runs on the order of tens of seconds.
 */
const FLOW_CACHE_MS = envNum('RECORDER_FLOW_CACHE_MS', 2_000)

interface Lease {
  tokenId: string
  expiresAt: number
  /** When this token was first leased in the current stretch. */
  since: number
  /** Book emits observed. Diagnostic — most are throttled out of the store. */
  frames: number
  /** Raw frames persisted for deterministic replay. */
  rawFrames: number
  desyncs: number
  lastFrameAt: number | null
}

interface FlowCacheEntry { trades: FlowTrade[]; fetchedAt: number }

/**
 * The part of the feed the recorder uses.
 *
 * Narrow on purpose. `ClobMarketFeed` satisfies it, and so does a fake — which is
 * the only way to test the rule that matters here (a desynced book gets no rows)
 * without a socket and a real disconnect. The alternative is trusting the rule
 * because the code looks like it holds, which is what the desync flag exists to
 * stop us doing anywhere else.
 */
export interface RecorderFeed {
  readonly connected: boolean
  track(tokenIds: string[]): void
  release(tokenIds: string[]): void
  getBook(tokenId: string, now?: number): BookReading | null
  bookStatus(tokenId: string): BookState
  on(event: 'book', listener: (tokenId: string, reading: BookReading) => void): unknown
  on(event: 'desync', listener: (tokenId: string, reason: string) => void): unknown
  on(event: 'raw_frame', listener: (ev: RawFrameEvent) => void): unknown
}

export class BookRecorder {
  private readonly leases = new Map<string, Lease>()
  private readonly flowCache = new Map<string, FlowCacheEntry>()
  private timer: ReturnType<typeof setInterval> | null = null
  private bound = false
  private readonly feed: RecorderFeed

  constructor(feed?: RecorderFeed) {
    this.feed = feed ?? getClobFeed()
  }

  /**
   * Record `tokenIds` for the next lease window, renewing any already running.
   *
   * Safe and cheap to call on every request — that is the intended usage. Returns
   * the tokens that were newly added, which is what the caller needs if it wants to
   * report "recording started" rather than "recording".
   */
  renew(tokenIds: string[], now = Date.now()): string[] {
    const added: string[] = []
    const fresh: string[] = []

    for (const tokenId of tokenIds) {
      if (!tokenId) continue
      const existing = this.leases.get(tokenId)
      if (existing) {
        existing.expiresAt = now + LEASE_MS
      } else {
        this.leases.set(tokenId, {
          tokenId,
          expiresAt: now + LEASE_MS,
          since: now,
          frames: 0,
          rawFrames: 0,
          desyncs: 0,
          lastFrameAt: null,
        })
        added.push(tokenId)
        fresh.push(tokenId)
      }
    }

    if (fresh.length > 0) {
      this.bind()
      this.feed.track(fresh)
      this.start()
    }
    return added
  }

  /** Tokens currently being recorded. */
  get tracked(): string[] {
    return [...this.leases.keys()]
  }

  get running(): boolean {
    return this.timer != null
  }

  // -- feed wiring ---------------------------------------------------------

  private bind(): void {
    if (this.bound) return
    this.bound = true
    const feed = this.feed

    feed.on('book', (tokenId, reading) => {
      const lease = this.leases.get(tokenId)
      if (!lease) return
      const at = Date.now()
      lease.frames++
      lease.lastFrameAt = at
      // Stamped at the frame's arrival, which is when this book was true for us.
      this.record(tokenId, reading, 'recorder', at)
    })

    feed.on('desync', (tokenId) => {
      const lease = this.leases.get(tokenId)
      if (lease) lease.desyncs++
      // No row is written here on purpose. The book we hold is now a mix of current
      // and frozen levels; the honest record is the absence of rows until a fresh
      // snapshot arrives, and `getBook` already refuses to hand it over.
    })

    feed.on('raw_frame', (ev) => {
      const lease = this.leases.get(ev.scopeId)
      if (!lease) return
      if (
        recordRawFrame({
          arrivalTs: ev.arrivalTs,
          venueTs: ev.venueTs,
          kind: ev.kind,
          scopeId: ev.scopeId,
          payload: ev.frame,
        })
      ) {
        lease.rawFrames++
      }
    })
  }

  /**
   * Append an exogenous live feed frame (`feed_score`, `feed_odds`, `regime_marker`)
   * into the event-sourced `raw_frames` log so ReplayClock replays books + feeds in sync.
   */
  recordFeedEvent(
    scopeId: string,
    kind: 'feed_score' | 'feed_odds' | 'regime_marker',
    payload: unknown,
    arrivalTs = Date.now(),
    venueTs?: number | null,
  ): boolean {
    if (!scopeId) return false
    return recordRawFrame({ arrivalTs, venueTs, kind, scopeId, payload })
  }

  /**
   * Price one streamed book and offer it to the store.
   *
   * The flow window comes from stored trades rather than the reading, because the
   * WebSocket carries no trader-attributed fills — and because pricing it any other
   * way would give `snapshots.fair_value` a second definition.
   *
   * `ts` is passed rather than taken from the reading, and the difference matters.
   * A frame-driven row is stamped when the frame landed. A heartbeat row is stamped
   * NOW, because its claim is "at this moment the book is still this" — which is
   * true of a live delta-synced copy. Stamping a heartbeat with the last frame's
   * time would write rows dated minutes in the past, and since the throttle reads
   * that same timestamp, the heartbeat would stay permanently due and emit a
   * back-dated row on every tick.
   */
  private record(
    tokenId: string,
    reading: BookReading,
    source: 'recorder' | 'heartbeat',
    ts: number,
  ): void {
    try {
      const fv = computeFairValueFromFlow(reading.book, this.flowTrades(tokenId), ts)
      writeSnapshot(fv, source, ts)
    } catch (err) {
      // A recording failure must never take down the socket or the route that
      // renewed the lease. A missing row reads downstream as missing history,
      // which is what it is.
      console.error(`[recorder] failed to record ${tokenId}:`, err)
    }
  }

  private flowTrades(tokenId: string): FlowTrade[] {
    const now = Date.now()
    const hit = this.flowCache.get(tokenId)
    if (hit && now - hit.fetchedAt < FLOW_CACHE_MS) return hit.trades
    // `TradeRow` already carries {side, price, size, ts}, so this is a read, not a
    // conversion. The window is tied to the EWMA cutoff rather than chosen.
    const trades = getTrades(tokenId, FLOW_LOOKBACK_MS)
    this.flowCache.set(tokenId, { trades, fetchedAt: now })
    return trades
  }

  // -- lifecycle -----------------------------------------------------------

  private start(): void {
    if (this.timer) return
    this.timer = setInterval(() => this.tick(), TICK_MS)
    // A recording timer should never be why a script or a build refuses to exit.
    this.timer.unref?.()
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Expire dead leases, then write heartbeat rows for live-but-quiet books. */
  private tick(now = Date.now()): void {
    const expired: string[] = []
    for (const lease of this.leases.values()) {
      if (lease.expiresAt <= now) expired.push(lease.tokenId)
    }
    if (expired.length > 0) {
      for (const tokenId of expired) {
        this.leases.delete(tokenId)
        this.flowCache.delete(tokenId)
        // Drop the cadence history too: a token picked up again an hour later would
        // otherwise show a one-hour gap as a recording failure rather than as the
        // lease having lapsed, which is a different fact.
        forgetToken(tokenId)
      }
      this.feed.release(expired)
    }

    if (this.leases.size === 0) {
      this.stop()
      return
    }

    const feed = this.feed
    for (const tokenId of this.leases.keys()) {
      if (!heartbeatDue(tokenId, now)) continue
      // The gate that keeps a fiction out of the store: `getBook` returns null for
      // a desynced book, a never-snapshotted one, and an empty one alike. A quiet
      // market still yields a real book here, which is exactly the case the
      // heartbeat exists for.
      const reading = feed.getBook(tokenId, now)
      if (!reading) continue
      this.record(tokenId, reading, 'heartbeat', now)
    }
  }

  /** Test hook: run one sweep synchronously at a fixed clock. */
  tickNow(now = Date.now()): void {
    this.tick(now)
  }

  // -- reporting -----------------------------------------------------------

  /**
   * Per-token recording health, including the gap distribution.
   *
   * `toleranceMs` is the pairing tolerance the track record will use, so
   * `scoreable` answers the only question that matters about cadence: can a signal
   * recorded now ever be graded later.
   */
  status(toleranceMs: number, now = Date.now()): RecorderStatus {
    const feed = this.feed
    const tokens: RecorderTokenStatus[] = [...this.leases.values()].map((lease) => ({
      ...cadenceStats(lease.tokenId, toleranceMs),
      bookState: feed.bookStatus(lease.tokenId),
      frames: lease.frames,
      rawFrames: lease.rawFrames,
      desyncs: lease.desyncs,
      lastFrameAt: lease.lastFrameAt,
      leaseExpiresInMs: Math.max(0, lease.expiresAt - now),
      recordingForMs: Math.max(0, now - lease.since),
    }))

    return {
      running: this.running,
      connected: feed.connected,
      leases: this.leases.size,
      tokens,
      overall: overallCadence(toleranceMs),
    }
  }
}

export interface RecorderTokenStatus extends CadenceStats {
  bookState: BookState
  frames: number
  rawFrames: number
  desyncs: number
  lastFrameAt: number | null
  leaseExpiresInMs: number
  recordingForMs: number
}

export interface RecorderStatus {
  running: boolean
  connected: boolean
  leases: number
  tokens: RecorderTokenStatus[]
  overall: ReturnType<typeof overallCadence>
}

let shared: BookRecorder | null = null

/**
 * One recorder per process.
 *
 * Same reason as the feed it sits on: a recorder per request would open a socket
 * per request and race several writers at the same token.
 */
export function getBookRecorder(): BookRecorder {
  if (!shared) shared = new BookRecorder()
  return shared
}
