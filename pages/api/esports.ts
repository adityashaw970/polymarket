// ============================================================================
// API ROUTE: /api/esports — LIVE ESPORTS SCANNER
// ============================================================================
// POST /api/esports { action: "scan" }     → scan live matches vs Polymarket
// POST /api/esports { action: "matches" }  → just list running matches
// POST /api/esports { action: "prob", scoreA, scoreB, side, map }
//                                          → compute CS2 win probability
//
// GET  /api/esports                        → quick status

import type { NextApiRequest, NextApiResponse } from 'next'
import {
  fetchRunningMatches,
  scanEsportsOpportunities,
  cs2WinProbability,
  isEsportsTitle,
  findStreamsForQuery,
  getCitoUsage,
} from '../../src/external/esports-connector'

interface NormalizedEsportsMarket {
  title: string
  question: string
  slug: string
  conditionId: string
  clobTokenIds: string[]
  outcomePrices: number[]
}

let cachedGammaEsports: { data: NormalizedEsportsMarket[]; fetchedAt: number } | null = null

async function fetchJsonRetry(url: string, retries = 2): Promise<unknown> {
  for (let i = 0; i <= retries; i++) {
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 9_000)
      const resp = await fetch(url, { signal: controller.signal })
      clearTimeout(timer)
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      return await resp.json()
    } catch (err) {
      if (i === retries) throw err
      await new Promise(r => setTimeout(r, 250))
    }
  }
  return null
}

async function fetchPolymarketEsportsMarkets(forceRefresh = false): Promise<NormalizedEsportsMarket[]> {
  if (!forceRefresh && cachedGammaEsports && Date.now() - cachedGammaEsports.fetchedAt < 15_000) {
    return cachedGammaEsports.data
  }

  const gammaUrl = process.env.NEXT_PUBLIC_GAMMA_API || 'https://gamma-api.polymarket.com'
  const byCondition = new Map<string, NormalizedEsportsMarket>()

  const addRawMarket = (m: Record<string, unknown>, eventTitle = '', eventSlug = '') => {
    const displayTitle = String(m.title || m.question || eventTitle || '')
    const text = `${displayTitle} ${eventTitle}`.trim()
    if (!isEsportsTitle(text)) return
    const conditionId = String(m.conditionId || m.id || '')
    if (!conditionId || byCondition.has(conditionId)) return
    byCondition.set(conditionId, {
      title: displayTitle,
      question: String(m.question || displayTitle),
      slug: String(eventSlug || m.slug || ''),
      conditionId,
      clobTokenIds: parseJsonArray(m.clobTokenIds),
      outcomePrices: parseJsonArray(m.outcomePrices).map(s => toNum(s)),
    })
  }

  // Query esports tag events ordered by 24h volume
  try {
    const eventsData = await fetchJsonRetry(
      `${gammaUrl}/events?active=true&closed=false&tag_slug=esports&order=volume24hr&ascending=false&limit=50`,
    )
    if (Array.isArray(eventsData)) {
      for (const ev of eventsData as Array<Record<string, unknown>>) {
        const evTitle = String(ev.title || '')
        const evSlug = String(ev.slug || '')
        const mkts = Array.isArray(ev.markets) ? ev.markets as Array<Record<string, unknown>> : []
        for (const m of mkts) {
          if (m.closed === true || m.active === false) continue
          addRawMarket(m, evTitle, evSlug)
        }
      }
    }
  } catch (err) {
    console.warn('[api/esports] Gamma events tag fetch failed:', err instanceof Error ? err.message : String(err))
  }

  // Also scan top-200 active markets by 24h volume (catches matches missing the esports tag)
  try {
    const marketsData = await fetchJsonRetry(
      `${gammaUrl}/markets?active=true&closed=false&limit=200&order=volume24hr&ascending=false`,
    )
    if (Array.isArray(marketsData)) {
      for (const m of marketsData as Array<Record<string, unknown>>) {
        addRawMarket(m)
      }
    }
  } catch (err) {
    console.warn('[api/esports] Gamma markets fetch failed:', err instanceof Error ? err.message : String(err))
  }

  const list = Array.from(byCondition.values())
  if (list.length > 0) {
    cachedGammaEsports = { data: list, fetchedAt: Date.now() }
  }
  return list
}

// Gamma API field helpers (same as bot.ts)
function parseJsonArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String)
  if (typeof value === 'string' && value.trim() !== '') {
    const trimmed = value.trim()
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) return parsed.map(String)
      } catch { /* ignore */ }
    }
  }
  return []
}

function toNum(v: unknown, fallback = 0): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string') { const n = Number(v); return Number.isFinite(n) ? n : fallback }
  return fallback
}

