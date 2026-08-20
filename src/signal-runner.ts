// ============================================================================
// SIGNAL RUNNER — puts signal EVALUATION on the recorder's clock
// ============================================================================
// SERVER ONLY. Statically imports the store.
//
// THE BUG THIS CLOSES. `src/book-recorder.ts` decoupled the SNAPSHOT series from
// HTTP latency. This is the same bug one layer up, and it is the reason the
// composite signal had never fired once.
//
// Hysteresis requires `consecutiveRequired` (5) observations no more than
// `maxGapMs` (10s) apart. Observations were produced by `processToken`, which runs
// on the `/api/live-orderbook` path — 3-8s on a small event, ~52s on a large one.
// Measured over 512 stored signal rows:
//
//   evaluation gap median   21.1s     against a 10s streak window
//   evaluation gap p90        355s
//   evaluation gap max     ~35min
//   gaps inside maxGapMs    39.6%     so ~60% of observations RESET the streak
//
// Reaching five consecutive observations therefore needed four consecutive
// sub-10s gaps — roughly a 2% event, and worse than that in practice because a
// slow event is slow throughout. The recorded consequence: every one of those 512
// rows read `progress: "0/5"`, `acted = 0`. The state machine was not being
// conservative, it was unreachable, and the page rendered that as "WATCHING".
//
// A faster poll loop would not have fixed it, for the same reason it would not
// have fixed the snapshots: the observations were downstream of the wrong thing.
//
// ── FOUR RULES, EACH LOAD-BEARING ───────────────────────────────────────────
//
// 1. ONE OBSERVER, ONE CLOCK. The runner is the only thing that calls
//    `HysteresisTracker.update`. The poll path now PEEKS. Two writers would
//    interleave a 1s WebSocket-book observation with a 30s HTTP-book observation
//    into one streak — five "consecutive" samples drawn from two different books
//    at two different cadences, which is not a quorum of anything.
//
// 2. EVALUATION FOLLOWS RECORDING, NEVER LEADS IT. The book comes from the same
//    `getBook` the recorder uses, which returns null for a desynced book. A
//    signal evaluated off a book the recorder refused to store is a signal that
//    can never be graded — it would sit in the track record as "no history"
//    forever, indistinguishable from a pairing failure.
//
// 3. PERSIST ON CHANGE, NOT ON SCHEDULE. Evaluating at 1s and storing every
//    evaluation is 86k rows/token/day of near-identical rows — the
//    correlated-sample problem the track record already has to defend against,
//    amplified 20x. A row is written when it would SAY something different, and
//    it carries the reason it was kept.
//
// 4. THE KEEPALIVE MUST STAY INSIDE `episodeGapMs`. A held signal that stops
//    writing rows for longer than the episode gap gets split into two episodes by
//    `groupIntoEpisodes`, which double-counts one setup as two independent
//    samples. That is the same illusion rule 3 exists to prevent, arriving
//    through the back door, so the constant is clamped rather than trusted.

import { EventEmitter } from 'events'

import { getBookRecorder } from './book-recorder'
import { getClobFeed, type BookReading } from './clob-ws'
import { computeFlowSignal, type FlowEngineSignal } from './engines/flow-engine'
import { DEFAULT_HYSTERESIS, getHysteresisTracker, type HysteresisState } from './engines/hysteresis'
import { evaluateGates, type GateVerdict } from './risk/gates'
import { getTrades, recordSignal } from './store/db'
import { TRACK_RECORD_DEFAULTS } from './track-record'
import type { UserTrade } from './types'

