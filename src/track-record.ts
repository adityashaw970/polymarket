// ============================================================================
// TRACK RECORD — what actually happened after the signal fired
// ============================================================================
// The conviction number is a claim. This measures it against the tape.
//
// For every signal already persisted in the store, find the fair value at the
// moment it fired and the fair value one horizon later, and compute the move IN
// THE SIGNAL'S OWN DIRECTION. Positive means the signal was right. That is the
// only thing that makes a weighted composite trustworthy, and until there is
// enough of it the panel keeps saying UNCALIBRATED.
//
// ── THE STATISTICAL TRAP THIS EXISTS TO AVOID ───────────────────────────────
// The pipeline evaluates on every poll, so one genuine opportunity writes dozens
// of signal rows a second apart, all describing the same book, all agreeing.
// Averaging over rows would report "312 samples, +1.8c mean edge, highly
// significant" off maybe 9 distinct setups. That is the same small-sample
// illusion as the 8-sigma whale on a 100-trade market, wearing a different hat:
// the number is arithmetically correct and means nothing, because the samples are
// not independent.
//
// So consecutive same-direction signals are collapsed into EPISODES, and every
// statistic is computed over episodes. The raw signal count is still reported,
// because the ratio between the two is itself diagnostic — 300 signals over 9
// episodes means the debounce is holding a position, not finding 300 trades.
//
// ── UNRESOLVED IS NOT ZERO ──────────────────────────────────────────────────
// A signal that fired 30s ago cannot have a 2-minute outcome yet. Counting it as
// 0.0c would drag every mean toward zero and make a working signal look flat.
// Those rows are excluded and counted separately, with the reason.
//
// ── WHAT THIS IS NOT ────────────────────────────────────────────────────────
// It is not a P&L. It measures the mid-price move, not fills. A +2c move you
// could not have entered at, or could not exit without paying 4c of spread, is
// not profit — that is what the round-trip cost check in the signal panel is
// for. Realized P&L comes only from the `fills` table, from real orders.

import { getRecentSignals, getSnapshotSeries, type SignalRow, type SnapshotRow } from './store/db'

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface TrackRecordOptions {
  /** How far forward the move is measured. */
  horizonMs: number
  /**
   * How far the nearest snapshot may be from the instant we wanted.
   *
   * Without this, a token with a 20-minute gap in its history would have that gap's
   * far end silently used as the "2 minutes later" price, turning an unrelated
   * multi-minute drift into an attributed signal outcome.
   */
  toleranceMs: number
  /** Same-direction signals closer together than this are one episode. */
  episodeGapMs: number
  now: number
}

export const TRACK_RECORD_DEFAULTS: Omit<TrackRecordOptions, 'now'> = {
  horizonMs: 120_000,
  toleranceMs: 20_000,
  episodeGapMs: 120_000,
}

/**
 * Episodes below this and a bucket's mean is reported but flagged.
 *
 * Not a significance test — a reminder that a handful of setups on one market in
 * one session is a story, not evidence.
 */
export const MIN_EPISODES_FOR_CONFIDENCE = 30

// ---------------------------------------------------------------------------
// Row shapes
// ---------------------------------------------------------------------------

export interface SignalOutcome {
  tokenId: string
  ts: number
  direction: SignalRow['direction']
  score: number
  regime: string
  acted: boolean
  /** Fair value at the instant the signal fired, from the nearest snapshot. */
  entryFairValue: number | null
  /** Fair value one horizon later. */
  exitFairValue: number | null
  /** Actual gap between the wanted exit instant and the snapshot used, in ms. */
  exitOffsetMs: number | null
  /**
   * Move in the signal's favour, in cents. BUY: exit − entry. SELL: entry − exit.
   * Null when unresolved — never 0.
   */
  edgeCents: number | null
  resolved: boolean
  /** Why it could not be scored. Null when resolved. */
  unresolvedReason: string | null
}

export interface Episode {
  tokenId: string
  direction: SignalRow['direction']
  /** The instant it first fired — the only moment a trade could have been placed. */
  firstTs: number
  lastTs: number
  /** How many polls repeated it. Disclosure, not sample size. */
  signalCount: number
  /** Peak conviction reached across the episode. */
  peakScore: number
  /** Conviction at the moment it first fired — what a trader would have acted on. */
  entryScore: number
  /** Outcome of the FIRST signal. One episode contributes exactly one observation. */
  edgeCents: number | null
  resolved: boolean
  unresolvedReason: string | null
}

