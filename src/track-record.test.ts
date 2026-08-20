import { describe, expect, it } from 'vitest'

import type { SignalRow, SnapshotRow } from './store/db'
import {
  MIN_EPISODES_FOR_CONFIDENCE,
  TRACK_RECORD_DEFAULTS,
  groupIntoEpisodes,
  nearestSnapshot,
  pairSignalsToOutcomes,
  summarizeTrackRecord,
  type TrackRecordOptions,
} from './track-record'

const T = 'token-a'
const NOW = 10_000_000

const OPTS: TrackRecordOptions = { ...TRACK_RECORD_DEFAULTS, now: NOW }

function snap(ts: number, fairValue: number): SnapshotRow {
  return {
    tokenId: T,
    ts,
    mid: fairValue,
    fairValue,
    microPrice: fairValue,
    imbTop10: 0,
    bidUsd10: 1000,
    askUsd10: 1000,
    spread: 0.01,
    bestBid: fairValue - 0.005,
    bestAsk: fairValue + 0.005,
    bookHash: `h${ts}`,
  }
}

function sig(ts: number, direction: SignalRow['direction'], score: number, tokenId = T): SignalRow {
  return { tokenId, ts, direction, score, gatesJson: '[]', regime: 'TRENDING', acted: false, engine: 'flow' }
}

/** A dense series so snapshot lookup is never the thing under test. */
function series(fromTs: number, toTs: number, priceAt: (ts: number) => number): SnapshotRow[] {
  const out: SnapshotRow[] = []
  for (let ts = fromTs; ts <= toTs; ts += 1_000) out.push(snap(ts, priceAt(ts)))
  return out
}

describe('nearestSnapshot', () => {
  const s = [snap(1_000, 0.5), snap(2_000, 0.51), snap(9_000, 0.6)]

  it('finds an exact hit', () => {
    expect(nearestSnapshot(s, 2_000, 500)?.snapshot.ts).toBe(2_000)
  })

  it('prefers the closer of the two neighbours, in either direction', () => {
    expect(nearestSnapshot(s, 2_300, 5_000)?.snapshot.ts).toBe(2_000)
    expect(nearestSnapshot(s, 8_000, 5_000)?.snapshot.ts).toBe(9_000)
  })

  it('reports how far off it was', () => {
    expect(nearestSnapshot(s, 2_400, 5_000)?.offsetMs).toBe(400)
  })

  // Without this, a 7-second hole in the history would let an unrelated later price
  // stand in for the horizon price, attributing a drift the signal never predicted.
  it('refuses a match outside tolerance', () => {
    expect(nearestSnapshot(s, 5_000, 1_000)).toBeNull()
  })

  it('handles the ends of the series and the empty case', () => {
    expect(nearestSnapshot(s, 0, 2_000)?.snapshot.ts).toBe(1_000)
    expect(nearestSnapshot(s, 100_000, 1_000)).toBeNull()
    expect(nearestSnapshot([], 1_000, 1_000)).toBeNull()
  })
})

describe('pairSignalsToOutcomes — direction', () => {
  const rising = new Map([[T, series(0, 400_000, (ts) => 0.5 + ts / 10_000_000)]])

  it('scores a BUY into a rising market as positive', () => {
    const [o] = pairSignalsToOutcomes([sig(100_000, 'BUY', 80)], rising, OPTS)
    expect(o.resolved).toBe(true)
    // 120s at +1e-7/ms = +0.012 => +1.2c
    expect(o.edgeCents).toBeCloseTo(1.2, 6)
  })

  // The sign convention is the entire point of the module. A SELL that was right
  // must score positive, or every short signal would be graded as a loss and the
  // weights would be calibrated backwards.
  it('scores a SELL into a rising market as negative', () => {
    const [o] = pairSignalsToOutcomes([sig(100_000, 'SELL', 80)], rising, OPTS)
    expect(o.edgeCents).toBeCloseTo(-1.2, 6)
  })

  it('scores a SELL into a falling market as positive', () => {
    const falling = new Map([[T, series(0, 400_000, (ts) => 0.9 - ts / 10_000_000)]])
    const [o] = pairSignalsToOutcomes([sig(100_000, 'SELL', 80)], falling, OPTS)
    expect(o.edgeCents).toBeCloseTo(1.2, 6)
  })
})

