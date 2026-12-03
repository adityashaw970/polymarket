'use client'

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { LiveMarketData, LiveOrderbookResponse } from '../../pages/api/live-orderbook'
import type { ImbalanceHistoryPoint, PriceHistoryApiResponse, PriceHistoryPoint } from '../../pages/api/price-history'
import type { LiveMatchTelemetry } from './EsportsStreamPlayer'
import type { LiveTokenStreamState } from '../hooks/usePolymarketLiveStream'
import { blendSeriesWinProb, computeLiveEsportsWinProb, mr12MapWinProb, type LiveSportsScoreState } from '../hooks/usePolymarketSportsStream'
import { useCryptoSpotLead } from '../hooks/useCryptoSpotLead'
import { analyzeEsportsAdversarialTraps } from '../engines/esports-quant'
import { invLogit, logit } from '../engines/quant-alpha'
import { predictProbabilityCurve, type CurvePredictionResult } from '../engines/curve-predictor'
import {
  analyzeLeaderVsPolymarket,
  computeNext30sTargetProb,
  type LeaderAnalysisResult,
  type LeaderSeriesPayload,
  type Next30sTargetResult,
  type ParentMarketRelation,
} from '../engines/leader-curve'
import { parseEsportsMarketKind } from '../engines/esports/market-kind'
import type { Cs2BuyTier } from '../engines/esports/cs2-model'
import type { FeedLagStats } from '../engines/feed-lag'
import type { TruthEstimate } from '../engines/truth-engine'
import type { WalletSkillReport } from '../engines/wallet-skill'
import type { PriceDriversReport } from '../engines/factor-attribution'

type TimeMode = 'all' | 'game' | 'live'
type PriceDisplayMode = 'ask' | 'mid'

export interface LiveProbabilityCurveProps {
  market: LiveMarketData
  eventTitle: string
  /** All sibling markets in the same event (used to resolve liquid parent leader curve from t₀ → NOW). */
  eventMarkets?: LiveMarketData[]
  matchedMatch?: LiveMatchTelemetry | null
  /** Real-time Polymarket sports/esports score WebSocket state. */
  liveSportsScore?: LiveSportsScoreState | null
  /** Measured empirical lag between live score feed and CLOB book jumps. */
  feedLag?: FeedLagStats | null
  /** Single-truth logit-space Kalman estimate + 80% credible band. */
  truthEstimate?: TruthEstimate | null
  /** Skill-attributed wallet reports keyed by tokenId. */
  walletSkillByToken?: Record<string, WalletSkillReport>
  /** Online factor attribution & IC admission report. */
  priceDrivers?: PriceDriversReport | null
  /** Structural fair probability implied by coupled sibling markets (e.g. Bo3 series tree). */
  structuralFairProb?: number | null
  /** Server-resolved esports telemetry (carries teamASide, economy, mobaObjectives). */
  serverEsportsMatch?: LiveOrderbookResponse['esportsMatch'] | null
  /** Increments / updates whenever parent refreshes live orderbook data. */
  computedAt?: string
  /** Real-time millisecond WebSocket book updates per tokenId. */
  liveStreamBooks?: Record<string, LiveTokenStreamState>
  /** Whether the browser CLOB WebSocket is connected. */
  wsConnected?: boolean
  /** Optional click handler to switch selected token on the orderbook below. */
  onSelectOutcome?: (tokenIndex: number) => void
  selectedTokenIndex?: number
}

interface OutcomeLine {
  index: number
  tokenId: string
  name: string
  color: string
  glowColor: string
  currentProb: number
  history: PriceHistoryPoint[]
  currentImbalance: number
  imbalanceHistory: ImbalanceHistoryPoint[]
}

export interface WhaleChartMarker {
  id: string
  tokenId: string
  outcomeName: string
  outcomeIndex: number
  side: 'BUY' | 'SELL'
  price: number
  size: number
  notionalUsd: number
  ts: number
  modifiedZ: number
  sizeVsMedian: number
  skillScore?: number
  clvCents?: number
  walletLabel?: string
  effectiveUsd?: number
}

const OUTCOME_COLORS = [
  { line: '#60a5fa', glow: 'rgba(96, 165, 250, 0.35)', text: 'text-sky-400' },     // Outcome A (Blue)
  { line: '#ef4444', glow: 'rgba(239, 68, 68, 0.35)', text: 'text-rose-500' },     // Outcome B (Red)
  { line: '#a78bfa', glow: 'rgba(167, 139, 250, 0.35)', text: 'text-violet-400' }, // Outcome C (Purple)
  { line: '#fbbf24', glow: 'rgba(251, 191, 36, 0.35)', text: 'text-amber-400' },   // Outcome D (Amber)
]

const REAL_MODEL_COLOR = '#34d399' // Emerald dashed line for Real Live Match / Model %
const LEADER_CURVE_COLOR = '#fbbf24' // Amber-Gold Real Causal Leader Curve (Binance Spot / Parent Market / Sharp Odds)

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v))
}

function clampSigned(v: number): number {
  return Math.max(-1, Math.min(1, v))
}

function fmtUsdCompact(v: number): string {
  if (!Number.isFinite(v)) return '$0'
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`
  if (v >= 1_000) return `$${(v / 1_000).toFixed(2)}K`
  return `$${v.toFixed(0)}`
}

export function formatExactMsTime(ts: number, includeDate = false): string {
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  const ms = String(d.getMilliseconds()).padStart(3, '0')
  const clock = `${hh}:${mm}:${ss}.${ms}`
  if (!includeDate) return clock
  const mon = d.toLocaleDateString([], { month: 'short', day: 'numeric' })
  return `${mon} ${clock}`
}

export function formatDurationSpan(spanMs: number): string {
  if (!Number.isFinite(spanMs) || spanMs < 1_000) return `${Math.max(1, Math.round(spanMs))}ms`
  if (spanMs < 60_000) return `${(spanMs / 1_000).toFixed(2)}s`
  if (spanMs < 3_600_000) {
    const mins = Math.floor(spanMs / 60_000)
    const secs = Math.round((spanMs % 60_000) / 1000)
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`
  }
  return `${(spanMs / 3_600_000).toFixed(1)}h`
}

function fmtAxisTickTime(ts: number, spanMs: number, mode: TimeMode): string {
  if (spanMs <= 180_000) {
    return formatExactMsTime(ts, false)
  }
  const d = new Date(ts)
  if (mode === 'all' && spanMs > 86_400_000) {
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' })
  }
  if (spanMs <= 7_200_000) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  }
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

/**
 * Slice a sorted timestamped series to `[tMin, tMax]` while retaining one anchor
 * point immediately before `tMin` and after `tMax` so zoomed lines extend edge-to-edge.
 */
export function sliceSeriesToWindow<T extends { t: number }>(
  pts: T[],
  tMin: number,
  tMax: number,
): T[] {
  if (pts.length === 0) return []
  let start = 0
  while (start + 1 < pts.length && pts[start + 1].t <= tMin) {
    start++
  }
  let end = pts.length - 1
  while (end - 1 >= 0 && pts[end - 1].t >= tMax) {
    end--
  }
  return start <= end ? pts.slice(start, end + 1) : []
}

/**
 * Build deduplicated buy/sell whale pins across all displayed outcome tokens,
 * merging historical outlier tape prints with large live WebSocket prints.
 */
export function buildWhaleChartMarkers(
  tokens: LiveMarketData['tokens'],
  liveStreamBooks?: Record<string, LiveTokenStreamState>,
  walletSkillByToken?: Record<string, WalletSkillReport>,
): WhaleChartMarker[] {
  const markers: WhaleChartMarker[] = []
  const seen = new Set<string>()
  const normTs = (raw: number) => (raw < 1e12 ? raw * 1000 : raw)

  tokens.forEach((tok, idx) => {
    const outcomeName = tok.outcomeName || `Outcome ${idx + 1}`
    const skillReport = walletSkillByToken?.[tok.tokenId]
    if (skillReport && skillReport.uniqueWallets > 0 && skillReport.skilledPrints.length > 0) {
      for (const sp of skillReport.skilledPrints) {
        if (!Number.isFinite(sp.timestamp) || !Number.isFinite(sp.price) || sp.price <= 0 || sp.price >= 1) continue
        const key = `${tok.tokenId}:${sp.side}:${sp.price.toFixed(4)}:${Math.round(sp.timestamp / 1000)}:${sp.wallet}`
        if (seen.has(key)) continue
        seen.add(key)
        markers.push({
          id: `sk-${tok.tokenId}-${sp.timestamp}-${idx}-${markers.length}`,
          tokenId: tok.tokenId,
          outcomeName,
          outcomeIndex: idx,
          side: sp.side,
          price: sp.price,
          size: sp.size,
          notionalUsd: sp.notionalUsd,
          ts: sp.timestamp,
          modifiedZ: 3 + sp.skillScore * 3,
          sizeVsMedian: 2 + sp.skillScore * 3,
          skillScore: sp.skillScore,
          clvCents: sp.clvCents,
          walletLabel: sp.label,
          effectiveUsd: sp.effectiveUsd,
        })
      }
      return
    }

    const tapeWhales = tok.analytics?.whaleOrders ?? []
    for (const w of tapeWhales) {
      const ts = normTs(w.timestamp)
      if (!Number.isFinite(ts) || !Number.isFinite(w.price) || w.price <= 0 || w.price >= 1) continue
      const side = String(w.side).toUpperCase() === 'SELL' ? 'SELL' : 'BUY'
      const notional = w.price * w.size
      const key = `${tok.tokenId}:${side}:${w.price.toFixed(4)}:${Math.round(ts / 1000)}`
      if (seen.has(key)) continue
      seen.add(key)
      markers.push({
        id: `${tok.tokenId}-${ts}-${idx}-${markers.length}`,
        tokenId: tok.tokenId,
        outcomeName,
        outcomeIndex: idx,
        side,
        price: w.price,
        size: w.size,
        notionalUsd: notional,
        ts,
        modifiedZ: w.modifiedZ,
        sizeVsMedian: w.sizeVsMedian,
      })
    }

    const wsTrades = liveStreamBooks?.[tok.tokenId]?.recentTrades ?? []
    for (const tr of wsTrades) {
      const notional = tr.price * tr.size
      if (!Number.isFinite(notional) || notional < 250) continue
      if (!Number.isFinite(tr.price) || tr.price <= 0 || tr.price >= 1) continue
      const ts = normTs(tr.timestamp)
      const key = `${tok.tokenId}:${tr.side}:${tr.price.toFixed(4)}:${Math.round(ts / 1000)}`
      if (seen.has(key)) continue
      seen.add(key)
      markers.push({
        id: `ws-${tok.tokenId}-${ts}-${idx}-${markers.length}`,
        tokenId: tok.tokenId,
        outcomeName,
        outcomeIndex: idx,
        side: tr.side,
        price: tr.price,
        size: tr.size,
        notionalUsd: notional,
        ts,
        modifiedZ: 3.5,
        sizeVsMedian: 3.5,
      })
    }
  })

  return markers.sort((a, b) => a.ts - b.ts)
}

/**
 * Find the nearest sample at or closest to `targetT` (exact ms lookup).
 */
export function findNearestPoint<T extends { t: number }>(pts: T[], targetT: number): T | null {
  if (pts.length === 0) return null
  let lo = 0
  let hi = pts.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (pts[mid].t < targetT) lo = mid + 1
    else hi = mid
  }
  const cand = pts[lo]
  if (lo > 0) {
    const prev = pts[lo - 1]
    return Math.abs(prev.t - targetT) <= Math.abs(cand.t - targetT) ? prev : cand
  }
  return cand
}

/**
 * Convert sorted `(x, y)` SVG coordinates into a smooth monotonic cubic Bezier
 * path (Fritsch-Carlson style). Deduplicates points closer than `minDx` pixels
 * (keeping the latest point) so rapid ticks never collapse into vertical loops.
 */
