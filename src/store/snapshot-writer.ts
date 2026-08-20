// ============================================================================
// SNAPSHOT WRITER — one throttle shared by every writer, and the cadence it hits
// ============================================================================
// SERVER ONLY.
//
// Two things write orderbook snapshots now: the poll path (`processToken`, which
// also needs a fair value for the signal) and the book recorder (which exists to
// write them densely). Both route through here, for two reasons.
//
// ONE ROW, ONE WRITER. Without a shared throttle, a token being both polled and
// recorded gets two rows a second apart from two slightly different flow windows.
// The series would then carry two definitions of `fair_value` interleaved, and the
// track record would be measuring the interleaving. With a shared throttle,
// whichever writer arrives first wins the slot and the other skips.
//
// THE CADENCE IS THE FINDING. The bug that made every signal unfalsifiable was a
// snapshot cadence of 20.9s median against a 20s pairing tolerance, while the
// dashboard displayed a 1s refresh ring. It was invisible because nothing measured
// it. So the writer measures its own gap distribution and reports it — the same
// statistic that found the bug, now on the page. An assertion that the WebSocket
// fixed it would be worth exactly as much as the old ring.

import { recordSnapshot } from './db'
import type { FairValue } from '../fair-value'

function envNum(key: string, fallback: number): number {
  const raw = process.env[key]
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

/**
 * Floor on the gap between two stored rows for one token.
 *
 * The WebSocket delivers ~6 book updates a second. Storing all of them is 518k
 * rows per token per day to measure a 120s horizon against a 20s tolerance — the
 * extra resolution buys nothing downstream and costs the retention window. 1s
 * leaves gaps twenty times smaller than the tolerance, which is the actual
 * requirement.
 *
 * This is a deliberate downsample, not a sampling artefact: every stored row is a
 * real book we held, and the rows we skip are books we held too.
 */
export const MIN_WRITE_INTERVAL_MS = envNum('SNAPSHOT_MIN_WRITE_MS', 1_000)

/**
 * Write even when the book fingerprint has not changed, this often.
 *
 * A market nobody trades for four minutes produces no frames, so without this the
 * series just stops — and a gap in the series is indistinguishable from a gap in
 * the recording. A signal that fired just before the quiet stretch would be marked
 * "no snapshot" when the truthful answer is "the price did not move". The
 * heartbeat is only ever allowed for a book we currently hold live; a desynced
 * book gets nothing, because its levels are a book that never existed.
 */
export const SNAPSHOT_HEARTBEAT_MS = envNum('SNAPSHOT_HEARTBEAT_MS', 5_000)

/** Recent write timestamps kept per token for the gap distribution. */
const CADENCE_RING = 400

type Source = 'poll' | 'recorder' | 'heartbeat'

interface TokenWriteState {
  lastHash: string
  lastTs: number
  /** Rolling write timestamps, oldest first. Bounded by CADENCE_RING. */
  writeTimes: number[]
  written: number
  /** Skipped because another writer had just taken the slot. */
  throttled: number
  /** Skipped because the book was identical and the heartbeat was not due. */
  unchanged: number
  failed: number
  bySource: Record<Source, number>
}

const state = new Map<string, TokenWriteState>()

function ensure(tokenId: string): TokenWriteState {
  let s = state.get(tokenId)
  if (!s) {
    s = {
      lastHash: '',
      lastTs: 0,
      writeTimes: [],
      written: 0,
      throttled: 0,
      unchanged: 0,
      failed: 0,
      bySource: { poll: 0, recorder: 0, heartbeat: 0 },
    }
    state.set(tokenId, s)
  }
  return s
}

export type WriteOutcome = 'written' | 'throttled' | 'unchanged' | 'failed'

/**
 * Store one book observation, subject to the shared throttle.
 *
 * Returns what actually happened rather than a boolean, because "we already have
 * this second covered" and "the write failed" are opposite facts and the old
 * boolean reported both as false.
 */
export function writeSnapshot(fv: FairValue, source: Source, now = Date.now()): WriteOutcome {
  const s = ensure(fv.tokenId)
  const sinceLast = now - s.lastTs

  // First write for a token always lands: lastTs of 0 makes sinceLast enormous.
  if (sinceLast < MIN_WRITE_INTERVAL_MS) {
    s.throttled++
    return 'throttled'
  }
  if (fv.bookHash === s.lastHash && sinceLast < SNAPSHOT_HEARTBEAT_MS) {
    s.unchanged++
    return 'unchanged'
  }

  const ok = recordSnapshot({
    tokenId: fv.tokenId,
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

  if (!ok) {
    // Deliberately does NOT advance lastTs. A failed write leaves the slot open so
    // the next attempt tries again instead of being throttled against a row that
    // was never stored.
    s.failed++
    return 'failed'
  }

  s.lastHash = fv.bookHash
  s.lastTs = now
  s.written++
  s.bySource[source]++
  s.writeTimes.push(now)
  if (s.writeTimes.length > CADENCE_RING) s.writeTimes.shift()
  return 'written'
}

/** When this token was last actually stored, or null if never. */
export function lastWriteAt(tokenId: string): number | null {
  const ts = state.get(tokenId)?.lastTs ?? 0
  return ts > 0 ? ts : null
}

/** True when a heartbeat row is due for this token. */
export function heartbeatDue(tokenId: string, now = Date.now()): boolean {
  const last = lastWriteAt(tokenId)
  return last == null || now - last >= SNAPSHOT_HEARTBEAT_MS
}

export interface CadenceStats {
  tokenId: string
  written: number
  throttled: number
  unchanged: number
  failed: number
  bySource: Record<Source, number>
  /** Rows in the gap sample. One fewer than the write timestamps kept. */
  gapSample: number
  medianGapMs: number | null
  p90GapMs: number | null
  maxGapMs: number | null
  lastWriteAt: number | null
  /**
   * Whether the observed gaps are dense enough for a signal to ever be scored
   * against a horizon at `toleranceMs`.
   *
   * The p90 rather than the median, because pairing fails on the gap it lands in,
   * not the typical one. A median of 1s with a p90 of 40s still loses a tenth of
   * every measurement, and reporting the median alone is how the original bug hid.
   */
  scoreable: boolean | null
}

function quantile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))
  return sorted[i]
}

