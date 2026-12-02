/**
 * GET /api/sports-edge
 *
 * Scans live ESPN games across all leagues, computes our own win probability
 * estimate, cross-references with active Polymarket sports markets, and
 * surfaces edge opportunities where models disagree with the market price.
 *
 * Query params:
 *   ?sport=nfl      – filter to a single sport / league key
 *   ?minEdge=0.05   – minimum absolute edge to include (default 0.03)
 */

import type { NextApiRequest, NextApiResponse } from 'next'
import { LEAGUES, fetchScoreboard, readWinProbability } from '../../src/event-state/espn'
import type { EspnGame } from '../../src/event-state/espn'
import { polymarketAPI } from '../../src/polymarket-api'
import type { GammaEvent, GammaMarket } from '../../src/types'
import {
  estimateSportsProbability,
  type SportsProbabilityEstimate,
} from '../../src/engines/sports-probability'
import { cache } from '../../src/cache'
import { createSuccessResponse, createErrorResponse } from '../../utils'

// ─── Response types ─────────────────────────────────────────────────────────

interface SportsEdge {
  sport: string
  gameId: string
  gameName: string
  gameStatus: string
  score: string

  probability: SportsProbabilityEstimate

  marketMatched: boolean
  marketId?: string
  marketTitle?: string
  marketSlug?: string
  marketPrice?: number

  signal: 'STRONG_BUY' | 'BUY' | 'HOLD' | 'SELL' | 'STRONG_SELL'
  edgePercent: number
  reasoning: string
}

interface LiveGameSummary {
  sport: string
  gameId: string
  name: string
  score: string
  status: string
  phase: string
  hasWinProb: boolean
  hasMarketMatch: boolean
}

interface SportsEdgeResponse {
  timestamp: string
  gamesScanned: number
  edgesFound: number
  edges: SportsEdge[]
  liveGames: LiveGameSummary[]
}

// ─── Helpers ────────────────────────────────────────────────────────────────

const CACHE_KEY = 'sports-edge-result'
const CACHE_TTL_MS = 10_000 // 10 seconds

function formatScore(game: EspnGame): string {
  const hs = game.home.score ?? 0
  const as = game.away.score ?? 0
  return `${game.away.abbreviation} ${as} - ${game.home.abbreviation} ${hs}`
}

function deriveSignal(
  edge: number,
  confidence: number,
): 'STRONG_BUY' | 'BUY' | 'HOLD' | 'SELL' | 'STRONG_SELL' {
  const adjusted = edge * confidence
  if (adjusted > 0.08) return 'STRONG_BUY'
  if (adjusted > 0.03) return 'BUY'
  if (adjusted < -0.08) return 'STRONG_SELL'
  if (adjusted < -0.03) return 'SELL'
  return 'HOLD'
}

/**
 * Try to match an ESPN game to a Polymarket event by searching active events
 * for team-name or abbreviation overlap.
 */
