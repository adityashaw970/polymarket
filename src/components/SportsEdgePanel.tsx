'use client'

import React, { useEffect, useState, useCallback, useMemo } from 'react'

/* ─────────────────────────── types ───────────────────────────────────── */

interface TeamInfo {
  name: string
  abbreviation: string
  score: number
  logo?: string
}

interface GameEdge {
  gameId: string
  sport: string
  league: string
  status: 'LIVE' | 'UPCOMING' | 'FINAL'
  period: string
  clock: string
  home: TeamInfo
  away: TeamInfo
  ourProb: number       // 0-1 (home win probability)
  espnProb: number      // 0-1
  marketPrice: number   // 0-1
  edge: number          // ourProb - marketPrice (can be negative)
  signal: 'STRONG_BUY' | 'BUY' | 'HOLD' | 'SELL' | 'STRONG_SELL'
  polymarketSlug: string | null
  confidence: number    // 0-100
  reasoning: string
}

interface SportsEdgeResponse {
  games: GameEdge[]
  timestamp: string
  sportsAvailable: string[]
}

interface SportsEdgePanelProps {
  eventSlug: string | null
}

/* ──────────────────────────── helpers ────────────────────────────────── */

const SPORT_ICONS: Record<string, string> = {
  All: '🏆',
  NFL: '🏈',
  NBA: '🏀',
  MLB: '⚾',
  NHL: '🏒',
  Soccer: '⚽',
  MMA: '🥊',
  Tennis: '🎾',
}

const SIGNAL_STYLES: Record<string, { bg: string; text: string; border: string }> = {
  STRONG_BUY: { bg: 'bg-emerald-500/20', text: 'text-emerald-300', border: 'border-emerald-400/30' },
  BUY: { bg: 'bg-emerald-500/10', text: 'text-emerald-400', border: 'border-emerald-400/15' },
  HOLD: { bg: 'bg-slate-500/10', text: 'text-slate-400', border: 'border-slate-500/15' },
  SELL: { bg: 'bg-rose-500/10', text: 'text-rose-400', border: 'border-rose-400/15' },
  STRONG_SELL: { bg: 'bg-rose-500/20', text: 'text-rose-300', border: 'border-rose-400/30' },
}

function pctStr(v: number): string {
  return `${(v * 100).toFixed(1)}%`
}

/* ──────────────────────────── component ──────────────────────────────── */