export interface ScoreBucket {
  label: string
  min: number
  max: number
  signals: number
  episodes: number
  resolvedEpisodes: number
  meanEdgeCents: number | null
  medianEdgeCents: number | null
  /** Share of resolved episodes with a positive move. Null when none resolved. */
  hitRate: number | null
  /** Standard error of the mean over EPISODES. Null below 2 resolved episodes. */
  stdErrCents: number | null
  /** |mean| > 2 * stderr — distinguishable from zero at roughly 95%. */
  distinguishableFromZero: boolean
  underpowered: boolean
}

export interface TrackRecord {
  options: TrackRecordOptions
  /** Every signal row considered, before filtering. */
  signalsConsidered: number
  episodes: number
  resolvedEpisodes: number
  /** Excluded because the horizon has not elapsed yet. Not failures. */
  pendingEpisodes: number
  /** Excluded because no snapshot sat close enough to entry or exit. */
  unmatchedEpisodes: number
  /** FLAT signals: no direction, so no signed move to measure. */
  flatSignals: number
  buckets: ScoreBucket[]
  /** All resolved episodes pooled, regardless of conviction. */
  overall: ScoreBucket
  /** Distinct tokens with at least one episode. */
  tokens: number
  /** Plain-language reading, including why it may not be trustworthy yet. */
  verdict: string
  /**
   * Whether this is enough to justify turning calibration on.
   *
   * Requires a monotone-enough relationship between conviction and realized move,
   * and enough episodes in the top bucket to mean anything.
   */
  sufficientToCalibrate: boolean
}

// ---------------------------------------------------------------------------
// Snapshot lookup
// ---------------------------------------------------------------------------

/**
 * Nearest snapshot to `wantTs`, or null if the closest is outside tolerance.
 *
 * `series` must be ascending by ts. Binary search, because this runs once per
 * signal per horizon and a linear scan over a week of 1s snapshots is 600k
 * comparisons per lookup.
 */
export function nearestSnapshot(
  series: SnapshotRow[],
  wantTs: number,
  toleranceMs: number
): { snapshot: SnapshotRow; offsetMs: number } | null {
  if (series.length === 0) return null

  let lo = 0
  let hi = series.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (series[mid].ts < wantTs) lo = mid + 1
    else hi = mid
  }

  // `lo` is the first index at or after wantTs; the best candidate is it or its
  // predecessor.
  let best = series[lo]
  let bestDiff = Math.abs(best.ts - wantTs)
  if (lo > 0) {
    const prev = series[lo - 1]
    const prevDiff = Math.abs(prev.ts - wantTs)
    if (prevDiff < bestDiff) {
      best = prev
      bestDiff = prevDiff
    }
  }

  if (bestDiff > toleranceMs) return null
  return { snapshot: best, offsetMs: bestDiff }
}

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------

/**
 * Attach a realized move to each signal, or a reason it has none.
 *
 * `snapshotsByToken` values must be ascending by ts.
 */
