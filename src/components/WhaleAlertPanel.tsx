'use client'

import React, { useMemo } from 'react'
import type { WalletClusterAlert, WalletSkillProfile, WalletSkillReport } from '../engines/wallet-skill'

// ============================================================================
// TYPES
// ============================================================================

export interface WhaleOrderSummary {
  side: string
  price: number
  size: number
  modifiedZ: number
  sizeVsMedian: number
}

export interface WhaleTokenAnalytics {
  whaleOrders: WhaleOrderSummary[]
  whaleActivity: number
  whaleSampleSize: number
  whaleGateReason?: string
  netOrderFlow: number
  buyVolume: number
  sellVolume: number
  tradeCount: number
}

export interface WhaleTokenInput {
  outcomeName: string
  tokenId: string
  analytics: WhaleTokenAnalytics | null
}

export interface WhaleAlertPanelProps {
  allTokens: WhaleTokenInput[]
  edgeDirection?: 'BUY' | 'SELL' | 'FLAT'
  edgeConviction?: number
  walletSkillByToken?: Record<string, WalletSkillReport>
}

type Direction = 'BUY' | 'SELL' | 'FLAT'
type AlignmentStatus = 'ALIGNED' | 'DIVERGENT' | 'NEUTRAL'

interface AccumulationSignal {
  outcomeName: string
  side: 'BUY' | 'SELL'
  shares: number
  notional: number
  orderCount: number
  opposingCount: number
}

interface TokenWhaleSummary {
  token: WhaleTokenInput
  hasAnalytics: boolean
  gated: boolean
  gateReason?: string
  whaleOrders: WhaleOrderSummary[]
  whaleDirection: Direction
  whaleNetPct: number
  whaleNetFlowUsd: number
  whaleTotalNotional: number
  totalTapeVolumeUsd: number
  whaleVolumeRatioPct: number
  largestWhale: WhaleOrderSummary | null
  flowDirection: Direction
  netOrderFlow: number
  tradeCount: number
  whaleSampleSize: number
  accumulation: AccumulationSignal | null
  alignment: AlignmentStatus
}

// ============================================================================
// FORMATTING & DIRECTION HELPERS
// ============================================================================

function fmt(n: number | null | undefined, dec = 2): string {
  if (n == null || !Number.isFinite(n)) return '—'
  return n.toFixed(dec)
}

function fmtUsd(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—'
  const sign = n < 0 ? '-' : ''
  const abs = Math.abs(n)
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(1)}M`
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`
  return `${sign}$${abs.toFixed(0)}`
}

function fmtNum(n: number | null | undefined, dec = 0): string {
  if (n == null || !Number.isFinite(n)) return '—'
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return n.toFixed(dec)
}

function normalizeSide(side: string): 'BUY' | 'SELL' | null {
  const s = side.trim().toUpperCase()
  if (s === 'BUY') return 'BUY'
  if (s === 'SELL') return 'SELL'
  return null
}

function directionFromFlow(flow: number): Direction {
  if (flow > 0) return 'BUY'
  if (flow < 0) return 'SELL'
  return 'FLAT'
}

function computeAlignment(whaleDir: Direction, flowDir: Direction): AlignmentStatus {
  if (whaleDir === 'FLAT' || flowDir === 'FLAT') return 'NEUTRAL'
  return whaleDir === flowDir ? 'ALIGNED' : 'DIVERGENT'
}

const DIRECTION_STYLES: Record<Direction, { arrow: string; text: string; badge: string }> = {
  BUY: {
    arrow: '▲',
    text: 'text-emerald-300',
    badge: 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30',
  },
  SELL: {
    arrow: '▼',
    text: 'text-rose-400',
    badge: 'bg-rose-500/15 text-rose-300 border-rose-400/30',
  },
  FLAT: {
    arrow: '■',
    text: 'text-slate-400',
    badge: 'bg-white/5 text-slate-400 border-white/10',
  },
}

// ============================================================================
// CORE ANALYTICS AGGREGATION (PURE, NO FABRICATED FALLBACKS)
// ============================================================================

