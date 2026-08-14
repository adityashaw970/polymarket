'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { CopyTradeGuidance, LiveInsiderSignal, PaperLedgerStats } from '../types'
import { formatCurrency, formatNumber, formatPercent } from '../utils'

interface InsiderWatchPanelProps {
  onTraderClick?: (wallet: string) => void
}

export function InsiderWatchPanel({ onTraderClick }: InsiderWatchPanelProps) {
  const [signals, setSignals] = useState<LiveInsiderSignal[]>([])
  const [threshold, setThreshold] = useState(40)
  const [minSize, setMinSize] = useState(50)
  const [status, setStatus] = useState<'connecting' | 'live' | 'error'>('connecting')
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [isPaused, setIsPaused] = useState(false)
  const [expandedSignalHash, setExpandedSignalHash] = useState<string | null>(null)
  const [perf, setPerf] = useState<PaperLedgerStats | null>(null)
  const isPausedRef = useRef(isPaused)
  const errorCountRef = useRef(0)

  useEffect(() => {
    isPausedRef.current = isPaused
  }, [isPaused])

  // Poll the simulated (paper) scorecard so the edge is provable, not asserted.
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        const res = await fetch('/api/insider-watch/performance')
        if (!res.ok) return
        const data = await res.json()
        if (!cancelled && data?.stats) setPerf(data.stats as PaperLedgerStats)
      } catch {
        // scorecard is best-effort; never surface as an error banner
      }
    }
    void load()
    const id = setInterval(load, 15_000)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [])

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
      errorCountRef.current = 0
    }

    es.onerror = () => {
      errorCountRef.current++
      // After 3 consecutive reconnection failures, show the user a clear status
      if (errorCountRef.current >= 3) {
        setStatus('error')
        setErrorMessage(
          'Unable to reach Polymarket APIs — the upstream service may be down or your network connection is interrupted. The stream will auto-reconnect when connectivity is restored.'
        )
      }
    }

    es.addEventListener('signal', (event: MessageEvent) => {
      setStatus('live')
      setErrorMessage(null)
      errorCountRef.current = 0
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

  // Ranked "act on these now" list — the COPY-actionable signals from the live
  // stream, deduped to one row per market/outcome/side and ranked by expected
  // value. EV≈ is a rough dollar figure (edge × stake, if the edge holds);
  // ordering additionally weights by confidence. Ephemeral by nature, so it is
  // computed from the recent stream rather than a long server-side buffer.
  const rankedOpportunities = useMemo(() => {
    const byKey = new Map<string, { signal: LiveInsiderSignal; ev: number; rank: number }>()
    for (const s of signals) {
      const g = s.guidance
      if (!g || g.action !== 'COPY') continue
      const ev = g.estimatedEdge * g.suggestedStakeUsd
      const rank = ev * (g.confidence / 100)
      const key = `${s.conditionId}:${g.outcome}:${g.side}`
      const existing = byKey.get(key)
      if (!existing || rank > existing.rank) byKey.set(key, { signal: s, ev, rank })
    }
    return Array.from(byKey.values())
      .sort((a, b) => b.rank - a.rank)
      .slice(0, 5)
  }, [signals])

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

  const getGuidanceStyle = (action: CopyTradeGuidance['action']) => {
    if (action === 'COPY') return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
    if (action === 'WATCH') return 'border-amber-500/30 bg-amber-500/10 text-amber-300'
    return 'border-slate-500/30 bg-slate-500/10 text-slate-400'
  }

  const pnlColor = (v: number) => (v > 0 ? 'text-emerald-300' : v < 0 ? 'text-rose-300' : 'text-slate-300')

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
              <option value={30} className="bg-slate-900">30+</option>
              <option value={40} className="bg-slate-900">40+ (Default)</option>
              <option value={50} className="bg-slate-900">50+</option>
              <option value={60} className="bg-slate-900">60+</option>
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
              <option value={50} className="bg-slate-900">$50 (Default)</option>
              <option value={100} className="bg-slate-900">$100</option>
              <option value={250} className="bg-slate-900">$250</option>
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

      {/* SIMULATED performance scorecard — proves the edge before any real money */}
      {perf && perf.totalPositions > 0 && (
        <div className="mt-4 rounded-3xl border border-white/10 bg-slate-950/50 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-xs uppercase tracking-[0.24em] text-slate-400">Strategy Scorecard</span>
              <span className="inline-flex items-center rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-sky-300">
                Simulated
              </span>
            </div>
            <span className="text-[11px] text-slate-500">
              Paper ledger · no capital at risk · copy manually at your discretion
            </span>
          </div>

          <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
            <div className="rounded-2xl border border-white/10 bg-white/5 p-2.5 text-center">
              <div className="text-[10px] uppercase text-slate-400">Hit Rate</div>
              <div className="mt-1 text-lg font-bold text-white">{formatPercent(perf.hitRate)}</div>
              <div className="text-[10px] text-slate-500">{perf.wins}W / {perf.losses}L</div>
            </div>
            <div className="rounded-2xl border border-white/10 bg-white/5 p-2.5 text-center">
              <div className="text-[10px] uppercase text-slate-400">Net P&amp;L</div>
              <div className={`mt-1 text-lg font-bold ${pnlColor(perf.netPnl)}`}>{formatCurrency(perf.netPnl)}</div>
              <div className="text-[10px] text-slate-500">realized</div>
            </div>
            <div className="rounded-2xl border border-white/10 bg-white/5 p-2.5 text-center">
              <div className="text-[10px] uppercase text-slate-400">ROI</div>
              <div className={`mt-1 text-lg font-bold ${pnlColor(perf.roi)}`}>{formatPercent(perf.roi)}</div>
              <div className="text-[10px] text-slate-500">on {formatCurrency(perf.totalStaked)}</div>
            </div>
            <div className="rounded-2xl border border-white/10 bg-white/5 p-2.5 text-center">
              <div className="text-[10px] uppercase text-slate-400">Unrealized</div>
              <div className={`mt-1 text-lg font-bold ${pnlColor(perf.unrealizedPnl)}`}>{formatCurrency(perf.unrealizedPnl)}</div>
              <div className="text-[10px] text-slate-500">{perf.openPositions} open</div>
            </div>
            <div className="rounded-2xl border border-white/10 bg-white/5 p-2.5 text-center">
              <div className="text-[10px] uppercase text-slate-400">Settled</div>
              <div className="mt-1 text-lg font-bold text-white">{perf.closedPositions}</div>
              <div className="text-[10px] text-slate-500">of {perf.totalPositions}</div>
            </div>
            <div className="rounded-2xl border border-white/10 bg-white/5 p-2.5 text-center">
              <div className="text-[10px] uppercase text-slate-400">Avg Hold</div>
              <div className="mt-1 text-lg font-bold text-white">
                {perf.avgHoldMs > 0 ? `${(perf.avgHoldMs / 3_600_000).toFixed(1)}h` : '—'}
              </div>
              <div className="text-[10px] text-slate-500">to exit</div>
            </div>
          </div>

          {/* Calibration — does a higher insider score actually win more often? */}
          {perf.calibration.some((b) => b.positions > 0) && (
            <div className="mt-3">
              <div className="text-[10px] uppercase tracking-wider text-slate-400 mb-1.5">
                Score Calibration <span className="text-slate-500 normal-case tracking-normal">(higher score → higher hit rate = real edge)</span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {perf.calibration.map((b) => (
                  <div key={b.bucket} className="rounded-xl border border-white/10 bg-slate-950/60 p-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-semibold text-white">{b.bucket}</span>
                      <span className="text-[11px] text-slate-400">{b.positions} pos</span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[11px]">
                      <span className={b.positions > 0 ? 'text-sky-300' : 'text-slate-600'}>
                        {b.positions > 0 ? formatPercent(b.hitRate) : '—'}
                      </span>
                      <span className={pnlColor(b.netPnl)}>{formatCurrency(b.netPnl)}</span>
                    </div>
                    <div className="mt-1.5 h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                      <div className="h-full bg-sky-400" style={{ width: `${Math.min(100, Math.max(0, b.hitRate))}%` }} />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Validated per-wallet track record — the InsiderTrackRecord feedback loop */}
          {perf.topWallets.length > 0 && (
            <div className="mt-3">
              <div className="text-[10px] uppercase tracking-wider text-slate-400 mb-1.5">Top Tracked Wallets (settled)</div>
              <div className="space-y-1.5">
                {perf.topWallets.slice(0, 5).map((w) => (
                  <button
                    key={w.wallet}
                    onClick={() => onTraderClick?.(w.wallet)}
                    className="flex w-full items-center justify-between rounded-xl border border-white/10 bg-slate-950/60 px-3 py-1.5 text-left hover:bg-white/5 transition cursor-pointer"
                  >
                    <span className="min-w-0 flex-1 truncate text-xs font-medium text-sky-400">
                      {w.userDisplayName || `${w.wallet.slice(0, 6)}...${w.wallet.slice(-4)}`}
                    </span>
                    <span className="flex items-center gap-3 text-[11px]">
                      <span className="text-slate-400">{w.settled} settled</span>
                      <span className="text-sky-300">{formatPercent(w.hitRate)}</span>
                      <span className={pnlColor(w.netPnl)}>{formatCurrency(w.netPnl)}</span>
                      <span className="text-slate-500">avg {w.avgInsiderScore.toFixed(0)}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Ranked Opportunities — highest-EV COPY signals, act on these first */}
      {rankedOpportunities.length > 0 && (
        <div className="mt-4 rounded-3xl border border-emerald-500/20 bg-emerald-500/5 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs uppercase tracking-[0.24em] text-emerald-300">Ranked Opportunities</span>
            <span className="text-[10px] uppercase tracking-wider text-slate-500">Act on these now · manual</span>
          </div>
          <p className="mt-1 text-[11px] text-slate-400">
            Highest expected-value COPY signals from the live stream, ranked by edge × stake × confidence.
          </p>
          <div className="mt-3 space-y-2">
            {rankedOpportunities.map(({ signal, ev }, idx) => {
              const g = signal.guidance!
              return (
                <div
                  key={signal.hashId || `${signal.wallet}-${signal.timestamp}`}
                  className="flex flex-wrap items-center gap-3 rounded-2xl border border-white/10 bg-slate-950/60 px-3 py-2"
                >
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-500/20 text-xs font-bold text-emerald-300">
                    {idx + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-semibold text-white">{signal.marketTitle}</div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-slate-400">
                      <span className={`font-semibold ${g.side === 'BUY' ? 'text-emerald-300' : 'text-rose-300'}`}>
                        {g.side} {g.outcome}
                      </span>
                      <span>· max entry {(g.maxEntryPrice * 100).toFixed(1)}¢</span>
                      <span>· stake {formatCurrency(g.suggestedStakeUsd)}</span>
                      <span>· edge {formatPercent(g.estimatedEdge)}</span>
                    </div>
                  </div>
                  <div className="shrink-0 text-right">
                    <div className="text-[10px] uppercase text-emerald-400/80">EV≈</div>
                    <div className="text-sm font-bold text-emerald-300">{formatCurrency(ev)}</div>
                  </div>
                  <div className="shrink-0 text-right">
                    <div className="text-[10px] uppercase text-slate-400">Conf</div>
                    <div className="text-sm font-bold text-white">{g.confidence.toFixed(0)}</div>
                  </div>
                  <button
                    onClick={() => onTraderClick?.(signal.wallet)}
                    className="shrink-0 text-[11px] font-medium text-sky-400 hover:underline cursor-pointer"
                  >
                    trader ↗
                  </button>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Signal Stream List */}
      <div className="mt-4 space-y-3 max-h-125 overflow-y-auto pr-1">
        {signals.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-3xl border border-dashed border-white/10 bg-slate-950/40 p-8 text-center text-sm text-slate-400">
            {status === 'error' ? (
              <>
                <div className="mb-2 text-lg">⚠️</div>
                <div>Unable to connect to the live trade stream.</div>
                <div className="mt-1 text-xs text-slate-500">
                  The Polymarket API may be temporarily down or your network connection is interrupted. The stream will auto-reconnect when connectivity is restored.
                </div>
              </>
            ) : (
              <>
                <div className="h-8 w-8 rounded-full border border-sky-400/20 bg-sky-400/10 flex items-center justify-center text-sky-300 mb-2 animate-spin">
                  ⚡
                </div>
                <div>Watching top Polymarket active markets for informed trade signals...</div>
                <div className="mt-1 text-xs text-slate-500">
                  {isPaused ? 'Stream is currently paused.' : `Flagging trades with insider score ≥ ${threshold} and size ≥ $${minSize}.`}
                </div>
              </>
            )}
          </div>
        ) : (
          signals.map((signal) => {
            const isExpanded = expandedSignalHash === signal.hashId
            const traderName = signal.userDisplayName || signal.userUsername || `${signal.wallet.slice(0, 6)}...${signal.wallet.slice(-4)}`

            return (
              <div
                key={signal.hashId || `${signal.wallet}-${signal.timestamp}`}
                className={`group rounded-3xl border bg-linear-to-r ${getScoreHeaderBg(signal.insiderScore)} p-4 transition-all duration-200 hover:border-white/20 ${signal.isKnownInsider ? 'ring-1 ring-rose-500/30' : ''}`}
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
                      {signal.isKnownInsider && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-bold bg-rose-500/20 text-rose-300 border border-rose-500/30 animate-pulse">
                          🔴 Known Insider
                          {signal.knownInsiderScore != null && (
                            <span className="text-[10px] font-medium opacity-80">({signal.knownInsiderScore})</span>
                          )}
                        </span>
                      )}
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

                {/* Copy-trade plan — manual execution only, you place the order */}
                {signal.guidance && (
                  <div className="mt-3 rounded-2xl border border-white/10 bg-slate-950/50 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className={`inline-flex items-center rounded-lg border px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider ${getGuidanceStyle(signal.guidance.action)}`}>
                          {signal.guidance.action}
                        </span>
                        <span className="text-xs font-semibold text-white">
                          {signal.guidance.side} {signal.guidance.outcome}
                        </span>
                        <span className="text-[11px] text-slate-400">
                          conf {signal.guidance.confidence.toFixed(0)} · edge {formatPercent(signal.guidance.estimatedEdge)}
                        </span>
                      </div>
                      <span className="text-[10px] uppercase tracking-wider text-slate-500">Manual · you place it</span>
                    </div>

                    <div className="mt-2.5 grid grid-cols-2 sm:grid-cols-4 gap-2">
                      <div className="rounded-xl border border-white/10 bg-white/5 p-2 text-center">
                        <div className="text-[10px] uppercase text-slate-400">Max Entry</div>
                        <div className="mt-0.5 text-sm font-bold text-white">{(signal.guidance.maxEntryPrice * 100).toFixed(1)}¢</div>
                      </div>
                      <div className="rounded-xl border border-white/10 bg-white/5 p-2 text-center">
                        <div className="text-[10px] uppercase text-slate-400">Stake</div>
                        <div className="mt-0.5 text-sm font-bold text-white">{formatCurrency(signal.guidance.suggestedStakeUsd)}</div>
                      </div>
                      <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-2 text-center">
                        <div className="text-[10px] uppercase text-emerald-400/80">Take Profit</div>
                        <div className="mt-0.5 text-sm font-bold text-emerald-300">{(signal.guidance.takeProfitPrice * 100).toFixed(1)}¢</div>
                      </div>
                      <div className="rounded-xl border border-rose-500/20 bg-rose-500/5 p-2 text-center">
                        <div className="text-[10px] uppercase text-rose-400/80">Stop</div>
                        <div className="mt-0.5 text-sm font-bold text-rose-300">{(signal.guidance.stopPrice * 100).toFixed(1)}¢</div>
                      </div>
                    </div>

                    {signal.guidance.rationale.length > 0 && (
                      <ul className="mt-2 space-y-0.5">
                        {signal.guidance.rationale.slice(0, 3).map((r, idx) => (
                          <li key={idx} className="text-[11px] text-slate-400">• {r}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {/* Expanded Breakdown */}
                {isExpanded && (
                  <div className="mt-4 pt-3 border-t border-white/10 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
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

                    <div className="rounded-xl border border-white/10 bg-slate-950/60 p-2.5 text-center">
                      <div className="text-[10px] uppercase text-slate-400">Concentration</div>
                      <div className="mt-1 text-sm font-semibold text-white">{signal.breakdown.concentration.toFixed(0)}</div>
                      <div className="mt-1.5 h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                        <div className="h-full bg-rose-400" style={{ width: `${Math.min(100, signal.breakdown.concentration)}%` }} />
                      </div>
                    </div>

                    <div className="rounded-xl border border-white/10 bg-slate-950/60 p-2.5 text-center">
                      <div className="text-[10px] uppercase text-slate-400">Coordination</div>
                      <div className="mt-1 text-sm font-semibold text-white">{signal.breakdown.coordination.toFixed(0)}</div>
                      <div className="mt-1.5 h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                        <div className="h-full bg-fuchsia-400" style={{ width: `${Math.min(100, signal.breakdown.coordination)}%` }} />
                      </div>
                    </div>

                    {/* Cluster context — the strongest live tell when multiple fresh wallets converge */}
                    {signal.coordination && signal.coordination.distinctWallets > 1 && (
                      <div className="col-span-2 sm:col-span-3 lg:col-span-6 rounded-xl border border-fuchsia-500/20 bg-fuchsia-500/5 p-2.5 text-[11px] text-slate-300">
                        <span className="font-semibold text-fuchsia-300">Cluster:</span>{' '}
                        {signal.coordination.distinctWallets} wallets ({signal.coordination.freshWallets} fresh) hit{' '}
                        <span className="font-medium text-white">{signal.coordination.outcome}</span> for{' '}
                        {formatCurrency(signal.coordination.combinedNotional)} within{' '}
                        {Math.round(signal.coordination.windowMs / 60000)}m ·{' '}
                        {formatPercent(signal.coordination.sameDirectionRatio)} same direction
                      </div>
                    )}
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
