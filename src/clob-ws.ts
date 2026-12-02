// ============================================================================
// CLOB WEBSOCKET — the fix for a cadence that made measurement impossible
// ============================================================================
// The dashboard polled `/api/live-orderbook` on a 1s `setInterval` and displayed
// a 1s refresh ring. The actual snapshot cadence in the store was 20.9s median,
// and up to 52s on a 12-token event, because the route fetches books, trades,
// prices and market metadata for every token in the event and the pipeline only
// writes when the request completes. `setInterval` fired regardless, so requests
// queued behind each other and the ring was fiction.
//
// That is not a performance complaint. With a 120s horizon and a 20s pairing
// tolerance, a 21s snapshot gap means the nearest snapshot to "entry + 120s" can
// be 26s away and is refused — so ZERO of 24 recorded episodes were scoreable
// and the track record could never fill in. The signal was unfalsifiable, which
// is worse than wrong.
//
// A measured probe of this channel: 153 frames in 25s for a single token, ~6/s,
// against 1 per 21s. The book snapshot plus deltas reconstructs the REST book
// exactly (47/47 bid levels, 111/112 ask levels, identical best bid/ask; the one
// difference was a change landing between socket close and the refetch).
//
// ── THE FAILURE MODE THIS IS BUILT AROUND ───────────────────────────────────
// A delta stream has one way to lie silently. If the socket drops and reconnects
// and deltas resume against the pre-disconnect book, the result is a book that
// never existed at any instant: some levels current, some frozen at the moment
// of the drop. Nothing throws. Every metric downstream is computed off it and
// looks plausible. So a disconnect marks the book DESYNCED and `getBook` refuses
// to return it until a fresh `book` snapshot arrives. A missing book is a gate
// the pipeline already handles; a wrong book is not.
//
// ── WHAT THE PROBE FOUND THAT THE DOCS DO NOT SAY ───────────────────────────
// Subscribing to one `asset_id` delivers `price_change` frames for BOTH outcome
// tokens of the market — 1436 deltas for the subscribed token and 1436 for its
// complement, in the same frames. Applying them all to one book would corrupt it
// with the opposite outcome's levels, so every change is filtered on `asset_id`.

import { EventEmitter } from 'events'

import { API_ENDPOINTS } from './constants'
import type { OrderBook, PriceLevel } from './types'

const MARKET_WS_URL = `${API_ENDPOINTS.WEBSOCKET}/market`

/** Reconnect backoff, ms. Capped so a long outage still retries every 30s. */
const BACKOFF_MS = [500, 1_000, 2_000, 5_000, 10_000, 30_000] as const

/**
 * Idle keepalive. The venue drops quiet connections, and a quiet PREDICTION
 * market is normal rather than broken — a book nobody touches for two minutes is
 * a calm market whose price is still tradeable.
 */
const PING_INTERVAL_MS = 10_000

/**
 * How long without any frame before the connection is assumed dead.
 *
 * Generous relative to the ping interval: three missed pings. A socket that is
 * open but silent is the worst state, because `readyState === OPEN` reports
 * healthy while the book quietly ages.
 */
const SILENCE_TIMEOUT_MS = 35_000

export type BookState = 'live' | 'desynced' | 'unknown'

export interface LiveBook {
  tokenId: string
  /** price -> size. Unsorted; `toOrderBook` sorts on read. */
  bids: Map<number, number>
  asks: Map<number, number>
  /** Venue's own timestamp for the last update applied. */
  venueTs: number
  /** OUR clock when the last frame was applied — the only basis for staleness. */
  localTs: number
  /** Venue book hash, when the frame carried one. */
  hash: string | null
  tickSize: number | null
  lastTradePrice: number | null
  /** Deltas applied since the last full snapshot. Diagnostic. */
  deltasApplied: number
  state: BookState
}