export function buildSmoothSvgPath(
  pts: Array<{ x: number; y: number }>,
  yMin: number,
  yMax: number,
  minDx = 2.0,
): string {
  if (pts.length === 0) return ''

  // Collapse points bunched inside < minDx px horizontally, preserving first and last
  const clean: Array<{ x: number; y: number }> = [pts[0]]
  for (let i = 1; i < pts.length - 1; i++) {
    if (pts[i].x - clean[clean.length - 1].x >= minDx) {
      clean.push(pts[i])
    }
  }
  if (pts.length > 1) {
    const last = pts[pts.length - 1]
    if (last.x - clean[clean.length - 1].x < 0.5 && clean.length > 1) {
      clean[clean.length - 1] = last
    } else {
      clean.push(last)
    }
  }

  if (clean.length === 1) return `M ${clean[0].x.toFixed(2)} ${clean[0].y.toFixed(2)}`
  if (clean.length === 2) {
    return `M ${clean[0].x.toFixed(2)} ${clean[0].y.toFixed(2)} L ${clean[1].x.toFixed(2)} ${clean[1].y.toFixed(2)}`
  }

  const n = clean.length
  const dxs: number[] = []
  const slopes: number[] = []
  for (let i = 0; i < n - 1; i++) {
    const dx = Math.max(0.5, clean[i + 1].x - clean[i].x)
    dxs.push(dx)
    slopes.push((clean[i + 1].y - clean[i].y) / dx)
  }

  const tangents: number[] = new Array(n).fill(0)
  tangents[0] = slopes[0]
  tangents[n - 1] = slopes[n - 2]
  for (let i = 1; i < n - 1; i++) {
    if (slopes[i - 1] * slopes[i] <= 0) {
      tangents[i] = 0
    } else {
      tangents[i] = (slopes[i - 1] + slopes[i]) * 0.5
    }
  }

  // Clamp tangents to prevent overshoot on steep jumps
  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(slopes[i]) < 1e-9) {
      tangents[i] = 0
      tangents[i + 1] = 0
    } else {
      const a = tangents[i] / slopes[i]
      const b = tangents[i + 1] / slopes[i]
      const mag = Math.hypot(a, b)
      if (mag > 3) {
        const s = 3 / mag
        tangents[i] = s * a * slopes[i]
        tangents[i + 1] = s * b * slopes[i]
      }
    }
  }

  const clampY = (y: number) => Math.max(yMin, Math.min(yMax, y))
  let d = `M ${clean[0].x.toFixed(2)} ${clean[0].y.toFixed(2)}`
  for (let i = 0; i < n - 1; i++) {
    const dx = dxs[i]
    const p1 = clean[i]
    const p2 = clean[i + 1]
    const cp1x = p1.x + dx / 3
    const cp1y = clampY(p1.y + (tangents[i] * dx) / 3)
    const cp2x = p2.x - dx / 3
    const cp2y = clampY(p2.y - (tangents[i + 1] * dx) / 3)

    d += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`
  }
  return d
}

/**
 * Normalize fuzzy team names to align `matchedMatch.teamA/B` with Polymarket outcome labels.
 */
function teamTokensAlign(outcomeName: string, teamName: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
  const o = norm(outcomeName)
  const t = norm(teamName)
  if (!o || !t) return false
  return o === t || (o.length >= 3 && t.includes(o)) || (t.length >= 3 && o.includes(t))
}

export function LiveProbabilityCurve({
  market,
  eventTitle,
  eventMarkets,
  matchedMatch,
  liveSportsScore,
  feedLag,
  truthEstimate,
  walletSkillByToken,
  priceDrivers,
  structuralFairProb,
  serverEsportsMatch,
  computedAt,
  liveStreamBooks,
  wsConnected = false,
  onSelectOutcome,
  selectedTokenIndex = 0,
}: LiveProbabilityCurveProps) {
  const [mode, setMode] = useState<TimeMode>('game')
  const [priceDisplay, setPriceDisplay] = useState<PriceDisplayMode>('mid')
  const [historyState, setHistoryState] = useState<{
    key: string
    data: PriceHistoryApiResponse | null
  }>({ key: '', data: null })
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const [hoveredWhaleId, setHoveredWhaleId] = useState<string | null>(null)
  const [showImbalance, setShowImbalance] = useState(true)
  const [showWhales, setShowWhales] = useState(true)
  const [showLeaderCurve, setShowLeaderCurve] = useState(true)
  const [showCalibratedLeader, setShowCalibratedLeader] = useState(true)
  const [selectedLeaderId, setSelectedLeaderId] = useState<string | null>(null)
  const [showLiveControls, setShowLiveControls] = useState(false)
  const [liveLeaderBuf, setLiveLeaderBuf] = useState<{
    marketId: string
    bySource: Record<string, Array<{ t: number; p: number; spot?: number }>>
  }>({ marketId: market.marketId, bySource: {} })
  const lastPostLeaderRef = useRef<Record<string, { ts: number; p: number }>>({})
  const [liveOverride, setLiveOverride] = useState<{
    marketId: string
    aliveA: number | null
    aliveB: number | null
    buyTierA: Cs2BuyTier | null
    buyTierB: Cs2BuyTier | null
    bombPlanted: boolean | null
    teamASide: 'CT' | 'T' | null
  }>({
    marketId: market.marketId,
    aliveA: null,
    aliveB: null,
    buyTierA: null,
    buyTierB: null,
    bombPlanted: null,
    teamASide: null,
  })

  const activeOverride = useMemo(
    () =>
      liveOverride.marketId === market.marketId
        ? liveOverride
        : {
            marketId: market.marketId,
            aliveA: null,
            aliveB: null,
            buyTierA: null,
            buyTierB: null,
            bombPlanted: null,
            teamASide: null,
          },
    [liveOverride, market.marketId],
  )
  const hasManualOverride =
    activeOverride.aliveA != null ||
    activeOverride.aliveB != null ||
    activeOverride.buyTierA != null ||
    activeOverride.buyTierB != null ||
    activeOverride.bombPlanted != null ||
    activeOverride.teamASide != null

  const updateOverride = useCallback(
    (patch: Partial<Omit<typeof liveOverride, 'marketId'>>) => {
      setLiveOverride((prev) => {
        const base =
          prev.marketId === market.marketId
            ? prev
            : {
                marketId: market.marketId,
                aliveA: null,
                aliveB: null,
                buyTierA: null,
                buyTierB: null,
                bombPlanted: null,
                teamASide: null,
              }
        return { ...base, ...patch }
      })
    },
    [market.marketId],
  )
  const resetOverride = useCallback(() => {
    setLiveOverride({
      marketId: market.marketId,
      aliveA: null,
      aliveB: null,
      buyTierA: null,
      buyTierB: null,
      bombPlanted: null,
      teamASide: null,
    })
  }, [market.marketId])

  const clipId = useId().replace(/:/g, '')
  const scrubberRef = useRef<HTMLDivElement | null>(null)
  const [fallbackNow] = useState(() => Date.now())

  // Zoom state scoped cleanly by market + mode so switching resets automatically without effect setState
  const zoomKey = `${market.marketId}:${mode}`
  const [zoomState, setZoomState] = useState<{ key: string; range: [number, number] }>({
    key: zoomKey,
    range: [0, 1],
  })
  const zoomRange = useMemo<[number, number]>(
    () => (zoomState.key === zoomKey ? zoomState.range : [0, 1]),
    [zoomState, zoomKey],
  )
  const setZoomRange = useCallback(
    (next: [number, number] | ((prev: [number, number]) => [number, number])) => {
      setZoomState((prev) => {
        const cur = prev.key === zoomKey ? prev.range : ([0, 1] as [number, number])
        const raw = typeof next === 'function' ? next(cur) : next
        const lo = clamp01(Math.min(raw[0], raw[1] - 0.0005))
        const hi = clamp01(Math.max(raw[1], lo + 0.0005))
        return { key: zoomKey, range: [lo, hi] }
      })
    },
    [zoomKey],
  )

  const [svgDrag, setSvgDrag] = useState<{ startFrac: number; curFrac: number } | null>(null)

  // Real-time appended price & ms-imbalance series stored as pure React state (React Compiler safe)
  const [liveBuf, setLiveBuf] = useState<{
    marketId: string
    prices: Record<string, PriceHistoryPoint[]>
    imbs: Record<string, ImbalanceHistoryPoint[]>
  }>({ marketId: market.marketId, prices: {}, imbs: {} })

  const displayTokens = useMemo(() => market.tokens.slice(0, 4), [market.tokens])
  const tokenIdsParam = useMemo(
    () => displayTokens.map(t => t.tokenId).join(','),
    [displayTokens],
  )

  // Automatically resolve the most liquid parent market in the same event (e.g. Match Winner -> Map 2 / O/U 2.5 / Handicap -1.5)
  const parentLink = useMemo<{
    parentToken: string
    parentRelation: ParentMarketRelation
    parentInvert: boolean
    parentLabel: string
    bestOf: number
    parentLine?: number
  } | null>(() => {
    if (!eventMarkets || eventMarkets.length < 2 || displayTokens.length === 0) return null
    const curParsed = parseEsportsMarketKind({
      marketTitle: market.title,
      question: market.question,
      outcomes: displayTokens.map((t) => t.outcomeName),
    })
    const k = curParsed.kind.k
    if (k !== 'MAP_WINNER' && k !== 'TOTAL_MAPS' && k !== 'SERIES_HANDICAP') return null

    // Find the liquid Match Winner market in this event
    const parentMkt = eventMarkets.find((m) => {
      if (m.marketId === market.marketId || !m.tokens || m.tokens.length < 2) return false
      const pk = parseEsportsMarketKind({
        marketTitle: m.title,
        question: m.question,
        outcomes: m.tokens.map((t) => t.outcomeName),
      }).kind.k
      return pk === 'MATCH_WINNER'
    })
    if (!parentMkt || !parentMkt.tokens[0]) return null

    const targetOutcome0 = displayTokens[0].outcomeName || ''
    const parentOutcome0 = parentMkt.tokens[0].outcomeName || ''
    const parentOutcome1 = parentMkt.tokens[1]?.outcomeName || ''
    const bestOf = matchedMatch?.bestOf ?? serverEsportsMatch?.bestOf ?? 3

    if (k === 'MAP_WINNER') {
      const invert =
        !teamTokensAlign(targetOutcome0, parentOutcome0) &&
        teamTokensAlign(targetOutcome0, parentOutcome1)
      return {
        parentToken: parentMkt.tokens[0].tokenId,
        parentRelation: 'match_to_map',
        parentInvert: invert,
        parentLabel: 'Match Winner',
        bestOf,
      }
    }

    if (k === 'TOTAL_MAPS') {
      const isUnder = /\b(under|no)\b/i.test(targetOutcome0)
      return {
        parentToken: parentMkt.tokens[0].tokenId,
        parentRelation: isUnder ? 'match_to_total_maps_under' : 'match_to_total_maps_over',
        parentInvert: false,
        parentLabel: 'Match Winner',
        bestOf,
        parentLine: curParsed.kind.line,
      }
    }

    // SERIES_HANDICAP
    const invert =
      !teamTokensAlign(targetOutcome0, parentOutcome0) &&
      teamTokensAlign(targetOutcome0, parentOutcome1)
    return {
      parentToken: parentMkt.tokens[0].tokenId,
      parentRelation: invert ? 'match_to_handicap_b' : 'match_to_handicap_a',
      parentInvert: false,
      parentLabel: 'Match Winner',
      bestOf,
      parentLine: curParsed.kind.line,
    }
  }, [eventMarkets, market.marketId, market.title, market.question, displayTokens, matchedMatch?.bestOf, serverEsportsMatch?.bestOf])

  const historyReqKey = `${tokenIdsParam}:${mode}:${parentLink?.parentToken ?? ''}:${parentLink?.parentRelation ?? ''}`
  const historyData = historyState.key === historyReqKey ? historyState.data : null
  const loadingHistory = Boolean(tokenIdsParam) && historyState.key !== historyReqKey

  useEffect(() => {
    if (!tokenIdsParam) return
    let cancelled = false
    const qs = new URLSearchParams({
      tokens: tokenIdsParam,
      mode,
      title: market.title || eventTitle || '',
      question: market.question || '',
      endDate: market.endDate || '',
    })
    if (parentLink) {
      qs.set('parentToken', parentLink.parentToken)
      qs.set('parentRelation', parentLink.parentRelation)
      qs.set('parentInvert', parentLink.parentInvert ? '1' : '0')
      qs.set('parentLabel', parentLink.parentLabel)
      qs.set('bestOf', String(parentLink.bestOf))
      if (parentLink.parentLine != null) qs.set('parentLine', String(parentLink.parentLine))
    }
    fetch(`/api/price-history?${qs.toString()}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((json: PriceHistoryApiResponse | null) => {
        if (cancelled) return
        if (json?.success) {
          setHistoryState({ key: historyReqKey, data: json })
        } else {
          setHistoryState(prev => (prev.key === historyReqKey ? prev : { key: historyReqKey, data: null }))
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHistoryState(prev => (prev.key === historyReqKey ? prev : { key: historyReqKey, data: null }))
        }
      })
    return () => { cancelled = true }
  }, [tokenIdsParam, mode, market.title, market.question, market.endDate, eventTitle, parentLink, historyReqKey])

  // Compute live spot probabilities per outcome:
  // - `midProbs`: true midpoint (tight book <=12c) or anchored Gamma / CLOB / trade price
  // - `askProbs`: Polymarket Buy/Ask convention (bestAsk when tight, or mid + half-tick)
  const { midProbs, askProbs, currentTokenProbs, liveBookTight } = useMemo(() => {
    const mids: number[] = []
    const asks: number[] = []
    const tightFlags: boolean[] = []

    displayTokens.forEach((t, idx) => {
      const ws = liveStreamBooks?.[t.tokenId]
      const a = t.analytics
      const gammaPrice = market.outcomePrices?.[idx]
      const apiPts = historyData?.tokens.find(x => x.tokenId === t.tokenId)?.points ?? []
      const lastApiPrice = apiPts.length > 0 ? apiPts[apiPts.length - 1].p : null
      const lastTrade = t.recentTrades?.[t.recentTrades.length - 1]?.price
      const anchor = (gammaPrice != null && Number.isFinite(gammaPrice) && gammaPrice > 0 && gammaPrice < 1)
        ? gammaPrice
        : lastApiPrice

      let mid: number | null = null
      let isTight = false
      if (ws && ws.spread <= 0.12 && ws.bestBid > 0 && ws.bestAsk < 1 && Number.isFinite(ws.midpoint)) {
        mid = ws.midpoint
        isTight = true
      } else if (a && a.spread <= 0.12 && a.bestBid > 0 && a.bestAsk < 1 && Number.isFinite(a.midpoint)) {
        mid = a.midpoint
        isTight = true
      } else if (
        ws?.lastTradePrice != null &&
        Number.isFinite(ws.lastTradePrice) &&
        ws.lastTradePrice > 0 &&
        ws.lastTradePrice < 1 &&
        (anchor == null || Math.abs(ws.lastTradePrice - anchor) <= 0.15)
      ) {
        mid = ws.lastTradePrice
      } else if (anchor != null) {
        mid = anchor
      } else if (lastTrade != null && Number.isFinite(lastTrade) && lastTrade > 0 && lastTrade < 1) {
        mid = lastTrade
      } else {
        const sigFv = t.signal?.signal?.fairValue
        if (sigFv && sigFv.spread <= 0.15 && Number.isFinite(sigFv.fairValue)) {
          mid = sigFv.fairValue
        } else if (a && a.spread <= 0.25 && Number.isFinite(a.midpoint)) {
          mid = a.midpoint
        }
      }
      const resolvedMid = clamp01(mid ?? 0.5)

      let ask = resolvedMid
      if (ws && ws.bestAsk > 0 && ws.bestAsk < 1 && ws.spread <= 0.12) {
        ask = ws.bestAsk
      } else if (a && a.bestAsk > 0 && a.bestAsk < 1 && a.spread <= 0.12) {
        ask = a.bestAsk
      } else {
        ask = clamp01(resolvedMid + 0.005)
      }

      mids.push(resolvedMid)
      asks.push(clamp01(ask))
      tightFlags.push(isTight)
    })

    // Binary consistency guard: if one token has a tight live book and the sibling is wide/stale,
    // derive the sibling's midpoint via 1 - p instead of letting a stale fallback distort the pair.
    if (displayTokens.length === 2) {
      if (tightFlags[0] && !tightFlags[1]) {
        mids[1] = clamp01(1 - mids[0])
      } else if (tightFlags[1] && !tightFlags[0]) {
        mids[0] = clamp01(1 - mids[1])
      }
    }

    return {
      midProbs: mids,
      askProbs: asks,
      currentTokenProbs: priceDisplay === 'ask' ? asks : mids,
      liveBookTight: tightFlags,
    }
  }, [displayTokens, liveStreamBooks, market.outcomePrices, historyData, priceDisplay])

  // Latest update timestamp (pure ms epoch across WS frames & HTTP poll)
  const latestUpdateTs = useMemo(() => {
    let maxTs = computedAt ? Date.parse(computedAt) : 0
    if (!Number.isFinite(maxTs)) maxTs = 0
    for (const t of displayTokens) {
      const ws = liveStreamBooks?.[t.tokenId]
      const wsTs = ws ? (ws.venueTs > 0 ? ws.venueTs : ws.updatedAt) : 0
      if (wsTs > maxTs) maxTs = wsTs
    }
    return maxTs || fallbackNow
  }, [computedAt, displayTokens, liveStreamBooks, fallbackNow])

  // Append fresh live price points + ms-level orderbook imbalance samples strictly after API history
  useEffect(() => {
    const ts = latestUpdateTs
    if (!Number.isFinite(ts) || ts <= 0) return
    const minPriceStepMs = mode === 'live' ? 1_500 : mode === 'game' ? 20_000 : 120_000

    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      setLiveBuf((prev) => {
        const sameMkt = prev.marketId === market.marketId
        const nextPrices: Record<string, PriceHistoryPoint[]> = sameMkt ? { ...prev.prices } : {}
        const nextImbs: Record<string, ImbalanceHistoryPoint[]> = sameMkt ? { ...prev.imbs } : {}
        let changed = !sameMkt

        displayTokens.forEach((t, idx) => {
          const p = currentTokenProbs[idx]
          const apiTok = historyData?.tokens.find(x => x.tokenId === t.tokenId)

          if (Number.isFinite(p)) {
            const apiPts = apiTok?.points ?? []
            const lastApiP = apiPts.length > 0 ? apiPts[apiPts.length - 1].p : null
            const curArr = nextPrices[t.tokenId] ?? []
            const last = curArr[curArr.length - 1]
            const prevP = last?.p ?? lastApiP
            const spikeRejected = !liveBookTight[idx] && prevP != null && Math.abs(p - prevP) > 0.12
            const movedEnough = last != null && Math.abs(p - last.p) >= 0.002 && ts - last.t >= 1_000
            if (!spikeRejected && (!last || ts - last.t >= minPriceStepMs || movedEnough)) {
              const updated = [...curArr, { t: ts, p, fv: t.signal?.signal?.fairValue?.fairValue }]
              if (updated.length > 360) updated.shift()
              nextPrices[t.tokenId] = updated
              changed = true
            }
          }

          // Capture ms-precision orderbook telemetry sample per team (imbalance + microprice + spread + depth)
          const ws = liveStreamBooks?.[t.tokenId]
          const imbTs = ws && ws.venueTs > 0 ? ws.venueTs : (ws?.updatedAt ?? ts)
          const rawImb = ws ? ws.imbalance : t.analytics?.bidAskImbalance
          if (rawImb != null && Number.isFinite(rawImb) && Number.isFinite(imbTs) && imbTs > 0) {
            const imb = clampSigned(rawImb)
            const curImb = nextImbs[t.tokenId] ?? []
            const lastImb = curImb[curImb.length - 1]
            if (!lastImb || (imbTs > lastImb.t && (Math.abs(imb - lastImb.imb) >= 0.002 || imbTs - lastImb.t >= 250))) {
              const bidUsd = ws ? ws.bids.slice(0, 10).reduce((s, l) => s + l.price * l.size, 0) : undefined
              const askUsd = ws ? ws.asks.slice(0, 10).reduce((s, l) => s + l.price * l.size, 0) : undefined
              const updatedImb = [
                ...curImb,
                {
                  t: imbTs,
                  imb,
                  micro: ws && Number.isFinite(ws.microprice) ? ws.microprice : undefined,
                  microDeltaCents: ws && Number.isFinite(ws.microMinusMidCents) ? ws.microMinusMidCents : undefined,
                  spread: ws && Number.isFinite(ws.spread) ? ws.spread : t.analytics?.spread,
                  bidUsd,
                  askUsd,
                },
              ]
              if (updatedImb.length > 600) updatedImb.shift()
              nextImbs[t.tokenId] = updatedImb
              changed = true
            }
          }
        })

        return changed ? { marketId: market.marketId, prices: nextPrices, imbs: nextImbs } : prev
      })
    })
    return () => { cancelled = true }
  }, [
    latestUpdateTs,
    market.marketId,
    displayTokens,
    currentTokenProbs,
    mode,
    historyData,
    liveBookTight,
    liveStreamBooks,
  ])

  // Merge BO3/esports match telemetry with real-time `sports-api.polymarket.com/ws` live scores
  const effectiveMatch = useMemo(() => {
    if (!matchedMatch && !liveSportsScore) return null
    const titleLower = (eventTitle || '').toLowerCase()
    const inferredGame = titleLower.includes('dota')
      ? 'dota2'
      : (titleLower.includes('league of legends') || /\blol\b/.test(titleLower))
        ? 'lol'
        : titleLower.includes('valorant')
          ? 'valorant'
          : 'cs2'
    if (!matchedMatch && liveSportsScore && displayTokens.length >= 2) {
      const roundScore = liveSportsScore.roundScore ?? [0, 0]
      const mapScore = liveSportsScore.seriesScore ?? [0, 0]
      const wp = computeLiveEsportsWinProb(liveSportsScore, 0.5, inferredGame) ?? 0.5
      return {
        matchId: liveSportsScore.slug,
        source: 'polymarket-sports-ws',
        game: inferredGame,
        tournament: eventTitle,
        teamA: displayTokens[0].outcomeName,
        teamB: displayTokens[1].outcomeName,
        bestOf: liveSportsScore.bestOf ?? 3,
        mapScore,
        currentMap: liveSportsScore.currentMapNumber ? `M${liveSportsScore.currentMapNumber}` : 'Live',
        roundScore,
        winProbTeamA: wp,
      } satisfies LiveMatchTelemetry
    }
    if (!matchedMatch) return null
    if (!liveSportsScore) return matchedMatch

    const alignedWithA = displayTokens[0]
      ? teamTokensAlign(displayTokens[0].outcomeName, matchedMatch.teamA)
      : true
    const rawRound = liveSportsScore.roundScore
    const rawMap = liveSportsScore.seriesScore

    const wsRoundAligned: [number, number] | null = rawRound
      ? (alignedWithA ? rawRound : [rawRound[1], rawRound[0]])
      : null
    const wsMapAligned: [number, number] | null = rawMap
      ? (alignedWithA ? rawMap : [rawMap[1], rawMap[0]])
      : null

    const bo3MapTotal = matchedMatch.mapScore[0] + matchedMatch.mapScore[1]
    const wsMapTotal = wsMapAligned ? wsMapAligned[0] + wsMapAligned[1] : -1
    const mapScore: [number, number] =
      wsMapAligned && wsMapTotal >= bo3MapTotal ? wsMapAligned : matchedMatch.mapScore

    // Never let a staler 0-0 / lower round count overwrite fresher active rounds on the same map
    let roundScore: [number, number] = matchedMatch.roundScore
    if (wsRoundAligned) {
      if (wsMapTotal > bo3MapTotal) {
        roundScore = wsRoundAligned
      } else if (wsMapTotal === bo3MapTotal) {
        const wsRoundTotal = wsRoundAligned[0] + wsRoundAligned[1]
        const bo3RoundTotal = matchedMatch.roundScore[0] + matchedMatch.roundScore[1]
        if (wsRoundTotal >= bo3RoundTotal && wsRoundTotal > 0) {
          roundScore = wsRoundAligned
        }
      }
    }

    // Never feed live sportsbook series odds as a per-round prior (that double-counts the lead).
    // For MOBA with live goldLead, preserve gold-lead series probability rather than overwriting with kills.
    const isMoba = matchedMatch.game === 'dota2' || matchedMatch.game === 'lol'
    const markovProb =
      isMoba && matchedMatch.goldLead != null
        ? null
        : computeLiveEsportsWinProb(
            {
              ...liveSportsScore,
              roundScore,
              seriesScore: mapScore,
              bestOf: liveSportsScore.bestOf ?? matchedMatch.bestOf,
            },
            0.50,
            matchedMatch.game,
          )
    const blendedProb =
      markovProb != null
        ? blendSeriesWinProb(markovProb, matchedMatch.sportsbookProbTeamA ?? null)
        : matchedMatch.winProbTeamA

    return {
      ...matchedMatch,
      roundScore,
      mapScore,
      currentMap: liveSportsScore.currentMapNumber && wsMapTotal > bo3MapTotal
        ? `M${liveSportsScore.currentMapNumber}`
        : matchedMatch.currentMap,
      winProbTeamA: blendedProb,
    }
  }, [matchedMatch, liveSportsScore, displayTokens, eventTitle])

  // Determine the REAL LIVE % (exogenous match model > ESPN > Crypto > Microstructure Fair Value)
  const realModelInfo = useMemo(() => {
    const primaryOutcome = displayTokens[0]?.outcomeName ?? 'Outcome A'
    const qLower = (market.question || market.title || '').toLowerCase()
    const isPropMarket = /\b(o\/u|over\/under|total|handicap|spread|kill|both teams)\b/i.test(qLower)
    const isMapWinner = /\bmap\s*\d+\s*winner\b/i.test(qLower)

    // 1. Live Esports Telemetry (only apply to Team vs Team Match/Map markets, not O/U props)
    if (effectiveMatch && !isPropMarket) {
      const mapMatch = qLower.match(/\bmap\s*(\d+)\s*winner\b/i)
      const requestedMap = mapMatch ? Number(mapMatch[1]) : null
      const activeMapNum = effectiveMatch.mapScore[0] + effectiveMatch.mapScore[1] + 1
      const hasRounds = effectiveMatch.roundScore[0] > 0 || effectiveMatch.roundScore[1] > 0

      // If this market is for the currently active Map N Winner, use MR12 map prob rather than full-series prob
      let rawTeamAProb = effectiveMatch.winProbTeamA
      if (requestedMap != null && requestedMap === activeMapNum && hasRounds) {
        rawTeamAProb = mr12MapWinProb(effectiveMatch.roundScore[0], effectiveMatch.roundScore[1], 0.50)
      }

      let probA = rawTeamAProb
      if (displayTokens.length >= 2) {
        if (teamTokensAlign(displayTokens[1].outcomeName, effectiveMatch.teamA) &&
            !teamTokensAlign(primaryOutcome, effectiveMatch.teamA)) {
          probA = 1 - rawTeamAProb
        } else if (teamTokensAlign(primaryOutcome, effectiveMatch.teamB)) {
          probA = 1 - rawTeamAProb
        }
      }
      const clamped = clamp01(probA)
      const mapNum = activeMapNum
      const scoreParts = [
        `Maps ${effectiveMatch.mapScore[0]}-${effectiveMatch.mapScore[1]}`,
        `M${mapNum}${effectiveMatch.currentMap && effectiveMatch.currentMap !== 'unknown' ? ` (${effectiveMatch.currentMap})` : ''}`,
      ]
      if (hasRounds) scoreParts.push(`Rd ${effectiveMatch.roundScore[0]}-${effectiveMatch.roundScore[1]}`)
      if (effectiveMatch.goldLead != null) {
        scoreParts.push(`Gold ${effectiveMatch.goldLead >= 0 ? '+' : ''}${(effectiveMatch.goldLead / 1000).toFixed(1)}k`)
      }

      if (!isMapWinner || hasRounds) {
        return {
          prob: clamped,
          outcomeLabel: primaryOutcome,
          sourceLabel: `${effectiveMatch.game.toUpperCase()} Live Model`,
          detail: `${effectiveMatch.teamA} vs ${effectiveMatch.teamB} · ${scoreParts.join(' · ')}`,
          isExogenous: true,
        }
      }
    }

    // 2. Live ESPN Sports Win Probability (`eventState` on token 0)
    const ev0 = displayTokens[0]?.eventState
    if (ev0 && 'prob' in ev0 && typeof ev0.prob === 'number') {
      return {
        prob: clamp01(ev0.prob),
        outcomeLabel: primaryOutcome,
        sourceLabel: 'ESPN Live Win%',
        detail: `${ev0.game.away.shortDisplayName} ${ev0.game.away.score ?? 0}-${ev0.game.home.score ?? 0} ${ev0.game.home.shortDisplayName} · ${ev0.game.statusDetail}`,
        isExogenous: true,
      }
    }

    // 3. Crypto Digital Option / TWAP Oracle
    if (historyData?.cryptoModel) {
      const cm = historyData.cryptoModel
      return {
        prob: clamp01(cm.computedProbability),
        outcomeLabel: primaryOutcome,
        sourceLabel: `${cm.asset} Black-Scholes`,
        detail: `Spot $${cm.currentPrice.toLocaleString()} vs Strike $${cm.strikePrice.toLocaleString()}`,
        isExogenous: true,
      }
    }

    // 4. Tight-Book Microprice Fair Value (only when book spread <= 12c so phantom voids never read 53%)
    const tok0 = displayTokens[0]
    const ws0 = tok0 ? liveStreamBooks?.[tok0.tokenId] : undefined
    const sigFv = tok0?.signal?.signal?.fairValue
    const fv =
      ws0 && ws0.spread <= 0.12 && Number.isFinite(ws0.microprice)
        ? ws0.microprice
        : sigFv && sigFv.spread <= 0.12 && Number.isFinite(sigFv.fairValue)
          ? sigFv.fairValue
          : tok0?.analytics && tok0.analytics.spread <= 0.12 && Number.isFinite(tok0.analytics.weightedMidPrice)
            ? tok0.analytics.weightedMidPrice
            : null
    if (fv != null && Number.isFinite(fv)) {
      return {
        prob: clamp01(fv),
        outcomeLabel: primaryOutcome,
        sourceLabel: 'Book Microprice',
        detail: 'Tight-book depth-weighted microprice',
        isExogenous: false,
      }
    }

    return null
  }, [effectiveMatch, displayTokens, historyData, liveStreamBooks, market.question, market.title])

  // Violet Projection Line ("⚡ Quant Lead"): logit-space multi-factor CLOB prediction
  // combining complement-merged microprice, spoof-filtered CKS OFI, Hawkes burst flow,
  // quote cancel skew, VPIN toxicity boost, and iceberg absorption in <50ms.
  const earlyLeadInfo = useMemo(() => {
    const tok0 = displayTokens[0]
    if (!tok0) return null
    const ws0 = liveStreamBooks?.[tok0.tokenId]
    const serverLead = tok0.edge?.quantLead

    const rawProb = ws0 && Number.isFinite(ws0.leadProb)
      ? ws0.leadProb
      : serverLead?.leadProb

    if (rawProb == null || !Number.isFinite(rawProb)) return null

    // Softly anchor toward exogenous live-score model when available (15% logit pull)
    const anchoredProb =
      realModelInfo?.isExogenous && Number.isFinite(realModelInfo.prob)
        ? invLogit(0.85 * logit(rawProb) + 0.15 * logit(realModelInfo.prob))
        : rawProb

    const currentSpot = currentTokenProbs[0] ?? ws0?.midpoint ?? tok0.analytics?.midpoint ?? 0.5
    const leadProb = clamp01(anchoredProb)
    const leadDeltaCents = (leadProb - currentSpot) * 100
    const ofiScore = ws0?.ofiScore ?? serverLead?.compositePressure ?? 0
    const confidence = ws0?.leadConfidence ?? serverLead?.confidence ?? 0.5
    const drivers = ws0?.leadDrivers ?? serverLead?.drivers ?? []

    return {
      prob: leadProb,
      deltaCents: leadDeltaCents,
      ofiScore,
      confidence,
      vpin: ws0?.vpin ?? serverLead?.vpin ?? 0,
      bidSpoofScore: ws0?.bidSpoofScore ?? tok0.edge?.bidSpoofScore ?? 0,
      askSpoofScore: ws0?.askSpoofScore ?? tok0.edge?.askSpoofScore ?? 0,
      cancelSkew: ws0?.cancelSkew ?? 0,
      microprice: ws0?.microprice ?? serverLead?.microprice ?? currentSpot,
      reason: drivers.slice(0, 4).join(' · ') || `Micro ${((ws0?.microprice ?? currentSpot) * 100).toFixed(1)}¢`,
    }
  }, [displayTokens, liveStreamBooks, currentTokenProbs, realModelInfo])

  // Esports adversarial trap & stream-delay snipe detector
  const esportsTraps = useMemo(() => {
    const tok0 = displayTokens[0]
    if (!tok0) return []
    const ws0 = liveStreamBooks?.[tok0.tokenId]
    const bestBid = ws0?.bestBid ?? tok0.analytics?.bestBid ?? 0
    const bestAsk = ws0?.bestAsk ?? tok0.analytics?.bestAsk ?? 1
    if (bestBid <= 0 && bestAsk >= 1) return []

    const askDepthUsd = (ws0?.asks ?? tok0.bookSnapshot?.asks ?? [])
      .filter((l) => Math.abs(l.price - bestAsk) <= 0.02)
      .reduce((s, l) => s + l.price * l.size, 0)
    const bidDepthUsd = (ws0?.bids ?? tok0.bookSnapshot?.bids ?? [])
      .filter((l) => Math.abs(l.price - bestBid) <= 0.02)
      .reduce((s, l) => s + l.price * l.size, 0)

    return analyzeEsportsAdversarialTraps({
      game: effectiveMatch?.game,
      mapName: effectiveMatch?.currentMap,
      roundScore: effectiveMatch?.roundScore ?? null,
      mapScore: effectiveMatch?.mapScore ?? null,
      bestOf: effectiveMatch?.bestOf,
      marketMidProb: midProbs[0] ?? 0.5,
      bestBid,
      bestAsk,
      exogenousProb: realModelInfo?.isExogenous ? realModelInfo.prob : null,
      fillableAskUsd: askDepthUsd,
      fillableBidUsd: bidDepthUsd,
      cancelSkew: earlyLeadInfo?.cancelSkew ?? 0,
      feedLagStatus: feedLag?.status ?? null,
      feedLagMs: feedLag?.medianLagMs ?? null,
    })
  }, [displayTokens, liveStreamBooks, effectiveMatch, midProbs, realModelInfo, earlyLeadInfo, feedLag])

  // Build merged outcome lines + ms-precision orderbook imbalance history for every team
  const lines: OutcomeLine[] = useMemo(() => {
    const activePrices = liveBuf.marketId === market.marketId ? liveBuf.prices : {}
    const activeImbs = liveBuf.marketId === market.marketId ? liveBuf.imbs : {}

    return displayTokens.map((tok, idx) => {
      const tokHist = historyData?.tokens.find(x => x.tokenId === tok.tokenId)
      const apiSeries = tokHist?.points ?? []
      const lastApiTs = apiSeries.length > 0 ? apiSeries[apiSeries.length - 1].t : 0
      const liveAppends = activePrices[tok.tokenId] ?? []
      const mergedMap = new Map<number, PriceHistoryPoint>()
      for (const pt of apiSeries) mergedMap.set(pt.t, pt)
      for (const pt of liveAppends) {
        if (pt.t > lastApiTs) mergedMap.set(pt.t, pt)
      }

      const currentProb = currentTokenProbs[idx] ?? 0.5
      if (mergedMap.size === 0) {
        mergedMap.set(latestUpdateTs - 60_000, { t: latestUpdateTs - 60_000, p: currentProb })
      }
      if (latestUpdateTs > lastApiTs) {
        mergedMap.set(latestUpdateTs, { t: latestUpdateTs, p: currentProb })
      }

      // Merge DB ms-imbalance history + live WebSocket ms imbalance ticks
      const apiImb = tokHist?.imbalancePoints ?? []
      const liveImb = activeImbs[tok.tokenId] ?? []
      const imbMap = new Map<number, ImbalanceHistoryPoint>()
      for (const pt of apiImb) imbMap.set(pt.t, pt)
      for (const pt of liveImb) imbMap.set(pt.t, pt)

      const wsTok = liveStreamBooks?.[tok.tokenId]
      const currentImb = clampSigned(wsTok?.imbalance ?? tok.analytics?.bidAskImbalance ?? 0)
      const currentImbTs = wsTok && wsTok.venueTs > 0 ? wsTok.venueTs : (wsTok?.updatedAt ?? latestUpdateTs)
      if (wsTok || tok.analytics) {
        imbMap.set(currentImbTs, { t: currentImbTs, imb: currentImb })
      }

      const palette = OUTCOME_COLORS[idx % OUTCOME_COLORS.length]
      return {
        index: idx,
        tokenId: tok.tokenId,
        name: tok.outcomeName || `Outcome ${idx + 1}`,
        color: palette.line,
        glowColor: palette.glow,
        currentProb,
        history: [...mergedMap.values()].sort((a, b) => a.t - b.t),
        currentImbalance: currentImb,
        imbalanceHistory: [...imbMap.values()].sort((a, b) => a.t - b.t),
      }
    })
  }, [displayTokens, historyData, currentTokenProbs, liveBuf, market.marketId, latestUpdateTs, liveStreamBooks])

  // Build whale placed/executed order markers (skill-filtered when wallet attribution is available)
  const whaleMarkers = useMemo(
    () => buildWhaleChartMarkers(displayTokens, liveStreamBooks, walletSkillByToken),
    [displayTokens, liveStreamBooks, walletSkillByToken],
  )

  // Full + zoomed time domain across probability lines, imbalance ms ticks, and whale orders
  const { fullMinTs, fullMaxTs, tMin, tMax, spanMs, xTicks, gridPts } = useMemo(() => {
    const allTs = [
      ...lines.flatMap(l => l.history.map(p => p.t)),
      ...lines.flatMap(l => l.imbalanceHistory.map(p => p.t)),
    ]
    const rawMin = allTs.length > 0 ? Math.min(...allTs) : latestUpdateTs - 3600_000
    const rawMax = allTs.length > 0 ? Math.max(...allTs) : latestUpdateTs
    // Include whale timestamps only if within reasonable recent span of the active chart
    const fullSpan = Math.max(60_000, rawMax - rawMin)
    const minTs = rawMin
    const maxTs = Math.max(rawMin + 1_000, rawMax)

    const visMin = minTs + zoomRange[0] * fullSpan
    const visMax = Math.max(visMin + Math.min(fullSpan, 200), minTs + zoomRange[1] * fullSpan)
    const visSpan = Math.max(200, visMax - visMin)

    const gridCount = 120
    const grid = Array.from({ length: gridCount }, (_, i) => visMin + (visSpan * i) / (gridCount - 1))
    const ticks = [0.15, 0.5, 0.85].map(frac => ({
      frac,
      ts: visMin + visSpan * frac,
      label: fmtAxisTickTime(visMin + visSpan * frac, visSpan, mode),
    }))

    return {
      fullMinTs: minTs,
      fullMaxTs: maxTs,
      tMin: visMin,
      tMax: visMax,
      spanMs: visSpan,
      xTicks: ticks,
      gridPts: grid,
    }
  }, [lines, zoomRange, mode, latestUpdateTs])

  const isZoomed = zoomRange[0] > 0.001 || zoomRange[1] < 0.999

  // Live Binance direct spot lead (<50ms) when viewing a crypto strike / Up-Down market
  const cryptoIsAbove = useMemo(() => {
    const q = (market.question || market.title || '').toLowerCase()
    return !/\b(below|under|dip|drop|down)\b/.test(q)
  }, [market.question, market.title])
  const { cryptoLead } = useCryptoSpotLead({
    asset: historyData?.cryptoModel?.asset ?? null,
    strikePrice: historyData?.cryptoModel?.strikePrice ?? null,
    endDate: market.endDate ?? null,
    isAboveStrike: cryptoIsAbove,
  })

  // Advanced Causal Scenario Engine (anchored CS2/Val MR12 DP + MOBA + Crypto branches, strictly 30s)
  const curvePrediction: CurvePredictionResult | null = useMemo(() => {
    const tok0 = displayTokens[0]
    if (!tok0) return null
    const ws0 = liveStreamBooks?.[tok0.tokenId]
    const p0 = currentTokenProbs[0] ?? ws0?.midpoint ?? tok0.analytics?.midpoint ?? 0.5
    const qLower = (market.question || market.title || '').toLowerCase()
    const isPropMarket = /\b(o\/u|over\/under|total|handicap|spread|kill|both teams)\b/i.test(qLower)
    const mapMatch = qLower.match(/\bmap\s*(\d+)\s*winner\b/i)
    const reqMap = mapMatch ? Number(mapMatch[1]) : null

    let esportsInput: Parameters<typeof predictProbabilityCurve>[0]['esports'] = null
    if (effectiveMatch && !isPropMarket) {
      const activeMapNum = effectiveMatch.mapScore[0] + effectiveMatch.mapScore[1] + 1
      const isMapWinnerMarket = reqMap != null && reqMap === activeMapNum
      const primaryOutcome = tok0.outcomeName || 'Outcome A'
      let invertForOutcome0 = false
      if (displayTokens.length >= 2) {
        if (
          teamTokensAlign(displayTokens[1].outcomeName, effectiveMatch.teamA) &&
          !teamTokensAlign(primaryOutcome, effectiveMatch.teamA)
        ) {
          invertForOutcome0 = true
        } else if (teamTokensAlign(primaryOutcome, effectiveMatch.teamB)) {
          invertForOutcome0 = true
        }
      }

      const rawSide =
        activeOverride.teamASide ??
        effectiveMatch.teamASide ??
        serverEsportsMatch?.teamASide ??
        'unknown'
      const mergedSide: 'CT' | 'T' | 'unknown' =
        rawSide === 'CT' || rawSide === 'T' ? rawSide : 'unknown'
      const mergedEconomy =
        activeOverride.buyTierA || activeOverride.buyTierB
          ? {
              ...(effectiveMatch.economy ?? serverEsportsMatch?.economy ?? {}),
              buyTierA: activeOverride.buyTierA ?? effectiveMatch.economy?.buyTierA ?? serverEsportsMatch?.economy?.buyTierA,
              buyTierB: activeOverride.buyTierB ?? effectiveMatch.economy?.buyTierB ?? serverEsportsMatch?.economy?.buyTierB,
            }
          : (effectiveMatch.economy ?? serverEsportsMatch?.economy ?? null)
      const mergedLiveRound =
        activeOverride.aliveA != null || activeOverride.aliveB != null || activeOverride.bombPlanted != null
          ? {
              ...(effectiveMatch.liveRound ?? serverEsportsMatch?.liveRound ?? {}),
              aliveA: activeOverride.aliveA ?? effectiveMatch.liveRound?.aliveA ?? 5,
              aliveB: activeOverride.aliveB ?? effectiveMatch.liveRound?.aliveB ?? 5,
              bombPlanted: activeOverride.bombPlanted ?? effectiveMatch.liveRound?.bombPlanted ?? false,
            }
          : (effectiveMatch.liveRound ?? serverEsportsMatch?.liveRound ?? null)

      const mergedMoba =
        effectiveMatch.mobaObjectives ??
        serverEsportsMatch?.mobaObjectives ??
        (effectiveMatch.goldLead != null || effectiveMatch.gameTimeSec != null
          ? {
              goldLead: effectiveMatch.goldLead,
              gameTimeSec: effectiveMatch.gameTimeSec,
            }
          : null)

      esportsInput = {
        game: effectiveMatch.game,
        teamA: effectiveMatch.teamA,
        teamB: effectiveMatch.teamB,
        bestOf: effectiveMatch.bestOf,
        mapScore: effectiveMatch.mapScore,
        roundScore: effectiveMatch.roundScore,
        currentMap: effectiveMatch.currentMap,
        teamASide: mergedSide,
        isMapWinnerMarket,
        invertForOutcome0,
        sportsbookProbTeamA: effectiveMatch.sportsbookProbTeamA ?? serverEsportsMatch?.sportsbookProbTeamA ?? null,
        economy: mergedEconomy,
        liveRound: mergedLiveRound,
        moba: mergedMoba,
        hasManualOverride,
      }
    }

    const skillReport0 = walletSkillByToken?.[tok0.tokenId]
    const smartFlowScore =
      skillReport0 && skillReport0.uniqueWallets > 0
        ? clampSigned(skillReport0.effectiveSmartFlowScore)
        : null

    return predictProbabilityCurve({
      currentProb: p0,
      outcomeName: tok0.outcomeName || 'Outcome A',
      opponentName: displayTokens[1]?.outcomeName || 'Outcome B',
      truthEstimate,
      feedLag,
      priceDrivers,
      structuralProb: structuralFairProb ?? null,
      micro: {
        microMinusMidCents: ws0?.microMinusMidCents ?? null,
        ofiZScore: ws0?.ofiZScore ?? null,
        cancelSkew: ws0?.cancelSkew ?? earlyLeadInfo?.cancelSkew ?? null,
        hawkesImbalance: ws0?.hawkesImbalance ?? null,
        smartFlowScore,
        bookTrust: ws0?.robustTrust ?? null,
        vpin: ws0?.vpin ?? earlyLeadInfo?.vpin ?? null,
        spread: ws0?.spread ?? tok0.analytics?.spread ?? null,
      },
      esports: esportsInput,
      cryptoLead,
      horizonsSec: [0, 5, 10, 15, 20, 25, 30],
    })
  }, [
    displayTokens,
    liveStreamBooks,
    currentTokenProbs,
    market.question,
    market.title,
    effectiveMatch,
    serverEsportsMatch,
    activeOverride,
    hasManualOverride,
    walletSkillByToken,
    truthEstimate,
    feedLag,
    priceDrivers,
    structuralFairProb,
    earlyLeadInfo,
    cryptoLead,
  ])

  // ── 1-Second Live External Leader Recorder (Binance WS, Sharp Sportsbook Odds, Live Score DP) ──
  // Appends live external truth ticks locally in <1s AND persists to SQLite `leader_series`
  // so real causal leader curves accumulate continuously instead of starting empty!
  useEffect(() => {
    const tok0 = displayTokens[0]
    if (!tok0) return
    const now = Date.now()
    const ticksToRecord: Array<{
      tokenId: string
      ts: number
      source: 'crypto_binance' | 'sharp_odds' | 'live_score'
      label: string
      prob: number
      spot?: number
    }> = []

    if (cryptoLead && Number.isFinite(cryptoLead.probFromSpot)) {
      ticksToRecord.push({
        tokenId: tok0.tokenId,
        ts: now,
        source: 'crypto_binance',
        label: `Binance ${cryptoLead.asset} Spot → Digital %`,
        prob: cryptoLead.probFromSpot,
        spot: cryptoLead.spotPrice,
      })
    }

    const sbA = effectiveMatch?.sportsbookProbTeamA ?? serverEsportsMatch?.sportsbookProbTeamA ?? null
    if (sbA != null && Number.isFinite(sbA) && sbA > 0.01 && sbA < 0.99 && effectiveMatch) {
      const qLow = (market.question || market.title || '').toLowerCase()
      const isMatchWinner = !/\b(map\s*\d+|handicap|spread|total|o\/u|over\/under|kill|round)\b/i.test(qLow)
      if (isMatchWinner) {
        let alignedSb = sbA
        if (
          displayTokens.length >= 2 &&
          teamTokensAlign(displayTokens[1].outcomeName, effectiveMatch.teamA) &&
          !teamTokensAlign(tok0.outcomeName, effectiveMatch.teamA)
        ) {
          alignedSb = 1 - sbA
        } else if (teamTokensAlign(tok0.outcomeName, effectiveMatch.teamB)) {
          alignedSb = 1 - sbA
        }
        ticksToRecord.push({
          tokenId: tok0.tokenId,
          ts: now,
          source: 'sharp_odds',
          label: 'Sharp Sportsbook Odds (1s)',
          prob: clamp01(alignedSb),
        })
      }
    }

    if (realModelInfo?.isExogenous && Number.isFinite(realModelInfo.prob) && !cryptoLead) {
      ticksToRecord.push({
        tokenId: tok0.tokenId,
        ts: now,
        source: 'live_score',
        label: `${realModelInfo.sourceLabel} (1s)`,
        prob: realModelInfo.prob,
      })
    }

    if (ticksToRecord.length === 0) return

    const freshTicks = ticksToRecord.filter((tk) => {
      const key = `${tk.tokenId}:${tk.source}`
      const prev = lastPostLeaderRef.current[key]
      if (prev && now - prev.ts < 1_000) return false
      if (prev && Math.abs(tk.prob - prev.p) < 0.0015 && now - prev.ts < 5_000) return false
      lastPostLeaderRef.current[key] = { ts: now, p: tk.prob }
      return true
    })

    if (freshTicks.length === 0) return

    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      setLiveLeaderBuf((prev) => {
        const same = prev.marketId === market.marketId
        const nextBySource: Record<string, Array<{ t: number; p: number; spot?: number }>> = same
          ? { ...prev.bySource }
          : {}
        for (const tk of freshTicks) {
          const cur = nextBySource[tk.source] ?? []
          const next = [...cur, { t: tk.ts, p: tk.prob, spot: tk.spot }]
          if (next.length > 400) next.shift()
          nextBySource[tk.source] = next
        }
        return { marketId: market.marketId, bySource: nextBySource }
      })
    })

    fetch('/api/record-leader', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticks: freshTicks }),
    }).catch(() => { /* ignore background recorder errors */ })

    return () => { cancelled = true }
  }, [
    displayTokens,
    market.marketId,
    market.question,
    market.title,
    cryptoLead,
    effectiveMatch,
    serverEsportsMatch,
    realModelInfo,
  ])

  // Merge API historical leader curves (Binance klines, Liquid Parent Implied, SQLite 1s)
  // with live session-recorded ticks (Binance <50ms WS, Sharp Odds 1s, Live Score 1s)
  const allLeaderSeries: LeaderSeriesPayload[] = useMemo(() => {
    const merged = new Map<string, LeaderSeriesPayload>()
    const apiList = historyData?.leaderSeries ?? []
    for (const s of apiList) {
      merged.set(s.kind, { ...s, points: [...s.points] })
    }

    const activeBuf = liveLeaderBuf.marketId === market.marketId ? liveLeaderBuf.bySource : {}
    const appendSource = (
      kind: LeaderSeriesPayload['kind'],
      defaultLabel: string,
      defaultDetail: string,
      pts: Array<{ t: number; p: number; spot?: number }>,
    ) => {
      if (pts.length === 0) return
      const existing = merged.get(kind)
      if (existing) {
        const lastT = existing.points.length > 0 ? existing.points[existing.points.length - 1].t : 0
        const toAdd = pts.filter((p) => p.t > lastT)
        if (toAdd.length > 0) {
          existing.points = [...existing.points, ...toAdd]
        }
      } else if (pts.length >= 2) {
        merged.set(kind, {
          id: `live_${kind}`,
          label: defaultLabel,
          kind,
          detail: defaultDetail,
          points: pts,
        })
      }
    }

    if (activeBuf.crypto_binance) {
      appendSource(
        'crypto_binance',
        `Binance ${cryptoLead?.asset ?? 'Spot'} → Digital %`,
        'Direct Binance <50ms WebSocket spot probability curve',
        activeBuf.crypto_binance,
      )
    }
    if (activeBuf.sharp_odds) {
      appendSource(
        'sharp_odds',
        'Sharp Sportsbook Odds (1s)',
        '1s recorded de-vigged external sportsbook curve',
        activeBuf.sharp_odds,
      )
    }
    if (activeBuf.live_score) {
      appendSource(
        'live_score',
        `${realModelInfo?.sourceLabel ?? 'Live Score DP'} (1s)`,
        '1s recorded live game-state model probability curve',
        activeBuf.live_score,
      )
    }

    // Priority order: Crypto Binance > Liquid Esports Parent Sibling > Sharp Sportsbook Odds > Live Score DP
    const rank = (k: LeaderSeriesPayload['kind']) =>
      k === 'crypto_binance' ? 0 : k === 'esports_sibling' ? 1 : k === 'sharp_odds' ? 2 : 3
    return Array.from(merged.values()).sort((a, b) => rank(a.kind) - rank(b.kind))
  }, [historyData?.leaderSeries, liveLeaderBuf, market.marketId, cryptoLead?.asset, realModelInfo?.sourceLabel])

  const activeLeader: LeaderSeriesPayload | null = useMemo(() => {
    if (allLeaderSeries.length === 0) return null
    if (selectedLeaderId) {
      const found = allLeaderSeries.find((s) => s.id === selectedLeaderId)
      if (found) return found
    }
    return allLeaderSeries[0]
  }, [allLeaderSeries, selectedLeaderId])

  const leaderAnalysis: LeaderAnalysisResult | null = useMemo(() => {
    if (!activeLeader || !lines[0]) return null
    const tok0 = displayTokens[0]
    const ws0 = tok0 ? liveStreamBooks?.[tok0.tokenId] : undefined
    const liveLeaderProb =
      activeLeader.kind === 'crypto_binance' && cryptoLead
        ? cryptoLead.probFromSpot
        : activeLeader.points[activeLeader.points.length - 1]?.p
    const secondaryLeader = allLeaderSeries.find((s) => s.id !== activeLeader.id) ?? null
    const currentSecondaryLeaderProb = secondaryLeader
      ? secondaryLeader.kind === 'crypto_binance' && cryptoLead
        ? cryptoLead.probFromSpot
        : secondaryLeader.points[secondaryLeader.points.length - 1]?.p ?? null
      : null
    const curBidUsd = ws0 ? ws0.bids.slice(0, 10).reduce((s, l) => s + l.price * l.size, 0) : null
    const curAskUsd = ws0 ? ws0.asks.slice(0, 10).reduce((s, l) => s + l.price * l.size, 0) : null

    return analyzeLeaderVsPolymarket({
      leader: activeLeader,
      polyPoints: lines[0].history,
      currentPolyProb: lines[0].currentProb,
      currentLeaderProb: liveLeaderProb,
      secondaryLeader,
      currentSecondaryLeaderProb,
      microHistory: lines[0].imbalanceHistory,
      currentMicro: {
        imb: ws0?.imbalance ?? lines[0].currentImbalance,
        microDeltaCents: ws0?.microMinusMidCents ?? null,
        bidUsd: curBidUsd,
        askUsd: curAskUsd,
      },
      whales: whaleMarkers.map((w) => ({
        ts: w.ts,
        side: w.side,
        outcomeIndex: w.outcomeIndex,
        notionalUsd: w.notionalUsd,
      })),
    })
  }, [activeLeader, allLeaderSeries, displayTokens, liveStreamBooks, lines, cryptoLead, whaleMarkers])

  // Explicit, quant-honest Next <=30s Predicted Probability Value (strictly gated against lagging feeds)
  const next30sTarget: Next30sTargetResult | null = useMemo(() => {
    const tok0 = displayTokens[0]
    const line0 = lines[0]
    if (!tok0 || !line0) return null
    const ws0 = liveStreamBooks?.[tok0.tokenId]
    const skill0 = walletSkillByToken?.[tok0.tokenId]
    const smartFlow =
      skill0 && skill0.uniqueWallets > 0
        ? clampSigned(skill0.effectiveSmartFlowScore)
        : null

    return computeNext30sTargetProb({
      currentPolyProb: line0.currentProb,
      leaderAnalysis,
      feedLagStatus: feedLag?.status ?? null,
      feedLagMs: feedLag?.medianLagMs ?? null,
      micro: {
        microMinusMidCents: ws0?.microMinusMidCents ?? null,
        ofiZScore: ws0?.ofiZScore ?? null,
        cancelSkew: ws0?.cancelSkew ?? earlyLeadInfo?.cancelSkew ?? null,
        smartFlowScore: smartFlow,
        bookTrust: ws0?.robustTrust ?? null,
        spread: ws0?.spread ?? tok0.analytics?.spread ?? null,
      },
      manualOverrideProb: hasManualOverride ? (curvePrediction?.causalAnchorProb ?? null) : null,
    })
  }, [
    displayTokens,
    lines,
    liveStreamBooks,
    walletSkillByToken,
    leaderAnalysis,
    feedLag,
    earlyLeadInfo,
    hasManualOverride,
    curvePrediction,
  ])

  // Points displayed for the active leader curve (Basis-Calibrated online transfer vs Raw external curve)
  const displayedLeaderPoints = useMemo(() => {
    if (!activeLeader) return []
    if (
      showCalibratedLeader &&
      leaderAnalysis?.ready &&
      leaderAnalysis.calibratedPoints.length >= 2
    ) {
      return leaderAnalysis.calibratedPoints
    }
    return activeLeader.points
  }, [activeLeader, showCalibratedLeader, leaderAnalysis])

  // Full-width SVG layout (100% of plotW dedicated to real curves from t_0 -> NOW — zero fake flat-line box)
  const W = 900
  const H = 280
  const PAD_L = showImbalance ? 42 : 14
  const PAD_R = 118
  const PAD_T = 18
  const PAD_B = 28
  const plotW = W - PAD_L - PAD_R
  const plotH = H - PAD_T - PAD_B

  const toX = useCallback(
    (t: number) => PAD_L + ((t - tMin) / Math.max(1, tMax - tMin)) * plotW,
    [tMin, tMax, PAD_L, plotW],
  )
  const toY = useCallback(
    (p: number) => PAD_T + (1 - clamp01(p)) * plotH,
    [plotH],
  )
  const imbToY = useCallback(
    (imb: number) => toY((clampSigned(imb) + 1) / 2),
    [toY],
  )

  const svgPaths = useMemo(() => {
    return lines.map((line) => {
      const windowed = sliceSeriesToWindow(line.history, tMin, tMax)
      const coords = windowed.map(pt => ({ x: toX(pt.t), y: toY(pt.p) }))
      return {
        line,
        coords,
        path: buildSmoothSvgPath(coords, PAD_T, PAD_T + plotH),
        lastCoord: coords[coords.length - 1] ?? { x: PAD_L + plotW, y: toY(line.currentProb) },
      }
    })
  }, [lines, tMin, tMax, toX, toY, PAD_L, plotH, plotW])

  // Real Causal Leader Curve SVG Path + Dislocation Shading Ribbon (t_0 -> NOW)
  const leaderSvg = useMemo(() => {
    if (!showLeaderCurve || !activeLeader || displayedLeaderPoints.length < 2 || !lines[0]) return null
    const windowed = sliceSeriesToWindow(displayedLeaderPoints, tMin, tMax)
    if (windowed.length < 2) return null

    const coords = windowed.map((pt) => ({ x: toX(pt.t), y: toY(pt.p), pt }))
    const path = buildSmoothSvgPath(
      coords.map((c) => ({ x: c.x, y: c.y })),
      PAD_T,
      PAD_T + plotH,
      1.5,
    )

    // Build closed dislocation ribbon between Leader curve and Polymarket Outcome 0 curve
    const polyHist = lines[0].history
    const upperPts: string[] = []
    const lowerPts: string[] = []
    for (const c of coords) {
      const nearPoly = findNearestPoint(polyHist, c.pt.t)
      if (!nearPoly) continue
      upperPts.push(`${c.x.toFixed(2)},${c.y.toFixed(2)}`)
      lowerPts.push(`${c.x.toFixed(2)},${toY(nearPoly.p).toFixed(2)}`)
    }
    const ribbonPoints = upperPts.length >= 2 ? [...upperPts, ...lowerPts.reverse()].join(' ') : ''
    const lastCoord = coords[coords.length - 1]

    return { path, ribbonPoints, lastCoord }
  }, [showLeaderCurve, activeLeader, displayedLeaderPoints, lines, tMin, tMax, toX, toY, PAD_T, plotH])

  const selectedLine = lines[selectedTokenIndex] ?? lines[0] ?? null
  const selectedWs = selectedLine ? liveStreamBooks?.[selectedLine.tokenId] : undefined
  const selectedTrust = selectedWs?.robustTrust ?? null
  const selectedTrusted = selectedTrust == null ? true : selectedTrust >= 0.5
  const selectedMicroMinusMid = selectedWs?.microMinusMidCents ?? null
  const selectedOfiZ = selectedWs?.ofiZScore ?? null

  // Single selected-outcome spoof-resistant imbalance curve (dimmed when trust < 0.5)
  const imbPaths = useMemo(() => {
    if (!showImbalance || !selectedLine) return []
    const windowed = sliceSeriesToWindow(selectedLine.imbalanceHistory, tMin, tMax)
    const coords = windowed.map(pt => ({
      t: pt.t,
      imb: pt.imb,
      x: toX(pt.t),
      y: imbToY(pt.imb),
    }))
    const polylinePath = coords
      .map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(2)} ${c.y.toFixed(2)}`)
      .join(' ')
    const stride = coords.length > 90 ? Math.ceil(coords.length / 90) : 1
    const dots = coords.filter((_, idx) => idx % stride === 0 || idx === coords.length - 1)
    return [
      {
        line: selectedLine,
        path: polylinePath,
        dots,
        count: selectedLine.imbalanceHistory.length,
        trusted: selectedTrusted,
      },
    ]
  }, [showImbalance, selectedLine, selectedTrusted, tMin, tMax, toX, imbToY])

  // Visible whale placed/executed orders inside the current zoom window
  const visibleWhales = useMemo(() => {
    if (!showWhales) return []
    return whaleMarkers.filter((w) => w.ts >= tMin && w.ts <= tMax)
  }, [showWhales, whaleMarkers, tMin, tMax])

  // Market sum / arbitrage overround check
  const probSum = currentTokenProbs.reduce((s, p) => s + p, 0)
  const overroundPct = (probSum - 1) * 100
  const edgeVsRealCents = realModelInfo && realModelInfo.isExogenous && lines[0]
    ? (realModelInfo.prob - lines[0].currentProb) * 100
    : null

  // Exact ms crosshair lookup for probability, both teams' imbalances, and nearby whale orders
  const hoverInfo = useMemo(() => {
    if (hoverIdx == null || !gridPts[hoverIdx]) return null
    const targetT = gridPts[hoverIdx]
    const vals = lines.map((line) => {
      const nearProb = findNearestPoint(line.history, targetT)
      const nearImb = findNearestPoint(line.imbalanceHistory, targetT)
      return {
        name: line.name,
        color: line.color,
        isSelected: line.index === selectedTokenIndex,
        prob: nearProb?.p ?? line.currentProb,
        probTs: nearProb?.t ?? null,
        imb: nearImb?.imb ?? line.currentImbalance,
        imbTs: nearImb?.t ?? null,
      }
    })

    let nearWhale: WhaleChartMarker | null = null
    if (hoveredWhaleId) {
      nearWhale = visibleWhales.find(w => w.id === hoveredWhaleId) ?? null
    } else if (visibleWhales.length > 0) {
      const tolMs = Math.max(250, spanMs * 0.03)
      let bestDist = Infinity
      for (const w of visibleWhales) {
        const d = Math.abs(w.ts - targetT)
        if (d <= tolMs && d < bestDist) {
          bestDist = d
          nearWhale = w
        }
      }
    }

    const nearLeader =
      showLeaderCurve && activeLeader && displayedLeaderPoints.length >= 2
        ? findNearestPoint(displayedLeaderPoints, targetT)
        : null

    return { t: targetT, x: toX(targetT), vals, nearWhale, nearLeader }
  }, [hoverIdx, gridPts, lines, selectedTokenIndex, toX, hoveredWhaleId, visibleWhales, spanMs, showLeaderCurve, activeLeader, displayedLeaderPoints])

  const zoomBy = useCallback(
    (factor: number, centerFrac?: number) => {
      setZoomRange(([a, b]) => {
        const span = b - a
        const c = centerFrac != null ? a + centerFrac * span : (a + b) / 2
        const nextSpan = clamp01(span * factor)
        const minFrac = Math.min(0.5, 200 / Math.max(200, fullMaxTs - fullMinTs))
        const clampedSpan = Math.max(minFrac, Math.min(1, nextSpan))
        let lo = c - clampedSpan * 0.5
        let hi = c + clampedSpan * 0.5
        if (lo < 0) {
          hi -= lo
          lo = 0
        }
        if (hi > 1) {
          lo -= hi - 1
          hi = 1
        }
        return [Math.max(0, lo), Math.min(1, hi)]
      })
    },
    [setZoomRange, fullMaxTs, fullMinTs],
  )

  const handleSvgMouseDown = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    const relX = ((e.clientX - rect.left) / rect.width) * W
    if (relX < PAD_L || relX > PAD_L + plotW) return
    const frac = clamp01((relX - PAD_L) / plotW)
    setSvgDrag({ startFrac: frac, curFrac: frac })
  }

  const handleSvgMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    const relX = ((e.clientX - rect.left) / rect.width) * W
    if (relX < PAD_L || relX > PAD_L + plotW) {
      setHoverIdx(null)
      if (svgDrag) {
        const clamped = relX < PAD_L ? 0 : 1
        setSvgDrag(prev => (prev ? { ...prev, curFrac: clamped } : null))
      }
      return
    }
    const frac = clamp01((relX - PAD_L) / Math.max(1, plotW))
    const idx = Math.max(0, Math.min(gridPts.length - 1, Math.round(frac * (gridPts.length - 1))))
    setHoverIdx(idx)
    if (svgDrag) {
      setSvgDrag(prev => (prev ? { ...prev, curFrac: frac } : null))
    }
  }

  const handleSvgMouseUp = () => {
    if (!svgDrag) return
    const f0 = Math.min(svgDrag.startFrac, svgDrag.curFrac)
    const f1 = Math.max(svgDrag.startFrac, svgDrag.curFrac)
    setSvgDrag(null)
    if (f1 - f0 >= 0.015) {
      setZoomRange(([a, b]) => {
        const curSpan = b - a
        return [a + f0 * curSpan, a + f1 * curSpan]
      })
    }
  }

  // Dual-handle Shrink / Expand Scrubber bar pointer handlers
  const beginScrubberDrag = (
    kind: 'left' | 'right' | 'pan',
    e: React.MouseEvent<HTMLDivElement>,
  ) => {
    e.preventDefault()
    e.stopPropagation()
    const track = scrubberRef.current
    if (!track) return
    const rect = track.getBoundingClientRect()
    if (rect.width <= 0) return
    const originX = e.clientX
    const origRange: [number, number] = [...zoomRange]
    const minFrac = Math.max(0.002, Math.min(0.25, 300 / Math.max(300, fullMaxTs - fullMinTs)))

    const onMove = (ev: MouseEvent) => {
      const dxFrac = (ev.clientX - originX) / rect.width
      if (kind === 'left') {
        const nextL = Math.max(0, Math.min(origRange[1] - minFrac, origRange[0] + dxFrac))
        setZoomRange([nextL, origRange[1]])
      } else if (kind === 'right') {
        const nextR = Math.min(1, Math.max(origRange[0] + minFrac, origRange[1] + dxFrac))
        setZoomRange([origRange[0], nextR])
      } else {
        const w = origRange[1] - origRange[0]
        const nextL = Math.max(0, Math.min(1 - w, origRange[0] + dxFrac))
        setZoomRange([nextL, nextL + w])
      }
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  // Mini sparkline path for scrubber preview (Outcome 0)
  const scrubberSparkPath = useMemo(() => {
    const first = lines[0]
    if (!first || first.history.length < 2) return ''
    const span = Math.max(1, fullMaxTs - fullMinTs)
    return first.history
      .map((pt, idx) => {
        const x = clamp01((pt.t - fullMinTs) / span) * 100
        const y = 2 + (1 - clamp01(pt.p)) * 18
        return `${idx === 0 ? 'M' : 'L'} ${x.toFixed(2)} ${y.toFixed(2)}`
      })
      .join(' ')
  }, [lines, fullMinTs, fullMaxTs])

  return (
    <div className="rounded-2xl border border-white/10 bg-[#080c14] p-4 sm:p-5 shadow-2xl">
      {/* ── Top Match / Market Header (mirrors Polymarket Match Card) ────── */}
      <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-xs text-slate-400 mb-1 flex-wrap">
            {effectiveMatch ? (
              <>
                <span className="uppercase tracking-wider text-sky-400 font-bold">{effectiveMatch.game}</span>
                <span>·</span>
                <span className="text-slate-300 truncate max-w-60">{effectiveMatch.tournament}</span>
                <span>·</span>
                <span className="text-rose-400 font-semibold flex items-center gap-1">
                  <span className="h-1.5 w-1.5 rounded-full bg-rose-500 animate-pulse" />
                  Map {effectiveMatch.mapScore[0] + effectiveMatch.mapScore[1] + 1} of {effectiveMatch.bestOf}
                </span>
              </>
            ) : (
              <span className="text-rose-400 font-semibold flex items-center gap-1.5">
                <span className="h-1.5 w-1.5 rounded-full bg-rose-500 animate-pulse" />
                {market.active && !market.closed ? 'LIVE ORDERBOOK CURVE' : 'SETTLED CURVE'}
              </span>
            )}
            <span className="font-mono text-slate-400">{fmtUsdCompact(market.volume24hr || market.volumeAll)} vol</span>
            {selectedWs?.makerPullSide && selectedWs.makerPullSide !== 'NONE' && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-rose-500/15 text-rose-300 border border-rose-400/35">
                ⚡ MAKER PULL ({selectedWs.makerPullSide})
              </span>
            )}
          </div>
          <h3 className="text-base sm:text-lg font-bold text-white truncate">
            {market.question || market.title || eventTitle}
          </h3>
        </div>

        {/* Live Match Scoreboard if Esports or ESPN Sports */}
        {effectiveMatch && (
          <div className="flex items-center gap-4 px-3.5 py-2 rounded-xl bg-white/4 border border-white/8 shrink-0">
            <div className="text-right">
              <div className="text-xs font-bold text-sky-300">{effectiveMatch.teamA}</div>
              <div className="text-[10px] text-slate-500 font-mono">
                {effectiveMatch.game === 'cs2' || effectiveMatch.game === 'valorant'
                  ? `Rd ${effectiveMatch.roundScore[0]}`
                  : 'Maps'}
              </div>
            </div>
            <div className="flex items-center gap-2.5 font-mono">
              <span className="text-xl font-black text-white">{effectiveMatch.mapScore[0]}</span>
              <div className="text-center px-1.5">
                <div className="text-[9px] uppercase tracking-widest text-rose-400 font-bold">● Live</div>
                <div className="text-[10px] text-slate-400 font-semibold">
                  {effectiveMatch.currentMap || `Bo${effectiveMatch.bestOf}`}
                </div>
              </div>
              <span className="text-xl font-black text-white">{effectiveMatch.mapScore[1]}</span>
            </div>
            <div className="text-left">
              <div className="text-xs font-bold text-rose-400">{effectiveMatch.teamB}</div>
              <div className="text-[10px] text-slate-500 font-mono">
                {effectiveMatch.game === 'cs2' || effectiveMatch.game === 'valorant'
                  ? `Rd ${effectiveMatch.roundScore[1]}`
                  : 'Maps'}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* ── Real Live Match % vs Early Lead & Overround Strip ─────────────── */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3 px-3 py-2 rounded-xl bg-white/3 border border-white/6 text-xs">
        <div className="flex items-center gap-2 flex-wrap">
          {realModelInfo ? (
            <>
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-400/30 text-emerald-300 font-bold">
                <span className="w-2.5 h-0.5 bg-emerald-400 inline-block border-t border-dashed border-emerald-300" />
                {realModelInfo.isExogenous ? 'Real Live %' : 'Book Fair'}: {realModelInfo.outcomeLabel} {(realModelInfo.prob * 100).toFixed(1)}%
              </span>
              <span className="text-slate-400">({realModelInfo.sourceLabel} · {realModelInfo.detail})</span>
              {edgeVsRealCents != null && Math.abs(edgeVsRealCents) >= 0.5 && (
                <span className={`font-mono font-bold px-2 py-0.5 rounded ${
                  edgeVsRealCents > 0
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : 'bg-rose-500/15 text-rose-300'
                }`}>
                  {edgeVsRealCents > 0 ? `+${edgeVsRealCents.toFixed(1)}¢ BUY EDGE` : `${edgeVsRealCents.toFixed(1)}¢ OVERPRICED`}
                </span>
              )}
            </>
          ) : (
            <span className="text-slate-400">Live dual-outcome {priceDisplay === 'ask' ? 'Buy Ask (+0.5¢)' : 'Midpoint'} curve</span>
          )}
          {next30sTarget && (
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border font-mono font-bold ${
                next30sTarget.hasGenuineLead
                  ? next30sTarget.deltaCents >= 0
                    ? 'bg-emerald-500/18 border-emerald-400/45 text-emerald-200'
                    : 'bg-rose-500/18 border-rose-400/45 text-rose-200'
                  : next30sTarget.status === 'NO_LEAD_POLY_AHEAD'
                    ? 'bg-amber-500/15 border-amber-400/40 text-amber-200'
                    : 'bg-white/6 border-white/15 text-slate-200'
              }`}
              title={next30sTarget.sourceSummary}
            >
              🎯 Next 30s: {(next30sTarget.targetProb * 100).toFixed(1)}%
              {next30sTarget.hasGenuineLead && Math.abs(next30sTarget.deltaCents) >= 0.4 ? (
                <span className={next30sTarget.deltaCents > 0 ? 'text-emerald-300' : 'text-rose-300'}>
                  ({next30sTarget.deltaCents > 0 ? '↑ +' : '↓ '}{next30sTarget.deltaCents.toFixed(1)}¢)
                </span>
              ) : (
                <span className="text-[10px] font-normal opacity-80">
                  [{next30sTarget.status === 'NO_LEAD_POLY_AHEAD' ? 'Poly ahead — no free-feed lead' : 'Synced'}]
                </span>
              )}
            </span>
          )}
          {earlyLeadInfo && (
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-purple-500/15 border border-purple-400/30 text-purple-200 font-mono font-bold">
              ⚡ Quant Lead: {(earlyLeadInfo.prob * 100).toFixed(1)}%
              {Math.abs(earlyLeadInfo.deltaCents) >= 0.3 && (
                <span className={earlyLeadInfo.deltaCents > 0 ? 'text-emerald-300' : 'text-rose-300'}>
                  ({earlyLeadInfo.deltaCents > 0 ? '↑ +' : '↓ '}{earlyLeadInfo.deltaCents.toFixed(1)}¢)
                </span>
              )}
              <span className="text-[10px] font-normal text-purple-300/80">
                [{earlyLeadInfo.reason} · {(earlyLeadInfo.confidence * 100).toFixed(0)}% conf]
              </span>
            </span>
          )}
          {feedLag && feedLag.samples > 0 && (
            <span
              className={`inline-flex items-center px-2 py-0.5 rounded-full border font-mono text-[11px] font-semibold ${
                feedLag.status === 'FEED_LEADS'
                  ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300'
                  : feedLag.status === 'BOOK_LEADS'
                    ? 'border-rose-400/35 bg-rose-500/15 text-rose-300'
                    : 'border-white/10 bg-white/5 text-slate-300'
              }`}
              title="Empirical score-feed vs CLOB midpoint lag (t_book - t_feed)"
            >
              {feedLag.badgeText}
            </span>
          )}
        </div>

        {/* Sum / Arb indicator */}
        <div className="flex items-center gap-2 font-mono">
          <span className="text-slate-400">
            {priceDisplay === 'ask' ? 'Ask Sum (+0.5¢)' : 'Mid Sum'}: <strong className="text-white">{(probSum * 100).toFixed(1)}%</strong>
          </span>
          {Math.abs(overroundPct) >= 1.0 && (
            <span className={`px-2 py-0.5 rounded text-[11px] font-bold ${
              overroundPct > 0
                ? 'bg-amber-500/15 text-amber-300 border border-amber-400/30'
                : 'bg-emerald-500/15 text-emerald-300 border border-emerald-400/30'
            }`}>
              {overroundPct > 0
                ? `+${overroundPct.toFixed(1)}% Overround`
                : `${overroundPct.toFixed(1)}% Underround (Arb!)`}
            </span>
          )}
        </div>
      </div>

      {/* ── Esports Adversarial Playbook Strip (Eco Traps, Side-Switch & Stale-Book Snipes) ── */}
      {esportsTraps.length > 0 && (
        <div className="mb-3 grid grid-cols-1 md:grid-cols-2 gap-2">
          {esportsTraps.map((trap) => (
            <div
              key={trap.id}
              className={`rounded-xl border px-3 py-2 text-xs flex items-start justify-between gap-2 ${
                trap.direction === 'BUY'
                  ? 'border-emerald-400/30 bg-emerald-500/10 text-emerald-200'
                  : trap.direction === 'SELL'
                    ? 'border-rose-400/30 bg-rose-500/10 text-rose-200'
                    : 'border-amber-400/30 bg-amber-500/10 text-amber-200'
              }`}
            >
              <div className="min-w-0">
                <div className="font-bold uppercase tracking-wider text-[10px] flex items-center gap-1.5">
                  <span>{trap.id === 'STALE_BOOK_SNIPE' ? '⚡' : trap.id === 'MAKERS_FADED' ? '🛡' : '🎯'}</span>
                  <span>{trap.title}</span>
                </div>
                <div className="text-[11px] opacity-90 mt-0.5 leading-snug">{trap.detail}</div>
              </div>
              <span className="shrink-0 font-mono font-bold text-xs px-2 py-0.5 rounded bg-black/30">
                {trap.edgeCents > 0 ? '+' : ''}{trap.edgeCents.toFixed(1)}¢
              </span>
            </div>
          ))}
        </div>
      )}

      {/* ── Main Probability + Imbalance + Whale SVG ────────────────────── */}
      <div className="relative w-full select-none">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="w-full h-auto overflow-visible cursor-crosshair"
          onMouseDown={handleSvgMouseDown}
          onMouseMove={handleSvgMouseMove}
          onMouseUp={handleSvgMouseUp}
          onMouseLeave={() => {
            setHoverIdx(null)
            setHoveredWhaleId(null)
            if (svgDrag) setSvgDrag(null)
          }}
          onDoubleClick={() => setZoomRange([0, 1])}
        >
          <defs>
            <clipPath id={clipId}>
              <rect x={PAD_L} y={PAD_T - 6} width={plotW} height={plotH + 12} />
            </clipPath>
          </defs>

          {/* Left Imbalance Scale Labels (+100% / 0 / -100%) */}
          {showImbalance && (
            <g>
              {[
                { p: 1, txt: '+100%' },
                { p: 0.5, txt: '0 imb' },
                { p: 0, txt: '-100%' },
              ].map((tk) => (
                <text
                  key={tk.txt}
                  x={PAD_L - 6}
                  y={toY(tk.p) + 3.5}
                  textAnchor="end"
                  fill="rgba(148, 163, 184, 0.55)"
                  fontSize="9"
                  fontFamily="ui-monospace, SFMono-Regular, monospace"
                >
                  {tk.txt}
                </text>
              ))}
            </g>
          )}

          {/* Horizontal percentage grid lines: 0%, 25%, 50%, 75%, 100% */}
          {[0, 0.25, 0.5, 0.75, 1].map((pct) => {
            const y = toY(pct)
            return (
              <g key={pct}>
                <line
                  x1={PAD_L}
                  y1={y}
                  x2={PAD_L + plotW}
                  y2={y}
                  stroke={pct === 0.5 && showImbalance ? 'rgba(148, 163, 184, 0.26)' : 'rgba(148, 163, 184, 0.16)'}
                  strokeDasharray={pct === 0.5 && showImbalance ? '4 3' : '2 4'}
                  strokeWidth={1}
                />
                <text
                  x={W - 6}
                  y={y + 4}
                  textAnchor="end"
                  fill="rgba(148, 163, 184, 0.65)"
                  fontSize="11"
                  fontFamily="ui-monospace, SFMono-Regular, monospace"
                >
                  {Math.round(pct * 100)}%
                </text>
              </g>
            )
          })}

          {/* Time axis labels (dynamically show exact HH:MM:SS.mmm when zoomed in) */}
          {xTicks.map((tk) => (
            <text
              key={tk.frac}
              x={toX(tk.ts)}
              y={H - 6}
              textAnchor="middle"
              fill={spanMs <= 180_000 ? 'rgba(125, 211, 252, 0.8)' : 'rgba(148, 163, 184, 0.55)'}
              fontSize="10.5"
              fontFamily="ui-monospace, SFMono-Regular, monospace"
            >
              {tk.label}
            </text>
          ))}

          {/* Clipped plot elements: Reference line, Truth Band, Imbalance Curves, Prob Curves, Whale Pins */}
          <g clipPath={`url(#${clipId})`}>
            {/* Truth Engine 80% Credible Band + Fair Reference */}
            {truthEstimate && (
              <g>
                <rect
                  x={PAD_L}
                  y={toY(truthEstimate.ci80[1])}
                  width={plotW}
                  height={Math.max(2, toY(truthEstimate.ci80[0]) - toY(truthEstimate.ci80[1]))}
                  fill="rgba(167, 139, 250, 0.11)"
                  stroke="rgba(167, 139, 250, 0.25)"
                  strokeWidth={0.75}
                />
                <line
                  x1={PAD_L}
                  y1={toY(truthEstimate.fair)}
                  x2={PAD_L + plotW}
                  y2={toY(truthEstimate.fair)}
                  stroke="rgba(196, 181, 253, 0.85)"
                  strokeWidth={1.3}
                  strokeDasharray="4 4"
                />
              </g>
            )}

            {/* Real Live % dashed reference line */}
            {realModelInfo && (
              <line
                x1={PAD_L}
                y1={toY(realModelInfo.prob)}
                x2={PAD_L + plotW}
                y2={toY(realModelInfo.prob)}
                stroke={REAL_MODEL_COLOR}
                strokeWidth={1.6}
                strokeDasharray="6 4"
                opacity={0.85}
              />
            )}

            {/* Spoof-Resistant Selected-Outcome Imbalance Curve + MS Dots */}
            {imbPaths.map(({ line, path, dots, trusted }) => (
              <g key={`imb-${line.tokenId}`}>
                {path && (
                  <path
                    d={path}
                    fill="none"
                    stroke={line.color}
                    strokeWidth={1.6}
                    strokeDasharray={trusted ? '2 4' : '1 6'}
                    strokeLinecap="round"
                    strokeOpacity={trusted ? 0.85 : 0.25}
                  />
                )}
                {dots.map((d, dIdx) => (
                  <circle
                    key={`idot-${line.tokenId}-${d.t}-${dIdx}`}
                    cx={d.x}
                    cy={d.y}
                    r={2.1}
                    fill={line.color}
                    fillOpacity={trusted ? 0.92 : 0.28}
                    stroke="#080c14"
                    strokeWidth={0.6}
                  />
                ))}
              </g>
            ))}

            {/* Outcome Probability Curves */}
            {svgPaths.map(({ line, path, lastCoord }) => {
              const isSelected = line.index === selectedTokenIndex
              return (
                <g
                  key={line.tokenId}
                  onClick={() => onSelectOutcome?.(line.index)}
                  className={onSelectOutcome ? 'cursor-pointer' : undefined}
                >
                  <path
                    d={path}
                    fill="none"
                    stroke={line.glowColor}
                    strokeWidth={isSelected ? 5.5 : 3.5}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <path
                    d={path}
                    fill="none"
                    stroke={line.color}
                    strokeWidth={isSelected ? 2.4 : 1.9}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  {!isZoomed && (
                    <>
                      <circle cx={lastCoord.x} cy={lastCoord.y} r={9} fill={line.glowColor} />
                      <circle cx={lastCoord.x} cy={lastCoord.y} r={4} fill={line.color} />
                    </>
                  )}
                </g>
              )
            })}

            {/* Real External Causal Leader Curve (t₀ → NOW: Binance Spot / Liquid Parent Implied / 1s Sharp Odds) */}
            {leaderSvg && activeLeader && (
              <g>
                {leaderSvg.ribbonPoints && (
                  <polygon
                    points={leaderSvg.ribbonPoints}
                    fill={
                      ((showCalibratedLeader ? leaderAnalysis?.calibratedGapCents : leaderAnalysis?.currentGapCents) ?? 0) >= 0
                        ? 'rgba(16, 185, 129, 0.13)'
                        : 'rgba(244, 63, 94, 0.13)'
                    }
                    stroke="none"
                  />
                )}
                <path
                  d={leaderSvg.path}
                  fill="none"
                  stroke="rgba(251, 191, 36, 0.30)"
                  strokeWidth={5}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <path
                  d={leaderSvg.path}
                  fill="none"
                  stroke={LEADER_CURVE_COLOR}
                  strokeWidth={2.1}
                  strokeDasharray="6 3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {!isZoomed && leaderSvg.lastCoord && (
                  <>
                    <circle cx={leaderSvg.lastCoord.x} cy={leaderSvg.lastCoord.y} r={7.5} fill="rgba(251, 191, 36, 0.25)" />
                    <circle cx={leaderSvg.lastCoord.x} cy={leaderSvg.lastCoord.y} r={3.5} fill={LEADER_CURVE_COLOR} stroke="#080c14" strokeWidth={1} />
                  </>
                )}
              </g>
            )}

            {/* Next <=30s Directional Target Marker at NOW (ONLY when a genuine leading signal exists) */}
            {!isZoomed && next30sTarget && next30sTarget.hasGenuineLead && Math.abs(next30sTarget.deltaCents) >= 0.4 && svgPaths[0] && (
              <g>
                {(() => {
                  const curX = Math.min(PAD_L + plotW - 2, svgPaths[0].lastCoord.x)
                  const curY = svgPaths[0].lastCoord.y
                  const tgtY = toY(next30sTarget.targetProb)
                  const isUp = next30sTarget.deltaCents > 0
                  const col = isUp ? '#34d399' : '#fb7185'
                  const bandTopY = toY(next30sTarget.bandHigh)
                  const bandBotY = toY(next30sTarget.bandLow)
                  return (
                    <>
                      <line
                        x1={curX}
                        y1={bandTopY}
                        x2={curX}
                        y2={bandBotY}
                        stroke={col}
                        strokeOpacity={0.35}
                        strokeWidth={5}
                        strokeLinecap="round"
                      />
                      <line
                        x1={curX}
                        y1={curY}
                        x2={curX}
                        y2={tgtY}
                        stroke={col}
                        strokeWidth={2}
                        strokeDasharray="2 2"
                      />
                      <circle cx={curX} cy={tgtY} r={4.5} fill={col} stroke="#080c14" strokeWidth={1.3} />
                    </>
                  )
                })()}
              </g>
            )}

            {/* Whale Placed / Executed Orders marked with Buy/Sell & exact price */}
            {(() => {
              const topLabeled = new Set(
                [...visibleWhales]
                  .sort((a, b) => b.notionalUsd - a.notionalUsd)
                  .slice(0, 8)
                  .map(w => w.id),
              )
              return visibleWhales.map((w, idx) => {
                const wx = toX(w.ts)
                const wy = toY(w.price)
                const isBuy = w.side === 'BUY'
                const pinFill = isBuy ? '#10b981' : '#f43f5e'
                const triPoints = isBuy
                  ? `${wx},${wy - 6.5} ${wx - 5.5},${wy + 4.5} ${wx + 5.5},${wy + 4.5}`
                  : `${wx},${wy + 6.5} ${wx - 5.5},${wy - 4.5} ${wx + 5.5},${wy - 4.5}`
                const showLabel = topLabeled.has(w.id) || hoveredWhaleId === w.id
                const labelAbove = wy > PAD_T + 26 && (isBuy || idx % 2 === 0)
                const labelY = labelAbove ? wy - 10 : wy + 17
                const clampedX = Math.max(PAD_L + 30, Math.min(PAD_L + plotW - 30, wx))
                const priceLabel = `${isBuy ? 'B' : 'S'} ${(w.price * 100).toFixed(1)}¢`

                return (
                  <g
                    key={w.id}
                    onMouseEnter={() => setHoveredWhaleId(w.id)}
                    onMouseLeave={() => setHoveredWhaleId(null)}
                    className="cursor-pointer"
                  >
                    <circle
                      cx={wx}
                      cy={wy}
                      r={
                        hoveredWhaleId === w.id
                          ? 11
                          : w.effectiveUsd != null
                            ? Math.min(11, Math.max(5.5, 4.5 + Math.log10(Math.max(40, w.effectiveUsd)) * 2.0))
                            : 7.5
                      }
                      fill="rgba(251, 191, 36, 0.16)"
                      stroke="#fbbf24"
                      strokeWidth={hoveredWhaleId === w.id ? 1.5 : 0.9}
                    />
                    <polygon
                      points={triPoints}
                      fill={pinFill}
                      stroke="#080c14"
                      strokeWidth={1}
                    />
                    {showLabel && (
                      <g transform={`translate(${clampedX}, ${labelY})`}>
                        <rect
                          x={-26}
                          y={-9}
                          width={52}
                          height={13}
                          rx={3}
                          fill="rgba(8, 12, 20, 0.9)"
                          stroke={isBuy ? 'rgba(52, 211, 153, 0.6)' : 'rgba(251, 113, 133, 0.6)'}
                          strokeWidth={0.75}
                        />
                        <text
                          x={0}
                          y={0.5}
                          textAnchor="middle"
                          fontSize="8.5"
                          fontWeight={700}
                          fill={isBuy ? '#6ee7b7' : '#fda4af'}
                          fontFamily="ui-monospace, SFMono-Regular, monospace"
                        >
                          {priceLabel}
                        </text>
                      </g>
                    )}
                  </g>
                )
              })
            })()}

            {/* Drag-to-Zoom Selection Rectangle */}
            {svgDrag && Math.abs(svgDrag.curFrac - svgDrag.startFrac) > 0.005 && (
              <g>
                {(() => {
                  const f0 = Math.min(svgDrag.startFrac, svgDrag.curFrac)
                  const f1 = Math.max(svgDrag.startFrac, svgDrag.curFrac)
                  const x0 = PAD_L + f0 * plotW
                  const wRect = Math.max(2, (f1 - f0) * plotW)
                  const selStartT = tMin + f0 * spanMs
                  const selEndT = tMin + f1 * spanMs
                  return (
                    <>
                      <rect
                        x={x0}
                        y={PAD_T}
                        width={wRect}
                        height={plotH}
                        fill="rgba(56, 189, 248, 0.14)"
                        stroke="#38bdf8"
                        strokeWidth={1.2}
                        strokeDasharray="3 2"
                      />
                      <text
                        x={x0 + wRect / 2}
                        y={PAD_T + 14}
                        textAnchor="middle"
                        fontSize="9.5"
                        fontWeight={700}
                        fill="#bae6fd"
                        fontFamily="ui-monospace, SFMono-Regular, monospace"
                      >
                        {formatExactMsTime(selStartT)} → {formatExactMsTime(selEndT)}
                      </text>
                    </>
                  )
                })()}
              </g>
            )}
          </g>

          {/* Right-side live outcome labels + big percentages (pinned cleanly right of plot) */}
          {svgPaths.map(({ line, lastCoord }) => {
            const labelX = PAD_L + plotW + 12
            const anchorY = isZoomed ? toY(line.currentProb) : lastCoord.y
            const otherY = svgPaths.find(o => o.line.index !== line.index)
              ? (isZoomed
                  ? toY(svgPaths.find(o => o.line.index !== line.index)!.line.currentProb)
                  : svgPaths.find(o => o.line.index !== line.index)!.lastCoord.y)
              : null
            let labelYOffset = 0
            if (otherY != null && Math.abs(otherY - anchorY) < 30) {
              labelYOffset = line.index === 0 ? -16 : 18
            }
            return (
              <g
                key={`lbl-${line.tokenId}`}
                onClick={() => onSelectOutcome?.(line.index)}
                className={onSelectOutcome ? 'cursor-pointer' : undefined}
              >
                <text
                  x={labelX}
                  y={Math.max(PAD_T + 10, Math.min(PAD_T + plotH - 18, anchorY - 6 + labelYOffset))}
                  fill={line.color}
                  fontSize="11"
                  fontWeight="700"
                >
                  {line.name.slice(0, 14)}
                </text>
                <text
                  x={labelX}
                  y={Math.max(PAD_T + 28, Math.min(PAD_T + plotH, anchorY + 15 + labelYOffset))}
                  fill={line.color}
                  fontSize="20"
                  fontWeight="900"
                  fontFamily="ui-monospace, SFMono-Regular, monospace"
                >
                  {(line.currentProb * 100).toFixed(1)}%
                </text>
              </g>
            )
          })}

          {/* Hover crosshair across Probability, Real Causal Leader & Dotted Imbalance curves */}
          {hoverInfo && (
            <g>
              <line
                x1={hoverInfo.x}
                y1={PAD_T}
                x2={hoverInfo.x}
                y2={PAD_T + plotH}
                stroke="rgba(255,255,255,0.28)"
                strokeDasharray="3 3"
              />
              {hoverInfo.nearLeader && (
                <circle
                  cx={hoverInfo.x}
                  cy={toY(hoverInfo.nearLeader.p)}
                  r={4.5}
                  fill={LEADER_CURVE_COLOR}
                  stroke="#080c14"
                  strokeWidth={1.5}
                />
              )}
              {hoverInfo.vals.map(v => (
                <React.Fragment key={v.name}>
                  <circle
                    cx={hoverInfo.x}
                    cy={toY(v.prob)}
                    r={4.5}
                    fill={v.color}
                    stroke="#080c14"
                    strokeWidth={1.5}
                  />
                  {showImbalance && (
                    <circle
                      cx={hoverInfo.x}
                      cy={imbToY(v.imb)}
                      r={3.8}
                      fill="#080c14"
                      stroke={v.color}
                      strokeWidth={1.8}
                    />
                  )}
                </React.Fragment>
              ))}
            </g>
          )}
        </svg>

        {/* Hover floating tooltip with exact ms timestamps for Prob, Causal Leader, Imbalance, and Whales */}
        {hoverInfo && !svgDrag && (
          <div
            className="pointer-events-none absolute top-2 left-12 rounded-lg bg-[#0d1422]/95 border border-white/15 px-3 py-2 text-xs shadow-xl backdrop-blur max-w-sm"
          >
            <div className="text-[10.5px] font-mono text-sky-300 font-bold mb-1">
              ⏱ {formatExactMsTime(hoverInfo.t, true)}
            </div>
            <div className="space-y-1 font-mono">
              {hoverInfo.vals.map(v => (
                <div key={v.name} className="space-y-0.5">
                  <div className="flex items-center justify-between gap-4">
                    <span style={{ color: v.color }} className="font-semibold">{v.name}</span>
                    <span className="text-white font-bold">{(v.prob * 100).toFixed(1)}%</span>
                  </div>
                  {showImbalance && v.isSelected && (
                    <div className="flex items-center justify-between gap-3 text-[10px] text-slate-400">
                      <span>⋯ Robust Imb</span>
                      <span className={v.imb >= 0 ? 'text-emerald-300' : 'text-rose-300'}>
                        {v.imb >= 0 ? '+' : ''}{(v.imb * 100).toFixed(1)}%
                        {v.imbTs != null ? ` @ ${formatExactMsTime(v.imbTs)}` : ''}
                      </span>
                    </div>
                  )}
                </div>
              ))}
              {hoverInfo.nearWhale && (
                <div className="pt-1 border-t border-amber-400/30 text-[10.5px] text-amber-200">
                  <div className="font-bold">
                    🐋 {hoverInfo.nearWhale.outcomeName}{' '}
                    <span className={hoverInfo.nearWhale.side === 'BUY' ? 'text-emerald-300' : 'text-rose-300'}>
                      {hoverInfo.nearWhale.side}
                    </span>{' '}
                    @ {(hoverInfo.nearWhale.price * 100).toFixed(1)}¢
                  </div>
                  <div className="text-[9.5px] text-amber-300/80">
                    {fmtUsdCompact(hoverInfo.nearWhale.notionalUsd)}
                    {hoverInfo.nearWhale.walletLabel ? ` · ${hoverInfo.nearWhale.walletLabel}` : ''}
                    {hoverInfo.nearWhale.skillScore != null
                      ? ` (Skill ${(hoverInfo.nearWhale.skillScore * 100).toFixed(0)}%${
                          hoverInfo.nearWhale.clvCents != null
                            ? `, CLV ${hoverInfo.nearWhale.clvCents >= 0 ? '+' : ''}${hoverInfo.nearWhale.clvCents.toFixed(1)}¢`
                            : ''
                        })`
                      : ` (${hoverInfo.nearWhale.modifiedZ.toFixed(1)}σ)`}{' '}
                    · {formatExactMsTime(hoverInfo.nearWhale.ts)}
                  </div>
                </div>
              )}
              {hoverInfo.nearLeader && activeLeader && (
                <div className="flex items-center justify-between gap-4 pt-1 border-t border-amber-400/25">
                  <span className="text-amber-300 font-semibold truncate max-w-44">
                    ⚡ {activeLeader.label}{showCalibratedLeader && leaderAnalysis?.ready ? ' (Cal)' : ''}
                  </span>
                  <span className="text-amber-200 font-bold shrink-0">
                    {(hoverInfo.nearLeader.p * 100).toFixed(1)}%{' '}
                    {hoverInfo.vals[0] && (
                      <span
                        className={
                          hoverInfo.nearLeader.p >= hoverInfo.vals[0].prob ? 'text-emerald-300' : 'text-rose-300'
                        }
                      >
                        ({hoverInfo.nearLeader.p - hoverInfo.vals[0].prob >= 0 ? '+' : ''}
                        {((hoverInfo.nearLeader.p - hoverInfo.vals[0].prob) * 100).toFixed(1)}¢)
                      </span>
                    )}
                  </span>
                </div>
              )}
              {realModelInfo && (
                <div className="flex items-center justify-between gap-4 pt-1 border-t border-white/10">
                  <span className="text-emerald-400 font-semibold">Real Live %</span>
                  <span className="text-emerald-300 font-bold">{(realModelInfo.prob * 100).toFixed(1)}%</span>
                </div>
              )}
              {next30sTarget && (
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border font-mono font-bold ${
                next30sTarget.hasGenuineLead
                  ? next30sTarget.deltaCents >= 0
                    ? 'bg-emerald-500/18 border-emerald-400/45 text-emerald-200'
                    : 'bg-rose-500/18 border-rose-400/45 text-rose-200'
                  : next30sTarget.status === 'NO_LEAD_POLY_AHEAD'
                    ? 'bg-amber-500/15 border-amber-400/40 text-amber-200'
                    : 'bg-white/6 border-white/15 text-slate-200'
              }`}
              title={next30sTarget.sourceSummary}
            >
              🎯 Next 30s: {(next30sTarget.targetProb * 100).toFixed(1)}%
              {next30sTarget.hasGenuineLead && Math.abs(next30sTarget.deltaCents) >= 0.4 ? (
                <span className={next30sTarget.deltaCents > 0 ? 'text-emerald-300' : 'text-rose-300'}>
                  ({next30sTarget.deltaCents > 0 ? '↑ +' : '↓ '}{next30sTarget.deltaCents.toFixed(1)}¢)
                </span>
              ) : (
                <span className="text-[10px] font-normal opacity-80">
                  [{next30sTarget.status === 'NO_LEAD_POLY_AHEAD' ? 'Poly ahead — no free-feed lead' : 'Synced'}]
                </span>
              )}
            </span>
          )}
          {earlyLeadInfo && (
                <div className="flex items-center justify-between gap-4">
                  <span className="text-purple-300 font-semibold">⚡ Quant Lead</span>
                  <span className="text-purple-200 font-bold">{(earlyLeadInfo.prob * 100).toFixed(1)}%</span>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* ── Shrink & Expand Dual-Handle Scrubber Bar (Zoom to ms precision) ── */}
      <div className="mt-2 space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px] font-mono">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-slate-400">Zoom Window:</span>
            <button
              type="button"
              onClick={() => zoomBy(1.6)}
              disabled={!isZoomed}
              title="Shrink view (zoom out)"
              className="px-2 py-0.5 rounded border border-white/10 bg-white/4 text-slate-200 hover:bg-white/10 disabled:opacity-35 cursor-pointer"
            >
              − Shrink
            </button>
            <button
              type="button"
              onClick={() => zoomBy(0.55)}
              title="Expand view (zoom in to ms)"
              className="px-2 py-0.5 rounded border border-white/10 bg-white/4 text-slate-200 hover:bg-white/10 cursor-pointer"
            >
              + Expand
            </button>
            {isZoomed && (
              <button
                type="button"
                onClick={() => setZoomRange([0, 1])}
                className="px-2 py-0.5 rounded border border-sky-400/35 bg-sky-500/15 text-sky-200 hover:bg-sky-500/25 cursor-pointer"
              >
                Reset 100%
              </button>
            )}
            <span className="text-sky-300 font-semibold">
              {formatDurationSpan(spanMs)}
            </span>
            <span className="text-slate-500">
              ({formatExactMsTime(tMin)} → {formatExactMsTime(tMax)})
            </span>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              onClick={() => setShowImbalance(v => !v)}
              className={`px-2.5 py-1 text-xs font-mono rounded border transition cursor-pointer flex items-center gap-2 ${
                showImbalance
                  ? 'border-sky-400/35 bg-sky-500/15 text-sky-200'
                  : 'border-white/10 bg-white/3 text-slate-500 hover:text-slate-300'
              }`}
              title="Toggle spoof-resistant selected-outcome imbalance curve (dimmed when trust < 50%)"
            >
              <span>Micro − Mid</span>
              <span
                className={
                  (selectedMicroMinusMid ?? selectedLine?.currentImbalance ?? 0) >= 0
                    ? 'text-emerald-300 font-semibold'
                    : 'text-rose-300 font-semibold'
                }
              >
                {selectedMicroMinusMid != null
                  ? `${selectedMicroMinusMid >= 0 ? '+' : ''}${selectedMicroMinusMid.toFixed(2)}¢`
                  : selectedLine
                    ? `${selectedLine.currentImbalance >= 0 ? '+' : ''}${(selectedLine.currentImbalance * 100).toFixed(0)}%`
                    : '—'}
              </span>
              {selectedOfiZ != null && (
                <span className={Math.abs(selectedOfiZ) >= 1.5 ? 'text-amber-300' : 'text-slate-300'}>
                  OFI z {selectedOfiZ >= 0 ? '+' : ''}{selectedOfiZ.toFixed(1)}
                </span>
              )}
              {selectedTrust != null && (
                <span className={selectedTrust >= 0.5 ? 'text-sky-300' : 'text-amber-400'}>
                  Trust {(selectedTrust * 100).toFixed(0)}%
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setShowLeaderCurve(v => !v)}
              className={`px-2 py-0.5 rounded border transition cursor-pointer ${
                showLeaderCurve
                  ? 'border-amber-400/50 bg-amber-500/20 text-amber-200'
                  : 'border-white/10 bg-white/3 text-slate-500 hover:text-slate-300'
              }`}
              title="Toggle real external causal leader curve (Binance Spot / Liquid Parent Market / 1s Sharp Odds)"
            >
              ⚡ Leader Curve{' '}
              {leaderAnalysis
                ? `(${
                    (showCalibratedLeader && leaderAnalysis.ready
                      ? leaderAnalysis.calibratedGapCents
                      : leaderAnalysis.currentGapCents) >= 0
                      ? '+'
                      : ''
                  }${(showCalibratedLeader && leaderAnalysis.ready
                    ? leaderAnalysis.calibratedGapCents
                    : leaderAnalysis.currentGapCents
                  ).toFixed(1)}¢)`
                : ''}
            </button>
            <button
              type="button"
              onClick={() => setShowWhales(v => !v)}
              className={`px-2 py-0.5 rounded border transition cursor-pointer ${
                showWhales
                  ? 'border-amber-400/35 bg-amber-500/15 text-amber-200'
                  : 'border-white/10 bg-white/3 text-slate-500 hover:text-slate-300'
              }`}
              title="Toggle whale buy/sell markers & exact fill prices"
            >
              🐋 Whales ({whaleMarkers.length})
            </button>
          </div>
        </div>

        {/* Dual-handle interactive zoom scrubber */}
        <div
          ref={scrubberRef}
          className="relative h-6 w-full rounded-lg border border-white/8 bg-slate-950/70 overflow-hidden select-none"
          title="Drag left/right handles to shrink/expand timeframe, or drag middle bar to pan"
        >
          {scrubberSparkPath && (
            <svg viewBox="0 0 100 22" preserveAspectRatio="none" className="w-full h-full opacity-45 pointer-events-none">
              <path d={scrubberSparkPath} fill="none" stroke="#60a5fa" strokeWidth="1" vectorEffect="non-scaling-stroke" />
            </svg>
          )}
          {/* Dimmed unselected regions */}
          <div
            className="absolute inset-y-0 left-0 bg-black/55 pointer-events-none"
            style={{ width: `${(zoomRange[0] * 100).toFixed(2)}%` }}
          />
          <div
            className="absolute inset-y-0 right-0 bg-black/55 pointer-events-none"
            style={{ width: `${((1 - zoomRange[1]) * 100).toFixed(2)}%` }}
          />
          {/* Draggable active window */}
          <div
            onMouseDown={(e) => beginScrubberDrag('pan', e)}
            className="absolute inset-y-0 border-x-2 border-sky-400/80 bg-sky-400/12 cursor-grab active:cursor-grabbing"
            style={{
              left: `${(zoomRange[0] * 100).toFixed(2)}%`,
              width: `${Math.max(0.8, (zoomRange[1] - zoomRange[0]) * 100).toFixed(2)}%`,
            }}
          >
            {/* Left shrink/expand handle */}
            <div
              onMouseDown={(e) => beginScrubberDrag('left', e)}
              className="absolute inset-y-0 -left-1.5 w-3 cursor-ew-resize flex items-center justify-center"
            >
              <span className="h-3.5 w-1 rounded-full bg-sky-300 shadow" />
            </div>
            {/* Right shrink/expand handle */}
            <div
              onMouseDown={(e) => beginScrubberDrag('right', e)}
              className="absolute inset-y-0 -right-1.5 w-3 cursor-ew-resize flex items-center justify-center"
            >
              <span className="h-3.5 w-1 rounded-full bg-sky-300 shadow" />
            </div>
          </div>
        </div>
      </div>

        {/* ── Real Causal Leader Curve & 1s Recorder Panel (Zero Fake Price Extrapolation) ── */}
        {showLeaderCurve && (
          <div className="mt-2.5 rounded-xl border border-amber-400/25 bg-linear-to-br from-amber-950/15 via-[#0b1120] to-slate-950/85 p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-mono font-bold border border-amber-400/45 bg-amber-500/15 text-amber-200">
                  <span className="w-2.5 h-0.5 bg-amber-400 inline-block border-t border-dashed border-amber-200" />
                  ⚡ CAUSAL LEADER (t₀ → NOW)
                </span>
                {allLeaderSeries.length > 0 ? (
                  allLeaderSeries.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => setSelectedLeaderId(s.id)}
                      className={`px-2 py-0.5 rounded text-[10px] font-mono cursor-pointer border transition ${
                        activeLeader?.id === s.id
                          ? 'border-amber-400/50 bg-amber-500/20 text-amber-100 font-bold'
                          : 'border-white/10 bg-white/4 text-slate-400 hover:text-white'
                      }`}
                    >
                      {s.label} ({s.points.length})
                    </button>
                  ))
                ) : (
                  <span className="text-[11px] text-slate-400">
                    Recording 1s external leader ticks into SQLite — open a Crypto strike/Up-Down market (Binance klines + &lt;50ms WS) or an Esports sub-market (Map Winner / O/U / Handicap) for immediate full-history leader overlay.
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2 font-mono text-[11px] flex-wrap">
                {leaderAnalysis && leaderAnalysis.ready && (
                  <button
                    type="button"
                    onClick={() => setShowCalibratedLeader((v) => !v)}
                    className={`px-2 py-0.5 rounded border text-[10px] font-bold cursor-pointer transition ${
                      showCalibratedLeader
                        ? 'border-sky-400/45 bg-sky-500/15 text-sky-200'
                        : 'border-white/15 bg-white/5 text-slate-400 hover:text-white'
                    }`}
                    title="Online multi-factor VFF-RLS discovers which real factors (imbalance, whale flow, micro-mid, depth, secondary leader, basis) explain the gap and implements learned weights into itself to drive deviation toward 0c"
                  >
                    {showCalibratedLeader ? '✓ Self-Learned Factors' : 'Raw External'}
                  </button>
                )}
                {next30sTarget && (
                  <span
                    className={`px-2 py-0.5 rounded font-bold border ${
                      next30sTarget.hasGenuineLead
                        ? next30sTarget.deltaCents >= 0
                          ? 'border-emerald-400/45 bg-emerald-500/18 text-emerald-200'
                          : 'border-rose-400/45 bg-rose-500/18 text-rose-200'
                        : next30sTarget.status === 'NO_LEAD_POLY_AHEAD'
                          ? 'border-amber-400/40 bg-amber-500/15 text-amber-200'
                          : 'border-white/10 bg-white/5 text-slate-300'
                    }`}
                    title={next30sTarget.sourceSummary}
                  >
                    🎯 Next 30s: {(next30sTarget.targetProb * 100).toFixed(1)}%{' '}
                    {next30sTarget.hasGenuineLead && Math.abs(next30sTarget.deltaCents) >= 0.4
                      ? `(${next30sTarget.deltaCents > 0 ? '+' : ''}${next30sTarget.deltaCents.toFixed(1)}¢)`
                      : next30sTarget.status === 'NO_LEAD_POLY_AHEAD'
                        ? '(Poly Ahead)'
                        : '(Synced)'}
                  </span>
                )}
                {leaderAnalysis && (
                  <span className="px-2 py-0.5 rounded bg-white/5 border border-white/10 text-slate-200">
                    {showCalibratedLeader && leaderAnalysis.ready ? 'Cal' : 'Raw'}{' '}
                    <strong className="text-amber-300">
                      {(
                        (showCalibratedLeader && leaderAnalysis.ready
                          ? leaderAnalysis.currentCalibratedProb
                          : leaderAnalysis.currentLeaderProb) * 100
                      ).toFixed(1)}%
                    </strong>
                    {' vs Poly '}
                    <strong className="text-sky-300">{(leaderAnalysis.currentPolyProb * 100).toFixed(1)}%</strong>
                  </span>
                )}
                {curvePrediction?.domain === 'esports_shooter' && (
                  <button
                    type="button"
                    onClick={() => setShowLiveControls(v => !v)}
                    className={`px-2 py-0.5 rounded border text-[10px] font-bold cursor-pointer transition ${
                      showLiveControls || hasManualOverride
                        ? 'border-emerald-400/45 bg-emerald-500/15 text-emerald-200'
                        : 'border-white/15 bg-white/5 text-slate-300 hover:bg-white/10'
                    }`}
                    title="Input live intra-round state (kills/alive/buy/bomb) from a low-latency stream or GOTV"
                  >
                    🎛 Live Round Input {hasManualOverride ? '●' : ''}
                  </button>
                )}
              </div>
            </div>

            {/* Empirical Lead-Lag & Out-of-Sample Catch-Up Proof */}
            {leaderAnalysis && (
              <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-white/3 border border-white/6 text-[10.5px] font-mono">
                <div className="flex items-center gap-2 flex-wrap">
                  <span
                    className={`px-1.5 py-0.5 rounded text-[9.5px] font-bold border ${
                      leaderAnalysis.leadStatus === 'LEADER_LEADS'
                        ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-300'
                        : leaderAnalysis.leadStatus === 'POLY_LEADS'
                          ? 'border-rose-400/40 bg-rose-500/15 text-rose-300'
                          : 'border-sky-400/35 bg-sky-500/15 text-sky-300'
                    }`}
                  >
                    {leaderAnalysis.leadStatus === 'LEADER_LEADS'
                      ? `⚡ LEADER LEADS +${leaderAnalysis.bestLagSec}s`
                      : leaderAnalysis.leadStatus === 'POLY_LEADS'
                        ? `⚠ POLY LEADS ${Math.abs(leaderAnalysis.bestLagSec)}s`
                        : leaderAnalysis.leadStatus === 'SYNCED'
                          ? '✓ SYNCED'
                          : '● MEASURING'}
                  </span>
                  <span className="font-sans text-slate-300">
                    {next30sTarget ? next30sTarget.sourceSummary : leaderAnalysis.verdictHeadline}
                  </span>
                </div>

                <div className="flex items-center gap-3 text-[10px] text-slate-400 flex-wrap">
                  {leaderAnalysis.ready && (
                    <span>
                      Deviation MAE:{' '}
                      <strong className="text-slate-400">{leaderAnalysis.meanAbsGapCents.toFixed(1)}¢</strong>
                      {' → '}
                      <strong className={leaderAnalysis.calibratedMaeCents < leaderAnalysis.meanAbsGapCents ? 'text-emerald-300' : 'text-sky-300'}>
                        {leaderAnalysis.calibratedMaeCents.toFixed(1)}¢
                      </strong>
                      {leaderAnalysis.deviationReductionPct > 0 && (
                        <strong className="text-emerald-400 ml-1">
                          (-{leaderAnalysis.deviationReductionPct}%)
                        </strong>
                      )}
                    </span>
                  )}
                  {leaderAnalysis.catchupRatePct != null && (
                    <span>
                      Catch-Up:{' '}
                      <strong className={leaderAnalysis.catchupRatePct >= 60 ? 'text-emerald-300' : 'text-amber-300'}>
                        {leaderAnalysis.catchupRatePct}% ({leaderAnalysis.catchupHits}/{leaderAnalysis.catchupEvents})
                      </strong>
                    </span>
                  )}
                  <span className="text-emerald-400/80">● 1s SQLite Recorder ON</span>
                </div>
              </div>
            )}

            {/* Self-Learned Multi-Factor Attribution Strip (WHICH exact factors drove deviation toward 0c & auto-implemented weights) */}
            {leaderAnalysis && leaderAnalysis.ready && leaderAnalysis.learnedFactors.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-sky-950/20 border border-sky-400/20 text-[10px] font-mono">
                <span className="text-sky-300 font-bold shrink-0">
                  🧠 Deviation Closed By:
                </span>
                {leaderAnalysis.learnedFactors.slice(0, 6).map((f) => (
                  <span
                    key={f.id}
                    title={`Self-learned VFF-RLS weight w=${f.weight >= 0 ? '+' : ''}${f.weight.toFixed(2)} · corr with gap r=${f.corrWithGap.toFixed(2)} · live=${f.liveValue} — automatically implemented into live curve`}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border ${
                      Math.abs(f.contributionCents) >= 0.4
                        ? f.contributionCents > 0
                          ? 'border-emerald-400/35 bg-emerald-500/12 text-emerald-200'
                          : 'border-rose-400/35 bg-rose-500/12 text-rose-200'
                        : 'border-white/10 bg-white/4 text-slate-400'
                    }`}
                  >
                    <span className="font-sans text-slate-200">{f.label}</span>
                    <span className="text-slate-400">({f.liveValue})</span>
                    <strong className={f.contributionCents >= 0 ? 'text-emerald-300' : 'text-rose-300'}>
                      {f.contributionCents >= 0 ? '+' : ''}{f.contributionCents.toFixed(1)}¢
                    </strong>
                    <span className="text-[9px] text-slate-400">
                      {f.explainedSharePct}% · w={f.weight >= 0 ? '+' : ''}{f.weight.toFixed(2)}
                    </span>
                  </span>
                ))}
              </div>
            )}

            {/* Optional 1-Click Live Intra-Round / Economy Input Bar (CS2 / Valorant) */}
            {curvePrediction?.domain === 'esports_shooter' && showLiveControls && effectiveMatch && (
              <div className="rounded-lg border border-emerald-400/25 bg-emerald-950/20 p-2.5 space-y-2 text-[10.5px] font-mono">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-emerald-300 font-bold">
                    ⚡ Instant Live Causal State ({effectiveMatch.teamA} vs {effectiveMatch.teamB}) — exact MR12 + Economy DP
                  </span>
                  {hasManualOverride && (
                    <button
                      type="button"
                      onClick={resetOverride}
                      className="px-2 py-0.5 rounded bg-rose-500/20 border border-rose-400/35 text-rose-200 cursor-pointer hover:bg-rose-500/30"
                    >
                      Reset Override
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-slate-400">Alive:</span>
                    <span className="text-sky-300">{effectiveMatch.teamA.slice(0, 8)}</span>
                    {[1, 2, 3, 4, 5].map((n) => (
                      <button
                        key={`a-${n}`}
                        type="button"
                        onClick={() => updateOverride({ aliveA: n })}
                        className={`w-5 h-5 rounded text-[10px] font-bold cursor-pointer ${
                          (activeOverride.aliveA ?? 5) === n && activeOverride.aliveA != null
                            ? 'bg-sky-500 text-slate-950'
                            : 'bg-white/8 text-slate-300 hover:bg-white/15'
                        }`}
                      >
                        {n}
                      </button>
                    ))}
                    <span className="text-slate-500">v</span>
                    {[1, 2, 3, 4, 5].map((n) => (
                      <button
                        key={`b-${n}`}
                        type="button"
                        onClick={() => updateOverride({ aliveB: n })}
                        className={`w-5 h-5 rounded text-[10px] font-bold cursor-pointer ${
                          (activeOverride.aliveB ?? 5) === n && activeOverride.aliveB != null
                            ? 'bg-rose-500 text-slate-950'
                            : 'bg-white/8 text-slate-300 hover:bg-white/15'
                        }`}
                      >
                        {n}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-slate-400">Buy A/B:</span>
                    {(['FULL', 'FORCE', 'ECO', 'PISTOL'] as const).map((tier) => (
                      <button
                        key={`ba-${tier}`}
                        type="button"
                        onClick={() => updateOverride({ buyTierA: tier })}
                        className={`px-1.5 py-0.5 rounded text-[9.5px] cursor-pointer ${
                          activeOverride.buyTierA === tier
                            ? 'bg-sky-500/35 border border-sky-400 text-sky-100'
                            : 'bg-white/6 text-slate-400 hover:text-white'
                        }`}
                      >
                        {tier}
                      </button>
                    ))}
                    <span className="text-slate-500">/</span>
                    {(['FULL', 'FORCE', 'ECO'] as const).map((tier) => (
                      <button
                        key={`bb-${tier}`}
                        type="button"
                        onClick={() => updateOverride({ buyTierB: tier })}
                        className={`px-1.5 py-0.5 rounded text-[9.5px] cursor-pointer ${
                          activeOverride.buyTierB === tier
                            ? 'bg-rose-500/35 border border-rose-400 text-rose-100'
                            : 'bg-white/6 text-slate-400 hover:text-white'
                        }`}
                      >
                        {tier}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-slate-400">Side A:</span>
                    {(['CT', 'T'] as const).map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => updateOverride({ teamASide: s })}
                        className={`px-2 py-0.5 rounded text-[10px] font-bold cursor-pointer ${
                          (activeOverride.teamASide ?? effectiveMatch.teamASide) === s
                            ? s === 'CT'
                              ? 'bg-sky-500/35 border border-sky-400 text-sky-100'
                              : 'bg-amber-500/35 border border-amber-400 text-amber-100'
                            : 'bg-white/6 text-slate-400'
                        }`}
                      >
                        {s}
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => updateOverride({ bombPlanted: !(activeOverride.bombPlanted ?? false) })}
                      className={`px-2 py-0.5 rounded text-[10px] font-bold cursor-pointer ${
                        activeOverride.bombPlanted
                          ? 'bg-rose-500/35 border border-rose-400 text-rose-100'
                          : 'bg-white/6 text-slate-400 hover:text-white'
                      }`}
                    >
                      💣 {activeOverride.bombPlanted ? 'Bomb Planted' : 'No Plant'}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Anchored Discrete Next-Event Impact (Exact CS2/Val/MOBA/Crypto Jump Sizes) */}
            {curvePrediction && curvePrediction.sensitivities.length > 0 && (
              <div className="flex items-center gap-1.5 flex-wrap pt-1 border-t border-white/6 text-[10px] font-mono">
                <span className="text-slate-400 font-semibold">Exact Event Jump Sizes:</span>
                {curvePrediction.sensitivities.slice(0, 5).map((s) => (
                  <span
                    key={s.event}
                    title={s.note}
                    className="px-2 py-0.5 rounded bg-white/4 border border-white/8 text-slate-300"
                  >
                    {s.event}:{' '}
                    <strong className={s.deltaCents >= 0 ? 'text-emerald-300' : 'text-rose-300'}>
                      {s.deltaCents >= 0 ? '+' : ''}{s.deltaCents.toFixed(1)}¢
                    </strong>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

      {/* ── Bottom Footer: Clickable Outcome Chips + ASK/MID + ALL | GAME | LIVE ───── */}
      <div className="flex flex-wrap items-center justify-between gap-3 mt-2 pt-2 border-t border-white/6">
        <div className="flex items-center gap-2 flex-wrap">
          {lines.map((l) => (
            <button
              key={l.tokenId}
              onClick={() => onSelectOutcome?.(l.index)}
              className={`px-2.5 py-1 rounded-lg text-xs font-mono font-semibold border transition flex items-center gap-1.5 ${
                l.index === selectedTokenIndex
                  ? 'border-white/25 bg-white/10 text-white'
                  : 'border-white/8 bg-white/3 text-slate-400 hover:text-white'
              }`}
            >
              <span className="w-2 h-2 rounded-full" style={{ backgroundColor: l.color }} />
              <span>{l.name}</span>
              <span style={{ color: l.color }}>{(l.currentProb * 100).toFixed(1)}%</span>
              {priceDisplay === 'ask' && midProbs[l.index] != null && (
                <span className="text-[10px] text-slate-500">
                  (Mid {(midProbs[l.index] * 100).toFixed(1)}%)
                </span>
              )}
              {priceDisplay === 'mid' && askProbs[l.index] != null && (
                <span className="text-[10px] text-slate-500">
                  (Ask {(askProbs[l.index] * 100).toFixed(1)}%)
                </span>
              )}
            </button>
          ))}
          {loadingHistory && (
            <span className="text-[10px] text-slate-500 font-mono">syncing history…</span>
          )}
          {wsConnected && (
            <span className="text-[10px] px-2 py-0.5 rounded-full border border-emerald-400/30 bg-emerald-400/10 text-emerald-300 font-mono font-bold">
              ⚡ WS STREAMING
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {/* Midpoint vs Polymarket Buy/Ask (+0.5c) convention toggle */}
          <div className="flex items-center gap-1 bg-white/4 p-1 rounded-lg border border-white/8">
            {([
              { id: 'ask', label: 'ASK +0.5¢' },
              { id: 'mid', label: 'MID' },
            ] as const).map((opt) => (
              <button
                key={opt.id}
                onClick={() => setPriceDisplay(opt.id)}
                className={`px-2 py-1 rounded text-[10px] font-bold tracking-wider uppercase transition ${
                  priceDisplay === opt.id
                    ? 'bg-sky-500/25 text-sky-200 border border-sky-400/35'
                    : 'text-slate-500 hover:text-slate-300'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* ALL | GAME | LIVE mode switcher matching screenshot */}
          <div className="flex items-center gap-1 bg-white/4 p-1 rounded-lg border border-white/8">
            {(['all', 'game', 'live'] as const).map((m) => (
              <button
                key={m}
                onClick={() => setMode(m)}
                className={`px-2.5 py-1 rounded text-[11px] font-bold tracking-wider uppercase transition ${
                  mode === m
                    ? 'bg-white/12 text-white shadow'
                    : 'text-slate-500 hover:text-slate-300'
                }`}
              >
                {m}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
