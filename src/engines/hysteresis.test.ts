import { describe, expect, it } from 'vitest'

import { HysteresisTracker } from './hysteresis'

const CFG = { enterScore: 70, exitScore: 55, consecutiveRequired: 5, maxGapMs: 10_000 }

/** Feed n observations 1s apart, returning the final state. */
function feed(
  t: HysteresisTracker,
  key: string,
  obs: { dir: 'BUY' | 'SELL' | 'FLAT'; score: number }[],
  startTs = 1_000_000,
  stepMs = 1_000,
) {
  let state = t.update(key, obs[0].dir, obs[0].score, startTs)
  for (let i = 1; i < obs.length; i++) {
    state = t.update(key, obs[i].dir, obs[i].score, startTs + i * stepMs)
  }
  return state
}

const rep = (n: number, dir: 'BUY' | 'SELL' | 'FLAT', score: number) =>
  Array.from({ length: n }, () => ({ dir, score }))

/**
 * Sequential feeder: advances the clock by one step per observation, so a streak
 * is genuinely consecutive. Jumping the clock trips the staleness reset, which is
 * correct behaviour and tested separately below.
 */
function mkFeeder(t: HysteresisTracker, key: string, startTs = 1_000_000, stepMs = 1_000) {
  let ts = startTs - stepMs
  return (dir: 'BUY' | 'SELL' | 'FLAT', score: number) => {
    ts += stepMs
    return t.update(key, dir, score, ts)
  }
}

describe('construction', () => {
  it('rejects a config where exit >= enter, which is the flicker it prevents', () => {
    expect(() => new HysteresisTracker({ enterScore: 70, exitScore: 70 })).toThrow(/exitScore < enterScore/)
    expect(() => new HysteresisTracker({ enterScore: 60, exitScore: 70 })).toThrow()
  })
})

describe('debounce — N consecutive observations', () => {
  it('does not activate before the quorum is reached', () => {
    const t = new HysteresisTracker(CFG)
    const s = feed(t, 'k', rep(4, 'BUY', 80))
    expect(s.active).toBe(false)
    expect(s.consecutive).toBe(4)
    expect(s.progress).toBe('4/5')
    expect(s.transition).toBe('accumulating')
  })

  it('activates exactly on the Nth consecutive observation', () => {
    const t = new HysteresisTracker(CFG)
    const s = feed(t, 'k', rep(5, 'BUY', 80))
    expect(s.active).toBe(true)
    expect(s.transition).toBe('activated')
    expect(s.direction).toBe('BUY')
    expect(s.activeSince).toBe(1_000_000 + 4 * 1_000)
  })

  it('restarts the count when direction changes mid-streak', () => {
    const t = new HysteresisTracker(CFG)
    const s = feed(t, 'k', [
      ...rep(4, 'BUY', 80),
      { dir: 'SELL', score: 80 },
    ])
    expect(s.active).toBe(false)
    expect(s.direction).toBe('SELL')
    expect(s.consecutive).toBe(1)
  })

  it('resets the count when a score dips below the enter threshold', () => {
    const t = new HysteresisTracker(CFG)
    const s = feed(t, 'k', [
      ...rep(4, 'BUY', 80),
      { dir: 'BUY', score: 69 }, // one point short
      { dir: 'BUY', score: 80 },
    ])
    expect(s.active).toBe(false)
    expect(s.consecutive).toBe(1)
  })

  it('never accumulates on FLAT', () => {
    const t = new HysteresisTracker(CFG)
    const s = feed(t, 'k', rep(10, 'FLAT', 99))
    expect(s.active).toBe(false)
    expect(s.consecutive).toBe(0)
  })
})

