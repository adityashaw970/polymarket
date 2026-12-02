// ============================================================================
// API ROUTE: /api/alpha-scan — REAL-TIME DECISION SCANNER
// ============================================================================
// Scans the top active markets and returns trading decisions ranked by
// opportunity quality. Uses getMarkets (same as the working /api/arbitrage
// route) to avoid the Gamma Events endpoint connection issues.
//
// Query params:
//   ?limit=10                — max markets to scan (default 20)
//   ?minVolume=500           — minimum 24h volume filter (default 500)
//   ?bankroll=100            — your bankroll in USD (for Kelly sizing)

import type { NextApiRequest, NextApiResponse } from 'next'

import { polymarketAPI } from '@/polymarket-api'
import { computeAlphaDecision, rankOpportunities, type AlphaDecision, ALPHA_CONFIG } from '../../src/engines/alpha-engine'
import { pLimit } from '@/utils'
import { cache } from '@/cache'

const SCAN_CONCURRENCY = 4

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const startMs = Date.now()

  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50))
    const minVolume = Number(req.query.minVolume) || 0
    const bankroll = Number(req.query.bankroll) || ALPHA_CONFIG.bankrollUsd

    // Check cache first
    const cacheKey = `alpha-scan:${limit}:${minVolume}:${bankroll}`
    const cached = cache.get<unknown>(cacheKey)
    if (cached) {
      res.setHeader('X-Cache', 'HIT')
      return res.status(200).json(cached)
    }

    // Use getMarkets — same approach as the working /api/arbitrage route.
    // Add retry wrapper because the Gamma API sometimes returns ECONNRESET
    // under Node.js fetch when connections are queued behind the rate limiter.
    let markets: Awaited<ReturnType<typeof polymarketAPI.getMarkets>>['markets'] = []
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await polymarketAPI.getMarkets({
        limit: Math.min(200, limit * 3),
        active: true,
        closed: false,
        orderBy: 'volumeAll',
        ascending: false,
      })
      markets = result.markets
      if (markets.length > 0) break
      // Wait before retry — give the connection pool time to recover
      if (attempt < 2) await new Promise(r => setTimeout(r, 500 * (attempt + 1)))
    }

    if (markets.length === 0) {
      const elapsed = Date.now() - startMs
      return res.status(200).json({
        scannedAt: new Date().toISOString(),
        elapsedMs: elapsed,
        marketsScanned: 0,
        viableOpportunities: 0,
        holdCount: 0,
        bankrollUsd: bankroll,
        decisions: [],
        error: 'Gamma API returned no markets (possible rate limit or connection issue). Try again in a few seconds.',
      })
    }

    // Filter to markets with CLOB tokens and enough volume
    const eligible = markets.filter(m =>
      m.clobTokenIds?.length >= 1 &&
      !m.closed &&
      !m.archived &&
      m.volume24hr >= minVolume,
    ).slice(0, limit)

    // Scan each market concurrently (bounded by pLimit)
    const results = await pLimit(
      eligible.map(market => async (): Promise<AlphaDecision | null> => {
        try {
          const tokenIds = market.clobTokenIds ?? []
          if (tokenIds.length === 0) return null

          // Fetch orderbooks
          const [yesBook, noBook] = await Promise.all([
            polymarketAPI.getOrderBook(tokenIds[0]),
            tokenIds.length > 1
              ? polymarketAPI.getOrderBook(tokenIds[1])
              : Promise.resolve(null),
          ])

          // Fetch recent trades
          const trades = await polymarketAPI.getTrades({
            market: market.conditionId,
            limit: 100,
          })

          return computeAlphaDecision({
            book: yesBook,
            trades,
            noBook,
            market: {
              conditionId: market.conditionId,
              marketId: market.id,
              slug: market.slug,
              title: market.title,
              question: market.question,
              volume24hr: market.volume24hr,
              liquidity: market.liquidity,
              endDate: market.endDate,
              outcomes: market.outcomes,
            },
            endDate: market.endDate,
            relatedOutcomePrices: market.outcomePrices,
            currentOutcomeIndex: 0,
          })
        } catch (err) {
          console.error(`[alpha-scan] failed scanning ${market.slug}:`, err)
          return null
        }
      }),
      SCAN_CONCURRENCY,
    )

    const decisions = results.filter((d): d is AlphaDecision => d !== null)

    // Rank by opportunity quality
    const ranked = rankOpportunities(decisions)
    const holdCount = decisions.length - ranked.length

    const elapsed = Date.now() - startMs

    const response = {
      scannedAt: new Date().toISOString(),
      elapsedMs: elapsed,
      marketsScanned: decisions.length,
      viableOpportunities: ranked.length,
      holdCount,
      bankrollUsd: bankroll,
      decisions: [
        // Viable opportunities first, ranked
        ...ranked.map(d => formatDecision(d)),
        // Then HOLDs for transparency (top 5 nearest to viable)
        ...decisions
          .filter(d => d.action === 'HOLD')
          .sort((a, b) => {
            const aEdge = a.bestStrategy?.grossEdgeCents ?? 0
            const bEdge = b.bestStrategy?.grossEdgeCents ?? 0
            return bEdge - aEdge
          })
          .slice(0, 10)
          .map(d => formatDecision(d)),
      ],
    }

    // Cache for 30 seconds
    cache.set(cacheKey, response, 30_000)

    res.status(200).json(response)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[alpha-scan] error:', msg)
    res.status(500).json({ error: msg })
  }
}

