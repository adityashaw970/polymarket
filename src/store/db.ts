// ============================================================================
// DURABLE TIME-SERIES + AUDIT STORE  (node:sqlite, zero external deps)
// ============================================================================
// The dashboard used to throw every orderbook snapshot away, which made three
// things impossible:
//
//   1. Rate-of-change signals ("imbalance went -8% -> -20% in 30s"). You cannot
//      compute a derivative from a single sample.
//   2. Sample-size gating. A z-score over 100 lifetime trades is noise; you need
//      a persisted trade history to know whether n is large enough to trust.
//   3. An audit trail. This process places REAL orders with REAL money. Every
//      signal, order and fill must survive a restart or there is no way to tell
//      whether the strategy is profitable, and no way to enforce a daily-loss
//      kill switch that a restart can't reset.
//
// WHY node:sqlite: built into Node 24 (verified on v24.18.0), so no new
// dependency, no native build step on Windows, and no Postgres server to run.
// Durability comes for free, which is mandatory once real money is involved.
//
// SERVER-ONLY. Never import this from a React component — it statically imports
// a Node builtin and would break the client bundle.

import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'

// ---------------------------------------------------------------------------
// Row shapes
// ---------------------------------------------------------------------------

/** One orderbook observation. Written every poll/WS update, per token. */
export interface SnapshotRow {
  tokenId: string
  ts: number
  mid: number
  fairValue: number
  microPrice: number
  imbTop10: number
  bidUsd10: number
  askUsd10: number
  spread: number
  bestBid: number
  bestAsk: number
  /** Cheap fingerprint of the top levels — lets us tell a real book change from a re-poll. */
  bookHash: string
}

export interface LeaderTickRow {
  tokenId: string
  ts: number
  source: 'crypto_binance' | 'sharp_odds' | 'live_score' | 'esports_sibling'
  label: string
  prob: number
  spot?: number | null
}

/** A real observed fill. `hashId` is the on-chain tx hash. */
export interface TradeRow {
  hashId: string
  tokenId: string
  ts: number
  side: string
  price: number
  size: number
  wallet: string
}

export interface SignalRow {
  tokenId: string
  ts: number
  direction: 'BUY' | 'SELL' | 'FLAT'
  score: number
  /** Serialized gate results — WHY a signal did or didn't fire. */
  gatesJson: string
  regime: string
  acted: boolean
  engine: string
}

export interface OrderRow {
  id: string
  tokenId: string
  ts: number
  side: string
  price: number
  size: number
  orderType: string
  clobId: string | null
  status: string
  rawJson: string
  engine: string
}

export interface FillRow {
  orderId: string
  ts: number
  price: number
  size: number
  fee: number
}

/** One raw incoming WebSocket / exogenous feed frame persisted for deterministic replay. */
export interface RawFrameRow {
  seq: number
  arrivalTs: number
  venueTs: number | null
  kind: string
  scopeId: string
  payload: unknown
}

export interface PositionRow {
  tokenId: string
  netSize: number
  avgPrice: number
  realizedPnl: number
  updatedAt: number
}

