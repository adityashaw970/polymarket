'use client'

// ============================================================================
// THE SIGNAL PANEL — the one place on the page that says whether to trade
// ============================================================================
// Everything this renders was already being computed on every poll and thrown
// away at the UI boundary. The pipeline ran, the gates evaluated, the hysteresis
// tracker accumulated, and the dashboard drew depth charts.
//
// It replaces the page's previous answer to "should I trade", which was two
// hand-weighted 0-100 composites that disagreed with each other. There is
// deliberately ONE score here, and it is never shown without the two things that
// make a score meaningful:
//
//   THE BLOCKING REASON  A signal that cannot clear the risk gates renders as the
//                        gate that stopped it, not as a number. A green 82 next to
//                        a book that cannot fill $100 is worse than no signal.
//   THE MISSING DATA     Terms with nothing behind them are drawn as absent, not as
//                        zero. Five terms where two have data is a different claim
//                        from five terms that all agree, and averaging hides that.
//   THE OBSERVER         Whether anything is evaluating this token at all, and fast
//                        enough for the streak to accumulate. A progress fraction is
//                        a claim about a state machine, and "0/5, the signal is weak"
//                        and "0/5, nothing is counting" rendered identically for the
//                        entire period the composite was unable to fire once.

import React from 'react'
import type { EvaluationStatus, TokenSignal } from '../signal-pipeline'
import type { SignalTerm } from '../engines/flow-engine'
import type { EventProbability } from '../event-state/provider'
import type { MatchFailure } from '../event-state/map'
import { TrackRecordPanel } from './TrackRecordPanel'

function fmt(n: number | null | undefined, dec = 2): string {
  if (n == null || !Number.isFinite(n)) return '—'
  return n.toFixed(dec)
}

