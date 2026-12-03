'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { LiveOrderbookResponse, LiveMarketData } from '../../pages/api/live-orderbook'
import type { TopHoldersResponse, TopHolder } from '../../pages/api/top-holders'
import { OrderbookGraph } from './OrderbookGraph'
import { LiveProbabilityCurve } from './LiveProbabilityCurve'
import { WhaleAlertPanel } from './WhaleAlertPanel'
import { EsportsStreamPlayer, type StreamSourceItem, type LiveMatchTelemetry } from './EsportsStreamPlayer'
import { usePolymarketLiveStream, type LiveTradeTick } from '../hooks/usePolymarketLiveStream'
import { usePolymarketSportsStream } from '../hooks/usePolymarketSportsStream'
import { useBo3LiveStream } from '../hooks/useBo3LiveStream'
import { useLiveQuantDecision, type LiveRobustStats } from '../hooks/useLiveQuantDecision'
import type { EdgeDetectorResult } from '../engines/edge-detector'
import type { EventReactionWindow } from '../engines/quant-alpha'
import type { MarkoutSummary } from '../engines/markouts'
import type { FeedLagStats } from '../engines/feed-lag'
import type { TruthEstimate } from '../engines/truth-engine'
import type { PriceDriversReport } from '../engines/factor-attribution'
import type { BehaviouralBiasReport } from '../engines/behavioural-biases'
import type { NegRiskConsistencyReport } from '../engines/cross-venue-negrisk'
import type { MakerQuotePlan } from '../engines/market-maker'
import { OrderBookAnalytics } from '../types'
import { APIResponse } from '../types'

// ── Utility helpers ────────────────────────────────────────────────────────────

function fmt(n: number | null | undefined, dec = 2): string {
  if (n == null || !Number.isFinite(n)) return '—'
  return n.toFixed(dec)
}
function fmtPct(n: number | null | undefined, dec = 1): string {
  if (n == null || !Number.isFinite(n)) return '—'
  return `${(n * 100).toFixed(dec)}%`
}
function fmtUsd(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—'
  if (Math.abs(n) >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`
  if (Math.abs(n) >= 1_000) return `$${(n / 1_000).toFixed(1)}K`
  return `$${n.toFixed(0)}`
}

// ── Pulse dot ─────────────────────────────────────────────────────────────────
function LiveDot({ active }: { active: boolean }) {
  return (
    <span className="relative flex h-2 w-2">
      {active && (
        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
      )}
      <span className={`relative inline-flex rounded-full h-2 w-2 ${active ? 'bg-emerald-400' : 'bg-slate-600'}`} />
    </span>
  )
}

// ── Metric card ───────────────────────────────────────────────────────────────
interface MetricCardProps {
  label: string
  value: string
  sub?: string
  tone?: 'green' | 'red' | 'amber' | 'sky' | 'purple' | 'neutral'
  icon?: string
  large?: boolean
}
function MetricCard({ label, value, sub, tone = 'neutral', icon, large }: MetricCardProps) {
  const colors: Record<string, string> = {
    green: 'text-emerald-300',
    red: 'text-rose-400',
    amber: 'text-amber-300',
    sky: 'text-sky-300',
    purple: 'text-violet-300',
    neutral: 'text-white',
  }
  const glows: Record<string, string> = {
    green: 'shadow-emerald-400/5',
    red: 'shadow-rose-400/5',
    amber: 'shadow-amber-400/5',
    sky: 'shadow-sky-400/5',
    purple: 'shadow-violet-400/5',
    neutral: '',
  }
  return (
    <div
      className={`rounded-xl border border-white/7 bg-linear-to-br from-white/4 to-transparent p-3.5 shadow-lg ${glows[tone]} flex flex-col gap-1.5`}
    >
      <div className="flex items-center gap-1.5">
        {icon && <span className="text-base">{icon}</span>}
        <span className="text-xs uppercase tracking-widest text-slate-500 font-semibold">{label}</span>
      </div>
      <div className={`${large ? 'text-2xl' : 'text-base'} font-bold font-mono ${colors[tone]}`}>{value}</div>
      {sub && <div className="text-xs text-slate-500 font-mono">{sub}</div>}
    </div>
  )
}

// ── Section title ─────────────────────────────────────────────────────────────
function SectionTitle({ children, icon }: { children: React.ReactNode; icon?: string }) {
  return (
    <div className="flex items-center gap-2 mb-4">
      {icon && <span className="text-lg">{icon}</span>}
      <span className="text-sm font-bold uppercase tracking-[0.18em] text-slate-300">{children}</span>
      <div className="flex-1 h-px bg-white/8" />
    </div>
  )
}

// ── Cost ladder ───────────────────────────────────────────────────────────────
/**
 * What it costs to get in and back out at each size.
 *
 * Replaces the slippage table, which showed the same percentage at every rung on a
 * thin book — 75.563% at $100 and at $5,000 alike — because the old walk consumed
 * the whole book for every size and reported the whole-book VWAP as the cost. A size
 * real depth cannot fill now says so, with the fillable fraction attached, instead
 * of quoting a number for a trade that would not happen.
 */
function CostLadder({ a }: { a: OrderBookAnalytics }) {
  const cents = (v: number | null) => (v == null ? '—' : `${fmt(v, 2)}¢`)
  const tone = (v: number | null) =>
    v == null ? 'text-slate-600' : v > 4 ? 'text-rose-400' : v > 1.5 ? 'text-amber-300' : 'text-emerald-300'

  return (
    <div className="rounded-xl border border-white/7 bg-linear-to-br from-white/4 to-transparent p-4">
      <div className="flex items-baseline gap-2 mb-1">
        <div className="text-xs uppercase tracking-widest text-slate-400 font-bold">Cost to Trade</div>
        <div className="text-[10px] text-slate-500">cents vs fair value</div>
      </div>
      <div className="text-[10px] text-slate-500 mb-3">
        {a.maxTradeableUsd > 0
          ? `Largest size this book round-trips in full: $${a.maxTradeableUsd.toLocaleString()}`
          : 'This book cannot round-trip even the smallest size on the ladder'}
      </div>
      <div className="grid grid-cols-[3.5rem_1fr_1fr_1fr] gap-x-2 text-[10px] text-slate-400 mb-2 font-bold uppercase tracking-wider">
        <span>Size</span>
        <span className="text-right text-emerald-400">▲ Buy</span>
        <span className="text-right text-rose-400">▼ Sell</span>
        <span className="text-right text-sky-400">Round trip</span>
      </div>
      {a.costLadder.map((r) => (
        <div key={r.sizeUsd} className="border-t border-white/5 py-1.5">
          <div className="grid grid-cols-[3.5rem_1fr_1fr_1fr] gap-x-2 text-sm font-mono items-center">
            <span className="text-slate-200 font-semibold">
              {r.sizeUsd >= 1000 ? `$${r.sizeUsd / 1000}K` : `$${r.sizeUsd}`}
            </span>
            <span className={`text-right font-bold ${tone(r.buyCostCents)}`}>{cents(r.buyCostCents)}</span>
            <span className={`text-right font-bold ${tone(r.sellCostCents)}`}>{cents(r.sellCostCents)}</span>
            <span className={`text-right font-bold ${tone(r.roundTripCents)}`}>{cents(r.roundTripCents)}</span>
          </div>
          {!r.tradeable && (
            <div className="mt-1 flex items-start gap-1.5 text-[10px] leading-snug text-amber-300/80">
              <span className="shrink-0">⚠</span>
              <span>
                {r.reason ?? 'not fillable'}
                {(r.buyFillRatio < 0.999 || r.sellFillRatio < 0.999) && (
                  <span className="text-slate-500">
                    {' '}· asks fill {fmtPct(r.buyFillRatio * 100, 0)}, bids fill {fmtPct(r.sellFillRatio * 100, 0)}
                  </span>
                )}
              </span>
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

// ── Live 50ms Execution & Latency Trigger Terminal ────────────────────────────
function LiveExecutionTerminal({
  outcomeName,
  edge,
  reactionWindow,
  markoutSummary,
  feedLag,
  truthEstimate,
  sessionHitRate,
  sessionSamples,
  bankrollUsd,
  maxTradeUsd,
  onChangeBankroll,
  onChangeMaxTrade,
}: {
  outcomeName: string
  edge: EdgeDetectorResult | null
  reactionWindow: EventReactionWindow | null
  markoutSummary?: MarkoutSummary | null
  feedLag?: FeedLagStats | null
  truthEstimate?: TruthEstimate | null
  sessionHitRate: number | null
  sessionSamples: number
  bankrollUsd: number
  maxTradeUsd: number
  onChangeBankroll: (v: number) => void
  onChangeMaxTrade: (v: number) => void
}) {
  if (!edge) return null
  const exec = edge.execution
  const isBuy = exec.direction === 'BUY'
  const isSell = exec.direction === 'SELL'

  const windowBadge = (() => {
    if (!reactionWindow) return null
    switch (reactionWindow.state) {
      case 'SNIPE_OPEN':
        return {
          cls: 'border-emerald-400/50 bg-emerald-500/20 text-emerald-200 animate-pulse',
          label: `⚡ SNIPE WINDOW OPEN${reactionWindow.msSinceEvent != null ? ` · ${(reactionWindow.msSinceEvent / 1000).toFixed(1)}s` : ''}`,
        }
      case 'MAKERS_FADED':
        return {
          cls: 'border-amber-400/45 bg-amber-500/15 text-amber-200',
          label: '🛡 MAKERS FADED — POST PASSIVE',
        }
      case 'MODEL_EDGE':
        if (truthEstimate && !truthEstimate.dislocationAuthorized) {
          return {
            cls: 'border-amber-400/40 bg-amber-500/15 text-amber-200',
            label: `⚠ UNVERIFIED MODEL Δ (+${reactionWindow.edgeCents.toFixed(1)}¢)`,
          }
        }
        if (feedLag?.status === 'BOOK_LEADS') {
          return {
            cls: 'border-amber-400/40 bg-amber-500/15 text-amber-200',
            label: `⚠ MODEL LAGS BOOK (+${reactionWindow.edgeCents.toFixed(1)}¢)`,
          }
        }
        return {
          cls: 'border-sky-400/40 bg-sky-500/15 text-sky-200',
          label: `🎯 MODEL DISLOCATION (+${reactionWindow.edgeCents.toFixed(1)}¢)`,
        }
      case 'PRICED_IN':
        return {
          cls: 'border-slate-500/30 bg-slate-500/15 text-slate-300',
          label: '✓ PRICED INTO BOOK',
        }
      default:
        return {
          cls: 'border-white/10 bg-white/5 text-slate-400',
          label: '— MONITORING TAPE',
        }
    }
  })()

  return (
    <div
      className={`rounded-2xl border p-4 shadow-xl space-y-3 ${
        isBuy
          ? 'border-emerald-400/40 bg-linear-to-r from-emerald-500/12 via-white/3 to-transparent'
          : isSell
            ? 'border-rose-400/40 bg-linear-to-r from-rose-500/12 via-white/3 to-transparent'
            : 'border-white/10 bg-white/3'
      }`}
    >
      {/* Top row: Verdict + Timing Window + Bankroll Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[10px] uppercase tracking-[0.2em] text-slate-400 font-bold">
            Live Verdict · <span className="text-sky-300">{outcomeName}</span>
          </span>
          <span
            className={`px-3 py-1 rounded-lg border font-mono text-xs font-black tracking-wider ${
              isBuy
                ? 'border-emerald-400/50 bg-emerald-500/25 text-emerald-200'
                : isSell
                  ? 'border-rose-400/50 bg-rose-500/25 text-rose-200'
                  : 'border-slate-500/30 bg-slate-500/15 text-slate-300'
            }`}
          >
            {exec.action.replace('_', ' ')}
          </span>
          {exec.action !== 'NO_TRADE' && (
            <span className="font-mono text-base font-black text-white">
              @ {(exec.targetPrice * 100).toFixed(1)}¢
            </span>
          )}
          {exec.route === 'COMPLEMENT' && (
            <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-violet-500/20 border border-violet-400/35 text-violet-200">
              VIA COMPLEMENT (NO)
            </span>
          )}
          {windowBadge && (
            <span className={`text-[10px] font-mono font-bold px-2.5 py-0.5 rounded-full border ${windowBadge.cls}`}>
              {windowBadge.label}
            </span>
          )}
          {exec.feeRateBps != null && (
            <span
              className="text-[10px] font-mono px-2 py-0.5 rounded border border-white/10 bg-white/5 text-slate-300"
              title="Polymarket quadratic taker fee rate: fee = shares * feeRate * p * (1 - p)"
            >
              {exec.feeRateBps > 0 ? `Fee ${(exec.feeRateBps / 100).toFixed(1)}%` : '0% Fee'}
            </span>
          )}
          {(exec.secondsDelay ?? 0) > 0 && (
            <span
              className="text-[10px] font-mono font-bold px-2 py-0.5 rounded border border-amber-400/40 bg-amber-500/15 text-amber-200"
              title="In-play marketable order delay locks takers while makers can cancel"
            >
              ⏱ Delay {exec.secondsDelay}s
            </span>
          )}
          {exec.displayedPriceMode === 'LAST_TRADE' && (
            <span
              className="text-[10px] font-mono font-bold px-2 py-0.5 rounded border border-rose-400/40 bg-rose-500/15 text-rose-200"
              title="Spread > 10¢: Polymarket public chart displays Last Trade instead of Midpoint (chart-paint risk)"
            >
              Chart: Last Trade (&gt;10¢ spread)
            </span>
          )}
          {feedLag && (
            <span
              className={`text-[10px] font-mono px-2 py-0.5 rounded border ${
                feedLag.status === 'FEED_LEADS'
                  ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200 font-bold'
                  : feedLag.status === 'BOOK_LEADS'
                    ? 'border-rose-400/40 bg-rose-500/15 text-rose-200 font-bold'
                    : feedLag.status === 'SYNCED'
                      ? 'border-sky-400/35 bg-sky-500/15 text-sky-200'
                      : 'border-white/10 bg-white/5 text-slate-400'
              }`}
              title="Measured lag between live score-feed updates and CLOB midpoint jumps (t_book - t_feed)"
            >
              {feedLag.badgeText}
            </span>
          )}
          {truthEstimate && (
            <span
              className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded border ${
                truthEstimate.regime === 'EVENT_SHOCK'
                  ? 'border-rose-400/40 bg-rose-500/15 text-rose-200'
                  : truthEstimate.regime === 'SETTLING' || truthEstimate.regime === 'RESOLVED'
                    ? 'border-slate-500/35 bg-slate-500/15 text-slate-300'
                    : truthEstimate.regime === 'LIVE_CALM'
                      ? 'border-emerald-400/35 bg-emerald-500/12 text-emerald-200'
                      : 'border-sky-400/30 bg-sky-500/12 text-sky-200'
              }`}
              title={truthEstimate.regimeReason}
            >
              {truthEstimate.regime.replace('_', ' ')}
            </span>
          )}
        </div>

        {/* Inline Quarter-Kelly sizing inputs + Live Session Hit Rate */}
        <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
          {sessionSamples > 0 && sessionHitRate != null && (
            <span
              className={`px-2 py-0.5 rounded border ${
                sessionHitRate >= 55
                  ? 'border-emerald-400/30 bg-emerald-500/10 text-emerald-300'
                  : 'border-amber-400/30 bg-amber-500/10 text-amber-300'
              }`}
              title="Real in-session 10-30s directional lead-lag accuracy on this match"
            >
              Lead Hit {sessionHitRate.toFixed(0)}% ({sessionSamples})
            </span>
          )}
          <label className="flex items-center gap-1 text-slate-400 bg-black/25 px-2 py-1 rounded-lg border border-white/8">
            <span>Bankroll $</span>
            <input
              type="number"
              min={25}
              max={100000}
              step={25}
              value={bankrollUsd}
              onChange={(e) => onChangeBankroll(Math.max(25, Number(e.target.value) || 250))}
              className="w-16 bg-transparent text-white font-bold focus:outline-none text-right"
            />
          </label>
          <label className="flex items-center gap-1 text-slate-400 bg-black/25 px-2 py-1 rounded-lg border border-white/8">
            <span>Max $</span>
            <input
              type="number"
              min={5}
              max={25000}
              step={5}
              value={maxTradeUsd}
              onChange={(e) => onChangeMaxTrade(Math.max(5, Number(e.target.value) || 50))}
              className="w-14 bg-transparent text-white font-bold focus:outline-none text-right"
            />
          </label>
        </div>
      </div>

      {/* Action Metrics Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 font-mono">
        <div className="rounded-xl border border-white/7 bg-black/25 px-3 py-2">
          <div className="text-[9px] uppercase tracking-wider text-slate-500">
            {truthEstimate ? 'Truth Fair (80% CI)' : 'Fair Value'}
          </div>
          <div className="text-sm font-bold text-purple-300">{(exec.fairProb * 100).toFixed(1)}¢</div>
          {truthEstimate && (
            <div className="text-[9px] text-slate-400">
              ±{truthEstimate.sigmaCents.toFixed(1)}¢ [{(truthEstimate.ci80[0] * 100).toFixed(0)}–{(truthEstimate.ci80[1] * 100).toFixed(0)}¢]
            </div>
          )}
        </div>
        <div className="rounded-xl border border-white/7 bg-black/25 px-3 py-2">
          <div className="text-[9px] uppercase tracking-wider text-slate-500">Exec VWAP</div>
          <div className="text-sm font-bold text-white">
            {(exec.executableVwap * 100).toFixed(1)}¢
            {exec.slippageCents > 0.05 && (
              <span className="text-[10px] text-amber-300 ml-1">(+{exec.slippageCents.toFixed(1)}¢)</span>
            )}
          </div>
        </div>
        <div className="rounded-xl border border-white/7 bg-black/25 px-3 py-2">
          <div className="text-[9px] uppercase tracking-wider text-slate-500">Net Edge</div>
          <div
            className={`text-sm font-bold ${
              exec.netEdgeCents >= 1.5 ? 'text-emerald-300' : exec.netEdgeCents > 0 ? 'text-amber-300' : 'text-slate-500'
            }`}
          >
            {exec.netEdgeCents >= 0 ? '+' : ''}{exec.netEdgeCents.toFixed(2)}¢
          </div>
        </div>
        <div className="rounded-xl border border-white/7 bg-black/25 px-3 py-2">
          <div className="text-[9px] uppercase tracking-wider text-slate-500">Quarter-Kelly</div>
          <div className="text-sm font-bold text-sky-300">
            {exec.recommendedUsd > 0 ? `$${exec.recommendedUsd}` : '—'}
          </div>
          <div className="text-[9px] text-slate-500">Touch ${exec.fillableNearTouchUsd.toFixed(0)}</div>
        </div>
        <div className="rounded-xl border border-white/7 bg-black/25 px-3 py-2">
          <div className="text-[9px] uppercase tracking-wider text-slate-500">Target / Stop</div>
          <div className="text-xs font-bold text-slate-200">
            {exec.takeProfitPrice != null ? `${(exec.takeProfitPrice * 100).toFixed(1)}¢` : '—'}
            <span className="text-slate-500"> / </span>
            <span className="text-rose-300">
              {exec.invalidationPrice != null ? `${(exec.invalidationPrice * 100).toFixed(1)}¢` : '—'}
            </span>
          </div>
        </div>
        <div className="rounded-xl border border-white/7 bg-black/25 px-3 py-2">
          <div className="text-[9px] uppercase tracking-wider text-slate-500">Toxicity Gate</div>
          {markoutSummary?.available ? (
            <>
              <div
                className={`text-xs font-bold ${
                  exec.vpinRegime === 'TOXIC_TAKER_ONLY' || exec.vpinRegime === 'CHAOS_STAND_ASIDE'
                    ? 'text-rose-300'
                    : exec.vpinRegime === 'CALM_MAKER'
                      ? 'text-emerald-300'
                      : 'text-amber-300'
                }`}
              >
                {exec.vpinRegime.replace(/_/g, ' ')}
              </div>
              <div className="text-[9px] text-slate-500">
                {markoutSummary.primaryHorizon} mk {markoutSummary.primaryMeanCents >= 0 ? '+' : ''}
                {markoutSummary.primaryMeanCents.toFixed(2)}¢ · P{markoutSummary.toxicityPercentile.toFixed(0)}
              </div>
            </>
          ) : markoutSummary ? (
            <>
              <div className="text-xs font-bold text-slate-300">WARMING UP</div>
              <div className="text-[9px] text-slate-500">
                {markoutSummary.totalScoredPrimary}/4 fills scored
              </div>
            </>
          ) : (
            <>
              <div
                className={`text-xs font-bold ${
                  exec.vpinRegime === 'TOXIC_TAKER_ONLY' || exec.vpinRegime === 'CHAOS_STAND_ASIDE'
                    ? 'text-rose-300'
                    : exec.vpinRegime === 'CALM_MAKER'
                      ? 'text-emerald-300'
                      : 'text-amber-300'
                }`}
              >
                {exec.vpinRegime.replace(/_/g, ' ')}
              </div>
              <div className="text-[9px] text-slate-500">VPIN {(edge.vpin * 100).toFixed(0)}%</div>
            </>
          )}
        </div>
      </div>

      {/* Rationale + Truth Sources + Latency Context */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-300 pt-1 border-t border-white/6">
        <span>{exec.rationale}</span>
        <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono">
          {truthEstimate && truthEstimate.sources.length > 0 && (
            <span className="text-purple-300/85">
              Truth:{' '}
              {truthEstimate.sources
                .slice(0, 3)
                .map((s) => `${s.name.replace('_', ' ')} ${(s.weight * 100).toFixed(0)}%`)
                .join(' · ')}
            </span>
          )}
          {reactionWindow && reactionWindow.state !== 'IDLE' && (
            <span className="text-sky-300">{reactionWindow.detail}</span>
          )}
        </div>
      </div>
    </div>
  )
}

