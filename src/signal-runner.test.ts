import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'polymarket-runner-'))
process.env.SIGNAL_DB_DIR = TMP
process.env.SIGNAL_DB_PATH = path.join(TMP, 'runner.db')

// ============================================================================
// Thresholds lowered FOR THE TEST, and only for the test
// ============================================================================
// The production enter threshold is 70 and the flow score has never been observed
// above 67.6 — a separate, still-open problem, and one that must NOT be fixed by
// lowering the number. It is lowered here because what is under test is the CLOCK:
// whether five observations one second apart accumulate into a streak and whether
// twenty-one seconds apart cannot. Leaving 70 in place would mean every test below
// asserted "0/5" and passed identically whether the runner worked or not — which is
// exactly the failure mode the runner exists to fix, reproduced in the test suite.
//
// The synthetic book and trades here score 48.0. Enter 20 / exit 10 sits inside
// that, so both the accumulating path and the deactivating path are reachable.
process.env.SIGNAL_ENTER_SCORE = '20'
process.env.SIGNAL_EXIT_SCORE = '10'

const runnerMod = await import('./signal-runner')
const store = await import('./store/db')
const { DEFAULT_HYSTERESIS, getHysteresisTracker } = await import('./engines/hysteresis')
const { TRACK_RECORD_DEFAULTS } = await import('./track-record')
import type { BookReading } from './clob-ws'
import type { RunnerSource, TransitionEvent } from './signal-runner'
import type { OrderBook } from './types'

afterAll(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* temp dir */ }
})

// Anchored to the real clock. `getTrades` and `getTradeStats` filter on
// `ts >= Date.now() - lookback`, so a fixed epoch constant would write trades the
// store then declines to read back and every score below would be 0 for a reason
// that has nothing to do with the runner.
const NOW = Date.now()

// ============================================================================
// A fake source, because the rule worth testing is what the runner REFUSES
// ============================================================================
// Same reasoning as `FakeFeed` in book-recorder.test.ts. Rule 2 — a desynced book
// produces no evaluation, no streak advance and no stored row — can only be
// reproduced against the real feed by causing a real disconnect at a real moment,
// so it would go untested and rest on the code looking correct.

class FakeSource implements RunnerSource {
  connected = true
  private readonly leased = new Set<string>()
  private readonly books = new Map<string, BookReading>()

  lease(...tokenIds: string[]): this {
    for (const t of tokenIds) this.leased.add(t)
    return this
  }

  lapse(...tokenIds: string[]): void {
    for (const t of tokenIds) this.leased.delete(t)
  }

  /** A synced book the runner is allowed to score. */
  setLive(tokenId: string, bid = 0.40, ask = 0.42): this {
    this.books.set(tokenId, reading(tokenId, bid, ask))
    return this
  }

  /**
   * A synced book on a socket that has gone quiet — the state the 35s watchdog is
   * about to tear down. Distinct from `setLive`: there the token is quiet and the
   * socket is alive, here the socket itself is the thing that has stopped talking.
   */
  setFeedSilent(tokenId: string, feedAgeMs: number, bid = 0.40, ask = 0.42): this {
    this.books.set(tokenId, reading(tokenId, bid, ask, { feedAgeMs }))
    return this
  }

  /**
   * Whatever the recorder refuses to store. `getBook` returning null is how the
   * real feed reports a desync, an empty book, and a token it has not snapshotted
   * yet — all three mean the same thing here.
   */
  setUnsynced(tokenId: string): this {
    this.books.delete(tokenId)
    return this
  }

  leasedTokens(): string[] { return [...this.leased] }
  getBook(tokenId: string): BookReading | null { return this.books.get(tokenId) ?? null }
}

function book(tokenId: string, bid: number, ask: number): OrderBook {
  return {
    tokenId,
    // Above the $25 phantom floor, so the levels survive `filterPhantomLevels` and
    // the round-trip cost is a real number rather than "not tradeable".
    bids: [{ price: bid, size: 5_000 }, { price: bid - 0.01, size: 8_000 }],
    asks: [{ price: ask, size: 5_000 }, { price: ask + 0.01, size: 8_000 }],
    timestamp: NOW,
  }
}

