import { FactorAttributionTracker, type PriceDriversReport } from './factor-attribution'
import { FeedLagTracker, type FeedLagStats } from './feed-lag'
import { MarkoutTracker, type MarkoutSummary } from './markouts'
import { mergeComplementBook } from './quant-alpha'
import { detectMarketRegime, type MarketRegime } from './regime'
import { RobustImbalanceTracker } from './robust-imbalance'
import { TruthKalmanFilter, type TruthEstimate } from './truth-engine'
import { WalletSkillTracker, type WalletSkillReport, type WalletTradeInput } from './wallet-skill'
import type { PriceLevel } from '../types'

/**
 * Deterministic Replay Clock & End-to-End Offline Replay / Calibration Engine (§8.1 & §4.3)
 * =========================================================================================
 * Replays raw event-sourced WS wire frames (`clob_book`, `clob_price_change`,
 * `clob_last_trade_price`, `clob_tick_size_change`) plus exogenous live feed events
 * (`feed_score`, `feed_odds`) chronologically through a monotonic virtual clock (`ReplayClock`),
 * running all production engines unchanged and grading Truth Engine vs raw midpoint on
 * 30s forward log-loss, Brier score, reliability bins, and disagreement accuracy.
 */

export interface Clock {
  now(): number
}

export const SystemClock: Clock = {
  now: () => Date.now(),
}

interface ScheduledTimer {
  id: number
  dueAt: number
  fn: () => void
  cancelled: boolean
}

/**
 * Deterministic monotonic virtual clock supporting chronological timer dispatch.
 */
export class ReplayClock implements Clock {
  private currentMs: number
  private nextTimerId = 1
  private readonly timers: ScheduledTimer[] = []

  constructor(initialMs = 0) {
    this.currentMs = Number.isFinite(initialMs) ? initialMs : 0
  }

  now(): number {
    return this.currentMs
  }

  set(ts: number): void {
    if (!Number.isFinite(ts)) return
    const target = ts < this.currentMs ? this.currentMs : ts
    // Dispatch any timers with dueAt <= target in exact (dueAt, id) chronological order
    while (true) {
      let nextIdx = -1
      for (let i = 0; i < this.timers.length; i++) {
        const tm = this.timers[i]
        if (tm.cancelled) continue
        if (tm.dueAt <= target) {
          if (
            nextIdx === -1 ||
            tm.dueAt < this.timers[nextIdx].dueAt ||
            (tm.dueAt === this.timers[nextIdx].dueAt && tm.id < this.timers[nextIdx].id)
          ) {
            nextIdx = i
          }
        }
      }
      if (nextIdx === -1) break
      const tm = this.timers[nextIdx]
      this.timers.splice(nextIdx, 1)
      if (tm.cancelled) continue
      if (tm.dueAt > this.currentMs) this.currentMs = tm.dueAt
      tm.fn()
    }
    if (target > this.currentMs) {
      this.currentMs = target
    }
  }

  advance(deltaMs: number): number {
    if (!Number.isFinite(deltaMs) || deltaMs <= 0) return this.currentMs
    this.set(this.currentMs + deltaMs)
    return this.currentMs
  }

  schedule(delayMs: number, fn: () => void): () => void {
    const delay = Math.max(0, Number.isFinite(delayMs) ? delayMs : 0)
    const timer: ScheduledTimer = {
      id: this.nextTimerId++,
      dueAt: this.currentMs + delay,
      fn,
      cancelled: false,
    }
    this.timers.push(timer)
    return () => {
      timer.cancelled = true
    }
  }
}

export type RecordedEventKind =
  | 'clob_book'
  | 'clob_price_change'
  | 'clob_last_trade_price'
  | 'clob_tick_size_change'
  | 'feed_score'
  | 'feed_odds'
  | 'regime_marker'

export interface RecordedEvent<T = unknown> {
  seq?: number
  arrivalTs: number
  venueTs?: number | null
  kind: RecordedEventKind
  scopeId: string
  payload: T
}

export interface FeedScorePayload {
  gameModelProb: number
  scoreSig?: string
  isLive?: boolean
  secondsDelay?: number
}

export interface FeedOddsPayload {
  refOddsProb: number
  source?: string
}

export interface ReplayConfig {
  tokenId: string
  complementTokenId?: string | null
  category?: 'ESPORTS' | 'SPORTS' | 'GENERAL'
  evalHorizonMs?: number
  disagreementMinCents?: number
  resolvedOutcome?: 0 | 1 | null
  secondsDelay?: number
  onStep?: (step: ReplayStepSnapshot) => void
}