function summarizeTokenWhales(token: WhaleTokenInput): TokenWhaleSummary {
  const a = token.analytics
  if (!a) {
    return {
      token,
      hasAnalytics: false,
      gated: false,
      whaleOrders: [],
      whaleDirection: 'FLAT',
      whaleNetPct: 0,
      whaleNetFlowUsd: 0,
      whaleTotalNotional: 0,
      totalTapeVolumeUsd: 0,
      whaleVolumeRatioPct: 0,
      largestWhale: null,
      flowDirection: 'FLAT',
      netOrderFlow: 0,
      tradeCount: 0,
      whaleSampleSize: 0,
      accumulation: null,
      alignment: 'NEUTRAL',
    }
  }

  const gated = Boolean(a.whaleGateReason)
  const orders = gated ? [] : a.whaleOrders
  const buyOrders: WhaleOrderSummary[] = []
  const sellOrders: WhaleOrderSummary[] = []

  let buyNotional = 0
  let sellNotional = 0
  let buyShares = 0
  let sellShares = 0
  let largestWhale: WhaleOrderSummary | null = null

  for (const w of orders) {
    const side = normalizeSide(w.side)
    const notional = w.size * w.price
    if (side === 'BUY') {
      buyOrders.push(w)
      buyNotional += notional
      buyShares += w.size
    } else if (side === 'SELL') {
      sellOrders.push(w)
      sellNotional += notional
      sellShares += w.size
    }

    if (
      !largestWhale ||
      w.size > largestWhale.size ||
      (w.size === largestWhale.size && w.modifiedZ > largestWhale.modifiedZ)
    ) {
      largestWhale = w
    }
  }

  const whaleTotalNotional = buyNotional + sellNotional
  const whaleNetFlowUsd = buyNotional - sellNotional
  const netWhaleShares = buyShares - sellShares
  const whaleDirection = directionFromFlow(whaleNetFlowUsd)
  const whaleNetPct = whaleTotalNotional > 0 ? (Math.abs(whaleNetFlowUsd) / whaleTotalNotional) * 100 : 0

  const totalTapeVolumeUsd = a.buyVolume + a.sellVolume
  const flowDirection = directionFromFlow(a.netOrderFlow)

  let accumulation: AccumulationSignal | null = null
  if (!gated) {
    if (buyOrders.length >= 2 && sellOrders.length === 0) {
      accumulation = {
        outcomeName: token.outcomeName,
        side: 'BUY',
        shares: buyShares,
        notional: buyNotional,
        orderCount: buyOrders.length,
        opposingCount: 0,
      }
    } else if (sellOrders.length >= 2 && buyOrders.length === 0) {
      accumulation = {
        outcomeName: token.outcomeName,
        side: 'SELL',
        shares: sellShares,
        notional: sellNotional,
        orderCount: sellOrders.length,
        opposingCount: 0,
      }
    } else if (buyOrders.length >= 2 && netWhaleShares > 0 && whaleNetFlowUsd > 0) {
      accumulation = {
        outcomeName: token.outcomeName,
        side: 'BUY',
        shares: netWhaleShares,
        notional: whaleNetFlowUsd,
        orderCount: buyOrders.length,
        opposingCount: sellOrders.length,
      }
    } else if (sellOrders.length >= 2 && netWhaleShares < 0 && whaleNetFlowUsd < 0) {
      accumulation = {
        outcomeName: token.outcomeName,
        side: 'SELL',
        shares: Math.abs(netWhaleShares),
        notional: Math.abs(whaleNetFlowUsd),
        orderCount: sellOrders.length,
        opposingCount: buyOrders.length,
      }
    }
  }

  return {
    token,
    hasAnalytics: true,
    gated,
    gateReason: a.whaleGateReason,
    whaleOrders: orders,
    whaleDirection,
    whaleNetPct,
    whaleNetFlowUsd,
    whaleTotalNotional,
    totalTapeVolumeUsd,
    whaleVolumeRatioPct: a.whaleActivity,
    largestWhale,
    flowDirection,
    netOrderFlow: a.netOrderFlow,
    tradeCount: a.tradeCount,
    whaleSampleSize: a.whaleSampleSize,
    accumulation,
    alignment: computeAlignment(whaleDirection, flowDirection),
  }
}

