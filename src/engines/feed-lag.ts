// ============================================================================
// FEED-TO-BOOK LAG MEASUREMENT ENGINE (§6.3)
// ============================================================================
// Measures the real empirical time offset between exogenous score/match feed
// events (`t_feed`) and significant CLOB midpoint jumps (`t_book`):
//
//   lagMs = t_book - t_feed
//
//   - Positive median lag (e.g. +1,800ms): our feed fires BEFORE the CLOB book
//     reprices -> `modelLeadsBook = true` (taker edges after delay can exist).
//   - Negative median lag (e.g. -2,300ms): the CLOB book ALREADY reacted BEFORE
//     our free score feed updated -> `modelLeadsBook = false` (do NOT snipe!).
//
// Pure leaf module (zero imports from other engines).
// ============================================================================

export interface FeedEvent {
  ts: number
  label: string
  deltaProbCents?: number
}

export interface BookJump {
  ts: number
  deltaMidCents: number
  midAfter: number
}

export interface FeedLagPair {
  feedTs: number
  bookTs: number
  lagMs: number
  label: string
  deltaMidCents: number
}

export type FeedLagStatus = 'FEED_LEADS' | 'BOOK_LEADS' | 'SYNCED' | 'UNMEASURED'

export interface FeedLagStats {
  status: FeedLagStatus
  /** True ONLY when samples >= minSamples and medianLagMs >= +300ms. */
  modelLeadsBook: boolean
  samples: number
  /** Positive = book moved AFTER our feed (feed leads); negative = book moved BEFORE our feed. */
  medianLagMs: number | null
  meanLagMs: number | null
  p25LagMs: number | null
  p75LagMs: number | null
  lastLagMs: number | null
  recentPairs: FeedLagPair[]
  badgeText: string
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0
  if (sorted.length === 1) return sorted[0]
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  if (lo === hi) return sorted[lo]
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

/**
 * Pair exogenous feed events 1-to-1 with nearest CLOB midpoint jumps within
 * `maxPairWindowMs` (greedy closest-in-time) and measure `lagMs = t_book - t_feed`.
 */
export function computeFeedLagStats(
  feedEvents: FeedEvent[],
  bookJumps: BookJump[],
  opts?: {
    maxPairWindowMs?: number
    leadThresholdMs?: number
    minSamples?: number
  },
): FeedLagStats {
  const maxPairWindowMs = opts?.maxPairWindowMs ?? 15_000
  const leadThresholdMs = opts?.leadThresholdMs ?? 300
  const minSamples = opts?.minSamples ?? 2

  if (feedEvents.length === 0 || bookJumps.length === 0) {
    return {
      status: 'UNMEASURED',
      modelLeadsBook: false,
      samples: 0,
      medianLagMs: null,
      meanLagMs: null,
      p25LagMs: null,
      p75LagMs: null,
      lastLagMs: null,
      recentPairs: [],
      badgeText: 'Feed lag: measuring...',
    }
  }

  // Build candidate pairings within maxPairWindowMs and claim greedily by smallest |lag|
  const candidates: Array<{
    fIdx: number
    jIdx: number
    absLag: number
    pair: FeedLagPair
  }> = []

  for (let fIdx = 0; fIdx < feedEvents.length; fIdx++) {
    const f = feedEvents[fIdx]
    for (let jIdx = 0; jIdx < bookJumps.length; jIdx++) {
      const j = bookJumps[jIdx]
      const lagMs = j.ts - f.ts
      const absLag = Math.abs(lagMs)
      if (absLag <= maxPairWindowMs) {
        candidates.push({
          fIdx,
          jIdx,
          absLag,
          pair: {
            feedTs: f.ts,
            bookTs: j.ts,
            lagMs,
            label: f.label,
            deltaMidCents: j.deltaMidCents,
          },
        })
      }
    }
  }

  candidates.sort((a, b) => a.absLag - b.absLag)

  const usedF = new Set<number>()
  const usedJ = new Set<number>()
  const pairs: FeedLagPair[] = []

  for (const c of candidates) {
    if (usedF.has(c.fIdx) || usedJ.has(c.jIdx)) continue
    usedF.add(c.fIdx)
    usedJ.add(c.jIdx)
    pairs.push(c.pair)
  }

  pairs.sort((a, b) => a.feedTs - b.feedTs)
  const samples = pairs.length

  if (samples === 0) {
    return {
      status: 'UNMEASURED',
      modelLeadsBook: false,
      samples: 0,
      medianLagMs: null,
      meanLagMs: null,
      p25LagMs: null,
      p75LagMs: null,
      lastLagMs: null,
      recentPairs: [],
      badgeText: 'Feed lag: measuring...',
    }
  }

  const lags = pairs.map((p) => p.lagMs)
  const sortedLags = [...lags].sort((a, b) => a - b)
  const medianLagMs = Math.round(quantile(sortedLags, 0.5))
  const meanLagMs = Math.round(lags.reduce((s, v) => s + v, 0) / samples)
  const p25LagMs = Math.round(quantile(sortedLags, 0.25))
  const p75LagMs = Math.round(quantile(sortedLags, 0.75))
  const lastLagMs = pairs[pairs.length - 1].lagMs

  if (samples < minSamples) {
    return {
      status: 'UNMEASURED',
      modelLeadsBook: false,
      samples,
      medianLagMs,
      meanLagMs,
      p25LagMs,
      p75LagMs,
      lastLagMs,
      recentPairs: pairs.slice(-10),
      badgeText: `Feed lag: ${samples} sample (${medianLagMs >= 0 ? '+' : '−'}${(Math.abs(medianLagMs) / 1000).toFixed(1)}s)`,
    }
  }

  let status: FeedLagStatus
  let modelLeadsBook = false
  let badgeText: string

  if (medianLagMs >= leadThresholdMs) {
    status = 'FEED_LEADS'
    modelLeadsBook = true
    badgeText = `Feed +${(medianLagMs / 1000).toFixed(1)}s ahead of book (n=${samples})`
  } else if (medianLagMs <= -leadThresholdMs) {
    status = 'BOOK_LEADS'
    modelLeadsBook = false
    badgeText = `Feed −${(Math.abs(medianLagMs) / 1000).toFixed(1)}s behind book (n=${samples})`
  } else {
    status = 'SYNCED'
    modelLeadsBook = false
    badgeText = `Feed synced (±${(Math.abs(medianLagMs) / 1000).toFixed(1)}s, n=${samples})`
  }

  return {
    status,
    modelLeadsBook,
    samples,
    medianLagMs,
    meanLagMs,
    p25LagMs,
    p75LagMs,
    lastLagMs,
    recentPairs: pairs.slice(-10),
    badgeText,
  }
}

/**
 * Stateful session tracker pairing live score changes against CLOB midpoint jumps.
 */
export class FeedLagTracker {
  private readonly minJumpCents: number
  private readonly refractoryMs: number
  private readonly anchorWindowMs: number
  private feedEvents: FeedEvent[] = []
  private bookJumps: BookJump[] = []
  private midAnchor: { ts: number; mid: number } | null = null
  private lastJumpTs = 0
  private lastFeedLabel: { label: string; ts: number } | null = null