export interface ReplayStepSnapshot {
  ts: number
  mid: number
  truthFair: number
  truthSigmaCents: number
  spread: number
  robustImbalance: number
  ofiZScore: number
  regime: MarketRegime
}

export interface ReliabilityBin {
  binIdx: number
  rangeLabel: string
  count: number
  meanPredicted: number
  meanRealized: number
  absError: number
}

export interface ReplayCalibrationSummary {
  horizonMs: number
  scoredSteps: number
  truthLogLoss: number
  midLogLoss: number
  logLossImprovement: number
  truthBeatsMidOnLogLoss: boolean
  truthBrier: number
  midBrier: number
  disagreementCount: number
  truthRightCount: number
  truthRightPct: number | null
  reliabilityBins: ReliabilityBin[]
}

export interface ReplayResult {
  eventsProcessed: number
  stepsCount: number
  durationMs: number
  finalClockMs: number
  finalMid: number | null
  finalTruth: TruthEstimate | null
  calibration: ReplayCalibrationSummary
  priceDrivers: PriceDriversReport | null
  markouts: MarkoutSummary
  feedLag: FeedLagStats
  walletSkill: WalletSkillReport
}

function clampVal(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo
  return v < lo ? lo : v > hi ? hi : v
}

function numVal(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string' || v.length === 0) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/**
 * Strictly proper binary cross-entropy loss valid for both binary {0,1} outcomes
 * and soft forward-midpoint targets y ∈ (0, 1).
 */
export function binaryLogLoss(predProb: number, realizedTarget: number): number {
  const p = clampVal(predProb, 1e-4, 1 - 1e-4)
  const y = clampVal(realizedTarget, 0, 1)
  return -(y * Math.log(p) + (1 - y) * Math.log(1 - p))
}

/**
 * Evaluates replayed TruthEngine estimates against raw midpoint on log-loss, Brier,
 * 10-bin reliability, and Model-vs-Market disagreement episodes (§4.3 & §11 P2).
 */
export function computeReplayCalibration(
  steps: ReplayStepSnapshot[],
  opts?: {
    evalHorizonMs?: number
    disagreementMinCents?: number
    resolvedOutcome?: 0 | 1 | null
  }
): ReplayCalibrationSummary {
  const horizonMs = opts?.evalHorizonMs ?? 30_000
  const disagreementMinCents = opts?.disagreementMinCents ?? 1.5
  const resolvedOutcome = opts?.resolvedOutcome ?? null

  const bins = Array.from({ length: 10 }, (_, idx) => ({
    binIdx: idx,
    rangeLabel: `${idx * 10}–${(idx + 1) * 10}%`,
    count: 0,
    sumPred: 0,
    sumRealized: 0,
  }))

  let scoredSteps = 0
  let truthLlSum = 0
  let midLlSum = 0
  let truthBrierSum = 0
  let midBrierSum = 0

  let disagreementCount = 0
  let truthRightCount = 0
  let lastDisagreeTs = -Infinity
  const minDisagreeSpacing = Math.max(1_000, horizonMs / 2)

  let futPtr = 0

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]
    let realized: number | null = null

    if (resolvedOutcome != null) {
      realized = resolvedOutcome
    } else {
      const targetTs = s.ts + horizonMs
      while (futPtr < steps.length && steps[futPtr].ts < targetTs) {
        futPtr++
      }
      // Prefer sample at/after targetTs within tolerance, else slightly earlier sample >= 70% horizon
      let candidate: ReplayStepSnapshot | null = null
      if (futPtr < steps.length && steps[futPtr].ts - targetTs <= horizonMs) {
        candidate = steps[futPtr]
      } else if (futPtr > i + 1 && steps[futPtr - 1].ts - s.ts >= horizonMs * 0.7) {
        candidate = steps[futPtr - 1]
      }
      if (candidate) realized = clampVal(candidate.mid, 0.001, 0.999)
    }

    if (realized == null) continue

    scoredSteps++
    truthLlSum += binaryLogLoss(s.truthFair, realized)
    midLlSum += binaryLogLoss(s.mid, realized)

    const te = s.truthFair - realized
    const me = s.mid - realized
    truthBrierSum += te * te
    midBrierSum += me * me

    const binIdx = Math.min(9, Math.max(0, Math.floor(s.truthFair * 10)))
    bins[binIdx].count++
    bins[binIdx].sumPred += s.truthFair
    bins[binIdx].sumRealized += realized

    const diffCents = (s.truthFair - s.mid) * 100
    if (Math.abs(diffCents) >= disagreementMinCents && s.ts - lastDisagreeTs >= minDisagreeSpacing) {
      lastDisagreeTs = s.ts
      disagreementCount++
      const dir = diffCents > 0 ? 1 : -1
      if (dir * (realized - s.mid) > 0.002) {
        truthRightCount++
      }
    }
  }

  const truthLogLoss = scoredSteps > 0 ? truthLlSum / scoredSteps : 0
  const midLogLoss = scoredSteps > 0 ? midLlSum / scoredSteps : 0
  const logLossImprovement = scoredSteps > 0 ? midLogLoss - truthLogLoss : 0

  const reliabilityBins: ReliabilityBin[] = bins.map((b) => {
    const meanPredicted = b.count > 0 ? b.sumPred / b.count : 0
    const meanRealized = b.count > 0 ? b.sumRealized / b.count : 0
    return {
      binIdx: b.binIdx,
      rangeLabel: b.rangeLabel,
      count: b.count,
      meanPredicted,
      meanRealized,
      absError: b.count > 0 ? Math.abs(meanPredicted - meanRealized) : 0,
    }
  })

  return {
    horizonMs,
    scoredSteps,
    truthLogLoss,
    midLogLoss,
    logLossImprovement,
    truthBeatsMidOnLogLoss: scoredSteps > 0 && truthLogLoss < midLogLoss,
    truthBrier: scoredSteps > 0 ? truthBrierSum / scoredSteps : 0,
    midBrier: scoredSteps > 0 ? midBrierSum / scoredSteps : 0,
    disagreementCount,
    truthRightCount,
    truthRightPct: disagreementCount > 0 ? (truthRightCount / disagreementCount) * 100 : null,
    reliabilityBins,
  }
}

