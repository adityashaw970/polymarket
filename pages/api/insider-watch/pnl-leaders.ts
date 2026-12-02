import type { NextApiRequest, NextApiResponse } from 'next'

import { cache } from '@/cache'
import { polymarketAPI, RateLimitError } from '@/polymarket-api'
import {
  analyzeRealPnLCurve,
  scoreRealPnLCurve,
  isInsiderShapeCurve,
  downsamplePnLSeries,
} from '@/insider-pnl-analyzer'
import { createErrorResponse, createSuccessResponse } from '@/utils'
import { walletLabel } from '@/types'
import type { APIResponse, LeaderboardUser, PnLPoint } from '@/types'

// ============================================================================
// INSIDER P&L TRACKER — per-window, live, incrementally-scanned
// ============================================================================
// Reads the REAL profit/loss graph (cumulative-P&L time series) for the top
// wallets of a chosen window (1 day / 1 week / 1 month) and keeps only the ones
// whose graph in THAT window has an insider/edge shape: positive nearly the
// whole time, steep sustained slope, tiny drawdowns, a straight (high-R²) climb.
//
// The user can ask to scan up to 1000 wallets. Fetching that many P&L series
// (one HTTP call each) blows past the 60s route budget, so the scan is
// INCREMENTAL: each request analyses a time-budgeted chunk of the candidate
// pool, appends the insider-shaped matches to a per-(window,scanTarget) cache,
// advances a cursor, and paginates from whatever has accumulated so far. The
// client polls, the cursor walks the pool, and the list fills in live — with a
// scan-progress field so the UI can show "analysed X of N".
export const config = {
  maxDuration: 60,
}

type Window = '1d' | '1w' | '1m'

const WINDOW_CONFIG: Record<
  Window,
  { timePeriod: 'DAY' | 'WEEK' | 'MONTH'; interval: '1d' | '1w' | '1m'; fidelity: '1h' | '1d'; label: string }
> = {
  '1d': { timePeriod: 'DAY', interval: '1d', fidelity: '1h', label: '1 day' },
  '1w': { timePeriod: 'WEEK', interval: '1w', fidelity: '1h', label: '1 week' },
  '1m': { timePeriod: 'MONTH', interval: '1m', fidelity: '1d', label: '1 month' },
}

// Per-wallet curve summary the UI renders (score, sparkline, shape metrics).
export interface PnLLeader {
  wallet: string
  displayName?: string
  profileImage?: string
  /** Leaderboard P&L for the selected window ("Board P&L") */
  pnl: number
  /** Net P&L accumulated WITHIN the window (rebased graph, last − first) */
  netPnl: number
  volume: number
  predictions: number
  joinedDaysAgo: number
  score: number
  grade: string
  reasons: string[]
  /** Downsampled cumulative-P&L values (window-rebased) for the sparkline */
  spark: number[]
  metrics: {
    positiveRatio: number
    maxDrawdown: number
    slopeAngleDeg: number
    monotonicity: number
    upSlopeConsistency: number
    slopePerDay: number
    recentSlopePerDay: number
    daysActive: number
    points: number
    peakPnl: number
    troughPnl: number
  }
}

// Progressive scan state, cached per (window, scanTarget) and warmed across
// requests until the whole pool has been analysed.
interface ScanState {
  window: Window
  scanTarget: number
  candidates: LeaderboardUser[] // ordered candidate pool (top wallets for the window)
  cursor: number // next candidate index to analyse
  analyzed: PnLLeader[] // insider-shaped matches found so far
  startedAt: number
  computedAt: string
}

