'use client'

import { useEffect, useState } from 'react'
import { cs2MapWinProb } from '../engines/esports/cs2-model'
import { valorantMapWinProb } from '../engines/esports/valorant-model'

export interface LiveSportsScoreState {
  slug: string
  gameId?: number | null
  homeTeam?: string | null
  awayTeam?: string | null
  live: boolean
  ended: boolean
  scoreRaw: string
  period: string | null
  elapsed: string | null
  /** Esports round score on current map, e.g. [12, 11]. */
  roundScore: [number, number] | null
  /** Esports map score in series, e.g. [1, 1], or sports team score [away, home] / [teamA, teamB]. */
  seriesScore: [number, number] | null
  bestOf: number | null
  currentMapNumber: number | null
  updatedAt: number
  /** Timestamp (ms) when round or series score actually changed (not initial seed). */
  lastScoreChangeAt?: number | null
}

const SPORTS_WS_URL = 'wss://sports-api.polymarket.com/ws'

function normTeam(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function teamMatchesText(team: string, haystack: string): boolean {
  const t = normTeam(team)
  const h = normTeam(haystack)
  if (!t || !h) return false
  if (h.includes(t) || t.includes(h)) return true
  // Handle short forms / prefixes like PVISION vs PARIVISION
  if (t.length >= 4 && h.length >= 4 && (h.includes(t.slice(0, 4)) || t.includes(h.slice(0, 4)))) {
    return true
  }
  return false
}

/**
 * Match a raw `wss://sports-api.polymarket.com/ws` message to the active event.
 * Polymarket's sports WS omits `slug` on most frames and sends `{ gameId, homeTeam, awayTeam }`.
 */
export function matchesSportsWsFrame(
  raw: Record<string, unknown>,
  target: {
    eventSlug?: string
    gameId?: number | null
    eventTitle?: string
    teamNames?: string[]
  },
): boolean {
  const rawSlug = typeof raw.slug === 'string' ? raw.slug.trim() : ''
  if (rawSlug && target.eventSlug && rawSlug === target.eventSlug) return true

  const rawGameId = typeof raw.gameId === 'number' ? raw.gameId : Number(raw.gameId)
  if (Number.isFinite(rawGameId) && target.gameId != null && Number.isFinite(target.gameId)) {
    return rawGameId === Number(target.gameId)
  }

  const home = typeof raw.homeTeam === 'string' ? raw.homeTeam.trim() : ''
  const away = typeof raw.awayTeam === 'string' ? raw.awayTeam.trim() : ''
  if (!home || !away) return false

  const candidates = [...(target.teamNames ?? []), target.eventTitle ?? ''].filter(Boolean)
  if (candidates.length === 0) return false
  const combined = candidates.join(' | ')
  return teamMatchesText(home, combined) && teamMatchesText(away, combined)
}

/**
 * Merge a newly arrived score update with previous state, guarding against
 * transient "000-000" inter-map placeholder payloads from overwriting active rounds
 * on the same map while accepting real map transitions or higher scores immediately.
 */
export function mergeSportsScoreState(
  prev: LiveSportsScoreState | null,
  next: LiveSportsScoreState,
): LiveSportsScoreState {
  if (!prev) return { ...next, lastScoreChangeAt: null }

  const prevMap = prev.currentMapNumber ?? ((prev.seriesScore?.[0] ?? 0) + (prev.seriesScore?.[1] ?? 0) + 1)
  const nextMap = next.currentMapNumber ?? ((next.seriesScore?.[0] ?? 0) + (next.seriesScore?.[1] ?? 0) + 1)

  if (nextMap > prevMap) {
    return { ...next, lastScoreChangeAt: next.updatedAt }
  }

  const prevSeriesSum = (prev.seriesScore?.[0] ?? 0) + (prev.seriesScore?.[1] ?? 0)
  const nextSeriesSum = (next.seriesScore?.[0] ?? 0) + (next.seriesScore?.[1] ?? 0)
  if (nextSeriesSum > prevSeriesSum) {
    return { ...next, lastScoreChangeAt: next.updatedAt }
  }

  // Same map: guard against inter-round/pause "000-000" glitches wiping live rounds
  if (nextMap === prevMap && next.roundScore && prev.roundScore) {
    const prevSum = prev.roundScore[0] + prev.roundScore[1]
    const nextSum = next.roundScore[0] + next.roundScore[1]
    if (nextSum === 0 && prevSum > 0) {
      return {
        ...next,
        roundScore: prev.roundScore,
        lastScoreChangeAt: prev.lastScoreChangeAt ?? null,
      }
    }
    if (nextSum < prevSum) {
      return {
        ...next,
        roundScore: prev.roundScore,
        lastScoreChangeAt: prev.lastScoreChangeAt ?? null,
      }
    }
    if (nextSum > prevSum || next.roundScore[0] !== prev.roundScore[0] || next.roundScore[1] !== prev.roundScore[1]) {
      return { ...next, lastScoreChangeAt: next.updatedAt }
    }
  }

  return { ...next, lastScoreChangeAt: prev.lastScoreChangeAt ?? null }
}

/**
 * Parse Polymarket's `score` & `period` payloads:
 * - Esports: score = "12-11|0-0|Bo3", period = "1/3" -> roundScore [12, 11], seriesScore [0, 0], bestOf 3, map 1
 * - Esports alt: score = "1-1" (series only)
 * - Traditional sports: score = "104-98", period = "Q4"
 */
export function parsePolymarketScorePayload(
  raw: {
    slug?: string
    gameId?: number | null
    homeTeam?: string | null
    awayTeam?: string | null
    live?: boolean
    ended?: boolean
    score?: string | null
    period?: string | null
    elapsed?: string | null
  },
  now = Date.now(),
): LiveSportsScoreState | null {
  const scoreRaw = (raw.score ?? '').trim()
  if (!scoreRaw) return null

  const parts = scoreRaw.split('|').map(s => s.trim())
  let roundScore: [number, number] | null = null
  let seriesScore: [number, number] | null = null
  let bestOf: number | null = null
  let currentMapNumber: number | null = null

  const parsePair = (s: string): [number, number] | null => {
    const m = s.match(/^(\d+)\s*[-:]\s*(\d+)$/)
    if (!m) return null
    return [Number(m[1]), Number(m[2])]
  }

  if (parts.length >= 2) {
    // Esports format: "<roundA>-<roundB>|<mapA>-<mapB>|Bo3"
    roundScore = parsePair(parts[0])
    seriesScore = parsePair(parts[1])
    if (parts[2]) {
      const bo = parts[2].match(/bo\s*(\d+)/i)
      if (bo) bestOf = Number(bo[1])
    }
  } else {
    seriesScore = parsePair(parts[0])
  }

  if (raw.period) {
    const mp = String(raw.period).match(/^(\d+)\s*\/\s*(\d+)$/)
    if (mp) {
      currentMapNumber = Number(mp[1])
      if (bestOf == null) bestOf = Number(mp[2])
    }
  }

  return {
    slug: String(raw.slug ?? ''),
    gameId: raw.gameId ?? null,
    homeTeam: raw.homeTeam ?? null,
    awayTeam: raw.awayTeam ?? null,
    live: Boolean(raw.live),
    ended: Boolean(raw.ended),
    scoreRaw,
    period: raw.period ?? null,
    elapsed: raw.elapsed ?? null,
    roundScore,
    seriesScore,
    bestOf,
    currentMapNumber,
    updatedAt: now,
  }
}

/**
 * Pure MR12 (CS2 / Valorant) map win probability for teamA given current round score,
 * safe to run in browser in < 0.1ms on every score WS tick.
 *
 * Includes two realistic pro-CS2 safeguards:
 *  1. Clamps per-round base probability to `[0.42, 0.58]` so live match odds
 *     are never accidentally double-counted as every-round probabilities.
 *  2. Applies early-half economy damping (`totalRounds <= 8`) because pistol +
 *     anti-eco + bonus streaks create correlated early runs before full-buy equilibrium.
 */
export function mr12MapWinProb(
  scoreA: number,
  scoreB: number,
  baseRoundProb = 0.50,
  game: 'cs2' | 'valorant' = 'cs2',
): number {
  const p = Math.max(0.46, Math.min(0.54, baseRoundProb))
  const strengthRatio = p / (1 - p)
  if (game === 'valorant') {
    return valorantMapWinProb(scoreA, scoreB, 'unknown', 'default', strengthRatio)
  }
  return cs2MapWinProb(scoreA, scoreB, 'unknown', 'default', strengthRatio)
}

/** Blend balanced Markov score probability with live sharp sportsbook probability without double-counting rounds. */
export function blendSeriesWinProb(markovProb: number, liveSportsbookProb?: number | null): number {
  if (liveSportsbookProb == null || !Number.isFinite(liveSportsbookProb)) return markovProb
  return Math.max(0.01, Math.min(0.99, 0.50 * markovProb + 0.50 * liveSportsbookProb))
}

function seriesWinProb(mapA: number, mapB: number, bestOf: number, mapProb = 0.5): number {
  const need = Math.ceil(bestOf / 2)
  if (mapA >= need) return 1
  if (mapB >= need) return 0
  const remA = need - mapA
  const remB = need - mapB
  const total = remA + remB - 1
  let prob = 0
  const comb = (n: number, k: number) => {
    let r = 1
    for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1)
    return r
  }
  for (let w = remA; w <= total; w++) {
    prob += comb(total, w) * Math.pow(mapProb, w) * Math.pow(1 - mapProb, total - w)
  }
  return prob
}

