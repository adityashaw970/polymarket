'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

import { walletLabel } from '../types'
import type { APIResponse, BigHolder } from '../types'
import { BIG_HOLDER_DEFAULTS, BIG_HOLDER_SCAN_DEPTHS, BIG_HOLDER_VALUE_THRESHOLDS } from '../constants'
import { formatCurrency, formatDate, formatDaysAgo, formatNumber } from '../utils'

// ============================================================================
// BIG HOLDINGS PANEL
// ============================================================================
// Ranks wallets by the CURRENT VALUE of their position in an individual market
// (shares held × current outcome price), swept across the biggest markets by
// volume. Where the Live Large-Volume Watch only surfaces a wallet when a
// SINGLE fill clears the share threshold, this catches wallets that quietly
// accumulated a large position through many small buys.
//
// UX shell (status pill, scan-progress bar, sort, pagination, dual poll
// cadence) mirrors ProvenWinnersPanel; the row-expansion trader profile
// (lazy trader-detail fetch, per-window P&L sparkline) mirrors
// InsiderWatchPanel. All figures are real observed data — a wallet with no
// qualifying position simply isn't listed (honest empty state).

type Window = '1d' | '1w' | '1m'
type SortKey = 'value' | 'shares'

interface BigHoldersResponse {
  data: BigHolder[]
  total: number
  limit: number
  offset: number
  hasMore: boolean
  minValue: number
  scanTarget: number
  scannedCount: number
  candidatePool: number
  scanComplete: boolean
  matched: number
  computedAt: string
  note: string
}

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

interface BigHoldersPanelProps {
  onTraderClick?: (wallet: string) => void
}

const POLL_MS = 60_000 // when the scan is complete — the list is cached server-side
const SCANNING_POLL_MS = 8_000 // while the scan is still filling in, poll faster
const PAGE_SIZE = 50

const SORT_OPTIONS: { key: SortKey; label: string }[] = [
  { key: 'value', label: 'Position value' },
  { key: 'shares', label: 'Shares held' },
]

const WINDOW_OPTIONS: { value: Window; label: string; long: string }[] = [
  { value: '1d', label: '1D', long: '1 day' },
  { value: '1w', label: '1W', long: '1 week' },
  { value: '1m', label: '1M', long: '1 month' },
]
const windowLong = (w: Window) => WINDOW_OPTIONS.find((o) => o.value === w)?.long ?? w

const valueLabel = (n: number) => `$${(n / 1000).toLocaleString()}k`
// One row per wallet now (holdings are deduped/aggregated server-side), so the
// wallet address alone is a stable, unique key.
const holderKey = (h: BigHolder) => h.wallet
// The API already resolved this wallet's one label through `holderLabel`; this only
// covers the case where it carried none at all.
const rowLabel = (h: BigHolder) => walletLabel({ wallet: h.wallet, chosenName: h.displayName })
const pnlColor = (v: number) => (v > 0 ? 'text-emerald-300' : v < 0 ? 'text-rose-300' : 'text-slate-300')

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