export interface BookReading {
  book: OrderBook
  /** Age of our copy, ms. Feeds the staleness gate — not the venue timestamp. */
  ageMs: number
  /**
   * How long the VENUE says nothing has changed, ms.
   *
   * Deliberately separate from `ageMs`: a book nobody has touched in 90s is a
   * calm market, and our copy of it is as fresh as the last frame. Conflating
   * the two is what made the old dashboard call quiet markets stale.
   */
  quiescenceMs: number
  /**
   * Age of the last frame on the SOCKET, any token, ms — including PONGs.
   *
   * This, not `ageMs`, is the honest answer to "could our copy have gone out of
   * date without us knowing". While the socket is alive and this book is in sync we
   * hold every delta the venue sent for it, so silence on this token means the book
   * did not move. `ageMs` grows during exactly the calm stretches when our copy is
   * most reliable, and feeding it to a 2s staleness limit blocked 32% of evaluations
   * on a live market for being quiet.
   *
   * What this does NOT prove: that our subscription for THIS token is still being
   * served. A server-side drop of one asset while others keep streaming is
   * indistinguishable from a calm market over this protocol, so it is disclosed as
   * `quiescenceMs` rather than gated on — blocking on it would block every genuinely
   * quiet market, which is most of them, most of the time.
   */
  feedAgeMs: number
  hash: string | null
  tickSize: number | null
  lastTradePrice: number | null
  deltasApplied: number
}

// ---------------------------------------------------------------------------
// Frame shapes, as observed on the wire
// ---------------------------------------------------------------------------

export interface WireLevel { price: string; size: string }

export interface BookFrame {
  event_type: 'book'
  asset_id: string
  market?: string
  timestamp: string | number
  hash?: string
  bids: WireLevel[]
  asks: WireLevel[]
  tick_size?: string
  last_trade_price?: string
}

export interface PriceChange {
  asset_id: string
  price: string
  /** "0" means the level was removed, not that it has zero size. */
  size: string
  side: 'BUY' | 'SELL'
  hash?: string
  best_bid?: string
  best_ask?: string
}

export interface PriceChangeFrame {
  event_type: 'price_change'
  market?: string
  timestamp: string | number
  price_changes: PriceChange[]
}

export interface LastTradePriceFrame {
  event_type: 'last_trade_price'
  asset_id: string
  market?: string
  price: string
  size: string
  side: 'BUY' | 'SELL'
  fee_rate_bps?: string
  timestamp: string | number
}

export interface BestBidAskFrame {
  event_type: 'best_bid_ask'
  asset_id: string
  market?: string
  best_bid: string
  best_ask: string
  spread?: string
  timestamp: string | number
}

export interface TickSizeChangeFrame {
  event_type: 'tick_size_change'
  asset_id: string
  market?: string
  old_tick_size: string
  new_tick_size: string
  timestamp?: string | number
}

export interface WsTradeEvent {
  tokenId: string
  price: number
  size: number
  side: 'BUY' | 'SELL'
  feeRateBps: number
  venueTs: number
  localTs: number
}

export interface RawFrameEvent {
  scopeId: string
  kind: 'clob_book' | 'clob_price_change' | 'clob_last_trade_price' | 'clob_tick_size_change'
  frame: unknown
  arrivalTs: number
  venueTs: number | null
}

type Frame =
  | BookFrame
  | PriceChangeFrame
  | LastTradePriceFrame
  | BestBidAskFrame
  | TickSizeChangeFrame
  | { event_type?: string; [k: string]: unknown }

/** Wire numbers arrive as strings. A non-numeric one is dropped, never coerced to 0. */
function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string' || v.length === 0) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

// ---------------------------------------------------------------------------
// Frame application — pure, so the delta convention can be tested without a socket
// ---------------------------------------------------------------------------
// This is the part that can be silently wrong. A misread `size: "0"`, an
// unfiltered `asset_id`, or a BUY/SELL mix-up produces a book that is complete,
// plausible, and not the venue's — and every number on the page inherits it.
// Kept as free functions over a plain Map so tests drive real frames through the
// real code path rather than a reimplementation of it.

/**
 * Replace a token's book from a full snapshot.
 *
 * Returns the tokenId when applied, null when the frame is for a token we do not
 * track. A snapshot is the ONLY thing that clears a desync, because it replaces
 * the levels outright instead of patching them.
 */