function reading(
  tokenId: string,
  bid: number,
  ask: number,
  age: { ageMs?: number; feedAgeMs?: number } = {},
): BookReading {
  return {
    book: book(tokenId, bid, ask),
    // Two ages, and the default is the interesting case rather than the easy one:
    // a book that has not moved in 40s on a socket that answered a ping 300ms ago.
    // That is a calm market, not a stale copy, and it is what most tokens on most
    // events look like most of the time — `ageMs: 0` would have made every test
    // below agree with a gate that was reading the wrong number.
    ageMs: age.ageMs ?? 40_000,
    quiescenceMs: age.ageMs ?? 40_000,
    feedAgeMs: age.feedAgeMs ?? 300,
    hash: null,
    tickSize: 0.001,
    lastTradePrice: null,
    deltasApplied: 0,
  }
}

/**
 * Give a token a one-sided tape so `flowDelta` is available and directional.
 *
 * All BUY, so `computeFlowImbalance` returns exactly +1: it is a ratio of signed to
 * total weighted notional, so the exponential decay cancels and the value does not
 * drift as the ticks advance. That stability is load-bearing for the persistence
 * tests below — a score that wandered would write rows the persist rule is not
 * being credited for.
 */
function seedBuyTape(tokenId: string, n = 12): void {
  store.recordTrades(
    Array.from({ length: n }, (_, i) => ({
      hashId: `${tokenId}-h${i}`,
      tokenId,
      ts: NOW - 5_000 - i * 1_000,
      side: 'BUY',
      price: 0.41,
      size: 500,
      wallet: `0xw${i}`,
    })),
  )
}

/** Reasons rows were kept, oldest first — the `kept` field rule 3 writes. */
function keptReasons(tokenId: string): string[] {
  return store.getRecentSignals(200, tokenId)
    .slice()
    .sort((a, b) => a.ts - b.ts)
    .map((r) => String(JSON.parse(r.gatesJson).kept))
}

function rowTimes(tokenId: string): number[] {
  return store.getRecentSignals(200, tokenId).map((r) => r.ts).sort((a, b) => a - b)
}

// ============================================================================
// RULE 2 — evaluation follows recording
// ============================================================================

describe('SignalRunner refusals', () => {
  // THE RULE. A book the recorder would not store is a book this must not score.
  // Scoring it produces a signal that can never be graded — it would sit in the
  // track record as "no history" forever, indistinguishable from a pairing failure.
  it('produces no observation, no streak and no row for an unsynced book', () => {
    const src = new FakeSource().lease('r-desync').setUnsynced('r-desync')
    const r = new runnerMod.SignalRunner(src)

    r.tickNow(NOW)
    r.tickNow(NOW + 1_000)
    r.tickNow(NOW + 2_000)

    expect(r.peek('r-desync')).toBeNull()
    const st = r.tokenStatus('r-desync', NOW + 2_000)!
    expect(st.observations).toBe(0)
    expect(st.skipped).toBe(3)
    expect(st.lastSkipReason).toMatch(/no synced book/)
    // Not advanced, not reset-to-zero: never touched. A streak that had ticked over
    // during a desync would span a hole in the series.
    expect(getHysteresisTracker().peek('r-desync')).toBeNull()
    expect(store.getRecentSignals(10, 'r-desync')).toHaveLength(0)
  })

  // A dead socket and a market nobody has quoted yet are both "no book", and the
  // difference is the whole content of the message the panel shows.
  it('blames the feed when the feed is down, not the book', () => {
    const src = new FakeSource().lease('r-down').setUnsynced('r-down')
    src.connected = false
    const r = new runnerMod.SignalRunner(src)
    r.tickNow(NOW)
    expect(r.tokenStatus('r-down', NOW)!.lastSkipReason).toBe('feed disconnected')
  })

  it('reports nothing at all for a token it has never seen', () => {
    const r = new runnerMod.SignalRunner(new FakeSource())
    expect(r.tokenStatus('r-never')).toBeNull()
    expect(r.peek('r-never')).toBeNull()
    expect(r.status(NOW).overall.breakRate).toBeNull()
  })
})

