'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { APIResponse, LargeTrade, walletLabel } from '../types'
import { LARGE_VOLUME_SHARE_THRESHOLDS } from '../constants'
import { formatCurrency, formatDate, formatDaysAgo, formatNumber } from '../utils'

interface InsiderWatchPanelProps {
  onTraderClick?: (wallet: string) => void
}

type Window = '1d' | '1w' | '1m'

// Mirrors the TraderDetail payload from /api/insider-watch/trader-detail.
// Kept local so this client component never imports server-route code.
interface TraderWindowData {
  netPnl: number
  spark: number[]
}
interface TraderDetailData {
  wallet: string
  displayName?: string
  profileImage?: string
  joinedAt: number
  joinedDaysAgo: number
  predictions: number
  winRate: number
  volume: number
  pnl: number
  windows: Record<Window, TraderWindowData>
}

interface DetailState {
  loading: boolean
  error?: string
  data?: TraderDetailData
}

const PAGE_SIZE = 50
const BUFFER_CAP = 500

const shareLabel = (n: number) => (n >= 1000 ? `${n / 1000}K` : String(n))
const SHARE_OPTIONS = LARGE_VOLUME_SHARE_THRESHOLDS.map((v) => ({
  value: v,
  label: `${shareLabel(v)}+`,
  long: `${formatNumber(v)}+ shares`,
}))

const WINDOW_OPTIONS: { value: Window; label: string; long: string }[] = [
  { value: '1d', label: '1D', long: '1 day' },
  { value: '1w', label: '1W', long: '1 week' },
  { value: '1m', label: '1M', long: '1 month' },
]
const windowLong = (w: Window) => WINDOW_OPTIONS.find((o) => o.value === w)?.long ?? w

const rowKey = (t: LargeTrade) =>
  t.hashId || `${t.wallet}:${t.timestamp}:${t.sharesTraded}:${t.price}`

/** Compact inline sparkline of a wallet's cumulative-P&L graph. */
function MiniSpark({ values }: { values: number[] }) {
  const width = 160
  const height = 36
  if (!values || values.length < 2) return null
  let min = values[0]
  let max = values[0]
  for (const v of values) {
    if (v < min) min = v
    if (v > max) max = v
  }
  const range = max - min || 1
  const dx = width / (values.length - 1)
  const yFor = (v: number) => height - ((v - min) / range) * height
  const d = values.map((v, i) => `${i === 0 ? 'M' : 'L'}${(i * dx).toFixed(1)},${yFor(v).toFixed(2)}`).join(' ')
  const up = values[values.length - 1] >= values[0]
  const stroke = up ? '#34d399' : '#fb7185'
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      width="100%"
      height={height}
      className="block"
      role="img"
      aria-label="Profit and loss graph"
    >
      <path d={`${d} L${width},${height} L0,${height} Z`} fill={stroke} fillOpacity="0.12" stroke="none" />
      <path
        d={d}
        fill="none"
        stroke={stroke}
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  )
}

const pnlColor = (v: number) => (v > 0 ? 'text-emerald-300' : v < 0 ? 'text-rose-300' : 'text-slate-300')