export function pairSignalsToOutcomes(
  signals: SignalRow[],
  snapshotsByToken: Map<string, SnapshotRow[]>,
  opts: TrackRecordOptions
): SignalOutcome[] {
  const out: SignalOutcome[] = []

  for (const sig of signals) {
    const base = {
      tokenId: sig.tokenId,
      ts: sig.ts,
      direction: sig.direction,
      score: sig.score,
      regime: sig.regime,
      acted: sig.acted,
    }

    const series = snapshotsByToken.get(sig.tokenId) ?? []
    const wantExit = sig.ts + opts.horizonMs

    // The horizon check comes BEFORE any snapshot lookup, because a signal from 30s
    // ago has no 2-minute outcome regardless of how dense the history is. Reporting
    // "no snapshot found" there would blame the store for the passage of time — and
    // the two get pooled as failures downstream, so a freshly-started poller would
    // look like a broken one.
    if (wantExit > opts.now) {
      // The entry price is still worth carrying when it happens to be there, but its
      // absence is not why this row is unscored, so the lookup is allowed to miss
      // without changing the reason.
      const pendingEntry = nearestSnapshot(series, sig.ts, opts.toleranceMs)
      out.push({
        ...base,
        entryFairValue: pendingEntry?.snapshot.fairValue ?? null,
        exitFairValue: null,
        exitOffsetMs: null,
        edgeCents: null,
        resolved: false,
        unresolvedReason: `Horizon not elapsed — ${Math.round((wantExit - opts.now) / 1000)}s still to run.`,
      })
      continue
    }

    const entry = nearestSnapshot(series, sig.ts, opts.toleranceMs)

    if (!entry) {
      out.push({
        ...base,
        entryFairValue: null,
        exitFairValue: null,
        exitOffsetMs: null,
        edgeCents: null,
        resolved: false,
        unresolvedReason: series.length === 0
          ? 'No stored book history for this token.'
          : `No snapshot within ${Math.round(opts.toleranceMs / 1000)}s of when the signal fired.`,
      })
      continue
    }

    const exit = nearestSnapshot(series, wantExit, opts.toleranceMs)
    if (!exit) {
      out.push({
        ...base,
        entryFairValue: entry.snapshot.fairValue,
        exitFairValue: null,
        exitOffsetMs: null,
        edgeCents: null,
        resolved: false,
        unresolvedReason:
          `Gap in stored history — nothing within ${Math.round(opts.toleranceMs / 1000)}s of the horizon.`,
      })
      continue
    }

    // FLAT has no favoured direction, so there is no signed move to score. Keeping
    // the prices and refusing the edge is more useful than dropping the row.
    if (sig.direction !== 'BUY' && sig.direction !== 'SELL') {
      out.push({
        ...base,
        entryFairValue: entry.snapshot.fairValue,
        exitFairValue: exit.snapshot.fairValue,
        exitOffsetMs: exit.offsetMs,
        edgeCents: null,
        resolved: false,
        unresolvedReason: 'FLAT — no direction, so no signed move to measure.',
      })
      continue
    }

    const move = exit.snapshot.fairValue - entry.snapshot.fairValue
    const edgeCents = (sig.direction === 'BUY' ? move : -move) * 100

    out.push({
      ...base,
      entryFairValue: entry.snapshot.fairValue,
      exitFairValue: exit.snapshot.fairValue,
      exitOffsetMs: exit.offsetMs,
      edgeCents,
      resolved: true,
      unresolvedReason: null,
    })
  }

  return out
}

// ---------------------------------------------------------------------------
// Episodes
// ---------------------------------------------------------------------------

/**
 * Collapse repeated polls of the same setup into one observation each.
 *
 * A new episode starts on a direction change, a token change, or a gap longer
 * than `episodeGapMs`. Without this every statistic below would be computed over
 * samples that are near-copies of each other, and would look far more certain
 * than the evidence supports.
 */