function fmtUsd(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—'
  if (Math.abs(n) >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`
  if (Math.abs(n) >= 1_000) return `$${(n / 1_000).toFixed(1)}K`
  return `$${n.toFixed(0)}`
}

function fmtMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—'
  if (ms < 1_000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`
  return `${(ms / 60_000).toFixed(1)}m`
}

const DIRECTION_STYLE: Record<string, { text: string; bg: string; border: string; arrow: string }> = {
  BUY: { text: 'text-emerald-300', bg: 'bg-emerald-500/12', border: 'border-emerald-400/30', arrow: '▲' },
  SELL: { text: 'text-rose-300', bg: 'bg-rose-500/12', border: 'border-rose-400/30', arrow: '▼' },
  FLAT: { text: 'text-slate-400', bg: 'bg-white/4', border: 'border-white/10', arrow: '■' },
}

const REGIME_STYLE: Record<string, string> = {
  QUIET: 'bg-slate-500/15 text-slate-300 border-slate-400/25',
  TRENDING: 'bg-sky-500/15 text-sky-300 border-sky-400/30',
  EVENT: 'bg-violet-500/15 text-violet-300 border-violet-400/30',
  REDUCE_ONLY: 'bg-amber-500/15 text-amber-300 border-amber-400/30',
  HALTED: 'bg-rose-500/20 text-rose-300 border-rose-400/40',
}

/**
 * One term of the composite.
 *
 * An unavailable term renders greyed with its reason, never as a zero bar. The
 * difference matters: a zero-valued term is evidence of balance, an absent one is
 * absence of evidence, and a bar chart that draws them identically is the reason
 * the old composite could look confident on a market it knew nothing about.
 */
function TermRow({ term }: { term: SignalTerm }) {
  const pct = Math.min(100, Math.abs(term.value) * 100)
  const positive = term.value > 0

  return (
    <div className={`py-1.5 ${term.available ? '' : 'opacity-45'}`}>
      <div className="flex items-baseline gap-2 text-xs">
        <span className="font-semibold text-slate-200 w-32 shrink-0 truncate">{term.name}</span>
        <span className="text-[10px] text-slate-500 shrink-0 font-mono">w{fmt(term.weight, 2)}</span>
        <span className="flex-1" />
        {term.available ? (
          <span className={`font-mono font-bold shrink-0 ${positive ? 'text-emerald-300' : term.value < 0 ? 'text-rose-300' : 'text-slate-400'}`}>
            {positive ? '+' : ''}{fmt(term.value, 3)}
          </span>
        ) : (
          <span className="text-[10px] uppercase tracking-wider text-slate-500 shrink-0">no data</span>
        )}
      </div>

      {/* Centre-out bar: left of centre is SELL pressure, right is BUY */}
      <div className="mt-1 flex h-1.5 items-center">
        <div className="flex-1 flex justify-end">
          {term.available && !positive && (
            <div className="h-1.5 rounded-l-full bg-rose-400/60" style={{ width: `${pct}%` }} />
          )}
        </div>
        <div className="w-px h-2.5 bg-white/20 shrink-0" />
        <div className="flex-1">
          {term.available && positive && (
            <div className="h-1.5 rounded-r-full bg-emerald-400/60" style={{ width: `${pct}%` }} />
          )}
        </div>
      </div>

      <div className="mt-0.5 text-[10px] leading-snug text-slate-500">{term.detail}</div>
    </div>
  )
}

function GateRow({ gate, pass, reason }: { gate: string; pass: boolean; reason: string }) {
  return (
    <div className="flex items-start gap-2 py-1 text-[11px] leading-snug">
      <span className={`shrink-0 font-bold ${pass ? 'text-emerald-400' : 'text-rose-400'}`}>{pass ? '✓' : '✕'}</span>
      <span className={`shrink-0 w-24 font-mono font-semibold ${pass ? 'text-slate-300' : 'text-rose-300'}`}>{gate}</span>
      <span className="text-slate-500">{reason}</span>
    </div>
  )
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: 'good' | 'warn' | 'bad' }) {
  const c = tone === 'good' ? 'text-emerald-300' : tone === 'warn' ? 'text-amber-300' : tone === 'bad' ? 'text-rose-300' : 'text-slate-200'
  return (
    <div className="min-w-0">
      <div className="text-[9px] uppercase tracking-widest text-slate-500 truncate">{label}</div>
      <div className={`text-xs font-mono font-semibold ${c}`}>{value}</div>
    </div>
  )
}

// ============================================================================
// The observer
// ============================================================================
// A progress fraction is a claim about a state machine, and it is worthless without
// knowing whether the machine is being fed. Four different situations produced the
// identical rendering "WATCHING · 0/5" for the whole period the composite had never
// fired once:
//
//   the score is genuinely weak            — working as designed, keep watching
//   nothing is observing this token         — the panel is showing a stale reading
//   observations arrive too far apart       — 0/5 is the CEILING, not the progress
//   the book is desynced                    — nothing can be scored at all
//
// Only the first is "keep watching". The other three are faults, and the third is
// the one that hid for 512 signals: at a 21s median gap against a 10s window, ~60%
// of observations reset the streak and five consecutive ones was a ~2% event. So the
// verdict names which of the four it is and shows the measured cadence next to the
// threshold it has to beat.

export type EvaluationTone = 'healthy' | 'unobserved' | 'too-slow' | 'blind'

export interface EvaluationVerdict {
  tone: EvaluationTone
  label: string
  line: string
  /** True when the progress fraction below is a ceiling rather than a reading. */
  progressIsMeaningless: boolean
}

/**
 * What to say about the thing feeding the state machine.
 *
 * Pure and exported so the four branches are asserted rather than eyeballed — the
 * same reason `recordingVerdict` is. Collapsing any two of them back together during
 * a later cleanup would restore the exact ambiguity that let this bug live.
 */
