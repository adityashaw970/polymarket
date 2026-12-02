import type { NextApiRequest, NextApiResponse } from 'next'

export type ScoreFeedSource =
  | 'gamma-fast'
  | 'pandascore'
  | 'bo3-live'
  | 'cito'
  | 'polymarket-sports-ws'

export interface ScoreCandidate {
  source: ScoreFeedSource
  score: string
  period: string | null
  elapsed: string | null
  homeTeam: string | null
  awayTeam: string | null
  live: boolean
  ended: boolean
  gameId: number | null
  latencyMs: number
  hasRoundScore: boolean
  mapTotal: number
  roundTotal: number
}

export interface LiveScoreApiResponse {
  success: boolean
  slug: string
  gameId: number | null
  live: boolean
  ended: boolean
  score: string | null
  period: string | null
  elapsed: string | null
  homeTeam: string | null
  awayTeam: string | null
  source: ScoreFeedSource
  raceSummary?: Array<{
    source: ScoreFeedSource
    latencyMs: number
    score: string | null
    hasRoundScore: boolean
  }>
  fetchedAt: number
  error?: string
}

function parseScoreCounts(score: string | null | undefined): {
  hasRoundScore: boolean
  mapTotal: number
  roundTotal: number
} {
  if (!score) return { hasRoundScore: false, mapTotal: 0, roundTotal: 0 }
  const parts = score.split('|').map(s => s.trim())
  const pair = (s: string | undefined): [number, number] | null => {
    if (!s) return null
    const m = s.match(/^(\d+)\s*[-:]\s*(\d+)$/)
    return m ? [Number(m[1]), Number(m[2])] : null
  }
  if (parts.length >= 2) {
    const r = pair(parts[0])
    const mp = pair(parts[1])
    return {
      hasRoundScore: Boolean(r && (r[0] + r[1]) > 0),
      mapTotal: mp ? mp[0] + mp[1] : 0,
      roundTotal: r ? r[0] + r[1] : 0,
    }
  }
  const mp = pair(parts[0])
  return {
    hasRoundScore: false,
    mapTotal: mp ? mp[0] + mp[1] : 0,
    roundTotal: 0,
  }
}

/**
 * Pick the freshest, fastest live score across competing providers:
 *   1. Most advanced map (`mapTotal`)
 *   2. Presence of real live round scores (`hasRoundScore`) over map-only summaries
 *   3. Most advanced round (`roundTotal`) on that map
 *   4. Lowest response latency (`latencyMs`) on ties
 */
export function pickWinningScoreCandidate(candidates: ScoreCandidate[]): ScoreCandidate | null {
  if (candidates.length === 0) return null
  const sorted = [...candidates].sort((a, b) => {
    if (a.mapTotal !== b.mapTotal) return b.mapTotal - a.mapTotal
    if (a.hasRoundScore !== b.hasRoundScore) return a.hasRoundScore ? -1 : 1
    if (a.roundTotal !== b.roundTotal) return b.roundTotal - a.roundTotal
    return a.latencyMs - b.latencyMs
  })
  return sorted[0] ?? null
}

function normTeam(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function teamsMatchHints(tA: string, tB: string, hints: string[]): boolean {
  const needle = hints.map(normTeam).filter(x => x.length >= 3)
  if (needle.length < 2) return false
  const nA = normTeam(tA)
  const nB = normTeam(tB)
  const matchA = needle.some(x => nA.includes(x) || x.includes(nA) || (x.length >= 4 && nA.includes(x.slice(0, 4))))
  const matchB = needle.some(x => nB.includes(x) || x.includes(nB) || (x.length >= 4 && nB.includes(x.slice(0, 4))))
  return matchA && matchB
}

async function fetchGammaCandidate(slug: string): Promise<ScoreCandidate | null> {
  const base = process.env.NEXT_PUBLIC_GAMMA_API || 'https://gamma-api.polymarket.com'
  const url = `${base}/events?slug=${encodeURIComponent(slug)}`
  const t0 = Date.now()
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 3_000)
    try {
      const resp = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: 'application/json', 'User-Agent': 'PolymarketScout/1.0' },
      })
      clearTimeout(timer)
      if (!resp.ok) continue
      const data = (await resp.json()) as unknown
      const ev = Array.isArray(data) && data[0] && typeof data[0] === 'object'
        ? (data[0] as Record<string, unknown>)
        : null
      if (!ev) return null
      const score = typeof ev.score === 'string' ? ev.score : null
      if (!score) return null
      const counts = parseScoreCounts(score)
      return {
        source: 'gamma-fast',
        score,
        period: typeof ev.period === 'string' ? ev.period : null,
        elapsed: typeof ev.elapsed === 'string' ? ev.elapsed : null,
        homeTeam: null,
        awayTeam: null,
        live: Boolean(ev.live),
        ended: Boolean(ev.ended),
        gameId: typeof ev.gameId === 'number' ? ev.gameId : null,
        latencyMs: Date.now() - t0,
        ...counts,
      }
    } catch {
      clearTimeout(timer)
    }
  }
  return null
}

