import type { NextApiRequest, NextApiResponse } from 'next'

import { cache } from '@/cache'
import { polymarketAPI } from '@/polymarket-api'
import { computeArbitrage } from '@/arbitrage-scanner'
import { createErrorResponse, createSuccessResponse, pLimit } from '@/utils'
import type { APIResponse, ArbitrageOpportunity } from '@/types'

interface ArbitrageResponse {
  opportunities: ArbitrageOpportunity[]
  scanned: number // binary markets whose books we actually checked
  found: number
  minEdge: number
  computedAt: string
  note: string
}

const DEFAULT_TOP_N = 100
const MAX_TOP_N = 200
const DEFAULT_MIN_EDGE = 0.001 // 0.1c — even tiny edges are real at scale
const SCAN_CONCURRENCY = 6

function toInt(value: unknown, fallback: number): number {
  if (typeof value !== 'string') return fallback
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

function toFloat(value: unknown, fallback: number): number {
  if (typeof value !== 'string') return fallback
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

/**
 * GET /api/arbitrage
 *
 * Scans the live CLOB order books of the top-volume active binary markets for
 * YES + NO best-ask sums below $1.00 — risk-free lock-in mispricings. For each
 * one it reports the top-of-book edge, gross profit per $100, and (by sweeping
 * both ask ladders) the total capturable size, capital required, and gross
 * profit. All figures are GROSS of gas + CLOB fees. Nothing here places orders.
 *
 * Query params:
 *   ?topN=<n>       — top-volume active markets to scan (default 40, max 60)
 *   ?minEdge=<0-1>  — minimum top-of-book edge (1 - ask sum) to report (default 0.005)
 */
export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<APIResponse<ArbitrageResponse>>,
) {
  if (req.method !== 'GET') {
    return res.status(405).json(createErrorResponse('Method not allowed'))
  }

  const topN = Math.min(MAX_TOP_N, Math.max(1, toInt(req.query.topN, DEFAULT_TOP_N)))
  const minEdge = Math.min(0.5, Math.max(0, toFloat(req.query.minEdge, DEFAULT_MIN_EDGE)))

  const cacheKey = `arbitrage:${topN}:${minEdge}`
  const cached = cache.get<ArbitrageResponse>(cacheKey)
  if (cached) {
    res.setHeader('X-Cache', 'HIT')
    return res.status(200).json(createSuccessResponse(cached))
  }

  try {
    const { markets } = await polymarketAPI.getMarkets({
      limit: topN,
      active: true,
      closed: false,
      orderBy: 'volumeAll',
      ascending: false,
    })

    // Only genuine binary markets are arbitrageable this way: exactly two
    // complementary outcomes, each with its own CLOB token.
    const binary = markets.filter(
      (m) => (m.clobTokenIds?.length ?? 0) === 2 && (m.outcomes?.length ?? 0) === 2,
    )

    // pLimit rejects if any task throws, so each task catches its own errors
    // and returns null (a market we simply couldn't price this cycle).
    const results = await pLimit(
      binary.map((m) => async (): Promise<ArbitrageOpportunity | null> => {
        try {
          const [yesBook, noBook] = await Promise.all([
            polymarketAPI.getOrderBook(m.clobTokenIds[0]),
            polymarketAPI.getOrderBook(m.clobTokenIds[1]),
          ])
          return computeArbitrage(
            {
              conditionId: m.conditionId,
              marketId: m.id,
              slug: m.slug,
              title: m.title,
              question: m.question,
              volume24hr: m.volume24hr ?? 0,
              liquidity: m.liquidity ?? 0,
              endDate: m.endDate,
              outcomes: m.outcomes ?? [],
            },
            yesBook,
            noBook,
            minEdge,
          )
        } catch {
          return null
        }
      }),
      SCAN_CONCURRENCY,
    )

    const opportunities = results
      .filter((o): o is ArbitrageOpportunity => o !== null)
      .sort((a, b) => b.profitPer100 - a.profitPer100)

    const response: ArbitrageResponse = {
      opportunities,
      scanned: binary.length,
      found: opportunities.length,
      minEdge,
      computedAt: new Date().toISOString(),
      note: 'Gross of gas + CLOB fees. A YES+NO best-ask sum below $1 is a risk-free lock-in: buy one of each, redeem for $1 at resolution. You place the orders manually.',
    }

    // Short cache — books move fast, but this bounds CLOB hammering under polls.
    cache.set(cacheKey, response, 20_000)
    return res.status(200).json(createSuccessResponse(response))
  } catch (error) {
    console.error('[arbitrage] scan failed:', error)
    return res
      .status(502)
      .json(createErrorResponse('Failed to scan Polymarket order books. Please retry.'))
  }
}