export function InsiderWatchPanel({ onTraderClick }: InsiderWatchPanelProps) {
  const [trades, setTrades] = useState<LargeTrade[]>([])
  const [minShares, setMinShares] = useState<number>(SHARE_OPTIONS[0].value)
  const [status, setStatus] = useState<'connecting' | 'live' | 'error'>('connecting')
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [isPaused, setIsPaused] = useState(false)
  const [offset, setOffset] = useState(0)
  const [expandedKey, setExpandedKey] = useState<string | null>(null)
  const [details, setDetails] = useState<Record<string, DetailState>>({})
  const [detailWindow, setDetailWindow] = useState<Record<string, Window>>({})

  const isPausedRef = useRef(isPaused)
  const errorCountRef = useRef(0)

  useEffect(() => {
    isPausedRef.current = isPaused
  }, [isPaused])

  // Subscribe to the live large-trade SSE stream. Re-subscribes when the share
  // threshold changes (the effect dep), tearing down the old EventSource first.
  useEffect(() => {
    /* eslint-disable react-hooks/set-state-in-effect */
    setStatus('connecting')
    setErrorMessage(null)
    /* eslint-enable react-hooks/set-state-in-effect */

    const es = new EventSource(`/api/insider-watch/live?minShares=${minShares}`)

    es.onopen = () => {
      setStatus('live')
      setErrorMessage(null)
      errorCountRef.current = 0
    }

    es.onerror = () => {
      errorCountRef.current++
      if (errorCountRef.current >= 3) {
        setStatus('error')
        setErrorMessage(
          'Unable to reach Polymarket APIs — the upstream service may be down or your network connection is interrupted. The stream will auto-reconnect when connectivity is restored.',
        )
      }
    }

    es.addEventListener('trade', (event: MessageEvent) => {
      setStatus('live')
      setErrorMessage(null)
      errorCountRef.current = 0
      if (isPausedRef.current) return
      try {
        const trade: LargeTrade = JSON.parse(event.data)
        setTrades((prev) => {
          const key = rowKey(trade)
          if (prev.some((p) => rowKey(p) === key)) return prev
          return [trade, ...prev].slice(0, BUFFER_CAP)
        })
      } catch (err) {
        console.error('Error parsing live trade event:', err)
      }
    })

    return () => {
      es.close()
    }
  }, [minShares])

  // Defensive client-side re-filter: only ever show BUY fills at/above the
  // selected threshold, newest first (matches the buffer order). Sells are
  // hidden — in a prediction market a sell presupposes an earlier buy, so buys
  // are the true entry signal (the stream is already BUY-only server-side).
  const visible = useMemo(
    () => trades.filter((t) => t.sharesTraded >= minShares && t.side === 'BUY'),
    [trades, minShares],
  )
  const total = visible.length
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const pageTrades = visible.slice(offset, offset + PAGE_SIZE)
  const currentPage = Math.min(totalPages, Math.floor(offset / PAGE_SIZE) + 1)

  const changeThreshold = (value: number) => {
    if (value === minShares) return
    setMinShares(value)
    setTrades([])
    setOffset(0)
    setExpandedKey(null)
  }

  const clearFeed = () => {
    setTrades([])
    setOffset(0)
    setExpandedKey(null)
  }

  const fetchDetail = async (wallet: string) => {
    setDetails((prev) => ({ ...prev, [wallet]: { loading: true } }))
    try {
      const res = await fetch(`/api/insider-watch/trader-detail?wallet=${wallet}`)
      const json = (await res.json()) as APIResponse<TraderDetailData>
      if (json.success && json.data) {
        setDetails((prev) => ({ ...prev, [wallet]: { loading: false, data: json.data } }))
      } else {
        setDetails((prev) => ({ ...prev, [wallet]: { loading: false, error: json.error || 'Failed to load trader detail' } }))
      }
    } catch {
      setDetails((prev) => ({ ...prev, [wallet]: { loading: false, error: 'Failed to load trader detail' } }))
    }
  }

  const toggleExpand = (trade: LargeTrade) => {
    const key = rowKey(trade)
    setExpandedKey((prev) => (prev === key ? null : key))
    if (!details[trade.wallet]) void fetchDetail(trade.wallet)
  }

  return (
    <section className="rounded-4xl border border-white/10 bg-white/5 p-5 shadow-2xl shadow-slate-950/20 backdrop-blur">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-white/10">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-xs uppercase tracking-[0.24em] text-slate-400">Live Large-Volume Watch</span>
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
            Real-time feed of large <span className="font-semibold text-emerald-300">BUYs</span> on Polymarket —
            previous and live — filtered by share size. Sells are hidden: a sell presupposes an earlier buy, so buys
            are the entry signal. Expand any row for the trader&apos;s real join date, prediction count and
            P&amp;L graphs.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1.5 rounded-xl border border-white/10 bg-slate-950/60 px-2 py-1.5 text-xs text-slate-300">
            <span className="pl-1 pr-0.5 text-slate-400">Min shares:</span>
            {SHARE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                onClick={() => changeThreshold(opt.value)}
                title={opt.long}
                className={`rounded-lg px-2.5 py-1 font-semibold transition cursor-pointer ${
                  minShares === opt.value
                    ? 'bg-sky-500/20 text-sky-200 ring-1 ring-sky-500/40'
                    : 'text-slate-400 hover:bg-white/5 hover:text-white'
                }`}
              >
                {opt.label}
              </button>
            ))}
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
            onClick={clearFeed}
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

      {/* Stream summary + pagination */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs text-slate-400">
          {total > 0 ? (
            <>
              <span className="font-semibold text-white">{formatNumber(total)}</span> large buy{total === 1 ? '' : 's'}{' '}
              buffered · showing {offset + 1}–{Math.min(offset + PAGE_SIZE, total)}
            </>
          ) : (
            <>Watching for trades of {SHARE_OPTIONS.find((o) => o.value === minShares)?.long ?? `${formatNumber(minShares)}+ shares`}</>
          )}
        </div>
        {totalPages > 1 && (
          <div className="flex items-center gap-2 text-xs">
            <button
              onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}
              disabled={offset === 0}
              className="rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 font-semibold text-slate-300 enabled:hover:bg-white/10 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer"
            >
              ← Prev
            </button>
            <span className="text-slate-400">
              Page <span className="font-semibold text-white">{currentPage}</span> / {totalPages}
            </span>
            <button
              onClick={() => setOffset((o) => (o + PAGE_SIZE < total ? o + PAGE_SIZE : o))}
              disabled={offset + PAGE_SIZE >= total}
              className="rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 font-semibold text-slate-300 enabled:hover:bg-white/10 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer"
            >
              Next →
            </button>
          </div>
        )}
      </div>

      {/* Trade stream */}
      <div className="mt-3 space-y-2 max-h-150 overflow-y-auto pr-1">
        {pageTrades.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-3xl border border-dashed border-white/10 bg-slate-950/40 p-8 text-center text-sm text-slate-400">
            {status === 'error' ? (
              <>
                <div className="mb-2 text-lg">⚠️</div>
                <div>Unable to connect to the live trade stream.</div>
                <div className="mt-1 text-xs text-slate-500">
                  The Polymarket API may be temporarily down or your network connection is interrupted. The stream will
                  auto-reconnect when connectivity is restored.
                </div>
              </>
            ) : (
              <>
                <div className="h-8 w-8 rounded-full border border-sky-400/20 bg-sky-400/10 flex items-center justify-center text-sky-300 mb-2 animate-spin">
                  ⚡
                </div>
                <div>Watching Polymarket for large buys…</div>
                <div className="mt-1 text-xs text-slate-500">
                  {isPaused
                    ? 'Stream is currently paused.'
                    : `Only fills of ${SHARE_OPTIONS.find((o) => o.value === minShares)?.long ?? `${formatNumber(minShares)}+ shares`} are shown.`}
                </div>
              </>
            )}
          </div>
        ) : (
          pageTrades.map((trade) => {
            const key = rowKey(trade)
            const isExpanded = expandedKey === key
            const detail = details[trade.wallet]
            // Computed from the trade row alone and never overwritten by the detail
            // response. The old expression preferred `detail.displayName` the moment it
            // arrived, so expanding a row visibly renamed the wallet — the same trader
            // reading as two people depending on what had loaded.
            const name = walletLabel({ wallet: trade.wallet, pseudonym: trade.userUsername })
            // The profile can know a chosen name the tape did not carry. Shown as extra
            // information in the expanded panel, not as a replacement for the label.
            const profileName =
              detail?.data?.displayName && detail.data.displayName !== name
                ? detail.data.displayName
                : null
            const w = detailWindow[trade.wallet] ?? '1m'

            return (
              <div
                key={key}
                className="rounded-2xl border border-white/10 bg-slate-950/60 transition-colors hover:border-white/20"
              >
                {/* Compact row */}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5">
                  <span className="inline-flex items-center rounded-md bg-emerald-500/20 px-2 py-0.5 text-xs font-bold text-emerald-300">
                    {trade.side} {trade.outcome}
                  </span>
                  <span className="text-sm font-bold text-white">
                    {formatNumber(trade.sharesTraded, 0)} <span className="text-[11px] font-medium text-slate-400">sh</span>
                  </span>
                  <span className="text-xs text-slate-400">@ {(trade.price * 100).toFixed(1)}¢</span>
                  <span className="text-xs font-semibold text-slate-200">{formatCurrency(trade.totalCost)}</span>

                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-white">{trade.marketTitle || trade.conditionId}</div>
                    <div className="mt-0.5 flex items-center gap-2 text-xs text-slate-400">
                      <button
                        onClick={() => onTraderClick?.(trade.wallet)}
                        className="font-medium text-sky-400 hover:underline cursor-pointer"
                      >
                        {name}
                      </button>
                      <span>•</span>
                      <span>{new Date(trade.timestamp).toLocaleTimeString()}</span>
                    </div>
                  </div>

                  <button
                    onClick={() => toggleExpand(trade)}
                    className="shrink-0 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-[11px] font-semibold text-slate-300 hover:bg-white/10 hover:text-white transition cursor-pointer"
                  >
                    {isExpanded ? 'Hide ▲' : 'Trader ▼'}
                  </button>
                </div>

                {/* Lazy-loaded trader detail */}
                {isExpanded && (
                  <div className="border-t border-white/10 px-4 py-3">
                    {detail?.loading && (
                      <div className="flex items-center gap-2 py-4 text-xs text-slate-400">
                        <span className="h-4 w-4 animate-spin rounded-full border-2 border-sky-400/30 border-t-sky-400" />
                        Loading trader profile…
                      </div>
                    )}

                    {detail?.error && (
                      <div className="flex items-center justify-between gap-2 py-3 text-xs text-rose-300">
                        <span>{detail.error}</span>
                        <button
                          onClick={() => void fetchDetail(trade.wallet)}
                          className="rounded-lg border border-white/10 bg-white/5 px-2 py-1 font-semibold text-slate-200 hover:bg-white/10 cursor-pointer"
                        >
                          Retry
                        </button>
                      </div>
                    )}

                    {detail?.data && (
                      <div className="space-y-3">
                        {/* Wallet id */}
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            {detail.data.profileImage && (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img
                                src={detail.data.profileImage}
                                alt=""
                                className="h-7 w-7 rounded-full border border-white/10 object-cover"
                              />
                            )}
                            <div className="min-w-0">
                              <button
                                onClick={() => onTraderClick?.(trade.wallet)}
                                className="block truncate text-sm font-semibold text-sky-400 hover:underline cursor-pointer"
                              >
                                {name}
                              </button>
                              {profileName && (
                                <div className="truncate text-[10px] text-slate-400">
                                  profile name: {profileName}
                                </div>
                              )}
                              <span className="font-mono text-[10px] text-slate-500">{trade.wallet}</span>
                            </div>
                          </div>
                          <a
                            href={`https://polymarket.com/profile/${trade.wallet}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="shrink-0 text-[11px] font-medium text-sky-300/80 hover:text-sky-200"
                          >
                            Polymarket profile ↗
                          </a>
                        </div>

                        {/* Real stats */}
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                          <div className="rounded-xl border border-white/10 bg-white/5 p-2.5 text-center">
                            <div className="text-[10px] uppercase text-slate-400">Predictions</div>
                            <div className="mt-1 text-base font-bold text-white">{formatNumber(detail.data.predictions, 0)}</div>
                            <div className="text-[10px] text-slate-500">markets</div>
                          </div>
                          <div className="rounded-xl border border-white/10 bg-white/5 p-2.5 text-center">
                            <div className="text-[10px] uppercase text-slate-400">Joined</div>
                            <div className="mt-1 text-sm font-bold text-white">
                              {detail.data.joinedAt > 0 ? formatDate(detail.data.joinedAt) : '—'}
                            </div>
                            <div className="text-[10px] text-slate-500">
                              {detail.data.joinedAt > 0 ? formatDaysAgo(detail.data.joinedDaysAgo) : 'unknown'}
                            </div>
                          </div>
                          <div className="rounded-xl border border-white/10 bg-white/5 p-2.5 text-center">
                            <div className="text-[10px] uppercase text-slate-400">Volume</div>
                            <div className="mt-1 text-sm font-bold text-white">{formatCurrency(detail.data.volume)}</div>
                            <div className="text-[10px] text-slate-500">all-time</div>
                          </div>
                          <div className="rounded-xl border border-white/10 bg-white/5 p-2.5 text-center">
                            <div className="text-[10px] uppercase text-slate-400">Total P&amp;L</div>
                            <div className={`mt-1 text-sm font-bold ${pnlColor(detail.data.pnl)}`}>
                              {formatCurrency(detail.data.pnl)}
                            </div>
                            <div className="text-[10px] text-slate-500">all-time</div>
                          </div>
                        </div>

                        {/* Per-window P&L graph */}
                        <div className="rounded-2xl border border-white/10 bg-slate-950/60 p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[11px] uppercase tracking-wider text-slate-400">
                              Profit / loss graph · {windowLong(w)}
                            </span>
                            <div className="flex items-center gap-1">
                              {WINDOW_OPTIONS.map((opt) => (
                                <button
                                  key={opt.value}
                                  onClick={() => setDetailWindow((prev) => ({ ...prev, [trade.wallet]: opt.value }))}
                                  className={`rounded-md px-2 py-0.5 text-[11px] font-semibold transition cursor-pointer ${
                                    w === opt.value
                                      ? 'bg-emerald-500/20 text-emerald-200 ring-1 ring-emerald-500/40'
                                      : 'text-slate-400 hover:bg-white/5 hover:text-white'
                                  }`}
                                >
                                  {opt.label}
                                </button>
                              ))}
                            </div>
                          </div>
                          <div className="mt-2">
                            {detail.data.windows[w].spark.length >= 2 ? (
                              <MiniSpark values={detail.data.windows[w].spark} />
                            ) : (
                              <div className="py-3 text-center text-[11px] text-slate-500">
                                No P&amp;L history for this window.
                              </div>
                            )}
                          </div>
                          <div className="mt-1.5 flex items-center justify-between text-[11px]">
                            <span className="text-slate-400">net · {windowLong(w)}</span>
                            <span className={`font-semibold ${pnlColor(detail.data.windows[w].netPnl)}`}>
                              {formatCurrency(detail.data.windows[w].netPnl)}
                            </span>
                          </div>
                        </div>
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
