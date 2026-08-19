'use client'

import React, { useCallback, useEffect, useState } from 'react'
import { OrderbookRouteResult } from '../../pages/api/orderbook'
import { APIResponse } from '../types'
import { formatNumber, formatCurrency } from '../utils'

interface OrderBookPanelProps {
  tokenId: string
  marketTitle?: string
}

function MetricCard({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'green' | 'red' | 'sky' | 'amber' | 'default' }) {
  const colors = {
    green: 'text-emerald-300',
    red: 'text-rose-300',
    sky: 'text-sky-300',
    amber: 'text-amber-300',
    default: 'text-white',
  }
  return (
    <div className="rounded-2xl border border-white/10 bg-slate-950/60 p-3">
      <div className="text-[10px] uppercase tracking-[0.22em] text-slate-400">{label}</div>
      <div className={`mt-1 text-sm font-semibold ${colors[tone || 'default']}`}>{value}</div>
      {sub && <div className="mt-0.5 text-[10px] text-slate-500">{sub}</div>}
    </div>
  )
}

function DepthBar({ side, levels }: { side: 'bid' | 'ask'; levels: { price: number; size: number }[] }) {
  if (levels.length === 0) return null
  const maxSize = Math.max(...levels.map(l => l.size))
  const isBid = side === 'bid'

  return (
    <div className="space-y-0.5">
      <div className="text-[10px] uppercase tracking-[0.22em] text-slate-400 mb-1.5">
        {isBid ? 'Bids' : 'Asks'}
      </div>
      {levels.slice(0, 10).map((level, i) => (
        <div key={`${side}-${i}`} className="flex items-center gap-2 text-xs">
          <span className={`w-14 text-right font-mono ${isBid ? 'text-emerald-300' : 'text-rose-300'}`}>
            {level.price.toFixed(3)}
          </span>
          <div className="flex-1 h-4 rounded-sm overflow-hidden bg-white/5">
            <div
              className={`h-full rounded-sm transition-all ${isBid ? 'bg-emerald-400/30' : 'bg-rose-400/30'}`}
              style={{ width: `${Math.max(2, (level.size / maxSize) * 100)}%` }}
            />
          </div>
          <span className="w-16 text-right font-mono text-slate-300">
            {formatNumber(level.size, 0)}
          </span>
        </div>
      ))}
    </div>
  )
}

/**
 * Cost to round-trip each size, in cents against fair value.
 *
 * Replaces four slippage percentages that reported the same number at every rung
 * whenever the book was worth less than the order — the level-walk consumed every
 * level for all four sizes, so all four printed the whole-book VWAP. A rung that
 * cannot fill now shows why instead of a number.
 */
function CostLadder({ a }: { a: OrderbookRouteResult }) {
  const cents = (v: number | null) => (v == null ? '—' : `${v.toFixed(2)}¢`)
  const tone = (v: number | null) =>
    v == null ? 'text-slate-600' : v > 4 ? 'text-rose-300' : v > 1.5 ? 'text-amber-300' : 'text-emerald-300'

  return (
    <div className="rounded-2xl border border-white/10 bg-slate-950/60 p-3">
      <div className="flex items-baseline gap-2">
        <div className="text-[10px] uppercase tracking-[0.22em] text-slate-400">Cost to trade</div>
        <div className="text-[10px] text-slate-500">cents vs fair value</div>
      </div>
      <div className="mt-2 grid grid-cols-[3rem_1fr_1fr_1fr] gap-x-2 text-[10px] uppercase tracking-wider text-slate-500">
        <span>Size</span>
        <span className="text-right text-emerald-400">Buy</span>
        <span className="text-right text-rose-400">Sell</span>
        <span className="text-right text-sky-400">Round trip</span>
      </div>
      {a.costLadder.map(r => (
        <div key={r.sizeUsd} className="border-t border-white/5 py-1.5">
          <div className="grid grid-cols-[3rem_1fr_1fr_1fr] gap-x-2 items-center font-mono text-xs">
            <span className="text-slate-200">{r.sizeUsd >= 1000 ? `$${r.sizeUsd / 1000}K` : `$${r.sizeUsd}`}</span>
            <span className={`text-right font-semibold ${tone(r.buyCostCents)}`}>{cents(r.buyCostCents)}</span>
            <span className={`text-right font-semibold ${tone(r.sellCostCents)}`}>{cents(r.sellCostCents)}</span>
            <span className={`text-right font-semibold ${tone(r.roundTripCents)}`}>{cents(r.roundTripCents)}</span>
          </div>
          {!r.tradeable && (
            <div className="mt-1 flex items-start gap-1.5 text-[10px] leading-snug text-amber-300/80">
              <span className="shrink-0">⚠</span>
              <span>{r.reason ?? 'not fillable'}</span>
            </div>
          )}
        </div>
      ))}
      <div className="mt-1.5 text-[10px] text-slate-500">
        {a.maxTradeableUsd > 0
          ? `Largest size this book round-trips in full: $${a.maxTradeableUsd.toLocaleString()}`
          : 'This book cannot round-trip even $100'}
      </div>
    </div>
  )
}