export function applyBookFrame(
  books: Map<string, LiveBook>,
  f: BookFrame,
  tracked: (tokenId: string) => boolean,
  now = Date.now()
): string | null {
  const tokenId = f.asset_id
  if (!tokenId || !tracked(tokenId)) return null

  const bids = new Map<number, number>()
  const asks = new Map<number, number>()
  for (const l of f.bids ?? []) {
    const p = num(l.price), s = num(l.size)
    if (p != null && s != null && s > 0) bids.set(p, s)
  }
  for (const l of f.asks ?? []) {
    const p = num(l.price), s = num(l.size)
    if (p != null && s != null && s > 0) asks.set(p, s)
  }

  books.set(tokenId, {
    tokenId,
    bids,
    asks,
    venueTs: num(f.timestamp) ?? now,
    localTs: now,
    hash: f.hash ?? null,
    tickSize: num(f.tick_size),
    lastTradePrice: num(f.last_trade_price),
    deltasApplied: 0,
    state: 'live',
  })
  return tokenId
}

/** Apply every change in a frame that belongs to a live book we track. */
export function applyPriceChangeFrame(
  books: Map<string, LiveBook>,
  f: PriceChangeFrame,
  now = Date.now()
): string[] {
  const venueTs = num(f.timestamp)
  const touched: string[] = []

  for (const c of f.price_changes ?? []) {
    // The subscribed token's frames also carry its complement's changes.
    // Applying those here would mix the opposite outcome's levels into this
    // book — 1436 of each in a 30s probe, so this is the common case, not an
    // edge case.
    const b = books.get(c.asset_id)
    if (!b) continue
    // Patching a desynced book cannot repair it, only make it look repaired.
    if (b.state !== 'live') continue

    const price = num(c.price)
    const size = num(c.size)
    if (price == null || size == null) continue

    const side = c.side === 'BUY' ? b.bids : c.side === 'SELL' ? b.asks : null
    if (!side) continue

    // size 0 is a removal, not a zero-size level.
    if (size <= 0) side.delete(price)
    else side.set(price, size)

    b.venueTs = venueTs ?? b.venueTs
    b.localTs = now
    if (c.hash) b.hash = c.hash
    b.deltasApplied++
    touched.push(c.asset_id)
  }

  return touched
}

/**
 * Record an aggressive fill from `last_trade_price` onto the book and trade ring.
 * Requires `custom_feature_enabled: true` in the subscription payload.
 */
export function applyLastTradePriceFrame(
  books: Map<string, LiveBook>,
  trades: Map<string, WsTradeEvent[]>,
  f: LastTradePriceFrame,
  tracked: (tokenId: string) => boolean,
  now = Date.now(),
  maxTrades = 200,
): WsTradeEvent | null {
  const tokenId = f.asset_id
  if (!tokenId || !tracked(tokenId)) return null
  const price = num(f.price)
  const size = num(f.size)
  if (price == null || size == null || size <= 0) return null
  const side = f.side === 'BUY' || f.side === 'SELL' ? f.side : null
  if (!side) return null

  const ev: WsTradeEvent = {
    tokenId,
    price,
    size,
    side,
    feeRateBps: num(f.fee_rate_bps) ?? 0,
    venueTs: num(f.timestamp) ?? now,
    localTs: now,
  }

  let ring = trades.get(tokenId)
  if (!ring) {
    ring = []
    trades.set(tokenId, ring)
  }
  ring.push(ev)
  if (ring.length > maxTrades) ring.shift()

  const b = books.get(tokenId)
  if (b) {
    b.lastTradePrice = price
    b.localTs = now
    b.venueTs = ev.venueTs
  }
  return ev
}

/**
 * Update dynamic tick size when price crosses extreme bands (>0.96 or <0.04).
 */
export function applyTickSizeChangeFrame(
  books: Map<string, LiveBook>,
  f: TickSizeChangeFrame,
  now = Date.now(),
): { tokenId: string; oldTick: number | null; newTick: number } | null {
  const b = books.get(f.asset_id)
  const newTick = num(f.new_tick_size)
  if (!b || newTick == null || newTick <= 0) return null
  const oldTick = num(f.old_tick_size) ?? b.tickSize
  b.tickSize = newTick
  b.localTs = now
  return { tokenId: f.asset_id, oldTick, newTick }
}