// ============================================================================
// The cadence — the bug this module exists to close
// ============================================================================

describe('SignalRunner cadence', () => {
  it('accumulates a streak and activates at a 1s cadence', () => {
    const tok = 'r-arm'
    seedBuyTape(tok)
    const src = new FakeSource().lease(tok).setLive(tok)
    const r = new runnerMod.SignalRunner(src)

    for (let i = 1; i <= 5; i++) r.tickNow(NOW + i * 1_000)

    const ev = r.peek(tok)!
    expect(ev.signal.direction).toBe('BUY')
    expect(ev.signal.score).toBeGreaterThan(DEFAULT_HYSTERESIS.enterScore)
    expect(ev.hysteresis.progress).toBe(`5/${DEFAULT_HYSTERESIS.consecutiveRequired}`)
    expect(ev.hysteresis.active).toBe(true)
    expect(ev.hysteresis.transition).toBe('activated')

    const st = r.tokenStatus(tok, NOW + 5_000)!
    expect(st.observations).toBe(5)
    // Four gaps behind five observations: the first has no predecessor and can
    // neither keep nor break a streak.
    expect(st.gapsObserved).toBe(4)
    expect(st.streakBreaks).toBe(0)
    expect(st.streakable).toBe(true)
    expect(r.status(NOW + 5_000).overall.breakRate).toBe(0)
  })

  // THE REGRESSION. This is the measured production cadence — median 21.1s of
  // evaluation gap against a 10s streak window — and it must remain unable to arm
  // however good the score is. If this test ever passes with `active: true`, the
  // streak has stopped requiring consecutive observations and every stored signal
  // becomes a quorum assembled from samples scattered across half an hour.
  it('cannot arm at the 21s cadence the request path produced', () => {
    const tok = 'r-sparse'
    seedBuyTape(tok)
    const src = new FakeSource().lease(tok).setLive(tok)
    const r = new runnerMod.SignalRunner(src)

    for (let i = 1; i <= 6; i++) r.tickNow(NOW + i * 21_000)

    const ev = r.peek(tok)!
    // The score is fine. That was never the problem with this cadence.
    expect(ev.signal.score).toBeGreaterThan(DEFAULT_HYSTERESIS.enterScore)
    expect(ev.hysteresis.progress).toBe(`0/${DEFAULT_HYSTERESIS.consecutiveRequired}`)
    expect(ev.hysteresis.active).toBe(false)
    expect(ev.hysteresis.transition).toBe('reset')

    const st = r.tokenStatus(tok, NOW + 126_000)!
    expect(st.observations).toBe(6)
    expect(st.streakBreaks).toBe(5)
    expect(st.p90GapMs).toBe(21_000)
    // The one-line verdict: at this cadence the state machine is unreachable.
    expect(st.streakable).toBe(false)
    expect(r.status(NOW + 126_000).overall.breakRate).toBe(1)
  })

  // A single observation is an unmeasured cadence, not a failing one. Reporting
  // `false` here would put "cannot arm" on a token that had simply just started.
  it('reports an unmeasured cadence as unknown rather than broken', () => {
    const tok = 'r-one'
    seedBuyTape(tok)
    const r = new runnerMod.SignalRunner(new FakeSource().lease(tok).setLive(tok))
    r.tickNow(NOW)

    const st = r.tokenStatus(tok, NOW)!
    expect(st.observations).toBe(1)
    expect(st.gapsObserved).toBe(0)
    expect(st.streakable).toBeNull()
    expect(st.medianGapMs).toBeNull()
    // Null, not 0 — a break rate of zero is a clean bill of health, and nothing has
    // been measured yet.
    expect(r.status(NOW).overall.breakRate).toBeNull()
  })

  // The median would call this healthy. A tenth of the sample stalling past the
  // streak window is a tenth of every streak lost, and the whole point of the p90
  // is that a streak fails on the gap it lands in rather than the typical one.
  it('fails a mostly-dense series that stalls in a tenth of the sample', () => {
    const tok = 'r-stall'
    seedBuyTape(tok)
    const r = new runnerMod.SignalRunner(new FakeSource().lease(tok).setLive(tok))

    for (let i = 1; i <= 18; i++) r.tickNow(NOW + i * 1_000)
    r.tickNow(NOW + 18_000 + 40_000)
    r.tickNow(NOW + 18_000 + 80_000)

    const st = r.tokenStatus(tok, NOW + 98_000)!
    expect(st.medianGapMs).toBe(1_000)
    expect(st.p90GapMs).toBe(40_000)
    expect(st.streakable).toBe(false)
  })

  // Averaging across tokens is how the snapshot cadence hid for a week: ten quiet
  // books outvoted the one token anyone was trading. The worst token is the one
  // whose signal can never fire, so it is the one that gets reported.
  it('surfaces the worst token rather than letting healthy ones outvote it', () => {
    const src = new FakeSource()
    for (let n = 0; n < 4; n++) {
      const tok = `r-fleet-ok${n}`
      seedBuyTape(tok)
      src.lease(tok).setLive(tok)
    }
    const bad = 'r-fleet-bad'
    seedBuyTape(bad)
    src.lease(bad).setLive(bad)

    const r = new runnerMod.SignalRunner(src)
    // Everything ticks densely; the bad token also loses its book for long stretches,
    // so its OBSERVATIONS are 30s apart while the sweep itself is 1s.
    for (let i = 1; i <= 60; i++) {
      const t = NOW + i * 1_000
      if (i % 30 === 0) src.setLive(bad)
      else src.setUnsynced(bad)
      r.tickNow(t)
    }

    const overall = r.status(NOW + 60_000).overall
    expect(overall.worstP90Ms).toBe(30_000)
    expect(r.tokenStatus(bad, NOW + 60_000)!.streakable).toBe(false)
    expect(r.tokenStatus('r-fleet-ok0', NOW + 60_000)!.streakable).toBe(true)
    // The skips are counted, not silently absorbed into the cadence.
    expect(overall.skipped).toBe(58)
  })
})