function formatDecision(d: AlphaDecision) {
  return {
    tokenId: d.tokenId,
    title: d.marketTitle,
    slug: d.marketSlug,
    action: d.action,
    sizeUsd: round(d.sizeUsd, 2),
    limitPrice: round(d.limitPrice, 4),
    expectedProfitUsd: round(d.expectedProfitUsd, 2),
    reason: d.reason,
    rankScore: round(d.rankScore, 2),
    fairValue: round(d.fairValue.fairValue, 4),
    spread: round(d.fairValue.spread, 4),
    microPrice: round(d.fairValue.microPrice, 4),
    bestBid: round(d.fairValue.bestBid, 4),
    bestAsk: round(d.fairValue.bestAsk, 4),
    bidDepthUsd: round(d.fairValue.bidUsd10, 0),
    askDepthUsd: round(d.fairValue.askUsd10, 0),
    flowImbalance: round(d.fairValue.flowImbalance, 3),
    roundTripCostCents: d.roundTripCostCents != null ? round(d.roundTripCostCents, 2) : null,
    probability: d.probabilityEstimate
      ? {
          estimated: round(d.probabilityEstimate.estimatedProbability, 4),
          market: round(d.probabilityEstimate.marketPrice, 4),
          edgeCents: round(d.probabilityEstimate.edgeCents, 2),
          confidence: round(d.probabilityEstimate.confidence, 3),
          kellyFraction: round(d.probabilityEstimate.kellyFraction, 4),
          direction: d.probabilityEstimate.direction,
          termsAvailable: d.probabilityEstimate.termsAvailable,
          terms: d.probabilityEstimate.terms.map(t => ({
            name: t.name,
            value: round(t.value, 4),
            precision: round(t.precision, 2),
            available: t.available,
            detail: t.detail,
          })),
        }
      : null,
    strategies: d.allStrategies.map(s => ({
      name: s.strategy,
      viable: s.viable,
      direction: s.direction,
      grossEdgeCents: round(s.grossEdgeCents, 2),
      netEdgeCents: round(s.netEdgeCents, 2),
      confidence: round(s.confidence, 3),
      recommendedSizeUsd: round(s.recommendedSizeUsd, 2),
      reason: s.reason,
    })),
  }
}

function round(v: number, decimals: number): number {
  const f = 10 ** decimals
  return Math.round(v * f) / f
}