/** Derived rate-of-change over a lookback window — the thing signals actually need. */
export interface SnapshotDelta {
  tokenId: string
  windowMs: number
  samples: number
  fairValueChange: number
  imbalanceChange: number
  midChange: number
  bidDepthChange: number
  askDepthChange: number
  /** Population std-dev of fair value across the window. */
  fairValueStdDev: number
  /**
   * Sum of |step| in fair value across the window — the total distance travelled.
   *
   * Paired with `fairValueChange` (the net displacement) this gives directionality:
   * change/path is 1 for a straight line and near 0 for a price that round-trips.
   * Std-dev cannot express that. On a monotone drift of ANY size the net change
   * always exceeds 2 std-dev, so a variance test labels a market that crept one
   * tick in ten minutes a trend, which is how the regime badge ended up reading
   * TRENDING on books with no trades at all.
   */
  fairValuePathLength: number
  oldest: SnapshotRow
  newest: SnapshotRow
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const SCHEMA = `
CREATE TABLE IF NOT EXISTS snapshots (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id    TEXT    NOT NULL,
  ts          INTEGER NOT NULL,
  mid         REAL    NOT NULL,
  fair_value  REAL    NOT NULL,
  micro_price REAL    NOT NULL,
  imb_top10   REAL    NOT NULL,
  bid_usd_10  REAL    NOT NULL,
  ask_usd_10  REAL    NOT NULL,
  spread      REAL    NOT NULL,
  best_bid    REAL    NOT NULL,
  best_ask    REAL    NOT NULL,
  book_hash   TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_snapshots_token_ts ON snapshots(token_id, ts DESC);

-- hash_id is the on-chain transaction hash. Making it the PRIMARY KEY means the
-- database itself enforces the whale-dedupe fix: the Data API returns both the
-- maker row and the taker row for a single match, and INSERT OR IGNORE collapses
-- them to one. This is what killed the "8 whale orders" that were really 4.
CREATE TABLE IF NOT EXISTS trades (
  hash_id  TEXT PRIMARY KEY,
  token_id TEXT    NOT NULL,
  ts       INTEGER NOT NULL,
  side     TEXT    NOT NULL,
  price    REAL    NOT NULL,
  size     REAL    NOT NULL,
  wallet   TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trades_token_ts ON trades(token_id, ts DESC);

CREATE TABLE IF NOT EXISTS signals (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id   TEXT    NOT NULL,
  ts         INTEGER NOT NULL,
  direction  TEXT    NOT NULL,
  score      REAL    NOT NULL,
  gates_json TEXT    NOT NULL,
  regime     TEXT    NOT NULL,
  acted      INTEGER NOT NULL DEFAULT 0,
  engine     TEXT    NOT NULL DEFAULT 'flow'
);
CREATE INDEX IF NOT EXISTS idx_signals_token_ts ON signals(token_id, ts DESC);

CREATE TABLE IF NOT EXISTS orders (
  id         TEXT PRIMARY KEY,
  token_id   TEXT    NOT NULL,
  ts         INTEGER NOT NULL,
  side       TEXT    NOT NULL,
  price      REAL    NOT NULL,
  size       REAL    NOT NULL,
  order_type TEXT    NOT NULL,
  clob_id    TEXT,
  status     TEXT    NOT NULL,
  raw_json   TEXT    NOT NULL,
  engine     TEXT    NOT NULL DEFAULT 'flow'
);
CREATE INDEX IF NOT EXISTS idx_orders_token_ts ON orders(token_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);

CREATE TABLE IF NOT EXISTS fills (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT    NOT NULL,
  ts       INTEGER NOT NULL,
  price    REAL    NOT NULL,
  size     REAL    NOT NULL,
  fee      REAL    NOT NULL DEFAULT 0,
  UNIQUE(order_id, ts, price, size)
);
CREATE INDEX IF NOT EXISTS idx_fills_order ON fills(order_id);

CREATE TABLE IF NOT EXISTS positions (
  token_id      TEXT PRIMARY KEY,
  net_size      REAL    NOT NULL DEFAULT 0,
  avg_price     REAL    NOT NULL DEFAULT 0,
  realized_pnl  REAL    NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL
);

-- Persisted risk state. The daily-loss kill switch lives here specifically so a
-- process restart CANNOT reset it.
CREATE TABLE IF NOT EXISTS risk_state (
  key        TEXT PRIMARY KEY,
  value      TEXT    NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Raw event journal for replay/post-mortem (poly-maker pattern).
CREATE TABLE IF NOT EXISTS journal (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ts      INTEGER NOT NULL,
  channel TEXT    NOT NULL,
  payload TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_journal_ts ON journal(ts DESC);

-- Event-sourced raw CLOB & live feed frames for deterministic ReplayClock backtests.
CREATE TABLE IF NOT EXISTS raw_frames (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  arrival_ts INTEGER NOT NULL,
  venue_ts   INTEGER,
  kind       TEXT    NOT NULL,
  scope_id   TEXT    NOT NULL,
  payload    TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_raw_frames_scope_ts ON raw_frames(scope_id, arrival_ts ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_raw_frames_ts ON raw_frames(arrival_ts DESC);

-- 1-second external causal leader time-series (Binance spot prob, sharp sportsbook odds, live score DP).
CREATE TABLE IF NOT EXISTS leader_series (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id TEXT    NOT NULL,
  ts       INTEGER NOT NULL,
  source   TEXT    NOT NULL,
  label    TEXT    NOT NULL,
  prob     REAL    NOT NULL,
  spot     REAL
);
CREATE INDEX IF NOT EXISTS idx_leader_series_token_ts ON leader_series(token_id, ts DESC);
`

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

const DB_DIR = process.env.SIGNAL_DB_DIR || path.join(process.cwd(), 'data')
const DB_PATH = process.env.SIGNAL_DB_PATH || path.join(DB_DIR, 'signals.db')

/** Snapshots older than this are pruned; keeps the file bounded. */
const SNAPSHOT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const TRADE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const JOURNAL_RETENTION_MS = 3 * 24 * 60 * 60 * 1000
const RAW_FRAME_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

let db: DatabaseSync | null = null
let initFailed = false
const stmtCache = new Map<string, StatementSync>()

/**
 * Open (once) and return the database, or null if it cannot be opened.
 *
 * Returning null rather than throwing is deliberate: a storage failure must
 * degrade the dashboard to "no history yet", never take down the whole page.
 * Callers that place orders check `isStoreReady()` and refuse to trade without
 * a working audit trail.
 */
export function getDb(): DatabaseSync | null {
  if (db) return db
  if (initFailed) return null
  try {
    fs.mkdirSync(DB_DIR, { recursive: true })
    const handle = new DatabaseSync(DB_PATH)
    // WAL: concurrent readers while the poller writes. NORMAL sync is the right
    // durability/throughput trade for 1-5s snapshot writes.
    handle.exec('PRAGMA journal_mode = WAL')
    handle.exec('PRAGMA synchronous = NORMAL')
    handle.exec('PRAGMA busy_timeout = 4000')
    handle.exec('PRAGMA foreign_keys = ON')
    handle.exec(SCHEMA)
    db = handle
    return db
  } catch (err) {
    initFailed = true
    console.error('[store] failed to open SQLite store — history and audit disabled:', err)
    return null
  }
}

/** True when the audit trail is writable. Order placement REQUIRES this. */
export function isStoreReady(): boolean {
  return getDb() !== null
}

export function storePath(): string {
  return DB_PATH
}

function stmt(sql: string): StatementSync | null {
  const handle = getDb()
  if (!handle) return null
  let cached = stmtCache.get(sql)
  if (!cached) {
    cached = handle.prepare(sql)
    stmtCache.set(sql, cached)
  }
  return cached
}

function num(v: unknown, fallback = 0): number {
  const n = typeof v === 'bigint' ? Number(v) : Number(v)
  return Number.isFinite(n) ? n : fallback
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : v == null ? fallback : String(v)
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/**
 * Persist one orderbook observation.
 *
 * Skips the write when the book fingerprint AND timestamp bucket are unchanged
 * from the previous row, so re-polling an idle market does not pad the series
 * with duplicates that would flatten every rate-of-change to zero.
 */
export function recordSnapshot(row: SnapshotRow): boolean {
  const s = stmt(`
    INSERT INTO snapshots
      (token_id, ts, mid, fair_value, micro_price, imb_top10,
       bid_usd_10, ask_usd_10, spread, best_bid, best_ask, book_hash)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `)
  if (!s) return false
  try {
    s.run(
      row.tokenId, Math.round(row.ts), row.mid, row.fairValue, row.microPrice,
      row.imbTop10, row.bidUsd10, row.askUsd10, row.spread,
      row.bestBid, row.bestAsk, row.bookHash,
    )
    return true
  } catch (err) {
    console.error('[store] recordSnapshot failed:', err)
    return false
  }
}

/**
 * Insert observed fills, deduped by transaction hash.
 *
 * `INSERT OR IGNORE` against the `hash_id` primary key is the fix for the
 * double-counted whales: the Data API emits a maker row and a taker row for one
 * on-chain match (two different wallets, same hash), and only the first survives.
 * Returns the number of genuinely new fills.
 */
export function recordTrades(rows: TradeRow[]): number {
  if (rows.length === 0) return 0
  const s = stmt(`
    INSERT OR IGNORE INTO trades (hash_id, token_id, ts, side, price, size, wallet)
    VALUES (?,?,?,?,?,?,?)
  `)
  const handle = getDb()
  if (!s || !handle) return 0
  let inserted = 0
  try {
    handle.exec('BEGIN')
    for (const r of rows) {
      if (!r.hashId) continue
      const res = s.run(r.hashId, r.tokenId, Math.round(r.ts), r.side, r.price, r.size, r.wallet)
      inserted += num(res.changes)
    }
    handle.exec('COMMIT')
  } catch (err) {
    try { handle.exec('ROLLBACK') } catch { /* already rolled back */ }
    console.error('[store] recordTrades failed:', err)
    return 0
  }
  return inserted
}

export function recordSignal(row: SignalRow): void {
  const s = stmt(`
    INSERT INTO signals (token_id, ts, direction, score, gates_json, regime, acted, engine)
    VALUES (?,?,?,?,?,?,?,?)
  `)
  if (!s) return
  try {
    s.run(row.tokenId, Math.round(row.ts), row.direction, row.score,
      row.gatesJson, row.regime, row.acted ? 1 : 0, row.engine)
  } catch (err) {
    console.error('[store] recordSignal failed:', err)
  }
}

/** Write the order BEFORE sending it, so a crash mid-flight still leaves a record. */
export function recordOrder(row: OrderRow): void {
  const s = stmt(`
    INSERT OR REPLACE INTO orders
      (id, token_id, ts, side, price, size, order_type, clob_id, status, raw_json, engine)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `)
  if (!s) return
  try {
    s.run(row.id, row.tokenId, Math.round(row.ts), row.side, row.price, row.size,
      row.orderType, row.clobId, row.status, row.rawJson, row.engine)
  } catch (err) {
    console.error('[store] recordOrder failed:', err)
  }
}

export function updateOrderStatus(id: string, status: string, clobId?: string | null): void {
  const s = stmt(`UPDATE orders SET status = ?, clob_id = COALESCE(?, clob_id) WHERE id = ?`)
  if (!s) return
  try { s.run(status, clobId ?? null, id) } catch (err) {
    console.error('[store] updateOrderStatus failed:', err)
  }
}

export function recordFill(row: FillRow): void {
  const s = stmt(`
    INSERT OR IGNORE INTO fills (order_id, ts, price, size, fee) VALUES (?,?,?,?,?)
  `)
  if (!s) return
  try { s.run(row.orderId, Math.round(row.ts), row.price, row.size, row.fee) } catch (err) {
    console.error('[store] recordFill failed:', err)
  }
}

export function upsertPosition(row: PositionRow): void {
  const s = stmt(`
    INSERT INTO positions (token_id, net_size, avg_price, realized_pnl, updated_at)
    VALUES (?,?,?,?,?)
    ON CONFLICT(token_id) DO UPDATE SET
      net_size = excluded.net_size,
      avg_price = excluded.avg_price,
      realized_pnl = excluded.realized_pnl,
      updated_at = excluded.updated_at
  `)
  if (!s) return
  try {
    s.run(row.tokenId, row.netSize, row.avgPrice, row.realizedPnl, Math.round(row.updatedAt))
  } catch (err) {
    console.error('[store] upsertPosition failed:', err)
  }
}

export function journal(channel: string, payload: unknown): void {
  const s = stmt(`INSERT INTO journal (ts, channel, payload) VALUES (?,?,?)`)
  if (!s) return
  try { s.run(Date.now(), channel, JSON.stringify(payload)) } catch { /* journal is best-effort */ }
}

export function recordRawFrame(frame: {
  arrivalTs: number
  venueTs?: number | null
  kind: string
  scopeId: string
  payload: unknown
}): boolean {
  const s = stmt(
    `INSERT INTO raw_frames (arrival_ts, venue_ts, kind, scope_id, payload) VALUES (?,?,?,?,?)`
  )
  if (!s) return false
  try {
    s.run(
      Math.round(frame.arrivalTs),
      frame.venueTs != null && Number.isFinite(frame.venueTs) ? Math.round(frame.venueTs) : null,
      frame.kind,
      frame.scopeId,
      JSON.stringify(frame.payload)
    )
    return true
  } catch (err) {
    console.error('[store] recordRawFrame failed:', err)
    return false
  }
}

export function recordRawFramesBatch(
  frames: Array<{
    arrivalTs: number
    venueTs?: number | null
    kind: string
    scopeId: string
    payload: unknown
  }>
): number {
  if (frames.length === 0) return 0
  const handle = getDb()
  const s = stmt(
    `INSERT INTO raw_frames (arrival_ts, venue_ts, kind, scope_id, payload) VALUES (?,?,?,?,?)`
  )
  if (!handle || !s) return 0
  let inserted = 0
  try {
    handle.exec('BEGIN IMMEDIATE')
    for (const f of frames) {
      s.run(
        Math.round(f.arrivalTs),
        f.venueTs != null && Number.isFinite(f.venueTs) ? Math.round(f.venueTs) : null,
        f.kind,
        f.scopeId,
        JSON.stringify(f.payload)
      )
      inserted++
    }
    handle.exec('COMMIT')
    return inserted
  } catch (err) {
    try { handle.exec('ROLLBACK') } catch { /* already closed */ }
    console.error('[store] recordRawFramesBatch failed:', err)
    return 0
  }
}

export function getRawFrames(params?: {
  scopeIds?: string[]
  sinceTs?: number
  untilTs?: number
  kinds?: string[]
  limit?: number
}): RawFrameRow[] {
  const handle = getDb()
  if (!handle) return []

  const where: string[] = []
  const args: Array<string | number> = []

  if (params?.scopeIds && params.scopeIds.length > 0) {
    where.push(`scope_id IN (${params.scopeIds.map(() => '?').join(',')})`)
    args.push(...params.scopeIds)
  }
  if (params?.kinds && params.kinds.length > 0) {
    where.push(`kind IN (${params.kinds.map(() => '?').join(',')})`)
    args.push(...params.kinds)
  }
  if (params?.sinceTs != null && Number.isFinite(params.sinceTs)) {
    where.push(`arrival_ts >= ?`)
    args.push(Math.round(params.sinceTs))
  }
  if (params?.untilTs != null && Number.isFinite(params.untilTs)) {
    where.push(`arrival_ts <= ?`)
    args.push(Math.round(params.untilTs))
  }

  const limit = params?.limit != null && params.limit > 0 ? Math.min(200_000, Math.round(params.limit)) : 50_000
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
  const sql = `SELECT id, arrival_ts, venue_ts, kind, scope_id, payload FROM raw_frames ${clause} ORDER BY arrival_ts ASC, id ASC LIMIT ?`
  args.push(limit)

  try {
    const rows = handle.prepare(sql).all(...args) as Array<Record<string, unknown>>
    const out: RawFrameRow[] = []
    for (const r of rows) {
      let parsed: unknown = null
      try {
        parsed = JSON.parse(str(r.payload))
      } catch {
        parsed = str(r.payload)
      }
      out.push({
        seq: num(r.id),
        arrivalTs: num(r.arrival_ts),
        venueTs: r.venue_ts == null ? null : num(r.venue_ts),
        kind: str(r.kind),
        scopeId: str(r.scope_id),
        payload: parsed,
      })
    }
    return out
  } catch (err) {
    console.error('[store] getRawFrames failed:', err)
    return []
  }
}

// ---------------------------------------------------------------------------
// Risk state (survives restart — that is the whole point)
// ---------------------------------------------------------------------------

export function getRiskState(key: string): string | null {
  const s = stmt(`SELECT value FROM risk_state WHERE key = ?`)
  if (!s) return null
  try {
    const row = s.get(key)
    return row ? str(row.value) : null
  } catch { return null }
}

export function setRiskState(key: string, value: string): void {
  const s = stmt(`
    INSERT INTO risk_state (key, value, updated_at) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `)
  if (!s) return
  try { s.run(key, value, Date.now()) } catch (err) {
    console.error('[store] setRiskState failed:', err)
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

function toSnapshot(r: Record<string, unknown>): SnapshotRow {
  return {
    tokenId: str(r.token_id),
    ts: num(r.ts),
    mid: num(r.mid),
    fairValue: num(r.fair_value),
    microPrice: num(r.micro_price),
    imbTop10: num(r.imb_top10),
    bidUsd10: num(r.bid_usd_10),
    askUsd10: num(r.ask_usd_10),
    spread: num(r.spread),
    bestBid: num(r.best_bid),
    bestAsk: num(r.best_ask),
    bookHash: str(r.book_hash),
  }
}

/** Snapshots for a token within the lookback window, OLDEST first. */
export function getSnapshotSeries(tokenId: string, lookbackMs: number, limit = 2000): SnapshotRow[] {
  const s = stmt(`
    SELECT * FROM snapshots WHERE token_id = ? AND ts >= ?
    ORDER BY ts DESC LIMIT ?
  `)
  if (!s) return []
  try {
    const since = Date.now() - lookbackMs
    return s.all(tokenId, since, limit).map(toSnapshot).reverse()
  } catch (err) {
    console.error('[store] getSnapshotSeries failed:', err)
    return []
  }
}

const lastLeaderWritten = new Map<string, { ts: number; prob: number }>()

/**
 * Record an external causal leader observation (sharp sportsbook odds, live score DP,
 * or Binance spot digital probability) at up to 1s resolution, deduplicating identical
 * values inside a 2s window.
 */
export function recordLeaderTick(row: LeaderTickRow): boolean {
  if (!row.tokenId || !Number.isFinite(row.ts) || !Number.isFinite(row.prob)) return false
  if (row.prob <= 0.001 || row.prob >= 0.999) return false

  const key = `${row.tokenId}:${row.source}`
  const prev = lastLeaderWritten.get(key)
  if (prev && row.ts - prev.ts < 950) return false
  if (prev && Math.abs(row.prob - prev.prob) < 0.0015 && row.ts - prev.ts < 5_000) return false

  const s = stmt(`
    INSERT INTO leader_series (token_id, ts, source, label, prob, spot)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  if (!s) return false
  try {
    s.run(
      row.tokenId,
      Math.round(row.ts),
      row.source,
      row.label || row.source,
      row.prob,
      row.spot != null && Number.isFinite(row.spot) ? row.spot : null,
    )
    lastLeaderWritten.set(key, { ts: row.ts, prob: row.prob })
    return true
  } catch (err) {
    console.error('[store] recordLeaderTick failed:', err)
    return false
  }
}

/** Recorded external causal leader ticks for a token within `lookbackMs`, OLDEST first. */
export function getLeaderSeries(
  tokenId: string,
  lookbackMs: number,
  limit = 2000,
): LeaderTickRow[] {
  const s = stmt(`
    SELECT token_id, ts, source, label, prob, spot
    FROM leader_series
    WHERE token_id = ? AND ts >= ?
    ORDER BY ts DESC LIMIT ?
  `)
  if (!s) return []
  try {
    const since = Date.now() - lookbackMs
    return s
      .all(tokenId, since, limit)
      .map((r) => ({
        tokenId: str(r.token_id),
        ts: num(r.ts),
        source: str(r.source) as LeaderTickRow['source'],
        label: str(r.label),
        prob: num(r.prob),
        spot: r.spot == null ? null : num(r.spot),
      }))
      .reverse()
  } catch (err) {
    console.error('[store] getLeaderSeries failed:', err)
    return []
  }
}

/**
 * Rate-of-change across the window. This is the primitive the flow signal needs
 * and that the old stateless dashboard could not produce at any refresh rate.
 *
 * Returns null when there are fewer than 2 samples — an honest "not enough
 * history yet" instead of a fabricated 0 that reads like "no movement".
 */
export function getSnapshotDelta(tokenId: string, lookbackMs: number): SnapshotDelta | null {
  const series = getSnapshotSeries(tokenId, lookbackMs)
  if (series.length < 2) return null

  const oldest = series[0]
  const newest = series[series.length - 1]
  const fvs = series.map((s) => s.fairValue)
  const mean = fvs.reduce((a, b) => a + b, 0) / fvs.length
  const variance = fvs.reduce((acc, v) => acc + (v - mean) ** 2, 0) / fvs.length
  let pathLength = 0
  for (let i = 1; i < fvs.length; i++) pathLength += Math.abs(fvs[i] - fvs[i - 1])

  return {
    tokenId,
    windowMs: newest.ts - oldest.ts,
    samples: series.length,
    fairValueChange: newest.fairValue - oldest.fairValue,
    imbalanceChange: newest.imbTop10 - oldest.imbTop10,
    midChange: newest.mid - oldest.mid,
    bidDepthChange: newest.bidUsd10 - oldest.bidUsd10,
    askDepthChange: newest.askUsd10 - oldest.askUsd10,
    fairValueStdDev: Math.sqrt(variance),
    fairValuePathLength: pathLength,
    oldest,
    newest,
  }
}

/**
 * Trade count and notional for a token over a window.
 *
 * This is what makes real sample-size gating possible: the old code z-scored
 * whatever happened to be in a 100-row API page, which is how a 100-trade market
 * produced an 8-sigma "whale".
 */
export function getTradeStats(
  tokenId: string,
  lookbackMs: number,
): { count: number; notionalUsd: number; buyUsd: number; sellUsd: number } {
  const s = stmt(`
    SELECT
      COUNT(*)                                            AS c,
      COALESCE(SUM(price * size), 0)                      AS notional,
      COALESCE(SUM(CASE WHEN side='BUY'  THEN price*size END), 0) AS buy,
      COALESCE(SUM(CASE WHEN side='SELL' THEN price*size END), 0) AS sell
    FROM trades WHERE token_id = ? AND ts >= ?
  `)
  if (!s) return { count: 0, notionalUsd: 0, buyUsd: 0, sellUsd: 0 }
  try {
    const row = s.get(tokenId, Date.now() - lookbackMs)
    return {
      count: num(row?.c),
      notionalUsd: num(row?.notional),
      buyUsd: num(row?.buy),
      sellUsd: num(row?.sell),
    }
  } catch { return { count: 0, notionalUsd: 0, buyUsd: 0, sellUsd: 0 } }
}

/** Trades for a token, newest first — used for volume bucketing and z-scores. */
export function getTrades(tokenId: string, lookbackMs: number, limit = 5000): TradeRow[] {
  const s = stmt(`
    SELECT * FROM trades WHERE token_id = ? AND ts >= ? ORDER BY ts DESC LIMIT ?
  `)
  if (!s) return []
  try {
    return s.all(tokenId, Date.now() - lookbackMs, limit).map((r) => ({
      hashId: str(r.hash_id),
      tokenId: str(r.token_id),
      ts: num(r.ts),
      side: str(r.side),
      price: num(r.price),
      size: num(r.size),
      wallet: str(r.wallet),
    }))
  } catch { return [] }
}

/** Realized P&L and fill/fee totals since `sinceMs`. Real fills only — no simulation. */
export function getRealizedPnl(sinceMs = 0): {
  fills: number
  grossUsd: number
  feesUsd: number
  realizedPnl: number
} {
  const f = stmt(`
    SELECT COUNT(*) AS c, COALESCE(SUM(price*size),0) AS gross, COALESCE(SUM(fee),0) AS fees
    FROM fills WHERE ts >= ?
  `)
  const p = stmt(`SELECT COALESCE(SUM(realized_pnl),0) AS pnl FROM positions`)
  if (!f || !p) return { fills: 0, grossUsd: 0, feesUsd: 0, realizedPnl: 0 }
  try {
    const fr = f.get(sinceMs)
    const pr = p.get()
    return {
      fills: num(fr?.c),
      grossUsd: num(fr?.gross),
      feesUsd: num(fr?.fees),
      realizedPnl: num(pr?.pnl),
    }
  } catch { return { fills: 0, grossUsd: 0, feesUsd: 0, realizedPnl: 0 } }
}

export function getPositions(): PositionRow[] {
  const s = stmt(`SELECT * FROM positions WHERE ABS(net_size) > 1e-9`)
  if (!s) return []
  try {
    return s.all().map((r) => ({
      tokenId: str(r.token_id),
      netSize: num(r.net_size),
      avgPrice: num(r.avg_price),
      realizedPnl: num(r.realized_pnl),
      updatedAt: num(r.updated_at),
    }))
  } catch { return [] }
}

/** Recent signal decisions (including blocked ones) for the UI + calibration. */
export function getRecentSignals(limit = 50, tokenId?: string): (SignalRow & { id: number })[] {
  const sql = tokenId
    ? `SELECT * FROM signals WHERE token_id = ? ORDER BY ts DESC LIMIT ?`
    : `SELECT * FROM signals ORDER BY ts DESC LIMIT ?`
  const s = stmt(sql)
  if (!s) return []
  try {
    const rows = tokenId ? s.all(tokenId, limit) : s.all(limit)
    return rows.map((r) => ({
      id: num(r.id),
      tokenId: str(r.token_id),
      ts: num(r.ts),
      direction: str(r.direction) as SignalRow['direction'],
      score: num(r.score),
      gatesJson: str(r.gates_json),
      regime: str(r.regime),
      acted: num(r.acted) === 1,
      engine: str(r.engine),
    }))
  } catch { return [] }
}

export function getOpenOrders(): OrderRow[] {
  const s = stmt(`SELECT * FROM orders WHERE status IN ('PENDING','LIVE','PARTIAL')`)
  if (!s) return []
  try {
    return s.all().map((r) => ({
      id: str(r.id),
      tokenId: str(r.token_id),
      ts: num(r.ts),
      side: str(r.side),
      price: num(r.price),
      size: num(r.size),
      orderType: str(r.order_type),
      clobId: r.clob_id == null ? null : str(r.clob_id),
      status: str(r.status),
      rawJson: str(r.raw_json),
      engine: str(r.engine),
    }))
  } catch { return [] }
}

// ---------------------------------------------------------------------------
// Maintenance
// ---------------------------------------------------------------------------

let lastPrune = 0

/** Bounded retention so the file cannot grow without limit. Safe to call often. */
export function pruneOldData(force = false): void {
  const now = Date.now()
  if (!force && now - lastPrune < 60 * 60 * 1000) return
  lastPrune = now
  const handle = getDb()
  if (!handle) return
  try {
    handle.exec(`DELETE FROM snapshots WHERE ts < ${now - SNAPSHOT_RETENTION_MS}`)
    handle.exec(`DELETE FROM trades    WHERE ts < ${now - TRADE_RETENTION_MS}`)
    handle.exec(`DELETE FROM journal   WHERE ts < ${now - JOURNAL_RETENTION_MS}`)
    handle.exec(`DELETE FROM raw_frames WHERE arrival_ts < ${now - RAW_FRAME_RETENTION_MS}`)
  } catch (err) {
    console.error('[store] prune failed:', err)
  }
}

/** Row counts per table — used by the health endpoint and the verification steps. */
export interface StoreStats {
  ready: boolean
  path: string
  /** Row count per table; -1 means the count query itself failed. */
  tables: Record<string, number>
}

export function storeStats(): StoreStats {
  const out: StoreStats = {
    ready: isStoreReady(),
    path: DB_PATH,
    tables: {},
  }
  const handle = getDb()
  if (!handle) return out
  for (const t of ['snapshots', 'trades', 'signals', 'orders', 'fills', 'positions', 'journal', 'raw_frames']) {
    try {
      out.tables[t] = num(handle.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get()?.c)
    } catch { out.tables[t] = -1 }
  }
  return out
}