describe('hysteresis — the dead band between 70 and 55', () => {
  it('holds an active signal in the dead band instead of flickering', () => {
    const t = new HysteresisTracker(CFG)
    const next = mkFeeder(t, 'k')
    for (let i = 0; i < 5; i++) next('BUY', 80)
    // Scores that would fail the ENTER test but sit above EXIT.
    for (const score of [69, 62, 58, 56, 65, 68]) {
      const s = next('BUY', score)
      expect(s.active).toBe(true)
      expect(s.transition).toBe('held')
    }
  })

  it('deactivates only when the score falls all the way to the exit level', () => {
    const t = new HysteresisTracker(CFG)
    const next = mkFeeder(t, 'k')
    for (let i = 0; i < 5; i++) next('BUY', 80)
    const s = next('BUY', 54.9)
    expect(s.active).toBe(false)
    expect(s.transition).toBe('deactivated')
    expect(s.reason).toMatch(/below exit 55/)
  })

  it('requires a fresh full quorum to reactivate after deactivating', () => {
    const t = new HysteresisTracker(CFG)
    const next = mkFeeder(t, 'k')
    for (let i = 0; i < 5; i++) next('BUY', 80)
    next('BUY', 40)
    let s = t.peek('k')!
    for (let i = 0; i < 4; i++) s = next('BUY', 80)
    expect(s.active).toBe(false)
    expect(s.consecutive).toBe(4)
  })

  it('deactivates immediately on a direction flip, without waiting for the exit level', () => {
    const t = new HysteresisTracker(CFG)
    const next = mkFeeder(t, 'k')
    for (let i = 0; i < 5; i++) next('BUY', 80)
    const s = next('SELL', 95)
    expect(s.active).toBe(false)
    expect(s.transition).toBe('flipped')
  })

  it('would have flickered without the dead band', () => {
    // Same score path under single-threshold logic: 6 state changes.
    const path = [80, 69, 80, 68, 80, 66, 80]
    const naive = path.map((s) => s >= 70)
    let flips = 0
    for (let i = 1; i < naive.length; i++) if (naive[i] !== naive[i - 1]) flips++
    expect(flips).toBe(6)

    // With hysteresis: activates once, then holds across the entire path.
    const t = new HysteresisTracker(CFG)
    const next = mkFeeder(t, 'k')
    for (let i = 0; i < 5; i++) next('BUY', 80)
    let transitions = 0
    for (const score of path) {
      if (next('BUY', score).transition !== 'held') transitions++
    }
    expect(transitions).toBe(0)
  })
})

describe('staleness reset', () => {
  it('breaks a streak when observations are not actually consecutive', () => {
    const t = new HysteresisTracker(CFG)
    feed(t, 'k', rep(4, 'BUY', 80))
    // 60s later — these are not five consecutive snapshots of one move.
    const s = t.update('k', 'BUY', 80, 1_000_000 + 4_000 + 60_000)
    expect(s.transition).toBe('reset')
    expect(s.consecutive).toBe(0)
    expect(s.reason).toMatch(/gap between observations/)
  })

  it('deactivates a live signal when the feed goes quiet', () => {
    const t = new HysteresisTracker(CFG)
    feed(t, 'k', rep(5, 'BUY', 80))
    const s = t.update('k', 'BUY', 80, 1_000_000 + 4_000 + 30_000)
    expect(s.active).toBe(false)
    expect(s.transition).toBe('reset')
  })
})

describe('isolation between markets', () => {
  it('tracks each token independently', () => {
    const t = new HysteresisTracker(CFG)
    feed(t, 'tokA', rep(5, 'BUY', 80))
    feed(t, 'tokB', rep(2, 'SELL', 80))
    expect(t.peek('tokA')!.active).toBe(true)
    expect(t.peek('tokB')!.active).toBe(false)
    expect(t.peek('tokB')!.direction).toBe('SELL')
    expect(t.peek('never-seen')).toBeNull()
  })

  it('clears state on reset', () => {
    const t = new HysteresisTracker(CFG)
    feed(t, 'k', rep(5, 'BUY', 80))
    t.reset('k')
    expect(t.peek('k')).toBeNull()
  })
})