function envNum(key: string, fallback: number): number {
  const raw = process.env[key]
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

/**
 * How often each leased token is evaluated.
 *
 * Has to be comfortably under `DEFAULT_HYSTERESIS.maxGapMs` or the streak resets
 * between observations and nothing can ever accumulate — which is precisely the
 * failure above. At 1s against a 10s window there are 9s of slack for a slow tick.
 */
const EVAL_INTERVAL_MS = envNum('SIGNAL_EVAL_MS', 1_000)

/**
 * Score movement that makes a row worth storing, in points.
 *
 * Not zero: the score is a continuous function of a book that moves 6 times a
 * second, so "changed at all" is always true and would store every evaluation.
 */
const PERSIST_SCORE_DELTA = envNum('SIGNAL_PERSIST_SCORE_DELTA', 5)

/**
 * Longest a token may go without a stored row while it is being evaluated.
 *
 * Clamped below `episodeGapMs` — see rule 4. A quiet token writes 2 rows/min
 * rather than 60, and a held signal still leaves one continuous episode.
 */
const KEEPALIVE_MS = Math.min(
  envNum('SIGNAL_KEEPALIVE_MS', 30_000),
  // Not `episodeGapMs` exactly: equality would make the split depend on whether a
  // tick lands a millisecond early, which is a coin flip rather than a rule.
  Math.floor(TRACK_RECORD_DEFAULTS.episodeGapMs / 2),
)

/**
 * How long a pushed event-state probability stays usable.
 *
 * The route supplies this, because locating a real-world fixture needs market text
 * the runner does not carry. So the probability ages between polls, and past a
 * minute a live score feed is not a live score feed — the term goes unavailable and
 * `eventDivergence` reads "no data" instead of scoring a stale scoreline.
 *
 * TODO worth doing later: give the event feed its own clock, the same way the book
 * got one, with the route pushing only the fixture DESCRIPTOR. That is a separate
 * change with its own justification; this one is about the evaluation cadence.
 */
const CONTEXT_TTL_MS = envNum('SIGNAL_CONTEXT_TTL_MS', 60_000)

/** Trade re-read interval. A 6/s book stream must not mean 6 SQLite reads a second. */
const TRADE_CACHE_MS = envNum('SIGNAL_TRADE_CACHE_MS', 2_000)

/** Window of stored trades handed to the engine. Matches the poll path's `limit: 100`. */
const TRADE_LOOKBACK_MS = envNum('SIGNAL_TRADE_LOOKBACK_MS', 30 * 60_000)

/** Observation gaps kept per token for the cadence readout. */
const GAP_RING = 300

/**
 * The transitions an alert fires on.
 *
 * `accumulating` and `held` are progress, not news — alerting on them is how a
 * debounced signal turns back into the flicker the debounce exists to remove.
 * `reset` and `none` are the absence of a signal.
 */
export const ALERTABLE_TRANSITIONS: ReadonlySet<HysteresisState['transition']> = new Set([
  'activated',
  'deactivated',
  'flipped',
])

// ---------------------------------------------------------------------------
// Source
// ---------------------------------------------------------------------------

/**
 * The part of the world the runner reads.
 *
 * Narrow on purpose, and for the same reason as `RecorderFeed`: rule 2 — that a
 * desynced book produces no evaluation — is only testable if the book supply can
 * be faked. Reproducing it against the real feed means a real disconnect at a real
 * moment, so the rule would go untested and rest on the code looking correct.
 */
export interface RunnerSource {
  readonly connected: boolean
  /** Tokens currently being recorded. Evaluation follows recording. */
  leasedTokens(): string[]
  /** Null for a desynced, empty, or never-snapshotted book. */
  getBook(tokenId: string, now?: number): BookReading | null
}

function defaultSource(): RunnerSource {
  const recorder = getBookRecorder()
  const feed = getClobFeed()
  return {
    get connected() { return feed.connected },
    leasedTokens: () => recorder.tracked,
    getBook: (tokenId, now) => feed.getBook(tokenId, now),
  }
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface Evaluation {
  signal: FlowEngineSignal
  hysteresis: HysteresisState
  gates: GateVerdict
  at: number
  /** Age of the book this was computed from, ms — since THIS token last moved. */
  bookAgeMs: number
  /** Venue quiescence of that book, ms. */
  bookQuiescenceMs: number
  /**
   * Socket silence at the time of the evaluation, ms — what the staleness gate saw.
   *
   * Stored alongside `bookAgeMs` rather than instead of it: the two differ by however
   * long this token sat still, and a stored row that carries only one of them cannot
   * distinguish "the gate passed a quiet market" from "the gate passed a stale one".
   */
  feedAgeMs: number
}

interface TokenState {
  tokenId: string
  /** Observations fed to hysteresis. */
  observations: number
  /**
   * Gaps between consecutive observations seen, ever.
   *
   * Counted separately from `gaps.length` because that ring only keeps the last
   * `GAP_RING`, and a break rate computed against a truncated denominator would
   * drift upward the longer a token is watched.
   */
  gapsObserved: number
  /**
   * Observations whose predecessor was older than `maxGapMs`, so the streak reset.
   *
   * THE diagnostic for this bug. On the poll path this was ~60% of observations; a
   * healthy runner holds it at zero after the first one.
   */
  streakBreaks: number
  /** Ticks with no usable book — desync, no snapshot yet, or an empty book. */
  skipped: number
  /** Evaluations that threw. Counted rather than swallowed. */
  failures: number
  persisted: number
  lastObservedAt: number | null
  lastPersistedAt: number | null
  lastPersisted: { direction: string; score: number; termsAvailable: number; blockedBy: string | null } | null
  lastSkipReason: string | null
  gaps: number[]
  last: Evaluation | null
  since: number
}

interface ContextEntry { eventImpliedProb: number | null; at: number }

function quantile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))
  return sorted[i]
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface TransitionEvent {
  tokenId: string
  at: number
  transition: HysteresisState['transition']
  direction: FlowEngineSignal['direction']
  score: number
  hysteresis: HysteresisState
  gates: GateVerdict
  signal: FlowEngineSignal
}

