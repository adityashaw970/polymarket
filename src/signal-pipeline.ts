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
//      This is also the ONLY path that stores trades — the CLOB market stream
//      carries no trader-attributed fills — so the whale term is exactly as fresh
//      as the last poll.
//   3. READ the signal from the stored history plus the live book.
//   4. GATE it, so the UI shows the blocking reason rather than a score.
//
// Every step degrades rather than throws: a storage failure means "no history",
// not a 500 on the dashboard.
//
// ── WHAT THIS DELIBERATELY NO LONGER DOES ───────────────────────────────────
// It does not advance the hysteresis state machine, and it does not write a
// signal row. Both moved to `src/signal-runner.ts`, and the move is the fix for a
// measured bug rather than a tidy-up.
//
// Hysteresis needs 5 observations within 10s of each other. This function runs on
// the request path, so its observations arrived 3-52s apart — median 21.1s, p90
// 355s. Only 39.6% of gaps were inside the streak window, so ~60% of observations
// RESET it, and across 512 stored rows the streak never once got past 0/5. The
// composite had never fired, and the page rendered that as "WATCHING" rather than
// as "this cannot arm".
//
// Keeping this as a second observer would be worse than useless: the runner sees
// the delta-synced WebSocket book every second, this sees an HTTP book every
// half-minute, and interleaving them makes "5 consecutive observations" a quorum
// drawn from two different instruments. So there is one observer, and this path
// reads its state.

import { computeFairValue, computeTradeability } from './fair-value'
import { computeFlowSignal, type FlowEngineSignal } from './engines/flow-engine'
import { DEFAULT_HYSTERESIS, type HysteresisState, type SignalDirection } from './engines/hysteresis'
import { evaluateGates, type GateVerdict } from './risk/gates'
import { getSignalRunner } from './signal-runner'
import { recordTrades } from './store/db'
import { writeSnapshot, resetSnapshotThrottle as resetWriter } from './store/snapshot-writer'
import type { OrderBook, UserTrade } from './types'

/** Probe sizes the UI shows a real cost for, replacing the old slippage table. */
const COST_LADDER_USD = [100, 500, 1_000, 5_000]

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

/**
 * Who advanced the state machine, and whether it can advance at all.
 *
 * Exists because `hysteresis` on its own cannot distinguish "0/5, the signal is
 * weak" from "0/5, nothing is observing this token" — and those were the same
 * rendering for the entire period the composite was unable to fire. A panel that
 * shows a progress fraction has to be able to say which of the two it means.
 */
export interface EvaluationStatus {
  /** `runner` — the 1s clock. `none` — nothing has observed this token yet. */
  by: 'runner' | 'none'
  /** Age of the observation `hysteresis` came from, ms. Null when there is none. */
  ageMs: number | null
  /**
   * The runner's own score and direction at that observation.
   *
   * Carried separately from `signal` on purpose: `signal` is computed here, from
   * the HTTP book, and the streak was fed by the runner's WebSocket book. They are
   * usually within a point of each other, and when they are not, the number that
   * explains the progress fraction is this one.
   */
  score: number | null
  direction: SignalDirection | null
  /** Observations the runner has made for this token in the current lease. */
  observations: number
  /** Whether the observation cadence is inside the streak window. Null when unmeasured. */
  streakable: boolean | null
  /**
   * Measured p90 gap between observations, ms. Null below two observations.
   *
   * Carried so the panel can say "355s apart against a 10s window" rather than
   * "cannot arm". The bug this reports was invisible for 512 signals; a verdict with
   * no number behind it is how it stays invisible.
   */
  p90GapMs: number | null
  /**
   * Gap that breaks a streak, ms — what `p90GapMs` has to beat.
   *
   * Deliberately NOT called `maxGapMs`: `RunnerTokenStatus.maxGapMs` is the largest
   * gap OBSERVED, and confusing the measurement with the threshold is a mistake that
   * reads plausibly in both directions.
   */
  streakWindowMs: number
  /** Why there is no live evaluation, when there is none. Null when healthy. */
  reason: string | null
}

export interface TokenSignal {
  tokenId: string
  signal: FlowEngineSignal
  /**
   * State machine reading, from the runner. Never advanced here — see the header.
   *
   * Synthesized as an explicitly-unevaluated FLAT state when the runner has no
   * observation for this token, rather than defaulted to a fresh 0/5, so the two
   * cannot render alike.
   */
  hysteresis: HysteresisState
  /** Where `hysteresis` came from, and whether it can ever arm. */
  evaluation: EvaluationStatus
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

/** The reading a token gets when nothing has evaluated it. */
const NOT_EVALUATED: HysteresisState = {
  direction: 'FLAT',
  consecutive: 0,
  active: false,
  activeSince: null,
  progress: '0/0',
  transition: 'none',
  reason: 'not being evaluated — no observation from the signal runner',
}

/**
 * Read the runner's state for this token without advancing it.
 *
 * The `progress: '0/0'` above is deliberate and not cosmetic: a real streak always
 * has the configured denominator, so `0/0` is unmistakably "nobody counted" rather
 * than "counted to zero".
 */
function readEvaluation(tokenId: string, now: number): { hysteresis: HysteresisState; evaluation: EvaluationStatus } {
  const runner = getSignalRunner()
  const st = runner.tokenStatus(tokenId, now)
  const last = runner.peek(tokenId)

  if (!last) {
    return {
      hysteresis: NOT_EVALUATED,
      evaluation: {
        by: 'none',
        ageMs: null,
        score: null,
        direction: null,
        observations: 0,
        streakable: null,
        p90GapMs: null,
        streakWindowMs: DEFAULT_HYSTERESIS.maxGapMs,
        reason: st?.lastSkipReason
          ?? (runner.running ? 'no observation for this token yet' : 'signal runner is not running'),
      },
    }
  }

  return {
    hysteresis: last.hysteresis,
    evaluation: {
      by: 'runner',
      ageMs: Math.max(0, now - last.at),
      score: last.signal.score,
      direction: last.signal.direction,
      observations: st?.observations ?? 0,
      streakable: st?.streakable ?? null,
      p90GapMs: st?.p90GapMs ?? null,
      streakWindowMs: DEFAULT_HYSTERESIS.maxGapMs,
      reason: st?.lastSkipReason ?? null,
    },
  }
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

  // The throttle is shared with the book recorder, so a token being recorded over
  // the WebSocket already has this second covered and this call skips rather than
  // writing a second row from a slightly different flow window.
  const snapshotWritten = writeSnapshot(fv, 'poll', now) === 'written'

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

  // Read, never advance. The runner owns the streak; see the header for the
  // measurement that made a second observer worse than no second observer.
  const { hysteresis, evaluation } = readEvaluation(tokenId, now)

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

  // No `recordSignal` here. The runner writes signal rows, on change, from the
  // observations that actually fed the state machine. Writing one here too would
  // put rows in the table that no streak was built from — the class of row that
  // made 512 stored signals look like a working pipeline and grade as nothing.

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
    evaluation,
    gates,
    costLadder,
    dedupe,
    snapshotWritten,
    newTrades,
    bookQuiescenceMs: opts.bookQuiescenceMs ?? null,
  }
}

/**
 * Test hook — clears the shared snapshot throttle.
 *
 * Re-exported rather than reimplemented: the throttle moved to the writer when the
 * recorder became a second writer, and a test that reset a local copy would pass
 * while the real throttle stayed warm.
 */
export function resetSnapshotThrottle(): void {
  resetWriter()
}