interface InternalReplayBook {
  bids: Map<number, number>
  asks: Map<number, number>
  bestBid: number | null
  bestAsk: number | null
}

function mapToLevels(m: Map<number, number>, desc: boolean): PriceLevel[] {
  const out: PriceLevel[] = []
  for (const [price, size] of m.entries()) {
    if (size > 0 && price > 0 && price < 1) out.push({ price, size })
  }
  out.sort((a, b) => (desc ? b.price - a.price : a.price - b.price))
  return out
}

/**
 * Deterministic event-sourced replay engine driving every live microstructure and
 * Truth Engine module from recorded frames over a monotonic `ReplayClock`.
 */
export class EventReplayEngine {
  readonly clock: ReplayClock
  private readonly cfg: ReplayConfig

  private readonly primaryBook: InternalReplayBook = {
    bids: new Map(),
    asks: new Map(),
    bestBid: null,
    bestAsk: null,
  }
  private readonly compBook: InternalReplayBook = {
    bids: new Map(),
    asks: new Map(),
    bestBid: null,
    bestAsk: null,
  }

  private readonly robustTracker = new RobustImbalanceTracker()
  private readonly markoutTracker = new MarkoutTracker()
  private readonly feedLagTracker = new FeedLagTracker()
  private readonly truthFilter = new TruthKalmanFilter()
  private readonly attributionTracker = new FactorAttributionTracker()
  private readonly walletTracker = new WalletSkillTracker()

  private readonly recentTrades: WalletTradeInput[] = []
  private readonly steps: ReplayStepSnapshot[] = []

  private currentGameProb: number | null = null
  private prevGameProb: number | null = null
  private lastScoreSig: string | null = null
  private lastFeedEventTs: number | null = null
  private currentRefOddsProb: number | null = null
  private isLiveEvent = false
  private secondsDelay: number

  private finalMid: number | null = null
  private finalTruth: TruthEstimate | null = null
  private latestPriceDrivers: PriceDriversReport | null = null
  private latestWalletReport: WalletSkillReport | null = null
  private eventsProcessed = 0
  private firstEventTs: number | null = null

  constructor(config: ReplayConfig, initialClockMs = 0) {
    this.cfg = config
    this.secondsDelay = config.secondsDelay ?? 0
    this.clock = new ReplayClock(initialClockMs)
  }