// ============================================================================
// SUB-COMPONENTS
// ============================================================================

function DirectionPill({ direction, suffix }: { direction: Direction; suffix?: string }) {
  const s = DIRECTION_STYLES[direction]
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-bold font-mono ${s.badge}`}
    >
      <span>{s.arrow}</span>
      <span>{direction}</span>
      {suffix && <span className="opacity-85">{suffix}</span>}
    </span>
  )
}

function OutcomeWhaleCard({ summary }: { summary: TokenWhaleSummary }) {
  const {
    token,
    hasAnalytics,
    gated,
    gateReason,
    whaleOrders,
    whaleDirection,
    whaleNetPct,
    whaleNetFlowUsd,
    whaleTotalNotional,
    totalTapeVolumeUsd,
    whaleVolumeRatioPct,
    largestWhale,
    tradeCount,
    whaleSampleSize,
  } = summary

  const dirStyle = DIRECTION_STYLES[whaleDirection]
  const noWhales = hasAnalytics && !gated && whaleOrders.length === 0

  return (
    <div className="rounded-xl border border-white/7 bg-linear-to-br from-white/4 to-transparent p-4 flex flex-col gap-3">
      {/* Card Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-xs font-bold uppercase tracking-widest text-sky-300 truncate">
            {token.outcomeName}
          </span>
          {hasAnalytics && (
            <span className="text-[10px] font-mono text-slate-500 shrink-0">
              {whaleSampleSize} sample trades
            </span>
          )}
        </div>
        {hasAnalytics && !gated && whaleOrders.length > 0 && (
          <DirectionPill
            direction={whaleDirection}
            suffix={whaleDirection === 'FLAT' ? undefined : `${fmt(whaleNetPct, 0)}%`}
          />
        )}
      </div>

      {/* State 1: No analytics yet */}
      {!hasAnalytics && (
        <div className="rounded-lg border border-white/5 bg-white/2 px-3 py-4 text-xs text-slate-500 italic">
          Analytics unavailable — waiting for orderbook and trade tape data
        </div>
      )}

      {/* State 2: Sample too small / gated */}
      {hasAnalytics && gated && (
        <div className="rounded-lg border border-amber-400/20 bg-amber-400/5 px-3 py-3 flex items-start gap-2 text-xs leading-relaxed text-amber-300/90">
          <span className="shrink-0">⚠</span>
          <span>{gateReason}</span>
        </div>
      )}

      {/* State 3: Sample sufficient, no whales */}
      {noWhales && (
        <div className="space-y-2.5">
          <div className="rounded-lg border border-white/6 bg-white/2 px-3 py-2.5 text-xs text-slate-400 italic">
            No significant whale orders detected
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div className="rounded-lg border border-white/5 bg-white/2 px-2.5 py-2">
              <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                Whale Vol / Total
              </div>
              <div className="font-mono font-bold text-slate-400 mt-0.5">0%</div>
              <div className="text-[10px] font-mono text-slate-600">
                $0 / {fmtUsd(totalTapeVolumeUsd)}
              </div>
            </div>
            <div className="rounded-lg border border-white/5 bg-white/2 px-2.5 py-2">
              <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                Whales / Trades
              </div>
              <div className="font-mono font-bold text-slate-400 mt-0.5">
                0 / {fmtNum(tradeCount, 0)}
              </div>
              <div className="text-[10px] font-mono text-slate-600">0.0% of prints</div>
            </div>
          </div>
        </div>
      )}

      {/* State 4: Active whale orders */}
      {hasAnalytics && !gated && whaleOrders.length > 0 && (
        <div className="grid grid-cols-2 gap-2">
          {/* Net whale direction */}
          <div className="rounded-lg border border-white/5 bg-white/2 px-3 py-2">
            <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
              Net Whale Flow
            </div>
            <div className={`text-sm font-bold font-mono mt-0.5 ${dirStyle.text}`}>
              {dirStyle.arrow} {whaleDirection === 'FLAT' ? 'BALANCED' : `${fmt(whaleNetPct, 1)}% ${whaleDirection}`}
            </div>
            <div className="text-[10px] font-mono text-slate-500 mt-0.5">
              net {fmtUsd(whaleNetFlowUsd)}
            </div>
          </div>

          {/* Largest whale trade */}
          <div className="rounded-lg border border-white/5 bg-white/2 px-3 py-2">
            <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
              Largest Whale
            </div>
            {largestWhale ? (
              <>
                <div className="text-sm font-bold font-mono text-amber-300 mt-0.5">
                  {fmtNum(largestWhale.size, 0)} sh
                  <span className="text-[11px] text-slate-400 font-normal ml-1">
                    @ {fmt(largestWhale.price, 3)}
                  </span>
                </div>
                <div className="text-[10px] font-mono text-slate-500 mt-0.5">
                  z {fmt(largestWhale.modifiedZ, 1)} · {fmt(largestWhale.sizeVsMedian, 1)}× med
                </div>
              </>
            ) : (
              <div className="text-sm font-mono text-slate-500 mt-0.5">—</div>
            )}
          </div>

          {/* Whale volume / total volume ratio */}
          <div className="rounded-lg border border-white/5 bg-white/2 px-3 py-2">
            <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
              Whale / Total Vol
            </div>
            <div className="text-sm font-bold font-mono text-white mt-0.5">
              {whaleVolumeRatioPct}%
            </div>
            <div className="text-[10px] font-mono text-slate-500 mt-0.5">
              {fmtUsd(whaleTotalNotional)} / {fmtUsd(totalTapeVolumeUsd)}
            </div>
          </div>

          {/* Whale count / total trade count */}
          <div className="rounded-lg border border-white/5 bg-white/2 px-3 py-2">
            <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
              Whales / Trades
            </div>
            <div className="text-sm font-bold font-mono text-white mt-0.5">
              {whaleOrders.length} / {fmtNum(tradeCount, 0)}
            </div>
            <div className="text-[10px] font-mono text-slate-500 mt-0.5">
              {tradeCount > 0 ? `${fmt((whaleOrders.length / tradeCount) * 100, 1)}% of tape` : '—'}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function AccumulationBanner({ signal }: { signal: AccumulationSignal }) {
  const isBuy = signal.side === 'BUY'
  return (
    <div
      className={`rounded-xl border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 ${
        isBuy
          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
          : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
      }`}
    >
      <div className="text-xs font-semibold flex items-center gap-2">
        <span>
          🐋 Whales accumulated <span className="font-mono font-bold">{fmtNum(signal.shares, 0)}</span> shares of{' '}
          <span className="font-bold">{signal.outcomeName}</span> — net{' '}
          <span className={isBuy ? 'text-emerald-300 font-bold' : 'text-rose-300 font-bold'}>
            {signal.side}
          </span>
        </span>
      </div>
      <div className="flex items-center gap-2 text-xs font-mono shrink-0">
        <span
          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-bold border ${
            isBuy
              ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/40'
              : 'bg-rose-500/20 text-rose-300 border-rose-400/40'
          }`}
        >
          {isBuy ? '▲' : '▼'} {fmtUsd(signal.notional)}
        </span>
        <span className="text-[10px] text-slate-400">
          {signal.orderCount} orders{signal.opposingCount > 0 ? ` vs ${signal.opposingCount}` : ''}
        </span>
      </div>
    </div>
  )
}

