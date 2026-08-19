// ============================================================================
// SIGNAL PIPELINE — the seam between "we fetched a book" and "we have a signal"
// ============================================================================
// SERVER ONLY. Statically imports the store, which loads a Node builtin.
//
// One call per token per poll. It does four things in a fixed order, and the
// order matters:
//
//   1. DEDUPE the trade list. The Data API returns a row for the maker AND a row
//      for the taker of a single on-chain match. That is the whole explanation for
//      "8 whale orders" on a market that saw 4 trades, and for the same trade
//      appearing under two different trader names. Collapsing on transaction hash
//      fixes the count and the notional in one step.
//   2. PERSIST the book snapshot and the trades. Without this nothing downstream
//      can compute a rate of change, which is what "imbalance went from -8% to
//      -20% in 30 seconds" requires and what a stateless dashboard can never say.
//   3. COMPUTE the signal from the stored history plus the live book.
//   4. GATE it, so the UI shows the blocking reason rather than a score.
//
// Every step degrades rather than throws: a storage failure means "no history",
// not a 500 on the dashboard.

import { computeFairValue, computeTradeability } from './fair-value'
import { computeFlowSignal, type FlowEngineSignal } from './engines/flow-engine'
import { getHysteresisTracker, type HysteresisState } from './engines/hysteresis'
import { evaluateGates, type GateVerdict } from './risk/gates'
import { recordSnapshot, recordSignal, recordTrades } from './store/db'
import type { OrderBook, UserTrade } from './types'