export declare interface SignalRunner {
  on(event: 'transition', listener: (e: TransitionEvent) => void): this
  off(event: 'transition', listener: (e: TransitionEvent) => void): this
  emit(event: 'transition', e: TransitionEvent): boolean
}

export class SignalRunner extends EventEmitter {
  private readonly source: RunnerSource
  private readonly tokens = new Map<string, TokenState>()
  private readonly context = new Map<string, ContextEntry>()
  private readonly tradeCache = new Map<string, { trades: UserTrade[]; at: number }>()
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(source?: RunnerSource) {
    super()
    this.source = source ?? defaultSource()
    // A silent listener leak here would be an SSE client per request holding a
    // reference to every signal ever emitted. Raised, not removed, so the warning
    // still fires if something is genuinely leaking.
    this.setMaxListeners(64)
  }

  get running(): boolean {
    return this.timer != null
  }

  /**
   * Begin evaluating, if not already.
   *
   * Called in the same places as `BookRecorder.renew`, deliberately: the leases
   * live in the recorder, so the runner needs no token list of its own — only a
   * clock, and a reason to believe someone is watching. It stops itself on the
   * first tick that finds nothing leased.
   */
  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => this.tick(), EVAL_INTERVAL_MS)
    // An evaluation timer should never be why a script or a build refuses to exit.
    this.timer.unref?.()
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /**
   * Supply the one input that is not derived from the book.
   *
   * Pushed by the route because finding a real-world fixture needs the market's
   * question and slug. Pass `null` for "there is a reading but it is not
   * actionable" as well as for "there is no reading" — both mean the divergence
   * term must stay unavailable, and neither is a number to trade on.
   */
  setContext(tokenId: string, eventImpliedProb: number | null, now = Date.now()): void {
    if (!tokenId) return
    this.context.set(tokenId, { eventImpliedProb, at: now })
  }

  // -- evaluation ----------------------------------------------------------

  private tick(now = Date.now()): void {
    const leased = this.source.leasedTokens()

    // Drop state for tokens whose lease lapsed. A token picked up again an hour
    // later must not inherit an hour-long observation gap as a streak break, or the
    // cadence readout reports the recorder as broken when it was merely idle — the
    // same distinction `forgetToken` draws for snapshots.
    if (this.tokens.size > 0) {
      const live = new Set(leased)
      for (const tokenId of [...this.tokens.keys()]) {
        if (!live.has(tokenId)) this.forget(tokenId)
      }
    }

    if (leased.length === 0) {
      this.stop()
      return
    }

    for (const tokenId of leased) this.evaluate(tokenId, now)
  }

  /** Test hook: run one sweep synchronously at a fixed clock. */
  tickNow(now = Date.now()): void {
    this.tick(now)
  }

  private forget(tokenId: string): void {
    this.tokens.delete(tokenId)
    this.tradeCache.delete(tokenId)
    this.context.delete(tokenId)
    // The streak goes too. Resuming a 3/5 streak against an observation an hour
    // later is exactly the fabricated quorum `maxGapMs` exists to refuse.
    getHysteresisTracker().reset(tokenId)
  }

  private evaluate(tokenId: string, now: number): void {
    const st = this.stateFor(tokenId, now)

    // RULE 2. The same gate the recorder uses, on purpose: whatever the recorder
    // refuses to store, this refuses to score. No hysteresis update either — a
    // desync is not an observation, and treating it as one would let a streak span
    // a hole in the series.
    const reading = this.source.getBook(tokenId, now)
    if (!reading) {
      st.skipped++
      st.lastSkipReason = this.source.connected
        ? 'no synced book — desynced, or no snapshot received yet'
        : 'feed disconnected'
      return
    }

    let signal: FlowEngineSignal
    try {
      signal = computeFlowSignal({
        book: reading.book,
        trades: this.tradesFor(tokenId, now),
        bookBeforeLastTrade: null,
        eventImpliedProb: this.eventProbFor(tokenId, now),
        now,
      })
    } catch (err) {
      st.failures++
      st.lastSkipReason = err instanceof Error ? err.message : 'evaluation failed'
      console.error(`[signal-runner] evaluation failed for ${tokenId}:`, err)
      return
    }

    const gap = st.lastObservedAt == null ? null : now - st.lastObservedAt
    if (gap != null) {
      st.gapsObserved++
      if (st.gaps.push(gap) > GAP_RING) st.gaps.shift()
      if (gap > DEFAULT_HYSTERESIS.maxGapMs) st.streakBreaks++
    }
    st.observations++
    st.lastObservedAt = now
    st.lastSkipReason = null

    const hysteresis = getHysteresisTracker().update(tokenId, signal.direction, signal.score, now)

    // `intendedUsd: 1` and `all: true`, matching the poll path: this is the
    // checklist for display and for the record, not a sizing decision. The
    // executor re-runs the gates against the real intended size before sending.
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
      // Socket silence, NOT this token's silence. `reading.ageMs` is how long since
      // this particular book moved, and on a synced stream a book that has not moved
      // is a calm market whose copy we hold exactly — it grows during precisely the
      // stretches when our copy is most reliable. Feeding it to the 2s polled-book
      // limit blocked 32% of evaluations on a live market and made the blocking gate
      // flap between `staleness` and `tradeability` 338 times in 888 rows.
      bookAgeMs: reading.feedAgeMs,
      bookSource: 'stream',
    }, { all: true })

    const evaluation: Evaluation = {
      signal,
      hysteresis,
      gates,
      at: now,
      bookAgeMs: reading.ageMs,
      bookQuiescenceMs: reading.quiescenceMs,
      feedAgeMs: reading.feedAgeMs,
    }
    st.last = evaluation

    const reason = this.persistReason(st, evaluation, now)
    if (reason) this.persist(st, evaluation, reason, now)

    // Emitted after persisting, so a subscriber that reads the store on wake-up
    // finds the row the event is about rather than racing it.
    if (ALERTABLE_TRANSITIONS.has(hysteresis.transition)) {
      this.emit('transition', {
        tokenId,
        at: now,
        transition: hysteresis.transition,
        direction: signal.direction,
        score: signal.score,
        hysteresis,
        gates,
        signal,
      })
    }
  }

  // -- persistence ---------------------------------------------------------

  /**
   * Why this evaluation is worth a row, or null to skip it.
   *
   * RULE 3. Consecutive stored rows differ in something a reader would care about,
   * which is what makes the table legible months later — and what keeps 1s
   * evaluation from turning the signals table into 86k rows/token/day of
   * near-duplicates that every downstream statistic then has to defend against.
   */
  private persistReason(st: TokenState, ev: Evaluation, now: number): string | null {
    const prev = st.lastPersisted
    if (!prev) return 'first observation'

    // Always. These are the rows the delivery surface fires on and the backtest
    // grades, and they are rare by construction.
    if (ALERTABLE_TRANSITIONS.has(ev.hysteresis.transition)) return `transition:${ev.hysteresis.transition}`

    if (prev.direction !== ev.signal.direction) return `direction:${prev.direction}->${ev.signal.direction}`

    // A term unlocking or going dark changes what the score MEANS, not just its
    // value — a 60 from four terms is a different claim than a 60 from two. This is
    // the transition that was invisible while `imbalanceTrend` was permanently
    // unavailable, so it is worth a row of its own.
    if (prev.termsAvailable !== ev.signal.termsAvailable) {
      return `terms:${prev.termsAvailable}->${ev.signal.termsAvailable}`
    }

    if ((prev.blockedBy ?? null) !== (ev.gates.blockedBy ?? null)) {
      return `gate:${prev.blockedBy ?? 'clear'}->${ev.gates.blockedBy ?? 'clear'}`
    }

    if (Math.abs(ev.signal.score - prev.score) >= PERSIST_SCORE_DELTA) {
      return `score:${prev.score.toFixed(1)}->${ev.signal.score.toFixed(1)}`
    }

    // RULE 4. Bounded below `episodeGapMs`, so a long-held state stays one episode.
    if (st.lastPersistedAt == null || now - st.lastPersistedAt >= KEEPALIVE_MS) return 'keepalive'

    return null
  }

  private persist(st: TokenState, ev: Evaluation, reason: string, now: number): void {
    const { signal, hysteresis, gates } = ev
    recordSignal({
      tokenId: st.tokenId,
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
        hysteresis: {
          active: hysteresis.active,
          progress: hysteresis.progress,
          transition: hysteresis.transition,
        },
        blockedBy: gates.blockedBy ?? null,
        gates: gates.gates.map((g) => ({ g: g.gate, p: g.pass })),
        // Two fields that make a sparse table readable. `by` says which clock
        // produced the row, so rows written before this runner existed stay
        // distinguishable from rows written after — the old ones were sampled at
        // route latency and their absence of a streak is an artefact, not a finding.
        by: 'runner',
        kept: reason,
        bookAgeMs: Math.round(ev.bookAgeMs),
        // What the staleness gate actually compared. Without it a row showing
        // `bookAgeMs: 47000` next to a passing staleness gate reads as a bug.
        feedAgeMs: Math.round(ev.feedAgeMs),
      }),
    })

    st.persisted++
    st.lastPersistedAt = now
    st.lastPersisted = {
      direction: signal.direction,
      score: signal.score,
      termsAvailable: signal.termsAvailable,
      blockedBy: gates.blockedBy ?? null,
    }
  }

  // -- inputs --------------------------------------------------------------

  private stateFor(tokenId: string, now: number): TokenState {
    const hit = this.tokens.get(tokenId)
    if (hit) return hit
    const fresh: TokenState = {
      tokenId,
      observations: 0,
      gapsObserved: 0,
      streakBreaks: 0,
      skipped: 0,
      failures: 0,
      persisted: 0,
      lastObservedAt: null,
      lastPersistedAt: null,
      lastPersisted: null,
      lastSkipReason: null,
      gaps: [],
      last: null,
      since: now,
    }
    this.tokens.set(tokenId, fresh)
    return fresh
  }

  /**
   * Stored trades in `UserTrade` shape.
   *
   * From the store rather than the socket because the CLOB market stream carries no
   * trader-attributed fills — the wallet, and therefore the whale term, only exists
   * on the Data API rows the poll path writes. So this view is exactly as complete
   * as the last poll made it, which is a real limit and is reported as
   * `tradesFromLastPollAt` in the status rather than hidden.
   */
  private tradesFor(tokenId: string, now: number): UserTrade[] {
    const hit = this.tradeCache.get(tokenId)
    if (hit && now - hit.at < TRADE_CACHE_MS) return hit.trades

    const trades: UserTrade[] = getTrades(tokenId, TRADE_LOOKBACK_MS).map((t) => ({
      proxyWallet: t.wallet,
      conditionId: '',
      marketId: '',
      marketTitle: '',
      outcome: '',
      side: t.side === 'SELL' ? 'SELL' : 'BUY',
      sharesTraded: t.size,
      pricePerShare: t.price,
      totalCost: t.price * t.size,
      timestamp: t.ts,
      hashId: t.hashId,
      asset: tokenId,
    }))
    this.tradeCache.set(tokenId, { trades, at: now })
    return trades
  }

  private eventProbFor(tokenId: string, now: number): number | null {
    const ctx = this.context.get(tokenId)
    if (!ctx) return null
    if (now - ctx.at > CONTEXT_TTL_MS) return null
    return ctx.eventImpliedProb
  }

  // -- reporting -----------------------------------------------------------

  /**
   * The current state for one token, without advancing anything.
   *
   * This is what the poll path reads instead of calling `update` — rule 1. Null
   * when the runner has never produced an observation for this token, which is a
   * different fact from "no signal" and must render differently.
   */
  peek(tokenId: string): Evaluation | null {
    return this.tokens.get(tokenId)?.last ?? null
  }

  /**
   * One token's evaluation health.
   *
   * Split out of `status` because the poll path asks this per token, and rebuilding
   * every leased token's statistics twelve times per request to answer twelve
   * single-token questions is the shape of waste that made the route slow enough to
   * cause this bug in the first place.
   */
  tokenStatus(tokenId: string, now = Date.now()): RunnerTokenStatus | null {
    const st = this.tokens.get(tokenId)
    return st ? this.summarize(st, now) : null
  }

  private summarize(st: TokenState, now: number): RunnerTokenStatus {
    const sorted = [...st.gaps].sort((a, b) => a - b)
    const p90 = quantile(sorted, 0.9)
    const ctx = this.context.get(st.tokenId)
    return {
      tokenId: st.tokenId,
      observations: st.observations,
      gapsObserved: st.gapsObserved,
      streakBreaks: st.streakBreaks,
      skipped: st.skipped,
      failures: st.failures,
      persisted: st.persisted,
      medianGapMs: quantile(sorted, 0.5),
      p90GapMs: p90,
      maxGapMs: sorted.length > 0 ? sorted[sorted.length - 1] : null,
      // The verdict that matters: can a streak accumulate at this cadence at all.
      // Null rather than false below two observations — an unmeasured cadence is
      // not a failing one, and the two must not render alike.
      streakable: p90 == null ? null : p90 <= DEFAULT_HYSTERESIS.maxGapMs,
      lastObservedAt: st.lastObservedAt,
      lastSkipReason: st.lastSkipReason,
      evaluatingForMs: Math.max(0, now - st.since),
      direction: st.last?.signal.direction ?? null,
      score: st.last?.signal.score ?? null,
      progress: st.last?.hysteresis.progress ?? null,
      active: st.last?.hysteresis.active ?? false,
      termsAvailable: st.last?.signal.termsAvailable ?? null,
      eventStateAgeMs: ctx ? Math.max(0, now - ctx.at) : null,
    }
  }

  /**
   * Per-token evaluation health.
   *
   * Reports the same class of thing `BookRecorder.status` reports, for the same
   * reason: the failure being fixed here was invisible for exactly as long as
   * nothing measured it. `streakBreaks` against `gapsObserved` is the number that
   * would have shown this bug on day one.
   */
  status(now = Date.now()): RunnerStatus {
    const tokens = [...this.tokens.values()].map((st) => this.summarize(st, now))

    const observations = tokens.reduce((a, t) => a + t.observations, 0)
    const gapsObserved = tokens.reduce((a, t) => a + t.gapsObserved, 0)
    const streakBreaks = tokens.reduce((a, t) => a + t.streakBreaks, 0)
    const p90s = tokens.map((t) => t.p90GapMs).filter((v): v is number => v != null)

    return {
      running: this.running,
      connected: this.source.connected,
      tokens,
      config: {
        evalIntervalMs: EVAL_INTERVAL_MS,
        maxGapMs: DEFAULT_HYSTERESIS.maxGapMs,
        consecutiveRequired: DEFAULT_HYSTERESIS.consecutiveRequired,
        enterScore: DEFAULT_HYSTERESIS.enterScore,
        exitScore: DEFAULT_HYSTERESIS.exitScore,
        keepaliveMs: KEEPALIVE_MS,
        persistScoreDelta: PERSIST_SCORE_DELTA,
      },
      overall: {
        observations,
        gapsObserved,
        streakBreaks,
        /**
         * Share of observation GAPS that reset the streak.
         *
         * The headline number: on the poll path it was ~0.6, and any value far from
         * 0 means the state machine still cannot arm however good the score is.
         * Denominator is gaps, not observations — a token's first observation has no
         * predecessor and can neither keep nor break a streak.
         */
        breakRate: gapsObserved > 0 ? streakBreaks / gapsObserved : null,
        persisted: tokens.reduce((a, t) => a + t.persisted, 0),
        skipped: tokens.reduce((a, t) => a + t.skipped, 0),
        failures: tokens.reduce((a, t) => a + t.failures, 0),
        // Worst, not median: one token unable to accumulate is one token whose
        // signal can never fire, and a median over ten quiet books would hide it —
        // the same averaging trap `worstP90Ms` exists for in the snapshot writer.
        worstP90Ms: p90s.length > 0 ? Math.max(...p90s) : null,
        activeTokens: tokens.filter((t) => t.active).length,
      },
    }
  }
}