describe('pairSignalsToOutcomes — refusals', () => {
  const dense = new Map([[T, series(0, NOW, () => 0.5)]])

  // Counting a 30-second-old signal as a 0.0c outcome would drag every mean toward
  // zero and make a working signal look flat. It is pending, not wrong.
  it('marks a signal inside its horizon as pending, not as zero edge', () => {
    const [o] = pairSignalsToOutcomes([sig(NOW - 30_000, 'BUY', 80)], dense, OPTS)
    expect(o.resolved).toBe(false)
    expect(o.edgeCents).toBeNull()
    expect(o.unresolvedReason).toContain('Horizon not elapsed')
  })

  it('blames the clock rather than the store when both could apply', () => {
    // Signal is recent AND the series stops early. The honest reason is the horizon.
    const short = new Map([[T, series(0, 1000, () => 0.5)]])
    const [o] = pairSignalsToOutcomes([sig(NOW - 1_000, 'BUY', 80)], short, OPTS)
    expect(o.unresolvedReason).toContain('Horizon not elapsed')
  })

  it('reports a gap in history distinctly from a pending horizon', () => {
    const gappy = new Map([[T, [snap(100_000, 0.5), snap(900_000, 0.7)]]])
    const [o] = pairSignalsToOutcomes([sig(100_000, 'BUY', 80)], gappy, OPTS)
    expect(o.resolved).toBe(false)
    expect(o.entryFairValue).toBe(0.5)
    expect(o.unresolvedReason).toContain('Gap in stored history')
  })

  it('reports a token with no stored history at all', () => {
    const [o] = pairSignalsToOutcomes([sig(100_000, 'BUY', 80, 'other')], dense, OPTS)
    expect(o.unresolvedReason).toContain('No stored book history')
  })

  it('keeps FLAT prices but refuses to score a direction it does not have', () => {
    const [o] = pairSignalsToOutcomes([sig(100_000, 'FLAT', 10)], dense, OPTS)
    expect(o.entryFairValue).toBe(0.5)
    expect(o.exitFairValue).toBe(0.5)
    expect(o.edgeCents).toBeNull()
    expect(o.unresolvedReason).toContain('no signed move')
  })
})

describe('groupIntoEpisodes', () => {
  const flat = new Map([[T, series(0, NOW, () => 0.5)]])

  // The illusion this prevents: the pipeline fires every poll, so one setup writes
  // dozens of near-identical rows. Averaging over rows reports a sample size that
  // does not exist.
  it('collapses a run of same-direction polls into one observation', () => {
    const signals = Array.from({ length: 40 }, (_, i) => sig(100_000 + i * 1_000, 'BUY', 80))
    const eps = groupIntoEpisodes(pairSignalsToOutcomes(signals, flat, OPTS), OPTS)
    expect(eps).toHaveLength(1)
    expect(eps[0].signalCount).toBe(40)
    expect(eps[0].firstTs).toBe(100_000)
    expect(eps[0].lastTs).toBe(139_000)
  })

  it('starts a new episode when the direction flips', () => {
    const eps = groupIntoEpisodes(
      pairSignalsToOutcomes([sig(100_000, 'BUY', 80), sig(101_000, 'SELL', 80)], flat, OPTS),
      OPTS
    )
    expect(eps).toHaveLength(2)
  })

  it('starts a new episode after a gap', () => {
    const eps = groupIntoEpisodes(
      pairSignalsToOutcomes(
        [sig(100_000, 'BUY', 80), sig(100_000 + OPTS.episodeGapMs + 1_000, 'BUY', 80)],
        flat,
        OPTS
      ),
      OPTS
    )
    expect(eps).toHaveLength(2)
  })

  it('never merges two tokens into one episode', () => {
    const both = new Map([
      [T, series(0, NOW, () => 0.5)],
      ['token-b', series(0, NOW, () => 0.5).map((s) => ({ ...s, tokenId: 'token-b' }))],
    ])
    const eps = groupIntoEpisodes(
      pairSignalsToOutcomes([sig(100_000, 'BUY', 80), sig(100_500, 'BUY', 80, 'token-b')], both, OPTS),
      OPTS
    )
    expect(eps).toHaveLength(2)
  })

  // Grading the entry on the peak score the episode later reached is hindsight: you
  // cannot act on a conviction that has not happened yet.
  it('grades the episode on the conviction at entry, tracking the peak separately', () => {
    const signals = [sig(100_000, 'BUY', 60), sig(101_000, 'BUY', 95), sig(102_000, 'BUY', 90)]
    const eps = groupIntoEpisodes(pairSignalsToOutcomes(signals, flat, OPTS), OPTS)
    expect(eps[0].entryScore).toBe(60)
    expect(eps[0].peakScore).toBe(95)
  })
})