export const config = {
  api: { responseLimit: false },
  maxDuration: 30,
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const hostHeader = String(req.headers.host || 'localhost').split(':')[0] || 'localhost'

  // ── GET: Quick status ───────────────────────────────────────────────────
  if (req.method === 'GET') {
    const usage = getCitoUsage()
    return res.status(200).json({
      success: true,
      endpoints: ['scan', 'cito-deep-scan', 'matches', 'streams', 'prob'],
      hasCitoKey: usage.configured,
      citoUsage: usage,
      sources: [
        { name: 'BO3.gg', game: 'CS2 & Valorant (Pro)', status: 'active (free unlimited + sharp odds)' },
        { name: 'LoL Esports', game: 'League of Legends', status: 'active (free unlimited)' },
        { name: 'OpenDota', game: 'Dota 2 (Live Pro)', status: 'active (50K req/mo free)' },
        { name: 'Twitch GQL + Kick', game: 'Live Streams (~2-4s)', status: 'active (free unlimited)' },
        {
          name: 'Cito API',
          game: 'CS2 Round-Level',
          status: usage.configured
            ? `guarded (${usage.dailyCalls}/${usage.dailyBudget} today · ${usage.monthlyCalls}/${usage.monthlyLimit} mo)`
            : 'optional key (citoapi.com)',
        },
      ],
    })
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  const action = String(req.body?.action ?? '').toLowerCase()

  try {
    switch (action) {
      // ── Scan: live matches + Polymarket comparison + live streams ────────
      case 'scan':
      case 'cito-deep-scan': {
        const includePubs = Boolean(req.body?.includePubs)
        const useCito = action === 'cito-deep-scan' || Boolean(req.body?.useCito)
        const forceRefresh = action === 'cito-deep-scan' || Boolean(req.body?.forceRefresh)

        // 1. Fetch live matches ONCE (reused below — never burns double quota!)
        const [matches, streamDir] = await Promise.all([
          fetchRunningMatches({ includePubs, useCito, forceRefresh, hostname: hostHeader }),
          findStreamsForQuery('', hostHeader),
        ])

        // 2. Fetch Polymarket esports markets (retry + tag=esports + top-200, cached 15s)
        const normalizedMarkets = await fetchPolymarketEsportsMarkets(forceRefresh)

        // 3. Find edges reusing preloaded matches
        const edges = await scanEsportsOpportunities(normalizedMarkets, {
          preloadedMatches: matches,
          useCito,
        })

        return res.status(200).json({
          success: true,
          liveMatches: matches.length,
          esportsMarkets: normalizedMarkets.length,
          marketsList: normalizedMarkets.slice(0, 20).map(m => ({
            title: m.title,
            slug: m.slug,
            outcomePrices: m.outcomePrices,
          })),
          edges: edges.slice(0, 20),
          matches: matches.slice(0, 30),
          topLiveStreams: streamDir.topLiveStreams,
          citoUsage: getCitoUsage(),
        })
      }

      // ── Live streams & telemetry for any Polymarket event/query (/orderbook) ──
      case 'streams': {
        const query = String(req.body?.query ?? '')
        const streamInfo = await findStreamsForQuery(query, hostHeader)
        return res.status(200).json({
          success: true,
          ...streamInfo,
          citoUsage: getCitoUsage(),
        })
      }

      // ── Just list running matches ───────────────────────────────────────
      case 'matches': {
        const includePubs = Boolean(req.body?.includePubs)
        const matches = await fetchRunningMatches({ includePubs, useCito: false, hostname: hostHeader })
        return res.status(200).json({
          success: true,
          count: matches.length,
          matches,
          citoUsage: getCitoUsage(),
        })
      }

      // ── Compute CS2 probability ─────────────────────────────────────────
      case 'prob': {
        const scoreA = Number(req.body?.scoreA ?? 0)
        const scoreB = Number(req.body?.scoreB ?? 0)
        const side = String(req.body?.side ?? 'unknown') as 'CT' | 'T' | 'unknown'
        const map = String(req.body?.map ?? 'default')

        const prob = cs2WinProbability(scoreA, scoreB, side, map)

        return res.status(200).json({
          success: true,
          scoreA,
          scoreB,
          side,
          map,
          winProbTeamA: round(prob, 4),
          winProbTeamAPct: `${(prob * 100).toFixed(1)}%`,
          winProbTeamB: round(1 - prob, 4),
          winProbTeamBPct: `${((1 - prob) * 100).toFixed(1)}%`,
        })
      }

      default:
        return res.status(400).json({
          error: `Unknown action: "${action}". Valid: scan, matches, prob`,
        })
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`[api/esports] Error:`, msg)
    return res.status(500).json({ success: false, error: msg })
  }
}

function round(v: number, d: number): number {
  const f = 10 ** d
  return Math.round(v * f) / f
}
