'use client'

import React, { useId, useMemo, useState } from 'react'

export interface OrderbookLevel {
  price: number
  size: number
}

export interface RecentTradeMarker {
  price: number
  size: number
  side: 'BUY' | 'SELL'
  timestamp: number
}

export interface WhaleOrderMarker {
  price: number
  size: number
  side: 'BUY' | 'SELL'
  modifiedZ: number
}

export interface TeamPressureInfo {
  tokenId: string
  outcomeName: string
  imbalance: number
  totalBidSize: number
  totalAskSize: number
  isSelected?: boolean
}

export interface OrderbookGraphProps {
  bids: OrderbookLevel[]
  asks: OrderbookLevel[]
  midpoint: number
  bestBid: number
  bestAsk: number
  spread: number
  imbalance: number
  recentTrades?: RecentTradeMarker[]
  edgeDirection?: 'BUY' | 'SELL' | 'FLAT'
  edgeConviction?: number
  whaleOrders?: WhaleOrderMarker[]
  compact?: boolean
  /** Selected outcome tokenId so Candles & Depth can pull live /api/price-history bars */
  tokenId?: string
  /** Active outcome / team name */
  outcomeName?: string
  /** Live buy/sell pressure imbalance metrics for all teams/outcomes in the market */
  teamPressures?: TeamPressureInfo[]
  /** Optional click handler when user clicks a team's pressure gauge to inspect that book */
  onSelectOutcome?: (tokenId: string) => void
}

type ViewMode = 'depth' | 'candles'
export type CandleTimeframe = '15s' | '1m' | '5m'

export interface DepthCandle {
  ts: number
  open: number
  high: number
  low: number
  close: number
  buyVolUsd: number
  sellVolUsd: number
  tradeCount: number
}

export interface DepthWallLevel {
  side: 'ask' | 'bid'
  price: number
  size: number
  cum: number
  notionalUsd: number
  isBest: boolean
  intensity: number
  hasWhale: boolean
}

export interface CandleDepthWallModel {
  asks: DepthWallLevel[]
  bids: DepthWallLevel[]
  maxLevelSize: number
  effectiveBestBid: number
  effectiveBestAsk: number
  effectiveMidpoint: number
  effectiveSpread: number
}

interface CumulativeLevel {
  price: number
  size: number
  cum: number
}

interface DepthGeometry {
  bidLevels: CumulativeLevel[]
  askLevels: CumulativeLevel[]
  minPrice: number
  maxPrice: number
  maxCum: number
  effectiveBestBid: number
  effectiveBestAsk: number
  effectiveMidpoint: number
  effectiveSpread: number
  totalBidSize: number
  totalAskSize: number
}

// ── Formatting & math helpers ─────────────────────────────────────────────────

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

function fmtPrice(p: number): string {
  if (!Number.isFinite(p)) return '—'
  if (p >= 100) return p.toFixed(2)
  if (p >= 10) return p.toFixed(3)
  return p.toFixed(p < 0.01 && p > 0 ? 4 : 3)
}

function fmtSpread(s: number, mid: number): string {
  if (!Number.isFinite(s) || s < 0) return '—'
  const cents = s * 100
  const bps = mid > 0 ? (s / mid) * 10_000 : 0
  if (s <= 1) {
    return `${cents.toFixed(2)}¢ (${bps.toFixed(0)} bps)`
  }
  return `${s.toFixed(3)} (${bps.toFixed(0)} bps)`
}

function fmtSize(n: number): string {
  if (!Number.isFinite(n)) return '—'
  const abs = Math.abs(n)
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  if (abs >= 100) return n.toFixed(0)
  return n.toFixed(1).replace(/\.0$/, '')
}