export function groupIntoEpisodes(outcomes: SignalOutcome[], opts: TrackRecordOptions): Episode[] {
  const sorted = [...outcomes].sort((a, b) =>
    a.tokenId === b.tokenId ? a.ts - b.ts : a.tokenId < b.tokenId ? -1 : 1
  )

  const episodes: Episode[] = []
  let current: Episode | null = null

  for (const o of sorted) {
    const continues =
      current !== null &&
      current.tokenId === o.tokenId &&
      current.direction === o.direction &&
      o.ts - current.lastTs <= opts.episodeGapMs

    if (continues && current) {
      current.lastTs = o.ts
      current.signalCount += 1
      current.peakScore = Math.max(current.peakScore, o.score)
      continue
    }

    current = {
      tokenId: o.tokenId,
      direction: o.direction,
      firstTs: o.ts,
      lastTs: o.ts,
      signalCount: 1,
      peakScore: o.score,
      // Everything below describes the FIRST signal of the episode, because that
      // instant is the only one a trade could have been placed at. Using the peak
      // score with the first signal's outcome would be hindsight.
      entryScore: o.score,
      edgeCents: o.edgeCents,
      resolved: o.resolved,
      unresolvedReason: o.unresolvedReason,
    }
    episodes.push(current)
  }

  return episodes
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

const BUCKET_EDGES = [0, 40, 55, 70, 85, 101] as const

function median(xs: number[]): number | null {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

function summarizeBucket(label: string, min: number, max: number, episodes: Episode[]): ScoreBucket {
  const resolved = episodes.filter((e) => e.resolved && e.edgeCents != null)
  const edges = resolved.map((e) => e.edgeCents as number)
  const n = edges.length

  const mean = n > 0 ? edges.reduce((a, b) => a + b, 0) / n : null
  // Sample std dev (n-1) then the standard error. n-1 rather than n because these
  // are a sample of possible setups, not the population of them.
  let stdErr: number | null = null
  if (n >= 2 && mean != null) {
    const variance = edges.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (n - 1)
    stdErr = Math.sqrt(variance / n)
  }

  return {
    label,
    min,
    max,
    signals: episodes.reduce((a, e) => a + e.signalCount, 0),
    episodes: episodes.length,
    resolvedEpisodes: n,
    meanEdgeCents: mean,
    medianEdgeCents: median(edges),
    hitRate: n > 0 ? edges.filter((e) => e > 0).length / n : null,
    stdErrCents: stdErr,
    distinguishableFromZero: mean != null && stdErr != null && stdErr > 0 && Math.abs(mean) > 2 * stdErr,
    underpowered: n < MIN_EPISODES_FOR_CONFIDENCE,
  }
}

export function summarizeTrackRecord(
  signals: SignalRow[],
  outcomes: SignalOutcome[],
  episodes: Episode[],
  opts: TrackRecordOptions
): TrackRecord {
  const directional = episodes.filter((e) => e.direction === 'BUY' || e.direction === 'SELL')

  const buckets: ScoreBucket[] = []
  for (let i = 0; i < BUCKET_EDGES.length - 1; i++) {
    const min = BUCKET_EDGES[i]
    const max = BUCKET_EDGES[i + 1]
    const inBucket = directional.filter((e) => Math.abs(e.entryScore) >= min && Math.abs(e.entryScore) < max)
    buckets.push(summarizeBucket(`${min}–${max - 1}`, min, max, inBucket))
  }

  const overall = summarizeBucket('all', 0, 101, directional)
  const resolvedEpisodes = overall.resolvedEpisodes
  const pendingEpisodes = directional.filter(
    (e) => !e.resolved && (e.unresolvedReason?.startsWith('Horizon not elapsed') ?? false)
  ).length
  const unmatchedEpisodes = directional.length - resolvedEpisodes - pendingEpisodes

  const top = buckets[buckets.length - 1]
  // The comparison is against the nearest LOWER bucket that actually has scored
  // episodes, not blindly the adjacent one. A signal that only ever fires around 60
  // and 90 leaves the 70–84 bucket empty, and comparing the top against an empty
  // bucket would report "conviction does not order the outcomes" about an ordering
  // that was never measured — permanently blocking calibration for a reason that
  // says nothing about the signal.
  const secondTop = buckets.slice(0, -1).reverse().find((b) => b.meanEdgeCents != null) ?? null

  // Calibration needs three things, and the third is the one that is easy to skip:
  // enough episodes, a top bucket that is actually positive, and conviction that
  // ORDERS the outcomes. A signal whose 85+ bucket earns the same as its 55-69
  // bucket is not a signal, it is a constant with noise on top — and weighting it
  // more heavily would just size up a coin flip.
  //
  // No lower bucket at all still fails: unmeasured is not the same as fine.
  const ordered =
    top.meanEdgeCents != null && secondTop?.meanEdgeCents != null
      ? top.meanEdgeCents > secondTop.meanEdgeCents
      : false
  const sufficientToCalibrate =
    top.resolvedEpisodes >= MIN_EPISODES_FOR_CONFIDENCE &&
    (top.meanEdgeCents ?? 0) > 0 &&
    top.distinguishableFromZero &&
    ordered

  const tokens = new Set(directional.map((e) => e.tokenId)).size

  let verdict: string
  if (resolvedEpisodes === 0) {
    verdict =
      directional.length === 0
        ? 'No directional signals stored yet. Leave the dashboard polling a live market and this fills in.'
        : `${directional.length} episode(s) recorded but none scored yet — ` +
          `${pendingEpisodes} still inside the ${Math.round(opts.horizonMs / 1000)}s horizon, ` +
          `${unmatchedEpisodes} without dense enough book history.`
  } else if (resolvedEpisodes < MIN_EPISODES_FOR_CONFIDENCE) {
    verdict =
      `${resolvedEpisodes} scored episode(s) across ${tokens} token(s) — mean ` +
      `${(overall.meanEdgeCents ?? 0).toFixed(2)}¢ in the signal's direction. Below the ` +
      `${MIN_EPISODES_FOR_CONFIDENCE}-episode floor, so this is an anecdote, not a measurement. ` +
      `Note ${overall.signals} signal rows collapsed into those ${directional.length} episodes; ` +
      `the row count is not a sample size.`
  } else if (!sufficientToCalibrate) {
    const why: string[] = []
    if (top.resolvedEpisodes < MIN_EPISODES_FOR_CONFIDENCE)
      why.push(`the top conviction bucket has only ${top.resolvedEpisodes} scored episode(s)`)
    if ((top.meanEdgeCents ?? 0) <= 0) why.push('the top bucket has not made money')
    if (!top.distinguishableFromZero) why.push('the top bucket is not distinguishable from zero')
    if (!ordered && top.meanEdgeCents != null)
      why.push(
        secondTop == null
          ? 'no lower-conviction bucket has scored episodes to compare it against'
          : `higher conviction did not out-earn lower conviction (${top.label} at ` +
            `${top.meanEdgeCents.toFixed(2)}¢ vs ${secondTop.label} at ` +
            `${(secondTop.meanEdgeCents ?? 0).toFixed(2)}¢)`
      )
    verdict =
      `${resolvedEpisodes} scored episode(s), mean ${(overall.meanEdgeCents ?? 0).toFixed(2)}¢, ` +
      `hit rate ${((overall.hitRate ?? 0) * 100).toFixed(0)}%. Not yet enough to calibrate because ` +
      `${why.join('; ')}.`
  } else {
    verdict =
      `${resolvedEpisodes} scored episode(s) across ${tokens} token(s). Top bucket ` +
      `(${top.label}) mean ${(top.meanEdgeCents ?? 0).toFixed(2)}¢ ± ${(top.stdErrCents ?? 0).toFixed(2)}¢ ` +
      `over ${top.resolvedEpisodes} episodes, hit rate ${((top.hitRate ?? 0) * 100).toFixed(0)}%, and ` +
      `conviction orders the outcomes. This is a measured edge on mid-price — it still has to clear ` +
      `the round-trip cost on every individual trade before it is profit.`
  }

  return {
    options: opts,
    signalsConsidered: signals.length,
    episodes: directional.length,
    resolvedEpisodes,
    pendingEpisodes,
    unmatchedEpisodes,
    flatSignals: outcomes.filter((o) => o.direction === 'FLAT').length,
    buckets,
    overall,
    tokens,
    verdict,
    sufficientToCalibrate,
  }
}

// ---------------------------------------------------------------------------
// Store-backed entry point
// ---------------------------------------------------------------------------

/**
 * Build the track record from what is on disk. Server-only.
 *
 * `lookbackMs` bounds both the signals considered and the snapshot history loaded,
 * plus one horizon of headroom so a signal near the edge of the window can still
 * find its exit price.
 */
export function buildTrackRecord(o: {
  lookbackMs?: number
  limit?: number
  tokenId?: string
  horizonMs?: number
  toleranceMs?: number
  episodeGapMs?: number
  now?: number
} = {}): TrackRecord {
  const opts: TrackRecordOptions = {
    horizonMs: o.horizonMs ?? TRACK_RECORD_DEFAULTS.horizonMs,
    toleranceMs: o.toleranceMs ?? TRACK_RECORD_DEFAULTS.toleranceMs,
    episodeGapMs: o.episodeGapMs ?? TRACK_RECORD_DEFAULTS.episodeGapMs,
    now: o.now ?? Date.now(),
  }

  const lookbackMs = o.lookbackMs ?? 24 * 60 * 60 * 1000
  const signals = getRecentSignals(o.limit ?? 5000, o.tokenId).filter(
    (s) => s.ts >= opts.now - lookbackMs
  )

  const snapshotsByToken = new Map<string, SnapshotRow[]>()
  for (const tokenId of new Set(signals.map((s) => s.tokenId))) {
    // getSnapshotSeries returns oldest-first, which is what nearestSnapshot needs.
    snapshotsByToken.set(tokenId, getSnapshotSeries(tokenId, lookbackMs + opts.horizonMs, 20_000))
  }

  const outcomes = pairSignalsToOutcomes(signals, snapshotsByToken, opts)
  const episodes = groupIntoEpisodes(outcomes, opts)
  return summarizeTrackRecord(signals, outcomes, episodes, opts)
}