  step(ev: RecordedEvent): void {
    this.clock.set(ev.arrivalTs)
    const now = this.clock.now()
    if (this.firstEventTs === null) this.firstEventTs = now
    this.eventsProcessed++

    const isPrimary = ev.scopeId === this.cfg.tokenId
    const isComplement = Boolean(this.cfg.complementTokenId && ev.scopeId === this.cfg.complementTokenId)

    let bookUpdated = false
    let feedUpdated = false

    if (ev.kind === 'clob_book' && (isPrimary || isComplement)) {
      const target = isPrimary ? this.primaryBook : this.compBook
      this.applyBookPayload(target, ev.payload as Record<string, unknown>)
      bookUpdated = true
    } else if (ev.kind === 'clob_price_change') {
      if (this.applyPriceChangePayload(ev.payload)) {
        bookUpdated = true
      }
    } else if (ev.kind === 'clob_last_trade_price' && isPrimary) {
      this.applyTradePayload(ev.payload as Record<string, unknown>, now)
      bookUpdated = true
    } else if (ev.kind === 'feed_score') {
      this.applyFeedScorePayload(ev.payload as FeedScorePayload, now)
      feedUpdated = true
    } else if (ev.kind === 'feed_odds') {
      const p = ev.payload as FeedOddsPayload
      if (p && Number.isFinite(p.refOddsProb) && p.refOddsProb > 0 && p.refOddsProb < 1) {
        this.currentRefOddsProb = p.refOddsProb
        feedUpdated = true
      }
    }

    if (!bookUpdated && !feedUpdated) return
    this.evaluateAtCurrentState(now, bookUpdated)
  }

  run(events: RecordedEvent[]): ReplayResult {
    const ordered = events
      .map((e, idx) => ({ e, idx }))
      .sort((a, b) => {
        if (a.e.arrivalTs !== b.e.arrivalTs) return a.e.arrivalTs - b.e.arrivalTs
        const sa = a.e.seq ?? a.idx
        const sb = b.e.seq ?? b.idx
        return sa - sb
      })

    for (const item of ordered) {
      this.step(item.e)
    }
    return this.finish()
  }

  finish(): ReplayResult {
    const calibration = computeReplayCalibration(this.steps, {
      evalHorizonMs: this.cfg.evalHorizonMs,
      disagreementMinCents: this.cfg.disagreementMinCents,
      resolvedOutcome: this.cfg.resolvedOutcome,
    })

    const finalClockMs = this.clock.now()
    const durationMs = this.firstEventTs != null ? Math.max(0, finalClockMs - this.firstEventTs) : 0
    const walletSkill =
      this.latestWalletReport ??
      this.walletTracker.analyze({
        trades: this.recentTrades,
        currentMid: this.finalMid ?? 0.5,
        category: this.cfg.category ?? 'GENERAL',
        now: finalClockMs,
      })

    return {
      eventsProcessed: this.eventsProcessed,
      stepsCount: this.steps.length,
      durationMs,
      finalClockMs,
      finalMid: this.finalMid,
      finalTruth: this.finalTruth,
      calibration,
      priceDrivers: this.latestPriceDrivers,
      markouts: this.markoutTracker.snapshot(),
      feedLag: this.feedLagTracker.snapshot(),
      walletSkill,
    }
  }

  private applyBookPayload(target: InternalReplayBook, payload: Record<string, unknown>): void {
    if (!payload) return
    target.bids.clear()
    target.asks.clear()
    target.bestBid = null
    target.bestAsk = null

    const rawBids = (payload.bids as Array<{ price: unknown; size: unknown }> | undefined) ?? []
    const rawAsks = (payload.asks as Array<{ price: unknown; size: unknown }> | undefined) ?? []
    for (const l of rawBids) {
      const p = numVal(l.price)
      const s = numVal(l.size)
      if (p != null && s != null && p > 0 && p < 1 && s > 0) target.bids.set(p, s)
    }
    for (const l of rawAsks) {
      const p = numVal(l.price)
      const s = numVal(l.size)
      if (p != null && s != null && p > 0 && p < 1 && s > 0) target.asks.set(p, s)
    }
  }