export function OrderBookPanel({ tokenId, marketTitle }: OrderBookPanelProps) {
  const [analytics, setAnalytics] = useState<OrderbookRouteResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const fetchAnalytics = useCallback(async () => {
    try {
      setLoading(true)
      const response = await fetch(`/api/orderbook?tokenId=${encodeURIComponent(tokenId)}`)
      const json = (await response.json()) as APIResponse<OrderbookRouteResult>

      if (!json.success) {
        throw new Error(json.error || 'Failed to fetch orderbook')
      }

      setAnalytics(json.data ?? null)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch orderbook')
    } finally {
      setLoading(false)
    }
  }, [tokenId])

  useEffect(() => {
    if (!tokenId) return
    const timeoutId = setTimeout(() => {
      void fetchAnalytics()
    }, 0)
    const interval = setInterval(() => void fetchAnalytics(), 30000) // refresh every 30s
    return () => {
      clearTimeout(timeoutId)
      clearInterval(interval)
    }
  }, [fetchAnalytics, tokenId])

  if (loading && !analytics) {
    return (
      <div className="rounded-3xl border border-white/10 bg-white/5 p-5 text-center text-sm text-slate-300 backdrop-blur">
        Loading orderbook analytics...
      </div>
    )
  }

  if (error && !analytics) {
    return (
      <div className="rounded-3xl border border-rose-400/20 bg-rose-400/10 p-4 text-sm text-rose-200">
        {error}
      </div>
    )
  }

  if (!analytics) return null

  const a = analytics

  return (
    <div className="rounded-3xl border border-white/10 bg-white/5 p-5 shadow-2xl shadow-slate-950/20 backdrop-blur space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <div className="text-xs uppercase tracking-[0.24em] text-slate-400">Orderbook analytics</div>
          {marketTitle && <div className="mt-1 text-sm font-semibold text-white line-clamp-1">{marketTitle}</div>}
        </div>
        <button
          type="button"
          onClick={() => void fetchAnalytics()}
          className="rounded-full border border-white/10 bg-white/5 px-3 py-1.5 text-xs text-slate-300 transition hover:bg-white/10"
        >
          Refresh
        </button>
      </div>

      {/* Core Spread Metrics */}
      <div className="grid gap-2 grid-cols-2 sm:grid-cols-4">
        <MetricCard label="Best Bid" value={a.bestBid.toFixed(4)} tone="green" />
        <MetricCard label="Best Ask" value={a.bestAsk.toFixed(4)} tone="red" />
        <MetricCard label="Spread" value={`${a.spread.toFixed(4)} (${a.spreadPercent.toFixed(2)}%)`} />
        <MetricCard label="Midpoint" value={a.midpoint.toFixed(4)} tone="sky" />
      </div>

      {/* Depth ladder — real levels, nearest price first */}
      <div className="grid gap-4 lg:grid-cols-2">
        <DepthBar side="bid" levels={a.book.bids} />
        <DepthBar side="ask" levels={a.book.asks} />
      </div>

      {/* Imbalance & Flow */}
      <div className="grid gap-2 grid-cols-2 sm:grid-cols-4">
        <MetricCard
          label="Bid/Ask Imbalance"
          value={`${(a.bidAskImbalance * 100).toFixed(1)}%`}
          tone={a.bidAskImbalance > 0 ? 'green' : 'red'}
        />
        <MetricCard
          label="Net Order Flow"
          value={formatCurrency(a.netOrderFlow)}
          tone={a.netOrderFlow > 0 ? 'green' : 'red'}
        />
        <MetricCard label="Buy Volume" value={formatCurrency(a.buyVolume)} tone="green" />
        <MetricCard label="Sell Volume" value={formatCurrency(a.sellVolume)} tone="red" />
      </div>

      {/* Depth, in dollars that are actually there */}
      <div className="grid gap-2 grid-cols-2 sm:grid-cols-4">
        <MetricCard
          label="Real Bid Depth"
          value={formatCurrency(a.realBidDepthUsd)}
          sub={`${a.bidLevels} levels`}
          tone="green"
        />
        <MetricCard
          label="Real Ask Depth"
          value={formatCurrency(a.realAskDepthUsd)}
          sub={`${a.askLevels} levels`}
          tone="red"
        />
        <MetricCard label="Total Bid Size" value={formatNumber(a.totalBidSize, 0)} sub="shares, all levels" />
        <MetricCard label="Total Ask Size" value={formatNumber(a.totalAskSize, 0)} sub="shares, all levels" />
      </div>

      <CostLadder a={a} />

      {/* Volatility & liquidity */}
      <div className="grid gap-2 grid-cols-2 sm:grid-cols-4">
        <MetricCard label="Realized Vol" value={`${a.realizedVolatility.toFixed(2)}%`} />
        <MetricCard label="Liq Stress" value={`${a.liquidityStressProxy.toFixed(2)}%`} />
        <MetricCard label="Vol Forecast" value={`${a.volatilityForecast.toFixed(2)}%`} />
        <MetricCard
          label="Liquidity Δ"
          value={`${a.liquidityChange >= 0 ? '+' : ''}${a.liquidityChange.toFixed(1)}%`}
          tone={a.liquidityChange > 0 ? 'green' : 'red'}
        />
      </div>

      {/* Trade Stats */}
      <div className="grid gap-2 grid-cols-1 sm:grid-cols-3">
        <MetricCard label="Trades" value={formatNumber(a.tradeCount, 0)} />
        <MetricCard label="Avg Trade Size" value={formatNumber(a.avgTradeSize, 1)} sub="shares" />
        <MetricCard
          label="Fills / last 60s"
          value={String(a.tradesLastMinute)}
          sub="trades printed, not orders placed"
          tone="sky"
        />
      </div>

      {/* Outlier-sized trades, or why there is no reading */}
      {a.whaleGateReason ? (
        <div className="rounded-2xl border border-white/10 bg-slate-950/60 p-3">
          <div className="text-[10px] uppercase tracking-[0.22em] text-slate-400 mb-1.5">Outlier trades</div>
          <div className="flex items-start gap-1.5 text-xs leading-relaxed text-amber-300/80">
            <span className="shrink-0">⚠</span>
            <span>{a.whaleGateReason}</span>
          </div>
        </div>
      ) : a.whaleOrders.length > 0 ? (
        <div>
          <div className="text-[10px] uppercase tracking-[0.22em] text-slate-400 mb-2">
            Outlier trades — {a.whaleActivity}% of volume over {a.whaleSampleSize} trades
          </div>
          <div className="space-y-1.5">
            {a.whaleOrders.slice(0, 5).map((whale, i) => (
              <div key={i} className="flex items-center justify-between gap-2 rounded-xl border border-amber-400/15 bg-amber-400/5 px-3 py-2 text-xs">
                <span className={`font-semibold ${whale.side === 'BUY' ? 'text-emerald-300' : 'text-rose-300'}`}>
                  {whale.side}
                </span>
                <span className="text-white font-mono">{formatNumber(whale.size, 0)} shares</span>
                <span className="text-slate-400">@ {whale.price.toFixed(3)}</span>
                <span className="text-amber-300 font-semibold font-mono">{whale.sizeVsMedian.toFixed(1)}× median</span>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="rounded-2xl border border-white/10 bg-slate-950/60 p-3 text-xs text-slate-500">
          No outlier-sized trades across {a.whaleSampleSize} trades.
        </div>
      )}
    </div>
  )
}

export default OrderBookPanel