  constructor(opts?: { minJumpCents?: number; refractoryMs?: number; anchorWindowMs?: number }) {
    this.minJumpCents = opts?.minJumpCents ?? 1.8
    this.refractoryMs = opts?.refractoryMs ?? 1_500
    this.anchorWindowMs = opts?.anchorWindowMs ?? 3_000
  }

  recordFeedEvent(ts: number, label: string, deltaProbCents?: number): void {
    if (!Number.isFinite(ts) || !label) return
    if (this.lastFeedLabel && this.lastFeedLabel.label === label && ts - this.lastFeedLabel.ts < 500) {
      return
    }
    this.lastFeedLabel = { label, ts }
    this.feedEvents.push({ ts, label, deltaProbCents })
    if (this.feedEvents.length > 60) this.feedEvents.shift()
  }

  recordMidUpdate(ts: number, mid: number): void {
    if (!Number.isFinite(ts) || !Number.isFinite(mid) || mid <= 0 || mid >= 1) return
    if (!this.midAnchor) {
      this.midAnchor = { ts, mid }
      return
    }

    const deltaCents = (mid - this.midAnchor.mid) * 100
    if (Math.abs(deltaCents) >= this.minJumpCents && ts - this.lastJumpTs >= this.refractoryMs) {
      this.recordBookJump(ts, Number(deltaCents.toFixed(2)), mid)
      this.lastJumpTs = ts
      this.midAnchor = { ts, mid }
      return
    }

    if (ts - this.midAnchor.ts >= this.anchorWindowMs) {
      this.midAnchor = { ts, mid }
    }
  }

  recordBookJump(ts: number, deltaMidCents: number, midAfter: number): void {
    if (!Number.isFinite(ts) || !Number.isFinite(deltaMidCents)) return
    this.bookJumps.push({ ts, deltaMidCents, midAfter })
    if (this.bookJumps.length > 120) this.bookJumps.shift()
  }

  snapshot(opts?: { maxPairWindowMs?: number; leadThresholdMs?: number; minSamples?: number }): FeedLagStats {
    return computeFeedLagStats(this.feedEvents, this.bookJumps, opts)
  }

  reset(): void {
    this.feedEvents = []
    this.bookJumps = []
    this.midAnchor = null
    this.lastJumpTs = 0
    this.lastFeedLabel = null
  }
}
