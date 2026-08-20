import { describe, expect, it } from 'vitest'

import { evaluationVerdict } from './SignalPanel'
import type { EvaluationStatus } from '../signal-pipeline'

// ============================================================================
// THE RULE: the four reasons for "0/5" must never render alike
// ============================================================================
// Across 512 stored signal rows the composite armed zero times, and the page said
// "WATCHING · 0/5" for all of them. That single rendering was covering four
// different situations:
//
//   1. the score is genuinely weak        working as designed — keep watching
//   2. nothing is observing this token    the reading shown is stale
//   3. observations are too far apart     0/5 is the CEILING, not the progress
//   4. the book is desynced               nothing scoreable arrived at all
//
// Only (1) is not a fault, and (3) is the one that actually hid the bug: at a 21s
// median gap against a 10s streak window, ~60% of observations RESET the streak, so
// five consecutive ones was roughly a 2% event. Every test below exists to stop two
// of these four from collapsing back into one branch during a later cleanup.

const WINDOW = 10_000

function ev(over: Partial<EvaluationStatus> = {}): EvaluationStatus {
  return {
    by: 'runner',
    ageMs: 400,
    score: 48.2,
    direction: 'BUY',
    observations: 30,
    streakable: true,
    p90GapMs: 1_100,
    streakWindowMs: WINDOW,
    reason: null,
    ...over,
  }
}

describe('evaluationVerdict', () => {
  // ── (1) vs (2): a weak score against nobody counting ──────────────────────

  it('reports a healthy fast observer as evaluating, with the cadence it measured', () => {
    const v = evaluationVerdict(ev())
    expect(v.tone).toBe('healthy')
    expect(v.label).toBe('evaluating')
    expect(v.progressIsMeaningless).toBe(false)
    // The number, not just the verdict. A verdict with no measurement behind it is
    // how the original bug stayed invisible for 512 signals.
    expect(v.line).toMatch(/1\.1s/)
    expect(v.line).toMatch(/10s/)
  })

  it('reports an unobserved token as unobserved, carrying the runner’s own reason', () => {
    const v = evaluationVerdict(ev({
      by: 'none',
      ageMs: null,
      score: null,
      direction: null,
      observations: 0,
      streakable: null,
      p90GapMs: null,
      reason: 'signal runner is not running',
    }))
    expect(v.tone).toBe('unobserved')
    expect(v.label).toBe('not evaluated')
    expect(v.line).toBe('signal runner is not running')
    // The fraction accompanying this is `0/0`, and it is not progress toward
    // anything — the panel strikes it through on the strength of this flag.
    expect(v.progressIsMeaningless).toBe(true)
  })

  it('does not report an unobserved token as merely slow', () => {
    // Both have no cadence measurement. The verdicts must not converge: one is
    // fixed by waiting, the other by starting the runner.
    const unobserved = evaluationVerdict(ev({ by: 'none', streakable: null, p90GapMs: null }))
    const startingUp = evaluationVerdict(ev({ observations: 1, streakable: null, p90GapMs: null }))
    expect(unobserved.tone).not.toBe(startingUp.tone)
    expect(unobserved.label).not.toBe(startingUp.label)
  })

  // ── (3): the branch the bug lived in ──────────────────────────────────────

  it('names a cadence too slow to arm, and prints the measurement against the window', () => {
    // The gap actually measured on the request path: 21.1s median, 355s p90.
    const v = evaluationVerdict(ev({ streakable: false, p90GapMs: 355_000, observations: 512 }))
    expect(v.tone).toBe('too-slow')
    expect(v.label).toBe('cannot arm')
    expect(v.progressIsMeaningless).toBe(true)
    // Both halves of the comparison, so the reader can see 5.9m against 10s rather
    // than being told a conclusion.
    expect(v.line).toMatch(/5\.9m/)
    expect(v.line).toMatch(/10s/)
    expect(v.line).toMatch(/reset the streak/)
    expect(v.line).toMatch(/ceiling/)
  })

  it('separates a slow observer from a healthy one at the window boundary', () => {
    // `streakable` is the runner's own comparison of p90 against the window; the
    // verdict must follow it rather than re-deriving the threshold and drifting.
    const inside = evaluationVerdict(ev({ streakable: true, p90GapMs: 9_800 }))
    const outside = evaluationVerdict(ev({ streakable: false, p90GapMs: 10_200 }))
    expect(inside.progressIsMeaningless).toBe(false)
    expect(outside.progressIsMeaningless).toBe(true)
    expect(inside.tone).toBe('healthy')
    expect(outside.tone).toBe('too-slow')
  })

  // ── (4): a reading that is real but frozen ────────────────────────────────

  it('labels a stalled observer as stalled and ages the reading it is still showing', () => {
    const v = evaluationVerdict(ev({
      reason: 'no synced book — desynced, or no snapshot received yet',
      ageMs: 47_000,
    }))
    expect(v.tone).toBe('blind')
    expect(v.label).toBe('stalled')
    expect(v.line).toMatch(/no synced book/)
    // The age is the point. A frozen reading with no timestamp on it is worse than
    // no reading, because it looks current.
    expect(v.line).toMatch(/47\.0s old/)
    // NOT meaningless: the fraction below is a real streak, it just is not moving.
    // Striking it through would claim nothing ever counted, which is false.
    expect(v.progressIsMeaningless).toBe(false)
  })

  it('prefers the stall over the cadence when the feed is both slow and blind', () => {
    // A desynced feed produces long gaps as a CONSEQUENCE, so reporting "cannot arm"
    // here would name the symptom and bury the cause.
    const v = evaluationVerdict(ev({ reason: 'feed disconnected', streakable: false, p90GapMs: 90_000 }))
    expect(v.tone).toBe('blind')
    expect(v.line).toMatch(/feed disconnected/)
  })

  // ── the whole point, asserted directly ────────────────────────────────────

  it('gives all four situations a distinct tone and label', () => {
    const verdicts = [
      evaluationVerdict(ev()),
      evaluationVerdict(ev({ by: 'none', reason: 'no observation for this token yet' })),
      evaluationVerdict(ev({ streakable: false, p90GapMs: 355_000 })),
      evaluationVerdict(ev({ reason: 'no synced book — desynced, or no snapshot received yet' })),
    ]
    expect(new Set(verdicts.map((v) => v.tone)).size).toBe(4)
    expect(new Set(verdicts.map((v) => v.label)).size).toBe(4)
    // And none of them is empty prose. "cannot arm" with no explanation is the same
    // dead end as "0/5" with no explanation.
    for (const v of verdicts) expect(v.line.length).toBeGreaterThan(20)
  })
})
