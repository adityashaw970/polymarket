import type { NextApiRequest, NextApiResponse } from 'next'

import { getBookRecorder, type RecorderStatus } from '@/book-recorder'
import { isStoreReady, storeStats } from '@/store/db'
import { SERVABLE_LOOKBACK_MS, buildTrackRecord } from '@/track-record-store'
import { TRACK_RECORD_DEFAULTS, type TrackRecord } from '@/track-record'
import { createErrorResponse, createSuccessResponse } from '@/utils'

// ============================================================================
// TRACK RECORD — the evidence behind (or against) the conviction number
// ============================================================================
// The signal panel shows a score. This is the only route that says whether that
// score has ever been right. It reads what the poller already persisted and
// grades every signal against the fair value one horizon later.
//
// It is deliberately a plain request/response rather than a stream: this is a
// measurement over hours of history, and it changes on the scale of episodes,
// not ticks. Polling it every second would burn CPU re-deriving the same answer.
//
// The numbers here are the gate on live order placement. `sufficientToCalibrate`
// false means the composite has not earned the right to size a real position,
// and the honest response to that is a banner, not a hidden default.

export const config = {
  // A day of 1s snapshots is ~86k rows per token. The pairing is a binary search
  // per signal so it is fast, but the read itself can be large.
  maxDuration: 30,
}

const DEFAULT_LOOKBACK_MS = 24 * 60 * 60 * 1000

/**
 * The ceiling is what the store can serve, not what retention keeps.
 *
 * Snapshots are retained for seven days, but the recorder writes about one row a
 * second and the per-token read cap converts that into roughly 55 hours. Accepting
 * a seven-day request would return a record computed over the most recent quarter of
 * it, labelled as seven days. Clamping is the honest answer; the caller sees the
 * window it actually got.
 */
const MAX_LOOKBACK_MS = SERVABLE_LOOKBACK_MS
const MAX_SIGNALS = 20_000

/** A bounded number from the query string, or the fallback. */
function clampedNum(raw: unknown, fallback: number, min: number, max: number): number {
  const v = Number(Array.isArray(raw) ? raw[0] : raw)
  if (!Number.isFinite(v)) return fallback
  return Math.min(max, Math.max(min, v))
}

function firstString(raw: unknown): string | undefined {
  const v = Array.isArray(raw) ? raw[0] : raw
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

export interface TrackRecordResponse {
  /** The window actually measured, after clamping. */
  lookbackMs: number
  /** The longest window the store can serve at the current write rate. */
  maxLookbackMs: number
  trackRecord: TrackRecord
  /** How much history exists at all, so an empty record can be explained. */
  store: ReturnType<typeof storeStats>
  /**
   * Whether placing live orders on this signal is defensible yet.
   *
   * Mirrors `trackRecord.sufficientToCalibrate` under a name that says what it is
   * for. The executor reads this, not the score.
   */
  clearedForLiveOrders: boolean
  /**
   * Whether history is still being recorded, and densely enough to grade against.
   *
   * Here rather than only on `/api/live-orderbook` because this is the route that
   * gets asked why the record is empty, and there are four different answers that
   * look identical without it: nothing is being recorded, recording is too sparse to
   * pair, the signals are simply still inside their horizon, or the pairing is
   * genuinely failing. The first two are recording faults and the last two are not.
   *
   * Measured against `toleranceMs` below — the tolerance THIS request used, not the
   * default. Asking "is the cadence good enough" against any other tolerance is how
   * a 20.9s median passed for fine against a 20s one.
   *
   * Read-only: `status()` renews no leases. Opening this panel must not be what
   * causes a market to be recorded, or the readout would be reporting on itself.
   */
  recording: RecorderStatus
  /** The pairing tolerance used, so `recording.tokens[].scoreable` can be read. */
  toleranceMs: number
}

export default function handler(
  req: NextApiRequest,
  res: NextApiResponse
) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET')
    return res.status(405).json(createErrorResponse('Method not allowed'))
  }

  // An unwritable store is not an empty track record — it is a broken audit
  // trail, and the two must not read the same on the page. Order placement
  // already refuses without the store; saying so here makes the cause visible.
  if (!isStoreReady()) {
    return res.status(503).json(
      createErrorResponse(
        'Signal store unavailable — no history is being recorded, so nothing can be measured. ' +
          'Check write access to the data directory.'
      )
    )
  }

  try {
    const lookbackMs = clampedNum(req.query.lookbackMs, DEFAULT_LOOKBACK_MS, 60_000, MAX_LOOKBACK_MS)
    const horizonMs = clampedNum(req.query.horizonMs, TRACK_RECORD_DEFAULTS.horizonMs, 5_000, 3_600_000)

    // Tolerance scales with the horizon rather than sitting at a fixed 20s: at a
    // 10s horizon a 20s tolerance would let the exit snapshot land before the
    // entry one, scoring a move that ran the other way. Hoisted out of the call
    // because the recording verdict has to be measured against this exact value.
    const toleranceMs = Math.min(TRACK_RECORD_DEFAULTS.toleranceMs, Math.floor(horizonMs / 4))

    const trackRecord = buildTrackRecord({
      lookbackMs,
      horizonMs,
      toleranceMs,
      episodeGapMs: clampedNum(
        req.query.episodeGapMs,
        TRACK_RECORD_DEFAULTS.episodeGapMs,
        1_000,
        3_600_000
      ),
      limit: clampedNum(req.query.limit, MAX_SIGNALS, 1, MAX_SIGNALS),
      tokenId: firstString(req.query.tokenId),
    })

    const body: TrackRecordResponse = {
      lookbackMs,
      maxLookbackMs: MAX_LOOKBACK_MS,
      trackRecord,
      store: storeStats(),
      clearedForLiveOrders: trackRecord.sufficientToCalibrate,
      recording: getBookRecorder().status(toleranceMs),
      toleranceMs,
    }

    // Short cache: the answer moves per episode, and a client that re-renders on
    // every signal tick should not re-run the pairing.
    res.setHeader('Cache-Control', 'private, max-age=10')
    return res.status(200).json(createSuccessResponse(body))
  } catch (err) {
    console.error('[track-record] failed to build:', err)
    return res
      .status(500)
      .json(createErrorResponse(err instanceof Error ? err.message : 'Failed to build track record'))
  }
}
