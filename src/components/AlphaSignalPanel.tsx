'use client'

import React, { useEffect, useState, useCallback, useMemo } from 'react'

/* ─────────────────────────── shared types ────────────────────────────── */

interface TokenSignalTerm {
  name: string
  value: number
  available: boolean
}

interface TokenSignalGates {
  pass: boolean
  blockedBy: string | null
  gates: { gate: string; pass: boolean }[]
}

interface TokenSignalHysteresis {
  active: boolean
  progress: string
  transition: string
}

interface TokenSignal {
  direction: 'long' | 'short' | 'flat'
  score: number
  regime: string
  terms: TokenSignalTerm[]
  termsAvailable: number
  expectedEdgeCents: number
  roundTripCostCents: number
  gates: TokenSignalGates
  hysteresis: TokenSignalHysteresis
}

interface OrderBookAnalytics {
  imbalance?: number
  [key: string]: any
}

interface StrategyVerdict {
  name: string
  verdict: string
  edge: number
}

interface TokenAlphaSignal {
  tokenId: string
  outcome: string
  action: 'STRONG_BUY' | 'BUY' | 'HOLD' | 'SELL' | 'STRONG_SELL'
  confidence: number
  edge: number
  strategies: StrategyVerdict[]
  reasoning: string
  entryPrice: number | null
  targetPrice: number | null
  stopLoss: number | null
}

interface AlphaSignalResponse {
  eventSlug: string
  timestamp: string
  signals: TokenAlphaSignal[]
}

/* ──────────────────────────── props ──────────────────────────────────── */

interface AlphaSignalPanelProps {
  eventSlug: string | null
  tokenId: string | null
  outcomeName: string
  signal: TokenSignal | null
  analytics: OrderBookAnalytics | null
}

/* ──────────────────────────── helpers ────────────────────────────────── */

const ACTION_CONFIG: Record<string, {
  label: string
  arrow: string
  gradient: string
  glow: string
  border: string
  textColor: string
  pulseColor: string
  bgBadge: string
}> = {
  STRONG_BUY: {
    label: 'STRONG BUY',
    arrow: '▲▲',
    gradient: 'from-emerald-600/30 via-emerald-500/20 to-emerald-900/10',
    glow: 'shadow-[0_0_40px_rgba(16,185,129,0.35)]',
    border: 'border-emerald-400/40',
    textColor: 'text-emerald-300',
    pulseColor: 'bg-emerald-400',
    bgBadge: 'bg-emerald-500/20 text-emerald-300 border-emerald-400/30',
  },
  BUY: {
    label: 'BUY',
    arrow: '▲',
    gradient: 'from-emerald-600/20 via-emerald-500/10 to-transparent',
    glow: 'shadow-[0_0_24px_rgba(16,185,129,0.2)]',
    border: 'border-emerald-400/25',
    textColor: 'text-emerald-300',
    pulseColor: 'bg-emerald-400',
    bgBadge: 'bg-emerald-500/15 text-emerald-300 border-emerald-400/20',
  },
  HOLD: {
    label: 'HOLD',
    arrow: '●',
    gradient: 'from-slate-600/20 via-slate-500/10 to-transparent',
    glow: '',
    border: 'border-slate-500/25',
    textColor: 'text-slate-300',
    pulseColor: 'bg-slate-400',
    bgBadge: 'bg-slate-500/15 text-slate-300 border-slate-500/20',
  },
  SELL: {
    label: 'SELL',
    arrow: '▼',
    gradient: 'from-rose-600/20 via-rose-500/10 to-transparent',
    glow: 'shadow-[0_0_24px_rgba(244,63,94,0.2)]',
    border: 'border-rose-400/25',
    textColor: 'text-rose-300',
    pulseColor: 'bg-rose-400',
    bgBadge: 'bg-rose-500/15 text-rose-300 border-rose-400/20',
  },
  STRONG_SELL: {
    label: 'STRONG SELL',
    arrow: '▼▼',
    gradient: 'from-rose-600/30 via-rose-500/20 to-rose-900/10',
    glow: 'shadow-[0_0_40px_rgba(244,63,94,0.35)]',
    border: 'border-rose-400/40',
    textColor: 'text-rose-300',
    pulseColor: 'bg-rose-400',
    bgBadge: 'bg-rose-500/20 text-rose-300 border-rose-400/30',
  },
}

