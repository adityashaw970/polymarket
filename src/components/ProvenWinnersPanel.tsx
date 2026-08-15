'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

import type { APIResponse } from '../types'
import { formatCurrency } from '../utils'

interface PnLLeaderMetrics {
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

interface PnLLeader {
  wallet: string
  displayName?: string
  profileImage?: string
  pnl: number
  netPnl: number
  volume: number
  predictions: number
  joinedDaysAgo: number
  score: number
  grade: string
  reasons: string[]
  spark: number[]
  metrics: PnLLeaderMetrics
}

type Window = '1d' | '1w' | '1m'

interface PnLLeadersResponse {
  data: PnLLeader[]
  total: number
  limit: number
  offset: number
  hasMore: boolean
  window: Window
  scanTarget: number
  scannedCount: number
  candidatePool: number
  scanComplete: boolean
  matched: number
  computedAt: string
  note: string
}

interface ProvenWinnersPanelProps {
  onTraderClick?: (wallet: string) => void
}

type SortKey = 'score' | 'slope' | 'pnl' | 'net'

const POLL_MS = 60_000 // when the scan is complete — the list is cached server-side
const SCANNING_POLL_MS = 8_000 // while the scan is still filling in, poll faster
const PAGE_SIZE = 50

const SORT_OPTIONS: { key: SortKey; label: string }[] = [
  { key: 'score', label: 'Shape score' },
  { key: 'slope', label: 'Slope angle' },
  { key: 'net', label: 'Net P&L' },
  { key: 'pnl', label: 'Board P&L' },
]

const WINDOW_OPTIONS: { key: Window; label: string; long: string }[] = [
  { key: '1d', label: '1D', long: '1 day' },
  { key: '1w', label: '1W', long: '1 week' },
  { key: '1m', label: '1M', long: '1 month' },
]

const SCAN_OPTIONS = [250, 500, 1000]

function windowLong(w: Window): string {
  return WINDOW_OPTIONS.find((o) => o.key === w)?.long ?? '1 month'
}

function walletLabel(w: PnLLeader): string {
  return w.displayName || `${w.wallet.slice(0, 6)}...${w.wallet.slice(-4)}`
}

function gradeColor(grade: string): string {
  switch (grade) {
    case 'DEFINITE_INSIDER': return 'border-rose-500/30 bg-rose-500/10 text-rose-300'
    case 'LIKELY_INSIDER': return 'border-amber-500/30 bg-amber-500/10 text-amber-300'
    case 'POSSIBLE_EDGE': return 'border-sky-500/30 bg-sky-500/10 text-sky-300'
    default: return 'border-white/10 bg-white/5 text-slate-300'
  }
}

function gradeLabel(grade: string): string {
  switch (grade) {
    case 'DEFINITE_INSIDER': return '🔴 Definite Insider'
    case 'LIKELY_INSIDER': return '🟠 Likely Insider'
    case 'POSSIBLE_EDGE': return '🔵 Possible Edge'
    case 'INCONCLUSIVE': return '⚪ Inconclusive'
    default: return 'Normal'
  }
}

/**
 * Inline SVG sparkline of the wallet's real cumulative-P&L graph (window-rebased).
 * Green when the curve ends above where it started; a dashed baseline marks $0
 * when the curve ever dipped negative, so "positive-only" curves read at a glance.
 */
function Sparkline({ values, height = 44 }: { values: number[]; height?: number }) {
  const width = 260
  if (!values || values.length < 2) {
    return <div className="text-[10px] text-slate-600">No P&L graph</div>
  }

  let min = values[0]
  let max = values[0]
  for (const v of values) {
    if (v < min) min = v
    if (v > max) max = v
  }
  const range = max - min || 1
  const n = values.length
  const dx = width / (n - 1)
  const yFor = (v: number) => height - ((v - min) / range) * height

  const pts = values.map((v, i) => `${i === 0 ? 'M' : 'L'}${(i * dx).toFixed(1)},${yFor(v).toFixed(2)}`).join(' ')
  const areaPath = `${pts} L${width.toFixed(1)},${height} L0,${height} Z`

  const up = values[n - 1] >= values[0]
  const stroke = up ? '#34d399' : '#fb7185'
  const zeroY = min < 0 && max > 0 ? yFor(0) : null

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      width="100%"
      height={height}
      className="block"
      role="img"
      aria-label="Cumulative profit and loss graph"
    >
      {zeroY !== null && (
        <line
          x1="0"
          x2={width}
          y1={zeroY.toFixed(2)}
          y2={zeroY.toFixed(2)}
          stroke="#64748b"
          strokeWidth="1"
          strokeDasharray="3 3"
          vectorEffect="non-scaling-stroke"
        />
      )}
      <path d={areaPath} fill={stroke} fillOpacity="0.12" stroke="none" />
      <path
        d={pts}
        fill="none"
        stroke={stroke}
        strokeWidth="1.75"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  )
}

