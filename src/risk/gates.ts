// ============================================================================
// RISK GATES — vetoes, not dashboard cards
// ============================================================================
// The old dashboard rendered "Liquidity Score 55" next to "Composite Imbalance
// 54" and left it to the reader to decide whether 55 was good enough to trade.
// That is backwards. Liquidity is not a score to weigh against signal strength;
// it is a precondition. A 3c edge on a book that costs 43c to round-trip is a
// losing trade at ANY signal strength.
//
// So every check here returns a hard pass/fail with a human-readable reason, and
// a single failure blocks the order. The UI shows the blocking reason INSTEAD of
// a score, because the veto is the product.
//
// Gate order matters: cheap structural checks first (is the audit trail even
// writable, are we halted), then data-quality checks, then position/loss limits.
// `evaluateGates` short-circuits on the first failure by default.
//
// Adapted from the two credible open-source patterns:
//   * OctagonAI/kalshi-trading-bot-cli — a fixed panel of gates (Kelly, liquidity,
//     correlation, concentration, drawdown) that every order must clear.
//   * warproxxx/poly-maker — hard notional caps, a daily-loss kill switch, and a
//     staleness halt when the market feed goes quiet.

import { getRealizedPnl, getRiskState, isStoreReady, getPositions, setRiskState } from '../store/db'

// ---------------------------------------------------------------------------
// Limits (env-overridable; defaults are deliberately small)
// ---------------------------------------------------------------------------