export function evaluationVerdict(ev: EvaluationStatus): EvaluationVerdict {
  const windowS = (ev.streakWindowMs / 1_000).toFixed(0)

  if (ev.by === 'none') {
    return {
      tone: 'unobserved',
      label: 'not evaluated',
      line: ev.reason ?? 'no observation from the signal runner',
      // The fraction is not 0/5 in this case, it is 0/0, and that is on purpose.
      progressIsMeaningless: true,
    }
  }

  // A skip reason on a token that HAS been observed means the most recent tick
  // produced nothing — a desync, or a book the feed has not resynced yet. The
  // reading below it is real but frozen, which is worse than absent if unlabelled.
  if (ev.reason) {
    return {
      tone: 'blind',
      label: 'stalled',
      line: `${ev.reason} — the reading below is the last good one, ${fmtMs(ev.ageMs)} old`,
      progressIsMeaningless: false,
    }
  }

  if (ev.streakable === false) {
    return {
      tone: 'too-slow',
      label: 'cannot arm',
      line:
        `observations are ${fmtMs(ev.p90GapMs)} apart at the 90th percentile, against a ${windowS}s ` +
        `streak window — most of them reset the streak, so the fraction below is a ceiling, not progress`,
      progressIsMeaningless: true,
    }
  }

  if (ev.streakable == null) {
    return {
      tone: 'healthy',
      label: 'starting up',
      line:
        `${ev.observations} observation${ev.observations === 1 ? '' : 's'} so far — not enough to measure ` +
        'the cadence yet, which is not the same as measuring it and finding it too slow',
      progressIsMeaningless: false,
    }
  }

  return {
    tone: 'healthy',
    label: 'evaluating',
    line:
      `${ev.observations} observations, ${fmtMs(ev.p90GapMs)} apart at p90 — inside the ${windowS}s ` +
      `streak window, so a streak can accumulate`,
    progressIsMeaningless: false,
  }
}

// ============================================================================
// The conviction arithmetic, spelled out so it can be checked
// ============================================================================
// `illiquidityPenalty` is a HAIRCUT, not a multiplier: 0 is free, 1 is worthless,
// and the engine spends it as `|raw| × (1 - penalty) × 100`. The panel used to print
// the haircut with a multiplication sign — "conviction 49.9 after ×0.10 illiquidity"
// on a composite of +0.554 — so a reader checking 55.4 × 0.10 against the displayed
// 49.9 found that the panel's own arithmetic did not close. On the one block whose
// entire purpose is being auditable, that is worse than showing nothing.
//
// It inverts at the extreme, which is where it matters most: a book that cannot be
// round-tripped gets `penalty = 1`, printed "×1.00", which reads as "no penalty
// applied" and means "conviction zeroed".
//
// Pure and exported for the same reason `evaluationVerdict` is — the arithmetic is
// asserted against the engine's formula in a test rather than re-derived by eye.

export function convictionMath(raw: number, score: number, penalty: number): string {
  const composite = `composite ${raw >= 0 ? '+' : ''}${fmt(raw, 3)}`

  // Not round-trippable. There is no product to show because nothing survives.
  if (!Number.isFinite(penalty) || penalty >= 1) {
    return `${composite} → conviction 0 — the book cannot be round-tripped, so conviction is zeroed entirely`
  }

  const kept = 1 - penalty
  const beforeHaircut = Math.abs(raw) * 100
  return (
    `${composite} → ${fmt(beforeHaircut, 1)} × ${fmt(kept, 2)} = conviction ${fmt(score, 1)}` +
    ` · ${fmt(penalty * 100, 0)}% given up to illiquidity`
  )
}

const EVAL_TONE: Record<EvaluationTone, { box: string; text: string }> = {
  healthy: { box: 'border-white/8 bg-black/25', text: 'text-slate-400' },
  unobserved: { box: 'border-slate-400/25 bg-slate-400/8', text: 'text-slate-300' },
  'too-slow': { box: 'border-rose-400/30 bg-rose-400/8', text: 'text-rose-300' },
  blind: { box: 'border-amber-400/25 bg-amber-400/8', text: 'text-amber-300' },
}

