'use client'

import { useCallback, useEffect, useState } from 'react'

import { formatCurrency, formatNumber } from '../utils'

interface NewJoinerTrader {
  proxyWallet: string
  userUsername?: string
  userDisplayName?: string
  predictionsCount: number
  totalSharesBought: number
  redemptionsCount: number
  pnl: number
  joinedAt: number
  joinedDaysAgo: number
}

interface APIResponse<T> {
  success: boolean
  data: T
  error?: string
}

interface NewJoinersPayload {
  data: NewJoinerTrader[]
  total: number
  limit: number
}

function shortLabel(value: string): string {
  if (value.startsWith('0x') && value.length > 12) {
    return `${value.slice(0, 6)}...${value.slice(-4)}`
  }
  return value
}

function formatJoinDate(joinedAt: number, joinedDaysAgo: number): string {
  if (joinedAt > 0 && joinedAt < Date.now()) {
    const diffDays = Math.floor((Date.now() - joinedAt) / (24 * 60 * 60 * 1000))
    if (diffDays === 0) return 'Today'
    if (diffDays === 1) return 'Yesterday'
    if (diffDays < 7) return `${diffDays}d ago`
    return new Date(joinedAt).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
  }
  return `${joinedDaysAgo}d ago`
}

const LIMIT_OPTIONS = [50, 100, 200, 500]

interface NewJoinersScoutProps {
  onTraderClick: (wallet: string) => void
}

export function NewJoinersScout({ onTraderClick }: NewJoinersScoutProps) {
  const [traders, setTraders] = useState<NewJoinerTrader[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [limit, setLimit] = useState(50)
  const [maxPredictions, setMaxPredictions] = useState(5)
  const [maxRedemptions, setMaxRedemptions] = useState(0)
  const [timePeriod, setTimePeriod] = useState('7d')

  const fetchNewJoiners = useCallback(async () => {
    try {
      setLoading(true)
      const params = new URLSearchParams({
        limit: String(limit),
        maxPredictions: String(maxPredictions),
        maxRedemptions: String(maxRedemptions),
        timePeriod: timePeriod,
        category: 'OVERALL',
      })
      const response = await fetch(`/api/new-joiners?${params.toString()}`)
      const json = (await response.json()) as APIResponse<NewJoinersPayload>
      if (!json.success) throw new Error(json.error || 'Failed to fetch new joiners')
      setTraders(json.data.data)
      setError(null)
    } catch (fetchError) {
      setError(fetchError instanceof Error ? fetchError.message : 'Failed to fetch new joiners')
    } finally {
      setLoading(false)
    }
  }, [limit, maxPredictions, maxRedemptions, timePeriod])

  useEffect(() => {
    const t = window.setTimeout(() => void fetchNewJoiners(), 0)
    return () => window.clearTimeout(t)
  }, [fetchNewJoiners])

  return (
    <div className="rounded-4xl border border-white/10 bg-white/5 p-5 shadow-2xl shadow-slate-950/20 backdrop-blur">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="text-xs uppercase tracking-[0.24em] text-slate-400">New joiners - big buyers</div>
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] uppercase tracking-wider text-slate-500">Show</span>
            <select
              value={limit}
              onChange={(e) => setLimit(Number(e.target.value))}
              className="rounded-lg border border-white/10 bg-slate-950/60 px-1.5 py-0.5 text-xs font-semibold text-white outline-none focus:border-sky-400"
            >
              {LIMIT_OPTIONS.map((opt) => (
                <option key={opt} value={opt}>{opt}</option>
              ))}
            </select>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] uppercase tracking-wider text-slate-500">Max preds</span>
            <input
              type="number"
              min={0}
              value={maxPredictions}
              onChange={(e) => setMaxPredictions(Math.max(0, parseInt(e.target.value) || 0))}
              className="w-12 rounded-lg border border-white/10 bg-slate-950/60 px-1.5 py-0.5 text-center text-xs font-semibold text-white outline-none focus:border-sky-400"
            />
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] uppercase tracking-wider text-slate-500">Max redeems</span>
            <input
              type="number"
              min={0}
              value={maxRedemptions}
              onChange={(e) => setMaxRedemptions(Math.max(0, parseInt(e.target.value) || 0))}
              className="w-14 rounded-lg border border-white/10 bg-slate-950/60 px-1.5 py-0.5 text-center text-xs font-semibold text-white outline-none focus:border-sky-400"
            />
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] uppercase tracking-wider text-slate-500">Period</span>
            <select
              value={timePeriod}
              onChange={(e) => setTimePeriod(e.target.value)}
              className="rounded-lg border border-white/10 bg-slate-950/60 px-1.5 py-0.5 text-xs font-semibold text-white outline-none focus:border-sky-400"
            >
              <option value="7d">7d</option>
              <option value="14d">14d</option>
              <option value="30d">30d</option>
              <option value="60d">2mo</option>
              <option value="90d">3mo</option>
              <option value="180d">6mo</option>
              <option value="365d">1y</option>
              <option value="730d">2y</option>
            </select>
          </div>
        </div>
      </div>

      {error && (
        <div className="mt-3 rounded-2xl border border-rose-400/20 bg-rose-400/10 px-3 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}

      {loading ? (
        <div className="mt-4 text-sm text-slate-400">Loading...</div>
      ) : traders.length === 0 ? (
        <div className="mt-4 rounded-2xl border border-dashed border-white/15 bg-slate-950/40 p-6 text-sm text-slate-300">
          No wallets match these filters. Try raising max predictions or redemptions.
        </div>
      ) : (
        <div className="mt-4 space-y-3 max-h-[47vw] overflow-y-auto pr-1">
          {traders.map((trader, index) => (
            <div
              key={trader.proxyWallet}
              onClick={() => onTraderClick(trader.proxyWallet)}
              className="cursor-pointer rounded-2xl border border-white/10 bg-slate-950/60 p-4 transition hover:border-sky-400/40"
            >
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-slate-500">#{index + 1}</span>
                    <span className="truncate text-sm font-semibold text-white">
                      {shortLabel(trader.userDisplayName || trader.userUsername || trader.proxyWallet.slice(0, 8))}
                    </span>
                    <a
                      href={`https://polymarket.com/profile/${trader.proxyWallet}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => {
                                  return e.stopPropagation()
                              }}
                      className="text-[11px] text-sky-300 hover:text-sky-200"
                    >
                      view ↗
                    </a>
                  </div>
                  <div className="mt-1 truncate text-xs text-slate-400">
                    {formatJoinDate(trader.joinedAt, trader.joinedDaysAgo)} joined - {trader.predictionsCount} preds - {trader.redemptionsCount} redeems
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-sm font-semibold text-emerald-300">
                    {formatNumber(trader.totalSharesBought, 0)} shares
                  </div>
                  <div className="text-xs text-slate-400">{formatCurrency(trader.pnl)} PnL</div>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export default NewJoinersScout