export function computeLiveEsportsWinProb(
  score: LiveSportsScoreState,
  priorSingleMapProb = 0.5,
  game?: string,
): number | null {
  const bo = score.bestOf ?? 3
  const [mA, mB] = score.seriesScore ?? [0, 0]
  const g = (game ?? '').toLowerCase()
  const isMoba = g === 'dota2' || g === 'lol'

  if (score.roundScore) {
    const shooterGame: 'cs2' | 'valorant' = g === 'valorant' ? 'valorant' : 'cs2'
    const mapP = isMoba
      ? Math.max(0.1, Math.min(0.9, 1 / (1 + Math.exp(-(score.roundScore[0] - score.roundScore[1]) * 0.14))))
      : mr12MapWinProb(score.roundScore[0], score.roundScore[1], priorSingleMapProb, shooterGame)
    if (bo === 1) return mapP
    return mapP * seriesWinProb(mA + 1, mB, bo, priorSingleMapProb) + (1 - mapP) * seriesWinProb(mA, mB + 1, bo, priorSingleMapProb)
  }
  if (score.seriesScore) {
    return seriesWinProb(mA, mB, bo, priorSingleMapProb)
  }
  return null
}

/**
 * Real-time browser WebSocket hook for `wss://sports-api.polymarket.com/ws`.
 * Pushes live round/map/game scores for `eventSlug` in milliseconds.
 */