export default function SportsEdgePanel({ eventSlug }: SportsEdgePanelProps) {
  const [data, setData] = useState<SportsEdgeResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState(false)
  const [activeSport, setActiveSport] = useState('All')
  const [lastUpdate, setLastUpdate] = useState<Date | null>(null)

  /* ── fetch ── */
  const fetchEdge = useCallback(async () => {
    try {
      const params = eventSlug ? `?slug=${encodeURIComponent(eventSlug)}` : ''
      const resp = await fetch(`/api/sports-edge${params}`)
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const json: SportsEdgeResponse = await resp.json()
      setData(json)
      setLastUpdate(new Date())
      setError(null)
    } catch (err: any) {
      setError(err.message ?? 'Failed to fetch sports edge')
    } finally {
      setLoading(false)
    }
  }, [eventSlug])

  useEffect(() => {
    fetchEdge()
    const iv = setInterval(fetchEdge, 5_000)
    return () => clearInterval(iv)
  }, [fetchEdge])

  /* ── filter ── */
  const sports = useMemo(() => {
    const set = new Set(['All'])
    data?.games?.forEach((g) => set.add(g.sport))
    // Also merge in sportsAvailable from API
    data?.sportsAvailable?.forEach((s) => set.add(s))
    return Array.from(set)
  }, [data])

  const filteredGames = useMemo(() => {
    if (!data?.games) return []
    const games = activeSport === 'All' ? data.games : data.games.filter((g) => g.sport === activeSport)
    // Sort: significant edges first, then live
    return [...games].sort((a, b) => {
      const aEdge = Math.abs(a.edge)
      const bEdge = Math.abs(b.edge)
      if (a.status === 'LIVE' && b.status !== 'LIVE') return -1
      if (b.status === 'LIVE' && a.status !== 'LIVE') return 1
      return bEdge - aEdge
    })
  }, [data, activeSport])

  const edgeGames = filteredGames.filter((g) => Math.abs(g.edge) > 0.05)

  /* ── render ── */
  return (
    <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] overflow-hidden">
      {/* ████  HEADER  ████ */}
      <button
        onClick={() => setCollapsed((c) => !c)}
        className="w-full flex items-center justify-between px-4 py-3 hover:bg-white/[0.02] transition-colors"
      >
        <div className="flex items-center gap-2.5">
          <span className="text-base">⚡</span>
          <span className="text-xs font-bold text-white tracking-wide">Sports Edge Detector</span>
          {edgeGames.length > 0 && (
            <span className="px-2 py-0.5 rounded-full bg-emerald-400/15 border border-emerald-400/20 text-[10px] font-bold text-emerald-300 font-mono">
              {edgeGames.length} edge{edgeGames.length !== 1 ? 's' : ''}
            </span>
          )}
          {filteredGames.filter((g) => g.status === 'LIVE').length > 0 && (
            <span className="flex items-center gap-1 text-[10px] text-rose-400">
              <span className="w-1.5 h-1.5 rounded-full bg-rose-400 animate-pulse" />
              LIVE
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
          {/* Sport tabs */}
          <div className="px-3 py-2 flex items-center gap-1 overflow-x-auto scrollbar-none border-b border-white/[0.04]">
            {sports.map((sport) => {
              const isActive = sport === activeSport
              const count = sport === 'All' ? (data?.games?.length ?? 0) : (data?.games?.filter((g) => g.sport === sport).length ?? 0)
              return (
                <button
                  key={sport}
                  onClick={() => setActiveSport(sport)}
                  className={`flex items-center gap-1 px-2.5 py-1 rounded-lg text-[10px] font-semibold transition-colors whitespace-nowrap ${
                    isActive
                      ? 'bg-sky-500/15 text-sky-300 border border-sky-400/25'
                      : 'text-slate-500 hover:text-slate-300 hover:bg-white/[0.03] border border-transparent'
                  }`}
                >
                  <span>{SPORT_ICONS[sport] ?? '🏅'}</span>
                  <span>{sport}</span>
                  {count > 0 && (
                    <span className={`text-[9px] font-mono ${isActive ? 'text-sky-400' : 'text-slate-600'}`}>
                      {count}
                    </span>
                  )}
                </button>
              )
            })}
          </div>

          {/* Loading */}
          {loading && (!data || data.games.length === 0) && (
            <div className="px-4 py-8 text-center">
              <div className="inline-flex items-center gap-2 text-xs text-slate-500">
                <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" />
                Scanning live games for edge...
              </div>
            </div>
          )}

          {/* Error */}
          {error && (!data || data.games.length === 0) && (
            <div className="px-4 py-6 text-center">
              <div className="text-xs text-rose-400 mb-2">{error}</div>
              <button
                onClick={fetchEdge}
                className="px-3 py-1 text-[10px] rounded-lg border border-rose-400/20 text-rose-300 hover:bg-rose-500/10 transition"
              >
                Retry
              </button>
            </div>
          )}

          {/* Empty */}
          {!loading && !error && filteredGames.length === 0 && (
            <div className="px-4 py-8 text-center">
              <div className="text-slate-500 text-xs mb-1">No games found</div>
              <div className="text-[10px] text-slate-600">
                {activeSport !== 'All'
                  ? `No ${activeSport} games currently available`
                  : 'Check back when games are live'}
              </div>
            </div>
          )}

          {/* Game list */}
          {filteredGames.length > 0 && (
            <div className="max-h-[500px] overflow-y-auto scrollbar-thin scrollbar-track-transparent scrollbar-thumb-white/10">
              {filteredGames.map((game) => (
                <GameEdgeCard key={game.gameId} game={game} />
              ))}
            </div>
          )}

          {/* Footer */}
          {filteredGames.length > 0 && (
            <div className="border-t border-white/[0.06] px-4 py-2 flex items-center justify-between">
              <span className="text-[9px] text-slate-600">
                {filteredGames.length} game{filteredGames.length !== 1 ? 's' : ''} · {edgeGames.length} with edge {'>'}5%
              </span>
              <span className="text-[9px] text-slate-600 font-mono">Refresh 5s</span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/* ──────────────────────── game card ──────────────────────────────────── */

function GameEdgeCard({ game }: { game: GameEdge }) {
  const sigStyle = SIGNAL_STYLES[game.signal] ?? SIGNAL_STYLES.HOLD
  const absEdge = Math.abs(game.edge)
  const hasSignificantEdge = absEdge > 0.05
  const edgePct = (game.edge * 100).toFixed(1)

  return (
    <div
      className={`px-4 py-3 border-b border-white/[0.04] hover:bg-white/[0.02] transition-colors ${
        hasSignificantEdge ? 'bg-emerald-500/[0.02]' : ''
      }`}
    >
      {/* Top row: sport + status + signal */}
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-2">
          <span className="text-[10px]">{SPORT_ICONS[game.sport] ?? '🏅'}</span>
          <span className="text-[10px] text-slate-500 font-semibold">{game.league}</span>
          {game.status === 'LIVE' && (
            <span className="flex items-center gap-1 text-[9px] font-bold text-rose-400">
              <span className="w-1 h-1 rounded-full bg-rose-400 animate-pulse" />
              LIVE
            </span>
          )}
          {game.status === 'UPCOMING' && (
            <span className="text-[9px] font-semibold text-sky-400/60">UPCOMING</span>
          )}
          {game.status === 'FINAL' && (
            <span className="text-[9px] font-semibold text-slate-600">FINAL</span>
          )}
          {game.period && game.clock && (
            <span className="text-[9px] font-mono text-slate-500">
              {game.period} · {game.clock}
            </span>
          )}
        </div>

        {/* Signal badge */}
        <span
          className={`text-[9px] font-bold px-2 py-0.5 rounded border ${sigStyle.bg} ${sigStyle.text} ${sigStyle.border}`}
        >
          {game.signal.replace('_', ' ')}
        </span>
      </div>

      {/* Scoreboard */}
      <div className="flex items-center justify-between mb-3">
        {/* Away */}
        <div className="flex items-center gap-2">
          <span className="text-xs font-bold text-white">{game.away.abbreviation}</span>
          <span className="text-lg font-black font-mono text-white">{game.away.score}</span>
        </div>
        <span className="text-[10px] text-slate-600 font-bold">@</span>
        {/* Home */}
        <div className="flex items-center gap-2">
          <span className="text-lg font-black font-mono text-white">{game.home.score}</span>
          <span className="text-xs font-bold text-white">{game.home.abbreviation}</span>
        </div>
      </div>

      {/* Probability comparison bars */}
      <div className="space-y-1.5 mb-2">
        <ProbBar label="Our Model" value={game.ourProb} color="bg-violet-400" textColor="text-violet-300" />
        <ProbBar label="ESPN" value={game.espnProb} color="bg-sky-400" textColor="text-sky-300" />
        <ProbBar label="Market" value={game.marketPrice} color="bg-amber-400" textColor="text-amber-300" />
      </div>

      {/* Edge indicator */}
      <div className="mt-2 flex items-center gap-2">
        <div className="text-[10px] uppercase tracking-wider text-slate-500 w-10">Edge</div>
        <div className="flex-1 relative h-5 rounded bg-white/[0.03] overflow-hidden">
          {/* Center line */}
          <div className="absolute left-1/2 top-0 bottom-0 w-px bg-white/10" />
          {/* Edge bar */}
          <div
            className={`absolute top-0.5 bottom-0.5 rounded transition-all duration-500 ${
              game.edge >= 0 ? 'bg-emerald-400/40' : 'bg-rose-400/40'
            }`}
            style={{
              left: game.edge >= 0 ? '50%' : `${50 + game.edge * 100}%`,
              width: `${Math.min(absEdge * 100, 50)}%`,
            }}
          />
          {/* Label */}
          <div
            className={`absolute inset-0 flex items-center justify-center text-[10px] font-bold font-mono ${
              game.edge >= 0 ? 'text-emerald-300' : 'text-rose-300'
            }`}
          >
            {game.edge >= 0 ? '+' : ''}{edgePct}%
          </div>
        </div>
        {/* Highlight icon for significant edge */}
        {hasSignificantEdge && (
          <span className="text-amber-400 text-xs" title="Significant edge detected">🎯</span>
        )}
      </div>

      {/* Confidence + reasoning */}
      <div className="mt-2 flex items-center gap-3 text-[10px]">
        <span className="text-slate-500">
          Confidence: <span className="text-white font-mono font-bold">{game.confidence}%</span>
        </span>
        {game.reasoning && (
          <span className="text-slate-600 truncate">{game.reasoning}</span>
        )}
      </div>
    </div>
  )
}

/* ──────────────────────── probability bar ────────────────────────────── */

function ProbBar({
  label,
  value,
  color,
  textColor,
}: {
  label: string
  value: number
  color: string
  textColor: string
}) {
  const pct = Math.round(value * 100)
  return (
    <div className="flex items-center gap-2">
      <span className="text-[9px] text-slate-500 w-14 text-right truncate">{label}</span>
      <div className="flex-1 h-2 rounded-full bg-white/[0.04] overflow-hidden">
        <div
          className={`h-full rounded-full ${color} opacity-70 transition-all duration-500`}
          style={{ width: `${pct}%` }}
        />
      </div>
      <span className={`text-[10px] font-mono font-bold w-10 text-right ${textColor}`}>
        {pct}%
      </span>
    </div>
  )
}