function matchGameToMarket(
  game: EspnGame,
  events: GammaEvent[],
): { event: GammaEvent; market: GammaMarket; outcomeIndex: number; side: 'home' | 'away' } | null {
  const homeAbbr = game.home.abbreviation?.toLowerCase() ?? ''
  const awayAbbr = game.away.abbreviation?.toLowerCase() ?? ''
  const homeName = game.home.displayName?.toLowerCase() ?? ''
  const awayName = game.away.displayName?.toLowerCase() ?? ''
  const homeShort = game.home.shortDisplayName?.toLowerCase() ?? ''
  const awayShort = game.away.shortDisplayName?.toLowerCase() ?? ''
  const homeLocation = (game.home as any).location?.toLowerCase() ?? ''
  const awayLocation = (game.away as any).location?.toLowerCase() ?? ''

  for (const event of events) {
    const slug = event.slug?.toLowerCase() ?? ''
    const title = event.title?.toLowerCase() ?? ''

    // Check if the event references both teams (slug or title)
    const homeInSlug = slug.includes(homeAbbr) || slug.includes(homeShort.replace(/\s+/g, '-'))
    const awayInSlug = slug.includes(awayAbbr) || slug.includes(awayShort.replace(/\s+/g, '-'))
    const homeInTitle =
      title.includes(homeName) || title.includes(homeShort) || title.includes(homeLocation)
    const awayInTitle =
      title.includes(awayName) || title.includes(awayShort) || title.includes(awayLocation)

    const matchesBothSlug = homeInSlug && awayInSlug
    const matchesBothTitle = homeInTitle && awayInTitle
    const matchesMixed = (homeInSlug || homeInTitle) && (awayInSlug || awayInTitle)

    if (!matchesBothSlug && !matchesBothTitle && !matchesMixed) continue

    // Found a matching event — now find the market + outcome for each side
    for (const market of event.groupedMarkets ?? []) {
      if (!market.active || market.closed) continue
      const mTitle = market.title?.toLowerCase() ?? ''
      const mQuestion = market.question?.toLowerCase() ?? ''

      // Find which outcome corresponds to which team
      const outcomes = market.outcomes ?? []
      const prices = market.outcomePrices ?? []

      for (let i = 0; i < outcomes.length; i++) {
        const outcome = outcomes[i].toLowerCase()
        // Check home
        if (
          outcome.includes(homeName) ||
          outcome.includes(homeShort) ||
          outcome.includes(homeAbbr) ||
          outcome.includes(homeLocation) ||
          mTitle.includes(homeName) ||
          mQuestion.includes(homeName)
        ) {
          return {
            event,
            market,
            outcomeIndex: i,
            side: 'home',
          }
        }
        // Check away
        if (
          outcome.includes(awayName) ||
          outcome.includes(awayShort) ||
          outcome.includes(awayAbbr) ||
          outcome.includes(awayLocation) ||
          mTitle.includes(awayName) ||
          mQuestion.includes(awayName)
        ) {
          return {
            event,
            market,
            outcomeIndex: i,
            side: 'away',
          }
        }
      }

      // Fallback: if the market is a simple Yes/No on "Will X win?" and X is one team
      if (outcomes.length === 2) {
        if (mTitle.includes(homeName) || mQuestion.includes(homeName)) {
          return { event, market, outcomeIndex: 0, side: 'home' }
        }
        if (mTitle.includes(awayName) || mQuestion.includes(awayName)) {
          return { event, market, outcomeIndex: 0, side: 'away' }
        }
      }
    }
  }

  return null
}

