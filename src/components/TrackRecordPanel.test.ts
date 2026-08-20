import { describe, expect, it } from 'vitest'

import { recordingVerdict } from './TrackRecordPanel'
import type { RecorderStatus } from '../book-recorder'

// ============================================================================
// THE RULE: "can never be graded" and "not graded yet" must never render alike
// ============================================================================
// Both show zero scored episodes. One is a recording fault that no amount of
// waiting fixes; the other fixes itself in two minutes. The original bug survived
// precisely because the page reported them as the same number, so collapsing these
// branches back together during a later cleanup would reintroduce it.
//
// Only `overall` and the token `bySource`/`desyncs` fields are read by the verdict,
// so the fixtures build those and leave the rest of the status shape minimal.

const TOL = 20_000

function status(over: Partial<RecorderStatus> = {}): RecorderStatus {
  return {
    running: true,
    connected: true,
    leases: 2,
    tokens: [],
    overall: {
      tokens: 2,
      written: 100,
      failed: 0,
      medianOfMediansMs: 1_000,
      scoreableTokens: 2,
      measuredTokens: 2,
      worstP90Ms: 1_300,
    },
    ...over,
  } as RecorderStatus
}

describe('recordingVerdict', () => {
  it('separates an idle recorder from a broken one', () => {
    const v = recordingVerdict(status({ leases: 0 }), TOL)
    expect(v.tone).toBe('idle')
    expect(v.line).toMatch(/not recording/i)
    // The distinction that matters: history exists, it just is not growing.
    expect(v.detail).toMatch(/history/i)
  })

  // The state actually observed after the last lease lapses: the feed drops its
  // socket at refcount zero, so `connected` goes false as a CONSEQUENCE of being
  // idle. Checking leases first is what stops a normal wind-down from rendering as
  // "FEED DOWN" — an alarm for the one case that is not a fault.
  it('reads a socket closed by the last lease lapsing as idle, not as a fault', () => {
    const v = recordingVerdict(
      status({ leases: 0, connected: false, running: false, overall: { ...status().overall, tokens: 0, written: 0, medianOfMediansMs: null, scoreableTokens: 0, measuredTokens: 0, worstP90Ms: null } }),
      TOL
    )
    expect(v.tone).toBe('idle')
    expect(v.line).toMatch(/not recording/i)
    expect(v.line).not.toMatch(/feed down/i)
  })

  it('calls a disconnected feed a fault even while leases are held', () => {
    const v = recordingVerdict(status({ connected: false }), TOL)
    expect(v.tone).toBe('warn')
    expect(v.line).toMatch(/feed down/i)
    // Says the gap will not be backfilled, which is the operationally load-bearing
    // half — a reconnect looks like a fix and is not one.
    expect(v.detail).toMatch(/resumes from a fresh snapshot|gap/i)
  })

  it('does not claim a cadence it has not measured', () => {
    const v = recordingVerdict(
      status({ overall: { ...status().overall, measuredTokens: 0, scoreableTokens: 0, worstP90Ms: null } }),
      TOL
    )
    // Not 'warn'. One row is an unmeasured cadence, not a failing one.
    expect(v.tone).toBe('idle')
    expect(v.line).toMatch(/not measured yet/i)
  })

  // THE REGRESSION GUARD. 21s p90 against a 20s tolerance is the original bug's
  // exact signature, and it has to read as a fault rather than as patience.
  it('flags a p90 outside tolerance as unpairable, not slow', () => {
    const v = recordingVerdict(
      status({
        overall: { ...status().overall, scoreableTokens: 1, measuredTokens: 2, worstP90Ms: 21_000 },
      }),
      TOL
    )
    expect(v.tone).toBe('warn')
    expect(v.line).toContain('21s')
    expect(v.line).toContain('20s')
    expect(v.detail).toMatch(/cannot be graded however long you wait/i)
    // The word that stops it being read as a slow signal.
    expect(v.detail).toMatch(/recording fault/i)
  })

  it('passes a dense cadence and says the unscored episodes are merely young', () => {
    const v = recordingVerdict(status(), TOL)
    expect(v.tone).toBe('ok')
    expect(v.line).toMatch(/2\/2 tokens/)
    expect(v.detail).toMatch(/young, not unpairable/i)
  })

  // A tolerance is not universally satisfiable: the same 1.3s p90 passes at 20s and
  // fails at 1s. The verdict must be relative to the tolerance it was handed, or it
  // is answering a question nobody asked.
  it('is relative to the tolerance it is given, not a fixed threshold', () => {
    const s = status()
    expect(recordingVerdict(s, 20_000).tone).toBe('ok')
    expect(
      recordingVerdict(status({ overall: { ...s.overall, scoreableTokens: 0, measuredTokens: 2 } }), 1_000).tone
    ).toBe('warn')
  })

  it('reports a missing status without inventing a healthy one', () => {
    const v = recordingVerdict(undefined, TOL)
    // Must not be 'ok'. An absent field is unknown, and drawing it green is how a
    // silently-removed readout starts looking like a passing one.
    expect(v.tone).toBe('idle')
  })
})
