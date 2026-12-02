'use client'

import React from 'react'

export interface EdgeRadarTerm {
  name: string
  value: number
  weight: number
  available: boolean
  detail: string
}

export interface EdgeRadarAlert {
  type: string
  severity: string
  direction: string
  message: string
  conviction: number
  timestamp: number
}

export interface EdgeRadarExecution {
  action: 'TAKER_BUY' | 'TAKER_SELL' | 'MAKER_BUY' | 'MAKER_SELL' | 'NO_TRADE'
  direction: 'BUY' | 'SELL' | 'HOLD'
  route: 'DIRECT' | 'COMPLEMENT'
  fairProb: number
  targetPrice: number
  netEdgeCents: number
  recommendedUsd: number
  fillableNearTouchUsd: number
  vpinRegime: string
  invalidationPrice: number | null
  rationale: string
}

export interface EdgeRadarData {
  direction: 'BUY' | 'SELL' | 'FLAT'
  conviction: number
  raw: number
  terms: EdgeRadarTerm[]
  termsAvailable: number
  timing: 'IMMEDIATE' | 'URGENT' | 'WATCH' | 'HOLD'
  urgency: number
  vpin: number
  bookPressureGradient: number
  tradeIntensity: number
  sweepMomentum: number
  whaleAccumulation: number
  imbalancePersistence: number
  priceVolumeDivergence: number
  crossTokenCorrelation: number
  alerts: EdgeRadarAlert[]
  roundTripCostCents: number | null
  illiquidityPenalty: number
  /** Unsigned VPIN toxicity (0..1) and exact execution order plan. */
  vpinToxicity?: number
  bidSpoofScore?: number
  askSpoofScore?: number
  execution?: EdgeRadarExecution | null
}

export interface EdgeRadarProps {
  edge: EdgeRadarData | null
  outcomeName: string
}

interface RadarAxis {
  label: string
  key: keyof Pick<
    EdgeRadarData,
    | 'vpin'
    | 'bookPressureGradient'
    | 'tradeIntensity'
    | 'sweepMomentum'
    | 'whaleAccumulation'
    | 'imbalancePersistence'
    | 'priceVolumeDivergence'
    | 'crossTokenCorrelation'
  >
}

const RADAR_AXES: RadarAxis[] = [
  { label: 'VSIP Flow', key: 'vpin' },
  { label: 'CKS OFI', key: 'bookPressureGradient' },
  { label: 'Hawkes Burst', key: 'tradeIntensity' },
  { label: 'Sweep/Vac', key: 'sweepMomentum' },
  { label: 'Whale/Split', key: 'whaleAccumulation' },
  { label: 'Merged Depth', key: 'imbalancePersistence' },
  { label: 'Kyle λ/Abs', key: 'priceVolumeDivergence' },
  { label: 'Complement', key: 'crossTokenCorrelation' },
]

const REFERENCE_RINGS = [0.25, 0.5, 0.75]
const RADAR_CENTER = 150
const RADAR_RADIUS = 68
const LABEL_RADIUS = 81

const DIRECTION_CONFIG: Record<
  EdgeRadarData['direction'],
  { label: string; text: string; badge: string }
> = {
  BUY: {
    label: '▲ BUY',
    text: 'text-emerald-300',
    badge: 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30',
  },
  SELL: {
    label: '▼ SELL',
    text: 'text-rose-400',
    badge: 'bg-rose-500/15 text-rose-300 border-rose-400/30',
  },
  FLAT: {
    label: '— FLAT',
    text: 'text-slate-400',
    badge: 'bg-slate-500/15 text-slate-300 border-slate-500/25',
  },
}

const TIMING_CONFIG: Record<
  EdgeRadarData['timing'],
  { badge: string; dot: string; pulse: boolean }