interface PnLLeadersResponse {
  data: PnLLeader[]
  total: number
  limit: number
  offset: number
  hasMore: boolean
  window: Window
  scanTarget: number
  scannedCount: number // candidates a P&L graph has been read for so far
  candidatePool: number // total candidates queued for this scan
  scanComplete: boolean
  matched: number // insider-shaped matches found so far (across all pages)
  computedAt: string
  note: string
}

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 50
const DEFAULT_SCAN = 500
const MAX_SCAN = 1000
// Concurrent in-flight P&L fetches per warm batch. Kept small: user-pnl calls
// are globally serialized + min-gapped in polymarketAPI, and a smaller batch
// means fewer requests to redo when a rate limit pauses the scan mid-batch.
const CONCURRENCY = 4
// Stop analysing new candidates once the handler has been running this long, so
// build + warm always finish inside the 60s route budget.
const REQUEST_BUDGET_MS = 50_000
// Once a scan has fully completed, rebuild it from scratch after this long so
// the graphs stay fresh instead of going stale.
const REFRESH_MS = 5 * 60 * 1000
const STATE_TTL = 30 * 60 * 1000
const MIN_POINTS = 10 // matches isInsiderShapeCurve's own gate

// Guards against two concurrent requests warming (and double-fetching) the same
// scan. Single-process, cooperative — good enough for this in-memory pipeline.
const warming = new Set<string>()

function cacheKey(window: Window, scanTarget: number): string {
  return `pnl-leaders-v2:${window}:${scanTarget}`
}

function toInt(value: unknown, fallback: number): number {
  const raw = Array.isArray(value) ? value[0] : value
  if (typeof raw !== 'string') return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

function toWindow(value: unknown): Window {
  const raw = Array.isArray(value) ? value[0] : value
  if (raw === '1d' || raw === '1w' || raw === '1m') return raw
  return '1m'
}

type SortKey = 'score' | 'slope' | 'pnl' | 'net'
function toSortKey(value: unknown): SortKey {
  const raw = Array.isArray(value) ? value[0] : value
  if (raw === 'slope' || raw === 'pnl' || raw === 'net') return raw
  return 'score'
}

function sortLeaders(leaders: PnLLeader[], key: SortKey): PnLLeader[] {
  const sorted = [...leaders]
  switch (key) {
    case 'slope':
      sorted.sort((a, b) => b.metrics.slopeAngleDeg - a.metrics.slopeAngleDeg || b.score - a.score)
      break
    case 'pnl':
      sorted.sort((a, b) => b.pnl - a.pnl || b.score - a.score)
      break
    case 'net':
      sorted.sort((a, b) => b.netPnl - a.netPnl || b.score - a.score)
      break
    default:
      // score, tie-broken by steeper slope then bigger net P&L
      sorted.sort(
        (a, b) =>
          b.score - a.score ||
          b.metrics.slopeAngleDeg - a.metrics.slopeAngleDeg ||
          b.netPnl - a.netPnl,
      )
  }
  return sorted
}

/**
 * Rebase a P&L series so its first sample sits at 0. This makes every shape
 * metric (net P&L, positive ratio, drawdown, normalized slope) measure the
 * WINDOW itself, and is correct whether the user-pnl API resets cumulative P&L
 * at the window start or just truncates the all-time curve to the window.
 */
function rebaseToWindowStart(series: PnLPoint[]): PnLPoint[] {
  const pts = series
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.p) && p.t > 0)
    .sort((a, b) => a.t - b.t)
  if (pts.length === 0) return []
  const base = pts[0].p
  return pts.map((p) => ({ t: p.t, p: p.p - base }))
}

/** Top `scanTarget` profitable wallets for the window, deduped, ranked by board P&L. */
async function buildCandidatePool(window: Window, scanTarget: number): Promise<LeaderboardUser[]> {
  const cfg = WINDOW_CONFIG[window]
  const pages = Math.ceil(scanTarget / 50) // getLeaderboard clamps limit to 50
  const boards = await Promise.all(
    Array.from({ length: pages }, (_, i) =>
      polymarketAPI
        .getLeaderboard({ limit: 50, offset: i * 50, timePeriod: cfg.timePeriod, orderBy: 'pnl' })
        .catch(() => [] as LeaderboardUser[]),
    ),
  )

  const map = new Map<string, LeaderboardUser>()
  for (const u of boards.flat()) {
    if (!u.proxyWallet || u.pnl <= 0) continue
    const existing = map.get(u.proxyWallet)
    if (!existing || u.pnl > existing.pnl) map.set(u.proxyWallet, u)
  }

  return [...map.values()].sort((a, b) => b.pnl - a.pnl).slice(0, scanTarget)
}