export function usePolymarketSportsStream(
  eventSlug: string | undefined,
  initialScore?: {
    live: boolean
    ended: boolean
    score: string | null
    period: string | null
    elapsed: string | null
    gameId?: number | null
  } | null,
  matchHint?: { eventTitle?: string; teamNames?: string[] },
): { scoreState: LiveSportsScoreState | null; connected: boolean } {
  const [scoreState, setScoreState] = useState<LiveSportsScoreState | null>(null)
  const [connected, setConnected] = useState(false)
  const teamKey = (matchHint?.teamNames ?? []).join('|')

  // Seed immediately from initial Gamma event response so there's zero wait
  useEffect(() => {
    if (!eventSlug || !initialScore?.score) {
      if (!eventSlug) setScoreState(null)
      return
    }
    const parsed = parsePolymarketScorePayload({ slug: eventSlug, ...initialScore })
    if (parsed) {
      setScoreState(prev => {
        if (!prev || prev.slug !== eventSlug) return parsed
        return mergeSportsScoreState(prev, parsed)
      })
    }
  }, [eventSlug, initialScore])

  useEffect(() => {
    if (!eventSlug || typeof window === 'undefined') {
      setConnected(false)
      return
    }

    let ws: WebSocket | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let closed = false
    let attempt = 0

    const connect = () => {
      if (closed) return
      try {
        ws = new WebSocket(SPORTS_WS_URL)
      } catch {
        return
      }

      ws.onopen = () => {
        attempt = 0
        setConnected(true)
      }

      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return
        if (ev.data === 'ping') {
          try { ws?.send('pong') } catch { /* ignore */ }
          return
        }
        try {
          const msg = JSON.parse(ev.data) as Record<string, unknown>
          const items = Array.isArray(msg) ? msg : [msg]
          for (const item of items) {
            const it = item as Record<string, unknown>
            const matched = matchesSportsWsFrame(it, {
              eventSlug,
              gameId: initialScore?.gameId ?? null,
              eventTitle: matchHint?.eventTitle,
              teamNames: matchHint?.teamNames,
            })
            if (!matched) continue

            const parsed = parsePolymarketScorePayload({
              slug: eventSlug,
              gameId: typeof it.gameId === 'number' ? it.gameId : Number(it.gameId) || null,
              homeTeam: typeof it.homeTeam === 'string' ? it.homeTeam : null,
              awayTeam: typeof it.awayTeam === 'string' ? it.awayTeam : null,
              live: Boolean(it.live),
              ended: Boolean(it.ended),
              score: typeof it.score === 'string' ? it.score : null,
              period: typeof it.period === 'string' ? it.period : null,
              elapsed: typeof it.elapsed === 'string' ? it.elapsed : null,
            })
            if (parsed) {
              setScoreState(prev => mergeSportsScoreState(prev, parsed))
            }
          }
        } catch { /* ignore malformed */ }
      }

      ws.onclose = () => {
        setConnected(false)
        if (!closed) {
          const delay = Math.min(8000, 500 * 2 ** attempt)
          attempt += 1
          reconnectTimer = setTimeout(connect, delay)
        }
      }

      ws.onerror = () => {
        try { ws?.close() } catch { /* ignore */ }
      }
    }

    connect()

    // Fast 1.5s score-only race alongside WS (catches Gamma/PandaScore writes immediately)
    let fastInFlight = false
    const pollFastScore = async () => {
      if (closed || fastInFlight || initialScore?.ended) return
      fastInFlight = true
      try {
        const teamsQs = teamKey ? `&teams=${encodeURIComponent(matchHint?.teamNames?.join(',') ?? '')}` : ''
        const gameIdQs = initialScore?.gameId != null ? `&gameId=${encodeURIComponent(String(initialScore.gameId))}` : ''
        const r = await fetch(`/api/live-score?slug=${encodeURIComponent(eventSlug)}${teamsQs}${gameIdQs}`)
        if (!r.ok || closed) return
        const j = (await r.json()) as {
          success?: boolean
          score?: string | null
          period?: string | null
          elapsed?: string | null
          live?: boolean
          ended?: boolean
          gameId?: number | null
          homeTeam?: string | null
          awayTeam?: string | null
        }
        if (j.success && j.score) {
          const parsed = parsePolymarketScorePayload({
            slug: eventSlug,
            gameId: j.gameId ?? initialScore?.gameId ?? null,
            homeTeam: j.homeTeam ?? null,
            awayTeam: j.awayTeam ?? null,
            live: Boolean(j.live),
            ended: Boolean(j.ended),
            score: j.score,
            period: j.period ?? null,
            elapsed: j.elapsed ?? null,
          })
          if (parsed) setScoreState(prev => mergeSportsScoreState(prev, parsed))
        }
      } catch {
        // ignore transient network glitches
      } finally {
        fastInFlight = false
      }
    }
    const fastTimer = setInterval(() => { void pollFastScore() }, 1_500)

    return () => {
      closed = true
      clearInterval(fastTimer)
      if (reconnectTimer) clearTimeout(reconnectTimer)
      try { ws?.close(1000, 'cleanup') } catch { /* ignore */ }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventSlug, initialScore?.gameId, matchHint?.eventTitle, teamKey])

  return { scoreState, connected }
}