> = {
  IMMEDIATE: {
    badge: 'bg-rose-500/20 text-rose-300 border-rose-400/40 animate-pulse',
    dot: 'bg-rose-400',
    pulse: true,
  },
  URGENT: {
    badge: 'bg-amber-500/15 text-amber-300 border-amber-400/30',
    dot: 'bg-amber-400',
    pulse: false,
  },
  WATCH: {
    badge: 'bg-sky-500/15 text-sky-300 border-sky-400/30',
    dot: 'bg-sky-400',
    pulse: false,
  },
  HOLD: {
    badge: 'bg-slate-500/15 text-slate-400 border-slate-500/25',
    dot: 'bg-slate-500',
    pulse: false,
  },
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

function safeNum(v: number | null | undefined, fallback = 0): number {
  return v != null && Number.isFinite(v) ? v : fallback
}

function fmt(n: number | null | undefined, dec = 2): string {
  if (n == null || !Number.isFinite(n)) return '—'
  return n.toFixed(dec)
}

function convictionTone(conviction: number): string {
  if (conviction >= 65) return 'text-emerald-300'
  if (conviction >= 35) return 'text-amber-300'
  return 'text-rose-400'
}

function formatRelativeTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '—'
  const ms = timestamp < 1e12 ? timestamp * 1000 : timestamp
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000))
  if (diffSec < 5) return 'just now'
  if (diffSec < 60) return `${diffSec}s ago`
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`
  return `${Math.floor(diffSec / 86400)}d ago`
}

function directionArrow(dir: string): { symbol: string; cls: string } {
  const upper = dir.toUpperCase()
  if (upper === 'BUY' || upper === 'UP' || upper === 'LONG') {
    return { symbol: '▲', cls: 'text-emerald-300' }
  }
  if (upper === 'SELL' || upper === 'DOWN' || upper === 'SHORT') {
    return { symbol: '▼', cls: 'text-rose-400' }
  }
  return { symbol: '—', cls: 'text-slate-400' }
}

function severityStyle(severity: string): { badge: string; row: string; isHigh: boolean } {
  const upper = severity.toUpperCase()
  if (upper === 'HIGH' || upper === 'CRITICAL') {
    return {
      badge: 'bg-rose-500/20 text-rose-300 border-rose-400/40',
      row: 'border-rose-400/30 bg-rose-500/8 animate-pulse',
      isHigh: true,
    }
  }
  if (upper === 'MEDIUM' || upper === 'WARN') {
    return {
      badge: 'bg-amber-500/15 text-amber-300 border-amber-400/30',
      row: 'border-amber-400/20 bg-amber-500/5',
      isHigh: false,
    }
  }
  return {
    badge: 'bg-sky-500/15 text-sky-300 border-sky-400/25',
    row: 'border-white/7 bg-white/3',
    isHigh: false,
  }
}

function RadarChartSvg({ edge }: { edge: EdgeRadarData }) {
  const axisCount = RADAR_AXES.length

  const pointAt = (index: number, radius: number) => {
    const angle = (index * 2 * Math.PI) / axisCount - Math.PI / 2
    return {
      x: RADAR_CENTER + radius * Math.cos(angle),
      y: RADAR_CENTER + radius * Math.sin(angle),
      cos: Math.cos(angle),
      sin: Math.sin(angle),
    }
  }

  const dataPoints = RADAR_AXES.map((axis, idx) => {
    const rawVal = safeNum(edge[axis.key], 0)
    const magnitude = clamp(Math.abs(rawVal), 0, 1)
    const pt = pointAt(idx, magnitude * RADAR_RADIUS)
    return { ...pt, magnitude, rawVal, label: axis.label }
  })

  const polygonPoints = dataPoints
    .map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`)
    .join(' ')

  return (
    <svg
      viewBox="0 0 300 300"
      className="w-full max-w-[300px] h-auto mx-auto select-none"
      role="img"
      aria-label="Edge detection signal radar chart"
    >
      {/* Concentric reference circles at 0.25, 0.5, 0.75 + outer boundary */}
      {REFERENCE_RINGS.map((ring) => (
        <circle
          key={ring}
          cx={RADAR_CENTER}
          cy={RADAR_CENTER}
          r={ring * RADAR_RADIUS}
          fill="none"
          stroke="rgba(255, 255, 255, 0.1)"
          strokeDasharray="2 3"
          strokeWidth={1}
        />
      ))}
      <circle
        cx={RADAR_CENTER}
        cy={RADAR_CENTER}
        r={RADAR_RADIUS}
        fill="none"
        stroke="rgba(255, 255, 255, 0.16)"
        strokeWidth={1}
      />

      {/* Reference scale ticks along top vertical axis */}
      {REFERENCE_RINGS.map((ring) => (
        <text
          key={`tick-${ring}`}
          x={RADAR_CENTER + 3}
          y={RADAR_CENTER - ring * RADAR_RADIUS + 3}
          className="fill-slate-500 font-mono"
          fontSize={7.5}
        >
          {ring}
        </text>
      ))}

      {/* Axis spokes & endpoint labels */}
      {RADAR_AXES.map((axis, idx) => {
        const end = pointAt(idx, RADAR_RADIUS)
        const labelPt = pointAt(idx, LABEL_RADIUS)
        let textAnchor: 'start' | 'middle' | 'end' = 'middle'
        if (labelPt.cos > 0.25) textAnchor = 'start'
        else if (labelPt.cos < -0.25) textAnchor = 'end'

        let dy = '0.35em'
        if (labelPt.sin < -0.8) dy = '0em'
        else if (labelPt.sin > 0.8) dy = '0.75em'

        return (
          <g key={axis.key}>
            <line
              x1={RADAR_CENTER}
              y1={RADAR_CENTER}
              x2={end.x}
              y2={end.y}
              stroke="rgba(255, 255, 255, 0.1)"
              strokeWidth={1}
            />
            <text
              x={labelPt.x}
              y={labelPt.y}
              textAnchor={textAnchor}
              dy={dy}
              fontSize={8}
              className="fill-slate-400 font-medium"
            >
              {axis.label}
            </text>
          </g>
        )
      })}

      {/* Filled signal polygon */}
      <polygon
        points={polygonPoints}
        className="fill-sky-400/20 stroke-sky-300"
        strokeWidth={1.75}
        strokeLinejoin="round"
      />

      {/* Vertex markers */}
      {dataPoints.map((pt) => (
        <circle
          key={pt.label}
          cx={pt.x}
          cy={pt.y}
          r={2.5}
          className="fill-sky-300"
        >
          <title>{`${pt.label}: ${fmt(pt.rawVal, 3)}`}</title>
        </circle>
      ))}
    </svg>
  )
}