// ============================================================================
// RULE 3 — persist on change, not on schedule
// ============================================================================

describe('SignalRunner persistence', () => {
  it('writes the first observation, the activation, then nothing until the keepalive', () => {
    const tok = 'r-keep'
    seedBuyTape(tok)
    const r = new runnerMod.SignalRunner(new FakeSource().lease(tok).setLive(tok))

    // 40s at 1s = 40 evaluations. Storing all of them is the 86k rows/token/day
    // this rule exists to refuse.
    for (let i = 1; i <= 40; i++) r.tickNow(NOW + i * 1_000)

    expect(r.tokenStatus(tok, NOW + 40_000)!.observations).toBe(40)
    expect(keptReasons(tok)).toEqual([
      'first observation',
      'transition:activated',
      'keepalive',
    ])
  })

  // RULE 4. `groupIntoEpisodes` continues an episode while consecutive rows are
  // within `episodeGapMs`. A held signal that stopped writing for longer than that
  // would be split into two episodes and graded as two independent samples — the
  // correlated-sample illusion arriving through the back door.
  it('keeps a held signal inside one episode', () => {
    const gaps = rowTimes('r-keep').slice(1).map((t, i) => t - rowTimes('r-keep')[i])
    expect(Math.max(...gaps)).toBeLessThanOrEqual(TRACK_RECORD_DEFAULTS.episodeGapMs)
    // And the constant itself, so the clamp cannot be edited out by env override.
    const cfg = new runnerMod.SignalRunner(new FakeSource()).status(NOW).config
    expect(cfg.keepaliveMs).toBeLessThan(TRACK_RECORD_DEFAULTS.episodeGapMs)
    expect(cfg.evalIntervalMs).toBeLessThan(cfg.maxGapMs)
  })

  it('writes a row when the score moves by the persist delta', () => {
    const tok = 'r-move'
    seedBuyTape(tok)
    const src = new FakeSource().lease(tok).setLive(tok)
    const r = new runnerMod.SignalRunner(src)

    for (let i = 1; i <= 5; i++) r.tickNow(NOW + i * 1_000)
    const before = r.peek(tok)!.signal.score

    // A 6c spread instead of 2c: same direction, same terms, three times the
    // round-trip cost, so conviction is penalized down without deactivating.
    src.setLive(tok, 0.38, 0.44)
    r.tickNow(NOW + 6_000)

    const after = r.peek(tok)!.signal.score
    expect(before - after).toBeGreaterThanOrEqual(cfgDelta(r))
    expect(r.peek(tok)!.hysteresis.active).toBe(true) // held, not deactivated
    expect(keptReasons(tok)).toEqual([
      'first observation',
      'transition:activated',
      `score:${before.toFixed(1)}->${after.toFixed(1)}`,
    ])
  })

  // A term unlocking changes what the score MEANS even when the number is identical
  // — a 48 from two terms is a different claim than a 48 from one. This transition
  // was invisible for the entire period `imbalanceTrend` was permanently dead, which
  // is why it earns a row of its own rather than riding on a score move.
  it('writes a row when a term becomes available at an unchanged score', () => {
    const tok = 'r-terms'
    seedBuyTape(tok)
    const r = new runnerMod.SignalRunner(new FakeSource().lease(tok).setLive(tok))

    r.tickNow(NOW + 1_000)
    const first = r.peek(tok)!
    expect(first.signal.termsAvailable).toBe(1)

    // Pushed at exactly fair value, so `eventDivergence` contributes zero and the
    // ONLY thing that changes is the term count.
    r.setContext(tok, first.signal.fairValue.fairValue, NOW + 2_000)
    r.tickNow(NOW + 2_000)

    const second = r.peek(tok)!
    expect(second.signal.termsAvailable).toBe(2)
    expect(Math.abs(second.signal.score - first.signal.score)).toBeLessThan(cfgDelta(r))
    expect(keptReasons(tok)).toEqual(['first observation', 'terms:1->2'])
  })

  // The stored reasoning has to be complete enough to reconstruct the decision
  // months later, because that is the only thing a backtest can grade. This
  // assertion used to live on the poll path, which is where the rows used to come
  // from; it moved with them rather than being dropped.
  it('stores reasoning complete enough to reconstruct the decision', () => {
    const tok = 'r-row-shape'
    seedBuyTape(tok)
    const r = new runnerMod.SignalRunner(new FakeSource().lease(tok).setLive(tok))
    r.tickNow(NOW + 1_000)

    const row = store.getRecentSignals(10, tok)[0]
    expect(row.engine).toBe('flow')
    // Nothing has been sent; the executor is what sets this.
    expect(row.acted).toBe(false)
    expect(row.direction).toBe('BUY')

    const parsed = JSON.parse(row.gatesJson)
    expect(parsed.terms).toHaveLength(5)
    expect(parsed.gates.length).toBeGreaterThan(4)
    expect(parsed).toHaveProperty('blockedBy')
    expect(parsed.termsAvailable).toBe(1)
    expect(parsed.hysteresis.progress).toBe(`1/${DEFAULT_HYSTERESIS.consecutiveRequired}`)

    // Which clock produced the row. Rows written before the runner existed were
    // sampled at route latency, so their absence of a streak is an artefact of the
    // cadence rather than a finding about the market — and a sparse table is only
    // readable if each row says why it was kept.
    expect(parsed.by).toBe('runner')
    expect(parsed.kept).toBe('first observation')
    // How long since this token last moved, and how long since the socket last said
    // anything. Both, because they are different quantities and only the second one
    // is what the staleness gate ruled on — see `SignalRunner staleness` below.
    expect(parsed.bookAgeMs).toBe(40_000)
    expect(parsed.feedAgeMs).toBe(300)
  })

  // The event feed is pushed by the route, not clocked here, so it ages between
  // polls. Past the TTL a "live" scoreline is not live, and the term has to go dark
  // rather than keep scoring the last thing anyone said.
  it('drops a stale event reading instead of scoring it', () => {
    const tok = 'r-stale-ctx'
    seedBuyTape(tok)
    const r = new runnerMod.SignalRunner(new FakeSource().lease(tok).setLive(tok))

    r.setContext(tok, 0.9, NOW)
    r.tickNow(NOW + 1_000)
    expect(r.peek(tok)!.signal.termsAvailable).toBe(2)

    r.tickNow(NOW + 120_000)
    expect(r.peek(tok)!.signal.termsAvailable).toBe(1)
  })
})