// ── Streamlined Microstructure Alpha & Execution Cost Panel ───────────────────
function MicrostructureAlphaPanel({
  a,
  edge,
  cancelSkew = 0,
  markoutSummary,
  robustStats,
  priceDrivers,
  makerPlan,
  negRiskReport,
  behaviouralBias,
  debugMode = false,
}: {
  a: OrderBookAnalytics
  edge: EdgeDetectorResult | null
  cancelSkew?: number
  markoutSummary?: MarkoutSummary | null
  robustStats?: LiveRobustStats | null
  priceDrivers?: PriceDriversReport | null
  makerPlan?: MakerQuotePlan | null
  negRiskReport?: NegRiskConsistencyReport | null
  behaviouralBias?: BehaviouralBiasReport | null
  debugMode?: boolean
}) {
  const [showDiagnostics, setShowDiagnostics] = useState(false)
  const showFeatureHealth = showDiagnostics || debugMode
  const admittedCount =
    priceDrivers?.allFeatureHealth.filter((f) => f.status === 'ADMITTED').length ?? 0

  const ofiTerm = edge?.terms.find((t) => t.name === 'bookPressureGradient')
  const hawkesTerm = edge?.terms.find((t) => t.name === 'tradeArrivalIntensity')
  const kyleTerm = edge?.terms.find((t) => t.name === 'priceVolumeDivergence')

  const bidSpoofScore = edge?.bidSpoofScore ?? 0
  const askSpoofScore = edge?.askSpoofScore ?? 0
  const absorptionDir = edge?.absorption.direction ?? 'NONE'
  const spoofMax = Math.max(bidSpoofScore, askSpoofScore)
  const makerPullSide = robustStats && robustStats.makerPullSide !== 'NONE' ? robustStats.makerPullSide : null

  const spoofLabel =
    spoofMax >= 0.45
      ? bidSpoofScore >= askSpoofScore
        ? 'BID SPOOF TRAP'
        : 'ASK SPOOF TRAP'
      : makerPullSide
        ? `MAKER PULL (${makerPullSide})`
        : absorptionDir !== 'NONE'
          ? `${absorptionDir} ICEBERG`
          : 'CLEAN BOOK'

  const ofiVal = ofiTerm?.available ? ofiTerm.value : 0
  const hawkesVal = hawkesTerm?.available ? hawkesTerm.value : 0

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <SectionTitle icon="🔬">Live Microstructure & Liquidity</SectionTitle>
        {(priceDrivers || edge) && (
          <button
            onClick={() => setShowDiagnostics((s) => !s)}
            className="mb-4 text-[11px] font-mono px-2.5 py-1 rounded-lg border border-white/10 bg-white/4 text-slate-300 hover:text-white hover:bg-white/8 cursor-pointer transition shrink-0"
          >
            {showFeatureHealth
              ? 'Hide Feature Health ▲'
              : `Feature Health (${admittedCount}/7) ▼`}
          </button>
        )}
      </div>

      {/* 4 Non-Redundant Institutional Alpha Gauges */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <MetricCard
          label="Spoof-Adj L1–L5 OFI"
          value={
            robustStats
              ? `OFI z ${robustStats.ofiZScore >= 0 ? '+' : ''}${robustStats.ofiZScore.toFixed(2)}`
              : ofiTerm?.available
                ? `${ofiVal >= 0 ? '+' : ''}${(ofiVal * 100).toFixed(0)}%`
                : '—'
          }
          sub={
            robustStats
              ? `Micro ${robustStats.microMinusMidCents >= 0 ? '+' : ''}${robustStats.microMinusMidCents.toFixed(2)}¢ · Trust ${(robustStats.trust * 100).toFixed(0)}% · Farm ${(robustStats.rewardFarmShare * 100).toFixed(0)}%`
              : Math.abs(cancelSkew) >= 0.15
                ? `${cancelSkew > 0 ? 'Asks pulling' : 'Bids pulling'} (${(cancelSkew * 100).toFixed(0)}%)`
                : ofiTerm?.detail ?? 'Awaiting book deltas'
          }
          tone={
            robustStats
              ? !robustStats.trusted
                ? 'amber'
                : robustStats.ofiZScore > 1.2 || robustStats.robustImbalance > 0.15
                  ? 'green'
                  : robustStats.ofiZScore < -1.2 || robustStats.robustImbalance < -0.15
                    ? 'red'
                    : 'neutral'
              : ofiVal > 0.15
                ? 'green'
                : ofiVal < -0.15
                  ? 'red'
                  : 'neutral'
          }
          icon={
            (robustStats ? robustStats.ofiZScore : ofiVal) > 0.15
              ? '🟢'
              : (robustStats ? robustStats.ofiZScore : ofiVal) < -0.15
                ? '🔴'
                : '⚖️'
          }
        />
        <MetricCard
          label="5s / 30s Markout Toxicity"
          value={
            markoutSummary?.available
              ? `${markoutSummary.primaryMeanCents >= 0 ? '+' : ''}${markoutSummary.primaryMeanCents.toFixed(2)}¢`
              : 'Warming up'
          }
          sub={
            markoutSummary?.available
              ? `${markoutSummary.primaryHorizon} · P${markoutSummary.toxicityPercentile.toFixed(0)} · AS ${markoutSummary.adverseSelectionCents.toFixed(2)}¢ (${markoutSummary.totalScoredPrimary} fills)`
              : `Scoring 5s/30s trade markouts (${markoutSummary?.totalScoredPrimary ?? 0}/4)`
          }
          tone={
            !markoutSummary?.available
              ? 'neutral'
              : markoutSummary.primaryMeanCents >= 0.6
                ? 'red'
                : markoutSummary.primaryMeanCents <= 0.1
                  ? 'green'
                  : 'amber'
          }
          icon="⚡"
        />
        <MetricCard
          label="Hawkes Burst & Clusters"
          value={hawkesTerm?.available ? `${hawkesVal >= 0 ? '+' : ''}${(hawkesVal * 100).toFixed(0)}%` : '—'}
          sub={
            edge
              ? `${edge.metaOrders.length} split cluster(s) · ${hawkesTerm?.detail.split('·')[1]?.trim() ?? 'tape speed'}`
              : 'Need >= 3 trades'
          }
          tone={hawkesVal > 0.15 ? 'green' : hawkesVal < -0.15 ? 'red' : 'neutral'}
          icon="🔥"
        />
        <MetricCard
          label="Microstructure Guard"
          value={spoofLabel}
          sub={
            spoofMax >= 0.45
              ? 'Flash-wall pulled without fills — penalized'
              : makerPullSide
                ? `Unfilled >55% ${makerPullSide.toLowerCase()} depth pulled in <500ms`
                : absorptionDir !== 'NONE'
                  ? `Resting touch soaking flow @ ${edge?.absorption.price?.toFixed(3)}`
                  : kyleTerm?.available
                    ? kyleTerm.detail
                    : 'No flash-wall spoofs detected'
          }
          tone={spoofMax >= 0.45 || makerPullSide ? 'red' : absorptionDir !== 'NONE' ? 'amber' : 'green'}
          icon="🛡"
        />
      </div>

      {/* Price Drivers Strip (§5.2) */}
      {priceDrivers && (
        <div className="rounded-xl border border-white/10 bg-black/25 p-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 font-mono">
              <span className="font-semibold text-slate-200">
                Last {priceDrivers.windowSec}s move:{' '}
                <span
                  className={
                    priceDrivers.totalMoveCents >= 0 ? 'text-emerald-300' : 'text-rose-300'
                  }
                >
                  {priceDrivers.totalMoveCents >= 0 ? '+' : ''}
                  {priceDrivers.totalMoveCents.toFixed(1)}¢
                </span>
              </span>
              <span className="text-slate-400">
                · Explained {priceDrivers.explainedPct.toFixed(0)}%
              </span>
              <span className="text-slate-500">
                {priceDrivers.warmingUp
                  ? `· Warming up (${priceDrivers.barsCollected}/${priceDrivers.minBarsRequired}s)`
                  : `· OOS R² ${priceDrivers.modelR2Oos.toFixed(2)} (${priceDrivers.activeHorizonSec}s)`}
              </span>
            </div>
            {priceDrivers.privateInfoWarning && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-bold border border-amber-400/35 bg-amber-500/15 text-amber-200">
                ⚠ Private Info Risk ({(priceDrivers.unexplainedShare * 100).toFixed(0)}% unexplained)
              </span>
            )}
          </div>

          {(() => {
            const maxAbs = Math.max(
              0.5,
              Math.abs(priceDrivers.unexplainedCents),
              ...priceDrivers.drivers.map((d) => Math.abs(d.contributionCents))
            )
            return (
              <div className="space-y-1.5 font-mono text-[11px]">
                {priceDrivers.drivers.map((d) => {
                  const pct = Math.min(100, (Math.abs(d.contributionCents) / maxAbs) * 100)
                  const pos = d.contributionCents >= 0
                  return (
                    <div key={d.id} className="grid grid-cols-12 items-center gap-2">
                      <span className="col-span-3 sm:col-span-2 text-slate-300 truncate">
                        {d.label}
                      </span>
                      <span
                        className={`col-span-2 text-right font-semibold ${
                          pos ? 'text-emerald-300' : 'text-rose-300'
                        }`}
                      >
                        {pos ? '+' : ''}
                        {d.contributionCents.toFixed(1)}¢
                      </span>
                      <div className="col-span-4 sm:col-span-5 h-2 rounded bg-white/5 overflow-hidden">
                        <div
                          className={`h-full rounded ${
                            pos ? 'bg-emerald-400/75' : 'bg-rose-400/75'
                          }`}
                          style={{ width: `${pct.toFixed(1)}%` }}
                        />
                      </div>
                      <span className="col-span-3 text-[10px] text-slate-500 truncate">
                        {d.leadMs > 0
                          ? `(leads by ${(d.leadMs / 1000).toFixed(1)}s)`
                          : d.status === 'WARMING_UP'
                            ? 'provisional'
                            : 'concurrent'}
                      </span>
                    </div>
                  )
                })}

                <div className="grid grid-cols-12 items-center gap-2 pt-0.5 border-t border-white/5">
                  <span className="col-span-3 sm:col-span-2 text-slate-400">Unexplained</span>
                  <span
                    className={`col-span-2 text-right font-semibold ${
                      priceDrivers.privateInfoWarning ? 'text-amber-300' : 'text-slate-400'
                    }`}
                  >
                    {priceDrivers.unexplainedCents >= 0 ? '+' : ''}
                    {priceDrivers.unexplainedCents.toFixed(1)}¢
                  </span>
                  <div className="col-span-4 sm:col-span-5 h-2 rounded bg-white/5 overflow-hidden">
                    <div
                      className={`h-full rounded ${
                        priceDrivers.privateInfoWarning ? 'bg-amber-400/80' : 'bg-slate-400/50'
                      }`}
                      style={{
                        width: `${Math.min(100, (Math.abs(priceDrivers.unexplainedCents) / maxAbs) * 100).toFixed(1)}%`,
                      }}
                    />
                  </div>
                  <span className="col-span-3 text-[10px] text-amber-300/80 truncate">
                    {priceDrivers.privateInfoWarning
                      ? 'unmonitored info — stand aside'
                      : `${(priceDrivers.unexplainedShare * 100).toFixed(0)}% residual`}
                  </span>
                </div>
              </div>
            )
          })()}
        </div>
      )}

      {/* Feature Health Table (§9, expanded automatically on ?debug=1) + Alerts */}
      {showFeatureHealth && (
        <div className="rounded-xl border border-white/10 bg-black/25 p-4 space-y-3">
          {edge && edge.alerts.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">Active Alerts</div>
              {edge.alerts.map((al, i) => (
                <div
                  key={`${al.type}-${i}`}
                  className="text-xs px-3 py-1.5 rounded-lg border border-amber-400/25 bg-amber-500/8 text-amber-200 flex justify-between gap-2"
                >
                  <span><strong>{al.type}:</strong> {al.message}</span>
                  <span className="font-mono text-[10px] opacity-75 shrink-0">{al.severity}</span>
                </div>
              ))}
            </div>
          )}

          {priceDrivers && (
            <div className="overflow-x-auto">
              <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-2">
                Feature Admission Health (Purged Walk-Forward CV & Lead-Lag Gate)
              </div>
              <table className="w-full text-left font-mono text-[11px] border-collapse">
                <thead>
                  <tr className="text-slate-400 border-b border-white/10">
                    <th className="py-1.5 pr-3">Factor</th>
                    <th className="py-1.5 pr-3">Status</th>
                    <th className="py-1.5 pr-3 text-right">IC</th>
                    <th className="py-1.5 pr-3 text-right">t-stat</th>
                    <th className="py-1.5 pr-3 text-right">Lead</th>
                    <th className="py-1.5 pr-3 text-right">Inc. R²</th>
                    <th className="py-1.5">Notes</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {priceDrivers.allFeatureHealth.map((f) => (
                    <tr key={f.id} className={f.status === 'DEMOTED' ? 'opacity-65' : ''}>
                      <td className="py-1.5 pr-3 text-slate-200 font-semibold">{f.label}</td>
                      <td className="py-1.5 pr-3">
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] ${
                            f.status === 'ADMITTED'
                              ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-400/30'
                              : f.status === 'WARMING_UP'
                                ? 'bg-sky-500/15 text-sky-300 border border-sky-400/30'
                                : 'bg-rose-500/15 text-rose-300 border border-rose-400/30'
                          }`}
                        >
                          {f.status}
                        </span>
                      </td>
                      <td className="py-1.5 pr-3 text-right text-slate-300">{f.ic.toFixed(3)}</td>
                      <td className="py-1.5 pr-3 text-right text-slate-300">{f.tStat.toFixed(2)}</td>
                      <td className="py-1.5 pr-3 text-right text-slate-300">
                        {f.bestLagMs >= 0 ? '+' : ''}
                        {f.bestLagMs}ms
                      </td>
                      <td className="py-1.5 pr-3 text-right text-slate-300">
                        {f.incrementalR2 >= 0 ? '+' : ''}
                        {f.incrementalR2.toFixed(4)}
                      </td>
                      <td className="py-1.5 text-[10px] text-slate-400">
                        {f.failReasons.length > 0
                          ? f.failReasons.join(' · ')
                          : `Admitted @ ${f.bestHorizonSec}s (${f.samples}s)`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Passive Maker, negRisk Consistency & Behavioural Bias Strip (§8.3, §8.6, #9) */}
      {(makerPlan || negRiskReport?.hasArbitrage || behaviouralBias?.tradeableFade || behaviouralBias?.roundNumberWall?.breakoutImminent) && (
        <div className="rounded-xl border border-white/10 bg-white/3 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
          {makerPlan && (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-slate-400">Maker Engine:</span>
              {makerPlan.pulledByRegime || (!makerPlan.bidEnabled && !makerPlan.askEnabled) ? (
                <span className="text-amber-300 font-semibold">QUOTES PULLED ({makerPlan.reason})</span>
              ) : (
                <span className={makerPlan.makerEv.positiveEv ? 'text-emerald-300' : 'text-slate-300'}>
                  {makerPlan.bidEnabled && makerPlan.bidPrice != null ? `Bid ${(makerPlan.bidPrice * 100).toFixed(1)}¢` : 'Bid OFF'} /{' '}
                  {makerPlan.askEnabled && makerPlan.askPrice != null ? `Ask ${(makerPlan.askPrice * 100).toFixed(1)}¢` : 'Ask OFF'} · EV{' '}
                  {makerPlan.makerEv.netMakerEvCents >= 0 ? '+' : ''}
                  {makerPlan.makerEv.netMakerEvCents.toFixed(2)}¢ · Fill{' '}
                  {(Math.max(makerPlan.makerEv.fillProbBid, makerPlan.makerEv.fillProbAsk) * 100).toFixed(0)}%
                  {makerPlan.qualifiesForRewards ? ' · LP Reward ✓' : ''}
                </span>
              )}
            </div>
          )}
          <div className="flex items-center gap-2 flex-wrap">
            {negRiskReport?.hasArbitrage && (
              <span className="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-400/30">
                negRisk {negRiskReport.recommendedRoute}{' '}
                +{(negRiskReport.recommendedRoute === 'BUY_SET' ? negRiskReport.buySetNetEdgeCents : negRiskReport.convertNetEdgeCents).toFixed(2)}¢
              </span>
            )}
            {(behaviouralBias?.tradeableFade || behaviouralBias?.roundNumberWall?.breakoutImminent) && (
              <span className="px-2 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-400/30">
                {behaviouralBias.reason}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Execution cost & phantom-filtered depth side by side */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 items-start">
        <CostLadder a={a} />

        <div className="space-y-2.5">
          <div className="grid grid-cols-2 gap-2">
            <MetricCard
              label="Real Bid Depth"
              value={fmtUsd(a.realBidDepthUsd)}
              sub={`${a.bidLevels} levels (top-10 filtered)`}
              tone="green"
              icon="▲"
            />
            <MetricCard
              label="Real Ask Depth"
              value={fmtUsd(a.realAskDepthUsd)}
              sub={`${a.askLevels} levels (top-10 filtered)`}
              tone="red"
              icon="▼"
            />
          </div>
          <MetricCard
            label="Liquidity Trend"
            value={a.liquidityChange > 5 ? 'IMPROVING' : a.liquidityChange < -5 ? 'DETERIORATING' : 'STABLE'}
            sub={`${a.liquidityChange >= 0 ? '+' : ''}${fmt(a.liquidityChange, 1)}% vs previous snapshot · max fill $${a.maxTradeableUsd.toLocaleString()}`}
            tone={a.liquidityChange > 5 ? 'green' : a.liquidityChange < -5 ? 'red' : 'sky'}
            icon="💧"
          />
          <div className="text-[10px] leading-snug text-slate-600 px-1">
            Real depth counts only top-10 levels above the phantom floor — excluding dust and spoof orders.
          </div>
        </div>
      </div>
    </div>
  )
}

// ── Cross-Market Event Execution Matrix ──────────────────────────────────────
function EventActionMatrix({
  eventMatrix,
  markets,
  onSelectTarget,
}: {
  eventMatrix: LiveOrderbookResponse['eventMatrix']
  markets: LiveMarketData[]
  onSelectTarget: (marketIdx: number, tokenIdx: number) => void
}) {
  const [showSettling, setShowSettling] = useState(false)
  const settling = eventMatrix?.settling ?? []
  const suspectCount = eventMatrix?.suspect?.length ?? 0

  if (!eventMatrix || (eventMatrix.ranked.length === 0 && settling.length === 0)) return null
  const actionable = eventMatrix.ranked.filter((r) => r.action !== 'NO_TRADE' && !r.suspect)
  const rows = (actionable.length > 0 ? actionable : eventMatrix.ranked).slice(0, 8)
  const best = eventMatrix.bestOpportunity

  const jumpTo = (marketId: string, tokenId: string) => {
    const mIdx = markets.findIndex((m) => m.marketId === marketId)
    if (mIdx < 0) return
    const tIdx = markets[mIdx].tokens.findIndex((t) => t.tokenId === tokenId)
    onSelectTarget(mIdx, Math.max(0, tIdx))
  }

  return (
    <div className="rounded-xl border border-sky-400/20 bg-linear-to-br from-sky-500/8 via-white/3 to-transparent p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-base">🎯</span>
          <span className="text-xs font-bold uppercase tracking-[0.18em] text-sky-300">
            Event Action Matrix — Where to Execute Now
          </span>
          {suspectCount > 0 && (
            <span
              className="text-[10px] font-mono px-2 py-0.5 rounded border border-amber-400/40 bg-amber-500/15 text-amber-200"
              title="One or more markets disagreed with a deep book by >15¢ and were gated out as MODEL SUSPECT"
            >
              ⚠ {suspectCount} SUSPECT GATED
            </span>
          )}
        </div>
        {best ? (
          <button
            onClick={() => jumpTo(best.marketId, best.tokenId)}
            className={`text-xs font-mono font-bold px-3 py-1 rounded-lg border cursor-pointer transition ${
              best.polymarketAction === 'BUY'
                ? 'border-emerald-400/40 bg-emerald-500/20 text-emerald-200 hover:bg-emerald-500/30'
                : best.polymarketAction === 'BUY_COMPLEMENT'
                  ? 'border-violet-400/40 bg-violet-500/20 text-violet-200 hover:bg-violet-500/30'
                  : 'border-rose-400/40 bg-rose-500/20 text-rose-200 hover:bg-rose-500/30'
            }`}
            title={
              best.polymarketAction === 'BUY_COMPLEMENT'
                ? `Polymarket has no naked shorting: selling ${best.outcomeName} @ ${(best.targetPrice * 100).toFixed(1)}¢ routes as ${best.displayAction} @ ${(best.displayPrice * 100).toFixed(1)}¢`
                : best.rationale
            }
          >
            TOP PICK: {best.displayAction} @ {(best.displayPrice * 100).toFixed(1)}¢ (+{best.netEdgeCents.toFixed(1)}¢ · EV ${best.expectedValueUsd.toFixed(2)} · ${best.recommendedUsd})
          </button>
        ) : (
          <span className="text-[11px] font-mono text-slate-400">
            No active market clears fee + sanity hurdle right now
          </span>
        )}
      </div>

      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-white/10 text-[10px] uppercase tracking-wider text-slate-500">
                <th className="py-1.5 pr-3">Market / Outcome</th>
                <th className="py-1.5 px-2">Type</th>
                <th className="py-1.5 px-2">Order Action</th>
                <th className="py-1.5 px-2 text-right">Limit</th>
                <th className="py-1.5 px-2 text-right">Fair</th>
                <th className="py-1.5 px-2 text-right">Net Edge</th>
                <th className="py-1.5 px-2 text-right">EV / Kelly</th>
                <th className="py-1.5 pl-2">Reason</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {rows.map((r) => {
                const isBuy = r.polymarketAction === 'BUY'
                const isComplement = r.polymarketAction === 'BUY_COMPLEMENT'
                const isReduce = r.polymarketAction === 'SELL_REDUCE'
                return (
                  <tr
                    key={`${r.marketId}-${r.tokenId}`}
                    onClick={() => jumpTo(r.marketId, r.tokenId)}
                    className={`hover:bg-white/5 cursor-pointer transition ${r.suspect ? 'opacity-75' : ''}`}
                  >
                    <td className="py-2 pr-3 max-w-60">
                      <div className="font-semibold text-slate-200 truncate">{r.outcomeName}</div>
                      <div className="text-[10px] text-slate-500 truncate">{r.marketTitle}</div>
                    </td>
                    <td className="py-2 px-2">
                      <span className="inline-block px-1.5 py-0.5 rounded bg-white/5 border border-white/10 font-mono text-[9px] text-slate-300 whitespace-nowrap">
                        {r.marketKindBadge}
                      </span>
                    </td>
                    <td className="py-2 px-2">
                      <span
                        className={`inline-block px-2 py-0.5 rounded border font-mono text-[10px] font-bold whitespace-nowrap ${
                          r.suspect
                            ? 'border-amber-400/40 bg-amber-500/15 text-amber-300'
                            : isBuy
                              ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300'
                              : isComplement
                                ? 'border-violet-400/35 bg-violet-500/15 text-violet-200'
                                : isReduce
                                  ? 'border-rose-400/35 bg-rose-500/15 text-rose-300'
                                  : 'border-white/10 bg-white/5 text-slate-400'
                        }`}
                        title={
                          isComplement
                            ? `No naked shorting on Polymarket: equivalent to selling ${r.outcomeName} @ ${(r.targetPrice * 100).toFixed(1)}¢`
                            : undefined
                        }
                      >
                        {r.displayAction}
                      </span>
                    </td>
                    <td className="py-2 px-2 text-right font-mono font-bold text-white">
                      {(r.displayPrice * 100).toFixed(1)}¢
                    </td>
                    <td className="py-2 px-2 text-right font-mono text-slate-300">
                      {((isComplement ? 1 - r.fairProb : r.fairProb) * 100).toFixed(1)}%
                    </td>
                    <td
                      className={`py-2 px-2 text-right font-mono font-bold ${
                        r.suspect
                          ? 'text-amber-300'
                          : r.netEdgeCents >= 1.2
                            ? 'text-emerald-300'
                            : r.netEdgeCents > 0
                              ? 'text-amber-300'
                              : 'text-slate-500'
                      }`}
                    >
                      {r.suspect ? 'GATED' : `${r.netEdgeCents >= 0 ? '+' : ''}${r.netEdgeCents.toFixed(1)}¢`}
                    </td>
                    <td className="py-2 px-2 text-right font-mono whitespace-nowrap">
                      {r.recommendedUsd > 0 ? (
                        <>
                          <span className="text-emerald-300 font-semibold">${r.expectedValueUsd.toFixed(2)}</span>
                          <span className="text-slate-500"> · </span>
                          <span className="text-sky-300">${r.recommendedUsd}</span>
                        </>
                      ) : (
                        <span className="text-slate-500">—</span>
                      )}
                    </td>
                    <td className="py-2 pl-2 text-[11px] text-slate-400 max-w-65 truncate" title={r.rationale}>
                      {r.rationale}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {settling.length > 0 && (
        <div className="pt-2 border-t border-white/8">
          <button
            onClick={() => setShowSettling((s) => !s)}
            className="text-[10px] font-mono text-slate-400 hover:text-slate-200 cursor-pointer flex items-center gap-1.5"
          >
            <span>{showSettling ? '▼' : '▶'}</span>
            <span>Settling / Finished / Illiquid ({settling.length} filtered out)</span>
          </button>
          {showSettling && (
            <div className="mt-2 space-y-1">
              {settling.slice(0, 12).map((r) => (
                <div
                  key={`settle-${r.marketId}-${r.tokenId}`}
                  onClick={() => jumpTo(r.marketId, r.tokenId)}
                  className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-slate-500 px-2 py-1 rounded bg-white/2 hover:bg-white/5 cursor-pointer"
                >
                  <span className="truncate max-w-72">
                    <span className="text-slate-400">[{r.marketKindBadge}]</span> {r.outcomeName} · {r.marketTitle}
                  </span>
                  <span className="text-slate-400">
                    {r.lifecycle} ({(r.displayPrice * 100).toFixed(1)}¢) — {r.lifecycleReason}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ── Empty state ────────────────────────────────────────────────────────────────
function EmptyAnalytics() {
  return (
    <div className="rounded-xl border border-white/7 bg-linear-to-br from-white/4 to-transparent p-6 text-center">
      <div className="text-3xl mb-2">📭</div>
      <div className="text-sm text-slate-400">No live orderbook data</div>
      <div className="text-xs text-slate-600 mt-1">Market may be closed or not yet active on CLOB</div>
    </div>
  )
}

// ── Top Holders Panel ─────────────────────────────────────────────────────────
interface LiveTokenMeta { tokenId: string; outcomeName: string }

const HOLDERS_PER_PAGE = 15
const HOLDERS_REFRESH_MS = 60_000  // refresh holders every 60 s — independent of main CLOB refresh

// Expandable trader profile inside each holder row (Ask 4). Mirrors the
// TraderDetail payload from /api/insider-watch/trader-detail — kept local so
// this client component never imports server-route code.
type HolderWindow = '1d' | '1w' | '1m'
const HOLDER_WINDOW_OPTIONS: { value: HolderWindow; label: string; long: string }[] = [
  { value: '1d', label: '1D', long: '1 day' },
  { value: '1w', label: '1W', long: '1 week' },
  { value: '1m', label: '1M', long: '1 month' },
]
const holderWindowLong = (w: HolderWindow) => HOLDER_WINDOW_OPTIONS.find(o => o.value === w)?.long ?? w

interface HolderWindowShape {
  positiveRatio: number // 0-1
  maxDrawdown: number // 0-1
  slopeAngleDeg: number // 0-90
}
interface HolderTraderWindowData {
  netPnl: number
  spark: number[]
  metrics: HolderWindowShape | null // null when the window has < 2 samples
}
interface HolderTraderDetail {
  wallet: string
  displayName?: string
  profileImage?: string
  joinedAt: number
  joinedDaysAgo: number
  predictions: number
  winRate: number
  winCount?: number
  lossCount?: number
  settledMarkets?: number
  rawWinRate?: number
  allWins?: number
  allLosses?: number
  dollarWinRate?: number
  profitFactor?: number | null
  volume: number
  pnl: number
  windows: Record<HolderWindow, HolderTraderWindowData>
}
interface HolderDetailState {
  loading: boolean
  error?: string
  data?: HolderTraderDetail
}

function isWalletNetLosing(dollarWinRate?: number, profitFactor?: number | null): boolean {
  return (
    (profitFactor != null && profitFactor < 1) ||
    (dollarWinRate != null && dollarWinRate >= 0 && dollarWinRate < 0.48)
  )
}

function winRateColorClass(
  winRate: number,
  dollarWinRate?: number,
  profitFactor?: number | null,
  strongThreshold = 0.58,
  emptyClass = 'text-slate-500',
): string {
  if (winRate < 0) return emptyClass
  if (isWalletNetLosing(dollarWinRate, profitFactor)) return 'text-rose-400'
  if (winRate >= strongThreshold) return 'text-emerald-300'
  if (winRate >= 0.48) return 'text-sky-300'
  return 'text-amber-300'
}

/** Compact inline sparkline of a wallet's window-rebased cumulative-P&L graph. */
function HolderMiniSpark({ values }: { values: number[] }) {
  const width = 320
  const height = 44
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


type HolderSortKey = 'rank' | 'shares' | 'avgPrice' | 'pnl' | 'winRate' | 'predictions' | 'joined'
type SortDirection = 'desc' | 'asc'

const HOLDER_SORT_PILLS: { key: HolderSortKey; label: string }[] = [
  { key: 'rank', label: 'Default (#)' },
  { key: 'winRate', label: 'Win Rate' },
  { key: 'predictions', label: 'Predictions' },
  { key: 'joined', label: 'Joined' },
  { key: 'pnl', label: 'Profit / Loss' },
  { key: 'shares', label: 'Shares' },
]

function holderSortMetric(h: TopHolder, key: HolderSortKey): { valid: boolean; value: number; tie?: number } {
  switch (key) {
    case 'shares':
      return { valid: Number.isFinite(h.shares) && h.shares > 0, value: h.shares }
    case 'avgPrice':
      return { valid: Number.isFinite(h.avgBuyPrice) && h.avgBuyPrice > 0, value: h.avgBuyPrice }
    case 'pnl':
      return {
        valid: h.avgBuyPrice > 0 || h.totalCost > 0,
        value: Number.isFinite(h.unrealizedPnl) ? h.unrealizedPnl : 0,
      }
    case 'winRate':
      return {
        valid: Number.isFinite(h.winRate) && h.winRate >= 0,
        value: h.winRate,
        tie: h.dollarWinRate != null && h.dollarWinRate >= 0 ? h.dollarWinRate : h.settledMarkets ?? 0,
      }
    case 'predictions':
      return { valid: Number.isFinite(h.totalPredictions) && h.totalPredictions > 0, value: h.totalPredictions }
    case 'joined':
      return { valid: Number.isFinite(h.joinedDate) && h.joinedDate > 0, value: h.joinedDate }
    default:
      return { valid: true, value: h.rank }
  }
}

function sortHolders(holders: TopHolder[], key: HolderSortKey, dir: SortDirection): TopHolder[] {
  if (key === 'rank') return holders
  const factor = dir === 'desc' ? -1 : 1
  return [...holders].sort((a, b) => {
    const ma = holderSortMetric(a, key)
    const mb = holderSortMetric(b, key)
    if (ma.valid !== mb.valid) return ma.valid ? -1 : 1
    if (ma.value !== mb.value) return (ma.value - mb.value) * factor
    if ((ma.tie ?? 0) !== (mb.tie ?? 0)) return ((ma.tie ?? 0) - (mb.tie ?? 0)) * factor
    return a.rank - b.rank
  })
}

function TopHoldersPanel({
  conditionId,
  tokens,
  eventSlug,
}: {
  conditionId: string
  tokens: LiveTokenMeta[]
  eventSlug?: string
}) {
  const isEventMode = !!eventSlug
  const [data, setData] = useState<TopHoldersResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(true)
  const [activeTab, setActiveTab] = useState(0)    // index into outcomeGroups
  const [page, setPage] = useState(0)              // pagination within active tab
  const [sortKey, setSortKey] = useState<HolderSortKey>('rank')
  const [sortDir, setSortDir] = useState<SortDirection>('desc')
  const [copiedWallet, setCopiedWallet] = useState<string | null>(null)

  // Ask 4 — lazy per-wallet trader profile shown when a holder row is expanded.
  // Single-open: at most one row expanded at a time.
  const [expandedWallet, setExpandedWallet] = useState<string | null>(null)
  const [details, setDetails] = useState<Record<string, HolderDetailState>>({})
  const [detailWindow, setDetailWindow] = useState<Record<string, HolderWindow>>({})

  // Stable key so useEffect doesn't re-fire on every parent render.
  // Only changes when conditionId or actual token list changes.
  const tokensKey = useMemo(
    () => tokens.map(t => `${t.tokenId}:${t.outcomeName}`).join('|'),
    [tokens]
  )

  // Build the API URL once per stable key.
  // Event mode (Ask 5): pool the top 100 holders across every market in the
  // event. Single-market mode is the fallback when no eventSlug is available.
  const apiUrl = useMemo(() => {
    if (eventSlug) {
      return `/api/top-holders?eventSlug=${encodeURIComponent(eventSlug)}&limit=100`
    }
    const tokenIds   = tokens.map(t => t.tokenId).join(',')
    const outcomeNames = tokens.map(t => t.outcomeName).join(',')
    return (
      `/api/top-holders` +
      `?conditionId=${encodeURIComponent(conditionId)}` +
      `&limit=50` +
      (tokenIds    ? `&tokenIds=${encodeURIComponent(tokenIds)}`     : '') +
      (outcomeNames ? `&outcomes=${encodeURIComponent(outcomeNames)}` : '')
    )
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conditionId, tokensKey, eventSlug])

  const doFetch = useCallback(() => {
    setLoading(true)
    setError(null)
    fetch(apiUrl)
      .then(r => r.json())
      .then((json: APIResponse<TopHoldersResponse>) => {
        if (json.success && json.data) {
          setData(json.data)
        } else {
          setError(json.error ?? 'Failed to fetch holders')
        }
      })
      .catch(() => setError('Network error'))
      .finally(() => setLoading(false))
  }, [apiUrl])

  // Initial fetch + periodic refresh (independent of CLOB refresh). Switching
  // market/event also collapses any expanded holder so a stale profile never
  // lingers under a different row (folded in here rather than a bare setState
  // effect, which the react-hooks lint rule rejects as a cascading render).
  useEffect(() => {
    if (!conditionId) return
    setActiveTab(0)
    setPage(0)
    setExpandedWallet(null)
    doFetch()
    const timer = setInterval(doFetch, HOLDERS_REFRESH_MS)
    return () => clearInterval(timer)
  }, [conditionId, tokensKey, doFetch])

  // Reset pagination when tab changes
  useEffect(() => { setPage(0) }, [activeTab])

  const fetchHolderDetail = useCallback(async (wallet: string) => {
    setDetails(prev => ({ ...prev, [wallet]: { loading: true } }))
    try {
      const res = await fetch(`/api/insider-watch/trader-detail?wallet=${wallet}`)
      const json = (await res.json()) as APIResponse<HolderTraderDetail>
      if (json.success && json.data) {
        setDetails(prev => ({ ...prev, [wallet]: { loading: false, data: json.data } }))
      } else {
        setDetails(prev => ({ ...prev, [wallet]: { loading: false, error: json.error || 'Failed to load trader detail' } }))
      }
    } catch {
      setDetails(prev => ({ ...prev, [wallet]: { loading: false, error: 'Failed to load trader detail' } }))
    }
  }, [])

  const toggleHolder = (wallet: string) => {
    setExpandedWallet(prev => (prev === wallet ? null : wallet))
    if (!details[wallet]) void fetchHolderDetail(wallet)
  }

  const pnlColor = (pnl: number) =>
    pnl > 0 ? 'text-emerald-400' : pnl < 0 ? 'text-rose-400' : 'text-slate-400'

  const fmtShares = (n: number) => {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
    return n.toFixed(1)
  }

  const fmtPrice = (n: number) => n > 0 ? `${(n * 100).toFixed(1)}¢` : '—'

  const fmtPnl = (n: number) => {
    const sign = n >= 0 ? '+' : ''
    if (Math.abs(n) >= 1_000) return `${sign}$${(n / 1_000).toFixed(1)}K`
    return `${sign}$${n.toFixed(2)}`
  }

  // Format joined date as relative (e.g. "Nov 2024") or fallback to "—"
  const fmtJoined = (ms: number) => {
    if (!ms || ms <= 0) return '—'
    return new Date(ms).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
  }

  // Format predictions count: 252,585 → "252K"
  const fmtPredictions = (n: number) => {
    if (!n || n <= 0) return '—'
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
    return String(n)
  }

  const copyWallet = (wallet: string) => {
    navigator.clipboard.writeText(wallet).catch(() => {})
    setCopiedWallet(wallet)
    setTimeout(() => setCopiedWallet(null), 1500)
  }

  const currentGroup = data?.outcomeGroups?.[activeTab] ?? null
  const totalUsers = data?.outcomeGroups?.reduce((s, g) => s + g.holders.length, 0) ?? 0

  const handleSortClick = (key: HolderSortKey) => {
    setPage(0)
    if (key === 'rank') {
      setSortKey('rank')
      setSortDir('desc')
      return
    }
    if (sortKey !== key) {
      setSortKey(key)
      setSortDir('desc')
    } else if (sortDir === 'desc') {
      setSortDir('asc')
    } else {
      setSortKey('rank')
      setSortDir('desc')
    }
  }

  // Global sort across all holders before slicing the active 15-row page
  const sortedHolders = useMemo(
    () => sortHolders(currentGroup?.holders ?? [], sortKey, sortDir),
    [currentGroup, sortKey, sortDir],
  )
  const allHolders = sortedHolders
  const totalPages = Math.max(1, Math.ceil(allHolders.length / HOLDERS_PER_PAGE))
  const pageHolders = allHolders.slice(page * HOLDERS_PER_PAGE, (page + 1) * HOLDERS_PER_PAGE)

  return (
    <div className="rounded-xl border border-violet-400/15 bg-violet-500/3 overflow-hidden">
      {/* Header */}
      <button
        className="w-full flex items-center justify-between px-4 py-3 hover:bg-white/3 transition"
        onClick={() => setExpanded(p => !p)}
      >
        <div className="flex items-center gap-2">
          <span className="text-base">👑</span>
          <span className="text-[11px] font-semibold uppercase tracking-[0.18em] text-violet-300">
            Top Share Holders
          </span>
          {data && (
            <span className="text-[10px] px-2 py-0.5 rounded-full bg-violet-500/20 text-violet-400 font-mono">
              {totalUsers} users
            </span>
          )}
          {isEventMode && (
            <span className="text-[9px] px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 font-medium">
              all markets
            </span>
          )}
          {loading && (
            <span className="text-[9px] text-slate-600 animate-pulse">updating…</span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {data && (
            <span className="text-[9px] text-slate-700">
              ↻ {new Date(data.fetchedAt).toLocaleTimeString()}
            </span>
          )}
          <span className="text-slate-500 text-xs">{expanded ? '▲' : '▼'}</span>
        </div>
      </button>

      {expanded && (
        <div className="px-4 pb-4">
          {/* Outcome tabs — one tab per outcome (Yes / No / …) */}
          {data && data.outcomeGroups.length > 1 && (
            <div className="flex gap-1.5 mb-3 flex-wrap">
              {data.outcomeGroups.map((g, i) => (
                <button
                  key={`${g.outcome}-${i}`}
                  onClick={() => setActiveTab(i)}
                  className={`text-sm px-4 py-1.5 rounded-lg border font-bold transition ${
                    activeTab === i
                      ? g.outcome.toLowerCase() === 'yes'
                        ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                        : g.outcome.toLowerCase() === 'no'
                        ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
                        : 'border-violet-500/50 bg-violet-500/15 text-violet-300'
                      : 'border-white/8 bg-white/3 text-slate-400 hover:text-white'
                  }`}
                >
                  {g.outcome}
                  <span className="ml-1.5 opacity-60 font-mono text-xs">({g.holders.length})</span>
                </button>
              ))}
            </div>
          )}

          {/* Loading skeleton — only show if no data yet */}
          {loading && !data && (
            <div className="space-y-2 animate-pulse">
              {[1, 2, 3, 4, 5].map(i => (
                <div key={i} className="h-12 rounded-lg bg-white/4" />
              ))}
            </div>
          )}

          {error && !loading && (
            <div className="text-sm text-slate-500 italic py-2">
              ⚠️ Could not load holders: {error}
            </div>
          )}

          {!loading && currentGroup && currentGroup.holders.length === 0 && (
            <div className="text-sm text-slate-500 italic py-2">
              {isEventMode ? 'No holders found across this event’s markets yet.' : 'No holders found for this outcome.'}
            </div>
          )}

          {currentGroup && allHolders.length > 0 && (
            <div>
              {/* Quick sort controls (click any column header or pill to cycle Dec -> Inc -> Default) */}
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5 px-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold mr-0.5">
                    Sort:
                  </span>
                  {HOLDER_SORT_PILLS.map(pill => {
                    const active = sortKey === pill.key
                    return (
                      <button
                        key={pill.key}
                        type="button"
                        onClick={() => handleSortClick(pill.key)}
                        className={`text-[11px] px-2.5 py-1 rounded-md border font-medium transition flex items-center gap-1 ${
                          active
                            ? 'border-violet-400/50 bg-violet-500/20 text-violet-200'
                            : 'border-white/8 bg-white/3 text-slate-400 hover:text-white hover:bg-white/6'
                        }`}
                      >
                        <span>{pill.label}</span>
                        {active && pill.key !== 'rank' && (
                          <span className="text-[10px] font-mono text-violet-300">
                            {sortDir === 'desc' ? '▼' : '▲'}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
                {sortKey !== 'rank' && (
                  <button
                    type="button"
                    onClick={() => setSortDir(d => (d === 'desc' ? 'asc' : 'desc'))}
                    className="text-[10px] px-2 py-1 rounded border border-sky-400/30 bg-sky-500/10 text-sky-300 hover:bg-sky-500/20 font-mono transition"
                    title="Toggle decreasing / increasing order"
                  >
                    {sortDir === 'desc' ? '↓ Decreasing (High → Low)' : '↑ Increasing (Low → High)'}
                  </button>
                )}
              </div>

              {/* Column headers (clickable sort toggles) */}
              <div
                className="grid gap-2 mb-2 px-2 items-center"
                style={{ gridTemplateColumns: '2.5rem 1fr 5.8rem 5.8rem 7rem 6.2rem 5.5rem 5rem 1.5rem' }}
              >
                <button
                  type="button"
                  onClick={() => handleSortClick('rank')}
                  title="Reset to default share-size rank"
                  className={`text-left text-xs uppercase tracking-wider font-bold transition ${
                    sortKey === 'rank' ? 'text-violet-300' : 'text-slate-500 hover:text-slate-300'
                  }`}
                >
                  #
                </button>
                <span className="text-xs uppercase tracking-wider text-slate-500 font-bold">User</span>
                {(
                  [
                    { key: 'shares', label: 'Shares', base: 'text-slate-500 hover:text-white' },
                    { key: 'avgPrice', label: 'Avg Price', base: 'text-slate-500 hover:text-white' },
                    { key: 'pnl', label: 'Profit / Loss', base: 'text-slate-500 hover:text-white' },
                    { key: 'winRate', label: 'Win Rate', base: 'text-emerald-400/80 hover:text-emerald-300' },
                    { key: 'predictions', label: 'Predictions', base: 'text-violet-400/80 hover:text-violet-300' },
                    { key: 'joined', label: 'Joined', base: 'text-violet-400/80 hover:text-violet-300' },
                  ] as { key: HolderSortKey; label: string; base: string }[]
                ).map(col => {
                  const active = sortKey === col.key
                  return (
                    <button
                      key={col.key}
                      type="button"
                      onClick={() => handleSortClick(col.key)}
                      title={`Sort by ${col.label} (click to cycle Decreasing / Increasing / Default)`}
                      className={`group flex items-center justify-end gap-1 text-xs uppercase tracking-wider font-bold text-right transition cursor-pointer ${
                        active ? 'text-white underline decoration-violet-400/70 underline-offset-4' : col.base
                      }`}
                    >
                      <span>{col.label}</span>
                      <span className={`text-[10px] font-mono ${active ? 'text-violet-300' : 'opacity-0 group-hover:opacity-60'}`}>
                        {active ? (sortDir === 'desc' ? '▼' : '▲') : '↕'}
                      </span>
                    </button>
                  )
                })}
                <span className="sr-only">Expand</span>
              </div>

              <div className="space-y-1.5">
                {pageHolders.map((holder, i) => {
                  const globalIdx = page * HOLDERS_PER_PAGE + i
                  const displayRank = holder.rank ?? (globalIdx + 1)
                  const detail = details[holder.proxyWallet]
                  const isOpen = expandedWallet === holder.proxyWallet
                  const wr = holder.winRate
                  const dwr = holder.dollarWinRate
                  const pf = holder.profitFactor
                  const isNetLosing = isWalletNetLosing(dwr, pf)
                  const wrColor = winRateColorClass(wr, dwr, pf, 0.58, 'text-slate-500')
                  const rankRow = sortKey === 'rank' ? globalIdx : displayRank - 1
                  return (
                    <div key={holder.proxyWallet}>
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => toggleHolder(holder.proxyWallet)}
                      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleHolder(holder.proxyWallet) } }}
                      className={`grid gap-2 items-center px-2 py-2.5 rounded-lg transition cursor-pointer ${
                        isOpen ? 'ring-1 ring-violet-400/40 ' : ''
                      }${
                        rankRow === 0
                          ? 'bg-amber-400/8 border border-amber-400/15'
                          : rankRow === 1
                          ? 'bg-white/4 border border-white/6'
                          : rankRow === 2
                          ? 'bg-white/3 border border-white/5'
                          : 'bg-white/2 border border-white/3 hover:bg-white/4'
                      }`}
                      style={{ gridTemplateColumns: '2.5rem 1fr 5.8rem 5.8rem 7rem 6.2rem 5.5rem 5rem 1.5rem' }}
                    >
                      {/* Rank */}
                      <span className={`text-sm font-black font-mono text-center ${
                        rankRow === 0 ? 'text-amber-300' : rankRow === 1 ? 'text-slate-300' : rankRow === 2 ? 'text-amber-700' : 'text-slate-500'
                      }`}>
                        {rankRow === 0 ? '🥇' : rankRow === 1 ? '🥈' : rankRow === 2 ? '🥉' : `#${displayRank}`}
                      </span>

                      {/* User identity */}
                      <div className="flex items-center gap-2 min-w-0">
                        {holder.profileImage ? (
                          <img
                            src={holder.profileImage}
                            alt=""
                            className="w-6 h-6 rounded-full shrink-0 object-cover bg-slate-700"
                            onError={e => { (e.target as HTMLImageElement).style.display = 'none' }}
                          />
                        ) : (
                          <div className="w-6 h-6 rounded-full shrink-0 bg-linear-to-br from-violet-500/40 to-sky-500/40 flex items-center justify-center">
                            <span className="text-[14px] font-bold text-white">
                              {holder.label.slice(0, 1).toUpperCase()}
                            </span>
                          </div>
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5" title={`${holder.label} · ${holder.proxyWallet}`}>
                            <span className="text-[11px] font-semibold text-white truncate">
                              {holder.label}
                            </span>
                          </div>
                          <div className="flex items-center gap-1 mt-0.5">
                            <span
                              title={holder.proxyWallet}
                              className="text-[9px] font-mono text-slate-500 break-all select-all"
                            >
                              {holder.proxyWallet}
                            </span>
                            <button
                              title="Copy wallet address"
                              onClick={e => { e.stopPropagation(); copyWallet(holder.proxyWallet) }}
                              className="shrink-0 text-[8px] px-1 py-0.5 rounded bg-white/5 hover:bg-white/10 text-slate-500 hover:text-sky-300 transition font-mono"
                            >
                              {copiedWallet === holder.proxyWallet ? '✓' : '⎘'}
                            </button>
                            <a
                              href={holder.profileUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              title="Open on Polymarket"
                              className="shrink-0 text-[8px] px-1 py-0.5 rounded bg-white/5 hover:bg-violet-500/20 text-slate-500 hover:text-violet-300 transition"
                              onClick={e => e.stopPropagation()}
                            >
                              ↗
                            </a>
                          </div>
                          {holder.marketTitle && (
                            <div className="mt-0.5 truncate text-[10px] text-slate-500" title={holder.marketTitle}>
                              <span
                                className={
                                  holder.outcome.toLowerCase() === 'yes'
                                    ? 'text-emerald-400/80'
                                    : holder.outcome.toLowerCase() === 'no'
                                    ? 'text-rose-400/80'
                                    : 'text-slate-400'
                                }
                              >
                                {holder.outcome}
                              </span>
                              {' · '}{holder.marketTitle}
                              {holder.marketCount && holder.marketCount > 1 ? (
                                <span className="text-slate-600"> · +{holder.marketCount - 1} more</span>
                              ) : null}
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Shares */}
                      <div className="text-right">
                        <div className="text-[14px] font-bold font-mono text-sky-300">
                          {fmtShares(holder.shares)}
                        </div>
                        <div className="text-[14px] text-slate-600">shares</div>
                      </div>

                      {/* Avg buy price */}
                      <div className="text-right">
                        <div className="text-[14px] font-bold font-mono text-white">
                          {fmtPrice(holder.avgBuyPrice)}
                        </div>
                        <div className="text-[14px] text-slate-600">
                          {holder.tradeCount > 0 ? `${holder.tradeCount} trade${holder.tradeCount !== 1 ? 's' : ''}` : 'no trades'}
                        </div>
                      </div>

                      {/* Unrealized PnL */}
                      <div className="text-right">
                        <div className={`text-[14px] font-bold font-mono ${pnlColor(holder.unrealizedPnl)}`}>
                          {holder.avgBuyPrice > 0 ? fmtPnl(holder.unrealizedPnl) : '—'}
                        </div>
                        {holder.avgBuyPrice > 0 && (
                          <div className={`text-[14px] ${pnlColor(holder.unrealizedPnl)}`}>
                            @ {fmtPrice(holder.currentPrice)} now
                          </div>
                        )}
                      </div>

                      {/* Real Settled Win Rate */}
                      <div
                        className="text-right"
                        title={
                          holder.settledMarkets && holder.settledMarkets > 0
                            ? [
                                `Directional (<98¢ entry): ${holder.winCount ?? 0}W-${holder.lossCount ?? 0}L (${wr >= 0 ? `${(wr * 100).toFixed(1)}%` : '—'})`,
                                holder.allWins != null && holder.allLosses != null && (holder.allWins !== (holder.winCount ?? 0) || holder.allLosses !== (holder.lossCount ?? 0))
                                  ? `All settled incl. ≥98¢ bonds: ${holder.allWins}W-${holder.allLosses}L`
                                  : null,
                                dwr != null && dwr >= 0
                                  ? `Dollar-weighted WR: ${(dwr * 100).toFixed(1)}%${pf != null ? ` · Profit Factor: ${pf.toFixed(2)}x` : ''}`
                                  : null,
                                'Includes CLOSED redeems + OPEN unredeemed $0 losses',
                              ].filter(Boolean).join('\n')
                            : 'No settled closed or expired positions available'
                        }
                      >
                        <div className={`text-[14px] font-bold font-mono ${wrColor}`}>
                          {wr >= 0 ? `${(wr * 100).toFixed(1)}%` : '—'}
                        </div>
                        <div className="text-[10px] font-mono text-slate-500">
                          {holder.settledMarkets && holder.settledMarkets > 0
                            ? `${holder.winCount ?? 0}W-${holder.lossCount ?? 0}L`
                            : 'no closed'}
                        </div>
                        {((dwr != null && dwr >= 0) || pf != null) && (
                          <div className={`text-[9px] font-mono ${isNetLosing ? 'text-rose-400/90' : 'text-slate-400'}`}>
                            {dwr != null && dwr >= 0 ? `${(dwr * 100).toFixed(0)}% $WR` : ''}
                            {pf != null ? `${dwr != null && dwr >= 0 ? ' · ' : ''}${pf.toFixed(2)}x` : ''}
                          </div>
                        )}
                      </div>

                      {/* Total Predictions */}
                      <div className="text-right">
                        <div className="text-[14px] font-bold font-mono text-violet-300">
                          {fmtPredictions(holder.totalPredictions)}
                        </div>
                        <div className="text-[9px] text-slate-600">markets</div>
                      </div>

                      {/* Joined Date */}
                      <div className="text-right">
                        <div
                          className="text-[14px] font-bold font-mono text-slate-300"
                          title={
                            holder.joinedDate > 0
                              ? `First on-chain activity: ${new Date(holder.joinedDate).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}`
                              : 'Join date unavailable'
                          }
                        >
                          {holder.joinedDate > 0 ? fmtJoined(holder.joinedDate) : '—'}
                        </div>
                        <div className="text-[9px] text-slate-600">joined</div>
                      </div>

                      {/* Expand chevron */}
                      <span className="text-slate-500 text-xs text-center select-none">{isOpen ? '▾' : '▸'}</span>
                    </div>

                    {isOpen && (
                      <div className="mt-1.5 mb-0.5 rounded-lg border border-violet-400/20 bg-slate-950/40 p-3">
                        {detail?.loading && (
                          <div className="py-4 text-center text-xs text-slate-500 animate-pulse">Loading trader profile…</div>
                        )}

                        {detail?.error && (
                          <div className="flex items-center justify-between gap-2 py-3 text-xs text-rose-300">
                            <span>{detail.error}</span>
                            <button
                              onClick={e => { e.stopPropagation(); void fetchHolderDetail(holder.proxyWallet) }}
                              className="rounded-lg border border-white/10 bg-white/5 px-2 py-1 font-semibold text-slate-200 hover:bg-white/10 cursor-pointer"
                            >
                              Retry
                            </button>
                          </div>
                        )}

                        {detail?.data && (() => {
                          const w = detailWindow[holder.proxyWallet] ?? '1m'
                          const win = detail.data.windows[w]
                          const m = win.metrics
                          return (
                            <div className="space-y-3" onClick={e => e.stopPropagation()}>
                              {/* Per-window P&L graph — 1D / 1W / 1M */}
                              <div className="rounded-xl border border-white/10 bg-slate-950/60 p-3">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="text-[11px] uppercase tracking-wider text-slate-400">
                                    Profit / loss graph · {holderWindowLong(w)}
                                  </span>
                                  <div className="flex items-center gap-1">
                                    {HOLDER_WINDOW_OPTIONS.map(opt => (
                                      <button
                                        key={opt.value}
                                        onClick={e => { e.stopPropagation(); setDetailWindow(prev => ({ ...prev, [holder.proxyWallet]: opt.value })) }}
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
                                  {win.spark.length >= 2 ? (
                                    <HolderMiniSpark values={win.spark} />
                                  ) : (
                                    <div className="py-3 text-center text-[11px] text-slate-500">No P&amp;L history for this window.</div>
                                  )}
                                </div>
                                <div className="mt-1.5 flex items-center justify-between text-[11px]">
                                  <span className="text-slate-400">net · {holderWindowLong(w)}</span>
                                  <span className={`font-semibold ${pnlColor(win.netPnl)}`}>{fmtPnl(win.netPnl)}</span>
                                </div>
                              </div>

                              {/* Shape stats — positive %, max drawdown, slope. NO score. */}
                              <div className="grid grid-cols-3 gap-2">
                                <div className="rounded-lg border border-white/10 bg-white/5 p-2.5 text-center">
                                  <div className="text-[10px] uppercase text-slate-400">Positive</div>
                                  <div className="mt-1 text-sm font-bold text-emerald-300">{m ? `${(m.positiveRatio * 100).toFixed(0)}%` : '—'}</div>
                                  <div className="text-[9px] text-slate-500">time in profit</div>
                                </div>
                                <div className="rounded-lg border border-white/10 bg-white/5 p-2.5 text-center">
                                  <div className="text-[10px] uppercase text-slate-400">Max Draw</div>
                                  <div className="mt-1 text-sm font-bold text-rose-300">{m ? `${(m.maxDrawdown * 100).toFixed(0)}%` : '—'}</div>
                                  <div className="text-[9px] text-slate-500">worst dip</div>
                                </div>
                                <div className="rounded-lg border border-white/10 bg-white/5 p-2.5 text-center">
                                  <div className="text-[10px] uppercase text-slate-400">Slope</div>
                                  <div className="mt-1 text-sm font-bold text-sky-300">{m ? `${m.slopeAngleDeg.toFixed(0)}°` : '—'}</div>
                                  <div className="text-[9px] text-slate-500">climb angle</div>
                                </div>
                              </div>

                              {/* Trader summary — win rate / predictions / joined / volume / all-time P&L */}
                              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                                <div className="rounded-lg border border-white/10 bg-white/5 p-2 text-center">
                                  <div className="text-[10px] uppercase text-slate-400">Real Win Rate</div>
                                  {(() => {
                                    const d = detail.data
                                    const dNetLosing = isWalletNetLosing(d.dollarWinRate, d.profitFactor)
                                    const dWrColor = winRateColorClass(d.winRate, d.dollarWinRate, d.profitFactor, 0.55, 'text-slate-400')
                                    return (
                                      <>
                                        <div className={`mt-0.5 text-sm font-bold font-mono ${dWrColor}`}>
                                          {d.winRate >= 0 ? `${(d.winRate * 100).toFixed(1)}%` : '—'}
                                        </div>
                                        {d.settledMarkets != null && d.settledMarkets > 0 && (
                                          <div className="text-[9px] text-slate-400 font-mono">
                                            {d.winCount ?? 0}W-{d.lossCount ?? 0}L
                                          </div>
                                        )}
                                        {((d.dollarWinRate != null && d.dollarWinRate >= 0) || d.profitFactor != null) && (
                                          <div className={`text-[9px] font-mono ${dNetLosing ? 'text-rose-400/90' : 'text-slate-400'}`}>
                                            {d.dollarWinRate != null && d.dollarWinRate >= 0 ? `${(d.dollarWinRate * 100).toFixed(0)}% $WR` : ''}
                                            {d.profitFactor != null ? `${d.dollarWinRate != null && d.dollarWinRate >= 0 ? ' · ' : ''}${d.profitFactor.toFixed(2)}x PF` : ''}
                                          </div>
                                        )}
                                      </>
                                    )
                                  })()}
                                </div>
                                <div className="rounded-lg border border-white/10 bg-white/5 p-2 text-center">
                                  <div className="text-[10px] uppercase text-slate-400">Predictions</div>
                                  <div className="mt-0.5 text-sm font-bold text-white">{fmtPredictions(detail.data.predictions)}</div>
                                </div>
                                <div className="rounded-lg border border-white/10 bg-white/5 p-2 text-center">
                                  <div className="text-[10px] uppercase text-slate-400">Joined</div>
                                  <div className="mt-0.5 text-sm font-bold text-white">{detail.data.joinedAt > 0 ? fmtJoined(detail.data.joinedAt) : '—'}</div>
                                </div>
                                <div className="rounded-lg border border-white/10 bg-white/5 p-2 text-center">
                                  <div className="text-[10px] uppercase text-slate-400">Volume</div>
                                  <div className="mt-0.5 text-sm font-bold text-white">{fmtUsd(detail.data.volume)}</div>
                                </div>
                                <div className="rounded-lg border border-white/10 bg-white/5 p-2 text-center">
                                  <div className="text-[10px] uppercase text-slate-400">Total P&amp;L</div>
                                  <div className={`mt-0.5 text-sm font-bold ${pnlColor(detail.data.pnl)}`}>{fmtUsd(detail.data.pnl)}</div>
                                </div>
                              </div>
                            </div>
                          )
                        })()}
                      </div>
                    )}
                    </div>
                  )
                })}
              </div>

              {/* Pagination */}
              {totalPages > 1 && (
                <div className="flex items-center justify-between mt-3 pt-2 border-t border-white/5">
                  <button
                    onClick={() => setPage(p => Math.max(0, p - 1))}
                    disabled={page === 0}
                    className="flex items-center gap-1.5 text-[11px] px-3 py-1.5 rounded-lg border border-white/8 bg-white/3 text-slate-400 hover:text-white hover:bg-white/6 disabled:opacity-30 disabled:cursor-not-allowed transition font-medium"
                  >
                    ← Prev
                  </button>
                  <div className="flex items-center gap-1">
                    {Array.from({ length: totalPages }, (_, idx) => (
                      <button
                        key={idx}
                        onClick={() => setPage(idx)}
                        className={`w-6 h-6 rounded text-[9px] font-mono transition ${
                          idx === page
                            ? 'bg-violet-500/30 text-violet-300 border border-violet-500/40'
                            : 'bg-white/3 text-slate-500 hover:bg-white/6 hover:text-white border border-white/5'
                        }`}
                      >
                        {idx + 1}
                      </button>
                    ))}
                  </div>
                  <button
                    onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))}
                    disabled={page === totalPages - 1}
                    className="flex items-center gap-1.5 text-[11px] px-3 py-1.5 rounded-lg border border-white/8 bg-white/3 text-slate-400 hover:text-white hover:bg-white/6 disabled:opacity-30 disabled:cursor-not-allowed transition font-medium"
                  >
                    Next →
                  </button>
                </div>
              )}

              <div className="mt-2 text-[9px] text-slate-700 flex justify-between items-center">
                <span>
                  Showing {page * HOLDERS_PER_PAGE + 1}–{Math.min((page + 1) * HOLDERS_PER_PAGE, allHolders.length)} of {allHolders.length}
                  {isEventMode ? ' · pooled across all markets in this event' : ` · ${currentGroup.outcome}`}
                </span>
                <span>
                  {isEventMode
                    ? 'Ranked by largest position · click a row for the P&L graph · refreshes every 60s'
                    : 'Avg price = weighted avg of BUY trades · refreshes every 60s'}
                </span>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}


// ── Collapsible Markets Panel ─────────────────────────────────────────────────
function MarketsPanel({
  markets,
  selectedMarket,
  setSelectedMarket,
  currentMarket,
  selectedToken,
  setSelectedToken,
}: {
  markets: LiveMarketData[]
  selectedMarket: number
  setSelectedMarket: (i: number) => void
  currentMarket: LiveMarketData | undefined
  selectedToken: number
  setSelectedToken: (i: number) => void
}) {
  const [expanded, setExpanded] = React.useState(true)

  return (
    <div className="rounded-xl border border-white/8 bg-white/2 overflow-hidden">
      {/* Clickable header — toggles visibility like TopHolders */}
      <div
        role="button"
        tabIndex={0}
        className="w-full flex items-center gap-3 px-4 py-3 hover:bg-white/3 transition border-b border-white/6 bg-white/2 cursor-pointer"
        onClick={() => setExpanded(p => !p)}
        onKeyDown={e => e.key === 'Enter' && setExpanded(p => !p)}
      >
        <span className="text-base">📋</span>
        <span className="text-sm font-bold uppercase tracking-widest text-slate-300">Markets</span>
        <span className="text-xs px-2 py-0.5 rounded-full bg-white/8 text-slate-400 font-mono">{markets.length}</span>
        {/* Show selected market name in header when collapsed */}
        {!expanded && currentMarket && (
          <span className="ml-2 text-xs text-sky-300 font-medium truncate max-w-xs">
            → {currentMarket.title}
          </span>
        )}
        <div className="ml-auto flex items-center gap-3">
          {/* Outcome switcher always visible in header */}
          {currentMarket && currentMarket.tokens.length > 1 && (
            <div className="flex items-center gap-1.5" onClick={e => e.stopPropagation()}>
              <span className="text-xs text-slate-500 font-medium uppercase tracking-wider mr-1">Outcome:</span>
              {currentMarket.tokens.map((token, i) => (
                <button
                  key={token.tokenId}
                  id={`token-tab-${i}`}
                  onClick={e => { e.stopPropagation(); setSelectedToken(i) }}
                  className={`text-sm px-3 py-0.5 rounded-lg border transition font-semibold ${
                    selectedToken === i
                      ? token.outcomeName.toLowerCase() === 'yes'
                        ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                        : token.outcomeName.toLowerCase() === 'no'
                        ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
                        : 'border-violet-500/50 bg-violet-500/10 text-violet-300'
                      : 'border-white/7 bg-white/3 text-slate-400 hover:text-white'
                  }`}
                >
                  {token.outcomeName}
                  {token.hasLiveBook ? ' 🟢' : ' 🔴'}
                </button>
              ))}
            </div>
          )}
          <span className="text-slate-500 text-xs">{expanded ? '▲' : '▼'}</span>
        </div>
      </div>

      {/* Collapsible market rows */}
      {expanded && (
        <div className="divide-y divide-white/4">
          {markets.map((market, i) => (
            <button
              key={market.marketId}
              id={`market-tab-${i}`}
              onClick={() => setSelectedMarket(i)}
              className={`w-full flex items-center gap-3 px-4 py-3 text-left transition group ${
                selectedMarket === i ? 'bg-sky-500/10' : 'hover:bg-white/3'
              }`}
              title={market.title}
            >
              <span className={`shrink-0 w-2 h-2 rounded-full mt-0.5 ${
                selectedMarket === i ? 'bg-sky-400' : 'bg-white/15 group-hover:bg-white/30'
              }`} />
              <span className={`flex-1 text-sm font-medium leading-snug ${
                selectedMarket === i ? 'text-sky-200' : 'text-slate-300 group-hover:text-white'
              }`}>
                {market.title}
              </span>
              <span className={`shrink-0 text-xs px-2 py-0.5 rounded-full font-semibold border ${
                !market.active || market.closed
                  ? 'text-slate-500 border-slate-500/30 bg-slate-500/10'
                  : 'text-emerald-400 border-emerald-400/30 bg-emerald-400/10'
              }`}>
                {!market.active || market.closed ? '🔒 Closed' : '● Active'}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// ── Search bar ────────────────────────────────────────────────────────────────
interface SearchBarProps {
  value: string
  onChange: (v: string) => void
  onSearch: () => void
  loading: boolean
}
function SearchBar({ value, onChange, onSearch, loading }: SearchBarProps) {
  const handleKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') onSearch()
  }
  return (
    <div className="flex gap-2">
      <div className="relative flex-1">
        <div className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-sm">🔍</div>
        <input
          id="orderbook-search"
          type="text"
          className="w-full rounded-xl border border-white/10 bg-white/5 pl-9 pr-4 py-3 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-sky-500/50 focus:bg-white/[0.07] transition"
          placeholder="Search event by pasting polymarket.com/event/... URL"
          value={value}
          onChange={e => onChange(e.target.value)}
          onKeyDown={handleKey}
        />
      </div>
      <button
        id="orderbook-search-btn"
        onClick={onSearch}
        disabled={loading || !value.trim()}
        className="px-5 py-3 rounded-xl bg-sky-500/80 hover:bg-sky-400/90 disabled:opacity-40 disabled:cursor-not-allowed text-white text-sm font-semibold transition shrink-0"
      >
        {loading ? '...' : 'Analyze'}
      </button>
    </div>
  )
}

// ── Refresh countdown ring ─────────────────────────────────────────────────────
function RefreshRing({ interval, timeLeft }: { interval: number; timeLeft: number }) {
  const pct = (timeLeft / interval) * 100
  const r = 10
  const circ = 2 * Math.PI * r
  const dashOffset = circ * (1 - pct / 100)
  return (
    <div className="relative flex items-center justify-center" title={`Refreshing in ${timeLeft}s`}>
      <svg width="28" height="28" className="-rotate-90">
        <circle cx="14" cy="14" r={r} fill="none" stroke="rgba(255,255,255,0.05)" strokeWidth="2.5" />
        <circle
          cx="14" cy="14" r={r}
          fill="none"
          stroke="#38bdf8"
          strokeWidth="2.5"
          strokeDasharray={circ}
          strokeDashoffset={dashOffset}
          strokeLinecap="round"
          className="transition-all duration-1000"
        />
      </svg>
      <span className="absolute text-[8px] font-mono text-sky-400">{timeLeft}</span>
    </div>
  )
}

// ── Main Dashboard ─────────────────────────────────────────────────────────────

const REFRESH_INTERVAL = 15 // seconds — heavy analytics sync; L2 book & live scores stream in ms via WS
// const QUICK_SEARCHES = ['Bitcoin', 'US Election', 'Ethereum', 'World Cup', 'AI', 'Fed Rate']

export function OrderbookDashboard() {
  const [query, setQuery] = useState('')
  const [data, setData] = useState<LiveOrderbookResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedMarket, setSelectedMarket] = useState(0)
  const [selectedToken, setSelectedToken] = useState(0)
  const [timeLeft, setTimeLeft] = useState(REFRESH_INTERVAL)
  const [isLive, setIsLive] = useState(false)
  const [debugMode, setDebugMode] = useState(false)
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null)
  const [recentSearches, setRecentSearches] = useState<string[]>([])
  const [bankrollUsd, setBankrollUsd] = useState<number>(() => {
    if (typeof window === 'undefined') return 250
    const saved = Number(window.localStorage.getItem('ob_bankroll_usd'))
    return Number.isFinite(saved) && saved >= 25 ? saved : 250
  })
  const [maxTradeUsd, setMaxTradeUsd] = useState<number>(() => {
    if (typeof window === 'undefined') return 50
    const saved = Number(window.localStorage.getItem('ob_max_trade_usd'))
    return Number.isFinite(saved) && saved >= 5 ? saved : 50
  })

  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('ob_bankroll_usd', String(bankrollUsd))
    }
  }, [bankrollUsd])
  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('ob_max_trade_usd', String(maxTradeUsd))
    }
  }, [maxTradeUsd])

  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const countdownRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const currentQueryRef = useRef('')
  const inFlightRef = useRef(false)
  const hasDataRef = useRef(false)

  // Esports live streaming + real-time match telemetry state
  const [showEsportsStream, setShowEsportsStream] = useState(false)
  const [esportsStreamData, setEsportsStreamData] = useState<{
    isEsports: boolean
    matchedMatch: LiveMatchTelemetry | null
    streams: StreamSourceItem[]
    topLiveStreams: StreamSourceItem[]
  } | null>(null)

  const fetchData = useCallback(async (q: string) => {
    if (!q.trim() || inFlightRef.current) return
    inFlightRef.current = true
    if (!hasDataRef.current) setLoading(true)
    setError(null)
    try {
      // Detect if it's a URL or slug
      let apiUrl: string
      if (q.includes('polymarket.com') || q.includes('/event/')) {
        apiUrl = `/api/live-orderbook?url=${encodeURIComponent(q)}`
      } else if (/^[a-z0-9-]+$/.test(q.trim()) && q.includes('-')) {
        apiUrl = `/api/live-orderbook?slug=${encodeURIComponent(q.trim())}`
      } else {
        apiUrl = `/api/live-orderbook?q=${encodeURIComponent(q.trim())}`
      }
      const res = await fetch(apiUrl)
      const json = (await res.json()) as APIResponse<LiveOrderbookResponse>
      if (!json.success || !json.data) {
        throw new Error(json.error || 'Failed to fetch orderbook data')
      }
      hasDataRef.current = true
      setData(json.data)
      setLastUpdated(new Date())
      setIsLive(true)
    } catch (err) {
      if (!hasDataRef.current) {
        setError(err instanceof Error ? err.message : 'Failed to fetch data')
        setIsLive(false)
      }
    } finally {
      inFlightRef.current = false
      setLoading(false)
    }
  }, [])

  const handleSearch = useCallback(() => {
    const q = query.trim()
    if (!q) return
    currentQueryRef.current = q
    setSelectedMarket(0)
    setSelectedToken(0)
    setIsLive(false)
    // Add to recent searches
    setRecentSearches(prev => {
      const next = [q, ...prev.filter(s => s !== q)].slice(0, 5)
      return next
    })
    // Stop existing auto-refresh
    if (intervalRef.current) clearInterval(intervalRef.current)
    if (countdownRef.current) clearInterval(countdownRef.current)
    // Fetch immediately
    void fetchData(q)
    // Start auto-refresh
    setTimeLeft(REFRESH_INTERVAL)
    intervalRef.current = setInterval(() => {
      void fetchData(currentQueryRef.current)
      setTimeLeft(REFRESH_INTERVAL)
    }, REFRESH_INTERVAL * 1000)
    countdownRef.current = setInterval(() => {
      setTimeLeft(prev => Math.max(0, prev - 1))
    }, 1000)
  }, [query, fetchData])

  const handleQuickSearch = (q: string) => {
    setQuery(q)
    currentQueryRef.current = q
    setSelectedMarket(0)
    setSelectedToken(0)
    // Stop existing
    if (intervalRef.current) clearInterval(intervalRef.current)
    if (countdownRef.current) clearInterval(countdownRef.current)
    void fetchData(q)
    setTimeLeft(REFRESH_INTERVAL)
    intervalRef.current = setInterval(() => {
      void fetchData(currentQueryRef.current)
      setTimeLeft(REFRESH_INTERVAL)
    }, REFRESH_INTERVAL * 1000)
    countdownRef.current = setInterval(() => {
      setTimeLeft(prev => Math.max(0, prev - 1))
    }, 1000)
  }

  useEffect(() => {
    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current)
      if (countdownRef.current) clearInterval(countdownRef.current)
    }
  }, [])

  // Support deep linking via /orderbook?q=<slug-or-query>
  useEffect(() => {
    if (typeof window === 'undefined') return
    const params = new URLSearchParams(window.location.search)
    if (params.get('debug') === '1') setDebugMode(true)
    const initialQ = params.get('q') || params.get('slug')
    if (initialQ && initialQ.trim()) {
      const qVal = initialQ.trim()
      setQuery(qVal)
      currentQueryRef.current = qVal
      void fetchData(qVal)
      setTimeLeft(REFRESH_INTERVAL)
      if (intervalRef.current) clearInterval(intervalRef.current)
      if (countdownRef.current) clearInterval(countdownRef.current)
      intervalRef.current = setInterval(() => {
        void fetchData(currentQueryRef.current)
        setTimeLeft(REFRESH_INTERVAL)
      }, REFRESH_INTERVAL * 1000)
      countdownRef.current = setInterval(() => {
        setTimeLeft(prev => Math.max(0, prev - 1))
      }, 1000)
    }
  }, [fetchData])

  // Fetch matching live esports streams & telemetry whenever event changes or stream panel is opened
  const activeEventTitle = data?.eventTitle || query
  const esportsInFlightRef = useRef(false)
  const fetchEsportsStreams = useCallback(async (qText: string) => {
    if (esportsInFlightRef.current) return
    esportsInFlightRef.current = true
    try {
      const res = await fetch('/api/esports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'streams', query: qText }),
      })
      if (!res.ok) return
      const json = await res.json()
      if (json.success) {
        setEsportsStreamData({
          isEsports: Boolean(json.isEsports),
          matchedMatch: json.matchedMatch ?? null,
          streams: json.streams ?? [],
          topLiveStreams: json.topLiveStreams ?? [],
        })
        if (json.isEsports) {
          setShowEsportsStream(true)
        }
      }
    } catch { /* ignore */ } finally {
      esportsInFlightRef.current = false
    }
  }, [])

  useEffect(() => {
    // Wait for initial eventTitle lookup when loading a slug so the stream doesn't mount twice
    if (loading && !data) return
    if (!activeEventTitle && !showEsportsStream) return
    void fetchEsportsStreams(activeEventTitle || '')
    if (!showEsportsStream) return
    const timer = setInterval(() => {
      void fetchEsportsStreams(activeEventTitle || '')
    }, 4_000)
    return () => clearInterval(timer)
  }, [activeEventTitle, showEsportsStream, fetchEsportsStreams, loading, data])

  // Current selection
  const currentMarket = data?.markets?.[selectedMarket]
  const currentToken = currentMarket?.tokens?.[selectedToken]

  // Direct browser-to-Polymarket CLOB WebSocket for sub-100ms live orderbook & curve updates
  const activeMarketTokenIds = useMemo(
    () => (currentMarket && !currentMarket.closed ? currentMarket.tokens.map(t => t.tokenId) : []),
    [currentMarket],
  )
  const seedTradesMap = useMemo(() => {
    if (!currentMarket) return undefined
    const map: Record<string, LiveTradeTick[]> = {}
    for (const t of currentMarket.tokens) {
      if (t.recentTrades?.length) {
        map[t.tokenId] = t.recentTrades.map(tr => ({
          tokenId: t.tokenId,
          price: tr.price,
          size: tr.size,
          side: tr.side,
          timestamp: tr.timestamp,
        }))
      }
    }
    return map
  }, [currentMarket])
  const { books: wsBooks, stats: wsStats } = usePolymarketLiveStream(activeMarketTokenIds, seedTradesMap)
  const { scoreState: liveSportsScore, connected: sportsWsConnected } = usePolymarketSportsStream(
    data?.eventSlug,
    data?.liveEventScore ?? null,
    { eventTitle: data?.eventTitle, teamNames: currentMarket?.outcomes },
  )
  const { connected: bo3WsConnected } = useBo3LiveStream(
    Boolean(showEsportsStream || esportsStreamData?.isEsports || liveSportsScore?.live),
    () => { void fetchEsportsStreams(activeEventTitle || '') },
  )
  const {
    liveEdge,
    reactionWindow,
    liveEventMatrix,
    liveEventIntel,
    markoutSummary,
    feedLag,
    truthEstimate,
    robustStats,
    priceDrivers,
    walletSkillByToken,
    behaviouralBias,
    negRiskReport,
    makerPlan,
    sessionVerification,
  } = useLiveQuantDecision({
    data,
    currentMarket,
    selectedTokenIdx: selectedToken,
    wsBooks,
    matchedMatch: esportsStreamData?.matchedMatch ?? null,
    liveSportsScore,
    bankrollUsd,
    maxTradeUsd,
  })
  const wsCurrent = currentToken ? wsBooks[currentToken.tokenId] : undefined
  const activeEdge = liveEdge ?? currentToken?.edge ?? null
  const activeEventMatrix = liveEventMatrix ?? data?.eventMatrix
  const activeEventIntel = liveEventIntel ?? data?.eventIntel ?? null

  const baseAnalytics = currentToken?.analytics ?? null
  const analytics: OrderBookAnalytics | null = useMemo(() => {
    if (!baseAnalytics) return null
    if (!wsCurrent || (wsCurrent.bids.length === 0 && wsCurrent.asks.length === 0)) return baseAnalytics
    return {
      ...baseAnalytics,
      bestBid: wsCurrent.bestBid,
      bestAsk: wsCurrent.bestAsk,
      spread: wsCurrent.spread,
      midpoint: wsCurrent.midpoint,
      bidAskImbalance: wsCurrent.imbalance,
      timestamp: wsCurrent.updatedAt,
    }
  }, [baseAnalytics, wsCurrent])

  const bookSnapshot = useMemo(() => {
    if (wsCurrent && (wsCurrent.bids.length > 0 || wsCurrent.asks.length > 0)) {
      return {
        bids: wsCurrent.bids,
        asks: wsCurrent.asks,
        bidLevels: wsCurrent.bids.length,
        askLevels: wsCurrent.asks.length,
      }
    }
    return currentToken?.bookSnapshot ?? null
  }, [wsCurrent, currentToken])

  const liveRecentTrades = useMemo(() => {
    const httpTrades = currentToken?.recentTrades ?? []
    const wsTrades = wsCurrent?.recentTrades ?? []
    if (wsTrades.length === 0) return httpTrades
    const merged = [...httpTrades, ...wsTrades.map(t => ({
      price: t.price,
      size: t.size,
      side: t.side,
      timestamp: t.timestamp,
    }))]
    return merged.slice(-80)
  }, [currentToken?.recentTrades, wsCurrent?.recentTrades])

  const hasLiveBook = Boolean((currentToken?.hasLiveBook ?? false) || (wsCurrent && (wsCurrent.bids.length > 0 || wsCurrent.asks.length > 0)))

  return (
    <div className="min-h-screen bg-[#06101f] text-white">
      {/* Top gradient accent */}
      <div className="fixed inset-0 pointer-events-none overflow-hidden">
        <div className="absolute -top-40 -left-40 w-150 h-150 rounded-full bg-sky-500/6 blur-3xl" />
        <div className="absolute -top-20 right-0 w-100 h-100 rounded-full bg-violet-500/5 blur-3xl" />
        <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-200 h-100 rounded-full bg-sky-400/3 blur-3xl" />
      </div>

      <div className="relative  mx-auto px-4 py-8 space-y-6">
        {/* Header */}
        <div className="flex items-center gap-4 w-full">
          <div className='w-full'>
            <div className="flex items-center justify-between gap-2 mb-1">
             <div className='flex items-center gap-4'>
               <h1 className="text-[2.5vw]">
                📡<span className='text-[2.5vw] font-black tracking-tight bg-linear-to-r from-sky-300 via-blue-300 to-violet-300 bg-clip-text text-transparent'>Real-Time Orderbook Analytics</span>
              </h1>
                <div className="flex mt-2.5 items-center gap-3 shrink-0">
                {wsStats.connected ? (
                  <div className="flex items-center gap-2 px-2.5 py-1 rounded-full border border-emerald-400/35 bg-emerald-500/10">
                    <LiveDot active />
                    <span className="text-xs font-mono font-bold text-emerald-300 tracking-wider">
                      WS LIVE
                      {wsStats.lastLatencyMs != null ? ` · ${wsStats.lastLatencyMs}ms` : ''}
                      {wsStats.framesPerSec > 0 ? ` · ${wsStats.framesPerSec}/s` : ''}
                      {sportsWsConnected ? ' · SCORE WS' : ''}
                      {bo3WsConnected ? ' · BO3 WS' : ''}
                    </span>
                  </div>
                ) : isLive && (
                  <>
                    <RefreshRing interval={REFRESH_INTERVAL} timeLeft={timeLeft} />
                    <div className="flex items-center gap-1.5">
                      <LiveDot active />
                      <span className="text-[1vw] uppercase tracking-widest text-emerald-400 font-semibold">LIVE</span>
                    </div>
                  </>
                )}
                </div>
             </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={() => setShowEsportsStream(s => !s)}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold uppercase tracking-wider cursor-pointer transition ${
                    showEsportsStream
                      ? 'border-violet-400/50 bg-violet-500/25 text-violet-200'
                      : 'border-white/15 bg-white/5 text-slate-300 hover:border-violet-400/40'
                  }`}
                >
                  📺 {showEsportsStream ? 'Hide Stream' : 'Esports Stream'}
                </button>
                <button
                  onClick={() => window.location.href = `${window.location.origin}/esports`}
                  className='inline-flex rounded-full border border-amber-400/25 bg-amber-400/10 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-amber-300 cursor-pointer'
                >
                  🎮 Scanner
                </button>
                <button onClick={()=>window.location.href=`${window.location.origin}`} className='inline-flex rounded-full border border-red-400/20 bg-red-400/10 px-3 py-1 text-[1vw] font-semibold uppercase tracking-[0.28em] text-red-300 cursor-pointer'>Main Page</button>
              </div>
            </div>
          </div>
        </div>

        {/* Search */}
        <div className="rounded-2xl border border-white/7 bg-white/2 p-4 space-y-3">
          <SearchBar value={query} onChange={setQuery} onSearch={handleSearch} loading={loading} />

          {/* Quick search chips */}
          {/* <div className="flex flex-wrap gap-2">
            <span className="text-[15px] text-slate-600 self-center font-medium uppercase tracking-wider">Quick:</span>
            {QUICK_SEARCHES.map(q => (
              <button
                key={q}
                id={`quick-search-${q.toLowerCase().replace(/\s+/g, '-')}`}
                onClick={() => handleQuickSearch(q)}
                className="text-[14px] px-3 py-1 rounded-full border border-white/8 bg-white/4 text-slate-300 hover:bg-white/8 hover:border-sky-500/30 hover:text-sky-300 transition"
              >
                {q}
              </button>
            ))}
          </div> */}

          {/* Recent searches */}
          {recentSearches.length > 0 && (
            <div className="flex flex-wrap gap-2">
              <span className="text-[10px] text-slate-600 self-center font-medium uppercase tracking-wider">Recent:</span>
              {recentSearches.map(q => (
                <button
                  key={q}
                  onClick={() => { setQuery(q); handleQuickSearch(q) }}
                  className="text-[11px] px-2.5 py-0.5 rounded-full border border-sky-500/20 bg-sky-500/5 text-sky-400 hover:bg-sky-500/10 transition"
                >
                  ↺ {q}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Live Esports Broadcast & Match Telemetry Panel */}
        {showEsportsStream && (
          <EsportsStreamPlayer
            streams={esportsStreamData?.streams ?? []}
            topLiveStreams={esportsStreamData?.topLiveStreams ?? []}
            matchedMatch={esportsStreamData?.matchedMatch ?? null}
            polymarketMidpoint={analytics?.midpoint ?? null}
            eventKey={data?.eventSlug ?? ''}
            title={data?.eventTitle ? `Live Stream · ${data.eventTitle}` : 'Live Esports Low-Latency Stream (~2-4s)'}
            compact
          />
        )}

        {/* Error */}
        {error && (
          <div className="rounded-xl border border-rose-400/20 bg-rose-400/5 px-4 py-3">
            <div className="text-sm text-rose-300 font-semibold">❌ {error}</div>
            <div className="text-xs text-slate-500 mt-1">
              Try searching for: "Bitcoin", "NBA", "US election" or paste a full polymarket.com/event/... URL
            </div>
          </div>
        )}

        {/* Loading skeleton */}
        {loading && !data && (
          <div className="space-y-4 animate-pulse">
            <div className="h-20 rounded-2xl bg-white/3" />
            <div className="grid grid-cols-4 gap-2">
              {[1, 2, 3, 4].map(i => <div key={i} className="h-16 rounded-xl bg-white/3" />)}
            </div>
            <div className="h-40 rounded-xl bg-white/3" />
          </div>
        )}

        {/* Data */}
        {data && (
          <div className="space-y-5">
            {/* Event header */}
            <div className="rounded-2xl border border-white/7 bg-linear-to-br from-sky-500/4 to-violet-500/3 p-4">
              <div className="flex items-start justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 mb-1 flex-wrap">
                    <span className={`text-[10px] px-2 py-0.5 rounded-full font-semibold uppercase tracking-wider border ${
                      data.active && !data.closed
                        ? 'text-emerald-400 border-emerald-400/30 bg-emerald-400/10'
                        : 'text-slate-500 border-slate-500/30 bg-slate-500/10'
                    }`}>
                      {data.active && !data.closed ? '● ACTIVE' : '● CLOSED'}
                    </span>
                    <span className="text-[10px] text-slate-500 font-mono">via {data.resolvedVia}</span>
                    {lastUpdated && (
                      <span className="text-[10px] text-slate-600">
                        Updated {lastUpdated.toLocaleTimeString()}
                      </span>
                    )}
                  </div>
                  <h2 className="text-lg font-bold text-white truncate">{data.eventTitle}</h2>
                  <p className="text-xs text-slate-400 mt-1 line-clamp-2">{data.eventDescription}</p>
                </div>

                {/* Summary stats */}
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 shrink-0">
                  <div className="text-center">
                    <div className="text-lg font-black font-mono text-sky-300">{data.summary.totalMarkets}</div>
                    <div className="text-[9px] uppercase tracking-wider text-slate-500">Markets</div>
                  </div>
                  <div className="text-center">
                    <div className="text-lg font-black font-mono text-emerald-300">{data.summary.totalTokensAnalyzed}</div>
                    <div className="text-[9px] uppercase tracking-wider text-slate-500">Live Tokens</div>
                  </div>
                  <div className="text-center">
                    <div className={`text-lg font-black font-mono ${data.summary.hasLiveData ? 'text-emerald-300' : 'text-rose-400'}`}>
                      {data.summary.hasLiveData ? '✓' : '✕'}
                    </div>
                    <div className="text-[9px] uppercase tracking-wider text-slate-500">Live Data</div>
                  </div>
                </div>
              </div>

              {/* Institutional Event-Level Intelligence (Spoof-Filtered Liquidity-Weighted Skew,
                  Real Whale & Split-Cluster USD Flow, Best Actionable Net Edge, and Latency Window) */}
              {data.summary.hasLiveData && (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-3 pt-3 border-t border-white/6">
                  <MetricCard
                    label="Event Smart Imbalance"
                    value={
                      activeEventIntel
                        ? `${activeEventIntel.smartImbalance >= 0 ? '+' : ''}${(activeEventIntel.smartImbalance * 100).toFixed(1)}%`
                        : '—'
                    }
                    sub={
                      activeEventIntel?.completeSetArb
                        ? `Arb +${activeEventIntel.completeSetArb.underroundCents.toFixed(1)}¢ · ${activeEventIntel.completeSetArb.marketTitle.slice(0, 26)}`
                        : activeEventIntel?.strongestSkew
                          ? `Top: ${activeEventIntel.strongestSkew.outcomeName} ${(activeEventIntel.strongestSkew.imbalance * 100).toFixed(0)}% · OFI ${(activeEventIntel.eventOfi * 100).toFixed(0)}%`
                          : 'Liquidity-weighted, spoof-filtered'
                    }
                    tone={
                      activeEventIntel && activeEventIntel.smartImbalance > 0.08
                        ? 'green'
                        : activeEventIntel && activeEventIntel.smartImbalance < -0.08
                          ? 'red'
                          : 'neutral'
                    }
                    icon="⚖️"
                  />
                  <MetricCard
                    label="Event Whale & Clusters"
                    value={
                      activeEventIntel && activeEventIntel.totalWhaleClusterUsd >= 100
                        ? `${activeEventIntel.netWhaleClusterUsd >= 0 ? '+' : '-'}${fmtUsd(Math.abs(activeEventIntel.netWhaleClusterUsd))}`
                        : 'QUIET'
                    }
                    sub={
                      activeEventIntel && activeEventIntel.totalWhaleClusterUsd >= 100
                        ? `${activeEventIntel.dominantWhaleDirection} · ${activeEventIntel.clusterCount} clusters · ${activeEventIntel.whaleBookAlignment}`
                        : 'No institutional splits or outliers'
                    }
                    tone={
                      activeEventIntel?.dominantWhaleDirection === 'BUY'
                        ? 'green'
                        : activeEventIntel?.dominantWhaleDirection === 'SELL'
                          ? 'red'
                          : activeEventIntel?.dominantWhaleDirection === 'MIXED'
                            ? 'amber'
                            : 'neutral'
                    }
                    icon="🐋"
                  />
                  <MetricCard
                    label="Best Event Net Edge"
                    value={
                      activeEventMatrix?.bestOpportunity
                        ? `+${activeEventMatrix.bestOpportunity.netEdgeCents.toFixed(1)}¢`
                        : '—'
                    }
                    sub={
                      activeEventMatrix?.bestOpportunity
                        ? `${activeEventMatrix.bestOpportunity.action.replace('_', ' ')} ${activeEventMatrix.bestOpportunity.outcomeName} ($${activeEventMatrix.bestOpportunity.recommendedUsd})`
                        : 'No market clears fee hurdle'
                    }
                    tone={activeEventMatrix?.bestOpportunity ? 'green' : 'neutral'}
                    icon="🎯"
                  />
                  <MetricCard
                    label="Feed-to-Book Window"
                    value={
                      reactionWindow?.state === 'SNIPE_OPEN'
                        ? 'SNIPE OPEN'
                        : reactionWindow?.state === 'MAKERS_FADED'
                          ? 'MAKERS FADED'
                          : reactionWindow?.state === 'MODEL_EDGE'
                            ? `+${reactionWindow.edgeCents.toFixed(1)}¢ EDGE`
                            : reactionWindow?.state === 'PRICED_IN'
                              ? 'PRICED IN'
                              : 'MONITORING'
                    }
                    sub={
                      sessionVerification.total > 0 && sessionVerification.hitRatePct != null
                        ? `Lead Hit ${sessionVerification.hitRatePct.toFixed(0)}% (${sessionVerification.hits}/${sessionVerification.total})`
                        : reactionWindow?.msSinceEvent != null
                          ? `Score Δ ${(reactionWindow.msSinceEvent / 1000).toFixed(1)}s ago`
                          : 'Waiting on score / book impulse'
                    }
                    tone={
                      reactionWindow?.state === 'SNIPE_OPEN'
                        ? 'green'
                        : reactionWindow?.state === 'MAKERS_FADED'
                          ? 'amber'
                          : reactionWindow?.state === 'MODEL_EDGE'
                            ? 'sky'
                            : 'neutral'
                    }
                    icon="⚡"
                  />
                </div>
              )}
            </div>

            {/* Market selector — collapsible structured list */}
            {data.markets.length > 0 && (
              <MarketsPanel
                markets={data.markets}
                selectedMarket={selectedMarket}
                setSelectedMarket={(i) => { setSelectedMarket(i); setSelectedToken(0) }}
                currentMarket={currentMarket}
                selectedToken={selectedToken}
                setSelectedToken={setSelectedToken}
              />
            )}

            {/* ═══ LIVE 50ms ACTION & EXECUTION TERMINAL ═════════════════════ */}
            {currentMarket && currentToken && (
              <LiveExecutionTerminal
                outcomeName={currentToken.outcomeName}
                edge={activeEdge}
                reactionWindow={reactionWindow}
                markoutSummary={markoutSummary}
                feedLag={feedLag}
                truthEstimate={truthEstimate}
                sessionHitRate={sessionVerification.hitRatePct}
                sessionSamples={sessionVerification.total}
                bankrollUsd={bankrollUsd}
                maxTradeUsd={maxTradeUsd}
                onChangeBankroll={setBankrollUsd}
                onChangeMaxTrade={setMaxTradeUsd}
              />
            )}

            {/* Cross-market execution ranking across all markets in this event */}
            {activeEventMatrix && (
              <EventActionMatrix
                eventMatrix={activeEventMatrix}
                markets={data.markets}
                onSelectTarget={(mIdx, tIdx) => {
                  setSelectedMarket(mIdx)
                  setSelectedToken(tIdx)
                }}
              />
            )}

            {/* ═══ LIVE DUAL PROBABILITY CURVE & REAL MATCH WIN % ═══════════
                 Polymarket-style multi-outcome probability curve (ALL / GAME / LIVE)
                 overlaid with the exact real-time match/model probability line. */}
            {currentMarket && (
              <div className="space-y-0">
                <SectionTitle icon="📈">Live Probability Curve & Real Match %</SectionTitle>
                <LiveProbabilityCurve
                  market={currentMarket}
                  eventTitle={data.eventTitle}
                  eventMarkets={data.markets}
                  matchedMatch={esportsStreamData?.matchedMatch ?? null}
                  serverEsportsMatch={data.esportsMatch ?? null}
                  liveSportsScore={liveSportsScore}
                  feedLag={feedLag}
                  truthEstimate={truthEstimate}
                  walletSkillByToken={walletSkillByToken}
                  priceDrivers={priceDrivers}
                  structuralFairProb={
                    activeEventMatrix?.ranked.find(
                      (r) => r.tokenId === currentMarket.tokens[0]?.tokenId && Boolean(r.structuralNote),
                    )?.fairProb ?? null
                  }
                  computedAt={data.computedAt}
                  liveStreamBooks={wsBooks}
                  wsConnected={wsStats.connected}
                  selectedTokenIndex={selectedToken}
                  onSelectOutcome={setSelectedToken}
                />
              </div>
            )}

            {/* ═══ BUY / SELL ORDERBOOK GRAPH & PRESSURE GAUGE ════════════════
                 Interactive cumulative depth curve + DOM heatmap ladder with
                 live edge overlay, whale markers, and recent tape prints. */}
            {currentMarket && (
              <div className="space-y-0">
                <SectionTitle icon="📊">Orderbook Depth & Buy/Sell Pressure</SectionTitle>
                {hasLiveBook && analytics && (bookSnapshot?.bids.length || bookSnapshot?.asks.length) ? (
                  <OrderbookGraph
                    tokenId={currentToken?.tokenId}
                    outcomeName={currentToken?.outcomeName}
                    bids={bookSnapshot?.bids ?? []}
                    asks={bookSnapshot?.asks ?? []}
                    midpoint={analytics.midpoint}
                    bestBid={analytics.bestBid}
                    bestAsk={analytics.bestAsk}
                    spread={analytics.spread}
                    imbalance={wsCurrent?.imbalance ?? analytics.bidAskImbalance}
                    recentTrades={liveRecentTrades}
                    whaleOrders={(analytics.whaleOrders ?? []).map(w => ({
                      price: w.price,
                      size: w.size,
                      side: w.side as 'BUY' | 'SELL',
                      modifiedZ: w.modifiedZ,
                    }))}
                    edgeDirection={activeEdge ? (activeEdge.direction === 'HOLD' ? 'FLAT' : activeEdge.direction) : undefined}
                    edgeConviction={activeEdge?.conviction}
                    teamPressures={(currentMarket.tokens ?? []).map((t, idx) => {
                      const wsTok = wsBooks[t.tokenId]
                      const bidsList = wsTok?.bids.length ? wsTok.bids : (t.bookSnapshot?.bids ?? [])
                      const asksList = wsTok?.asks.length ? wsTok.asks : (t.bookSnapshot?.asks ?? [])
                      const totalBidSize = bidsList.reduce((s, l) => s + l.size, 0)
                      const totalAskSize = asksList.reduce((s, l) => s + l.size, 0)
                      return {
                        tokenId: t.tokenId,
                        outcomeName: t.outcomeName,
                        imbalance: wsTok?.imbalance ?? t.analytics?.bidAskImbalance ?? 0,
                        totalBidSize,
                        totalAskSize,
                        isSelected: idx === selectedToken,
                      }
                    })}
                    onSelectOutcome={(tid) => {
                      const idx = (currentMarket.tokens ?? []).findIndex(t => t.tokenId === tid)
                      if (idx >= 0) setSelectedToken(idx)
                    }}
                  />
                ) : (
                  <EmptyAnalytics />
                )}
              </div>
            )}

            {/* ═══ WHALE INTELLIGENCE (EVENT-SCOPED) ═══════════════════════════
                 Per-outcome whale flow, multi-order accumulation alerts, whale
                 vs order flow alignment, and top outlier prints. */}
            {currentMarket && (
              <div className="space-y-0">
                <SectionTitle icon="🐋">Whale Intelligence</SectionTitle>
                <WhaleAlertPanel
                  allTokens={(currentMarket.tokens ?? []).map(t => ({
                    outcomeName: t.outcomeName,
                    tokenId: t.tokenId,
                    analytics: t.analytics ? {
                      whaleOrders: t.analytics.whaleOrders ?? [],
                      whaleActivity: t.analytics.whaleActivity ?? 0,
                      whaleSampleSize: t.analytics.whaleSampleSize ?? 0,
                      whaleGateReason: t.analytics.whaleGateReason,
                      netOrderFlow: t.analytics.netOrderFlow ?? 0,
                      buyVolume: t.analytics.buyVolume ?? 0,
                      sellVolume: t.analytics.sellVolume ?? 0,
                      tradeCount: t.analytics.tradeCount ?? 0,
                    } : null,
                  }))}
                  edgeDirection={activeEdge ? (activeEdge.direction === 'HOLD' ? 'FLAT' : activeEdge.direction) : undefined}
                  edgeConviction={activeEdge?.conviction}
                  walletSkillByToken={walletSkillByToken}
                />
              </div>
            )}

            {/* Live Microstructure (Spoof-Filtered OFI, VPIN/VSIP, Hawkes Burst, Guard) + Cost Ladder */}
            {currentMarket && hasLiveBook && analytics && (
              <MicrostructureAlphaPanel
                a={analytics}
                edge={activeEdge}
                cancelSkew={wsCurrent?.cancelSkew ?? 0}
                markoutSummary={markoutSummary}
                robustStats={robustStats}
                priceDrivers={priceDrivers}
                makerPlan={makerPlan}
                negRiskReport={negRiskReport}
                behaviouralBias={behaviouralBias}
                debugMode={debugMode}
              />
            )}

            {/* Top Holders — pooled across every market in the event. */}
            {currentMarket && currentMarket.conditionId && (
              <div className="space-y-0">
                <SectionTitle icon="👑">Top Share Holders</SectionTitle>
                <TopHoldersPanel
                  conditionId={currentMarket.conditionId}
                  tokens={(currentMarket.tokens ?? []).map(t => ({ tokenId: t.tokenId, outcomeName: t.outcomeName }))}
                  eventSlug={data.eventSlug}
                />
              </div>
            )}
          </div>
        )}

        {/* Initial empty state */}
        {!data && !loading && !error && (
          <div className="rounded-2xl border border-white/5 bg-white/2 p-12 text-center space-y-4">
            <div className="text-5xl">📡</div>
            <div>
              <div className="text-xl font-bold text-white mb-2">Search Any Market</div>
              <div className="text-sm text-slate-500 max-w-md mx-auto">
                Enter a topic like <span className="text-sky-400">"Bitcoin"</span>... or paste a full Polymarket URL to get real-time L2/L3 orderbook analytics
              </div>
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              {['Bitcoin price', 'AI regulation'].map(q => (
                <button
                  key={q}
                  onClick={() => handleQuickSearch(q)}
                  className="text-sm px-4 py-2 rounded-xl border border-white/8 bg-white/4 text-slate-300 hover:bg-sky-500/10 hover:border-sky-500/30 hover:text-sky-300 transition"
                >
                  {q} →
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="text-center text-[10px] text-slate-700 pb-4">
          Data from Polymarket CLOB API · Orderbook refreshes every {REFRESH_INTERVAL}s · Holders refresh every 60s · Analytics computed server-side
        </div>
      </div>
    </div>
  )
}

export default OrderbookDashboard