function envNum(key: string, fallback: number): number {
  const raw = process.env[key]
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

/**
 * Heartbeat floor for snapshot writes.
 *
 * The dashboard polls every second. Writing an identical row every second
 * inflates the stored sample count without adding information, and a sample count
 * that grows while nothing changes is exactly the kind of fake confidence the risk
 * gates exist to prevent. So a snapshot is written when the book actually changed,
 * or when this long has passed — a static book still leaves a trail, at an honest
 * rate.
 */
const SNAPSHOT_HEARTBEAT_MS = envNum('SNAPSHOT_HEARTBEAT_MS', 5_000)

/** Probe sizes the UI shows a real cost for, replacing the old slippage table. */
const COST_LADDER_USD = [100, 500, 1_000, 5_000]

interface LastWrite { hash: string; ts: number }
const lastWrites = new Map<string, LastWrite>()

export interface DedupeResult {
  trades: UserTrade[]
  /** Rows received before dedupe. */
  received: number
  /** Rows dropped as the other side of a match already counted. */
  collapsed: number
  /**
   * Matches where both a maker row and a taker row were present with opposing
   * sides. The surviving row's side may be either one, so the direction of these
   * specific trades is not knowable from this feed — disclosed rather than hidden.
   */
  ambiguousDirection: number
}

/**
 * Collapse maker/taker rows of the same on-chain match.
 *
 * Deterministic: within a hash group the row whose wallet sorts first survives, so
 * repeated polls of the same window produce the same list rather than a list that
 * flickers with API ordering.
 */
export function dedupeTrades(raw: UserTrade[]): DedupeResult {
  const groups = new Map<string, UserTrade[]>()
  const unhashed: UserTrade[] = []

  for (const t of raw) {
    if (!t.hashId) {
      // No hash to collapse on. Keep it — dropping real volume is worse than a
      // possible double-count, and the whale path is gated on sample size anyway.
      unhashed.push(t)
      continue
    }
    const g = groups.get(t.hashId)
    if (g) g.push(t)
    else groups.set(t.hashId, [t])
  }

  const trades: UserTrade[] = [...unhashed]
  let collapsed = 0
  let ambiguousDirection = 0

  for (const group of groups.values()) {
    if (group.length > 1) {
      collapsed += group.length - 1
      const sides = new Set(group.map((t) => t.side))
      if (sides.size > 1) ambiguousDirection++
    }
    const survivor = group.length === 1
      ? group[0]
      : [...group].sort((a, b) => (a.proxyWallet ?? '').localeCompare(b.proxyWallet ?? ''))[0]
    trades.push(survivor)
  }

  trades.sort((a, b) => a.timestamp - b.timestamp)
  return { trades, received: raw.length, collapsed, ambiguousDirection }
}

export interface CostRung {
  sizeUsd: number
  /** Cents versus fair value. Replaces a percentage against an unfillable quote. */
  buyCostCents: number | null
  sellCostCents: number | null
  buyFillRatio: number
  sellFillRatio: number
  /** Why a side is unfillable, when it is. */
  reason?: string
}

export interface TokenSignal {
  tokenId: string
  signal: FlowEngineSignal
  hysteresis: HysteresisState
  gates: GateVerdict
  /** Real cost to trade at several sizes, versus fair value. */
  costLadder: CostRung[]
  dedupe: DedupeResult
  /** Whether this poll wrote a new snapshot row. */
  snapshotWritten: boolean
  /** Trades genuinely new to the store on this poll. */
  newTrades: number
  /**
   * How long the venue says the book has gone unchanged, ms; null when unknown.
   *
   * NOT staleness — a book nobody has touched in 90s is a calm market, not a broken
   * feed, and our copy of it is as fresh as when we fetched it. This is here to tell
   * a quiet market from a dead one, and is deliberately kept out of the gates.
   */
  bookQuiescenceMs: number | null
}

/**
 * Run one token through dedupe, persistence, signal and gates.
 *
 * `bookAgeMs` must be the age of OUR COPY — elapsed time since the fetch — not the
 * venue's last-update timestamp. The staleness gate is asking "could this book have
 * moved since we looked", and only time-since-fetch answers that.
 */
export function processToken(
  book: OrderBook,
  rawTrades: UserTrade[],
  opts: {
    bookAgeMs?: number
    bookQuiescenceMs?: number | null
    eventImpliedProb?: number | null
    now?: number
  } = {},
): TokenSignal {
  const now = opts.now ?? Date.now()
  const tokenId = book.tokenId
  const dedupe = dedupeTrades(rawTrades)
  const trades = dedupe.trades

  // --- 2. Persist ---------------------------------------------------------
  const fv = computeFairValue(book, trades, now)

  let snapshotWritten = false
  const last = lastWrites.get(tokenId)
  const changed = last?.hash !== fv.bookHash
  const stale = !last || now - last.ts >= SNAPSHOT_HEARTBEAT_MS
  if (changed || stale) {
    snapshotWritten = recordSnapshot({
      tokenId,
      ts: now,
      mid: fv.midpoint,
      fairValue: fv.fairValue,
      microPrice: fv.microPrice,
      imbTop10: fv.imbalanceTop10,
      bidUsd10: fv.bidUsd10,
      askUsd10: fv.askUsd10,
      spread: fv.spread,
      bestBid: fv.bestBid,
      bestAsk: fv.bestAsk,
      bookHash: fv.bookHash,
    })
    if (snapshotWritten) lastWrites.set(tokenId, { hash: fv.bookHash, ts: now })
  }

  // `hash_id` is the primary key, so re-polling the same window is idempotent and
  // the return value is the count of genuinely new trades.
  const newTrades = recordTrades(
    trades.map((t) => ({
      hashId: t.hashId,
      tokenId,
      ts: t.timestamp,
      side: t.side,
      price: t.pricePerShare,
      size: t.sharesTraded,
      wallet: t.proxyWallet,
    })),
  )

  // --- 3. Signal ----------------------------------------------------------
  const signal = computeFlowSignal({
    book,
    trades,
    bookBeforeLastTrade: null,
    eventImpliedProb: opts.eventImpliedProb ?? null,
    now,
  })

  const hysteresis = getHysteresisTracker().update(tokenId, signal.direction, signal.score, now)

  // --- 4. Gate ------------------------------------------------------------
  // `all: true` so the panel can render the full checklist rather than only the
  // first failure.
  const gates = evaluateGates({
    tokenId,
    engine: 'flow',
    intendedUsd: 1,
    expectedEdgeCents: signal.expectedEdgeCents,
    roundTripCostCents: signal.roundTripCostCents,
    tradeabilityReason: signal.tradeabilityReason,
    tradeCount: signal.tradeCount,
    windowNotionalUsd: signal.windowNotionalUsd,
    snapshotCount: signal.snapshotCount,
    bookAgeMs: opts.bookAgeMs ?? 0,
  }, { all: true })

  // Persist the signal whether or not it can trade. This row is the record the
  // calibration backtest reads later, so it carries the full term breakdown and
  // gate verdict — enough to answer "what did the engine see, and why did it not
  // fire" months from now without re-deriving anything.
  recordSignal({
    tokenId,
    ts: now,
    direction: signal.direction,
    score: signal.score,
    regime: signal.regime,
    engine: 'flow',
    // Nothing has been sent at this point; the executor sets this when it acts.
    acted: false,
    gatesJson: JSON.stringify({
      raw: Number(signal.raw.toFixed(4)),
      fairValue: Number(signal.fairValue.fairValue.toFixed(4)),
      expectedEdgeCents: signal.expectedEdgeCents,
      roundTripCostCents: signal.roundTripCostCents,
      illiquidityPenalty: Number(signal.illiquidityPenalty.toFixed(4)),
      termsAvailable: signal.termsAvailable,
      terms: signal.terms.map((t) => ({
        n: t.name, v: Number(t.value.toFixed(4)), a: t.available,
      })),
      hysteresis: { active: hysteresis.active, progress: hysteresis.progress },
      blockedBy: gates.blockedBy ?? null,
      gates: gates.gates.map((g) => ({ g: g.gate, p: g.pass })),
    }),
  })

  // --- Cost ladder --------------------------------------------------------
  const costLadder: CostRung[] = COST_LADDER_USD.map((sizeUsd) => {
    const buy = computeTradeability(book.asks ?? [], 'BUY', sizeUsd, fv.fairValue)
    const sell = computeTradeability(book.bids ?? [], 'SELL', sizeUsd, fv.fairValue)
    return {
      sizeUsd,
      buyCostCents: buy.tradeable ? buy.costVsFairValueCents : null,
      sellCostCents: sell.tradeable ? sell.costVsFairValueCents : null,
      buyFillRatio: buy.fillRatio,
      sellFillRatio: sell.fillRatio,
      reason: buy.tradeable && sell.tradeable ? undefined : (buy.reason || sell.reason),
    }
  })

  return {
    tokenId,
    signal,
    hysteresis,
    gates,
    costLadder,
    dedupe,
    snapshotWritten,
    newTrades,
    bookQuiescenceMs: opts.bookQuiescenceMs ?? null,
  }
}

/** Test hook — clears the per-token snapshot-throttle memory. */
export function resetSnapshotThrottle(): void {
  lastWrites.clear()
}
