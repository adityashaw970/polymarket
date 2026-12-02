// ============================================================================
// ESPORTS DASHBOARD — LIVE MATCH TRACKING + FAST STREAM + ORDERBOOK LAUNCH
// ============================================================================

import { useState, useEffect, useCallback, useRef } from 'react'
import Link from 'next/link'
import { EsportsStreamPlayer, type StreamSourceItem } from '../src/components/EsportsStreamPlayer'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface LiveMatch {
  matchId: string
  source: string
  sourceLabel?: string
  isPro?: boolean
  game: string
  tournament: string
  teamA: string
  teamB: string
  bestOf: number
  mapScore: [number, number]
  currentMap: string
  currentMapNumber: number
  roundScore: [number, number]
  currentRound: number
  phase: string
  teamASide: string
  winProbTeamA: number
  sportsbookProbTeamA?: number | null
  goldLead?: number
  gameTimeSec?: number
  streamUrl: string | null
  streams?: StreamSourceItem[]
  dataTimestamp: number
  dataAgeMs: number
}

interface EsportsEdge {
  match: LiveMatch
  polymarketTitle: string
  polymarketSlug: string
  marketPrice: number
  computedProb: number
  edgeCents: number
  betOn: string
  reason: string
}

interface PolymarketEsportsItem {
  title: string
  slug: string
  outcomePrices: number[]
}

interface CitoUsage {
  configured: boolean
  dailyCalls: number
  monthlyCalls: number
  dailyBudget: number
  monthlyLimit: number
}