// ---------------------------------------------------------------------------
// The feed
// ---------------------------------------------------------------------------

export declare interface ClobMarketFeed {
  on(e: 'book', l: (tokenId: string, reading: BookReading) => void): this
  on(e: 'trade', l: (tokenId: string, trade: WsTradeEvent) => void): this
  on(e: 'tick_size', l: (tokenId: string, oldTick: number | null, newTick: number) => void): this
  on(e: 'desync', l: (tokenId: string, reason: string) => void): this
  on(e: 'raw_frame', l: (ev: RawFrameEvent) => void): this
  on(e: 'status', l: (s: { connected: boolean; tokens: number; reason: string }) => void): this
  emit(e: 'book', tokenId: string, reading: BookReading): boolean
  emit(e: 'trade', tokenId: string, trade: WsTradeEvent): boolean
  emit(e: 'tick_size', tokenId: string, oldTick: number | null, newTick: number): boolean
  emit(e: 'desync', tokenId: string, reason: string): boolean
  emit(e: 'raw_frame', ev: RawFrameEvent): boolean
  emit(e: 'status', s: { connected: boolean; tokens: number; reason: string }): boolean
}

export class ClobMarketFeed extends EventEmitter {
  private ws: WebSocket | null = null
  private readonly books = new Map<string, LiveBook>()
  private readonly trades = new Map<string, WsTradeEvent[]>()
  /** tokenId -> how many callers want it. A token is unsubscribed at zero. */
  private readonly refs = new Map<string, number>()
  private attempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private lastFrameAt = 0
  private closing = false

  get connected(): boolean {
    return this.ws?.readyState === 1 // OPEN
  }

  get trackedTokens(): string[] {
    return [...this.refs.keys()]
  }

  /**
   * Start following `tokenIds`. Idempotent per caller; call `release` to match.
   *
   * Subscribing an already-tracked token just bumps its refcount, so two panels
   * on the same market share one book rather than racing two.
   */
  track(tokenIds: string[]): void {
    let added = false
    for (const id of tokenIds) {
      if (!id) continue
      const n = this.refs.get(id) ?? 0
      this.refs.set(id, n + 1)
      if (n === 0) added = true
    }
    if (!added) return

    if (!this.ws) this.connect('first subscriber')
    // The venue has no incremental-subscribe frame on this channel, so a new
    // token means resubscribing the whole set. Cheap: one text frame, and the
    // venue replies with a fresh `book` for each, which also re-syncs anything
    // that had drifted.
    else if (this.connected) this.sendSubscribe()
  }

  release(tokenIds: string[]): void {
    for (const id of tokenIds) {
      const n = this.refs.get(id) ?? 0
      if (n <= 1) {
        this.refs.delete(id)
        this.books.delete(id)
        this.trades.delete(id)
      } else {
        this.refs.set(id, n - 1)
      }
    }
    if (this.refs.size === 0) this.disconnect('no subscribers')
  }

  /** Recent real-time aggressive trade prints received over the WebSocket. */
  getRecentTrades(tokenId: string): WsTradeEvent[] {
    return [...(this.trades.get(tokenId) ?? [])]
  }

  /**
   * The current book, or null when there is not a trustworthy one.
   *
   * Null covers three distinct cases and the caller should not need to tell them
   * apart: never subscribed, subscribed but no snapshot yet, and desynced by a
   * disconnect. In all three the honest answer is "no book", and the pipeline
   * already blocks on that. `bookStatus` reports which, for display.
   */
  getBook(tokenId: string, now = Date.now()): BookReading | null {
    const b = this.books.get(tokenId)
    if (!b || b.state !== 'live') return null
    if (b.bids.size === 0 && b.asks.size === 0) return null
    return {
      book: toOrderBook(b),
      ageMs: Math.max(0, now - b.localTs),
      quiescenceMs: Math.max(0, now - b.venueTs),
      // Socket-wide, so a token that has simply not moved does not read as stale.
      // `lastFrameAt` is set by every message including the PONG, so on a healthy
      // connection this stays under the 10s ping interval no matter how calm the
      // individual market is.
      feedAgeMs: Math.max(0, now - this.lastFrameAt),
      hash: b.hash,
      tickSize: b.tickSize,
      lastTradePrice: b.lastTradePrice,
      deltasApplied: b.deltasApplied,
    }
  }