function EvaluationBlock({ evaluation: ev }: { evaluation: EvaluationStatus }) {
  const v = evaluationVerdict(ev)
  const tone = EVAL_TONE[v.tone]

  return (
    <div className={`rounded-lg border px-3 py-2 ${tone.box}`}>
      <div className="flex items-center justify-between text-[10px] uppercase tracking-widest font-bold">
        <span className="text-slate-500">Observer</span>
        <span className={tone.text}>{v.label}</span>
      </div>
      <div className="mt-1 text-[10px] leading-snug text-slate-500">{v.line}</div>

      {/* The runner's OWN score, when it differs from the one above.
          They are computed from different books — this panel's from the HTTP poll,
          the streak's from the WebSocket stream — and when they disagree, the number
          that explains the progress fraction is the runner's. */}
      {ev.score != null && (
        <div className="mt-1 text-[10px] font-mono text-slate-500">
          streak fed by {ev.direction} {fmt(ev.score, 1)} at {fmtMs(ev.ageMs)} ago
        </div>
      )}
    </div>
  )
}

/**
 * The real world, or the reason it is unavailable.
 *
 * This is the only input on the page that does not come from the same tape as
 * everything else, so it gets its own block rather than being buried as one term
 * among five. Three states, and the difference between the last two is the whole
 * point:
 *
 *   UNAVAILABLE   No fixture could be identified, or the league publishes no live
 *                 model. There is no number.
 *   HELD BACK     There IS a number and it is deliberately not being traded. Right
 *                 after a scoring play the market leads the feed, so the gap is a
 *                 clock-skew artefact — and it is widest exactly when the market is
 *                 most correct. Showing the number while saying it is suppressed is
 *                 more useful than hiding it, as long as the two are never confused.
 *   LIVE          A gap that has persisted through a quiet stretch of the game.
 *
 * The matched-on line is the audit trail for the one error that would be
 * catastrophic and silent: home and away transposed. A market priced correctly at
 * 0.40 compared against the opponent's 0.60 reads as a 20¢ edge that gets louder
 * the more right the market is, so which side matched is shown, always.
 */