  private applyPriceChangePayload(payload: unknown): boolean {
    if (!payload || typeof payload !== 'object') return false
    const obj = payload as Record<string, unknown>
    const changes = Array.isArray(obj.price_changes)
      ? (obj.price_changes as Array<Record<string, unknown>>)
      : Array.isArray(payload)
        ? (payload as Array<Record<string, unknown>>)
        : [obj]

    let touched = false
    for (const c of changes) {
      const assetId = String(c.asset_id ?? '')
      const isPrim = assetId === this.cfg.tokenId
      const isComp = Boolean(this.cfg.complementTokenId && assetId === this.cfg.complementTokenId)
      if (!isPrim && !isComp) continue

      const target = isPrim ? this.primaryBook : this.compBook
      const p = numVal(c.price)
      const s = numVal(c.size)
      if (p == null || s == null || p <= 0 || p >= 1) continue

      const sideStr = String(c.side ?? '').toUpperCase()
      const sideMap = sideStr === 'BUY' ? target.bids : sideStr === 'SELL' ? target.asks : null
      if (!sideMap) continue

      if (s <= 0) sideMap.delete(p)
      else sideMap.set(p, s)

      const bb = numVal(c.best_bid)
      const ba = numVal(c.best_ask)
      if (bb != null && bb > 0 && bb < 1) target.bestBid = bb
      if (ba != null && ba > 0 && ba < 1) target.bestAsk = ba
      touched = true
    }
    return touched
  }

  private applyTradePayload(payload: Record<string, unknown>, now: number): void {
    if (!payload) return
    const p = numVal(payload.price)
    const s = numVal(payload.size)
    const sideStr = String(payload.side ?? '').toUpperCase()
    if (p == null || s == null || p <= 0 || p >= 1 || s <= 0) return
    if (sideStr !== 'BUY' && sideStr !== 'SELL') return

    const ts = numVal(payload.timestamp) ?? now
    const normTs = ts < 1e12 ? ts * 1000 : ts

    this.markoutTracker.recordTrades([{ ts: normTs, price: p, size: s, side: sideStr }])
    this.recentTrades.push({
      proxyWallet: typeof payload.proxyWallet === 'string' ? payload.proxyWallet : undefined,
      traderName: typeof payload.traderName === 'string' ? payload.traderName : undefined,
      userUsername: typeof payload.userUsername === 'string' ? payload.userUsername : undefined,
      side: sideStr,
      price: p,
      size: s,
      timestamp: normTs,
      hashId: typeof payload.hashId === 'string' ? payload.hashId : undefined,
    })
    if (this.recentTrades.length > 300) this.recentTrades.shift()
  }

  private applyFeedScorePayload(payload: FeedScorePayload, now: number): void {
    if (!payload || !Number.isFinite(payload.gameModelProb)) return
    const p = clampVal(payload.gameModelProb, 0.002, 0.998)
    if (payload.isLive != null) this.isLiveEvent = payload.isLive
    if (payload.secondsDelay != null && Number.isFinite(payload.secondsDelay)) {
      this.secondsDelay = payload.secondsDelay
    }

    const sigChanged = Boolean(payload.scoreSig && payload.scoreSig !== this.lastScoreSig)
    const probDeltaCents = this.prevGameProb != null ? (p - this.prevGameProb) * 100 : 0

    if (sigChanged || Math.abs(probDeltaCents) >= 1.5) {
      this.feedLagTracker.recordFeedEvent(
        now,
        payload.scoreSig || `prob:${(p * 100).toFixed(1)}%`,
        probDeltaCents
      )
      this.lastFeedEventTs = now
      this.prevGameProb = p
      if (payload.scoreSig) this.lastScoreSig = payload.scoreSig
    } else if (this.prevGameProb == null) {
      this.prevGameProb = p
    }
    this.currentGameProb = p
  }