describe('summarizeTrackRecord', () => {
  /** n independent BUY episodes, each `edge` cents right, spaced past the gap. */
  function episodesWith(n: number, score: number, edgePerCent: number) {
    const spacing = OPTS.episodeGapMs + 10_000
    const signals: SignalRow[] = []
    const snaps: SnapshotRow[] = []
    for (let i = 0; i < n; i++) {
      const ts = 100_000 + i * spacing
      signals.push(sig(ts, 'BUY', score))
      snaps.push(snap(ts, 0.5))
      snaps.push(snap(ts + OPTS.horizonMs, 0.5 + edgePerCent / 100))
    }
    snaps.sort((a, b) => a.ts - b.ts)
    return { signals, map: new Map([[T, snaps]]) }
  }

  it('reports episodes as the sample size and signal rows as disclosure', () => {
    const rows = Array.from({ length: 50 }, (_, i) => sig(100_000 + i * 1_000, 'BUY', 80))
    const map = new Map([[T, series(0, NOW, () => 0.5)]])
    const outcomes = pairSignalsToOutcomes(rows, map, OPTS)
    const eps = groupIntoEpisodes(outcomes, OPTS)
    const tr = summarizeTrackRecord(rows, outcomes, eps, OPTS)

    expect(tr.episodes).toBe(1)
    expect(tr.overall.resolvedEpisodes).toBe(1)
    expect(tr.overall.signals).toBe(50)
    expect(tr.verdict).toContain('not a sample size')
  })

  it('computes mean, median and hit rate over resolved episodes', () => {
    const { signals, map } = episodesWith(10, 80, 2)
    const outcomes = pairSignalsToOutcomes(signals, map, OPTS)
    const tr = summarizeTrackRecord(signals, outcomes, groupIntoEpisodes(outcomes, OPTS), OPTS)

    expect(tr.overall.resolvedEpisodes).toBe(10)
    expect(tr.overall.meanEdgeCents).toBeCloseTo(2, 6)
    expect(tr.overall.medianEdgeCents).toBeCloseTo(2, 6)
    expect(tr.overall.hitRate).toBe(1)
  })

  it('buckets by conviction at entry', () => {
    const a = episodesWith(4, 45, 1)
    const b = episodesWith(4, 90, 3)
    // Shift b past a so the episodes cannot merge.
    const shift = 5_000_000
    const bSignals = b.signals.map((s) => ({ ...s, ts: s.ts + shift }))
    const bSnaps = (b.map.get(T) as SnapshotRow[]).map((s) => ({ ...s, ts: s.ts + shift }))
    const signals = [...a.signals, ...bSignals]
    const map = new Map([[T, [...(a.map.get(T) as SnapshotRow[]), ...bSnaps].sort((x, y) => x.ts - y.ts)]])

    const outcomes = pairSignalsToOutcomes(signals, map, OPTS)
    const tr = summarizeTrackRecord(signals, outcomes, groupIntoEpisodes(outcomes, OPTS), OPTS)

    const low = tr.buckets.find((x) => x.min === 40)
    const high = tr.buckets.find((x) => x.min === 85)
    expect(low?.resolvedEpisodes).toBe(4)
    expect(high?.resolvedEpisodes).toBe(4)
    expect(low?.meanEdgeCents).toBeCloseTo(1, 6)
    expect(high?.meanEdgeCents).toBeCloseTo(3, 6)
  })

  it('flags a bucket below the episode floor as underpowered', () => {
    const { signals, map } = episodesWith(5, 90, 3)
    const outcomes = pairSignalsToOutcomes(signals, map, OPTS)
    const tr = summarizeTrackRecord(signals, outcomes, groupIntoEpisodes(outcomes, OPTS), OPTS)
    expect(tr.overall.underpowered).toBe(true)
    expect(tr.sufficientToCalibrate).toBe(false)
    expect(tr.verdict).toContain('anecdote')
  })

  // A large, consistent, well-ordered sample is the only thing that should unlock
  // calibration — and it still has to say the edge is on mid-price, not profit.
  it('permits calibration on a large ordered sample', () => {
    const n = MIN_EPISODES_FOR_CONFIDENCE + 5
    const spacing = OPTS.episodeGapMs + 10_000
    const signals: SignalRow[] = []
    const snaps: SnapshotRow[] = []
    let ts = 100_000
    for (let i = 0; i < n; i++) {
      // 90-conviction episodes earn ~3c, 60-conviction earn ~1c. Alternating jitter
      // keeps the variance non-zero so the standard error is real.
      const jitter = i % 2 === 0 ? 0.2 : -0.2
      signals.push(sig(ts, 'BUY', 90))
      snaps.push(snap(ts, 0.5), snap(ts + OPTS.horizonMs, 0.5 + (3 + jitter) / 100))
      ts += spacing
      signals.push(sig(ts, 'BUY', 60))
      snaps.push(snap(ts, 0.5), snap(ts + OPTS.horizonMs, 0.5 + (1 + jitter) / 100))
      ts += spacing
    }
    snaps.sort((a, b) => a.ts - b.ts)
    const map = new Map([[T, snaps]])

    const outcomes = pairSignalsToOutcomes(signals, map, OPTS)
    const tr = summarizeTrackRecord(signals, outcomes, groupIntoEpisodes(outcomes, OPTS), OPTS)

    expect(tr.sufficientToCalibrate).toBe(true)
    expect(tr.verdict).toContain('round-trip cost')
  })

  // Ordering is the check that is easy to skip and the one that matters most: a
  // signal whose 85+ bucket earns no more than its 55-69 bucket is a constant with
  // noise on top, and weighting it more heavily just sizes up a coin flip.
  it('refuses calibration when conviction does not order the outcomes', () => {
    const n = MIN_EPISODES_FOR_CONFIDENCE + 5
    const spacing = OPTS.episodeGapMs + 10_000
    const signals: SignalRow[] = []
    const snaps: SnapshotRow[] = []
    let ts = 100_000
    for (let i = 0; i < n; i++) {
      const jitter = i % 2 === 0 ? 0.2 : -0.2
      signals.push(sig(ts, 'BUY', 90))
      snaps.push(snap(ts, 0.5), snap(ts + OPTS.horizonMs, 0.5 + (2 + jitter) / 100))
      ts += spacing
      // The lower bucket does BETTER. Same total edge, no ordering.
      signals.push(sig(ts, 'BUY', 60))
      snaps.push(snap(ts, 0.5), snap(ts + OPTS.horizonMs, 0.5 + (4 + jitter) / 100))
      ts += spacing
    }
    snaps.sort((a, b) => a.ts - b.ts)
    const map = new Map([[T, snaps]])

    const outcomes = pairSignalsToOutcomes(signals, map, OPTS)
    const tr = summarizeTrackRecord(signals, outcomes, groupIntoEpisodes(outcomes, OPTS), OPTS)

    expect(tr.overall.meanEdgeCents).toBeGreaterThan(0)
    expect(tr.sufficientToCalibrate).toBe(false)
    expect(tr.verdict).toContain('higher conviction did not out-earn lower conviction')
  })

  it('separates pending from unmatched instead of pooling both as failures', () => {
    const gappy = new Map([[T, [snap(100_000, 0.5), snap(900_000, 0.7)]]])
    const signals = [
      sig(100_000, 'BUY', 80),               // entry found, exit gap
      sig(NOW - 10_000, 'BUY', 80),          // horizon not elapsed
    ]
    const outcomes = pairSignalsToOutcomes(signals, gappy, OPTS)
    const tr = summarizeTrackRecord(signals, outcomes, groupIntoEpisodes(outcomes, OPTS), OPTS)

    expect(tr.resolvedEpisodes).toBe(0)
    expect(tr.pendingEpisodes).toBe(1)
    expect(tr.unmatchedEpisodes).toBe(1)
  })

  it('says so plainly when there is nothing to report', () => {
    const tr = summarizeTrackRecord([], [], [], OPTS)
    expect(tr.episodes).toBe(0)
    expect(tr.sufficientToCalibrate).toBe(false)
    expect(tr.verdict).toContain('No directional signals stored yet')
  })
})