export interface RunnerTokenStatus {
  tokenId: string
  observations: number
  /** Gaps between consecutive observations, ever — the break-rate denominator. */
  gapsObserved: number
  streakBreaks: number
  skipped: number
  failures: number
  persisted: number
  medianGapMs: number | null
  p90GapMs: number | null
  maxGapMs: number | null
  /** Whether the p90 observation gap is inside the streak window. Null when unmeasured. */
  streakable: boolean | null
  lastObservedAt: number | null
  /** Why the most recent tick produced no observation, when it produced none. */
  lastSkipReason: string | null
  evaluatingForMs: number
  direction: FlowEngineSignal['direction'] | null
  score: number | null
  progress: string | null
  active: boolean
  termsAvailable: number | null
  /** Age of the pushed event-state reading. Null when none was ever pushed. */
  eventStateAgeMs: number | null
}

export interface RunnerStatus {
  running: boolean
  connected: boolean
  tokens: RunnerTokenStatus[]
  config: {
    evalIntervalMs: number
    maxGapMs: number
    consecutiveRequired: number
    enterScore: number
    exitScore: number
    keepaliveMs: number
    persistScoreDelta: number
  }
  overall: {
    observations: number
    gapsObserved: number
    streakBreaks: number
    breakRate: number | null
    persisted: number
    skipped: number
    failures: number
    worstP90Ms: number | null
    activeTokens: number
  }
}

export type { Evaluation as RunnerEvaluation }

let shared: SignalRunner | null = null

/**
 * One runner per process.
 *
 * Rule 1 in code: a runner per request would mean several observers feeding the
 * same streak at unrelated cadences, which is the failure this module exists to
 * remove rather than a scaled-up version of the fix.
 */
export function getSignalRunner(): SignalRunner {
  if (!shared) shared = new SignalRunner()
  return shared
}