export function BigHoldersPanel({ onTraderClick }: BigHoldersPanelProps) {
  const [data, setData] = useState<BigHoldersResponse | null>(null)
  const [status, setStatus] = useState<'loading' | 'live' | 'error'>('loading')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [expandedKey, setExpandedKey] = useState<string | null>(null)

  const [offset, setOffset] = useState(0)
  const [sortBy, setSortBy] = useState<SortKey>('value')
  const [minValue, setMinValue] = useState<number>(BIG_HOLDER_DEFAULTS.DEFAULT_MIN_VALUE)
  const [scan, setScan] = useState<number>(BIG_HOLDER_DEFAULTS.DEFAULT_SCAN)

  // Lazy per-wallet trader profiles (win rate / join / P&L graphs), keyed by
  // wallet so the same trader across two markets shares one fetch.
  const [details, setDetails] = useState<Record<string, DetailState>>({})
  const [detailWindow, setDetailWindow] = useState<Record<string, Window>>({})

  // Mirrors data.scanComplete so the polling loop can pick its cadence without
  // being re-created on every data change.
  const scanCompleteRef = useRef(true)

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      setBusy(true)
      const qs = new URLSearchParams({
        minValue: String(minValue),
        scan: String(scan),
        offset: String(offset),
        limit: String(PAGE_SIZE),
        sortBy,
      })
      const res = await fetch(`/api/insider-watch/big-holders?${qs.toString()}`, { signal })
      const json = (await res.json()) as APIResponse<BigHoldersResponse>
      if (signal?.aborted) return
      if (!json.success || !json.data) {
        setStatus('error')
        setError(json.error || 'Failed to scan market holdings.')
        return
      }
      setData(json.data)
      scanCompleteRef.current = json.data.scanComplete
      setStatus('live')
      setError(null)
    } catch (err) {
      if (signal?.aborted) return
      setStatus('error')
      const msg = err instanceof Error ? err.message : 'Failed to scan market holdings.'
      if (msg.includes('fetch') || msg.includes('network') || msg.includes('ECONNREFUSED') || msg.includes('Failed to fetch')) {
        setError('Unable to reach Polymarket APIs — the upstream service may be down or your network connection is interrupted. Auto-retrying.')
      } else {
        setError(msg)
      }
    } finally {
      if (!signal?.aborted) setBusy(false)
    }
  }, [offset, sortBy, minValue, scan])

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

  const holders = data?.data ?? []
  const total = data?.total ?? 0
  const canPrev = offset > 0
  const canNext = data?.hasMore ?? false
  const rangeStart = total === 0 ? 0 : offset + 1
  const rangeEnd = Math.min(offset + PAGE_SIZE, total)
  const scanning = data ? !data.scanComplete : status === 'loading'
  const scanPct = data && data.candidatePool > 0 ? Math.min(100, Math.round((data.scannedCount / data.candidatePool) * 100)) : 0

  // Changing the value threshold only re-filters server-side (the scan is
  // keyed by depth, not threshold), so keep the current list visible and just
  // refetch — no rescan, no loading flash.
  const changeMinValue = (n: number) => {
    if (n === minValue) return
    setMinValue(n)
    setOffset(0)
    setExpandedKey(null)
  }

  const changeSort = (key: SortKey) => {
    if (key === sortBy) return
    setSortBy(key)
    setOffset(0)
    setExpandedKey(null)
  }

  // Changing sweep depth targets a different market pool (different server
  // cache key that may need warming), so reset to the scanning state.
  const changeScan = (n: number) => {
    if (n === scan) return
    setScan(n)
    setOffset(0)
    setExpandedKey(null)
    setData(null)
    setStatus('loading')
    scanCompleteRef.current = false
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

  const toggleExpand = (h: BigHolder) => {
    const key = holderKey(h)
    setExpandedKey((prev) => (prev === key ? null : key))
    if (!details[h.wallet]) void fetchDetail(h.wallet)
  }

  return (
    <section className="rounded-4xl border border-white/10 bg-white/5 p-5 shadow-2xl shadow-slate-950/20 backdrop-blur">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-white/10">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-xs uppercase tracking-[0.24em] text-slate-400">Big Holdings Scanner</span>
            <span className="inline-flex items-center rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-sky-300">
              Position Value
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Every wallet whose <span className="text-slate-200">total current position value</span> across all markets — shares held × live outcome price — is at least{' '}
            <span className="font-semibold text-sky-300">{valueLabel(minValue)}</span>, swept across the top markets by volume. Each ID appears once, combining every market it holds. Catches big positions built from many small buys, not just single large fills. Expand any row for the per-market breakdown and the trader&apos;s real join date and P&amp;L graphs.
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

      {/* Value threshold + scan-depth controls */}
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex items-center gap-1.5">
          <span className="text-[10px] uppercase tracking-wider text-slate-500 mr-1">Min value</span>
          {BIG_HOLDER_VALUE_THRESHOLDS.map((n) => (
            <button
              key={n}
              onClick={() => changeMinValue(n)}
              className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition cursor-pointer ${
                minValue === n
                  ? 'border-sky-400/40 bg-sky-400/10 text-sky-200'
                  : 'border-white/10 bg-white/5 text-slate-400 hover:text-white'
              }`}
            >
              {valueLabel(n)}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-[10px] uppercase tracking-wider text-slate-500 mr-1">Scan</span>
          {BIG_HOLDER_SCAN_DEPTHS.map((n) => (
            <button
              key={n}
              onClick={() => changeScan(n)}
              className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition cursor-pointer ${
                scan === n
                  ? 'border-emerald-400/40 bg-emerald-400/10 text-emerald-200'
                  : 'border-white/10 bg-white/5 text-slate-400 hover:text-white'
              }`}
            >
              {n.toLocaleString()}
            </button>
          ))}
          <span className="text-[10px] text-slate-600">markets</span>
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
              {scanning ? 'Scanning' : 'Scanned'} top {data.scanTarget.toLocaleString()} markets by volume
            </span>
            <span>·</span>
            <span>read {data.scannedCount.toLocaleString()}/{data.candidatePool.toLocaleString()}</span>
            <span>·</span>
            <span><span className="text-sky-300 font-semibold">{data.matched.toLocaleString()}</span> wallets ≥ {valueLabel(minValue)}</span>
          </div>
          {scanning && (
            <div className="h-1 w-full overflow-hidden rounded-full bg-white/5">
              <div className="h-full rounded-full bg-sky-400/60 transition-all duration-500" style={{ width: `${scanPct}%` }} />
            </div>
          )}
        </div>
      )}

      <div className="mt-4 space-y-3">
        {status === 'loading' && !data ? (
          <div className="flex flex-col items-center justify-center rounded-3xl border border-dashed border-white/10 bg-slate-950/40 p-8 text-center text-sm text-slate-400">
            <div className="mb-2 h-6 w-6 animate-spin rounded-full border-2 border-sky-400/40 border-t-sky-400" />
            Reading real holder positions across the top {scan.toLocaleString()} markets by volume…
          </div>
        ) : holders.length === 0 ? (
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
                <div className="mb-2 h-6 w-6 animate-spin rounded-full border-2 border-sky-400/40 border-t-sky-400" />
                <div>Still scanning market holdings…</div>
                <div className="mt-1 text-xs text-slate-500">
                  Positions at or above {valueLabel(minValue)} appear here as each market&apos;s holders are read.
                </div>
              </>
            ) : (
              <>
                <div>No wallets at or above {valueLabel(minValue)} on this page.</div>
                <div className="mt-1 text-xs text-slate-500">
                  Try a lower value threshold or a larger scan depth.
                </div>
              </>
            )}
          </div>
        ) : (
          holders.map((h) => {
            const key = holderKey(h)
            const isExpanded = expandedKey === key
            const detail = details[h.wallet]
            // Fixed at scan time. Letting the detail response win here made a wallet
            // rename itself on expand — one holder reading as two people.
            const name = rowLabel(h)
            const profileName =
              detail?.data?.displayName && detail.data.displayName !== name
                ? detail.data.displayName
                : null
            const w = detailWindow[h.wallet] ?? '1m'
            const marketCount = h.marketCount ?? 1
            const multi = marketCount > 1

            return (
              <div
                key={key}
                className="rounded-3xl border border-white/10 bg-slate-950/50 p-4 transition-all hover:border-white/20"
              >
                {/* Header row */}
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex items-center rounded-md bg-sky-500/20 px-2 py-0.5 text-xs font-bold text-sky-300">
                        {h.outcome}
                      </span>
                      <span className="truncate text-sm font-medium text-white">{h.marketTitle || h.conditionId}</span>
                      {multi && (
                        <span className="inline-flex shrink-0 items-center rounded-md border border-amber-400/30 bg-amber-400/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200">
                          +{marketCount - 1} more market{marketCount - 1 === 1 ? '' : 's'}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-400">
                      <button
                        onClick={() => onTraderClick?.(h.wallet)}
                        className="font-medium text-sky-400 hover:underline cursor-pointer"
                      >
                        {name}
                      </button>
                      <a
                        href={`https://polymarket.com/profile/${h.wallet}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[11px] text-sky-300/70 hover:text-sky-200"
                      >
                        view ↗
                      </a>
                      {h.eventSlug && (
                        <>
                          <span>·</span>
                          <a
                            href={`https://polymarket.com/event/${h.eventSlug}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-[11px] text-slate-400 hover:text-slate-200"
                          >
                            market ↗
                          </a>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="shrink-0 text-right">
                    <div className="text-lg font-bold leading-tight text-white">{formatCurrency(h.value)}</div>
                    <div className="text-[11px] text-slate-400">
                      {multi
                        ? `total across ${marketCount} markets`
                        : `${formatNumber(h.shares, 0)} sh @ ${(h.price * 100).toFixed(1)}¢`}
                    </div>
                  </div>
                </div>

                <button
                  onClick={() => toggleExpand(h)}
                  className="mt-3 flex w-full items-center justify-center gap-1 rounded-xl border border-white/5 bg-white/5 py-1.5 text-[11px] text-slate-400 hover:bg-white/10 hover:text-white transition-colors cursor-pointer"
                >
                  {isExpanded ? '▲ Hide trader profile' : '▼ Trader profile'}
                </button>

                {/* Lazy-loaded trader detail */}
                {isExpanded && (
                  <div className="mt-3 border-t border-white/10 pt-3">
                    {/* Per-market breakdown — the wallet's holdings deduped into one
                        row are broken back out here so the total is fully traceable. */}
                    {multi && h.markets && (
                      <div className="mb-3 rounded-2xl border border-white/10 bg-slate-950/60 p-3">
                        <div className="mb-2 flex items-center justify-between">
                          <span className="text-[11px] uppercase tracking-wider text-slate-400">
                            Holdings by market · {marketCount}
                          </span>
                          <span className="text-[11px] font-semibold text-sky-300">{formatCurrency(h.value)} total</span>
                        </div>
                        <div className="space-y-1.5">
                          {h.markets.map((m) => (
                            <div key={m.conditionId} className="flex items-center justify-between gap-2 text-xs">
                              <div className="flex min-w-0 items-center gap-2">
                                <span className="inline-flex shrink-0 items-center rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-bold text-sky-300">
                                  {m.outcome}
                                </span>
                                {m.eventSlug ? (
                                  <a
                                    href={`https://polymarket.com/event/${m.eventSlug}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="truncate text-slate-300 hover:text-white hover:underline"
                                  >
                                    {m.marketTitle || m.conditionId}
                                  </a>
                                ) : (
                                  <span className="truncate text-slate-300">{m.marketTitle || m.conditionId}</span>
                                )}
                              </div>
                              <div className="shrink-0 text-right">
                                <span className="font-semibold text-white">{formatCurrency(m.value)}</span>
                                <span className="ml-2 text-[10px] text-slate-500">
                                  {formatNumber(m.shares, 0)} sh @ {(m.price * 100).toFixed(1)}¢
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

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
                          onClick={() => void fetchDetail(h.wallet)}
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
                                onClick={() => onTraderClick?.(h.wallet)}
                                className="block truncate text-sm font-semibold text-sky-400 hover:underline cursor-pointer"
                              >
                                {name}
                              </button>
                              {profileName && (
                                <div className="truncate text-[10px] text-slate-400">
                                  profile name: {profileName}
                                </div>
                              )}
                              <span className="font-mono text-[10px] text-slate-500">{h.wallet}</span>
                            </div>
                          </div>
                          <a
                            href={`https://polymarket.com/profile/${h.wallet}`}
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
                                  onClick={() => setDetailWindow((prev) => ({ ...prev, [h.wallet]: opt.value }))}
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

      {/* Pagination */}
      {data && total > 0 && (
        <div className="mt-4 flex items-center justify-between gap-3 border-t border-white/10 pt-3">
          <span className="text-[11px] text-slate-500">
            Showing <span className="text-slate-300 font-semibold">{rangeStart}–{rangeEnd}</span> of {total}
          </span>
          <div className="flex items-center gap-2">
            <button
              onClick={() => { setExpandedKey(null); setOffset(Math.max(0, offset - PAGE_SIZE)) }}
              disabled={!canPrev || busy}
              className="rounded-xl border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-semibold text-slate-300 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
            >
              ← Prev
            </button>
            <button
              onClick={() => { setExpandedKey(null); setOffset(offset + PAGE_SIZE) }}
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

export default BigHoldersPanel