function sanitizeLevels(levels: OrderbookLevel[], order: 'desc' | 'asc'): OrderbookLevel[] {
  const cleaned = levels.filter(
    (l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.price > 0 && l.size > 0
  )
  // Merge duplicate price levels so stepped curves and ladder rows stay monotonic
  const byPrice = new Map<number, number>()
  for (const l of cleaned) {
    byPrice.set(l.price, (byPrice.get(l.price) ?? 0) + l.size)
  }
  const merged: OrderbookLevel[] = Array.from(byPrice, ([price, size]) => ({ price, size }))
  merged.sort((a, b) => (order === 'desc' ? b.price - a.price : a.price - b.price))
  return merged
}

function accumulateLevels(levels: OrderbookLevel[]): CumulativeLevel[] {
  let cum = 0
  return levels.map((l) => {
    cum += l.size
    return { price: l.price, size: l.size, cum }
  })
}

export function buildDepthModel(
  bids: OrderbookLevel[],
  asks: OrderbookLevel[],
  midpoint: number,
  bestBid: number,
  bestAsk: number,
  spread: number
): DepthGeometry {
  const sortedBids = sanitizeLevels(bids, 'desc')
  const sortedAsks = sanitizeLevels(asks, 'asc')

  const bidLevels = accumulateLevels(sortedBids)
  const askLevels = accumulateLevels(sortedAsks)

  const effectiveBestBid =
    Number.isFinite(bestBid) && bestBid > 0 ? bestBid : (bidLevels[0]?.price ?? midpoint ?? 0.5)
  const effectiveBestAsk =
    Number.isFinite(bestAsk) && bestAsk > 0 ? bestAsk : (askLevels[0]?.price ?? midpoint ?? 0.5)
  const effectiveMidpoint =
    Number.isFinite(midpoint) && midpoint > 0
      ? midpoint
      : (effectiveBestBid + effectiveBestAsk) / 2
  const effectiveSpread =
    Number.isFinite(spread) && spread >= 0
      ? spread
      : Math.max(0, effectiveBestAsk - effectiveBestBid)

  const minBidPrice = bidLevels.length > 0 ? bidLevels[bidLevels.length - 1].price : effectiveBestBid
  const maxAskPrice = askLevels.length > 0 ? askLevels[askLevels.length - 1].price : effectiveBestAsk

  let minPrice = Math.min(minBidPrice, effectiveBestBid, effectiveMidpoint)
  let maxPrice = Math.max(maxAskPrice, effectiveBestAsk, effectiveMidpoint)

  const rawSpan = maxPrice - minPrice
  if (rawSpan <= 0) {
    const pad = Math.max(effectiveMidpoint * 0.05, 0.01)
    minPrice = Math.max(0, effectiveMidpoint - pad)
    maxPrice = effectiveMidpoint + pad
  } else {
    const pad = rawSpan * 0.04
    minPrice = Math.max(0, minPrice - pad)
    maxPrice = maxPrice + pad
  }

  const totalBidSize = bidLevels.length > 0 ? bidLevels[bidLevels.length - 1].cum : 0
  const totalAskSize = askLevels.length > 0 ? askLevels[askLevels.length - 1].cum : 0
  const maxCum = Math.max(totalBidSize, totalAskSize, 1) * 1.14

  return {
    bidLevels,
    askLevels,
    minPrice,
    maxPrice,
    maxCum,
    effectiveBestBid,
    effectiveBestAsk,
    effectiveMidpoint,
    effectiveSpread,
    totalBidSize,
    totalAskSize,
  }
}

export function buildDepthCandles(
  historyPoints: Array<{ t: number; p: number }>,
  trades: RecentTradeMarker[],
  liveMidpoint: number,
  bucketMs = 60_000,
  maxCandles = 42,
  nowMs = Date.now(),
): DepthCandle[] {
  const step = Math.max(1_000, bucketMs)
  const normTs = (raw: number) => (raw < 1e12 ? raw * 1000 : raw)

  interface BucketAcc {
    ts: number
    open: number
    high: number
    low: number
    close: number
    firstTs: number
    lastTs: number
    buyVolUsd: number
    sellVolUsd: number
    tradeCount: number
    samples: number
  }

  const map = new Map<number, BucketAcc>()

  const pushTick = (tsRaw: number, price: number, usd = 0, side?: 'BUY' | 'SELL', count = 0) => {
    if (!Number.isFinite(tsRaw) || !Number.isFinite(price) || price <= 0 || price > 1.0001) return
    const ts = normTs(tsRaw)
    const bucketTs = Math.floor(ts / step) * step
    const prev = map.get(bucketTs)
    if (!prev) {
      map.set(bucketTs, {
        ts: bucketTs,
        open: price,
        high: price,
        low: price,
        close: price,
        firstTs: ts,
        lastTs: ts,
        buyVolUsd: side === 'BUY' ? usd : 0,
        sellVolUsd: side === 'SELL' ? usd : 0,
        tradeCount: count,
        samples: 1,
      })
      return
    }
    if (ts < prev.firstTs) {
      prev.firstTs = ts
      prev.open = price
    }
    if (ts >= prev.lastTs) {
      prev.lastTs = ts
      prev.close = price
    }
    if (price > prev.high) prev.high = price
    if (price < prev.low) prev.low = price
    if (side === 'BUY') prev.buyVolUsd += usd
    if (side === 'SELL') prev.sellVolUsd += usd
    prev.tradeCount += count
    prev.samples += 1
  }

  for (const pt of historyPoints) {
    pushTick(pt.t, pt.p)
  }
  for (const tr of trades) {
    const usd = Number.isFinite(tr.size) && tr.size > 0 ? tr.price * tr.size : 0
    pushTick(tr.timestamp, tr.price, usd, tr.side, 1)
  }

  // Anchor/update live rightmost bar with the real-time orderbook midpoint
  if (Number.isFinite(liveMidpoint) && liveMidpoint > 0 && liveMidpoint <= 1) {
    const currentBucketTs = Math.floor(nowMs / step) * step
    const sortedExisting = Array.from(map.keys()).sort((a, b) => a - b)
    const latestTs = sortedExisting[sortedExisting.length - 1]
    if (latestTs === currentBucketTs) {
      pushTick(nowMs, liveMidpoint)
    } else if (sortedExisting.length === 0 || currentBucketTs > latestTs) {
      pushTick(currentBucketTs, liveMidpoint)
    }
  }

  const ordered = Array.from(map.values()).sort((a, b) => a.ts - b.ts)
  const sliced = ordered.length > maxCandles ? ordered.slice(-maxCandles) : ordered

  // Connect sparse 1-sample history buckets cleanly using prior candle close
  // so probability moves form readable OHLC bodies while multi-tick buckets retain exact intraday O/H/L/C.
  let prevClose: number | null = ordered.length > sliced.length
    ? ordered[ordered.length - sliced.length - 1].close
    : null

  return sliced.map((b) => {
    const open = b.samples <= 1 && prevClose != null ? prevClose : b.open
    const high = Math.max(b.high, open, b.close)
    const low = Math.min(b.low, open, b.close)
    prevClose = b.close
    return {
      ts: b.ts,
      open,
      high,
      low,
      close: b.close,
      buyVolUsd: b.buyVolUsd,
      sellVolUsd: b.sellVolUsd,
      tradeCount: b.tradeCount,
    }
  })
}

export function buildCandleDepthWalls(
  bids: OrderbookLevel[],
  asks: OrderbookLevel[],
  midpoint: number,
  bestBid: number,
  bestAsk: number,
  spread: number,
  whaleOrders: WhaleOrderMarker[] = [],
  maxLevelsPerSide = 24,
): CandleDepthWallModel {
  const topBidsRaw = sanitizeLevels(bids, 'desc').slice(0, maxLevelsPerSide)
  const topAsksRaw = sanitizeLevels(asks, 'asc').slice(0, maxLevelsPerSide)

  const effectiveBestBid =
    Number.isFinite(bestBid) && bestBid > 0 ? bestBid : (topBidsRaw[0]?.price ?? midpoint ?? 0.5)
  const effectiveBestAsk =
    Number.isFinite(bestAsk) && bestAsk > 0 ? bestAsk : (topAsksRaw[0]?.price ?? midpoint ?? 0.5)
  const effectiveMidpoint =
    Number.isFinite(midpoint) && midpoint > 0
      ? midpoint
      : (effectiveBestBid + effectiveBestAsk) / 2
  const effectiveSpread =
    Number.isFinite(spread) && spread >= 0
      ? spread
      : Math.max(0, effectiveBestAsk - effectiveBestBid)

  const bidCum = accumulateLevels(topBidsRaw)
  const askCum = accumulateLevels(topAsksRaw)

  const maxLevelSize = Math.max(
    ...topBidsRaw.map((b) => b.size),
    ...topAsksRaw.map((a) => a.size),
    1,
  )

  const hasWhaleAt = (price: number, side: 'BUY' | 'SELL') => {
    const tol = Math.max(effectiveSpread * 0.25, 0.0005)
    return whaleOrders.some((w) => w.side === side && Math.abs(w.price - price) <= tol)
  }

  const askRows: DepthWallLevel[] = askCum.map((lvl, idx) => ({
    side: 'ask',
    price: lvl.price,
    size: lvl.size,
    cum: lvl.cum,
    notionalUsd: lvl.price * lvl.size,
    isBest: idx === 0 || Math.abs(lvl.price - effectiveBestAsk) < 1e-9,
    intensity: lvl.size / maxLevelSize,
    hasWhale: hasWhaleAt(lvl.price, 'SELL'),
  }))

  const bidRows: DepthWallLevel[] = bidCum.map((lvl, idx) => ({
    side: 'bid',
    price: lvl.price,
    size: lvl.size,
    cum: lvl.cum,
    notionalUsd: lvl.price * lvl.size,
    isBest: idx === 0 || Math.abs(lvl.price - effectiveBestBid) < 1e-9,
    intensity: lvl.size / maxLevelSize,
    hasWhale: hasWhaleAt(lvl.price, 'BUY'),
  }))

  return {
    asks: askRows,
    bids: bidRows,
    maxLevelSize,
    effectiveBestBid,
    effectiveBestAsk,
    effectiveMidpoint,
    effectiveSpread,
  }
}

function buildSteppedPaths(
  levels: CumulativeLevel[],
  xOf: (p: number) => number,
  yOf: (c: number) => number,
  baselineY: number,
  edgeX: number,
  direction: 'left' | 'right'
): { linePath: string; areaPath: string } {
  if (levels.length === 0) return { linePath: '', areaPath: '' }

  const firstX = xOf(levels[0].price)
  const parts: string[] = [`M ${firstX.toFixed(2)} ${baselineY.toFixed(2)}`]
  parts.push(`L ${firstX.toFixed(2)} ${yOf(levels[0].cum).toFixed(2)}`)

  for (let i = 1; i < levels.length; i++) {
    const px = xOf(levels[i].price)
    const prevY = yOf(levels[i - 1].cum)
    const currY = yOf(levels[i].cum)
    parts.push(`L ${px.toFixed(2)} ${prevY.toFixed(2)}`)
    parts.push(`L ${px.toFixed(2)} ${currY.toFixed(2)}`)
  }

  const lastX = xOf(levels[levels.length - 1].price)
  const lastY = yOf(levels[levels.length - 1].cum)
  const shouldExtend = direction === 'left' ? lastX > edgeX : lastX < edgeX
  const finalX = shouldExtend ? edgeX : lastX
  if (shouldExtend) {
    parts.push(`L ${edgeX.toFixed(2)} ${lastY.toFixed(2)}`)
  }

  const linePath = parts.join(' ')
  const areaPath = `${linePath} L ${finalX.toFixed(2)} ${baselineY.toFixed(2)} Z`
  return { linePath, areaPath }
}

function cumDepthAtPrice(
  price: number,
  side: 'BUY' | 'SELL',
  bidLevels: CumulativeLevel[],
  askLevels: CumulativeLevel[]
): number {
  if (side === 'BUY') {
    if (bidLevels.length === 0) return 0
    if (price > bidLevels[0].price) return 0
    let matched = bidLevels[0].cum
    for (const lvl of bidLevels) {
      if (lvl.price >= price) matched = lvl.cum
      else break
    }
    return matched
  }
  if (askLevels.length === 0) return 0
  if (price < askLevels[0].price) return 0
  let matched = askLevels[0].cum
  for (const lvl of askLevels) {
    if (lvl.price <= price) matched = lvl.cum
    else break
  }
  return matched
}

// ── Arc SVG geometry for Pressure Gauge ───────────────────────────────────────

export function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  }
}

