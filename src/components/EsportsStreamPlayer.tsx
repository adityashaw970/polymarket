'use client'

import React, { useEffect, useMemo, useRef, useState } from 'react'

export interface StreamSourceItem {
  platform: 'twitch' | 'kick' | 'youtube' | 'other'
  channel?: string
  url: string
  embedUrl: string
  playbackUrl?: string
  language: string
  latencyMs: number
  viewers?: number
  title?: string
  label: string
}

import type { Cs2LiveEconomy, Cs2LiveRoundState } from '../engines/esports/cs2-model'
import type { MobaLiveObjectives } from '../engines/curve-predictor'

export interface LiveMatchTelemetry {
  matchId: string
  source: string
  sourceLabel?: string
  game: string
  tournament: string
  teamA: string
  teamB: string
  bestOf: number
  mapScore: [number, number]
  currentMap: string
  roundScore: [number, number]
  teamASide?: string
  winProbTeamA: number
  sportsbookProbTeamA?: number | null
  goldLead?: number
  gameTimeSec?: number
  economy?: Cs2LiveEconomy | null
  liveRound?: Cs2LiveRoundState | null
  mobaObjectives?: MobaLiveObjectives | null
}

interface Props {
  streams: StreamSourceItem[]
  topLiveStreams?: StreamSourceItem[]
  matchedMatch?: LiveMatchTelemetry | null
  polymarketMidpoint?: number | null
  /** Stable Polymarket event slug so background telemetry polls never reload the playing iframe. */
  eventKey?: string
  title?: string
  compact?: boolean
}

function buildClientEmbedUrl(stream: StreamSourceItem, host: string): string {
  if (stream.platform === 'twitch' && stream.channel) {
    return `https://player.twitch.tv/?channel=${encodeURIComponent(stream.channel)}&parent=${encodeURIComponent(host)}&muted=true&autoplay=true`
  }
  if (stream.platform === 'kick' && stream.channel) {
    return `https://player.kick.com/${encodeURIComponent(stream.channel)}?autoplay=true&muted=true`
  }
  if (stream.platform === 'youtube' && stream.embedUrl) {
    return stream.embedUrl.replace('https://www.youtube.com/embed/', 'https://www.youtube-nocookie.com/embed/')
  }
  return stream.embedUrl
}

function parseCustomChannelInput(raw: string, host: string): StreamSourceItem | null {
  const input = raw.trim()
  if (!input) return null

  const kickMatch = input.match(/kick\.com\/(\w+)/i)
  if (kickMatch) {
    const ch = kickMatch[1]
    return {
      platform: 'kick',
      channel: ch,
      url: `https://kick.com/${ch}`,
      embedUrl: `https://player.kick.com/${ch}?autoplay=true&muted=true`,
      language: 'en',
      latencyMs: 2500,
      label: `${ch} (Kick ~2-4s)`,
    }
  }

  const ytMatch = input.match(/(?:youtube\.com\/(?:watch\?v=|live\/)|youtu\.be\/)([\w-]+)/)
  if (ytMatch) {
    const id = ytMatch[1]
    return {
      platform: 'youtube',
      url: `https://youtube.com/watch?v=${id}`,
      embedUrl: `https://www.youtube.com/embed/${id}?autoplay=1&mute=1`,
      language: 'en',
      latencyMs: 4000,
      label: `YouTube Live`,
    }
  }

  const twMatch = input.match(/twitch\.tv\/(\w+)/i)
  const ch = twMatch ? twMatch[1] : input.replace(/^@/, '').replace(/[^a-zA-Z0-9_]/g, '')
  if (!ch) return null
  return {
    platform: 'twitch',
    channel: ch,
    url: `https://twitch.tv/${ch}`,
    embedUrl: `https://player.twitch.tv/?channel=${encodeURIComponent(ch)}&parent=${encodeURIComponent(host)}&muted=true&autoplay=true`,
    language: 'en',
    latencyMs: 2500,
    label: `${ch} (Twitch ~2-4s)`,
  }
}

