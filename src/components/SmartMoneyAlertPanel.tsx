'use client'

import React, { useEffect, useState, useCallback } from 'react'

/* ─────────────────────────── types ───────────────────────────────────── */

interface SmartMoneyAlert {
  id: string
  timestamp: string
  walletName: string
  walletAddress: string
  market: string
  outcome: string
  side: 'BUY' | 'SELL'
  size: number
  price: number
  confidence: 'HIGH' | 'MEDIUM' | 'LOW'
  pnl?: number
  tags?: string[]
}

interface SmartMoneyAlertPanelProps {
  maxAlerts?: number
}

/* ──────────────────────────── helpers ────────────────────────────────── */

const CONFIDENCE_STYLES: Record<string, { badge: string; dot: string; ring: string }> = {
  HIGH: {
    badge: 'bg-amber-400/15 text-amber-300 border-amber-400/25',
    dot: 'bg-amber-400',
    ring: 'ring-amber-400/20',
  },
  MEDIUM: {
    badge: 'bg-sky-400/15 text-sky-300 border-sky-400/25',
    dot: 'bg-sky-400',
    ring: 'ring-sky-400/20',
  },
  LOW: {
    badge: 'bg-slate-400/15 text-slate-400 border-slate-500/25',
    dot: 'bg-slate-500',
    ring: 'ring-slate-500/20',
  },
}

function formatUSD(value: number): string {
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `$${(value / 1_000).toFixed(1)}K`
  return `$${value.toFixed(0)}`
}