  bookStatus(tokenId: string): BookState {
    return this.books.get(tokenId)?.state ?? 'unknown'
  }

  // -- connection ----------------------------------------------------------

  private connect(reason: string): void {
    if (this.ws || this.refs.size === 0) return
    this.closing = false
    this.clearReconnect()

    let socket: WebSocket
    try {
      socket = new WebSocket(MARKET_WS_URL)
    } catch (err) {
      this.scheduleReconnect(`construct failed: ${err instanceof Error ? err.message : String(err)}`)
      return
    }
    this.ws = socket

    socket.onopen = () => {
      this.attempt = 0
      this.lastFrameAt = Date.now()
      this.sendSubscribe()
      this.startPing()
      this.emit('status', { connected: true, tokens: this.refs.size, reason })
    }

    socket.onmessage = (ev: MessageEvent) => {
      this.lastFrameAt = Date.now()
      this.handleData(ev.data)
    }

    socket.onerror = () => {
      // The error event carries nothing useful in the browser-compatible API and
      // is always followed by close, so the handling lives there.
    }

    socket.onclose = (ev: CloseEvent) => {
      this.stopPing()
      this.ws = null
      // Every book is now suspect: deltas that arrived after the drop were never
      // delivered, so resuming against these levels would build a book that
      // never existed.
      this.desyncAll(`socket closed (code ${ev.code})`)
      this.emit('status', { connected: false, tokens: this.refs.size, reason: `closed ${ev.code}` })
      if (!this.closing && this.refs.size > 0) this.scheduleReconnect(`close ${ev.code}`)
    }
  }

  private disconnect(reason: string): void {
    this.closing = true
    this.clearReconnect()
    this.stopPing()
    const socket = this.ws
    this.ws = null
    this.books.clear()
    if (socket && (socket.readyState === 0 || socket.readyState === 1)) {
      try { socket.close(1000, reason) } catch { /* already closing */ }
    }
  }