export function EdgeRadar({ edge, outcomeName }: EdgeRadarProps) {
  if (!edge) {
    return (
      <div className="rounded-xl border border-white/7 bg-linear-to-br from-white/4 to-transparent p-5 shadow-lg">
        <div className="flex items-center justify-between gap-2 mb-2">
          <span className="text-xs font-bold uppercase tracking-widest text-slate-400">
            Edge Radar — <span className="text-sky-300">{outcomeName}</span>
          </span>
        </div>
        <div className="py-8 text-center text-xs text-slate-500">
          No edge detection signals available for {outcomeName}.
        </div>
      </div>
    )
  }

  const conviction = clamp(safeNum(edge.conviction, 0), 0, 100)
  const dirStyle = DIRECTION_CONFIG[edge.direction] ?? DIRECTION_CONFIG.FLAT
  const timingStyle = TIMING_CONFIG[edge.timing] ?? TIMING_CONFIG.HOLD

  return (
    <div className="rounded-xl border border-white/7 bg-linear-to-br from-white/4 to-transparent p-4 shadow-lg space-y-4">
      {/* ── Header & Edge Score Badge ──────────────────────────────────────── */}
      <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-white/7">
        <div className="min-w-0 space-y-1">
          <div className="text-xs uppercase tracking-widest text-slate-500 font-semibold">
            Edge Radar — <span className="text-sky-300">{outcomeName}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <span
              className={`inline-flex items-center px-2.5 py-1 rounded-lg border text-xs font-bold tracking-wide ${dirStyle.badge}`}
            >
              {dirStyle.label}
            </span>
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-bold tracking-wider uppercase ${timingStyle.badge}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${timingStyle.dot}`} />
              {edge.timing}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 font-mono pt-1">
            <span>raw {edge.raw >= 0 ? '+' : ''}{fmt(edge.raw, 3)}</span>
            <span>urgency {fmt(edge.urgency, 2)}</span>
            <span>terms {edge.termsAvailable}/{edge.terms.length}</span>
            <span>
              cost {edge.roundTripCostCents != null ? `${fmt(edge.roundTripCostCents, 2)}¢` : '—'}
            </span>
            <span>penalty {fmt(edge.illiquidityPenalty * 100, 0)}%</span>
          </div>
        </div>

        {/* Edge Score Badge */}
        <div className="shrink-0 rounded-xl border border-white/7 bg-linear-to-br from-white/4 to-transparent px-4 py-2.5 text-right">
          <div className={`text-3xl font-black font-mono leading-none ${convictionTone(conviction)}`}>
            {conviction.toFixed(0)}
          </div>
          <div className="text-[10px] uppercase tracking-widest text-slate-500 font-semibold mt-1">
            Conviction
          </div>
        </div>
      </div>

      {/* ── Actionable Execution Plan (Order Type, Price, Net Edge, Kelly Size) ── */}
      {edge.execution && (
        <div
          className={`rounded-xl border p-3 flex flex-wrap items-center justify-between gap-3 ${
            edge.execution.direction === 'BUY'
              ? 'border-emerald-400/35 bg-emerald-500/10'
              : edge.execution.direction === 'SELL'
                ? 'border-rose-400/35 bg-rose-500/10'
                : 'border-white/10 bg-white/3'
          }`}
        >
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`text-xs font-black uppercase tracking-wider px-2.5 py-0.5 rounded-md border ${
                  edge.execution.direction === 'BUY'
                    ? 'border-emerald-400/40 bg-emerald-500/20 text-emerald-200'
                    : edge.execution.direction === 'SELL'
                      ? 'border-rose-400/40 bg-rose-500/20 text-rose-200'
                      : 'border-slate-500/30 bg-slate-500/15 text-slate-300'
                }`}
              >
                {edge.execution.action.replace('_', ' ')}
              </span>
              {edge.execution.action !== 'NO_TRADE' && (
                <span className="font-mono text-sm font-bold text-white">
                  @ {(edge.execution.targetPrice * 100).toFixed(1)}¢
                </span>
              )}
              {edge.execution.route === 'COMPLEMENT' && (
                <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-violet-500/20 border border-violet-400/30 text-violet-200">
                  VIA COMPLEMENT TOKEN
                </span>
              )}
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-white/5 border border-white/10 text-slate-300">
                {edge.execution.vpinRegime.replace(/_/g, ' ')}
              </span>
            </div>
            <div className="text-xs text-slate-300">{edge.execution.rationale}</div>
          </div>

          <div className="flex items-center gap-4 font-mono shrink-0">
            <div className="text-right">
              <div className="text-[10px] uppercase text-slate-400">Net Edge</div>
              <div
                className={`text-sm font-bold ${
                  edge.execution.netEdgeCents >= 1.2
                    ? 'text-emerald-300'
                    : edge.execution.netEdgeCents <= 0
                      ? 'text-slate-400'
                      : 'text-amber-300'
                }`}
              >
                {edge.execution.netEdgeCents >= 0 ? '+' : ''}
                {edge.execution.netEdgeCents.toFixed(1)}¢
              </div>
            </div>
            <div className="text-right">
              <div className="text-[10px] uppercase text-slate-400">Kelly Size</div>
              <div className="text-sm font-bold text-sky-300">
                ${edge.execution.recommendedUsd}
              </div>
            </div>
            <div className="text-right">
              <div className="text-[10px] uppercase text-slate-400">Touch Depth</div>
              <div className="text-sm font-bold text-slate-200">
                ${edge.execution.fillableNearTouchUsd.toFixed(0)}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Radar Chart + Alert Feed ───────────────────────────────────────── */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* 1. Radar / Spider Chart */}
        <div className="rounded-xl border border-white/7 bg-linear-to-br from-white/4 to-transparent p-3.5 flex flex-col items-center justify-center">
          <div className="w-full flex items-center justify-between mb-1">
            <span className="text-xs uppercase tracking-widest text-slate-400 font-semibold">
              Signal Footprint
            </span>
            <span className="text-[10px] font-mono text-slate-500">0.25 · 0.50 · 0.75</span>
          </div>
          <RadarChartSvg edge={edge} />
        </div>

        {/* 3. Alert Feed */}
        <div className="rounded-xl border border-white/7 bg-linear-to-br from-white/4 to-transparent p-3.5 flex flex-col">
          <div className="flex items-center justify-between mb-2.5">
            <span className="text-xs uppercase tracking-widest text-slate-400 font-semibold">
              Alert Feed
            </span>
            <span className="text-[11px] font-mono text-slate-400 px-2 py-0.5 rounded-full border border-white/10 bg-white/4">
              {edge.alerts.length}
            </span>
          </div>

          {edge.alerts.length === 0 ? (
            <div className="flex-1 flex items-center justify-center py-8 text-xs text-slate-500">
              No active edge alerts
            </div>
          ) : (
            <div className="space-y-2 max-h-[260px] overflow-y-auto pr-1">
              {edge.alerts.map((alert, idx) => {
                const sev = severityStyle(alert.severity)
                const arrow = directionArrow(alert.direction)
                return (
                  <div
                    key={`${alert.type}-${alert.timestamp}-${idx}`}
                    className={`rounded-lg border px-3 py-2 space-y-1 ${sev.row}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className={`text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded border ${sev.badge}`}
                        >
                          {alert.severity}
                        </span>
                        <span className={`text-xs font-bold ${arrow.cls}`} title={alert.direction}>
                          {arrow.symbol}
                        </span>
                        <span className="text-[11px] font-mono text-slate-400 truncate">
                          {alert.type}
                        </span>
                      </div>
                      <span className="text-[10px] font-mono text-slate-500 shrink-0">
                        {formatRelativeTime(alert.timestamp)}
                      </span>
                    </div>
                    <div className="text-xs text-slate-200 leading-snug">{alert.message}</div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>

      {/* ── 4. Signal Breakdown Table ──────────────────────────────────────── */}
      <div className="rounded-xl border border-white/7 bg-linear-to-br from-white/4 to-transparent p-3.5">
        <div className="flex items-center justify-between mb-3">
          <span className="text-xs uppercase tracking-widest text-slate-400 font-semibold">
            Signal Breakdown
          </span>
          <span className="text-[11px] font-mono text-slate-500">
            {edge.termsAvailable} / {edge.terms.length} active
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-white/7 text-[10px] uppercase tracking-widest text-slate-500">
                <th className="py-1.5 pr-3 font-semibold">Signal</th>
                <th className="py-1.5 px-3 font-semibold w-48">Strength (-1 to +1)</th>
                <th className="py-1.5 px-3 font-semibold text-right">Value</th>
                <th className="py-1.5 px-3 font-semibold text-right">Weight</th>
                <th className="py-1.5 pl-3 font-semibold text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5 text-xs">
              {edge.terms.map((term) => {
                const val = clamp(safeNum(term.value, 0), -1, 1)
                const pct = Math.abs(val) * 100
                const isPos = val > 0
                const isNeg = val < 0

                return (
                  <tr
                    key={term.name}
                    className={term.available ? '' : 'opacity-55'}
                    title={term.detail}
                  >
                    <td className="py-2 pr-3">
                      <div className="font-semibold text-slate-200">{term.name}</div>
                      {term.detail && (
                        <div className="text-[10px] text-slate-500 truncate max-w-[220px]">
                          {term.detail}
                        </div>
                      )}
                    </td>

                    <td className="py-2 px-3">
                      {term.available ? (
                        <div className="flex items-center h-2 rounded-full bg-white/5 overflow-hidden">
                          <div className="flex-1 flex justify-end h-full">
                            {isNeg && (
                              <div
                                className="h-full rounded-l-full bg-rose-400/75 transition-all duration-300"
                                style={{ width: `${pct}%` }}
                              />
                            )}
                          </div>
                          <div className="w-px h-3 bg-white/25 shrink-0" />
                          <div className="flex-1 h-full">
                            {isPos && (
                              <div
                                className="h-full rounded-r-full bg-emerald-400/75 transition-all duration-300"
                                style={{ width: `${pct}%` }}
                              />
                            )}
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center h-2 rounded-full bg-slate-700/40 overflow-hidden">
                          <div className="w-full h-full bg-slate-600/40" />
                        </div>
                      )}
                    </td>

                    <td
                      className={`py-2 px-3 text-right font-mono font-semibold ${
                        !term.available
                          ? 'text-slate-500'
                          : isPos
                            ? 'text-emerald-300'
                            : isNeg
                              ? 'text-rose-400'
                              : 'text-slate-400'
                      }`}
                    >
                      {term.available ? `${isPos ? '+' : ''}${fmt(val, 2)}` : '—'}
                    </td>

                    <td className="py-2 px-3 text-right font-mono text-slate-400">
                      {fmt(term.weight, 2)}
                    </td>

                    <td className="py-2 pl-3 text-right">
                      {term.available ? (
                        <span className="inline-block px-1.5 py-0.5 rounded border border-emerald-400/25 bg-emerald-500/10 text-emerald-300 text-[10px] font-semibold uppercase tracking-wider">
                          Available
                        </span>
                      ) : (
                        <span className="inline-block px-1.5 py-0.5 rounded border border-slate-500/25 bg-slate-500/15 text-slate-400 text-[10px] font-semibold uppercase tracking-wider">
                          Unavailable
                        </span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