async function fetchPandaScoreCandidate(
  teamHints: string[],
  gameIdHint: number | null,
): Promise<ScoreCandidate | null> {
  const token = process.env.PANDASCORE_TOKEN?.trim()
  if (!token || (teamHints.length === 0 && gameIdHint == null)) return null

  const t0 = Date.now()
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2_200)
    // If we have Polymarket's exact gameId (= PandaScore match_id), direct /matches/:id is fastest
    const url = gameIdHint != null
      ? `https://api.pandascore.co/matches/${encodeURIComponent(String(gameIdHint))}`
      : 'https://api.pandascore.co/matches/running?per_page=25'
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    })
    clearTimeout(timer)
    if (!resp.ok) return null

    const raw = (await resp.json()) as unknown
    const matches = (Array.isArray(raw) ? raw : [raw]) as Array<{
      number_of_games?: number
      status?: string
      opponents?: Array<{ opponent?: { id?: number; name?: string } }>
      results?: Array<{ team_id?: number; score?: number }>
      games?: Array<{
        position?: number
        status?: string
        finished?: boolean
        rounds_score?: Array<{ score?: number; team_id?: number }>
      }>
    }>

    for (const m of matches) {
      const tA = m.opponents?.[0]?.opponent
      const tB = m.opponents?.[1]?.opponent
      if (!tA?.name || !tB?.name) continue
      if (gameIdHint == null && !teamsMatchHints(tA.name, tB.name, teamHints)) continue

      const mapA = m.results?.find(r => r.team_id === tA.id)?.score ?? 0
      const mapB = m.results?.find(r => r.team_id === tB.id)?.score ?? 0
      const curGame = m.games?.find(g => g.status === 'running' || !g.finished)
      const rA = curGame?.rounds_score?.find(r => r.team_id === tA.id)?.score
      const rB = curGame?.rounds_score?.find(r => r.team_id === tB.id)?.score
      const bo = m.number_of_games ?? 3
      const mapNum = curGame?.position ?? (mapA + mapB + 1)

      // Paid PandaScore includes rounds_score; Free tier omits rounds_score (only map series)
      const score = rA != null && rB != null
        ? `${rA}-${rB}|${mapA}-${mapB}|Bo${bo}`
        : `0-0|${mapA}-${mapB}|Bo${bo}`
      const counts = parseScoreCounts(score)
      return {
        source: 'pandascore',
        score,
        period: `${mapNum}/${bo}`,
        elapsed: null,
        homeTeam: tA.name,
        awayTeam: tB.name,
        live: m.status === 'running',
        ended: m.status === 'finished',
        gameId: gameIdHint,
        latencyMs: Date.now() - t0,
        hasRoundScore: rA != null && rB != null && (rA + rB) > 0,
        mapTotal: counts.mapTotal,
        roundTotal: counts.roundTotal,
      }
    }
  } catch {
    return null
  }
  return null
}