function AlignmentBadge({ status }: { status: AlignmentStatus }) {
  if (status === 'ALIGNED') {
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold border bg-emerald-500/15 text-emerald-300 border-emerald-400/30">
        ALIGNED ✓
      </span>
    )
  }
  if (status === 'DIVERGENT') {
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold border bg-amber-500/15 text-amber-300 border-amber-400/30">
        DIVERGENT ⚠
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold border bg-white/5 text-slate-400 border-white/10">
      NO DIRECTIONAL SIGNAL
    </span>
  )
}

// ============================================================================
// MAIN COMPONENT
// ============================================================================

export function WhaleAlertPanel({ allTokens, edgeDirection, edgeConviction, walletSkillByToken }: WhaleAlertPanelProps) {
  const summaries = useMemo(() => allTokens.map(summarizeTokenWhales), [allTokens])

  const skillSummary = useMemo(() => {
    if (!walletSkillByToken) return null
    let uniqueWallets = 0
    let makersFiltered = 0
    let washBotsFiltered = 0
    let skillWeightedNetUsd = 0
    let rawNetFlowUsd = 0
    let maxRegimeWeight = 0
    const byWallet = new Map<string, WalletSkillProfile & { outcomeName: string }>()
    const clusters: Array<WalletClusterAlert & { outcomeName: string }> = []
    const freshInsiders: Array<WalletSkillProfile & { outcomeName: string }> = []

    for (const tok of allTokens) {
      const rep = walletSkillByToken[tok.tokenId]
      if (!rep || rep.uniqueWallets === 0) continue
      uniqueWallets += rep.uniqueWallets
      makersFiltered += rep.makersFiltered
      washBotsFiltered += rep.washBotsFiltered
      skillWeightedNetUsd += rep.skillWeightedNetUsd
      rawNetFlowUsd += rep.rawNetFlowUsd
      if (rep.regimeWeight > maxRegimeWeight) maxRegimeWeight = rep.regimeWeight

      for (const w of rep.topWallets) {
        const existing = byWallet.get(w.wallet)
        if (!existing || w.skillScore * Math.sqrt(w.totalUsd) > existing.skillScore * Math.sqrt(existing.totalUsd)) {
          byWallet.set(w.wallet, { ...w, outcomeName: tok.outcomeName })
        }
      }
      for (const c of rep.clusters) clusters.push({ ...c, outcomeName: tok.outcomeName })
      for (const fi of rep.freshInsiders) freshInsiders.push({ ...fi, outcomeName: tok.outcomeName })
    }

    if (uniqueWallets === 0) return null
    const topWallets = Array.from(byWallet.values())
      .sort((a, b) => b.skillScore * Math.sqrt(b.totalUsd) - a.skillScore * Math.sqrt(a.totalUsd))
      .slice(0, 3)

    return {
      uniqueWallets,
      makersFiltered,
      washBotsFiltered,
      skillWeightedNetUsd,
      rawNetFlowUsd,
      regimeWeight: maxRegimeWeight,
      topWallets,
      clusters: clusters.slice(0, 4),
      freshInsiders: freshInsiders.slice(0, 3),
    }
  }, [allTokens, walletSkillByToken])

  const accumulations = useMemo(
    () => summaries.map((s) => s.accumulation).filter((a): a is AccumulationSignal => a !== null),
    [summaries]
  )

  const totalWhaleCount = useMemo(
    () => summaries.reduce((acc, s) => acc + s.whaleOrders.length, 0),
    [summaries]
  )

  const combinedWhalePrints = useMemo(() => {
    const all: (WhaleOrderSummary & { outcomeName: string })[] = []
    for (const s of summaries) {
      if (s.gated) continue
      for (const w of s.whaleOrders) {
        all.push({ ...w, outcomeName: s.token.outcomeName })
      }
    }
    return all.sort((a, b) => b.modifiedZ - a.modifiedZ).slice(0, 8)
  }, [summaries])

  const activeSummaries = useMemo(
    () => summaries.filter((s) => s.hasAnalytics && !s.gated),
    [summaries]
  )

  // Event-wide alignment (aggregated across non-gated tokens)
  const overallAlignment = useMemo(() => {
    let whaleNet = 0
    let flowNet = 0
    let hasWhaleOrders = false
    for (const s of activeSummaries) {
      if (s.whaleOrders.length > 0) hasWhaleOrders = true
      whaleNet += s.whaleNetFlowUsd
      flowNet += s.netOrderFlow
    }
    const whaleDir: Direction = hasWhaleOrders ? directionFromFlow(whaleNet) : 'FLAT'
    const flowDir: Direction = activeSummaries.length > 0 ? directionFromFlow(flowNet) : 'FLAT'
    return {
      whaleDir,
      whaleNet,
      flowDir,
      flowNet,
      status: computeAlignment(whaleDir, flowDir),
    }
  }, [activeSummaries])

  const allMissingAnalytics = allTokens.length === 0 || summaries.every((s) => !s.hasAnalytics)
  const allGated = summaries.length > 0 && summaries.every((s) => s.hasAnalytics && s.gated)

  return (
    <div className="rounded-xl border border-white/7 bg-linear-to-br from-white/4 to-transparent p-4 space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-lg">🐋</span>
          <span className="text-sm font-bold uppercase tracking-[0.18em] text-slate-300">
            Whale Activity Monitor
          </span>
          {!allMissingAnalytics && !allGated && (
            <span className="text-xs px-2 py-0.5 rounded-full bg-amber-400/15 text-amber-300 font-bold font-mono border border-amber-400/25">
              {totalWhaleCount} {totalWhaleCount === 1 ? 'whale' : 'whales'}
            </span>
          )}
        </div>

        {edgeDirection && (
          <div className="flex items-center gap-1.5 text-[11px] font-mono text-slate-400">
            <span className="uppercase tracking-wider text-slate-500">Signal Edge:</span>
            <DirectionPill
              direction={edgeDirection}
              suffix={edgeConviction != null && Number.isFinite(edgeConviction) ? `${Math.round(edgeConviction)}%` : undefined}
            />
          </div>
        )}
      </div>

      {/* Skill-Weighted Smart Money Intelligence (§7.3) */}
      {skillSummary && (
        <div className="rounded-xl border border-emerald-400/20 bg-emerald-500/5 p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-bold uppercase tracking-widest text-emerald-300">
                Skill-Weighted Smart Flow
              </span>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-white/5 text-slate-300 border border-white/10">
                Regime wt {(skillSummary.regimeWeight * 100).toFixed(0)}%
              </span>
            </div>
            <div className="flex items-center gap-3 text-[11px] font-mono">
              <span className={skillSummary.skillWeightedNetUsd >= 0 ? 'text-emerald-300 font-bold' : 'text-rose-300 font-bold'}>
                Skill Net {fmtUsd(skillSummary.skillWeightedNetUsd)}
              </span>
              <span className="text-slate-500">
                Raw {fmtUsd(skillSummary.rawNetFlowUsd)}
              </span>
              {(skillSummary.makersFiltered > 0 || skillSummary.washBotsFiltered > 0) && (
                <span className="text-amber-300/80">
                  Filtered {skillSummary.makersFiltered} MM / {skillSummary.washBotsFiltered} wash
                </span>
              )}
            </div>
          </div>

          {skillSummary.clusters.length > 0 && (
            <div className="space-y-1.5">
              {skillSummary.clusters.map((c) => (
                <div
                  key={`${c.outcomeName}-${c.clusterId}`}
                  className="text-xs px-3 py-1.5 rounded-lg border border-violet-400/30 bg-violet-500/10 text-violet-200 flex flex-wrap items-center justify-between gap-2"
                >
                  <span>
                    <strong>🔗 CLUSTER {c.reason === 'COMMON_FUNDER' ? '(Same Funder)' : '(Co-Timed Split)'}:</strong>{' '}
                    {c.wallets.length} wallets {c.side} {c.outcomeName} @ {fmt(c.avgPrice * 100, 1)}¢ ({fmtUsd(c.totalUsd)})
                  </span>
                  <span className="font-mono text-[10px] opacity-80">
                    avg skill {(c.avgSkill * 100).toFixed(0)}% · {(c.spanMs / 1000).toFixed(1)}s
                  </span>
                </div>
              ))}
            </div>
          )}

          {skillSummary.freshInsiders.length > 0 && (
            <div className="space-y-1.5">
              {skillSummary.freshInsiders.map((fi) => (
                <div
                  key={`fi-${fi.wallet}-${fi.outcomeName}`}
                  className="text-xs px-3 py-1.5 rounded-lg border border-amber-400/35 bg-amber-500/12 text-amber-200 flex items-center justify-between gap-2"
                >
                  <span>
                    <strong>👁 FRESH INSIDER:</strong> {fi.label} — {fi.netUsd >= 0 ? 'BUY' : 'SELL'}{' '}
                    {fi.outcomeName} {fmtUsd(fi.totalUsd)}
                  </span>
                  <span className="font-mono text-[10px]">
                    CLV {fi.clvCents >= 0 ? '+' : ''}{fi.clvCents.toFixed(1)}¢
                  </span>
                </div>
              ))}
            </div>
          )}

          {skillSummary.topWallets.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {skillSummary.topWallets.map((w) => (
                <div
                  key={`${w.wallet}-${w.outcomeName}`}
                  className="rounded-lg border border-white/10 bg-black/25 px-3 py-2 space-y-1"
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="text-xs font-bold text-slate-200 truncate">{w.label}</span>
                    <span
                      className={`text-[9.5px] font-mono px-1.5 py-0.5 rounded border ${
                        w.role === 'SHARP'
                          ? 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30'
                          : w.role === 'FRESH_INSIDER'
                            ? 'bg-violet-500/15 text-violet-300 border-violet-400/30'
                            : 'bg-white/5 text-slate-400 border-white/10'
                      }`}
                    >
                      {w.role}
                    </span>
                  </div>
                  <div className="flex items-center justify-between font-mono text-[11px]">
                    <span className="text-sky-300">Skill {(w.skillScore * 100).toFixed(0)}%</span>
                    <span className={w.clvCents >= 0 ? 'text-emerald-300' : 'text-rose-300'}>
                      CLV {w.clvCents >= 0 ? '+' : ''}{w.clvCents.toFixed(1)}¢
                    </span>
                  </div>
                  <div className="flex items-center justify-between font-mono text-[10px] text-slate-500">
                    <span>{w.outcomeName} · {fmtUsd(w.netUsd)}</span>
                    <span>MM {(w.makerShare * 100).toFixed(0)}%</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Empty state: no tokens / no analytics */}
      {allMissingAnalytics ? (
        <div className="rounded-xl border border-white/6 bg-white/2 px-4 py-6 text-center text-xs text-slate-500 italic">
          No token analytics available yet — waiting for live orderbook & trade tape
        </div>
      ) : (
        <>
          {/* 1. WHALE FLOW SUMMARY CARDS (per outcome) */}
          <div className={`grid gap-3 ${summaries.length > 1 ? 'grid-cols-1 md:grid-cols-2' : 'grid-cols-1'}`}>
            {summaries.map((summary) => (
              <OutcomeWhaleCard key={summary.token.tokenId} summary={summary} />
            ))}
          </div>

          {/* If all outcomes are gated, stop cleanly here without fabricating signals */}
          {!allGated && (
            <>
              {/* 2. ACCUMULATION DETECTOR */}
              <div className="space-y-2">
                <div className="text-[11px] font-bold uppercase tracking-widest text-slate-400">
                  Accumulation Detector
                </div>
                {accumulations.length > 0 ? (
                  <div className="space-y-2">
                    {accumulations.map((acc) => (
                      <AccumulationBanner key={`${acc.outcomeName}-${acc.side}`} signal={acc} />
                    ))}
                  </div>
                ) : (
                  <div className="rounded-xl border border-white/6 bg-white/2 px-3.5 py-2.5 text-xs text-slate-500 italic">
                    {totalWhaleCount === 0
                      ? 'No significant whale orders detected'
                      : 'No multi-order same-side whale accumulation detected'}
                  </div>
                )}
              </div>

              {/* 3. ALIGNMENT INDICATOR */}
              <div className="rounded-xl border border-white/7 bg-white/2 p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-bold uppercase tracking-widest text-slate-400">
                    Whale vs Order Flow Alignment
                  </span>
                  <AlignmentBadge status={overallAlignment.status} />
                </div>

                {totalWhaleCount === 0 ? (
                  <div className="text-xs text-slate-500 italic">
                    No significant whale orders detected — cannot compare whale direction against order flow
                  </div>
                ) : (
                  <div className="space-y-2">
                    {/* Side-by-side overall comparison */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div className="rounded-lg border border-white/6 bg-white/2 px-3 py-2 flex items-center justify-between">
                        <span className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                          Whale Net Direction
                        </span>
                        <DirectionPill
                          direction={overallAlignment.whaleDir}
                          suffix={fmtUsd(overallAlignment.whaleNet)}
                        />
                      </div>
                      <div className="rounded-lg border border-white/6 bg-white/2 px-3 py-2 flex items-center justify-between">
                        <span className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                          Overall Order Flow
                        </span>
                        <DirectionPill
                          direction={overallAlignment.flowDir}
                          suffix={fmtUsd(overallAlignment.flowNet)}
                        />
                      </div>
                    </div>

                    {/* Per-outcome alignment breakdown when multiple active outcomes have whale activity */}
                    {activeSummaries.filter((s) => s.whaleOrders.length > 0).length > 1 && (
                      <div className="pt-1 border-t border-white/5 space-y-1.5">
                        {activeSummaries
                          .filter((s) => s.whaleOrders.length > 0)
                          .map((s) => (
                            <div
                              key={s.token.tokenId}
                              className="flex flex-wrap items-center justify-between gap-2 text-xs"
                            >
                              <span className="font-semibold text-sky-300 min-w-20">
                                {s.token.outcomeName}
                              </span>
                              <div className="flex items-center gap-2 font-mono text-[11px]">
                                <span className={DIRECTION_STYLES[s.whaleDirection].text}>
                                  Whales {DIRECTION_STYLES[s.whaleDirection].arrow} {s.whaleDirection}
                                </span>
                                <span className="text-slate-600">vs</span>
                                <span className={DIRECTION_STYLES[s.flowDirection].text}>
                                  Flow {DIRECTION_STYLES[s.flowDirection].arrow} {s.flowDirection}
                                </span>
                              </div>
                              <AlignmentBadge status={s.alignment} />
                            </div>
                          ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* 4. NOTABLE OUTLIER PRINTS (consolidated from legacy whale list) */}
              {combinedWhalePrints.length > 0 && (
                <div className="rounded-xl border border-amber-400/15 bg-amber-400/3 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-widest text-amber-300">
                      Notable Outlier Prints
                    </span>
                    <span className="text-[10px] font-mono text-slate-500">
                      top {combinedWhalePrints.length} across all outcomes
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {combinedWhalePrints.map((w, idx) => {
                      const side = normalizeSide(w.side)
                      const isBuy = side === 'BUY'
                      const notional = w.size * w.price
                      return (
                        <div
                          key={`${w.outcomeName}-${w.price}-${w.size}-${idx}`}
                          className={`flex items-center justify-between gap-2.5 rounded-lg px-3 py-2 border ${
                            isBuy
                              ? 'bg-emerald-500/8 border-emerald-500/20'
                              : 'bg-rose-500/8 border-rose-500/20'
                          }`}
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className={`text-[10px] font-black font-mono px-1.5 py-0.5 rounded border shrink-0 ${
                                isBuy
                                  ? 'bg-emerald-500/20 text-emerald-200 border-emerald-400/40'
                                  : 'bg-rose-500/20 text-rose-200 border-rose-400/40'
                              }`}
                            >
                              {isBuy ? '▲' : '▼'} {w.side}
                            </span>
                            <div className="min-w-0">
                              <div className="text-xs font-bold text-slate-200 truncate">
                                {w.outcomeName}
                              </div>
                              <div className="text-[10px] font-mono text-slate-400">
                                {fmtNum(w.size, 0)} sh @ {fmt(w.price, 3)} ·{' '}
                                <span className="text-white font-semibold">{fmtUsd(notional)}</span>
                              </div>
                            </div>
                          </div>
                          <div className="text-right shrink-0 font-mono">
                            <div className="text-xs font-bold text-amber-300">{fmt(w.sizeVsMedian, 1)}×</div>
                            <div className="text-[9px] text-slate-500">z {fmt(w.modifiedZ, 1)}</div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  )
}