/** The configured persist delta, read from the runner rather than duplicated. */
function cfgDelta(r: InstanceType<typeof runnerMod.SignalRunner>): number {
  return r.status(NOW).config.persistScoreDelta
}

// ============================================================================
// Staleness — the gate must ask about the socket, not about the token
// ============================================================================
// Measured on a live 12-token event: 288 of 888 stored rows blocked on `staleness`,
// and the blocking gate flapped between `staleness` and `tradeability` 338 times.
// Cause: the runner handed the gate `reading.ageMs` — time since THIS token last
// moved — against a 2s limit written for polled books. On a synced delta stream that
// number grows during precisely the calm stretches when our copy is most reliable,
// so the gate blocked whenever a market stopped moving and unblocked on the next
// tick that touched it.

describe('SignalRunner staleness', () => {
  it('does not block a calm market on a healthy socket', () => {
    const tok = 'r-calm'
    seedBuyTape(tok)
    // The default fixture: this book has not moved in 40s, the socket answered
    // 300ms ago. Twenty times the old 2s limit, and correctly not stale.
    const r = new runnerMod.SignalRunner(new FakeSource().lease(tok).setLive(tok))
    for (let i = 1; i <= 5; i++) r.tickNow(NOW + i * 1_000)

    const ev = r.peek(tok)!
    const staleness = ev.gates.gates.find((g) => g.gate === 'staleness')!
    expect(staleness.pass).toBe(true)
    expect(ev.gates.blockedBy).not.toBe('staleness')
  })

  it('blocks when the socket goes silent, even though the book is still in sync', () => {
    const tok = 'r-silent'
    seedBuyTape(tok)
    const r = new runnerMod.SignalRunner(new FakeSource().lease(tok).setFeedSilent(tok, 20_000))
    r.tickNow(NOW + 1_000)

    expect(r.peek(tok)!.gates.blockedBy).toBe('staleness')
    expect(r.peek(tok)!.gates.reason).toMatch(/feed silent/)
  })

  it('stores both ages, so a passing gate on a 40s-old book is reconstructable', () => {
    const tok = 'r-both-ages'
    seedBuyTape(tok)
    const r = new runnerMod.SignalRunner(new FakeSource().lease(tok).setLive(tok))
    r.tickNow(NOW + 1_000)

    const parsed = JSON.parse(store.getRecentSignals(10, tok)[0].gatesJson)
    // A row carrying only `bookAgeMs: 40000` next to a passing staleness gate reads
    // as a bug in the gate. Both numbers, or the audit trail argues with itself.
    expect(parsed.bookAgeMs).toBe(40_000)
    expect(parsed.feedAgeMs).toBe(300)
  })

  it('keeps the blocking gate steady across a calm stretch instead of flapping', () => {
    const tok = 'r-no-flap'
    seedBuyTape(tok)
    const r = new runnerMod.SignalRunner(new FakeSource().lease(tok).setLive(tok))
    for (let i = 1; i <= 40; i++) r.tickNow(NOW + i * 1_000)

    // The measured symptom, asserted directly: `gate:` rows are written only when
    // the blocking gate CHANGES, so a flapping gate shows up here as a pile of them.
    const flaps = keptReasons(tok).filter((k) => k.startsWith('gate:'))
    expect(flaps).toHaveLength(0)
  })
})