export function EsportsStreamPlayer({
  streams,
  topLiveStreams = [],
  matchedMatch,
  polymarketMidpoint,
  eventKey = '',
  title,
  compact = false,
}: Props) {
  const host = typeof window !== 'undefined' ? window.location.hostname : 'localhost'

  const allEmbeddable = useMemo(() => {
    const combined = [...streams, ...topLiveStreams]
    const seen = new Set<string>()
    const filtered = combined.filter(s => {
      if (!s.embedUrl && !s.channel) return false
      const key = `${s.platform}:${s.channel || s.embedUrl}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    // Prefer Ad-Free Kick & YouTube embeds ahead of Twitch (which forces 30s pre-roll ads on mount)
    const adRank = (p: StreamSourceItem['platform']) => (p === 'kick' ? 0 : p === 'youtube' ? 1 : p === 'twitch' ? 2 : 3)
    return filtered.sort((a, b) => adRank(a.platform) - adRank(b.platform))
  }, [streams, topLiveStreams])

  const searchLinks = useMemo(
    () => streams.filter(s => !s.embedUrl && s.url),
    [streams],
  )

  const [selectedUrl, setSelectedUrl] = useState<string>('')
  const [customInput, setCustomInput] = useState('')
  const [customStream, setCustomStream] = useState<StreamSourceItem | null>(null)
  const lastEventKeyRef = useRef<string>(eventKey)
  const [pinnedStream, setPinnedStream] = useState<StreamSourceItem | null>(null)

  // Only reset locked stream when switching to a genuinely different Polymarket event
  useEffect(() => {
    if (eventKey && lastEventKeyRef.current !== eventKey) {
      lastEventKeyRef.current = eventKey
      if (!customStream) {
        setSelectedUrl('')
        setPinnedStream(null)
      }
    }
  }, [eventKey, customStream])

  // Auto-pin the first chosen stream so 4s /api/esports refreshes NEVER restart/remount the iframe (prevents repeat pre-roll ads)
  useEffect(() => {
    if (customStream && selectedUrl === customStream.url) {
      setPinnedStream(customStream)
      return
    }
    if (selectedUrl) {
      const found = allEmbeddable.find(s => s.url === selectedUrl)
      if (found) setPinnedStream(found)
      return
    }
    if (!pinnedStream && allEmbeddable.length > 0) {
      setSelectedUrl(allEmbeddable[0].url)
      setPinnedStream(allEmbeddable[0])
    }
  }, [allEmbeddable, customStream, selectedUrl, pinnedStream])

  const activeStream = useMemo(() => {
    if (customStream && selectedUrl === customStream.url) return customStream
    return (
      pinnedStream ??
      allEmbeddable.find(s => s.url === selectedUrl) ??
      allEmbeddable[0] ??
      null
    )
  }, [pinnedStream, allEmbeddable, customStream, selectedUrl])

  const embedSrc = useMemo(
    () => (activeStream ? buildClientEmbedUrl(activeStream, host) : ''),
    [activeStream, host],
  )

  const handleLoadCustom = (e: React.FormEvent) => {
    e.preventDefault()
    const parsed = parseCustomChannelInput(customInput, host)
    if (!parsed) return
    setCustomStream(parsed)
    setSelectedUrl(parsed.url)
  }

  return (
    <div style={{
      background: '#0b1220',
      border: '1px solid #1e293b',
      borderRadius: 12,
      padding: compact ? 12 : 16,
    }}>
      {/* Header & Latency Info */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: '0.85rem', fontWeight: 700, color: '#f8fafc' }}>
            📺 {title || 'Live Esports Low-Latency Stream'}
          </span>
          {activeStream && (
            <>
              <span style={{
                fontSize: '0.7rem',
                fontWeight: 700,
                padding: '2px 8px',
                borderRadius: 999,
                background: 'rgba(16,185,129,0.15)',
                color: '#34d399',
                border: '1px solid rgba(16,185,129,0.3)',
              }}>
                ⚡ ~{(activeStream.latencyMs / 1000).toFixed(1)}s ({activeStream.platform.toUpperCase()}
                {activeStream.platform === 'kick' ? ' · Ad-Free' : ''})
              </span>
              <span
                title="Locked to this channel so 4s score refreshes never restart playback"
                style={{
                  fontSize: '0.68rem',
                  fontWeight: 700,
                  padding: '2px 8px',
                  borderRadius: 999,
                  background: 'rgba(56,189,248,0.12)',
                  color: '#7dd3fc',
                  border: '1px solid rgba(56,189,248,0.25)',
                }}
              >
                📌 Stream Locked
              </span>
            </>
          )}
        </div>

        {/* Custom channel input */}
        <form onSubmit={handleLoadCustom} style={{ display: 'flex', gap: 6 }}>
          <input
            type="text"
            value={customInput}
            onChange={e => setCustomInput(e.target.value)}
            placeholder="Twitch/Kick channel or YouTube URL..."
            style={{
              background: '#0f172a',
              border: '1px solid #334155',
              borderRadius: 6,
              padding: '4px 8px',
              fontSize: '0.75rem',
              color: '#f1f5f9',
              width: compact ? 185 : 220,
            }}
          />
          <button
            type="submit"
            style={{
              background: '#6d28d9',
              color: '#fff',
              border: 'none',
              borderRadius: 6,
              padding: '4px 10px',
              fontSize: '0.72rem',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            Load
          </button>
          {embedSrc && (
            <button
              type="button"
              onClick={() => window.open(embedSrc, '_blank', 'width=560,height=340,noopener,noreferrer')}
              title="Pop out stream window next to your orderbook"
              style={{
                background: '#0f172a',
                color: '#38bdf8',
                border: '1px solid #334155',
                borderRadius: 6,
                padding: '4px 8px',
                fontSize: '0.72rem',
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              ↗ Pop-Out
            </button>
          )}
        </form>
      </div>

      {/* Live Match Score + Sharp Odds vs Polymarket */}
      {matchedMatch && (
        <div style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 10,
          padding: '8px 12px',
          marginBottom: 10,
          borderRadius: 8,
          background: 'rgba(15, 23, 42, 0.9)',
          border: '1px solid rgba(56, 189, 248, 0.2)',
          fontSize: '0.78rem',
        }}>
          <div>
            <strong style={{ color: '#f8fafc' }}>{matchedMatch.teamA}</strong>{' '}
            <span style={{ color: '#fbbf24', fontWeight: 800 }}>
              {matchedMatch.mapScore[0]} - {matchedMatch.mapScore[1]}
            </span>{' '}
            <strong style={{ color: '#f8fafc' }}>{matchedMatch.teamB}</strong>
            <span style={{ color: '#94a3b8', marginLeft: 8 }}>
              (Bo{matchedMatch.bestOf} · {matchedMatch.currentMap}
              {(matchedMatch.roundScore[0] > 0 || matchedMatch.roundScore[1] > 0)
                ? ` · ${matchedMatch.game === 'dota2' ? 'Kills' : 'Rounds'} ${matchedMatch.roundScore[0]}-${matchedMatch.roundScore[1]}`
                : ''})
            </span>
          </div>
          <div style={{ display: 'flex', gap: 12, alignItems: 'center', fontFamily: 'monospace' }}>
            <span style={{ color: '#34d399' }}>
              Fair: {(matchedMatch.winProbTeamA * 100).toFixed(1)}%
            </span>
            {matchedMatch.sportsbookProbTeamA != null && (
              <span style={{ color: '#38bdf8' }}>
                Book: {(matchedMatch.sportsbookProbTeamA * 100).toFixed(1)}%
              </span>
            )}
            {polymarketMidpoint != null && (
              <span style={{ color: '#fbbf24' }}>
                PM Book: {(polymarketMidpoint * 100).toFixed(1)}¢
              </span>
            )}
          </div>
        </div>
      )}

      {/* Channel switcher pills */}
      {allEmbeddable.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
          {allEmbeddable.slice(0, 8).map(s => {
            const selected = activeStream?.url === s.url
            return (
              <button
                key={`${s.platform}:${s.url}`}
                onClick={() => {
                  setCustomStream(null)
                  setSelectedUrl(s.url)
                  setPinnedStream(s)
                }}
                title={s.title || s.label}
                style={{
                  padding: '4px 10px',
                  borderRadius: 999,
                  fontSize: '0.72rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  border: selected ? '1px solid #8b5cf6' : '1px solid #334155',
                  background: selected ? 'rgba(139, 92, 246, 0.25)' : '#0f172a',
                  color: selected ? '#e9d5ff' : '#cbd5e1',
                }}
              >
                {s.platform === 'kick' ? '🟢 ' : s.platform === 'twitch' ? '🟣 ' : '🔴 '}
                {s.label}
              </button>
            )
          })}
          {searchLinks.map(s => (
            <a
              key={s.url}
              href={s.url}
              target="_blank"
              rel="noreferrer"
              style={{
                padding: '4px 10px',
                borderRadius: 999,
                fontSize: '0.72rem',
                fontWeight: 600,
                border: '1px solid #334155',
                background: '#0f172a',
                color: '#f87171',
                textDecoration: 'none',
              }}
            >
              ↗ {s.label}
            </a>
          ))}
        </div>
      )}

      {/* Video Player */}
      {embedSrc ? (
        <div style={{
          position: 'relative',
          width: '100%',
          aspectRatio: '16 / 9',
          maxHeight: compact ? 380 : 480,
          background: '#000',
          borderRadius: 8,
          overflow: 'hidden',
        }}>
          <iframe
            src={embedSrc}
            width="100%"
            height="100%"
            allowFullScreen
            allow="autoplay; fullscreen"
            style={{ border: 'none', display: 'block' }}
          />
        </div>
      ) : (
        <div style={{ padding: 24, textAlign: 'center', color: '#64748b', fontSize: '0.8rem' }}>
          No active stream selected. Enter any Twitch or Kick channel name above to watch with ~2-4s latency.
        </div>
      )}
    </div>
  )
}