  private scheduleReconnect(reason: string): void {
    if (this.reconnectTimer || this.closing) return
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)]
    this.attempt++
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect(`reconnect after ${reason}`)
    }, delay)
    // Node keeps the process alive for pending timers; a reconnect timer should
    // never be the reason a script refuses to exit.
    this.reconnectTimer.unref?.()
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
  }

  private startPing(): void {
    this.stopPing()
    this.pingTimer = setInterval(() => {
      if (!this.connected) return
      // A socket that is OPEN but silent is the dangerous state: readyState says
      // healthy while the book ages. Force a reconnect rather than trust it.
      if (Date.now() - this.lastFrameAt > SILENCE_TIMEOUT_MS) {
        try { this.ws?.close(4000, 'silent') } catch { /* onclose handles it */ }
        return
      }
      try { this.ws?.send('PING') } catch { /* onclose handles it */ }
    }, PING_INTERVAL_MS)
    this.pingTimer.unref?.()
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer)
    this.pingTimer = null
  }

  private sendSubscribe(): void {
    if (!this.connected || this.refs.size === 0) return
    try {
      this.ws?.send(JSON.stringify({
        assets_ids: this.trackedTokens,
        type: 'market',
        custom_feature_enabled: true,
      }))
    } catch { /* onclose handles it */ }
  }

  private desyncAll(reason: string): void {
    for (const b of this.books.values()) {
      if (b.state === 'live') {
        b.state = 'desynced'
        this.emit('desync', b.tokenId, reason)
      }
    }
  }

  // -- frames --------------------------------------------------------------

  private handleData(data: unknown): void {
    if (typeof data !== 'string') return
    // The venue answers PING with a bare "PONG", which is not JSON.
    if (data === 'PONG' || data.length === 0) return

    let parsed: unknown
    try { parsed = JSON.parse(data) } catch { return }

    const frames: Frame[] = Array.isArray(parsed) ? (parsed as Frame[]) : [parsed as Frame]
    const touched = new Set<string>()
    const now = Date.now()

    for (const f of frames) {
      if (f.event_type === 'book') {
        const id = applyBookFrame(this.books, f as BookFrame, (t) => this.refs.has(t), now)
        if (id) {
          touched.add(id)
          const rawEv: RawFrameEvent = {
            scopeId: id,
            kind: 'clob_book',
            frame: f,
            arrivalTs: now,
            venueTs: num((f as BookFrame).timestamp),
          }
          this.emit('raw_frame', rawEv)
        }
      } else if (f.event_type === 'price_change') {
        const pc = f as PriceChangeFrame
        const changedIds = applyPriceChangeFrame(this.books, pc, now)
        if (changedIds.length > 0) {
          const uniq = new Set(changedIds)
          for (const id of uniq) {
            touched.add(id)
            const rawEv: RawFrameEvent = {
              scopeId: id,
              kind: 'clob_price_change',
              frame: f,
              arrivalTs: now,
              venueTs: num(pc.timestamp),
            }
            this.emit('raw_frame', rawEv)
          }
        }
      } else if (f.event_type === 'last_trade_price') {
        const ev = applyLastTradePriceFrame(this.books, this.trades, f as LastTradePriceFrame, (t) => this.refs.has(t), now)
        if (ev) {
          this.emit('trade', ev.tokenId, ev)
          const rawEv: RawFrameEvent = {
            scopeId: ev.tokenId,
            kind: 'clob_last_trade_price',
            frame: f,
            arrivalTs: now,
            venueTs: ev.venueTs,
          }
          this.emit('raw_frame', rawEv)
        }
      } else if (f.event_type === 'tick_size_change') {
        const tsc = f as TickSizeChangeFrame
        const res = applyTickSizeChangeFrame(this.books, tsc, now)
        if (res) {
          this.emit('tick_size', res.tokenId, res.oldTick, res.newTick)
          const rawEv: RawFrameEvent = {
            scopeId: res.tokenId,
            kind: 'clob_tick_size_change',
            frame: f,
            arrivalTs: now,
            venueTs: num(tsc.timestamp),
          }
          this.emit('raw_frame', rawEv)
        }
      }
    }

    // One emit per token per frame batch rather than one per level change: at ~6
    // frames/s carrying dozens of changes each, emitting per change would run
    // the whole pipeline hundreds of times a second on a book that is mid-update.
    for (const id of touched) {
      const reading = this.getBook(id, now)
      if (reading) this.emit('book', id, reading)
    }
  }
}

/**
 * Project `OrderBook` shape: bids high-to-low, asks low-to-high.
 *
 * The same ordering the REST path produces, because every consumer indexes
 * `bids[0]` as the best bid. A feed that returned them unsorted would put a
 * penny bid at the top of the book and quietly invert every spread on the page.
 */
export function toOrderBook(b: LiveBook): OrderBook {
  const bids: PriceLevel[] = []
  const asks: PriceLevel[] = []
  for (const [price, size] of b.bids) if (size > 0) bids.push({ price, size })
  for (const [price, size] of b.asks) if (size > 0) asks.push({ price, size })
  bids.sort((x, y) => y.price - x.price)
  asks.sort((x, y) => x.price - y.price)
  return { tokenId: b.tokenId, bids, asks, timestamp: b.localTs }
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

let shared: ClobMarketFeed | null = null

/**
 * One socket per process, shared by every route and subscriber.
 *
 * Same reason the trade poller is a singleton: a socket per browser tab would
 * open a dozen connections to the same venue for the same tokens, and the venue
 * is entitled to throttle that.
 */
export function getClobFeed(): ClobMarketFeed {
  if (!shared) shared = new ClobMarketFeed()
  return shared
}