// ============================================================================
// Leases — evaluation follows recording out as well as in
// ============================================================================

describe('SignalRunner leases', () => {
  // An hour of not being watched is not an hour of failed evaluation. Keeping the
  // state would report the gap as a streak break and make the cadence readout say
  // the runner is broken when it was merely idle — the same distinction the
  // recorder draws when a lease lapses.
  it('forgets a lapsed token, including its streak', () => {
    const tok = 'r-lapse'
    seedBuyTape(tok)
    const src = new FakeSource().lease(tok).setLive(tok)
    const r = new runnerMod.SignalRunner(src)

    for (let i = 1; i <= 5; i++) r.tickNow(NOW + i * 1_000)
    expect(r.peek(tok)!.hysteresis.active).toBe(true)
    expect(getHysteresisTracker().peek(tok)!.active).toBe(true)

    src.lapse(tok)
    r.tickNow(NOW + 6_000)

    expect(r.tokenStatus(tok, NOW + 6_000)).toBeNull()
    expect(r.peek(tok)).toBeNull()
    // Resuming a 5/5 streak against an observation an hour later is exactly the
    // fabricated quorum `maxGapMs` exists to refuse.
    expect(getHysteresisTracker().peek(tok)).toBeNull()
  })

  it('evaluates every leased token on one sweep', () => {
    const toks = ['r-multi-a', 'r-multi-b', 'r-multi-c']
    const src = new FakeSource()
    for (const t of toks) { seedBuyTape(t); src.lease(t).setLive(t) }
    const r = new runnerMod.SignalRunner(src)

    r.tickNow(NOW)
    r.tickNow(NOW + 1_000)

    expect(r.status(NOW + 1_000).tokens).toHaveLength(3)
    expect(r.status(NOW + 1_000).overall.observations).toBe(6)
    for (const t of toks) expect(r.tokenStatus(t, NOW + 1_000)!.observations).toBe(2)
  })
})