function timeAgo(timestamp: string): string {
  const seconds = Math.floor((Date.now() - new Date(timestamp).getTime()) / 1000)
  if (seconds < 60) return `${seconds}s ago`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`
  return `${Math.floor(seconds / 86400)}d ago`
}

/* ──────────────────────────── component ──────────────────────────────── */

export default function SmartMoneyAlertPanel({ maxAlerts = 10 }: SmartMoneyAlertPanelProps) {
  const [alerts, setAlerts] = useState<SmartMoneyAlert[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState(false)
  const [walletCount, setWalletCount] = useState(0)
  const [lastUpdate, setLastUpdate] = useState<Date | null>(null)

  /* ── fetch alerts ── */
  const fetchAlerts = useCallback(async () => {
    try {
      const resp = await fetch(`/api/smart-money-alerts?limit=${maxAlerts}`)
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const data = await resp.json()
      setAlerts(data.alerts ?? [])
      setWalletCount(data.walletCount ?? 0)
      setLastUpdate(new Date())
      setError(null)
    } catch (err: any) {
      setError(err.message ?? 'Failed to fetch alerts')
    } finally {
      setLoading(false)
    }
  }, [maxAlerts])

  useEffect(() => {
    fetchAlerts()
    const iv = setInterval(fetchAlerts, 10_000)
    return () => clearInterval(iv)
  }, [fetchAlerts])

  const highCount = alerts.filter((a) => a.confidence === 'HIGH').length

  /* ── render ── */
  return (
    <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] overflow-hidden">
      {/* ████  HEADER  ████ */}
      <button
        onClick={() => setCollapsed((c) => !c)}
        className="w-full flex items-center justify-between px-4 py-3 hover:bg-white/[0.02] transition-colors"
      >
        <div className="flex items-center gap-2.5">
          <span className="text-base">🔥</span>
          <span className="text-xs font-bold text-white tracking-wide">Smart Money Alerts</span>
          {alerts.length > 0 && (
            <span className="px-2 py-0.5 rounded-full bg-amber-400/15 border border-amber-400/20 text-[10px] font-bold text-amber-300 font-mono">
              {alerts.length}
            </span>
          )}
          {highCount > 0 && (
            <span className="px-2 py-0.5 rounded-full bg-rose-500/15 border border-rose-400/20 text-[10px] font-bold text-rose-300">
              {highCount} HIGH
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {lastUpdate && (
            <span className="text-[9px] text-slate-600 font-mono">
              {lastUpdate.toLocaleTimeString()}
            </span>
          )}
          <svg
            className={`w-3.5 h-3.5 text-slate-500 transition-transform duration-200 ${collapsed ? '' : 'rotate-180'}`}
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </div>
      </button>

      {/* ████  BODY  ████ */}
      {!collapsed && (
        <div className="border-t border-white/[0.06]">
          {/* Loading */}
          {loading && alerts.length === 0 && (
            <div className="px-4 py-8 text-center">
              <div className="inline-flex items-center gap-2 text-xs text-slate-500">
                <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" />
                Scanning smart money wallets...
              </div>
            </div>
          )}

          {/* Error */}
          {error && alerts.length === 0 && (
            <div className="px-4 py-6 text-center">
              <div className="text-xs text-rose-400 mb-2">{error}</div>
              <button
                onClick={fetchAlerts}
                className="px-3 py-1 text-[10px] rounded-lg border border-rose-400/20 text-rose-300 hover:bg-rose-500/10 transition"
              >
                Retry
              </button>
            </div>
          )}

          {/* Empty state */}
          {!loading && !error && alerts.length === 0 && (
            <div className="px-4 py-8 text-center">
              <div className="text-slate-500 text-xs mb-1">
                Monitoring {walletCount || '—'} wallets...
              </div>
              <div className="text-[10px] text-slate-600">
                No new positions detected
              </div>
            </div>
          )}

          {/* Alert list */}
          {alerts.length > 0 && (
            <div className="max-h-[400px] overflow-y-auto scrollbar-thin scrollbar-track-transparent scrollbar-thumb-white/10">
              {alerts.map((alert, idx) => (
                <AlertRow key={alert.id ?? idx} alert={alert} isFirst={idx === 0} />
              ))}
            </div>
          )}

          {/* Footer */}
          {alerts.length > 0 && (
            <div className="border-t border-white/[0.06] px-4 py-2 flex items-center justify-between">
              <span className="text-[9px] text-slate-600">
                Tracking {walletCount || '—'} wallets · {alerts.length} alerts
              </span>
              <span className="text-[9px] text-slate-600 font-mono">
                Refresh 10s
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/* ──────────────────────── alert row ──────────────────────────────────── */

function AlertRow({ alert, isFirst }: { alert: SmartMoneyAlert; isFirst: boolean }) {
  const cs = CONFIDENCE_STYLES[alert.confidence] ?? CONFIDENCE_STYLES.LOW
  const isBuy = alert.side === 'BUY'

  return (
    <div
      className={`px-4 py-3 border-b border-white/[0.04] hover:bg-white/[0.02] transition-colors ${
        isFirst && alert.confidence === 'HIGH' ? 'bg-amber-400/[0.03]' : ''
      }`}
    >
      {/* Top row: wallet + time */}
      <div className="flex items-center justify-between mb-1.5">
        <div className="flex items-center gap-2">
          <span className={`w-1.5 h-1.5 rounded-full ${cs.dot} ${isFirst ? 'animate-pulse' : ''}`} />
          <span className="text-xs font-bold text-white truncate max-w-[160px]">
            {alert.walletName || truncateAddr(alert.walletAddress)}
          </span>
          {alert.tags?.map((tag) => (
            <span
              key={tag}
              className="text-[9px] px-1.5 py-0.5 rounded bg-violet-500/10 text-violet-300 border border-violet-400/15"
            >
              {tag}
            </span>
          ))}
        </div>
        <span className="text-[10px] text-slate-600 font-mono flex-shrink-0">
          {timeAgo(alert.timestamp)}
        </span>
      </div>

      {/* Middle row: market + outcome */}
      <div className="text-[11px] text-slate-400 mb-2 truncate">
        {alert.market}
      </div>

      {/* Bottom row: action details */}
      <div className="flex items-center gap-2 flex-wrap">
        {/* BUY / SELL badge */}
        <span
          className={`text-[10px] font-bold px-2 py-0.5 rounded border ${
            isBuy
              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-400/20'
              : 'bg-rose-500/15 text-rose-300 border-rose-400/20'
          }`}
        >
          {alert.side}
        </span>

        {/* Outcome */}
        <span className="text-[10px] text-white/70 font-semibold">
          {alert.outcome}
        </span>

        {/* Size */}
        <span className="text-[10px] font-mono font-bold text-sky-300">
          {formatUSD(alert.size)}
        </span>

        {/* Price */}
        <span className="text-[10px] font-mono text-slate-400">
          @ {alert.price.toFixed(2)}¢
        </span>

        {/* Confidence badge */}
        <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded border ${cs.badge} ml-auto`}>
          {alert.confidence}
        </span>

        {/* PnL if available */}
        {alert.pnl !== undefined && (
          <span
            className={`text-[10px] font-mono font-bold ${
              alert.pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            {alert.pnl >= 0 ? '+' : ''}{formatUSD(alert.pnl)}
          </span>
        )}
      </div>
    </div>
  )
}

function truncateAddr(addr: string): string {
  if (!addr || addr.length < 12) return addr || 'Unknown'
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`
}
