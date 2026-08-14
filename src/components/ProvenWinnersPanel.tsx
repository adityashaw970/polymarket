'use client'

import { useCallback, useEffect, useState } from 'react'

import type { APIResponse } from '../types'
import { formatCurrency, formatPercent } from '../utils'

interface ProvenWalletPosition {
  marketTitle: string
  outcome: string
  size: number
  avgPrice: number
  curPrice: number
  currentValue: number
  cashPnl: number
  percentPnl: number
}

interface ProvenWallet {
  wallet: string
  displayName?: string
  profileImage?: string
  pnl: number
  volume: number
  predictions: number
  winRate: number
  joinedDaysAgo: number
  insiderScore: number
  insiderGrade: string
  reasons: string[]
  livePositions: ProvenWalletPosition[]
  livePositionsError: boolean
}

interface ProvenWalletsResponse {
  wallets: ProvenWallet[]
  totalScanned: number
  criteria: { minScore: number }
  computedAt: string
  note: string
}

interface ProvenWinnersPanelProps {
  onTraderClick?: (wallet: string) => void
}

const POLL_MS = 60_000 // 1 min — analysis is cached for 5 min

function walletLabel(w: ProvenWallet): string {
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

export function ProvenWinnersPanel({ onTraderClick }: ProvenWinnersPanelProps) {
  const [data, setData] = useState<ProvenWalletsResponse | null>(null)
  const [status, setStatus] = useState<'loading' | 'live' | 'error'>('loading')
  const [error, setError] = useState<string | null>(null)
  const [expandedWallet, setExpandedWallet] = useState<string | null>(null)

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await fetch('/api/insider-watch/proven-wallets', { signal })
      const json = (await res.json()) as APIResponse<ProvenWalletsResponse>
      if (signal?.aborted) return
      if (!json.success || !json.data) {
        setStatus('error')
        setError(json.error || 'Failed to scan for insiders.')
        return
      }
      setData(json.data)
      setStatus('live')
      setError(null)
    } catch (err) {
      if (signal?.aborted) return
      setStatus('error')
      // Distinguish network/connectivity errors from other failures
      const msg = err instanceof Error ? err.message : 'Failed to scan for insiders.'
      if (msg.includes('fetch') || msg.includes('network') || msg.includes('ECONNREFUSED') || msg.includes('Failed to fetch')) {
        setError('Unable to reach Polymarket APIs — the upstream service may be down or your network connection is interrupted. Auto-retrying every 60s.')
      } else {
        setError(msg)
      }
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setStatus('loading')
    
    // Add a client-side timeout so the panel doesn't hang forever when upstream APIs are slow
    const fetchWithTimeout = (abortSignal: AbortSignal) => {
      const timeoutId = setTimeout(() => controller.abort(), 45_000)
      return load(abortSignal).finally(() => clearTimeout(timeoutId))
    }
    
    void fetchWithTimeout(controller.signal)
    const id = setInterval(() => void fetchWithTimeout(controller.signal), POLL_MS)
    return () => {
      controller.abort()
      clearInterval(id)
    }
  }, [load])

  const pnlColor = (v: number) => (v > 0 ? 'text-emerald-300' : v < 0 ? 'text-rose-300' : 'text-slate-300')
  const wallets = data?.wallets ?? []

  return (
    <section className="rounded-4xl border border-white/10 bg-white/5 p-5 shadow-2xl shadow-slate-950/20 backdrop-blur">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-white/10">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-xs uppercase tracking-[0.24em] text-slate-400">Insider P&L Tracker</span>
            <span className="inline-flex items-center rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-300">
              Curve Analysis
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Wallets identified by P&L curve shape — consistently rising profit, low drawdowns, high win rates.
          </p>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-slate-950/80 px-2.5 py-0.5 text-[11px] font-medium">
          {status === 'live' && (
            <>
              <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
              <span className="text-emerald-300">Live</span>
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

      {error && (
        <div className="mt-3 rounded-2xl border border-rose-500/20 bg-rose-500/10 px-4 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}

      {data && (
        <div className="mt-3 flex items-center gap-2 text-[11px] text-slate-500">
          <span>Scanned {data.totalScanned} top wallets</span>
          <span>·</span>
          <span>Identified <span className="text-emerald-300 font-semibold">{wallets.length}</span> insider{wallets.length === 1 ? '' : 's'}</span>
        </div>
      )}

      <div className="mt-4 space-y-3 max-h-150 overflow-y-auto pr-1">
        {status === 'loading' && !data ? (
          <div className="flex flex-col items-center justify-center rounded-3xl border border-dashed border-white/10 bg-slate-950/40 p-8 text-center text-sm text-slate-400">
            <div className="mb-2 h-6 w-6 animate-spin rounded-full border-2 border-sky-400/40 border-t-sky-400" />
            Scanning leaderboard for insider P&L curves…
          </div>
        ) : wallets.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-3xl border border-dashed border-white/10 bg-slate-950/40 p-8 text-center text-sm text-slate-400">
            {status === 'error' ? (
              <>
                <div className="mb-2 text-lg">⚠️</div>
                <div>Could not reach Polymarket APIs.</div>
                <div className="mt-1 text-xs text-slate-500">
                  The upstream service may be temporarily unavailable or your network connection may be interrupted. Auto-retrying every 60s.
                </div>
                <button
                  onClick={() => { setStatus('loading'); void load() }}
                  className="mt-3 rounded-xl border border-white/10 bg-white/5 px-4 py-1.5 text-xs font-semibold text-sky-300 hover:bg-white/10 transition cursor-pointer"
                >
                  Retry Now
                </button>
              </>
            ) : (
              <>
                <div>No insiders identified yet.</div>
                <div className="mt-1 text-xs text-slate-500">
                  The analyzer is scanning leaderboard wallets for insider-like P&L curves. This may take a moment on first load.
                </div>
              </>
            )}
          </div>
        ) : (
          wallets.map((w) => {
            const isExpanded = expandedWallet === w.wallet
            return (
              <div
                key={w.wallet}
                className="rounded-3xl border border-white/10 bg-slate-950/50 p-4 transition-all hover:border-white/20"
              >
                {/* Header row */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-3">
                    {w.profileImage && (
                      <img
                        src={w.profileImage}
                        alt=""
                        className="h-8 w-8 rounded-full border border-white/10 object-cover"
                      />
                    )}
                    <div>
                      <button
                        onClick={() => onTraderClick?.(w.wallet)}
                        className="text-sm font-semibold text-sky-400 hover:underline cursor-pointer"
                      >
                        {walletLabel(w)}
                      </button>
                      <div className="flex items-center gap-2 text-[10px] text-slate-500">
                        <span>Joined {w.joinedDaysAgo}d ago</span>
                        <span>·</span>
                        <span>{w.predictions} predictions</span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${gradeColor(w.insiderGrade)}`}>
                      {gradeLabel(w.insiderGrade)}
                    </span>
                    <div className="rounded-xl border border-sky-500/20 bg-sky-500/10 px-2.5 py-1 text-center">
                      <div className="text-[9px] uppercase tracking-wider text-sky-400/70">Score</div>
                      <div className="text-lg font-bold leading-tight text-sky-300">{w.insiderScore}</div>
                    </div>
                  </div>
                </div>

                {/* Stats row */}
                <div className="mt-3 grid grid-cols-3 sm:grid-cols-4 gap-2">
                  <div className="rounded-xl border border-white/10 bg-slate-950/60 p-2 text-center">
                    <div className="text-[10px] uppercase text-slate-400">PnL</div>
                    <div className={`mt-0.5 text-sm font-bold ${pnlColor(w.pnl)}`}>{formatCurrency(w.pnl)}</div>
                  </div>
                  <div className="rounded-xl border border-white/10 bg-slate-950/60 p-2 text-center">
                    <div className="text-[10px] uppercase text-slate-400">Win Rate</div>
                    <div className="mt-0.5 text-sm font-bold text-white">{formatPercent(w.winRate)}</div>
                  </div>
                  <div className="rounded-xl border border-white/10 bg-slate-950/60 p-2 text-center">
                    <div className="text-[10px] uppercase text-slate-400">Volume</div>
                    <div className="mt-0.5 text-sm font-bold text-white">{formatCurrency(w.volume)}</div>
                  </div>
                  <div className="hidden sm:block rounded-xl border border-white/10 bg-slate-950/60 p-2 text-center">
                    <div className="text-[10px] uppercase text-slate-400">PnL / Day</div>
                    <div className={`mt-0.5 text-sm font-bold ${pnlColor(w.pnl)}`}>
                      {w.joinedDaysAgo > 0 ? formatCurrency(w.pnl / w.joinedDaysAgo) : '—'}
                    </div>
                  </div>
                </div>

                {/* Reasons */}
                {w.reasons.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {w.reasons.slice(0, 3).map((reason, idx) => (
                      <span
                        key={idx}
                        className="rounded-lg border border-white/5 bg-white/5 px-2 py-0.5 text-[10px] text-slate-400"
                      >
                        {reason}
                      </span>
                    ))}
                  </div>
                )}

                {/* Expand/collapse positions */}
                <button
                  onClick={() => setExpandedWallet(isExpanded ? null : w.wallet)}
                  className="mt-3 flex w-full items-center justify-center gap-1 rounded-xl border border-white/5 bg-white/5 py-1.5 text-[11px] text-slate-400 hover:bg-white/10 hover:text-white transition-colors cursor-pointer"
                >
                  {isExpanded ? '▲ Hide positions' : `▼ Show ${w.livePositions.length} live position${w.livePositions.length === 1 ? '' : 's'}`}
                </button>

                {isExpanded && (
                  <div className="mt-2">
                    <div className="text-[10px] uppercase tracking-wider text-slate-400 mb-1.5">
                      Current live positions
                    </div>
                    {w.livePositionsError ? (
                      <div className="rounded-xl border border-amber-500/20 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-200">
                        Couldn&apos;t load live positions for this wallet right now.
                      </div>
                    ) : w.livePositions.length === 0 ? (
                      <div className="rounded-xl border border-white/10 bg-slate-950/60 px-3 py-2 text-[11px] text-slate-500">
                        No open positions currently.
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {w.livePositions.map((p, idx) => (
                          <div
                            key={`${w.wallet}-${idx}`}
                            className="flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-slate-950/60 px-3 py-1.5"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-xs font-medium text-white">{p.marketTitle}</div>
                              <div className="mt-0.5 text-[11px] text-slate-400">
                                {p.outcome} · avg {(p.avgPrice * 100).toFixed(1)}¢ → now {(p.curPrice * 100).toFixed(1)}¢
                              </div>
                            </div>
                            <div className="shrink-0 text-right">
                              <div className="text-xs font-semibold text-white">{formatCurrency(p.currentValue)}</div>
                              <div className={`text-[11px] ${pnlColor(p.cashPnl)}`}>
                                {p.cashPnl >= 0 ? '+' : ''}
                                {formatCurrency(p.cashPnl)}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>

      {data && (
        <p className="mt-3 text-[10px] leading-relaxed text-slate-500">{data.note}</p>
      )}
    </section>
  )
}

export default ProvenWinnersPanel