export function ProvenWinnersPanel({ onTraderClick }: ProvenWinnersPanelProps) {
  const [data, setData] = useState<PnLLeadersResponse | null>(null)
  const [status, setStatus] = useState<'loading' | 'live' | 'error'>('loading')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [expandedWallet, setExpandedWallet] = useState<string | null>(null)

  const [offset, setOffset] = useState(0)
  const [sortBy, setSortBy] = useState<SortKey>('score')
  const [window_, setWindow] = useState<Window>('1m')
  const [scan, setScan] = useState(500)

  // Mirrors data.scanComplete so the polling loop can pick its cadence without
  // being re-created on every data change.
  const scanCompleteRef = useRef(true)

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      setBusy(true)
      const qs = new URLSearchParams({
        window: window_,
        scan: String(scan),
        offset: String(offset),
        limit: String(PAGE_SIZE),
        sortBy,
      })
      const res = await fetch(`/api/insider-watch/pnl-leaders?${qs.toString()}`, { signal })
      const json = (await res.json()) as APIResponse<PnLLeadersResponse>
      if (signal?.aborted) return
      if (!json.success || !json.data) {
        setStatus('error')
        setError(json.error || 'Failed to scan profit/loss graphs.')
        return
      }
      setData(json.data)
      scanCompleteRef.current = json.data.scanComplete
      setStatus('live')
      setError(null)
    } catch (err) {
      if (signal?.aborted) return
      setStatus('error')
      const msg = err instanceof Error ? err.message : 'Failed to scan profit/loss graphs.'
      if (msg.includes('fetch') || msg.includes('network') || msg.includes('ECONNREFUSED') || msg.includes('Failed to fetch')) {
        setError('Unable to reach Polymarket APIs — the upstream service may be down or your network connection is interrupted. Auto-retrying.')
      } else {
        setError(msg)
      }
    } finally {
      if (!signal?.aborted) setBusy(false)
    }
  }, [offset, sortBy, window_, scan])

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | null = null
    let cancelled = false

    const tick = async () => {
      const timeoutId = setTimeout(() => controller.abort(), 60_000)
      await load(controller.signal).finally(() => clearTimeout(timeoutId))
      if (cancelled) return
      // Poll fast while the scan is still filling in, slow once it's complete.
      timer = setTimeout(tick, scanCompleteRef.current ? POLL_MS : SCANNING_POLL_MS)
    }

    void tick()
    return () => {
      cancelled = true
      controller.abort()
      if (timer) clearTimeout(timer)
    }
  }, [load])

  const pnlColor = (v: number) => (v > 0 ? 'text-emerald-300' : v < 0 ? 'text-rose-300' : 'text-slate-300')
  const leaders = data?.data ?? []
  const total = data?.total ?? 0
  const canPrev = offset > 0
  const canNext = data?.hasMore ?? false
  const rangeStart = total === 0 ? 0 : offset + 1
  const rangeEnd = Math.min(offset + PAGE_SIZE, total)
  const scanning = data ? !data.scanComplete : status === 'loading'
  const scanPct = data && data.candidatePool > 0 ? Math.min(100, Math.round((data.scannedCount / data.candidatePool) * 100)) : 0

  const changeSort = (key: SortKey) => {
    setSortBy(key)
    setOffset(0)
    setExpandedWallet(null)
  }

  const changeWindow = (key: Window) => {
    if (key === window_) return
    setWindow(key)
    setOffset(0)
    setExpandedWallet(null)
    setData(null)
    setStatus('loading')
    scanCompleteRef.current = false
  }

  const changeScan = (n: number) => {
    if (n === scan) return
    setScan(n)
    setOffset(0)
    setExpandedWallet(null)
    setData(null)
    setStatus('loading')
    scanCompleteRef.current = false
  }

  return (
    <section className="rounded-4xl border border-white/10 bg-white/5 p-5 shadow-2xl shadow-slate-950/20 backdrop-blur">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-white/10">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-xs uppercase tracking-[0.24em] text-slate-400">Insider P&L Tracker</span>
            <span className="inline-flex items-center rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-300">
              Graph Shape
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Every wallet here has a real <span className="text-slate-200">{windowLong(window_)}</span> profit/loss graph that is positive nearly the whole time, climbs at a steep sustained angle, and almost never draws down — ranked by that shape.
          </p>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-slate-950/80 px-2.5 py-0.5 text-[11px] font-medium">
          {status === 'live' && (
            <>
              <span className={`h-2 w-2 rounded-full bg-emerald-400 ${busy ? 'animate-ping' : 'animate-pulse'}`} />
              <span className="text-emerald-300">{scanning ? 'Scanning' : busy ? 'Updating' : 'Live'}</span>
            </>
          )}
          {status === 'loading' && (
            <>
              <span className="h-2 w-2 rounded-full bg-amber-400 animate-ping" />
              <span className="text-amber-300">Scanning</span>
            </>
          )}
          {status === 'error' && (
            <>
              <span className="h-2 w-2 rounded-full bg-rose-400" />
              <span className="text-rose-300">Error</span>
            </>
          )}
        </span>
      </div>

      {/* Window + scan-depth controls */}
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex items-center gap-1.5">
          <span className="text-[10px] uppercase tracking-wider text-slate-500 mr-1">Window</span>
          {WINDOW_OPTIONS.map((opt) => (
            <button
              key={opt.key}
              onClick={() => changeWindow(opt.key)}
              className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition cursor-pointer ${
                window_ === opt.key
                  ? 'border-emerald-400/40 bg-emerald-400/10 text-emerald-200'
                  : 'border-white/10 bg-white/5 text-slate-400 hover:text-white'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-[10px] uppercase tracking-wider text-slate-500 mr-1">Scan</span>
          {SCAN_OPTIONS.map((n) => (
            <button
              key={n}
              onClick={() => changeScan(n)}
              className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition cursor-pointer ${
                scan === n
                  ? 'border-sky-400/40 bg-sky-400/10 text-sky-200'
                  : 'border-white/10 bg-white/5 text-slate-400 hover:text-white'
              }`}
            >
              {n.toLocaleString()}
            </button>
          ))}
          <span className="text-[10px] text-slate-600">wallets</span>
        </div>
      </div>

      {/* Sort controls */}
      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        <span className="text-[10px] uppercase tracking-wider text-slate-500 mr-1">Sort</span>
        {SORT_OPTIONS.map((opt) => (
          <button
            key={opt.key}
            onClick={() => changeSort(opt.key)}
            className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition cursor-pointer ${
              sortBy === opt.key
                ? 'border-sky-400/40 bg-sky-400/10 text-sky-200'
                : 'border-white/10 bg-white/5 text-slate-400 hover:text-white'
            }`}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {error && (
        <div className="mt-3 rounded-2xl border border-rose-500/20 bg-rose-500/10 px-4 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Scan progress */}
      {data && (
        <div className="mt-3 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
            <span>
              {scanning ? 'Scanning' : 'Scanned'} top {data.scanTarget.toLocaleString()} wallets for {windowLong(window_)}
            </span>
            <span>·</span>
            <span>analysed {data.scannedCount.toLocaleString()}/{data.candidatePool.toLocaleString()}</span>
            <span>·</span>
            <span><span className="text-emerald-300 font-semibold">{data.matched}</span> matched the insider-graph shape</span>
          </div>
          {scanning && (
            <div className="h-1 w-full overflow-hidden rounded-full bg-white/5">
              <div className="h-full rounded-full bg-emerald-400/60 transition-all duration-500" style={{ width: `${scanPct}%` }} />
            </div>
          )}
        </div>
      )}

      <div className="mt-4 space-y-3">
        {status === 'loading' && !data ? (
          <div className="flex flex-col items-center justify-center rounded-3xl border border-dashed border-white/10 bg-slate-950/40 p-8 text-center text-sm text-slate-400">
            <div className="mb-2 h-6 w-6 animate-spin rounded-full border-2 border-sky-400/40 border-t-sky-400" />
            Reading real {windowLong(window_)} profit/loss graphs across the leaderboard…
          </div>
        ) : leaders.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-3xl border border-dashed border-white/10 bg-slate-950/40 p-8 text-center text-sm text-slate-400">
            {status === 'error' ? (
              <>
                <div className="mb-2 text-lg">⚠️</div>
                <div>Could not reach Polymarket APIs.</div>
                <div className="mt-1 text-xs text-slate-500">
                  The upstream service may be temporarily unavailable or your network connection may be interrupted. Auto-retrying.
                </div>
                <button
                  onClick={() => { setStatus('loading'); void load() }}
                  className="mt-3 rounded-xl border border-white/10 bg-white/5 px-4 py-1.5 text-xs font-semibold text-sky-300 hover:bg-white/10 transition cursor-pointer"
                >
                  Retry Now
                </button>
              </>
            ) : scanning ? (
              <>
                <div className="mb-2 h-6 w-6 animate-spin rounded-full border-2 border-emerald-400/40 border-t-emerald-400" />
                <div>Still scanning {windowLong(window_)} graphs…</div>
                <div className="mt-1 text-xs text-slate-500">
                  Matches appear here as each wallet&apos;s graph is read.
                </div>
              </>
            ) : (
              <>
                <div>No insider-shaped {windowLong(window_)} P&L graphs on this page.</div>
                <div className="mt-1 text-xs text-slate-500">
                  Try a different window, sort, or a larger scan.
                </div>
              </>
            )}
          </div>
        ) : (
          leaders.map((w) => {
            const isExpanded = expandedWallet === w.wallet
            const m = w.metrics
            return (
              <div
                key={w.wallet}
                className="rounded-3xl border border-white/10 bg-slate-950/50 p-4 transition-all hover:border-white/20"
              >
                {/* Header row */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-3">
                    {w.profileImage && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={w.profileImage}
                        alt=""
                        className="h-8 w-8 rounded-full border border-white/10 object-cover"
                      />
                    )}
                    <div>
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => onTraderClick?.(w.wallet)}
                          className="text-sm font-semibold text-sky-400 hover:underline cursor-pointer"
                        >
                          {walletLabel(w)}
                        </button>
                        <a
                          href={`https://polymarket.com/profile/${w.wallet}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-[11px] text-sky-300/70 hover:text-sky-200"
                        >
                          view ↗
                        </a>
                      </div>
                      <div className="flex items-center gap-2 text-[10px] text-slate-500">
                        <span>{w.joinedDaysAgo > 0 ? `Joined ${w.joinedDaysAgo}d ago` : `${Math.round(m.daysActive)}d of P&L history`}</span>
                        {w.predictions > 0 && (
                          <>
                            <span>·</span>
                            <span>{w.predictions} predictions</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${gradeColor(w.grade)}`}>
                      {gradeLabel(w.grade)}
                    </span>
                    <div className="rounded-xl border border-sky-500/20 bg-sky-500/10 px-2.5 py-1 text-center">
                      <div className="text-[9px] uppercase tracking-wider text-sky-400/70">Score</div>
                      <div className="text-lg font-bold leading-tight text-sky-300">{w.score}</div>
                    </div>
                  </div>
                </div>

                {/* Real P&L graph (window) */}
                <div className="mt-3 rounded-2xl border border-white/10 bg-slate-950/70 px-3 py-2">
                  <div className="flex items-center justify-between text-[10px] text-slate-500">
                    <span className="uppercase tracking-wider">Profit / loss graph · {windowLong(window_)}</span>
                    <span className={pnlColor(w.netPnl)}>{formatCurrency(w.netPnl)}</span>
                  </div>
                  <div className="mt-1">
                    <Sparkline values={w.spark} />
                  </div>
                </div>

                {/* Shape metrics */}
                <div className="mt-3 grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <div className="rounded-xl border border-white/10 bg-slate-950/60 p-2 text-center">
                    <div className="text-[10px] uppercase text-slate-400">Positive</div>
                    <div className="mt-0.5 text-sm font-bold text-emerald-300">{(m.positiveRatio * 100).toFixed(0)}%</div>
                  </div>
                  <div className="rounded-xl border border-white/10 bg-slate-950/60 p-2 text-center">
                    <div className="text-[10px] uppercase text-slate-400">Max Draw</div>
                    <div className="mt-0.5 text-sm font-bold text-white">{(m.maxDrawdown * 100).toFixed(0)}%</div>
                  </div>
                  <div className="rounded-xl border border-white/10 bg-slate-950/60 p-2 text-center">
                    <div className="text-[10px] uppercase text-slate-400">Slope</div>
                    <div className="mt-0.5 text-sm font-bold text-sky-300">{m.slopeAngleDeg.toFixed(0)}°</div>
                  </div>
                  <div className="rounded-xl border border-white/10 bg-slate-950/60 p-2 text-center">
                    <div className="text-[10px] uppercase text-slate-400">Straightness</div>
                    <div className="mt-0.5 text-sm font-bold text-white">{m.upSlopeConsistency.toFixed(2)}</div>
                  </div>
                </div>

                {/* Reasons */}
                {w.reasons.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {(isExpanded ? w.reasons : w.reasons.slice(0, 3)).map((reason, idx) => (
                      <span
                        key={idx}
                        className="rounded-lg border border-white/5 bg-white/5 px-2 py-0.5 text-[10px] text-slate-400"
                      >
                        {reason}
                      </span>
                    ))}
                  </div>
                )}

                {w.reasons.length > 3 && (
                  <button
                    onClick={() => setExpandedWallet(isExpanded ? null : w.wallet)}
                    className="mt-3 flex w-full items-center justify-center gap-1 rounded-xl border border-white/5 bg-white/5 py-1.5 text-[11px] text-slate-400 hover:bg-white/10 hover:text-white transition-colors cursor-pointer"
                  >
                    {isExpanded ? '▲ Fewer details' : '▼ Why this graph scored high'}
                  </button>
                )}
              </div>
            )
          })
        )}
      </div>

      {/* Pagination */}
      {data && total > 0 && (
        <div className="mt-4 flex items-center justify-between gap-3 border-t border-white/10 pt-3">
          <span className="text-[11px] text-slate-500">
            Showing <span className="text-slate-300 font-semibold">{rangeStart}–{rangeEnd}</span> of {total}
          </span>
          <div className="flex items-center gap-2">
            <button
              onClick={() => { setExpandedWallet(null); setOffset(Math.max(0, offset - PAGE_SIZE)) }}
              disabled={!canPrev || busy}
              className="rounded-xl border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-semibold text-slate-300 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
            >
              ← Prev
            </button>
            <button
              onClick={() => { setExpandedWallet(null); setOffset(offset + PAGE_SIZE) }}
              disabled={!canNext || busy}
              className="rounded-xl border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-semibold text-slate-300 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Next →
            </button>
          </div>
        </div>
      )}

      {data && (
        <p className="mt-3 text-[10px] leading-relaxed text-slate-500">{data.note}</p>
      )}
    </section>
  )
}

export default ProvenWinnersPanel