function envNum(key: string, fallback: number): number {
  const raw = process.env[key]
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

export const RISK_LIMITS = {
  /** Master arm switch. Nothing is sent unless this is exactly 'true'. */
  liveTrading: process.env.LIVE_TRADING === 'true',

  /** Max notional in a single market, USD. */
  perMarketUsd: envNum('RISK_PER_MARKET_USD', 5),
  /** Max notional across all open positions, USD. */
  totalExposureUsd: envNum('RISK_TOTAL_EXPOSURE_USD', 25),
  /** Max simultaneous open positions. */
  maxPositions: envNum('RISK_MAX_POSITIONS', 3),
  /** Realized loss for the day that trips the kill switch, USD. */
  dailyLossLimitUsd: envNum('RISK_DAILY_LOSS_USD', 10),

  /**
   * Round-trip cost may consume at most this fraction of the expected edge.
   * 0.4 means a 10c edge tolerates at most a 4c round trip.
   */
  maxCostToEdgeRatio: envNum('RISK_MAX_COST_EDGE_RATIO', 0.4),

  /** Minimum observed trades before a z-score is allowed to influence anything. */
  minTradeCount: envNum('RISK_MIN_TRADE_COUNT', 200),
  /** Minimum observed notional in the window, USD. */
  minWindowNotionalUsd: envNum('RISK_MIN_WINDOW_NOTIONAL_USD', 10_000),
  /** Minimum stored snapshots before rate-of-change is trusted. */
  minSnapshots: envNum('RISK_MIN_SNAPSHOTS', 20),

  /** A POLLED orderbook older than this is stale — it may have moved silently. */
  maxBookAgeMs: envNum('RISK_MAX_BOOK_AGE_MS', 2_000),
  /**
   * Silence on a STREAMED book's socket older than this is stale, ms.
   *
   * A separate limit rather than a looser value for the same one, because it answers
   * a different question. A polled book goes out of date on its own and 2s is how
   * long we tolerate not knowing. A synced delta stream cannot go out of date
   * silently — we hold every delta the venue sent — so what has to be proven is that
   * the SOCKET is alive, and the feed proves that with a PING every 10s.
   *
   * 15s: above the 10s ping interval so a normal quiet stretch passes, below the
   * feed's own 35s silence watchdog so this trips first and blocks trading before the
   * connection is torn down and every book desyncs.
   */
  maxFeedSilenceMs: envNum('RISK_MAX_FEED_SILENCE_MS', 15_000),
  /** Live-sports event state older than this is stale. */
  maxEventStateAgeMs: envNum('RISK_MAX_EVENT_STATE_AGE_MS', 30_000),
} as const

export const KILL_SWITCH_KEY = 'kill_switch'
const DAILY_ANCHOR_KEY = 'daily_anchor'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface GateResult {
  gate: string
  pass: boolean
  /** Why it failed, or what it verified when it passed. Always human-readable. */
  reason: string
}

export interface GateContext {
  tokenId: string
  /** Which engine wants to trade: 'arb' | 'maker' | 'flow'. */
  engine: 'arb' | 'maker' | 'flow'
  /** Intended notional for this order, USD. */
  intendedUsd: number
  /** Expected edge in CENTS per share. For arb this is locked in; for flow it is a forecast. */
  expectedEdgeCents: number
  /** Round-trip cost in CENTS from computeRoundTripCostCents. Null = not round-trippable. */
  roundTripCostCents: number | null
  /** Reason the book is not round-trippable, if any. */
  tradeabilityReason?: string
  /** Observed trade count in the sample window. */
  tradeCount: number
  /** Observed notional in the sample window, USD. */
  windowNotionalUsd: number
  /** Stored snapshot count backing any rate-of-change term. */
  snapshotCount: number
  /**
   * Age of the orderbook data, ms — what `bookSource` says it is.
   *
   * For `'poll'`, time since the fetch returned. For `'stream'`, time since the last
   * frame on the socket (`BookReading.feedAgeMs`), NOT time since this token last
   * moved: on a synced stream those are different quantities and only the first one
   * bounds how wrong our copy could be.
   */
  bookAgeMs: number
  /**
   * How the book was obtained. Defaults to `'poll'`, the stricter reading.
   *
   * Optional so existing callers keep the tighter limit by omission — a new caller
   * that forgets this field gets the conservative gate, not the loose one.
   */
  bookSource?: 'poll' | 'stream'
  /** Age of live event state, ms. Undefined when the market is not a live event. */
  eventStateAgeMs?: number
  /** Current notional already held in this market, USD. */
  existingMarketUsd?: number
  /** Current notional held across all markets, USD. */
  existingTotalUsd?: number
}

export interface GateVerdict {
  pass: boolean
  gates: GateResult[]
  /** First failing gate name, if any. */
  blockedBy?: string
  /** First failing gate reason — what the UI shows instead of a score. */
  reason?: string
}

// ---------------------------------------------------------------------------
// Kill switch
// ---------------------------------------------------------------------------

export function isHalted(): string | null {
  const v = getRiskState(KILL_SWITCH_KEY)
  return v && v !== 'false' ? v : null
}

/** Trip the kill switch. Persisted, so a process restart cannot clear it. */
export function halt(reason: string): void {
  setRiskState(KILL_SWITCH_KEY, reason)
  console.error(`[risk] KILL SWITCH TRIPPED: ${reason}`)
}

/** Clear the kill switch. Deliberately explicit — never called automatically. */
export function resume(): void {
  setRiskState(KILL_SWITCH_KEY, 'false')
  console.warn('[risk] kill switch manually cleared')
}

/** Start-of-day boundary (local midnight) used for the daily loss window. */
function dayStartMs(now = Date.now()): number {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/**
 * Realized P&L since local midnight, from real recorded fills only.
 *
 * Also trips the kill switch when the loss limit is breached, so the check is
 * self-enforcing rather than advisory.
 */
export function dailyPnl(now = Date.now()): { realizedPnl: number; fills: number; feesUsd: number } {
  const anchor = dayStartMs(now)
  const stored = getRiskState(DAILY_ANCHOR_KEY)
  if (stored !== String(anchor)) setRiskState(DAILY_ANCHOR_KEY, String(anchor))
  const { realizedPnl, fills, feesUsd } = getRealizedPnl(anchor)
  return { realizedPnl, fills, feesUsd }
}

// ---------------------------------------------------------------------------
// Individual gates
// ---------------------------------------------------------------------------

function gateAuditTrail(): GateResult {
  const ok = isStoreReady()
  return {
    gate: 'audit-trail',
    pass: ok,
    reason: ok
      ? 'signal store writable'
      : 'signal store unavailable — refusing to trade without a durable record of the order',
  }
}

function gateKillSwitch(): GateResult {
  const halted = isHalted()
  return {
    gate: 'kill-switch',
    pass: !halted,
    reason: halted ? `HALTED: ${halted}` : 'not halted',
  }
}

function gateArmed(): GateResult {
  return {
    gate: 'armed',
    pass: RISK_LIMITS.liveTrading,
    reason: RISK_LIMITS.liveTrading
      ? 'LIVE_TRADING=true — real orders enabled'
      : 'LIVE_TRADING is not true — signal recorded, no order sent',
  }
}

/**
 * The gate that vetoes the market this whole redesign started from.
 *
 * An 85%-spread book costs ~43c to round-trip. Against a 3c expected edge the
 * ratio is 14x the budget, so this fails regardless of how strong the signal
 * looks — which is the correct answer, and the one the old dashboard could not
 * give because it presented liquidity as a score to be weighed rather than a
 * precondition.
 */
function gateTradeability(ctx: GateContext): GateResult {
  if (ctx.roundTripCostCents == null) {
    return {
      gate: 'tradeability',
      pass: false,
      reason: ctx.tradeabilityReason ?? 'book is not round-trippable at this size',
    }
  }
  if (!(ctx.expectedEdgeCents > 0)) {
    return {
      gate: 'tradeability',
      pass: false,
      reason: `no positive expected edge to pay ${ctx.roundTripCostCents.toFixed(1)}c of round-trip cost with`,
    }
  }
  const budget = ctx.expectedEdgeCents * RISK_LIMITS.maxCostToEdgeRatio
  const pass = ctx.roundTripCostCents <= budget
  return {
    gate: 'tradeability',
    pass,
    reason: pass
      ? `round-trip ${ctx.roundTripCostCents.toFixed(2)}c within ${budget.toFixed(2)}c budget ` +
        `(${(RISK_LIMITS.maxCostToEdgeRatio * 100).toFixed(0)}% of ${ctx.expectedEdgeCents.toFixed(2)}c edge)`
      : `round-trip ${ctx.roundTripCostCents.toFixed(2)}c exceeds ${budget.toFixed(2)}c budget ` +
        `(edge is only ${ctx.expectedEdgeCents.toFixed(2)}c)`,
  }
}

/**
 * Sample-size floor.
 *
 * Arbitrage is exempt: a complete-set lock-in is arithmetic on the current book,
 * not a statistical inference, so trade history is irrelevant to it. Every
 * statistical engine must clear the floor — this is what stops an 8.0-sigma
 * "whale" computed from 100 lifetime trades from meaning anything.
 */
function gateSampleSize(ctx: GateContext): GateResult {
  if (ctx.engine === 'arb') {
    return { gate: 'sample-size', pass: true, reason: 'n/a for arbitrage (book arithmetic, not inference)' }
  }
  const fails: string[] = []
  if (ctx.tradeCount < RISK_LIMITS.minTradeCount) {
    fails.push(`${ctx.tradeCount} trades < ${RISK_LIMITS.minTradeCount} floor`)
  }
  if (ctx.windowNotionalUsd < RISK_LIMITS.minWindowNotionalUsd) {
    fails.push(`$${Math.round(ctx.windowNotionalUsd).toLocaleString()} window notional < ` +
      `$${RISK_LIMITS.minWindowNotionalUsd.toLocaleString()} floor`)
  }
  if (ctx.snapshotCount < RISK_LIMITS.minSnapshots) {
    fails.push(`${ctx.snapshotCount} snapshots < ${RISK_LIMITS.minSnapshots} floor`)
  }
  return {
    gate: 'sample-size',
    pass: fails.length === 0,
    reason: fails.length === 0
      ? `n=${ctx.tradeCount} trades, $${Math.round(ctx.windowNotionalUsd).toLocaleString()}, ` +
        `${ctx.snapshotCount} snapshots`
      : `sample too small: ${fails.join('; ')}`,
  }
}

function gateStaleness(ctx: GateContext): GateResult {
  // Two limits, because a polled book and a streamed one fail in different ways.
  // A poll goes out of date on its own the moment it returns; a synced stream holds
  // every delta the venue sent, so the only way it can be wrong is if the socket
  // died — which is why the streamed number is socket silence, not book silence.
  const streamed = ctx.bookSource === 'stream'
  const limit = streamed ? RISK_LIMITS.maxFeedSilenceMs : RISK_LIMITS.maxBookAgeMs
  const what = streamed ? 'feed silent for' : 'orderbook is'
  const suffix = streamed ? '' : ' stale'

  if (ctx.bookAgeMs > limit) {
    return {
      gate: 'staleness',
      pass: false,
      reason: `${what} ${(ctx.bookAgeMs / 1000).toFixed(1)}s${suffix} ` +
              `(max ${(limit / 1000).toFixed(1)}s)`,
    }
  }
  if (ctx.eventStateAgeMs != null && ctx.eventStateAgeMs > RISK_LIMITS.maxEventStateAgeMs) {
    // Trading a live match on a stale score means trading blind against people
    // who are watching it.
    return {
      gate: 'staleness',
      pass: false,
      reason: `live event state is ${(ctx.eventStateAgeMs / 1000).toFixed(0)}s stale ` +
              `(max ${(RISK_LIMITS.maxEventStateAgeMs / 1000).toFixed(0)}s) — blind to the match`,
    }
  }
  return {
    gate: 'staleness',
    pass: true,
    reason: streamed
      ? `feed alive, last frame ${(ctx.bookAgeMs / 1000).toFixed(1)}s ago`
      : `book ${(ctx.bookAgeMs / 1000).toFixed(1)}s old`,
  }
}

function gateExposure(ctx: GateContext): GateResult {
  const positions = getPositions()
  const marketUsd = ctx.existingMarketUsd
    ?? positions.filter((p) => p.tokenId === ctx.tokenId)
      .reduce((s, p) => s + Math.abs(p.netSize * p.avgPrice), 0)
  const totalUsd = ctx.existingTotalUsd
    ?? positions.reduce((s, p) => s + Math.abs(p.netSize * p.avgPrice), 0)

  if (marketUsd + ctx.intendedUsd > RISK_LIMITS.perMarketUsd) {
    return {
      gate: 'exposure',
      pass: false,
      reason: `$${marketUsd.toFixed(2)} held + $${ctx.intendedUsd.toFixed(2)} intended ` +
              `exceeds $${RISK_LIMITS.perMarketUsd} per-market cap`,
    }
  }
  if (totalUsd + ctx.intendedUsd > RISK_LIMITS.totalExposureUsd) {
    return {
      gate: 'exposure',
      pass: false,
      reason: `$${totalUsd.toFixed(2)} total + $${ctx.intendedUsd.toFixed(2)} intended ` +
              `exceeds $${RISK_LIMITS.totalExposureUsd} total cap`,
    }
  }
  return {
    gate: 'exposure',
    pass: true,
    reason: `$${(totalUsd + ctx.intendedUsd).toFixed(2)} of $${RISK_LIMITS.totalExposureUsd} total cap`,
  }
}

function gateConcentration(ctx: GateContext): GateResult {
  const positions = getPositions()
  const isNew = !positions.some((p) => p.tokenId === ctx.tokenId)
  const count = positions.length + (isNew ? 1 : 0)
  const pass = count <= RISK_LIMITS.maxPositions
  return {
    gate: 'concentration',
    pass,
    reason: pass
      ? `${count} of max ${RISK_LIMITS.maxPositions} positions`
      : `${count} positions would exceed max ${RISK_LIMITS.maxPositions}`,
  }
}

/** Daily drawdown. Trips the persisted kill switch on breach rather than just reporting. */
function gateDailyLoss(): GateResult {
  const { realizedPnl } = dailyPnl()
  const limit = RISK_LIMITS.dailyLossLimitUsd
  if (realizedPnl <= -limit) {
    halt(`daily loss limit: realized $${realizedPnl.toFixed(2)} <= -$${limit}`)
    return {
      gate: 'daily-loss',
      pass: false,
      reason: `daily realized P&L $${realizedPnl.toFixed(2)} hit the -$${limit} limit — halted`,
    }
  }
  return {
    gate: 'daily-loss',
    pass: true,
    reason: `daily realized P&L $${realizedPnl.toFixed(2)} (limit -$${limit})`,
  }
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

/**
 * Run every gate. `all: true` evaluates them all (for the UI, so the panel can
 * show the full checklist); the default short-circuits on the first failure.
 */
export function evaluateGates(ctx: GateContext, { all = false } = {}): GateVerdict {
  const checks: (() => GateResult)[] = [
    gateAuditTrail,
    gateKillSwitch,
    () => gateStaleness(ctx),
    () => gateTradeability(ctx),
    () => gateSampleSize(ctx),
    () => gateExposure(ctx),
    gateConcentration.bind(null, ctx),
    gateDailyLoss,
    gateArmed,
  ]

  const gates: GateResult[] = []
  let blockedBy: string | undefined
  let reason: string | undefined

  for (const check of checks) {
    let result: GateResult
    try {
      result = check()
    } catch (err) {
      // A gate that throws must fail closed, never open.
      result = { gate: 'unknown', pass: false, reason: `gate error: ${String(err)}` }
    }
    gates.push(result)
    if (!result.pass && !blockedBy) {
      blockedBy = result.gate
      reason = result.reason
      if (!all) break
    }
  }

  return { pass: !blockedBy, gates, blockedBy, reason }
}