function EventStateBlock({
  eventState,
  fairValue,
}: {
  eventState: EventProbability | MatchFailure | null | undefined
  fairValue?: number | null
}) {
  if (eventState == null) {
    return (
      <div className="rounded-lg border border-white/8 bg-black/25 px-3 py-2">
        <div className="text-[10px] uppercase tracking-widest text-slate-500 font-bold">Real-world state</div>
        <div className="mt-1 text-[10px] leading-snug text-slate-500">
          Not checked for this token. The event-state lookup did not run, which is not the same as
          having looked and found nothing.
        </div>
      </div>
    )
  }

  // A failure carries only prose, and the prose is the product: it names what was
  // searched and why it did not resolve, so an absent term is never mistaken for a
  // broken one.
  if (!('prob' in eventState)) {
    return (
      <div className="rounded-lg border border-white/8 bg-black/25 px-3 py-2">
        <div className="flex items-center justify-between text-[10px] uppercase tracking-widest font-bold">
          <span className="text-slate-500">Real-world state</span>
          <span className="text-slate-500">unavailable</span>
        </div>
        <div className="mt-1 text-[10px] leading-snug text-slate-500">{eventState.reason}</div>
      </div>
    )
  }

  const e = eventState
  const g = e.game
  const live = e.actionable
  const divergenceCents =
    fairValue != null && Number.isFinite(fairValue) ? (e.prob - fairValue) * 100 : null

  return (
    <div
      className={`rounded-lg border px-3 py-2 ${
        live ? 'border-violet-400/25 bg-violet-400/8' : 'border-amber-400/25 bg-amber-400/8'
      }`}
    >
      <div className="flex items-center justify-between text-[10px] uppercase tracking-widest font-bold">
        <span className="text-slate-400">
          Real-world state
          <span className="ml-1.5 text-slate-500 font-mono normal-case tracking-normal">{g.leagueLabel}</span>
        </span>
        <span className={live ? 'text-violet-300' : 'text-amber-300'}>{live ? 'live' : 'held back'}</span>
      </div>

      {/* Scoreboard first. It is the one thing here that is a fact rather than a model. */}
      <div className="mt-1 flex items-baseline gap-2 font-mono text-sm">
        <span className="text-slate-200 font-bold">
          {g.away.abbreviation} {g.away.score ?? '?'}
        </span>
        <span className="text-slate-600">·</span>
        <span className="text-slate-200 font-bold">
          {g.home.abbreviation} {g.home.score ?? '?'}
        </span>
        <span className="text-[10px] text-slate-500 normal-case">{g.statusDetail}</span>
      </div>

      <div className="mt-1.5 grid grid-cols-3 gap-x-3">
        <Stat
          label={`Model — ${g.home.abbreviation}`}
          value={`${fmt(e.homeWinProb * 100, 1)}%`}
        />
        <Stat
          label={`Implies (${e.side})`}
          value={`${fmt(e.prob * 100, 1)}%`}
          tone={live ? 'good' : 'warn'}
        />
        <Stat
          label="vs fair value"
          value={divergenceCents == null ? '—' : `${divergenceCents > 0 ? '+' : ''}${fmt(divergenceCents, 1)}¢`}
          tone={divergenceCents == null ? undefined : live ? (Math.abs(divergenceCents) >= 3 ? 'good' : undefined) : 'warn'}
        />
      </div>

      <div className={`mt-1.5 text-[10px] leading-relaxed ${live ? 'text-slate-400' : 'text-amber-200/85'}`}>
        {e.note}
      </div>

      <div className="mt-1 text-[10px] leading-snug text-slate-500">
        {g.shortName} · matched this outcome to the <span className="text-slate-400 font-semibold">{e.side}</span> side
        {e.matchedOn.length > 0 && <> on “{e.matchedOn.join('”, “')}”</>}
        {' · '}ESPN&apos;s win probability is a model, not the outcome
        {!live && <> · not fed to the signal, so eventDivergence reads no data above</>}
      </div>
    </div>
  )
}