async function fetchBo3Candidate(teamHints: string[]): Promise<ScoreCandidate | null> {
  if (teamHints.length < 2) return null
  const t0 = Date.now()
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2_200)
    const resp = await fetch('https://api.bo3.gg/api/v2/matches/live?filter[discipline_id][eq]=1&with=teams,games', {
      signal: controller.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
    })
    clearTimeout(timer)
    if (!resp.ok) return null
    const json = (await resp.json()) as {
      data?: Array<{
        bo_type?: number
        status?: string
        team1_score?: number | null
        team2_score?: number | null
        team1?: { name?: string }
        team2?: { name?: string }
        games?: Array<{ number?: number; status?: string }>
      }>
    }
    for (const m of json.data ?? []) {
      const tA = m.team1?.name ?? ''
      const tB = m.team2?.name ?? ''
      if (!tA || !tB || !teamsMatchHints(tA, tB, teamHints)) continue
      const mapA = Number(m.team1_score ?? 0)
      const mapB = Number(m.team2_score ?? 0)
      const bo = m.bo_type ?? 3
      const cur = m.games?.find(g => g.status === 'current')
      const mapNum = cur?.number ?? (mapA + mapB + 1)
      const score = `0-0|${mapA}-${mapB}|Bo${bo}`
      return {
        source: 'bo3-live',
        score,
        period: `${mapNum}/${bo}`,
        elapsed: null,
        homeTeam: tA,
        awayTeam: tB,
        live: m.status === 'current',
        ended: m.status === 'finished',
        gameId: null,
        latencyMs: Date.now() - t0,
        hasRoundScore: false,
        mapTotal: mapA + mapB,
        roundTotal: 0,
      }
    }
  } catch {
    return null
  }
  return null
}

/**
 * Parallel multi-source live score racer (`gamma-fast` vs `pandascore` vs `bo3-live`).
 * Picks the freshest map+round state and breaks ties by fastest response latency.
 */
export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<LiveScoreApiResponse>,
) {
  if (req.method !== 'GET') {
    return res.status(405).json({
      success: false,
      slug: '',
      gameId: null,
      live: false,
      ended: false,
      score: null,
      period: null,
      elapsed: null,
      homeTeam: null,
      awayTeam: null,
      source: 'gamma-fast',
      fetchedAt: Date.now(),
      error: 'Method not allowed',
    })
  }

  const slug = String(req.query.slug ?? '').trim()
  if (!slug) {
    return res.status(400).json({
      success: false,
      slug: '',
      gameId: null,
      live: false,
      ended: false,
      score: null,
      period: null,
      elapsed: null,
      homeTeam: null,
      awayTeam: null,
      source: 'gamma-fast',
      fetchedAt: Date.now(),
      error: 'Missing slug',
    })
  }

  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')

  const teamsParam = String(req.query.teams ?? '').trim()
  const teamHints = teamsParam ? teamsParam.split(',').map(s => s.trim()).filter(Boolean) : []
  const gameIdQ = req.query.gameId != null ? Number(req.query.gameId) : null
  const gameIdHint = gameIdQ != null && Number.isFinite(gameIdQ) ? gameIdQ : null

  const settled = await Promise.allSettled([
    fetchGammaCandidate(slug),
    fetchPandaScoreCandidate(teamHints, gameIdHint),
    fetchBo3Candidate(teamHints),
  ])

  const candidates = settled
    .filter((r): r is PromiseFulfilledResult<ScoreCandidate | null> => r.status === 'fulfilled')
    .map(r => r.value)
    .filter((c): c is ScoreCandidate => c !== null)

  const winner = pickWinningScoreCandidate(candidates)
  const fetchedAt = Date.now()

  if (!winner) {
    return res.status(200).json({
      success: false,
      slug,
      gameId: gameIdHint,
      live: false,
      ended: false,
      score: null,
      period: null,
      elapsed: null,
      homeTeam: null,
      awayTeam: null,
      source: 'gamma-fast',
      raceSummary: [],
      fetchedAt,
    })
  }

  return res.status(200).json({
    success: true,
    slug,
    gameId: winner.gameId ?? gameIdHint,
    live: winner.live,
    ended: winner.ended,
    score: winner.score,
    period: winner.period,
    elapsed: winner.elapsed,
    homeTeam: winner.homeTeam,
    awayTeam: winner.awayTeam,
    source: winner.source,
    raceSummary: candidates.map(c => ({
      source: c.source,
      latencyMs: c.latencyMs,
      score: c.score,
      hasRoundScore: c.hasRoundScore,
    })),
    fetchedAt,
  })
}