function confidenceBar(value: number) {
  const pct = Math.min(Math.max(value, 0), 100)
  let color = 'bg-slate-500'
  if (pct >= 70) color = 'bg-emerald-400'
  else if (pct >= 45) color = 'bg-sky-400'
  else if (pct >= 25) color = 'bg-amber-400'
  return (
    <div className="flex items-center gap-2">
      <div className="flex-1 h-1.5 rounded-full bg-white/5 overflow-hidden">
        <div className={`h-full rounded-full ${color} transition-all duration-500`} style={{ width: `${pct}%` }} />
      </div>
      <span className="text-[10px] font-mono text-slate-400 w-8 text-right">{pct}%</span>
    </div>
  )
}

/* ──────────────────────────── component ──────────────────────────────── */

export default function AlphaSignalPanel({
  eventSlug,
  tokenId,
  outcomeName,
  signal,
  analytics,
}: AlphaSignalPanelProps) {
  const [alphaData, setAlphaData] = useState<AlphaSignalResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastUpdate, setLastUpdate] = useState<Date | null>(null)

  /* ── fetch alpha signal ── */
  const fetchAlpha = useCallback(async () => {
    if (!eventSlug && !tokenId) return
    try {
      setLoading(true)
      const params = eventSlug ? `slug=${encodeURIComponent(eventSlug)}` : `tokenId=${encodeURIComponent(tokenId!)}`
      const resp = await fetch(`/api/alpha-signal?${params}`)
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const data: AlphaSignalResponse = await resp.json()
      setAlphaData(data)
      setLastUpdate(new Date())
      setError(null)
    } catch (err: any) {
      setError(err.message ?? 'Failed to fetch alpha signal')
    } finally {
      setLoading(false)
    }
  }, [eventSlug, tokenId])

  useEffect(() => {
    fetchAlpha()
    const iv = setInterval(fetchAlpha, 2000)
    return () => clearInterval(iv)
  }, [fetchAlpha])

  /* ── find signal for current token ── */
  const activeSignal: TokenAlphaSignal | null = useMemo(() => {
    if (!alphaData?.signals?.length) return null
    if (tokenId) {
      return alphaData.signals.find((s) => s.tokenId === tokenId) ?? alphaData.signals[0]
    }
    return alphaData.signals[0]
  }, [alphaData, tokenId])

  const cfg = ACTION_CONFIG[activeSignal?.action ?? 'HOLD'] ?? ACTION_CONFIG.HOLD
  const isStrong = activeSignal?.action === 'STRONG_BUY' || activeSignal?.action === 'STRONG_SELL'

  /* ── render ── */
  return (
    <div className="space-y-3">
      {/* ████  ACTION BANNER  ████ */}
      <div
        className={`relative overflow-hidden rounded-xl border ${cfg.border} bg-gradient-to-br ${cfg.gradient} ${cfg.glow} transition-all duration-500`}
      >
        {/* Pulse overlay for strong signals */}
        {isStrong && (
          <div className="absolute inset-0 pointer-events-none">
            <div className={`absolute inset-0 ${cfg.pulseColor} opacity-[0.04] animate-pulse`} />
            <div
              className={`absolute -top-12 -right-12 w-40 h-40 rounded-full ${cfg.pulseColor} opacity-[0.06] blur-3xl animate-pulse`}
            />
          </div>
        )}

        <div className="relative p-5">
          {/* Top row: action + confidence */}
          <div className="flex items-start justify-between mb-3">
            <div className="flex items-center gap-3">
              <span className={`text-3xl font-black tracking-tight ${cfg.textColor}`}>
                {cfg.arrow}
              </span>
              <div>
                <div className={`text-2xl font-black tracking-tight ${cfg.textColor}`}>
                  {cfg.label}
                </div>
                <div className="text-[10px] uppercase tracking-wider text-slate-500 mt-0.5">
                  {outcomeName || activeSignal?.outcome || 'Token'} — Alpha Signal
                </div>
              </div>
            </div>

            {/* Confidence badge */}
            <div className={`rounded-lg border px-3 py-1.5 ${cfg.bgBadge} text-center`}>
              <div className="text-lg font-black font-mono leading-none">
                {activeSignal?.confidence ?? 0}%
              </div>
              <div className="text-[8px] uppercase tracking-widest mt-0.5 opacity-70">Confidence</div>
            </div>
          </div>

          {/* Confidence bar */}
          {confidenceBar(activeSignal?.confidence ?? 0)}

          {/* Edge */}
          <div className="mt-3 flex items-center gap-4">
            <div>
              <span className="text-[10px] uppercase tracking-wider text-slate-500">Edge </span>
              <span className={`text-sm font-bold font-mono ${(activeSignal?.edge ?? 0) > 0 ? 'text-emerald-300' : (activeSignal?.edge ?? 0) < 0 ? 'text-rose-300' : 'text-slate-400'}`}>
                {(activeSignal?.edge ?? 0) > 0 ? '+' : ''}{activeSignal?.edge ?? 0}¢
              </span>
            </div>
            <div className="h-4 w-px bg-white/10" />
            {lastUpdate && (
              <span className="text-[10px] text-slate-600 font-mono">
                {lastUpdate.toLocaleTimeString()}
              </span>
            )}
            {loading && (
              <span className="text-[10px] text-sky-400/60 animate-pulse">● refreshing</span>
            )}
          </div>

          {/* Reasoning */}
          {activeSignal?.reasoning && (
            <p className="mt-3 text-xs text-slate-400 leading-relaxed border-t border-white/5 pt-3">
              {activeSignal.reasoning}
            </p>
          )}
        </div>
      </div>

      {/* ████  ENTRY / TARGET / STOP  ████ */}
      {activeSignal && (activeSignal.entryPrice !== null || activeSignal.targetPrice !== null) && (
        <div className="grid grid-cols-3 gap-2">
          <PriceCard label="Entry" value={activeSignal.entryPrice} color="text-sky-300" />
          <PriceCard label="Target" value={activeSignal.targetPrice} color="text-emerald-300" />
          <PriceCard label="Stop Loss" value={activeSignal.stopLoss} color="text-rose-300" />
        </div>
      )}

      {/* ████  STRATEGY MATRIX  ████ */}
      {activeSignal?.strategies && activeSignal.strategies.length > 0 && (
        <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-4">
          <div className="text-[10px] uppercase tracking-wider text-slate-500 mb-3 flex items-center gap-2">
            <span>Strategy Evaluation</span>
            <span className="text-[9px] font-mono text-slate-600">
              {activeSignal.strategies.filter((s) => s.edge > 0).length}/{activeSignal.strategies.length} positive
            </span>
          </div>
          <div className="space-y-1.5">
            {activeSignal.strategies.map((strat) => (
              <StrategyRow key={strat.name} strategy={strat} />
            ))}
          </div>
        </div>
      )}

      {/* ████  FLOW SIGNAL (from props)  ████ */}
      {signal && (
        <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-4">
          <div className="text-[10px] uppercase tracking-wider text-slate-500 mb-3">Flow Signal</div>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <div className="text-[10px] uppercase tracking-wider text-slate-600 mb-0.5">Direction</div>
              <div
                className={`text-sm font-bold ${
                  signal.direction === 'long'
                    ? 'text-emerald-300'
                    : signal.direction === 'short'
                      ? 'text-rose-300'
                      : 'text-slate-400'
                }`}
              >
                {signal.direction === 'long' ? '▲ Long' : signal.direction === 'short' ? '▼ Short' : '● Flat'}
              </div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-wider text-slate-600 mb-0.5">Score</div>
              <div className="text-sm font-bold font-mono text-white">{signal.score}</div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-wider text-slate-600 mb-0.5">Regime</div>
              <div className="text-sm font-bold text-violet-300 truncate">{signal.regime}</div>
            </div>
          </div>

          {/* Score bar */}
          <div className="mt-3">
            {confidenceBar(signal.score)}
          </div>

          {/* Hysteresis */}
          {signal.hysteresis?.active && (
            <div className="mt-2 flex items-center gap-2 text-[10px]">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
              <span className="text-amber-300/80">
                Hysteresis: {signal.hysteresis.progress} — {signal.hysteresis.transition}
              </span>
            </div>
          )}

          {/* Terms */}
          {signal.terms && signal.terms.length > 0 && (
            <div className="mt-3 pt-3 border-t border-white/5">
              <div className="text-[10px] uppercase tracking-wider text-slate-600 mb-2">
                Signal Terms ({signal.termsAvailable} available)
              </div>
              <div className="grid grid-cols-2 gap-1">
                {signal.terms.map((term) => (
                  <div
                    key={term.name}
                    className={`flex items-center justify-between text-[10px] px-2 py-1 rounded ${
                      term.available ? 'bg-white/[0.03]' : 'bg-white/[0.01] opacity-40'
                    }`}
                  >
                    <span className="text-slate-400 truncate mr-2">{term.name}</span>
                    <span
                      className={`font-mono font-bold ${
                        term.value > 0 ? 'text-emerald-400' : term.value < 0 ? 'text-rose-400' : 'text-slate-500'
                      }`}
                    >
                      {term.value > 0 ? '+' : ''}{term.value.toFixed(1)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ████  RISK GATES  ████ */}
      {signal?.gates && (
        <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-4">
          <div className="flex items-center justify-between mb-3">
            <div className="text-[10px] uppercase tracking-wider text-slate-500">Risk Gates</div>
            <span
              className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                signal.gates.pass
                  ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-400/20'
                  : 'bg-rose-500/15 text-rose-400 border border-rose-400/20'
              }`}
            >
              {signal.gates.pass ? '✓ ALL PASS' : `✗ BLOCKED: ${signal.gates.blockedBy}`}
            </span>
          </div>
          <div className="space-y-1">
            {signal.gates.gates.map((g) => (
              <div
                key={g.gate}
                className="flex items-center gap-2 text-[11px] px-2 py-1 rounded bg-white/[0.02]"
              >
                <span
                  className={`w-4 h-4 rounded flex items-center justify-center text-[10px] ${
                    g.pass
                      ? 'bg-emerald-500/20 text-emerald-400'
                      : 'bg-rose-500/20 text-rose-400'
                  }`}
                >
                  {g.pass ? '✓' : '✗'}
                </span>
                <span className={g.pass ? 'text-slate-300' : 'text-rose-300'}>{g.gate}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ████  ERROR STATE  ████ */}
      {error && !activeSignal && (
        <div className="rounded-xl border border-rose-500/20 bg-rose-500/5 p-4 text-center">
          <div className="text-rose-400 text-xs">{error}</div>
          <button
            onClick={fetchAlpha}
            className="mt-2 px-3 py-1 text-[10px] rounded-lg border border-rose-400/20 text-rose-300 hover:bg-rose-500/10 transition"
          >
            Retry
          </button>
        </div>
      )}

      {/* ████  EMPTY STATE  ████ */}
      {!activeSignal && !error && !loading && (
        <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-6 text-center">
          <div className="text-slate-500 text-xs">Select a market to view alpha signals</div>
        </div>
      )}
    </div>
  )
}

/* ──────────────────────── sub-components ─────────────────────────────── */

function PriceCard({ label, value, color }: { label: string; value: number | null; color: string }) {
  return (
    <div className="rounded-lg border border-white/[0.08] bg-white/[0.02] p-3 text-center">
      <div className="text-[10px] uppercase tracking-wider text-slate-500 mb-1">{label}</div>
      <div className={`text-base font-black font-mono ${color}`}>
        {value !== null ? `${value.toFixed(2)}¢` : '—'}
      </div>
    </div>
  )
}

function StrategyRow({ strategy }: { strategy: StrategyVerdict }) {
  const positive = strategy.edge > 0
  return (
    <div
      className={`flex items-center gap-2 px-3 py-2 rounded-lg text-xs transition-colors ${
        positive ? 'bg-emerald-500/[0.06] border border-emerald-400/10' : 'bg-white/[0.02] border border-white/[0.04]'
      }`}
    >
      {/* Icon */}
      <span
        className={`w-5 h-5 rounded flex items-center justify-center text-[10px] font-bold flex-shrink-0 ${
          positive
            ? 'bg-emerald-500/20 text-emerald-400'
            : 'bg-white/[0.05] text-slate-600'
        }`}
      >
        {positive ? '✓' : '–'}
      </span>

      {/* Name */}
      <span className={`flex-1 truncate ${positive ? 'text-slate-200' : 'text-slate-500'}`}>
        {strategy.name}
      </span>

      {/* Verdict */}
      <span className="text-[10px] text-slate-500 truncate max-w-[140px] hidden sm:inline">
        {strategy.verdict}
      </span>

      {/* Edge */}
      <span
        className={`font-mono font-bold text-[11px] w-10 text-right flex-shrink-0 ${
          positive ? 'text-emerald-300' : strategy.edge < 0 ? 'text-rose-400' : 'text-slate-600'
        }`}
      >
        {strategy.edge > 0 ? '+' : ''}{strategy.edge}¢
      </span>
    </div>
  )
}