/** Read one wallet's window P&L graph and keep it only if its shape is insider-like. */
async function analyzeCandidate(user: LeaderboardUser, window: Window): Promise<PnLLeader | null> {
  const cfg = WINDOW_CONFIG[window]
  try {
    const raw = await polymarketAPI.getUserPnLSeries({
      user: user.proxyWallet,
      interval: cfg.interval,
      fidelity: cfg.fidelity,
    })
    const series = rebaseToWindowStart(raw)
    if (series.length < MIN_POINTS) return null

    const metrics = analyzeRealPnLCurve(series)
    if (!isInsiderShapeCurve(metrics)) return null

    const scored = scoreRealPnLCurve(metrics)

    return {
      wallet: user.proxyWallet,
      displayName: walletLabel({
        wallet: user.proxyWallet,
        chosenName: user.userDisplayName,
        pseudonym: user.userUsername,
      }),
      profileImage: user.profileImage,
      pnl: user.pnl,
      netPnl: metrics.netPnl,
      volume: user.volume,
      predictions: user.predictionsCount,
      joinedDaysAgo: user.joinedDaysAgo,
      score: scored.score,
      grade: scored.grade,
      reasons: scored.reasons,
      spark: downsamplePnLSeries(series, 48),
      metrics: {
        positiveRatio: metrics.positiveRatio,
        maxDrawdown: metrics.maxDrawdown,
        slopeAngleDeg: metrics.slopeAngleDeg,
        monotonicity: metrics.monotonicity,
        upSlopeConsistency: metrics.upSlopeConsistency,
        slopePerDay: metrics.slopePerDay,
        recentSlopePerDay: metrics.recentSlopePerDay,
        daysActive: metrics.daysActive,
        points: metrics.points,
        peakPnl: metrics.peakPnl,
        troughPnl: metrics.troughPnl,
      },
    }
  } catch (err) {
    // A rate limit (Cloudflare 1015) is NOT "no insider shape" — propagate it so
    // warmChunk pauses and retries this wallet later, instead of skipping it.
    if (err instanceof RateLimitError) throw err
    return null
  }
}

/** Analyse candidates in small batches until the pool is exhausted or time runs out. */
async function warmChunk(state: ScanState, deadline: number): Promise<void> {
  while (state.cursor < state.candidates.length && Date.now() < deadline) {
    const batch = state.candidates.slice(state.cursor, state.cursor + CONCURRENCY)
    const settled = await Promise.allSettled(batch.map((u) => analyzeCandidate(u, state.window)))

    // Commit only the LEADING run of successfully-analysed candidates. The first
    // rejection is a rate-limit signal (analyzeCandidate only rethrows
    // RateLimitError): stop WITHOUT advancing past it, so that wallet — and the
    // rest of the batch — is retried on a later request once the user-pnl host
    // has cooled down. Advancing here would permanently skip rate-limited
    // wallets and silently shrink the scan.
    let advanced = 0
    for (const r of settled) {
      if (r.status === 'rejected') break
      if (r.value) state.analyzed.push(r.value)
      advanced++
    }
    state.cursor += advanced

    if (advanced < batch.length) return // hit a rate limit — pause the scan
  }
}

function isStaleComplete(state: ScanState): boolean {
  return state.cursor >= state.candidates.length && Date.now() - state.startedAt > REFRESH_MS
}

