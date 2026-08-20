// ============================================================================
// TRACK RECORD — store wiring
// ============================================================================
// The only file that connects the pure measurement in `track-record.ts` to what
// is actually on disk. Server-only: it imports the SQLite store, so anything a
// browser bundle can reach must import from `track-record.ts` instead.
//
// The split is not ceremony. It means every statistic in the measurement module
// is tested against hand-built rows with a fixed `now`, rather than against
// whatever happens to be in the database when the suite runs — and it keeps
// `node:sqlite` out of the client bundle when the panel imports the episode
// floor it displays.

import { getRecentSignals, getSnapshotSeries, type SnapshotRow } from './store/db'
import { MIN_WRITE_INTERVAL_MS } from './store/snapshot-writer'
import {
  TRACK_RECORD_DEFAULTS,
  groupIntoEpisodes,
  pairSignalsToOutcomes,
  summarizeTrackRecord,
  type TrackRecord,
  type TrackRecordOptions,
} from './track-record'

/**
 * Cap on snapshot rows loaded per token.
 *
 * A day of 1s snapshots is ~86k rows. The cap is above that on purpose: silently
 * loading the most recent 20k of a 86k-row history would truncate the window from
 * the far end and quietly change which episodes are scoreable, which reads on the
 * page as the signal having gotten worse.
 */
const MAX_SNAPSHOTS_PER_TOKEN = 200_000

/**
 * The longest lookback this cap can actually serve, given the write rate.
 *
 * DERIVED, not chosen. The recorder floors snapshot gaps at
 * `MIN_WRITE_INTERVAL_MS`, so the cap converts directly into a span of history:
 * 200k rows at one per second is about 55 hours. A caller asking for seven days
 * would get the most recent 55 hours and no indication that the rest was dropped —
 * and a track record silently computed over a quarter of the requested window is
 * the same failure as the one this whole module exists to expose.
 *
 * Tying it to the write interval rather than hardcoding a number means lowering the
 * interval by env narrows the servable window automatically, instead of turning a
 * once-correct constant into a quiet lie.
 */
export const SERVABLE_LOOKBACK_MS = MAX_SNAPSHOTS_PER_TOKEN * MIN_WRITE_INTERVAL_MS

const DEFAULT_LOOKBACK_MS = 24 * 60 * 60 * 1000
const DEFAULT_SIGNAL_LIMIT = 20_000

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

  const lookbackMs = o.lookbackMs ?? DEFAULT_LOOKBACK_MS
  const signals = getRecentSignals(o.limit ?? DEFAULT_SIGNAL_LIMIT, o.tokenId).filter(
    (s) => s.ts >= opts.now - lookbackMs
  )

  const snapshotsByToken = new Map<string, SnapshotRow[]>()
  for (const tokenId of new Set(signals.map((s) => s.tokenId))) {
    // getSnapshotSeries returns oldest-first, which is what nearestSnapshot needs.
    // One extra horizon of history so a signal at the very edge of the lookback
    // window can still find the price it is graded against.
    snapshotsByToken.set(
      tokenId,
      getSnapshotSeries(tokenId, lookbackMs + opts.horizonMs, MAX_SNAPSHOTS_PER_TOKEN)
    )
  }

  const outcomes = pairSignalsToOutcomes(signals, snapshotsByToken, opts)
  const episodes = groupIntoEpisodes(outcomes, opts)
  return summarizeTrackRecord(signals, outcomes, episodes, opts)
}
