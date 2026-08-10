'use client'

import { useEffect, useRef, useState } from 'react'
import { LiveInsiderSignal } from '../types'
import { formatCurrency, formatNumber } from '../utils'

interface InsiderWatchPanelProps {
  onTraderClick?: (wallet: string) => void
}

export function InsiderWatchPanel({ onTraderClick }: InsiderWatchPanelProps) {
  const [signals, setSignals] = useState<LiveInsiderSignal[]>([])
  const [threshold, setThreshold] = useState(60)
  const [minSize, setMinSize] = useState(250)
  const [status, setStatus] = useState<'connecting' | 'live' | 'error'>('connecting')
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [isPaused, setIsPaused] = useState(false)
  const [expandedSignalHash, setExpandedSignalHash] = useState<string | null>(null)
  const isPausedRef = useRef(isPaused)

  useEffect(() => {
    isPausedRef.current = isPaused
  }, [isPaused])

  useEffect(() => {
    setStatus('connecting')
    setErrorMessage(null)

    const params = new URLSearchParams({
      threshold: String(threshold),
      minSize: String(minSize),
    })

    const es = new EventSource(`/api/insider-watch/live?${params.toString()}`)

    es.onopen = () => {
      setStatus('live')
      setErrorMessage(null)
    }

    es.onerror = () => {
      // Keep state resilient without flashing raw error banners
    }

    es.addEventListener('signal', (event: MessageEvent) => {
      setStatus('live')
      setErrorMessage(null)
      if (isPausedRef.current) return
      try {
        const signal: LiveInsiderSignal = JSON.parse(event.data)
        setSignals((prev) => {
          // Dedupe by hashId/dedupe key
          if (prev.some((s) => s.hashId === signal.hashId)) return prev
          return [signal, ...prev.slice(0, 49)] // Keep latest 50
        })
      } catch (err) {
        console.error('Error parsing live signal event:', err)
      }
    })

    es.addEventListener('poll-error', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data)
        if (data?.message) setErrorMessage(data.message)
      } catch {
        // ignore parse error
      }
    })

    return () => {
      es.close()
    }
  }, [threshold, minSize])

  const getScoreBadgeColor = (score: number) => {
    if (score >= 85) return 'bg-rose-500/20 text-rose-300 border-rose-500/30'
    if (score >= 75) return 'bg-amber-500/20 text-amber-300 border-amber-500/30'
    return 'bg-yellow-400/20 text-yellow-300 border-yellow-400/30'
  }

  const getScoreHeaderBg = (score: number) => {
    if (score >= 85) return 'from-rose-500/10 via-rose-500/5 to-transparent border-rose-500/20'
    if (score >= 75) return 'from-amber-500/10 via-amber-500/5 to-transparent border-amber-500/20'
    return 'from-yellow-400/10 via-yellow-400/5 to-transparent border-yellow-400/20'
  }

  const toggleExpand = (hashId: string) => {
    setExpandedSignalHash((prev) => (prev === hashId ? null : hashId))
  }

  return (
    <section className="rounded-4xl border border-white/10 bg-white/5 p-5 shadow-2xl shadow-slate-950/20 backdrop-blur">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-white/10">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-xs uppercase tracking-[0.24em] text-slate-400">Live Informed-Trading Watch</span>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-slate-950/80 px-2.5 py-0.5 text-[11px] font-medium">
              {status === 'live' && (
                <>
                  <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
                  <span className="text-emerald-300">Live</span>
                </>
              )}
              {status === 'connecting' && (
                <>
                  <span className="h-2 w-2 rounded-full bg-amber-400 animate-ping" />
                  <span className="text-amber-300">Connecting</span>
                </>
              )}
              {status === 'error' && (
                <>
                  <span className="h-2 w-2 rounded-full bg-rose-400" />
                  <span className="text-rose-300">Reconnecting</span>
                </>
              )}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Real-time feed of anomalous, high-conviction, or urgent trades scored 0–100.
          </p>
        </div>

        {/* Filter Controls */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2 rounded-xl border border-white/10 bg-slate-950/60 px-3 py-1.5 text-xs text-slate-300">
            <span>Min Score:</span>
            <select
              value={threshold}
              onChange={(e) => setThreshold(Number(e.target.value))}
              className="bg-transparent font-semibold text-white outline-none cursor-pointer"
            >
              <option value={40} className="bg-slate-900">40+</option>
              <option value={50} className="bg-slate-900">50+</option>
              <option value={60} className="bg-slate-900">60+ (Default)</option>
              <option value={70} className="bg-slate-900">70+</option>
              <option value={80} className="bg-slate-900">80+ (High)</option>
            </select>
          </div>

          <div className="flex items-center gap-2 rounded-xl border border-white/10 bg-slate-950/60 px-3 py-1.5 text-xs text-slate-300">
            <span>Min Trade Size:</span>
            <select
              value={minSize}
              onChange={(e) => setMinSize(Number(e.target.value))}
              className="bg-transparent font-semibold text-white outline-none cursor-pointer"
            >
              <option value={100} className="bg-slate-900">$100</option>
              <option value={250} className="bg-slate-900">$250 (Default)</option>
              <option value={500} className="bg-slate-900">$500</option>
              <option value={1000} className="bg-slate-900">$1,000</option>
              <option value={2500} className="bg-slate-900">$2,500</option>
            </select>
          </div>

          <button
            onClick={() => setIsPaused(!isPaused)}
            className={`rounded-xl border px-3 py-1.5 text-xs font-semibold transition cursor-pointer ${
              isPaused
                ? 'border-emerald-500/30 bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30'
                : 'border-white/10 bg-white/5 text-slate-300 hover:bg-white/10'
            }`}
          >
            {isPaused ? '▶ Resume Stream' : '⏸ Pause'}
          </button>

          <button
            onClick={() => setSignals([])}
            className="rounded-xl border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-semibold text-slate-400 hover:bg-white/10 hover:text-white transition cursor-pointer"
          >
            Clear
          </button>
        </div>
      </div>

      {errorMessage && (
        <div className="mt-3 rounded-2xl border border-amber-500/20 bg-amber-500/10 px-4 py-2 text-xs text-amber-200">
          {errorMessage}
        </div>
      )}

      {/* Signal Stream List */}
      <div className="mt-4 space-y-3 max-h-125 overflow-y-auto pr-1">
        {signals.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-3xl border border-dashed border-white/10 bg-slate-950/40 p-8 text-center text-sm text-slate-400">
            <div className="h-8 w-8 rounded-full border border-sky-400/20 bg-sky-400/10 flex items-center justify-center text-sky-300 mb-2 animate-spin">
              ⚡
            </div>
            <div>Watching top Polymarket active markets for informed trade signals...</div>
            <div className="mt-1 text-xs text-slate-500">
              {isPaused ? 'Stream is currently paused.' : `Flagging trades with insider score ≥ ${threshold} and size ≥ $${minSize}.`}
            </div>
          </div>
        ) : (
          signals.map((signal) => {
            const isExpanded = expandedSignalHash === signal.hashId
            const traderName = signal.userDisplayName || signal.userUsername || `${signal.wallet.slice(0, 6)}...${signal.wallet.slice(-4)}`

            return (
              <div
                key={signal.hashId || `${signal.wallet}-${signal.timestamp}`}
                className={`group rounded-3xl border bg-linear-to-r ${getScoreHeaderBg(signal.insiderScore)} p-4 transition-all duration-200 hover:border-white/20`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  {/* Market Title & Outcome */}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-md text-xs font-bold ${
                          signal.side === 'BUY' ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'
                        }`}
                      >
                        {signal.side} {signal.outcome}
                      </span>
                      <span className="text-xs text-slate-400">@ {(signal.price * 100).toFixed(1)}¢</span>
                      <span className="text-xs font-semibold text-white">
                        {formatCurrency(signal.totalCost)}
                      </span>
                      <span className="text-[11px] text-slate-500">
                        ({formatNumber(signal.sharesTraded, 0)} shares)
                      </span>
                    </div>

                    <h4 className="mt-1.5 text-sm font-semibold text-white line-clamp-1 group-hover:text-sky-300 transition-colors">
                      {signal.marketTitle}
                    </h4>

                    <div className="mt-1 flex items-center gap-3 text-xs text-slate-400">
                      <button
                        onClick={() => onTraderClick?.(signal.wallet)}
                        className="font-medium text-sky-400 hover:underline cursor-pointer"
                      >
                        {traderName}
                      </button>
                      <span>•</span>
                      <span>{new Date(signal.timestamp).toLocaleTimeString()}</span>
                    </div>
                  </div>

                  {/* Score Badge */}
                  <div className="flex flex-col items-end gap-1">
                    <div className={`rounded-2xl border px-3 py-1 text-center font-bold shadow-lg ${getScoreBadgeColor(signal.insiderScore)}`}>
                      <div className="text-[10px] uppercase tracking-wider opacity-80">Insider Score</div>
                      <div className="text-lg leading-tight">{signal.insiderScore}</div>
                    </div>
                    <button
                      onClick={() => toggleExpand(signal.hashId)}
                      className="text-[11px] text-slate-400 hover:text-white transition cursor-pointer"
                    >
                      {isExpanded ? 'Hide breakdown ▲' : 'View breakdown ▼'}
                    </button>
                  </div>
                </div>

                {/* Reasons List */}
                {signal.reasons.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {signal.reasons.map((reason, idx) => (
                      <span
                        key={idx}
                        className="inline-flex items-center rounded-lg border border-white/10 bg-slate-950/60 px-2 py-1 text-[11px] text-slate-300"
                      >
                        ⚡ {reason}
                      </span>
                    ))}
                  </div>
                )}

                {/* Expanded Breakdown */}
                {isExpanded && (
                  <div className="mt-4 pt-3 border-t border-white/10 grid grid-cols-2 sm:grid-cols-5 gap-3">
                    <div className="rounded-xl border border-white/10 bg-slate-950/60 p-2.5 text-center">
                      <div className="text-[10px] uppercase text-slate-400">Size Anomaly</div>
                      <div className="mt-1 text-sm font-semibold text-white">{signal.breakdown.sizeAnomaly.toFixed(0)}</div>
                      <div className="mt-1.5 h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                        <div className="h-full bg-sky-400" style={{ width: `${Math.min(100, signal.breakdown.sizeAnomaly)}%` }} />
                      </div>
                    </div>

                    <div className="rounded-xl border border-white/10 bg-slate-950/60 p-2.5 text-center">
                      <div className="text-[10px] uppercase text-slate-400">Freshness</div>
                      <div className="mt-1 text-sm font-semibold text-white">{signal.breakdown.walletFreshness.toFixed(0)}</div>
                      <div className="mt-1.5 h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                        <div className="h-full bg-emerald-400" style={{ width: `${Math.min(100, signal.breakdown.walletFreshness)}%` }} />
                      </div>
                    </div>

                    <div className="rounded-xl border border-white/10 bg-slate-950/60 p-2.5 text-center">
                      <div className="text-[10px] uppercase text-slate-400">Conviction</div>
                      <div className="mt-1 text-sm font-semibold text-white">{signal.breakdown.conviction.toFixed(0)}</div>
                      <div className="mt-1.5 h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                        <div className="h-full bg-purple-400" style={{ width: `${Math.min(100, signal.breakdown.conviction)}%` }} />
                      </div>
                    </div>

                    <div className="rounded-xl border border-white/10 bg-slate-950/60 p-2.5 text-center">
                      <div className="text-[10px] uppercase text-slate-400">Urgency</div>
                      <div className="mt-1 text-sm font-semibold text-white">{signal.breakdown.urgency.toFixed(0)}</div>
                      <div className="mt-1.5 h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                        <div className="h-full bg-amber-400" style={{ width: `${Math.min(100, signal.breakdown.urgency)}%` }} />
                      </div>
                    </div>

                    <div className="rounded-xl border border-white/10 bg-slate-950/60 p-2.5 text-center col-span-2 sm:col-span-1">
                      <div className="text-[10px] uppercase text-slate-400">Concentration</div>
                      <div className="mt-1 text-sm font-semibold text-white">{signal.breakdown.concentration.toFixed(0)}</div>
                      <div className="mt-1.5 h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                        <div className="h-full bg-rose-400" style={{ width: `${Math.min(100, signal.breakdown.concentration)}%` }} />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>
    </section>
  )
}