/**
 * GET /api/insider-watch/pnl-leaders
 *
 * Query params:
 *   ?window=1d|1w|1m   which window's graphs + board P&L to rank (default 1m)
 *   ?scan=<n>          wallets to scan for this window (default 500, max 1000)
 *   ?limit=<n>         page size (default 50, max 50)
 *   ?offset=<n>        pagination offset (default 0)
 *   ?minScore=<0-100>  minimum shape score (default 0)
 *   ?sortBy=score|slope|net|pnl (default score)
 */
export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<APIResponse<PnLLeadersResponse>>,
) {
  if (req.method !== 'GET') {
    return res.status(405).json(createErrorResponse('Method not allowed'))
  }

  const handlerStart = Date.now()
  const window = toWindow(req.query.window)
  const scanTarget = Math.min(MAX_SCAN, Math.max(50, toInt(req.query.scan ?? req.query.scanTarget, DEFAULT_SCAN)))
  const limit = Math.min(MAX_LIMIT, Math.max(1, toInt(req.query.limit, DEFAULT_LIMIT)))
  const offset = Math.max(0, toInt(req.query.offset, 0))
  const minScore = Math.min(100, Math.max(0, toInt(req.query.minScore, 0)))
  const sortBy = toSortKey(req.query.sortBy)
  const key = cacheKey(window, scanTarget)

  try {
    // Warm the scan (build the pool if needed, then analyse a time-budgeted
    // chunk), unless another request is already doing so for this key.
    if (!warming.has(key)) {
      warming.add(key)
      try {
        let state = cache.get<ScanState>(key)
        if (!state || isStaleComplete(state) || state.candidates.length === 0) {
          const candidates = await buildCandidatePool(window, scanTarget)
          state = {
            window,
            scanTarget,
            candidates,
            cursor: 0,
            analyzed: [],
            startedAt: Date.now(),
            computedAt: new Date().toISOString(),
          }
          // An empty pool means the leaderboard upstream failed — don't cache it
          // as a finished scan, retry on the next poll instead.
          if (candidates.length > 0) cache.set(key, state, STATE_TTL)
        }
        if (state.cursor < state.candidates.length) {
          await warmChunk(state, handlerStart + REQUEST_BUDGET_MS)
          state.computedAt = new Date().toISOString()
          cache.set(key, state, STATE_TTL)
        }
      } finally {
        warming.delete(key)
      }
    }

    const state = cache.get<ScanState>(key)
    const cfg = WINDOW_CONFIG[window]
    const note = `Ranked by the SHAPE of each wallet's real Polymarket profit/loss graph over the last ${cfg.label}: positive nearly the whole time, steep sustained slope, tiny drawdowns, and a straight (high-R²) climb. Wallets whose ${cfg.label} curve is flat, choppy, or ever deeply negative are filtered out. Scanning the top ${scanTarget} wallets for this window; the list fills in live as graphs are read.`

    if (!state) {
      // Another request is building the very first pool — report "scanning".
      const empty: PnLLeadersResponse = {
        data: [],
        total: 0,
        limit,
        offset,
        hasMore: false,
        window,
        scanTarget,
        scannedCount: 0,
        candidatePool: 0,
        scanComplete: false,
        matched: 0,
        computedAt: new Date().toISOString(),
        note,
      }
      return res.status(200).json(createSuccessResponse(empty))
    }

    const filtered = sortLeaders(
      state.analyzed.filter((l) => l.score >= minScore),
      sortBy,
    )
    const page = filtered.slice(offset, offset + limit)

    const response: PnLLeadersResponse = {
      data: page,
      total: filtered.length,
      limit,
      offset,
      hasMore: offset + limit < filtered.length,
      window,
      scanTarget,
      scannedCount: state.cursor,
      candidatePool: state.candidates.length,
      scanComplete: state.cursor >= state.candidates.length,
      matched: state.analyzed.length,
      computedAt: state.computedAt,
      note,
    }

    return res.status(200).json(createSuccessResponse(response))
  } catch (error) {
    console.error('[pnl-leaders] failed:', error)
    return res.status(502).json(createErrorResponse('Failed to scan profit/loss graphs. Please retry.'))
  }
}