// ─── Handler ────────────────────────────────────────────────────────────────

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json(createErrorResponse('Method not allowed'))
  }

  try {
    const sportFilter = (req.query.sport as string | undefined)?.toLowerCase() ?? null
    const minEdge = parseFloat((req.query.minEdge as string) ?? '0.03')

    // Check cache
    const cacheKey = `${CACHE_KEY}:${sportFilter ?? 'all'}:${minEdge}`
    const cached = cache.get<SportsEdgeResponse>(cacheKey)
    if (cached) {
      return res.status(200).json(createSuccessResponse(cached))
    }

    const now = Date.now()

    // 1. Determine which leagues to scan
    const leaguesToScan = sportFilter
      ? LEAGUES.filter(
          (l) =>
            l.key.toLowerCase() === sportFilter ||
            l.sport?.toLowerCase() === sportFilter ||
            l.label?.toLowerCase() === sportFilter,
        )
      : LEAGUES

    if (leaguesToScan.length === 0) {
      return res
        .status(400)
        .json(createErrorResponse(`Unknown sport: ${sportFilter}. Available: ${LEAGUES.map((l) => l.key).join(', ')}`))
    }

    // 2. Fetch all live scoreboards in parallel
    const scoreboardResults = await Promise.allSettled(
      leaguesToScan.map((league) => fetchScoreboard(league, now)),
    )

    const allGames: EspnGame[] = []
    for (const result of scoreboardResults) {
      if (result.status === 'fulfilled' && result.value) {
        allGames.push(...result.value)
      }
    }

    // 3. Filter to in-progress games
    const liveGames = allGames.filter((g) => g.phase === 'in')

    // 4. Fetch active Polymarket sports events
    let polymarketEvents: GammaEvent[] = []
    try {
      const eventsResponse = await polymarketAPI.getEvents({ active: true, limit: 100 })
      polymarketEvents = eventsResponse?.events ?? []
    } catch {
      // Non-fatal — we just won't have market matches
    }

    // 5. For each live game, compute probabilities and find edges
    const edges: SportsEdge[] = []
    const liveGameSummaries: LiveGameSummary[] = []

    for (const game of liveGames) {
      // Get ESPN win probability
      let espnProb = null
      try {
        if (game.winProbSupport !== 'absent') {
          espnProb = await readWinProbability(game, now)
        }
      } catch {
        // Non-fatal
      }

      // Try to match to a Polymarket market
      const marketMatch = matchGameToMarket(game, polymarketEvents)
      let marketProb: number | null = null
      if (marketMatch) {
        const prices = marketMatch.market.outcomePrices ?? []
        marketProb = prices[marketMatch.outcomeIndex] ?? null
      }

      const score = formatScore(game)
      const hasMarketMatch = marketMatch !== null

      // Compute probability for BOTH sides and pick the one with the market match,
      // or default to home
      const evalSide: 'home' | 'away' = marketMatch?.side ?? 'home'
      const estimate = estimateSportsProbability(game, espnProb, marketProb, evalSide)

      // Record live game summary
      liveGameSummaries.push({
        sport: game.leagueKey,
        gameId: game.gameId,
        name: game.shortName ?? game.name,
        score,
        status: game.statusDetail ?? `P${game.period}`,
        phase: game.phase,
        hasWinProb: espnProb !== null,
        hasMarketMatch,
      })

      // Determine edge
      const primaryEdge = estimate.ourVsMarket ?? estimate.ourVsEspn ?? 0
      const absEdge = Math.abs(primaryEdge)

      if (absEdge >= minEdge || !marketMatch) {
        // Only include in edges array if above threshold (always include for
        // unmatched games so the user can see all live games)
        if (absEdge >= minEdge) {
          const signal = deriveSignal(primaryEdge, estimate.confidence)

          const reasoning = buildEdgeReasoning(estimate, signal, marketMatch !== null)

          edges.push({
            sport: game.leagueKey,
            gameId: game.gameId,
            gameName: game.shortName ?? game.name,
            gameStatus: game.statusDetail ?? `Period ${game.period}`,
            score,

            probability: estimate,

            marketMatched: hasMarketMatch,
            ...(marketMatch
              ? {
                  marketId: marketMatch.market.id,
                  marketTitle: marketMatch.market.title,
                  marketSlug: marketMatch.event.slug,
                  marketPrice: marketProb ?? undefined,
                }
              : {}),

            signal,
            edgePercent: Math.round(primaryEdge * 10000) / 100, // e.g. 5.25 for 5.25%
            reasoning,
          })
        }
      }
    }

    // Sort edges by absolute edge descending
    edges.sort((a, b) => Math.abs(b.edgePercent) - Math.abs(a.edgePercent))

    const response: SportsEdgeResponse = {
      timestamp: new Date().toISOString(),
      gamesScanned: liveGames.length,
      edgesFound: edges.length,
      edges,
      liveGames: liveGameSummaries,
    }

    // Cache
    cache.set(cacheKey, response, CACHE_TTL_MS)

    return res.status(200).json(createSuccessResponse(response))
  } catch (error: any) {
    console.error('[sports-edge] Error:', error)
    return res.status(500).json(createErrorResponse(error?.message ?? 'Internal server error'))
  }
}

// ─── Reasoning builder ──────────────────────────────────────────────────────

function buildEdgeReasoning(
  est: SportsProbabilityEstimate,
  signal: string,
  hasMarket: boolean,
): string {
  const parts: string[] = []

  parts.push(est.reasoning)

  if (hasMarket && est.ourVsMarket != null) {
    const dir = est.ourVsMarket > 0 ? 'underpriced' : 'overpriced'
    parts.push(
      `Market at ${(est.marketProb! * 100).toFixed(1)}%, our model says ${(est.ourProb * 100).toFixed(1)}% → ${dir} by ${(Math.abs(est.ourVsMarket) * 100).toFixed(1)}%.`,
    )
  }

  if (est.espnProb != null && est.ourVsEspn != null) {
    const agreement = Math.abs(est.ourVsEspn) < 0.03 ? 'agrees' : 'diverges'
    parts.push(
      `ESPN model at ${(est.espnProb * 100).toFixed(1)}% — ${agreement} (Δ${(est.ourVsEspn * 100).toFixed(1)}%).`,
    )
  }

  if (est.consensusEdge != null) {
    parts.push(
      `Both models agree on direction → consensus edge ${(est.consensusEdge * 100).toFixed(1)}%.`,
    )
  }

  parts.push(`Confidence: ${(est.confidence * 100).toFixed(0)}%. Signal: ${signal}.`)

  return parts.join(' ')
}