export function cadenceStats(tokenId: string, toleranceMs: number): CadenceStats {
  const s = state.get(tokenId)
  const base: CadenceStats = {
    tokenId,
    written: s?.written ?? 0,
    throttled: s?.throttled ?? 0,
    unchanged: s?.unchanged ?? 0,
    failed: s?.failed ?? 0,
    bySource: s?.bySource ?? { poll: 0, recorder: 0, heartbeat: 0 },
    gapSample: 0,
    medianGapMs: null,
    p90GapMs: null,
    maxGapMs: null,
    lastWriteAt: s && s.lastTs > 0 ? s.lastTs : null,
    scoreable: null,
  }
  if (!s || s.writeTimes.length < 2) return base

  const gaps: number[] = []
  for (let i = 1; i < s.writeTimes.length; i++) gaps.push(s.writeTimes[i] - s.writeTimes[i - 1])
  gaps.sort((a, b) => a - b)

  const p90 = quantile(gaps, 0.9)
  return {
    ...base,
    gapSample: gaps.length,
    medianGapMs: quantile(gaps, 0.5),
    p90GapMs: p90,
    maxGapMs: gaps[gaps.length - 1],
    scoreable: p90 == null ? null : p90 <= toleranceMs,
  }
}

/** Cadence across every token that has written, for a one-line health readout. */
export function overallCadence(toleranceMs: number): {
  tokens: number
  written: number
  failed: number
  /**
   * Median of the per-token median gaps — the statistic that found the bug.
   *
   * Read it with the token counts, never alone. Measured on a live tennis event it
   * reported 5033ms while the one token with a moving book was writing at 1048ms:
   * ten dead or near-resolved books on the same event sat at the heartbeat interval
   * and outvoted it. That is a true summary of the event and a bad summary of the
   * market anyone is trading, which is why the verdict below is per-token.
   */
  medianOfMediansMs: number | null
  /** Tokens whose p90 gap is inside tolerance, over tokens with a gap sample. */
  scoreableTokens: number
  measuredTokens: number
  /**
   * The worst p90 gap any token is showing.
   *
   * The number that says how badly a failing token is failing. `scoreableTokens`
   * says two of twelve are too sparse; this says whether they are at 21s against a
   * 20s tolerance or at four minutes, and those call for different responses.
   */
  worstP90Ms: number | null
} {
  const per = [...state.keys()].map((t) => cadenceStats(t, toleranceMs))
  const medians = per.map((p) => p.medianGapMs).filter((m): m is number => m != null).sort((a, b) => a - b)
  const measured = per.filter((p) => p.scoreable != null)
  const p90s = measured.map((p) => p.p90GapMs).filter((m): m is number => m != null)
  return {
    tokens: per.length,
    written: per.reduce((a, p) => a + p.written, 0),
    failed: per.reduce((a, p) => a + p.failed, 0),
    medianOfMediansMs: quantile(medians, 0.5),
    scoreableTokens: measured.filter((p) => p.scoreable).length,
    measuredTokens: measured.length,
    worstP90Ms: p90s.length > 0 ? Math.max(...p90s) : null,
  }
}

/** Drop a token's write state — called when nothing is following it any more. */
export function forgetToken(tokenId: string): void {
  state.delete(tokenId)
}

/** Test hook — clears every token's throttle and cadence history. */
export function resetSnapshotThrottle(): void {
  state.clear()
}