interface ScanResult {
  success: boolean
  liveMatches: number
  esportsMarkets: number
  marketsList?: PolymarketEsportsItem[]
  edges: EsportsEdge[]
  matches: LiveMatch[]
  topLiveStreams?: StreamSourceItem[]
  citoUsage?: CitoUsage
  error?: string
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const GAME_ICONS: Record<string, string> = {
  cs2: '🔫',
  dota2: '⚔️',
  lol: '🏰',
  valorant: '🎯',
  other: '🎮',
}

const GAME_COLORS: Record<string, string> = {
  cs2: '#f59e0b',
  dota2: '#ef4444',
  lol: '#3b82f6',
  valorant: '#ec4899',
  other: '#6b7280',
}

function WinProbBar({ probA, teamA, teamB }: { probA: number; teamA: string; teamB: string }) {
  const pctA = Math.round(probA * 100)
  const pctB = 100 - pctA
  return (
    <div style={{ width: '100%' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem', color: '#d1d5db', marginBottom: 4 }}>
        <span style={{ fontWeight: 700, color: probA > 0.5 ? '#10b981' : '#9ca3af' }}>{teamA} {pctA}%</span>
        <span style={{ fontWeight: 700, color: probA < 0.5 ? '#10b981' : '#9ca3af' }}>{pctB}% {teamB}</span>
      </div>
      <div style={{ display: 'flex', height: 8, borderRadius: 4, overflow: 'hidden', background: '#1f2937' }}>
        <div style={{
          width: `${pctA}%`,
          background: probA > 0.6 ? '#10b981' : probA > 0.4 ? '#f59e0b' : '#ef4444',
          transition: 'width 0.4s ease',
        }} />
        <div style={{
          width: `${pctB}%`,
          background: probA < 0.4 ? '#10b981' : probA < 0.6 ? '#f59e0b' : '#ef4444',
          transition: 'width 0.4s ease',
        }} />
      </div>
    </div>
  )
}

function ScoreDisplay({ match }: { match: LiveMatch }) {
  const isCS2 = match.game === 'cs2'
  const isDota = match.game === 'dota2'
  const hasRoundsOrKills = match.roundScore[0] > 0 || match.roundScore[1] > 0

  return (
    <div style={{
      display: 'flex',
      alignItems: 'center',
      gap: 16,
      padding: '12px 16px',
      background: '#0a0f1a',
      borderRadius: 8,
    }}>
      <div style={{ textAlign: 'right', flex: 1 }}>
        <div style={{ fontSize: '1.05rem', fontWeight: 700, color: '#f9fafb' }}>{match.teamA}</div>
        {match.teamASide !== 'unknown' && isCS2 && (
          <div style={{ fontSize: '0.7rem', color: match.teamASide === 'CT' ? '#3b82f6' : '#f59e0b' }}>
            ({match.teamASide})
          </div>
        )}
      </div>

      <div style={{ textAlign: 'center', minWidth: 110 }}>
        {isDota && !match.isPro ? (
          <>
            <div style={{ fontSize: '1.35rem', fontWeight: 800, color: '#f9fafb' }}>
              {match.roundScore[0]} – {match.roundScore[1]}
            </div>
            <div style={{ fontSize: '0.68rem', color: '#9ca3af', textTransform: 'uppercase' }}>
              Kills · {match.currentMap}
            </div>
            {match.goldLead != null && (
              <div style={{ fontSize: '0.7rem', color: match.goldLead >= 0 ? '#10b981' : '#f59e0b', marginTop: 2 }}>
                {match.goldLead >= 0 ? `+${(match.goldLead / 1000).toFixed(1)}k Radiant` : `+${(Math.abs(match.goldLead) / 1000).toFixed(1)}k Dire`}
              </div>
            )}
          </>
        ) : (
          <>
            <div style={{ fontSize: '1.4rem', fontWeight: 800, color: '#f9fafb' }}>
              {match.mapScore[0]} – {match.mapScore[1]}
            </div>
            <div style={{ fontSize: '0.65rem', color: '#6b7280', textTransform: 'uppercase' }}>
              Maps (Bo{match.bestOf}){match.currentMap && match.currentMap !== 'unknown' ? ` · ${match.currentMap}` : ''}
            </div>
            {hasRoundsOrKills && (
              <div style={{ fontSize: '0.95rem', fontWeight: 700, color: '#d1d5db', marginTop: 4 }}>
                {isDota ? 'Kills' : 'Rounds'}: {match.roundScore[0]} – {match.roundScore[1]}
              </div>
            )}
            {match.sportsbookProbTeamA != null && (
              <div style={{ fontSize: '0.68rem', color: '#38bdf8', marginTop: 2 }}>
                Sharp Book: {(match.sportsbookProbTeamA * 100).toFixed(1)}% / {((1 - match.sportsbookProbTeamA) * 100).toFixed(1)}%
              </div>
            )}
          </>
        )}
      </div>

      <div style={{ textAlign: 'left', flex: 1 }}>
        <div style={{ fontSize: '1.05rem', fontWeight: 700, color: '#f9fafb' }}>{match.teamB}</div>
      </div>
    </div>
  )
}

function MatchCard({ match, edge }: { match: LiveMatch; edge?: EsportsEdge }) {
  const [showStream, setShowStream] = useState(false)
  const gameIcon = GAME_ICONS[match.game] ?? '🎮'
  const gameColor = GAME_COLORS[match.game] ?? '#6b7280'

  const streams = match.streams ?? []
  const hasStream = streams.some(s => Boolean(s.embedUrl || s.channel)) || Boolean(match.streamUrl)

  return (
    <div style={{
      background: edge ? 'linear-gradient(135deg, #064e3b 0%, #111827 60%)' : '#111827',
      borderRadius: 12,
      border: edge ? '1px solid #10b981' : '1px solid #1f2937',
      padding: 16,
      marginBottom: 12,
    }}>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 8, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: '1.2rem' }}>{gameIcon}</span>
          <span style={{
            padding: '2px 8px',
            borderRadius: 4,
            fontWeight: 700,
            fontSize: '0.7rem',
            color: '#fff',
            background: gameColor,
          }}>
            {match.game.toUpperCase()}
          </span>
          {match.sourceLabel && (
            <span style={{
              padding: '2px 7px',
              borderRadius: 4,
              fontSize: '0.68rem',
              background: '#1f2937',
              color: '#93c5fd',
            }}>
              {match.sourceLabel}
            </span>
          )}
          <span style={{ color: '#9ca3af', fontSize: '0.8rem' }}>{match.tournament}</span>
        </div>

        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <span style={{
            padding: '2px 8px',
            borderRadius: 4,
            fontSize: '0.7rem',
            fontWeight: 700,
            color: '#fff',
            background: match.phase === 'live' ? '#10b981' : '#6b7280',
          }}>
            {match.phase === 'live' ? '🔴 LIVE' : match.phase.toUpperCase()}
          </span>
          {hasStream && (
            <button
              onClick={() => setShowStream(!showStream)}
              style={{
                padding: '3px 10px',
                borderRadius: 6,
                border: 'none',
                background: showStream ? '#6d28d9' : '#374151',
                color: '#fff',
                fontWeight: 600,
                fontSize: '0.75rem',
                cursor: 'pointer',
              }}
            >
              {showStream ? '📺 Hide Stream' : '📺 Watch Stream'}
            </button>
          )}
          {edge?.polymarketSlug && (
            <Link
              href={`/orderbook?q=${encodeURIComponent(edge.polymarketSlug)}`}
              style={{
                padding: '3px 10px',
                borderRadius: 6,
                background: '#0284c7',
                color: '#fff',
                fontWeight: 600,
                fontSize: '0.75rem',
                textDecoration: 'none',
              }}
            >
              📊 Orderbook
            </Link>
          )}
        </div>
      </div>

      {/* Score */}
      <ScoreDisplay match={match} />

      {/* Win probability bar */}
      <div style={{ marginTop: 10 }}>
        <WinProbBar probA={match.winProbTeamA} teamA={match.teamA} teamB={match.teamB} />
      </div>

      {/* Edge indicator */}
      {edge && (
        <div style={{
          marginTop: 10,
          padding: '8px 12px',
          background: 'rgba(16,185,129,0.12)',
          borderRadius: 6,
          border: '1px solid rgba(16,185,129,0.35)',
          fontSize: '0.8rem',
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            <span style={{ color: '#10b981', fontWeight: 700 }}>
              💰 +{edge.edgeCents.toFixed(1)}¢ edge — BET {edge.betOn === 'teamA' ? match.teamA : match.teamB}
            </span>
            <span style={{ color: '#d1d5db', fontFamily: 'monospace' }}>
              Fair {(edge.computedProb * 100).toFixed(1)}% vs Polymarket {(edge.marketPrice * 100).toFixed(1)}¢
            </span>
          </div>
          <div style={{ color: '#9ca3af', fontSize: '0.72rem', marginTop: 4 }}>
            {edge.polymarketTitle}
          </div>
        </div>
      )}

      {/* Embedded Fastest Live Stream */}
      {showStream && (
        <div style={{ marginTop: 12 }}>
          <EsportsStreamPlayer
            streams={streams}
            matchedMatch={match}
            polymarketMidpoint={edge?.marketPrice ?? null}
            title={`${match.teamA} vs ${match.teamB}`}
            compact
          />
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Main Dashboard
// ---------------------------------------------------------------------------

export default function EsportsDashboard() {
  const [data, setData] = useState<ScanResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [includePubs, setIncludePubs] = useState(false)
  const [showTheater, setShowTheater] = useState(true)
  const refreshTimer = useRef<ReturnType<typeof setInterval> | null>(null)

  const runScan = useCallback(async (action: 'scan' | 'cito-deep-scan' = 'scan') => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch('/api/esports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, includePubs }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = await res.json()
      if (json.success) {
        setData(json)
      } else {
        setError(json.error ?? 'Unknown error')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [includePubs])

  useEffect(() => {
    void runScan('scan')
  }, [runScan])

  useEffect(() => {
    if (autoRefresh) {
      refreshTimer.current = setInterval(() => {
        void runScan('scan')
      }, 8_000) // Free sources only (Cito is NEVER auto-polled!)
    }
    return () => { if (refreshTimer.current) clearInterval(refreshTimer.current) }
  }, [autoRefresh, runScan])

  const edgeMap = new Map<string, EsportsEdge>()
  if (data?.edges) {
    for (const e of data.edges) {
      edgeMap.set(e.match.matchId, e)
    }
  }

  return (
    <div style={{
      minHeight: '100vh',
      background: 'linear-gradient(180deg, #030712 0%, #0f172a 100%)',
      color: '#f9fafb',
      fontFamily: "'Inter', -apple-system, sans-serif",
    }}>
      {/* Header */}
      <div style={{
        padding: '18px 28px',
        borderBottom: '1px solid #1f2937',
        background: 'rgba(3,7,18,0.88)',
        backdropFilter: 'blur(12px)',
        position: 'sticky',
        top: 0,
        zIndex: 10,
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
          <div>
            <h1 style={{
              margin: 0,
              fontSize: '1.45rem',
              fontWeight: 800,
              background: 'linear-gradient(135deg, #f59e0b, #ef4444)',
              WebkitBackgroundClip: 'text',
              WebkitTextFillColor: 'transparent',
            }}>
              🎮 Esports Live Scanner & Low-Latency Streams
            </h1>
            <p style={{ margin: '4px 0 0', color: '#9ca3af', fontSize: '0.78rem' }}>
              BO3.gg (Free) + LoL Esports (Free) + OpenDota Pro + Twitch/Kick (~2-4s) · Zero-waste Cito Guard
            </p>
          </div>

          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <button
              onClick={() => runScan('scan')}
              disabled={loading}
              style={{
                padding: '8px 16px', borderRadius: 8, border: 'none',
                background: loading ? '#374151' : 'linear-gradient(135deg, #f59e0b, #ea580c)',
                color: '#fff', fontWeight: 700, fontSize: '0.82rem',
                cursor: loading ? 'wait' : 'pointer',
              }}
            >
              {loading ? '⏳ Scanning…' : '🔍 Free Live Scan'}
            </button>

            {data?.citoUsage?.configured && (
              <button
                onClick={() => runScan('cito-deep-scan')}
                disabled={loading}
                title="Uses 1 Cito credit (cached 5m) for CS2 round-by-round scores"
                style={{
                  padding: '8px 14px', borderRadius: 8,
                  border: '1px solid rgba(56,189,248,0.4)',
                  background: 'rgba(14,116,144,0.35)',
                  color: '#7dd3fc', fontWeight: 700, fontSize: '0.78rem',
                  cursor: loading ? 'wait' : 'pointer',
                }}
              >
                ⚡ Deep Cito ({data.citoUsage.dailyCalls}/{data.citoUsage.dailyBudget} today · {data.citoUsage.monthlyCalls}/{data.citoUsage.monthlyLimit} mo)
              </button>
            )}

            <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: '0.78rem', color: autoRefresh ? '#10b981' : '#9ca3af', cursor: 'pointer' }}>
              <input type="checkbox" checked={autoRefresh} onChange={e => setAutoRefresh(e.target.checked)} style={{ accentColor: '#10b981' }} />
              Auto Free (8s)
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: '0.78rem', color: includePubs ? '#f59e0b' : '#9ca3af', cursor: 'pointer' }}>
              <input type="checkbox" checked={includePubs} onChange={e => setIncludePubs(e.target.checked)} style={{ accentColor: '#f59e0b' }} />
              Show Dota2 Pubs
            </label>

            <Link
              href="/orderbook"
              style={{
                padding: '7px 12px', borderRadius: 8, border: '1px solid #334155',
                background: '#0f172a', color: '#38bdf8', fontSize: '0.78rem', fontWeight: 600,
                textDecoration: 'none',
              }}
            >
              📡 /orderbook
            </Link>
          </div>
        </div>

        {/* Stats bar */}
        {data && (
          <div style={{ display: 'flex', gap: 20, marginTop: 10, fontSize: '0.8rem', flexWrap: 'wrap' }}>
            <span style={{ color: '#9ca3af' }}>
              🔴 <strong style={{ color: '#f9fafb' }}>{data.liveMatches}</strong> live matches
            </span>
            <span style={{ color: '#9ca3af' }}>
              📊 <strong style={{ color: '#f9fafb' }}>{data.esportsMarkets}</strong> Polymarket esports markets
            </span>
            <span style={{ color: data.edges.length > 0 ? '#10b981' : '#9ca3af' }}>
              💰 <strong>{data.edges.length}</strong> edges found
            </span>
            {data.topLiveStreams && data.topLiveStreams.length > 0 && (
              <button
                onClick={() => setShowTheater(!showTheater)}
                style={{
                  background: 'transparent', border: 'none', padding: 0, cursor: 'pointer',
                  color: '#a78bfa', fontSize: '0.8rem', fontWeight: 600,
                }}
              >
                📺 {showTheater ? 'Hide' : 'Show'} Live Stream Theater ({data.topLiveStreams.length} live)
              </button>
            )}
          </div>
        )}
      </div>

      {/* Content */}
      <div style={{ maxWidth: 960, margin: '0 auto', padding: '24px 16px' }}>
        {error && (
          <div style={{
            padding: 12, borderRadius: 8, marginBottom: 16,
            background: '#451a03', border: '1px solid #92400e', color: '#fbbf24',
            fontSize: '0.85rem',
          }}>
            ⚠️ {error}
          </div>
        )}

        {/* Fastest Live Stream Theater */}
        {showTheater && data?.topLiveStreams && data.topLiveStreams.length > 0 && (
          <div style={{ marginBottom: 24 }}>
            <EsportsStreamPlayer
              streams={data.topLiveStreams}
              title="Live Esports Stream Theater (Fastest Low-Latency Channels ~2-4s)"
            />
          </div>
        )}

        {/* Active Edges */}
        {data?.edges && data.edges.length > 0 && (
          <>
            <h2 style={{ fontSize: '1.1rem', fontWeight: 700, color: '#10b981', marginBottom: 12 }}>
              💰 Trading Opportunities ({data.edges.length})
            </h2>
            {data.edges.map((e, i) => (
              <MatchCard key={`edge-${i}`} match={e.match} edge={e} />
            ))}
          </>
        )}

        {/* Live Pro & Tracked Matches */}
        {data?.matches && data.matches.length > 0 && (
          <>
            <h2 style={{ fontSize: '1.1rem', fontWeight: 700, color: '#f9fafb', marginTop: 18, marginBottom: 12 }}>
              🔴 Live Matches ({data.matches.length})
            </h2>
            {data.matches
              .filter(m => !edgeMap.has(m.matchId))
              .map((m, i) => (
                <MatchCard key={`match-${m.matchId}-${i}`} match={m} />
              ))}
          </>
        )}

        {/* Active Polymarket Esports Markets (click to open directly in /orderbook with live video!) */}
        {data?.marketsList && data.marketsList.length > 0 && (
          <div style={{ marginTop: 28 }}>
            <h2 style={{ fontSize: '1.05rem', fontWeight: 700, color: '#38bdf8', marginBottom: 10 }}>
              📊 Active Polymarket Esports Markets ({data.marketsList.length}) — Open in Orderbook + Stream
            </h2>
            <div style={{ display: 'grid', gap: 8 }}>
              {data.marketsList.map(m => (
                <div
                  key={m.slug}
                  style={{
                    display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12,
                    padding: '10px 14px', borderRadius: 8, background: '#111827', border: '1px solid #1f2937',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: '0.85rem', fontWeight: 600, color: '#f1f5f9' }}>{m.title}</div>
                    <div style={{ fontSize: '0.72rem', color: '#94a3b8', fontFamily: 'monospace' }}>
                      Prices: {m.outcomePrices.map(p => `${(p * 100).toFixed(1)}¢`).join(' / ')} · {m.slug}
                    </div>
                  </div>
                  <Link
                    href={`/orderbook?q=${encodeURIComponent(m.slug)}`}
                    style={{
                      padding: '6px 12px', borderRadius: 6, background: '#0284c7', color: '#fff',
                      fontSize: '0.75rem', fontWeight: 700, textDecoration: 'none', flexShrink: 0,
                    }}
                  >
                    📊 Orderbook + Stream →
                  </Link>
                </div>
              ))}
            </div>
          </div>
        )}

        {data && data.matches.length === 0 && (
          <div style={{ textAlign: 'center', padding: 40, color: '#6b7280' }}>
            <div style={{ fontSize: '2rem', marginBottom: 12 }}>😴</div>
            <p>No live pro matches active right now from BO3.gg / LoL / OpenDota Pro.</p>
          </div>
        )}

        <div style={{
          marginTop: 40,
          padding: '16px 0',
          borderTop: '1px solid #1f2937',
          textAlign: 'center',
          color: '#6b7280',
          fontSize: '0.75rem',
        }}>
          Esports Live Scanner · BO3.gg + LoL Esports + OpenDota + Twitch/Kick (~2-4s) · Cito Quota Guarded
        </div>
      </div>
    </div>
  )
}