export function describeArc(cx: number, cy: number, r: number, startAngle: number, endAngle: number): string {
  const sweep = endAngle - startAngle
  if (sweep <= 0.01) return ''
  const clampedSweep = Math.min(sweep, 359.99)
  const start = polarToCartesian(cx, cy, r, startAngle)
  const end = polarToCartesian(cx, cy, r, startAngle + clampedSweep)
  const largeArcFlag = clampedSweep > 180 ? 1 : 0
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArcFlag} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`
}

// ── Sub-components ────────────────────────────────────────────────────────────

function EdgeDirectionBadge({
  direction,
  conviction,
  compact,
}: {
  direction?: 'BUY' | 'SELL' | 'FLAT'
  conviction?: number
  compact?: boolean
}) {
  if (!direction) return null

  const isBuy = direction === 'BUY'
  const isSell = direction === 'SELL'
  const arrow = isBuy ? '▲' : isSell ? '▼' : '■'
  const arrowTone = isBuy ? 'text-emerald-400' : isSell ? 'text-rose-400' : 'text-slate-400'

  return (
    <div
      className={`inline-flex items-center gap-1.5 rounded-full border border-sky-400/25 bg-sky-500/10 ${
        compact ? 'px-2 py-0.5 text-[10px]' : 'px-2.5 py-1 text-xs'
      } font-mono`}
    >
      <span className="uppercase tracking-wider text-sky-300 font-semibold">Edge</span>
      <span className={`font-bold ${arrowTone}`}>
        {arrow} {direction}
      </span>
      {conviction != null && Number.isFinite(conviction) && (
        <span className="text-sky-200/80">
          {(conviction <= 1 ? conviction * 100 : conviction).toFixed(0)}%
        </span>
      )}
    </div>
  )
}

function PressureGauge({
  teamName,
  imbalance,
  totalBidSize,
  totalAskSize,
  isSelected,
  multi,
  compact,
  onSelect,
}: {
  teamName?: string
  imbalance: number
  totalBidSize: number
  totalAskSize: number
  isSelected?: boolean
  multi?: boolean
  compact?: boolean
  onSelect?: () => void
}) {
  const clamped = clamp(Number.isFinite(imbalance) ? imbalance : 0, -1, 1)
  const bidShare = clamp((clamped + 1) / 2, 0, 1)
  const bidPct = bidShare * 100
  const askPct = 100 - bidPct

  // 260-degree arc centered at top (-130 to +130)
  const startAngle = -130
  const totalSweep = 260
  const gapDeg = bidShare > 0.01 && bidShare < 0.99 ? 3 : 0
  const splitAngle = startAngle + bidShare * totalSweep

  const bidArcPath =
    bidShare > 0.005
      ? describeArc(70, 68, 48, startAngle, Math.max(startAngle + 0.5, splitAngle - gapDeg / 2))
      : ''
  const askArcPath =
    bidShare < 0.995
      ? describeArc(70, 68, 48, Math.min(startAngle + totalSweep - 0.5, splitAngle + gapDeg / 2), startAngle + totalSweep)
      : ''
  const trackArcPath = describeArc(70, 68, 48, startAngle, startAngle + totalSweep)

  // Needle marker on the arc split
  const needlePos = polarToCartesian(70, 68, 48, splitAngle)
  const imbText = `${clamped > 0 ? '+' : ''}${(clamped * 100).toFixed(1)}%`
  const imbTone =
    clamped > 0.02 ? 'text-emerald-300' : clamped < -0.02 ? 'text-rose-400' : 'text-slate-200'
  const biasLabel =
    clamped > 0.08 ? 'BUY PRESSURE' : clamped < -0.08 ? 'SELL PRESSURE' : 'BALANCED'

  const dense = compact || multi
  const Wrapper: React.ElementType = onSelect ? 'button' : 'div'

  return (
    <Wrapper
      {...(onSelect ? { type: 'button', onClick: onSelect } : {})}
      className={`w-full text-left rounded-xl border ${
        isSelected
          ? 'border-sky-400/35 bg-sky-500/8'
          : 'border-white/7 bg-slate-950/50'
      } ${onSelect ? 'hover:border-white/20 hover:bg-white/4 transition cursor-pointer' : ''} ${
        dense ? 'p-2.5' : 'p-3.5'
      } flex flex-col items-center justify-between`}
    >
      <div className="w-full flex items-center justify-between gap-1.5 mb-1">
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className={`h-1.5 w-1.5 rounded-full shrink-0 ${
              isSelected ? 'bg-sky-400' : 'bg-slate-500'
            }`}
          />
          <span
            className={`text-[11px] font-bold truncate ${
              isSelected ? 'text-sky-200' : 'text-slate-200'
            }`}
            title={teamName}
          >
            {teamName || 'Buy/Sell Pressure'}
          </span>
        </div>
        <span className={`text-[9.5px] font-mono font-bold shrink-0 ${imbTone}`}>{biasLabel}</span>
      </div>

      <svg
        viewBox="0 0 140 112"
        className={`w-full ${dense ? 'max-w-33' : 'max-w-42'} h-auto overflow-visible`}
        role="img"
        aria-label={`${teamName || 'Orderbook'} buy and sell pressure gauge showing ${imbText} imbalance`}
      >
        {/* Background track */}
        <path
          d={trackArcPath}
          fill="none"
          stroke="rgba(255,255,255,0.06)"
          strokeWidth={10}
          strokeLinecap="round"
        />

        {/* Green bid arc */}
        {bidArcPath && (
          <path
            d={bidArcPath}
            fill="none"
            stroke="#34d399"
            strokeOpacity={0.85}
            strokeWidth={10}
            strokeLinecap="round"
          />
        )}

        {/* Red ask arc */}
        {askArcPath && (
          <path
            d={askArcPath}
            fill="none"
            stroke="#fb7185"
            strokeOpacity={0.85}
            strokeWidth={10}
            strokeLinecap="round"
          />
        )}

        {/* Split indicator dot */}
        <circle
          cx={needlePos.x}
          cy={needlePos.y}
          r={3.5}
          fill="#e2e8f0"
          stroke="#07111f"
          strokeWidth={1.5}
        />

        {/* Center imbalance% */}
        <text
          x={70}
          y={66}
          textAnchor="middle"
          className="font-mono font-bold"
          fontSize={17}
          fill={clamped > 0.02 ? '#6ee7b7' : clamped < -0.02 ? '#fb7185' : '#e2e8f0'}
        >
          {imbText}
        </text>
        <text
          x={70}
          y={80}
          textAnchor="middle"
          fontSize={7.5}
          letterSpacing="1.4"
          fill="#94a3b8"
          fontWeight={600}
        >
          IMBALANCE
        </text>

        {/* Arc endpoint labels */}
        <text x={24} y={108} textAnchor="middle" fontSize={8.5} className="font-mono" fill="#34d399">
          {bidPct.toFixed(0)}% BID
        </text>
        <text x={116} y={108} textAnchor="middle" fontSize={8.5} className="font-mono" fill="#fb7185">
          ASK {askPct.toFixed(0)}%
        </text>
      </svg>

      {/* Depth totals footer */}
      <div className="w-full grid grid-cols-2 gap-2 pt-1.5 border-t border-white/6 text-[10.5px] font-mono">
        <div>
          <div className="text-[8.5px] uppercase tracking-wider text-slate-500">Bid Size</div>
          <div className="text-emerald-300 font-semibold">{fmtSize(totalBidSize)}</div>
        </div>
        <div className="text-right">
          <div className="text-[8.5px] uppercase tracking-wider text-slate-500">Ask Size</div>
          <div className="text-rose-400 font-semibold">{fmtSize(totalAskSize)}</div>
        </div>
      </div>
    </Wrapper>
  )
}

function DepthChartView({
  model,
  whaleOrders,
  recentTrades,
  edgeDirection,
  edgeConviction,
  compact,
}: {
  model: DepthGeometry
  whaleOrders: WhaleOrderMarker[]
  recentTrades: RecentTradeMarker[]
  edgeDirection?: 'BUY' | 'SELL' | 'FLAT'
  edgeConviction?: number
  compact?: boolean
}) {
  const uid = useId().replace(/:/g, '')
  const bidGradId = `bid-grad-${uid}`
  const askGradId = `ask-grad-${uid}`
  const glowId = `whale-glow-${uid}`

  const W = 800
  const H = compact ? 245 : 320
  const pad = { top: 34, right: 20, bottom: 38, left: 56 }
  const plotW = W - pad.left - pad.right
  const plotH = H - pad.top - pad.bottom
  const baselineY = pad.top + plotH

  const priceSpan = Math.max(model.maxPrice - model.minPrice, 1e-6)
  const xOf = (p: number) => pad.left + ((p - model.minPrice) / priceSpan) * plotW
  const yOf = (c: number) => baselineY - (clamp(c, 0, model.maxCum) / model.maxCum) * plotH

  const [hoverX, setHoverX] = useState<number | null>(null)
  const [hoveredWhaleIdx, setHoveredWhaleIdx] = useState<number | null>(null)

  const { bidPaths, askPaths } = useMemo(() => {
    const span = Math.max(model.maxPrice - model.minPrice, 1e-6)
    const mapX = (p: number) => pad.left + ((p - model.minPrice) / span) * plotW
    const mapY = (c: number) => baselineY - (clamp(c, 0, model.maxCum) / model.maxCum) * plotH
    return {
      bidPaths: buildSteppedPaths(model.bidLevels, mapX, mapY, baselineY, pad.left, 'left'),
      askPaths: buildSteppedPaths(model.askLevels, mapX, mapY, baselineY, pad.left + plotW, 'right'),
    }
  }, [model, pad.left, plotW, plotH, baselineY])

  const midX = clamp(xOf(model.effectiveMidpoint), pad.left, pad.left + plotW)
  const bestBidX = clamp(xOf(model.effectiveBestBid), pad.left, pad.left + plotW)
  const bestAskX = clamp(xOf(model.effectiveBestAsk), pad.left, pad.left + plotW)
  const spreadLeft = Math.min(bestBidX, bestAskX)
  const spreadWidth = Math.max(2, Math.abs(bestAskX - bestBidX))

  const yTicks = [0.25, 0.5, 0.75, 1].map((f) => ({
    y: yOf(model.maxCum * f),
    label: fmtSize(model.maxCum * f),
  }))

  const xTickCount = 6
  const xTicks = Array.from({ length: xTickCount + 1 }, (_, i) => {
    const p = model.minPrice + (priceSpan * i) / xTickCount
    return { x: xOf(p), label: fmtPrice(p) }
  })

  // Map whale markers onto chart coordinates
  const plottedWhales = whaleOrders
    .filter((w) => Number.isFinite(w.price) && Number.isFinite(w.size))
    .map((w) => {
      const clampedX = clamp(xOf(w.price), pad.left + 6, pad.left + plotW - 6)
      const curveCum = cumDepthAtPrice(w.price, w.side, model.bidLevels, model.askLevels)
      const y = curveCum > 0 ? yOf(curveCum) : baselineY - 12
      const r = clamp(4 + (w.modifiedZ - 2) * 0.6, 4, 7.5)
      return { ...w, x: clampedX, y, r, curveCum, outOfRange: w.price < model.minPrice || w.price > model.maxPrice }
    })

  // Recent trade dots along bottom axis
  const recentTradeMarkers = recentTrades.slice(-24).map((t) => ({
    ...t,
    x: clamp(xOf(t.price), pad.left + 3, pad.left + plotW - 3),
  }))

  // Hover readout
  const hoverReadout = useMemo(() => {
    if (hoverX == null) return null
    const clampedX = clamp(hoverX, pad.left, pad.left + plotW)
    const price = model.minPrice + ((clampedX - pad.left) / plotW) * priceSpan
    const side: 'BUY' | 'SELL' = price <= model.effectiveMidpoint ? 'BUY' : 'SELL'
    const cum = cumDepthAtPrice(price, side, model.bidLevels, model.askLevels)
    const y = baselineY - (clamp(cum, 0, model.maxCum) / model.maxCum) * plotH
    return { x: clampedX, y, price, side, cum }
  }, [hoverX, model, pad.left, plotW, plotH, baselineY, priceSpan])

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    const svgX = ((e.clientX - rect.left) / rect.width) * W
    if (svgX >= pad.left && svgX <= pad.left + plotW) {
      setHoverX(svgX)
    } else {
      setHoverX(null)
    }
  }

  const activeWhale = hoveredWhaleIdx != null ? plottedWhales[hoveredWhaleIdx] : null

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-auto block select-none"
        role="img"
        aria-label="Orderbook cumulative depth chart"
        onMouseMove={handleMouseMove}
        onMouseLeave={() => {
          setHoverX(null)
          setHoveredWhaleIdx(null)
        }}
      >
        <defs>
          {/* emerald-400/20 and rose-400/20 gradient fills */}
          <linearGradient id={bidGradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#34d399" stopOpacity={0.22} />
            <stop offset="100%" stopColor="#34d399" stopOpacity={0.02} />
          </linearGradient>
          <linearGradient id={askGradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#fb7185" stopOpacity={0.22} />
            <stop offset="100%" stopColor="#fb7185" stopOpacity={0.02} />
          </linearGradient>
          <filter id={glowId} x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation="2.5" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        {/* Plot backdrop */}
        <rect
          x={pad.left}
          y={pad.top}
          width={plotW}
          height={plotH}
          rx={6}
          fill="rgba(7, 17, 31, 0.55)"
          stroke="rgba(255, 255, 255, 0.06)"
        />

        {/* Horizontal gridlines + Y-axis labels */}
        {yTicks.map((t, i) => (
          <g key={i}>
            <line
              x1={pad.left}
              y1={t.y}
              x2={pad.left + plotW}
              y2={t.y}
              stroke="rgba(148, 163, 184, 0.1)"
              strokeDasharray="3 4"
            />
            <text
              x={pad.left - 8}
              y={t.y + 3}
              textAnchor="end"
              fontSize={10}
              fill="#64748b"
              className="font-mono"
            >
              {t.label}
            </text>
          </g>
        ))}

        {/* Vertical gridlines + X-axis price ticks */}
        {xTicks.map((t, i) => (
          <g key={i}>
            <line
              x1={t.x}
              y1={pad.top}
              x2={t.x}
              y2={baselineY}
              stroke="rgba(148, 163, 184, 0.06)"
            />
            <text
              x={t.x}
              y={baselineY + 16}
              textAnchor="middle"
              fontSize={10}
              fill="#64748b"
              className="font-mono"
            >
              {t.label}
            </text>
          </g>
        ))}

        {/* Spread highlight band */}
        <rect
          x={spreadLeft}
          y={pad.top}
          width={spreadWidth}
          height={plotH}
          fill="rgba(56, 189, 248, 0.06)"
        />

        {/* Bid cumulative area & stroke */}
        {bidPaths.areaPath && <path d={bidPaths.areaPath} fill={`url(#${bidGradId})`} />}
        {bidPaths.linePath && (
          <path
            d={bidPaths.linePath}
            fill="none"
            stroke="#34d399"
            strokeWidth={2}
            strokeLinejoin="miter"
          />
        )}

        {/* Ask cumulative area & stroke */}
        {askPaths.areaPath && <path d={askPaths.areaPath} fill={`url(#${askGradId})`} />}
        {askPaths.linePath && (
          <path
            d={askPaths.linePath}
            fill="none"
            stroke="#fb7185"
            strokeWidth={2}
            strokeLinejoin="miter"
          />
        )}

        {/* Best bid & best ask guide ticks */}
        <line
          x1={bestBidX}
          y1={pad.top + 22}
          x2={bestBidX}
          y2={baselineY}
          stroke="#34d399"
          strokeOpacity={0.35}
          strokeDasharray="2 3"
        />
        <line
          x1={bestAskX}
          y1={pad.top + 22}
          x2={bestAskX}
          y2={baselineY}
          stroke="#fb7185"
          strokeOpacity={0.35}
          strokeDasharray="2 3"
        />

        {/* Midpoint vertical dashed line + label */}
        <line
          x1={midX}
          y1={pad.top - 4}
          x2={midX}
          y2={baselineY}
          stroke="#38bdf8"
          strokeWidth={1.25}
          strokeDasharray="4 4"
        />
        <g transform={`translate(${clamp(midX, pad.left + 58, pad.left + plotW - 58)}, ${pad.top - 22})`}>
          <rect
            x={-54}
            y={0}
            width={108}
            height={18}
            rx={9}
            fill="#0b1728"
            stroke="rgba(56, 189, 248, 0.45)"
          />
          <text
            x={0}
            y={12.5}
            textAnchor="middle"
            fontSize={10}
            fontWeight={700}
            fill="#7dd3fc"
            className="font-mono"
          >
            MID {fmtPrice(model.effectiveMidpoint)}
          </text>
        </g>

        {/* Spread annotation pill */}
        <g transform={`translate(${clamp(midX, pad.left + 74, pad.left + plotW - 74)}, ${pad.top + 8})`}>
          <rect
            x={-68}
            y={0}
            width={136}
            height={18}
            rx={5}
            fill="rgba(11, 23, 40, 0.88)"
            stroke="rgba(148, 163, 184, 0.25)"
          />
          <text
            x={0}
            y={12}
            textAnchor="middle"
            fontSize={9.5}
            fill="#cbd5e1"
            className="font-mono"
          >
            SPREAD {fmtSpread(model.effectiveSpread, model.effectiveMidpoint)}
          </text>
        </g>

        {/* Edge direction subtle arrow overlay */}
        {(edgeDirection === 'BUY' || edgeDirection === 'SELL') && (
          <g
            transform={`translate(${clamp(midX, pad.left + 90, pad.left + plotW - 90)}, ${pad.top + 34})`}
            aria-label={`Edge direction ${edgeDirection}`}
          >
            <rect
              x={-52}
              y={0}
              width={104}
              height={22}
              rx={11}
              fill={edgeDirection === 'BUY' ? 'rgba(16, 185, 129, 0.14)' : 'rgba(244, 63, 94, 0.14)'}
              stroke={edgeDirection === 'BUY' ? 'rgba(52, 211, 153, 0.45)' : 'rgba(251, 113, 133, 0.45)'}
            />
            {edgeDirection === 'BUY' ? (
              <path
                d="M -36 14 L -30 7 L -24 14 M -30 7 L -30 16"
                fill="none"
                stroke="#34d399"
                strokeWidth={1.8}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ) : (
              <path
                d="M -36 8 L -30 15 L -24 8 M -30 6 L -30 15"
                fill="none"
                stroke="#fb7185"
                strokeWidth={1.8}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
            <text
              x={10}
              y={14.5}
              textAnchor="middle"
              fontSize={9.5}
              fontWeight={700}
              fill={edgeDirection === 'BUY' ? '#6ee7b7' : '#fda4af'}
              className="font-mono"
            >
              EDGE {edgeDirection}
              {edgeConviction != null && Number.isFinite(edgeConviction)
                ? ` ${(edgeConviction <= 1 ? edgeConviction * 100 : edgeConviction).toFixed(0)}%`
                : ''}
            </text>
          </g>
        )}

        {/* Recent trade tape ticks along baseline */}
        {recentTradeMarkers.map((t, idx) => (
          <circle
            key={`rt-${idx}-${t.timestamp}`}
            cx={t.x}
            cy={baselineY - 3}
            r={2.2}
            fill={t.side === 'BUY' ? '#34d399' : '#fb7185'}
            fillOpacity={0.55}
          />
        ))}

        {/* Whale order markers (amber dots at whale price levels) */}
        {plottedWhales.map((w, idx) => (
          <g
            key={`whale-${idx}`}
            className="cursor-pointer"
            onMouseEnter={() => setHoveredWhaleIdx(idx)}
            onMouseLeave={() => setHoveredWhaleIdx(null)}
          >
            <line
              x1={w.x}
              y1={w.y}
              x2={w.x}
              y2={baselineY}
              stroke="#fbbf24"
              strokeOpacity={0.3}
              strokeDasharray="2 2"
            />
            <circle cx={w.x} cy={w.y} r={w.r + 5} fill="#fbbf24" fillOpacity={0.18} />
            <circle
              cx={w.x}
              cy={w.y}
              r={w.r}
              fill="#fbbf24"
              stroke="#07111f"
              strokeWidth={1.5}
              filter={`url(#${glowId})`}
            />
          </g>
        ))}

        {/* Interactive crosshair */}
        {hoverReadout && !activeWhale && (
          <g pointerEvents="none">
            <line
              x1={hoverReadout.x}
              y1={pad.top}
              x2={hoverReadout.x}
              y2={baselineY}
              stroke="rgba(226, 232, 240, 0.35)"
              strokeDasharray="3 3"
            />
            <circle
              cx={hoverReadout.x}
              cy={hoverReadout.y}
              r={4}
              fill={hoverReadout.side === 'BUY' ? '#34d399' : '#fb7185'}
              stroke="#07111f"
              strokeWidth={1.5}
            />
            <g
              transform={`translate(${
                hoverReadout.x > pad.left + plotW - 155 ? hoverReadout.x - 152 : hoverReadout.x + 10
              }, ${clamp(hoverReadout.y - 24, pad.top + 6, baselineY - 44)})`}
            >
              <rect
                x={0}
                y={0}
                width={142}
                height={38}
                rx={6}
                fill="rgba(7, 17, 31, 0.94)"
                stroke="rgba(148, 163, 184, 0.35)"
              />
              <text x={8} y={15} fontSize={10} fill="#e2e8f0" className="font-mono" fontWeight={700}>
                {hoverReadout.side === 'BUY' ? 'BID' : 'ASK'} @ {fmtPrice(hoverReadout.price)}
              </text>
              <text x={8} y={29} fontSize={10} fill="#94a3b8" className="font-mono">
                Cum: {fmtSize(hoverReadout.cum)}
              </text>
            </g>
          </g>
        )}

        {/* Active whale hover tooltip */}
        {activeWhale && (
          <g
            pointerEvents="none"
            transform={`translate(${
              activeWhale.x > pad.left + plotW - 175 ? activeWhale.x - 172 : activeWhale.x + 12
            }, ${clamp(activeWhale.y - 28, pad.top + 6, baselineY - 52)})`}
          >
            <rect
              x={0}
              y={0}
              width={162}
              height={46}
              rx={6}
              fill="rgba(7, 17, 31, 0.96)"
              stroke="rgba(251, 191, 36, 0.6)"
            />
            <text x={8} y={15} fontSize={10} fill="#fcd34d" className="font-mono" fontWeight={700}>
              WHALE {activeWhale.side} · z={activeWhale.modifiedZ.toFixed(1)}σ
            </text>
            <text x={8} y={29} fontSize={10} fill="#e2e8f0" className="font-mono">
              {fmtSize(activeWhale.size)} @ {fmtPrice(activeWhale.price)}
            </text>
            <text x={8} y={41} fontSize={8.5} fill="#94a3b8" className="font-mono">
              {activeWhale.outOfRange ? 'Price outside visible range' : `Book depth: ${fmtSize(activeWhale.curveCum)}`}
            </text>
          </g>
        )}

        {/* Axis labels */}
        <text
          x={pad.left + plotW / 2}
          y={H - 6}
          textAnchor="middle"
          fontSize={9.5}
          letterSpacing="1.6"
          fill="#64748b"
          fontWeight={600}
        >
          PRICE
        </text>
        <text
          x={14}
          y={pad.top + plotH / 2}
          textAnchor="middle"
          fontSize={9.5}
          letterSpacing="1.6"
          fill="#64748b"
          fontWeight={600}
          transform={`rotate(-90 14 ${pad.top + plotH / 2})`}
        >
          CUMULATIVE SIZE
        </text>
      </svg>

      {/* Empty book overlay */}
      {model.bidLevels.length === 0 && model.askLevels.length === 0 && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <div className="rounded-lg border border-white/10 bg-slate-950/85 px-3 py-1.5 text-xs text-slate-400">
            No depth levels available
          </div>
        </div>
      )}
    </div>
  )
}

