// ============================================================================
// HYSTERESIS + DEBOUNCE — stops a signal from flickering
// ============================================================================
// A raw score crossing a single threshold produces a signal that fires, unfires
// and refires as the score jitters around the line. At a 1-second cadence that is
// dozens of contradictory alerts a minute, and if it were wired to execution it
// would be dozens of round trips paying spread every time.
//
// Two independent mechanisms, both required:
//
//   HYSTERESIS  Separate enter and exit thresholds (default enter 70, exit 55).
//               Once active, a signal stays active until the score falls all the
//               way to the exit level — the 15-point dead band is what kills the
//               flicker.
//   DEBOUNCE    A signal must hold its direction for N consecutive observations
//               (default 5) before it activates at all.
//
// Plus a staleness reset: "5 consecutive snapshots" is only meaningful if they
// are actually consecutive. If the gap between observations exceeds `maxGapMs`
// the streak resets, so a signal cannot accumulate a quorum from five samples
// scattered across an hour.
//
// Pure and synchronous — state lives in a plain Map, so this is trivially
// testable without a database or a clock.

export type SignalDirection = 'BUY' | 'SELL' | 'FLAT'

export interface HysteresisConfig {
  /** Score at or above which a streak starts accumulating. */
  enterScore: number
  /** Score below which an ACTIVE signal deactivates. */
  exitScore: number
  /** Consecutive same-direction observations required to activate. */
  consecutiveRequired: number
  /** Gap between observations that breaks a streak. */
  maxGapMs: number
}

export const DEFAULT_HYSTERESIS: HysteresisConfig = {
  enterScore: Number(process.env.SIGNAL_ENTER_SCORE ?? 70),
  exitScore: Number(process.env.SIGNAL_EXIT_SCORE ?? 55),
  consecutiveRequired: Number(process.env.SIGNAL_CONSECUTIVE ?? 5),
  maxGapMs: Number(process.env.SIGNAL_MAX_GAP_MS ?? 10_000),
}

export interface HysteresisState {
  /** Direction the streak is accumulating for. */
  direction: SignalDirection
  /** Observations held in the current direction. */
  consecutive: number
  /** Whether the signal is currently live. */
  active: boolean
  /** When it went active, ms. Null while inactive. */
  activeSince: number | null
  /** Progress string for the UI, e.g. "3/5". */
  progress: string
  /** What just happened, for logging and the panel. */
  transition: 'none' | 'accumulating' | 'activated' | 'held' | 'deactivated' | 'reset' | 'flipped'
  /** Human-readable explanation of the transition. */
  reason: string
}

interface Entry {
  direction: SignalDirection
  consecutive: number
  active: boolean
  activeSince: number | null
  lastTs: number
}

export class HysteresisTracker {
  private readonly cfg: HysteresisConfig
  private readonly entries = new Map<string, Entry>()

  constructor(cfg: Partial<HysteresisConfig> = {}) {
    this.cfg = { ...DEFAULT_HYSTERESIS, ...cfg }
    if (this.cfg.exitScore >= this.cfg.enterScore) {
      throw new Error(
        `hysteresis needs exitScore < enterScore (got exit=${this.cfg.exitScore}, enter=${this.cfg.enterScore}); ` +
        'equal thresholds are exactly the flicker this class exists to prevent',
      )
    }
  }

  get config(): HysteresisConfig {
    return this.cfg
  }

  peek(key: string): HysteresisState | null {
    const e = this.entries.get(key)
    if (!e) return null
    return this.toState(e, 'none', 'no new observation')
  }

  reset(key: string): void {
    this.entries.delete(key)
  }

  /**
   * Feed one observation and get the resulting state.
   *
   * `score` is unsigned strength (0-100); `direction` carries the sign. A FLAT
   * direction or a sub-exit score both break the streak.
   */
  update(key: string, direction: SignalDirection, score: number, ts: number): HysteresisState {
    const { enterScore, exitScore, consecutiveRequired, maxGapMs } = this.cfg
    const prev = this.entries.get(key)

    // A streak requires genuinely consecutive observations.
    if (prev && ts - prev.lastTs > maxGapMs) {
      const gapS = ((ts - prev.lastTs) / 1000).toFixed(1)
      const fresh: Entry = { direction: 'FLAT', consecutive: 0, active: false, activeSince: null, lastTs: ts }
      this.entries.set(key, fresh)
      return this.toState(fresh, 'reset', `${gapS}s gap between observations broke the streak`)
    }

    const e: Entry = prev
      ? { ...prev, lastTs: ts }
      : { direction: 'FLAT', consecutive: 0, active: false, activeSince: null, lastTs: ts }

    // --- Already active: only exit thresholds and direction flips matter. ---
    if (e.active) {
      if (direction !== e.direction || direction === 'FLAT') {
        const next: Entry = { direction: 'FLAT', consecutive: 0, active: false, activeSince: null, lastTs: ts }
        this.entries.set(key, next)
        return this.toState(next, 'flipped',
          `direction flipped from ${e.direction} to ${direction} — deactivated`)
      }
      if (score < exitScore) {
        const next: Entry = { direction: 'FLAT', consecutive: 0, active: false, activeSince: null, lastTs: ts }
        this.entries.set(key, next)
        return this.toState(next, 'deactivated',
          `score ${score.toFixed(1)} fell below exit ${exitScore}`)
      }
      this.entries.set(key, e)
      return this.toState(e, 'held',
        `${e.direction} held, score ${score.toFixed(1)} still above exit ${exitScore}`)
    }

    // --- Not active: accumulate toward the enter threshold. ---
    if (direction === 'FLAT' || score < enterScore) {
      const next: Entry = { ...e, direction: 'FLAT', consecutive: 0 }
      this.entries.set(key, next)
      return this.toState(next, 'none',
        direction === 'FLAT'
          ? 'no directional signal'
          : `score ${score.toFixed(1)} below enter ${enterScore}`)
    }

    const sameDirection = e.direction === direction
    const consecutive = sameDirection ? e.consecutive + 1 : 1
    const active = consecutive >= consecutiveRequired
    const next: Entry = {
      direction,
      consecutive,
      active,
      activeSince: active ? ts : null,
      lastTs: ts,
    }
    this.entries.set(key, next)

    if (active) {
      return this.toState(next, 'activated',
        `${direction} confirmed by ${consecutive} consecutive observations at score >= ${enterScore}`)
    }
    return this.toState(next, 'accumulating',
      `${direction} building: ${consecutive}/${consecutiveRequired} consecutive`)
  }

  private toState(e: Entry, transition: HysteresisState['transition'], reason: string): HysteresisState {
    return {
      direction: e.direction,
      consecutive: e.consecutive,
      active: e.active,
      activeSince: e.activeSince,
      progress: `${Math.min(e.consecutive, this.cfg.consecutiveRequired)}/${this.cfg.consecutiveRequired}`,
      transition,
      reason,
    }
  }
}

/** Process-wide tracker so every request path shares one streak per token. */
let shared: HysteresisTracker | null = null

export function getHysteresisTracker(): HysteresisTracker {
  if (!shared) shared = new HysteresisTracker()
  return shared
}