// ============================================================================
// Delivery — the event the alert stream fires on
// ============================================================================

describe('SignalRunner transitions', () => {
  // `accumulating` and `held` are progress, not news. Emitting them turns a
  // debounced signal back into the flicker the debounce exists to remove.
  it('emits only on activation, deactivation and flips', () => {
    const tok = 'r-emit'
    seedBuyTape(tok)
    const src = new FakeSource().lease(tok).setLive(tok)
    const r = new runnerMod.SignalRunner(src)

    const seen: TransitionEvent[] = []
    r.on('transition', (e) => seen.push(e))

    // Ticks 1-4 accumulate, tick 5 activates, 6-10 hold.
    for (let i = 1; i <= 10; i++) r.tickNow(NOW + i * 1_000)
    expect(seen.map((e) => e.transition)).toEqual(['activated'])
    expect(seen[0].tokenId).toBe(tok)
    expect(seen[0].direction).toBe('BUY')
    expect(seen[0].at).toBe(NOW + 5_000)

    // Collapse the book so conviction falls under the exit threshold.
    src.setLive(tok, 0.20, 0.80)
    r.tickNow(NOW + 11_000)
    expect(seen.map((e) => e.transition)).toEqual(['activated', 'deactivated'])
  })

  // The emit happens after the write, so a subscriber that reads the store on
  // wake-up finds the row the event is about rather than racing it.
  it('has already stored the row by the time it emits', () => {
    const tok = 'r-emit-order'
    seedBuyTape(tok)
    const r = new runnerMod.SignalRunner(new FakeSource().lease(tok).setLive(tok))

    let rowsAtEmit = -1
    r.on('transition', () => { rowsAtEmit = store.getRecentSignals(50, tok).length })
    for (let i = 1; i <= 5; i++) r.tickNow(NOW + i * 1_000)

    expect(rowsAtEmit).toBe(2) // first observation + the activation itself
  })
})