function formatCandleTime(ts: number, timeframe: CandleTimeframe): string {
  const d = new Date(ts)
  if (timeframe === '15s') {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  }
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function CandlesDepthView({
  candles,
  walls,
  timeframe,
  onChangeTimeframe,
  historyLoading,
  edgeDirection,
  compact,
}: {
  candles: DepthCandle[]
  walls: CandleDepthWallModel
  timeframe: CandleTimeframe
  onChangeTimeframe: (tf: CandleTimeframe) => void
  historyLoading: boolean
  edgeDirection?: 'BUY' | 'SELL' | 'FLAT'
  compact?: boolean
}) {
  const [hoverPos, setHoverPos] = useState<{ idx: number | null; price: number | null }>({
    idx: null,
    price: null,
  })

  const W = 800
  const H = compact ? 255 : 325
  const padL = 12
  const candleRight = 560
  const candleW = candleRight - padL
  const depthLeft = 574
  const depthRight = 736
  const depthW = depthRight - depthLeft
  const axisLabelX = 744

  const topY = 26
  const hasVolume = candles.some((c) => c.buyVolUsd + c.sellVolUsd > 0)
  const candleBottomY = hasVolume ? H - 68 : H - 24
  const volTopY = candleBottomY + 10
  const volBottomY = H - 20
  const candlePlotH = candleBottomY - topY

  // Shared vertical price domain combining candle range + tight near-touch depth walls
  const { yMin, yMax } = useMemo(() => {
    const allLevelsNearMid = [
      ...walls.asks.filter((a) => Math.abs(a.price - walls.effectiveMidpoint) <= 0.35),
      ...walls.bids.filter((b) => Math.abs(b.price - walls.effectiveMidpoint) <= 0.35),
    ]
    const rawPrices: number[] = [
      walls.effectiveBestBid,
      walls.effectiveBestAsk,
      walls.effectiveMidpoint,
      ...candles.flatMap((c) => [c.low, c.high]),
      ...allLevelsNearMid.map((l) => l.price),
    ].filter((p) => Number.isFinite(p) && p > 0)

    const loRaw = rawPrices.length > 0 ? Math.min(...rawPrices) : 0.4
    const hiRaw = rawPrices.length > 0 ? Math.max(...rawPrices) : 0.6
    const rawSpan = hiRaw - loRaw
    const pad = rawSpan > 0.002 ? rawSpan * 0.08 : Math.max(walls.effectiveSpread * 2, 0.02)
    const lo = Math.max(0, loRaw - pad)
    const hi = Math.min(1, hiRaw + pad)
    if (hi - lo < 0.005) {
      return {
        yMin: Math.max(0, walls.effectiveMidpoint - 0.015),
        yMax: Math.min(1, walls.effectiveMidpoint + 0.015),
      }
    }
    return { yMin: lo, yMax: hi }
  }, [candles, walls])

  const yOf = (p: number) => topY + ((yMax - clamp(p, yMin, yMax)) / (yMax - yMin)) * candlePlotH
  const priceFromY = (y: number) => {
    const ratio = clamp((y - topY) / Math.max(1, candlePlotH), 0, 1)
    return yMax - ratio * (yMax - yMin)
  }

  const priceTicks = Array.from({ length: 5 }, (_, i) => yMin + ((yMax - yMin) * i) / 4)

  const count = candles.length
  const slotW = count > 0 ? candleW / count : candleW
  const bodyW = clamp(slotW * 0.64, 4, 18)
  const xCenterOf = (idx: number) =>
    count <= 1 ? padL + candleW * 0.5 : padL + (idx + 0.5) * slotW

  const maxVol = Math.max(...candles.map((c) => c.buyVolUsd + c.sellVolUsd), 1)
  const visibleWalls = useMemo(
    () => [...walls.asks, ...walls.bids].filter((w) => w.price >= yMin && w.price <= yMax),
    [walls.asks, walls.bids, yMin, yMax],
  )
  const wallBarH = clamp(candlePlotH / Math.max(visibleWalls.length * 1.15, 16), 3.5, 10)

  const bestBidY = yOf(walls.effectiveBestBid)
  const bestAskY = yOf(walls.effectiveBestAsk)
  const midY = yOf(walls.effectiveMidpoint)
  const spreadTopY = Math.min(bestBidY, bestAskY)
  const spreadRectH = Math.max(2, Math.abs(bestBidY - bestAskY))

  const activeCandle =
    hoverPos.idx != null && candles[hoverPos.idx]
      ? candles[hoverPos.idx]
      : candles[candles.length - 1] ?? null

  const nearestWall = useMemo(() => {
    if (hoverPos.price == null || visibleWalls.length === 0) return null
    let best: DepthWallLevel | null = null
    let bestDist = Infinity
    for (const w of visibleWalls) {
      const dist = Math.abs(w.price - hoverPos.price)
      if (dist < bestDist) {
        bestDist = dist
        best = w
      }
    }
    return bestDist <= (yMax - yMin) * 0.12 ? best : null
  }, [hoverPos.price, visibleWalls, yMax, yMin])

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const svgX = ((e.clientX - rect.left) / rect.width) * W
    const svgY = ((e.clientY - rect.top) / rect.height) * H
    const price = svgY >= topY && svgY <= candleBottomY ? priceFromY(svgY) : null
    let idx: number | null = null
    if (count > 0 && svgX >= padL && svgX <= candleRight) {
      idx = clamp(Math.floor((svgX - padL) / slotW), 0, count - 1)
    }
    setHoverPos({ idx, price })
  }

  return (
    <div className="space-y-2">
      {/* Top interactive strip: Timeframe toggles + OHLC & Depth readout */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex items-center gap-1.5 flex-wrap">
          {(['15s', '1m', '5m'] as CandleTimeframe[]).map((tf) => (
            <button
              key={tf}
              type="button"
              onClick={() => onChangeTimeframe(tf)}
              className={`px-2 py-0.5 rounded-md text-[10px] font-mono font-semibold border transition cursor-pointer ${
                timeframe === tf
                  ? 'border-sky-400/40 bg-sky-500/15 text-sky-300'
                  : 'border-white/10 bg-white/3 text-slate-400 hover:text-white'
              }`}
            >
              {tf}
            </button>
          ))}
          {historyLoading && (
            <span className="text-[10px] text-slate-500 animate-pulse font-mono">syncing…</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5 text-[10.5px] font-mono">
          {activeCandle ? (
            <>
              <span className="text-slate-500">{formatCandleTime(activeCandle.ts, timeframe)}</span>
              <span className="text-slate-300">
                O <strong className="text-white">{fmtPrice(activeCandle.open)}</strong>
              </span>
              <span className="text-slate-300">
                H <strong className="text-emerald-300">{fmtPrice(activeCandle.high)}</strong>
              </span>
              <span className="text-slate-300">
                L <strong className="text-rose-300">{fmtPrice(activeCandle.low)}</strong>
              </span>
              <span className="text-slate-300">
                C{' '}
                <strong className={activeCandle.close >= activeCandle.open ? 'text-emerald-300' : 'text-rose-300'}>
                  {fmtPrice(activeCandle.close)}
                </strong>
              </span>
              {activeCandle.buyVolUsd + activeCandle.sellVolUsd > 0 && (
                <span className="text-slate-400">
                  Vol{' '}
                  <span className="text-emerald-400">+${activeCandle.buyVolUsd.toFixed(0)}</span>
                  /
                  <span className="text-rose-400">-${activeCandle.sellVolUsd.toFixed(0)}</span>
                </span>
              )}
            </>
          ) : (
            <span className="text-slate-500">Live orderbook liquidity profile</span>
          )}
          {nearestWall && (
            <span
              className={`px-1.5 py-0.5 rounded border ${
                nearestWall.side === 'bid'
                  ? 'border-emerald-400/30 bg-emerald-500/10 text-emerald-300'
                  : 'border-rose-400/30 bg-rose-500/10 text-rose-300'
              }`}
            >
              {nearestWall.side === 'bid' ? 'Bid Wall' : 'Ask Wall'} @ {fmtPrice(nearestWall.price)}:{' '}
              {fmtSize(nearestWall.size)} (${nearestWall.notionalUsd.toFixed(0)})
            </span>
          )}
        </div>
      </div>

      {/* Main SVG: Left OHLC Candlesticks + Bottom Volume, Right Resting Orderbook Depth Candles */}
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-auto block select-none cursor-crosshair"
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHoverPos({ idx: null, price: null })}
        role="img"
        aria-label="Orderbook OHLC candles and resting depth liquidity walls"
      >
        {/* Zone headers */}
        <text x={padL + 4} y={15} fontSize={9.5} fontWeight={700} letterSpacing="1.2" fill="#94a3b8">
          PRICE CANDLES ({timeframe.toUpperCase()})
        </text>
        <text x={depthLeft + depthW / 2} y={15} textAnchor="middle" fontSize={9.5} fontWeight={700} letterSpacing="1.2" fill="#7dd3fc">
          DEPTH WALLS
        </text>
        <text x={axisLabelX + 26} y={15} textAnchor="middle" fontSize={9.5} fontWeight={700} letterSpacing="1.1" fill="#64748b">
          PRICE
        </text>

        {/* Horizontal price gridlines spanning candles + depth walls */}
        {priceTicks.map((tick, i) => {
          const y = yOf(tick)
          return (
            <g key={`grid-${i}`}>
              <line
                x1={padL}
                y1={y}
                x2={depthRight}
                y2={y}
                stroke="rgba(148, 163, 184, 0.1)"
                strokeDasharray="3 4"
              />
              <text
                x={axisLabelX}
                y={y + 3}
                fontSize={9.5}
                fill="#94a3b8"
                className="font-mono"
              >
                {tick <= 1 ? `${(tick * 100).toFixed(1)}¢` : fmtPrice(tick)}
              </text>
            </g>
          )
        })}

        {/* Vertical separator between Candles and Depth Profile */}
        <line
          x1={candleRight + 6}
          y1={topY}
          x2={candleRight + 6}
          y2={volBottomY}
          stroke="rgba(148, 163, 184, 0.16)"
        />
        <line
          x1={depthRight + 2}
          y1={topY}
          x2={depthRight + 2}
          y2={candleBottomY}
          stroke="rgba(148, 163, 184, 0.22)"
        />

        {/* Spread corridor across chart */}
        <rect
          x={padL}
          y={spreadTopY}
          width={depthRight - padL}
          height={spreadRectH}
          fill="rgba(56, 189, 248, 0.06)"
        />

        {/* Best Ask / Midpoint / Best Bid lines */}
        <line x1={padL} y1={bestAskY} x2={depthRight} y2={bestAskY} stroke="#fb7185" strokeOpacity={0.55} strokeDasharray="4 3" />
        <line x1={padL} y1={bestBidY} x2={depthRight} y2={bestBidY} stroke="#34d399" strokeOpacity={0.55} strokeDasharray="4 3" />
        <line x1={padL} y1={midY} x2={depthRight} y2={midY} stroke="#38bdf8" strokeOpacity={0.85} strokeWidth={1.2} strokeDasharray="2 3" />

        {/* Highlighted midpoint tag on Y-axis */}
        <g transform={`translate(${axisLabelX - 2}, ${midY - 8})`}>
          <rect x={0} y={0} width={54} height={16} rx={3} fill="rgba(14, 165, 233, 0.28)" stroke="#38bdf8" strokeWidth={0.8} />
          <text x={27} y={11} textAnchor="middle" fontSize={9} fontWeight={700} fill="#e0f2fe" className="font-mono">
            {walls.effectiveMidpoint <= 1 ? `${(walls.effectiveMidpoint * 100).toFixed(1)}¢` : fmtPrice(walls.effectiveMidpoint)}
          </text>
        </g>

        {/* OHLC Candlesticks */}
        {candles.map((c, idx) => {
          const cx = xCenterOf(idx)
          const bull = c.close >= c.open
          const color = bull ? '#34d399' : '#fb7185'
          const bodyFill = bull ? '#10b981' : '#f43f5e'
          const yHigh = yOf(c.high)
          const yLow = yOf(c.low)
          const yOpen = yOf(c.open)
          const yClose = yOf(c.close)
          const rectY = Math.min(yOpen, yClose)
          const rectH = Math.max(2, Math.abs(yClose - yOpen))
          const isHovered = hoverPos.idx === idx

          return (
            <g key={`c-${c.ts}-${idx}`}>
              {isHovered && (
                <rect
                  x={cx - slotW / 2}
                  y={topY}
                  width={slotW}
                  height={candleBottomY - topY}
                  fill="rgba(255, 255, 255, 0.04)"
                />
              )}
              {/* High-Low wick */}
              <line
                x1={cx}
                y1={yHigh}
                x2={cx}
                y2={yLow}
                stroke={color}
                strokeWidth={isHovered ? 2 : 1.35}
                strokeOpacity={0.9}
              />
              {/* Open-Close candle body */}
              <rect
                x={cx - bodyW / 2}
                y={rectY}
                width={bodyW}
                height={rectH}
                rx={1.5}
                fill={bodyFill}
                fillOpacity={bull ? 0.78 : 0.85}
                stroke={color}
                strokeWidth={isHovered ? 1.4 : 0.7}
              />
            </g>
          )
        })}

        {/* Buy / Sell Volume Bars along bottom for active trade candles */}
        {hasVolume && (
          <g>
            <line
              x1={padL}
              y1={volTopY - 3}
              x2={candleRight}
              y2={volTopY - 3}
              stroke="rgba(148, 163, 184, 0.14)"
            />
            {candles.map((c, idx) => {
              const tot = c.buyVolUsd + c.sellVolUsd
              if (tot <= 0) return null
              const cx = xCenterOf(idx)
              const volH = volBottomY - volTopY
              const totH = Math.max(2, (tot / maxVol) * volH)
              const buyH = (c.buyVolUsd / tot) * totH
              const sellH = totH - buyH
              return (
                <g key={`v-${c.ts}-${idx}`}>
                  {sellH > 0 && (
                    <rect
                      x={cx - bodyW / 2}
                      y={volBottomY - totH}
                      width={bodyW}
                      height={sellH}
                      fill="#f43f5e"
                      fillOpacity={0.65}
                    />
                  )}
                  {buyH > 0 && (
                    <rect
                      x={cx - bodyW / 2}
                      y={volBottomY - buyH}
                      width={bodyW}
                      height={buyH}
                      fill="#10b981"
                      fillOpacity={0.7}
                    />
                  )}
                </g>
              )
            })}
          </g>
        )}

        {/* Right Side: Resting L2 Orderbook Liquidity Bars anchored to the Price Axis */}
        {visibleWalls.map((w, idx) => {
          const isAsk = w.side === 'ask'
          const barW = Math.max(5, w.intensity * (depthW - 6))
          const barY = yOf(w.price) - wallBarH / 2
          const barX = depthRight - barW
          const isNearest = nearestWall && Math.abs(nearestWall.price - w.price) < 1e-9 && nearestWall.side === w.side
          return (
            <g key={`w-${w.side}-${w.price}-${idx}`}>
              <rect
                x={barX}
                y={barY}
                width={barW}
                height={wallBarH}
                rx={1.5}
                fill={isAsk ? '#fb7185' : '#34d399'}
                fillOpacity={w.isBest || isNearest ? 0.85 : 0.24 + w.intensity * 0.5}
                stroke={w.hasWhale ? '#fbbf24' : isNearest ? '#f8fafc' : 'none'}
                strokeWidth={w.hasWhale || isNearest ? 1 : 0}
              />
              {w.hasWhale && (
                <circle
                  cx={Math.max(depthLeft + 4, barX - 4)}
                  cy={barY + wallBarH / 2}
                  r={2.8}
                  fill="#fbbf24"
                  stroke="#07111f"
                  strokeWidth={0.8}
                />
              )}
            </g>
          )
        })}

        {/* Edge direction pill inside top-left corner of candle pane */}
        {(edgeDirection === 'BUY' || edgeDirection === 'SELL') && (
          <g transform={`translate(${padL + 4}, ${topY + 4})`}>
            <rect
              x={0}
              y={0}
              width={78}
              height={16}
              rx={4}
              fill={edgeDirection === 'BUY' ? 'rgba(16, 185, 129, 0.16)' : 'rgba(244, 63, 94, 0.16)'}
              stroke={edgeDirection === 'BUY' ? '#34d399' : '#fb7185'}
              strokeOpacity={0.5}
              strokeWidth={0.75}
            />
            <text
              x={39}
              y={11}
              textAnchor="middle"
              fontSize={8.5}
              fontWeight={700}
              fill={edgeDirection === 'BUY' ? '#6ee7b7' : '#fda4af'}
              className="font-mono"
            >
              {edgeDirection === 'BUY' ? '▲ EDGE BUY' : '▼ EDGE SELL'}
            </text>
          </g>
        )}

        {/* Horizontal cursor crosshair */}
        {hoverPos.price != null && (
          <line
            x1={padL}
            y1={yOf(hoverPos.price)}
            x2={depthRight}
            y2={yOf(hoverPos.price)}
            stroke="rgba(226, 232, 240, 0.45)"
            strokeDasharray="2 3"
          />
        )}

        {/* Bottom time axis ticks for candles */}
        {candles.length > 0 && (
          <g>
            {[0, Math.floor((candles.length - 1) / 2), candles.length - 1]
              .filter((v, i, arr) => arr.indexOf(v) === i && candles[v])
              .map((idx) => (
                <text
                  key={`t-${idx}`}
                  x={xCenterOf(idx)}
                  y={H - 5}
                  textAnchor={idx === 0 ? 'start' : idx === candles.length - 1 ? 'end' : 'middle'}
                  fontSize={9}
                  fill="#64748b"
                  className="font-mono"
                >
                  {formatCandleTime(candles[idx].ts, timeframe)}
                </text>
              ))}
          </g>
        )}

        {candles.length === 0 && visibleWalls.length === 0 && (
          <text x={W / 2} y={H / 2} textAnchor="middle" fontSize={12} fill="#64748b">
            No candle or orderbook depth data available
          </text>
        )}
      </svg>
    </div>
  )
}

// ── Main exported component ───────────────────────────────────────────────────

export function OrderbookGraph({
  bids,
  asks,
  midpoint,
  bestBid,
  bestAsk,
  spread,
  imbalance,
  recentTrades = [],
  edgeDirection,
  edgeConviction,
  whaleOrders = [],
  compact = false,
  tokenId,
  outcomeName,
  teamPressures,
  onSelectOutcome,
}: OrderbookGraphProps) {
  const [view, setView] = useState<ViewMode>('depth')
  const [timeframe, setTimeframe] = useState<CandleTimeframe>('1m')
  const [fetchedHistory, setFetchedHistory] = useState<{
    key: string
    points: Array<{ t: number; p: number }>
  }>({ key: '', points: [] })

  const historyMode = timeframe === '5m' ? 'game' : 'live'
  const historyKey = `${tokenId ?? ''}:${historyMode}`

  React.useEffect(() => {
    if (view !== 'candles' || !tokenId) return
    let cancelled = false
    const loadHistory = () => {
      fetch(`/api/price-history?tokens=${encodeURIComponent(tokenId)}&mode=${historyMode}`)
        .then((r) => r.json())
        .then((json: { success?: boolean; tokens?: Array<{ tokenId: string; points?: Array<{ t: number; p: number }> }> }) => {
          if (cancelled) return
          const matched =
            json?.tokens?.find((t) => t.tokenId === tokenId) ?? json?.tokens?.[0]
          setFetchedHistory({
            key: historyKey,
            points: Array.isArray(matched?.points) ? matched.points : [],
          })
        })
        .catch(() => {
          if (!cancelled) {
            setFetchedHistory((prev) => (prev.key === historyKey ? prev : { key: historyKey, points: [] }))
          }
        })
    }
    loadHistory()
    const timer = setInterval(loadHistory, 15_000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [view, tokenId, historyMode, historyKey])

  const depthModel = useMemo(
    () => buildDepthModel(bids, asks, midpoint, bestBid, bestAsk, spread),
    [bids, asks, midpoint, bestBid, bestAsk, spread]
  )

  const wallModel = useMemo(
    () => buildCandleDepthWalls(bids, asks, midpoint, bestBid, bestAsk, spread, whaleOrders),
    [bids, asks, midpoint, bestBid, bestAsk, spread, whaleOrders]
  )

  const candleBucketMs = timeframe === '15s' ? 15_000 : timeframe === '5m' ? 300_000 : 60_000
  const candles = useMemo(() => {
    const pts = fetchedHistory.key === historyKey ? fetchedHistory.points : []
    return buildDepthCandles(pts, recentTrades, depthModel.effectiveMidpoint, candleBucketMs)
  }, [fetchedHistory, historyKey, recentTrades, depthModel.effectiveMidpoint, candleBucketMs])

  const gauges: TeamPressureInfo[] =
    teamPressures && teamPressures.length > 0
      ? teamPressures.slice(0, 3)
      : [
          {
            tokenId: tokenId ?? 'active',
            outcomeName: outcomeName ?? 'Buy/Sell Pressure',
            imbalance,
            totalBidSize: depthModel.totalBidSize,
            totalAskSize: depthModel.totalAskSize,
            isSelected: true,
          },
        ]

  return (
    <div
      className={`rounded-2xl border border-white/7 bg-linear-to-br from-white/4 to-transparent ${
        compact ? 'p-3 space-y-2.5' : 'p-4 space-y-3.5'
      } shadow-lg`}
    >
      {/* Header + Tab Toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs uppercase tracking-[0.2em] text-slate-300 font-bold">
            Orderbook Depth
          </span>
          {outcomeName && (
            <span className="text-[11px] font-mono px-2 py-0.5 rounded-full border border-sky-400/25 bg-sky-500/10 text-sky-200 font-semibold">
              {outcomeName}
            </span>
          )}
          <span className="text-[11px] font-mono px-2 py-0.5 rounded-full border border-emerald-400/25 bg-emerald-500/10 text-emerald-300">
            Bid {fmtPrice(depthModel.effectiveBestBid)}
          </span>
          <span className="text-[11px] font-mono px-2 py-0.5 rounded-full border border-rose-400/25 bg-rose-500/10 text-rose-300">
            Ask {fmtPrice(depthModel.effectiveBestAsk)}
          </span>
          <EdgeDirectionBadge
            direction={edgeDirection}
            conviction={edgeConviction}
            compact={compact}
          />
          {whaleOrders.length > 0 && (
            <span className="text-[11px] font-mono px-2 py-0.5 rounded-full border border-amber-400/30 bg-amber-400/10 text-amber-300 font-semibold">
              ● {whaleOrders.length} Whale{whaleOrders.length === 1 ? '' : 's'}
            </span>
          )}
        </div>

        {/* View Toggle */}
        <div
          className="inline-flex items-center rounded-xl border border-white/10 bg-slate-950/60 p-0.5"
          role="tablist"
          aria-label="Orderbook visualization view"
        >
          <button
            type="button"
            role="tab"
            aria-selected={view === 'depth'}
            onClick={() => setView('depth')}
            className={`px-3 py-1 rounded-lg text-xs font-semibold transition cursor-pointer ${
              view === 'depth'
                ? 'bg-sky-500/20 text-sky-300 border border-sky-400/30'
                : 'text-slate-400 hover:text-slate-200 border border-transparent'
            }`}
          >
            Depth Chart
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'candles'}
            onClick={() => setView('candles')}
            className={`px-3 py-1 rounded-lg text-xs font-semibold transition cursor-pointer ${
              view === 'candles'
                ? 'bg-sky-500/20 text-sky-300 border border-sky-400/30'
                : 'text-slate-400 hover:text-slate-200 border border-transparent'
            }`}
          >
            Candles &amp; Depth
          </button>
        </div>
      </div>

      {/* Main grid: Primary SVG + Named Team Pressure Gauges Rail */}
      <div className={`grid grid-cols-1 ${compact ? 'lg:grid-cols-[1fr_195px]' : 'lg:grid-cols-[1fr_230px]'} gap-3 items-stretch`}>
        <div className="rounded-xl border border-white/6 bg-slate-950/40 p-2 min-w-0">
          {view === 'depth' ? (
            <DepthChartView
              model={depthModel}
              whaleOrders={whaleOrders}
              recentTrades={recentTrades}
              edgeDirection={edgeDirection}
              edgeConviction={edgeConviction}
              compact={compact}
            />
          ) : (
            <CandlesDepthView
              candles={candles}
              walls={wallModel}
              timeframe={timeframe}
              onChangeTimeframe={setTimeframe}
              historyLoading={Boolean(tokenId) && fetchedHistory.key !== historyKey}
              edgeDirection={edgeDirection}
              compact={compact}
            />
          )}
        </div>

        {/* Right Rail: Named Buy/Sell Pressure Imbalance Gauges for All Teams */}
        <div className="flex flex-col gap-2.5 justify-center">
          {gauges.map((g) => (
            <PressureGauge
              key={g.tokenId}
              teamName={g.outcomeName}
              imbalance={g.imbalance}
              totalBidSize={g.totalBidSize}
              totalAskSize={g.totalAskSize}
              isSelected={g.isSelected}
              multi={gauges.length > 1}
              compact={compact}
              onSelect={onSelectOutcome ? () => onSelectOutcome(g.tokenId) : undefined}
            />
          ))}
        </div>
      </div>

      {/* Legend */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500 pt-0.5">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-emerald-400" /> Bids (Buy Depth)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-rose-400" /> Asks (Sell Depth)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-sky-400" /> Midpoint / Edge
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-amber-400" /> Whale Orders
          </span>
        </div>
        <span className="font-mono text-slate-600">
          {view === 'depth'
            ? 'Cumulative L2 Depth · Hover to inspect'
            : 'OHLC Price Candles + Resting Depth Walls · Hover for O/H/L/C & size'}
        </span>
      </div>
    </div>
  )
}