export function SignalPanel({
  signal: ts,
  outcomeName,
  eventState,
}: {
  signal: TokenSignal | null
  outcomeName: string
  eventState?: EventProbability | MatchFailure | null
}) {
  // A failed pipeline is not a flat signal. Saying "FLAT" when the computation
  // never ran is the same class of error as reporting a cost for a size that
  // cannot fill.
  if (!ts) {
    return (
      <div className="rounded-2xl border border-white/10 bg-slate-950/50 p-4 space-y-3">
        <div>
          <div className="text-xs uppercase tracking-widest text-slate-400 font-bold">Signal — {outcomeName}</div>
          <div className="mt-2 text-sm text-slate-500">
            Pipeline did not run for this token. This is not a flat signal; nothing was measured.
          </div>
        </div>
        {/* The game is still worth showing. It is measured independently of the book,
            so a broken pipeline does not invalidate it. */}
        <EventStateBlock eventState={eventState} />
      </div>
    )
  }

  const s = ts.signal
  const dir = DIRECTION_STYLE[s.direction] ?? DIRECTION_STYLE.FLAT
  const ev = evaluationVerdict(ts.evaluation)

  // An armed streak proves the observer works — five consecutive in-window
  // observations is exactly what `streakable` is a prediction about, and a
  // measurement beats a prediction. So an observer complaint is only allowed to
  // speak when the streak is NOT armed, which is also the only case where it is
  // explaining a silence.
  const observerFaultMatters = ev.progressIsMeaningless && !ts.hysteresis.active
  const tradeable = ts.gates.pass && ts.hysteresis.active

  // Priority of what to shout. A blocked gate outranks a confirmed streak, and an
  // unconfirmed streak outranks a high score, because acting on either would lose
  // money in exactly the way the debounce and the gates exist to prevent.
  //
  // The observer sits above the gates, and the ordering is deliberate: a blocked
  // gate is a fact about the market that resolves itself when the market changes,
  // while a streak that cannot accumulate is a fault in the instrument that no
  // amount of waiting fixes. Reporting the market condition while the instrument is
  // broken is how 512 consecutive dead signals rendered as "WATCHING". Nothing is
  // hidden by this: the full gate checklist renders below either way.
  const headline = observerFaultMatters
    ? {
        label: ev.tone === 'unobserved' ? 'NOT EVALUATED' : 'CANNOT ARM',
        tone: ev.tone === 'unobserved' ? 'text-slate-300' : 'text-rose-300',
        detail: ev.line,
      }
    : !ts.gates.pass
      ? { label: 'BLOCKED', tone: 'text-rose-300', detail: `${ts.gates.blockedBy}: ${ts.gates.reason}` }
      : !ts.hysteresis.active
        ? { label: 'WATCHING', tone: 'text-amber-300', detail: ts.hysteresis.reason }
        : { label: `ACT — ${s.direction}`, tone: dir.text, detail: ts.hysteresis.reason }

  const edgeClearsCost =
    s.expectedEdgeCents > 0 && s.roundTripCostCents != null && s.expectedEdgeCents > s.roundTripCostCents

  return (
    <div className={`rounded-2xl border ${tradeable ? dir.border : 'border-white/10'} ${tradeable ? dir.bg : 'bg-slate-950/50'} p-4 space-y-3`}>
      {/* ── Verdict ───────────────────────────────────────────────────────── */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[10px] uppercase tracking-widest text-slate-500 font-bold">
            Signal — <span className="text-sky-300">{outcomeName}</span>
          </div>
          <div className={`mt-0.5 text-xl font-black tracking-tight ${headline.tone}`}>
            {ts.gates.pass && ts.hysteresis.active && <span className="mr-1">{dir.arrow}</span>}
            {headline.label}
          </div>
          <div className="mt-0.5 text-[11px] leading-snug text-slate-400">{headline.detail}</div>
        </div>

        <div className="shrink-0 text-right">
          <div className={`text-3xl font-black font-mono leading-none ${dir.text}`}>{fmt(s.score, 0)}</div>
          <div className="text-[9px] uppercase tracking-widest text-slate-500 mt-0.5">conviction</div>
          <div className="mt-1.5 flex flex-col items-end gap-1">
            <span className={`text-[9px] px-1.5 py-0.5 rounded-md border font-bold tracking-wider ${REGIME_STYLE[s.regime] ?? REGIME_STYLE.QUIET}`}>
              {s.regime}
            </span>
            {/* The fraction, and WHOSE direction it is.
                It used to read `progress · s.direction`, pairing the runner's streak
                with the direction computed here from the HTTP book — a consensus
                between two instruments that were never compared. When the observer
                says the fraction is a ceiling rather than progress, it is struck
                through: "0/5" that can never reach 5/5 is not a small number, it is
                not a number. */}
            <span
              className={`text-[9px] font-mono ${observerFaultMatters ? 'text-slate-600 line-through' : 'text-slate-500'}`}
              title={ev.line}
            >
              {ts.hysteresis.progress}
              {ts.evaluation.direction != null && <> · {ts.evaluation.direction}</>}
            </span>
          </div>
        </div>
      </div>

      {/* ── The observer ──────────────────────────────────────────────────────
          Directly under the verdict, because it is what decides whether the
          verdict's progress fraction is a reading or a ceiling. Above the
          UNCALIBRATED banner and the track record: those two are about whether the
          signal is any good, and this one is about whether it is running at all. */}
      <EvaluationBlock evaluation={ts.evaluation} />

      {/* ── Uncalibrated warning ──────────────────────────────────────────── */}
      {s.calibrationWarning && (
        <div className="rounded-lg border border-amber-400/25 bg-amber-400/8 px-2.5 py-2 text-[10px] leading-relaxed text-amber-200/90">
          <span className="font-bold mr-1">UNCALIBRATED —</span>
          {s.calibrationWarning}
        </div>
      )}

      {/* ── Track record ──────────────────────────────────────────────────────
          Directly under the UNCALIBRATED banner, because the banner is a claim
          about evidence and this is the evidence. Deliberately NOT scoped to the
          current token: calibration is a property of the signal, not of one
          market, and a per-market record would be underpowered on every market
          forever — which reads as "no edge" when it means "not enough data yet".
        */}
      <TrackRecordPanel />

      {/* ── Economics: the only test that decides whether the score is worth acting on ── */}
      <div className="rounded-lg border border-white/8 bg-black/25 px-3 py-2">
        <div className="flex items-center justify-between text-[10px] uppercase tracking-widest text-slate-500 font-bold mb-1.5">
          <span>Does the edge clear the cost</span>
          <span className={edgeClearsCost ? 'text-emerald-300' : 'text-rose-300'}>
            {edgeClearsCost ? 'YES' : 'NO'}
          </span>
        </div>
        <div className="flex items-baseline gap-2 font-mono text-sm">
          <span className={s.expectedEdgeCents > 0 ? 'text-emerald-300 font-bold' : 'text-slate-500 font-bold'}>
            {fmt(s.expectedEdgeCents, 2)}¢
          </span>
          <span className="text-slate-600 text-xs">edge</span>
          <span className="text-slate-600">−</span>
          <span className={s.roundTripCostCents == null ? 'text-rose-300 font-bold' : 'text-amber-300 font-bold'}>
            {s.roundTripCostCents == null ? 'unfillable' : `${fmt(s.roundTripCostCents, 2)}¢`}
          </span>
          <span className="text-slate-600 text-xs">round trip</span>
        </div>
        {s.tradeabilityReason && (
          <div className="mt-1 text-[10px] leading-snug text-amber-300/80">⚠ {s.tradeabilityReason}</div>
        )}
        <div className="mt-1 text-[10px] text-slate-500">
          {/* The haircut named as a haircut. `illiquidityPenalty` is the fraction of
              conviction GIVEN UP, so printing it after a "×" claimed the opposite. */}
          {s.illiquidityPenalty >= 1
            ? 'Illiquidity zeroes conviction here: the book cannot be round-tripped'
            : `Illiquidity haircut: ${fmt(s.illiquidityPenalty * 100, 0)}% of conviction given up`}
          {' · '}fair value {fmt(s.fairValue.fairValue, 4)} vs mid {fmt(s.fairValue.midpoint, 4)}
          {(s.fairValue.phantomBids > 0 || s.fairValue.phantomAsks > 0) && (
            <span className="text-amber-300/70">
              {' · '}{s.fairValue.phantomBids + s.fairValue.phantomAsks} phantom level(s) excluded
            </span>
          )}
        </div>
      </div>

      {/* ── The real world ────────────────────────────────────────────────────
           Placed above the terms deliberately: eventDivergence is the only term
           whose "no data" has an explanation worth reading, and it reads better
           after you already know whether a game was found. */}
      <EventStateBlock eventState={eventState} fairValue={s.fairValue.fairValue} />

      {/* ── Why: the term breakdown ───────────────────────────────────────── */}
      <div>
        <div className="flex items-baseline gap-2 mb-1">
          <span className="text-[10px] uppercase tracking-widest text-slate-500 font-bold">Terms</span>
          <span className="text-[10px] font-mono text-slate-500">
            {s.termsAvailable}/{s.terms.length} with data · {fmt(s.availableWeight * 100, 0)}% of weight
          </span>
        </div>
        <div className="divide-y divide-white/5">
          {s.terms.map((t) => (
            <TermRow key={t.name} term={t} />
          ))}
        </div>
        <div className="mt-1.5 text-[10px] font-mono text-slate-500">
          {convictionMath(s.raw, s.score, s.illiquidityPenalty)}
        </div>
      </div>

      {/* ── Risk gates: every one, not just the first failure ─────────────── */}
      <div>
        <div className="flex items-baseline gap-2 mb-0.5">
          <span className="text-[10px] uppercase tracking-widest text-slate-500 font-bold">Risk gates</span>
          <span className={`text-[10px] font-mono font-bold ${ts.gates.pass ? 'text-emerald-300' : 'text-rose-300'}`}>
            {ts.gates.gates.filter((g) => g.pass).length}/{ts.gates.gates.length} pass
          </span>
        </div>
        <div className="divide-y divide-white/5">
          {ts.gates.gates.map((g) => (
            <GateRow key={g.gate} gate={g.gate} pass={g.pass} reason={g.reason} />
          ))}
        </div>
      </div>

      {/* ── What the signal is standing on ────────────────────────────────── */}
      <div>
        <div className="text-[10px] uppercase tracking-widest text-slate-500 font-bold mb-1.5">Sample behind it</div>
        <div className="grid grid-cols-3 sm:grid-cols-4 gap-x-3 gap-y-2">
          <Stat label="Trades" value={String(s.tradeCount)} tone={s.tradeCount >= 30 ? 'good' : 'warn'} />
          <Stat label="Window notional" value={fmtUsd(s.windowNotionalUsd)} tone={s.windowNotionalUsd >= 10_000 ? 'good' : 'warn'} />
          <Stat label="Snapshots" value={String(s.snapshotCount)} tone={s.snapshotCount >= 3 ? 'good' : 'warn'} />
          <Stat label="Vol buckets" value={String(s.bucketCount)} tone={s.bucketCount >= 21 ? 'good' : 'warn'} />
          <Stat
            label="Trend window"
            value={fmtMs(s.trendWindowUsedMs)}
            tone={s.trendWindowWidened ? 'warn' : undefined}
          />
          <Stat label="Imbalance z" value={fmt(s.imbalanceZScore, 2)} />
          <Stat
            label="Book quiet for"
            value={fmtMs(ts.bookQuiescenceMs)}
          />
          <Stat label="New trades" value={String(ts.newTrades)} />
        </div>

        {s.trendWindowWidened && (
          <div className="mt-1.5 text-[10px] leading-snug text-amber-300/70">
            Trend window widened to {fmtMs(s.trendWindowUsedMs)} to hold enough snapshots — a slower
            claim than the 30s default, reported rather than silently substituted.
          </div>
        )}

        {/* Dedupe disclosure. This is the fix for "8 whale orders" on 4 trades. */}
        <div className="mt-1.5 text-[10px] leading-snug text-slate-500">
          Tape: {ts.dedupe.received} rows received
          {ts.dedupe.collapsed > 0 && (
            <span className="text-slate-400">
              {' '}· {ts.dedupe.collapsed} collapsed as the other side of a match already counted
            </span>
          )}
          {ts.dedupe.ambiguousDirection > 0 && (
            <span className="text-amber-300/70">
              {' '}· {ts.dedupe.ambiguousDirection} with unknowable direction (maker and taker rows disagreed)
            </span>
          )}
          {ts.snapshotWritten && <span className="text-slate-600"> · snapshot stored</span>}
        </div>

        {s.recentSweep && (
          <div className="mt-1.5 rounded-lg border border-violet-400/25 bg-violet-400/8 px-2.5 py-1.5 text-[10px] leading-snug text-violet-200/90">
            <span className="font-bold">SWEEP</span> — {s.recentSweep.levelsWalked} level(s) taken{' '}
            {s.recentSweep.side === 'BUY' ? 'from the ask' : 'from the bid'} for{' '}
            {fmtUsd(s.recentSweep.notional)}, {fmt(s.recentSweep.priceImpactPercent, 2)}% impact. This is
            what puts the market in the EVENT regime.
          </div>
        )}
      </div>
    </div>
  )
}

export default SignalPanel
