'use client'

import { useCallback, useEffect, useState } from 'react'

import type { APIResponse, ArbitrageOpportunity } from '../types'
import { formatCurrency, formatNumber, formatPercent } from '../utils'

interface ArbitrageResponse {
  opportunities: ArbitrageOpportunity[]
  scanned: number
  found: number
  minEdge: number
  computedAt: string
  note: string
}

const POLL_MS = 25_000

export function ArbitragePanel() {
  const [data, setData] = useState<ArbitrageResponse | null>(null)
  const [status, setStatus] = useState<'loading' | 'live' | 'error'>('loading')
  const [error, setError] = useState<string | null>(null)
  const [minEdge, setMinEdge] = useState(0.001)

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await fetch(`/api/arbitrage?minEdge=${minEdge}`, { signal })
        const json = (await res.json()) as APIResponse<ArbitrageResponse>
        if (signal?.aborted) return
        if (!json.success || !json.data) {
          setStatus('error')
          setError(json.error || 'Failed to scan order books.')
          return
        }
        setData(json.data)
        setStatus('live')
        setError(null)
      } catch (err) {
        if (signal?.aborted) return
        setStatus('error')
        setError(err instanceof Error ? err.message : 'Failed to scan order books.')
      }
    },
    [minEdge],
  )

  useEffect(() => {
    const controller = new AbortController()
    setStatus('loading')
    void load(controller.signal)
    const id = setInterval(() => void load(controller.signal), POLL_MS)
    return () => {
      controller.abort()
      clearInterval(id)
    }
  }, [load])

  const opportunities = data?.opportunities ?? []

  return (
    <section className="rounded-4xl border border-white/10 bg-white/5 p-5 shadow-2xl shadow-slate-950/20 backdrop-blur">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-white/10">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-xs uppercase tracking-[0.24em] text-slate-400">Risk-Free Arbitrage</span>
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
          <p className="mt-1 text-xs text-slate-400">
            Live order-book scan for YES + NO ask sums below $1.00 — buy the pair, redeem for $1 at resolution.
          </p>
        </div>

        <div className="flex items-center gap-2 rounded-xl border border-white/10 bg-slate-950/60 px-3 py-1.5 text-xs text-slate-300">
          <span>Min Edge:</span>
          <select
            value={minEdge}
            onChange={(e) => setMinEdge(Number(e.target.value))}
            className="bg-transparent font-semibold text-white outline-none cursor-pointer"
          >
            <option value={0.001} className="bg-slate-900">0.1¢ (Default)</option>
            <option value={0.002} className="bg-slate-900">0.2¢</option>
            <option value={0.005} className="bg-slate-900">0.5¢</option>
            <option value={0.01} className="bg-slate-900">1¢</option>
            <option value={0.02} className="bg-slate-900">2¢</option>
            <option value={0.05} className="bg-slate-900">5¢</option>
          </select>
        </div>
      </div>

      {error && (
        <div className="mt-3 rounded-2xl border border-rose-500/20 bg-rose-500/10 px-4 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}

      {data && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
          <span>
            Scanned {data.scanned} binary market{data.scanned === 1 ? '' : 's'} · found{' '}
            <span className={data.found > 0 ? 'text-emerald-300 font-semibold' : 'text-slate-400'}>{data.found}</span>{' '}
            lock-in{data.found === 1 ? '' : 's'}
          </span>
          <span>Gross of gas + fees · you place the orders</span>
        </div>
      )}

      <div className="mt-4 space-y-3 max-h-125 overflow-y-auto pr-1">
        {status === 'loading' && !data ? (
          <div className="flex items-center justify-center rounded-3xl border border-dashed border-white/10 bg-slate-950/40 p-8 text-sm text-slate-400">
            Scanning top market order books for mispricings…
          </div>
        ) : opportunities.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-3xl border border-dashed border-white/10 bg-slate-950/40 p-8 text-center text-sm text-slate-400">
            <div>No risk-free lock-ins right now.</div>
            <div className="mt-1 text-xs text-slate-500">
              Every scanned market currently prices YES + NO at ≥ $1.00. This is the normal, efficient state — check back as books move.
            </div>
          </div>
        ) : (
          opportunities.map((opp) => (
            <div
              key={opp.conditionId}
              className="rounded-3xl border border-emerald-500/20 bg-linear-to-r from-emerald-500/10 via-emerald-500/5 to-transparent p-4 transition-all hover:border-emerald-500/40"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <h4 className="text-sm font-semibold text-white line-clamp-2">{opp.title || opp.question}</h4>
                  <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px]">
                    <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/20 bg-emerald-500/10 px-2 py-0.5 text-emerald-300">
                      {opp.yes.outcome} ask {(opp.yes.bestAsk * 100).toFixed(1)}¢
                    </span>
                    <span className="text-slate-500">+</span>
                    <span className="inline-flex items-center gap-1 rounded-md border border-sky-500/20 bg-sky-500/10 px-2 py-0.5 text-sky-300">
                      {opp.no.outcome} ask {(opp.no.bestAsk * 100).toFixed(1)}¢
                    </span>
                    <span className="text-slate-500">=</span>
                    <span className="font-semibold text-white">{(opp.bestPairCost * 100).toFixed(1)}¢ per pair</span>
                  </div>
                </div>

                <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-center">
                  <div className="text-[10px] uppercase tracking-wider text-emerald-400/80">Profit / $100</div>
                  <div className="text-lg font-bold leading-tight text-emerald-300">
                    {formatCurrency(opp.profitPer100)}
                  </div>
                </div>
              </div>

              <div className="mt-3 grid grid-cols-2 sm:grid-cols-4 gap-2">
                <div className="rounded-xl border border-white/10 bg-slate-950/60 p-2 text-center">
                  <div className="text-[10px] uppercase text-slate-400">Edge / pair</div>
                  <div className="mt-0.5 text-sm font-bold text-white">{formatPercent(opp.edge, 1)}</div>
                </div>
                <div className="rounded-xl border border-white/10 bg-slate-950/60 p-2 text-center">
                  <div className="text-[10px] uppercase text-slate-400">Max Pairs</div>
                  <div className="mt-0.5 text-sm font-bold text-white">{formatNumber(opp.maxPairs, 0)}</div>
                </div>
                <div className="rounded-xl border border-white/10 bg-slate-950/60 p-2 text-center">
                  <div className="text-[10px] uppercase text-slate-400">Capital</div>
                  <div className="mt-0.5 text-sm font-bold text-white">{formatCurrency(opp.capitalToCapture)}</div>
                </div>
                <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-2 text-center">
                  <div className="text-[10px] uppercase text-emerald-400/80">Max Lock-In</div>
                  <div className="mt-0.5 text-sm font-bold text-emerald-300">{formatCurrency(opp.maxProfit)}</div>
                </div>
              </div>

              <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-slate-500">
                <span>
                  Best-ask depth: {formatNumber(opp.yes.bestAskSize, 0)} / {formatNumber(opp.no.bestAskSize, 0)} shares
                </span>
                {opp.slug && (
                  <a
                    href={`https://polymarket.com/event/${opp.slug}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-medium text-sky-400 hover:underline"
                  >
                    Open on Polymarket ↗
                  </a>
                )}
              </div>
            </div>
          ))
        )}
      </div>
    </section>
  )
}

export default ArbitragePanel