  private evaluateAtCurrentState(now: number, bookUpdated: boolean): void {
    const rawBids = mapToLevels(this.primaryBook.bids, true)
    const rawAsks = mapToLevels(this.primaryBook.asks, false)
    const hasPrimBbo =
      this.primaryBook.bestBid != null &&
      this.primaryBook.bestAsk != null &&
      this.primaryBook.bestAsk > this.primaryBook.bestBid
    const bids = hasPrimBbo
      ? rawBids.filter((l) => l.price <= this.primaryBook.bestBid! + 1e-6)
      : rawBids
    const asks = hasPrimBbo
      ? rawAsks.filter((l) => l.price >= this.primaryBook.bestAsk! - 1e-6)
      : rawAsks
    if (bids.length === 0 && asks.length === 0) return

    const hasComp = this.compBook.bids.size > 0 || this.compBook.asks.size > 0
    const rawCompBids = hasComp ? mapToLevels(this.compBook.bids, true) : []
    const rawCompAsks = hasComp ? mapToLevels(this.compBook.asks, false) : []
    const hasCompBbo =
      this.compBook.bestBid != null &&
      this.compBook.bestAsk != null &&
      this.compBook.bestAsk > this.compBook.bestBid
    const compBids = hasCompBbo
      ? rawCompBids.filter((l) => l.price <= this.compBook.bestBid! + 1e-6)
      : rawCompBids
    const compAsks = hasCompBbo
      ? rawCompAsks.filter((l) => l.price >= this.compBook.bestAsk! - 1e-6)
      : rawCompAsks

    const merged = mergeComplementBook(
      { bids, asks },
      hasComp ? { bids: compBids, asks: compAsks } : null
    )
    const bestBid = merged.syntheticBestBid > 0 ? merged.syntheticBestBid : (bids[0]?.price ?? 0)
    const bestAsk = merged.syntheticBestAsk < 1 ? merged.syntheticBestAsk : (asks[0]?.price ?? 1)
    if (!(bestBid > 0 && bestAsk < 1 && bestAsk >= bestBid)) return

    const mid = clampVal((bestBid + bestAsk) * 0.5, 0.002, 0.998)
    const spread = Math.max(0, bestAsk - bestBid)

    if (bookUpdated) {
      this.feedLagTracker.recordMidUpdate(now, mid)
    }
    this.markoutTracker.recordMid(now, mid)
    this.walletTracker.recordMid(now, mid)

    const robust = this.robustTracker.update({
      now,
      bids: merged.bids,
      asks: merged.asks,
      recentTrades: this.recentTrades.map((t) => ({
        side: t.side,
        price: t.price,
        size: t.size,
        timestamp: t.timestamp,
      })),
      midpoint: mid,
      spread,
    })

    const regime = detectMarketRegime({
      active: this.cfg.resolvedOutcome == null,
      closed: this.cfg.resolvedOutcome != null,
      bestBid,
      bestAsk,
      midpoint: mid,
      isLiveEvent: this.isLiveEvent || this.cfg.category === 'ESPORTS' || this.cfg.category === 'SPORTS',
      msSinceFeedEvent: this.lastFeedEventTs != null ? Math.max(0, now - this.lastFeedEventTs) : null,
      secondsDelay: this.secondsDelay,
    })

    const feedLag = this.feedLagTracker.snapshot()

    const truth = this.truthFilter.update({
      now,
      microprice: robust.trusted ? robust.microprice : mid,
      spread,
      bookTrust: Math.max(0.15, robust.trust),
      gameModelProb: this.currentGameProb,
      refOddsProb: this.currentRefOddsProb,
      feedLag,
      regime,
    })

    const walletSkill = this.walletTracker.analyze({
      trades: this.recentTrades,
      currentMid: mid,
      regime: regime.regime,
      category: this.cfg.category ?? 'GENERAL',
      now,
    })

    const drivers = this.attributionTracker.update({
      ts: now,
      midpoint: mid,
      gameModelProb: this.currentGameProb,
      refOddsProb: this.currentRefOddsProb,
      ofiZ: robust.ofiZScore,
      microMinusMidCents: robust.microMinusMidCents,
      smartFlowScore: walletSkill.uniqueWallets > 0 ? walletSkill.effectiveSmartFlowScore : null,
      structGapCents: hasComp ? merged.parityResidualCents : null,
    })

    this.finalMid = mid
    this.finalTruth = truth
    this.latestPriceDrivers = drivers
    this.latestWalletReport = walletSkill

    const step: ReplayStepSnapshot = {
      ts: now,
      mid,
      truthFair: truth.fair,
      truthSigmaCents: truth.sigmaCents,
      spread,
      robustImbalance: robust.robustImbalance,
      ofiZScore: robust.ofiZScore,
      regime: regime.regime,
    }
    this.steps.push(step)
    this.cfg.onStep?.(step)
  }
}

/** Convenience wrapper running a complete deterministic replay over recorded events. */
export function runDeterministicReplay(
  events: RecordedEvent[],
  config: ReplayConfig,
  initialClockMs?: number
): ReplayResult {
  const startTs =
    initialClockMs ??
    (events.length > 0 ? Math.min(...events.map((e) => e.arrivalTs)) : 0)
  const engine = new EventReplayEngine(config, startTs)
  return engine.run(events)
}
