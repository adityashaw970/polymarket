import type { NextApiRequest, NextApiResponse } from 'next'
import { polymarketAPI } from '../../src/polymarket-api'
import { cache } from '../../src/cache'
import { createSuccessResponse, createErrorResponse } from '../../utils'
import type { GammaMarket, GammaEvent } from '../../src/types'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface TimeDecayOpportunity {
  marketId: string
  conditionId: string
  eventSlug: string
  title: string
  question: string
  outcome: string
  tokenId: string
  currentPrice: number
  daysToResolution: number
  hoursToResolution: number
  expectedProfitPerShare: number // 1 - price - fees
  annualizedYield: number // percentage
  liquidity: number
  volume24hr: number
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH'
  recommendedSize: number // USD
  reasoning: string
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const CACHE_KEY = 'time_decay_scan'
const CACHE_TTL_MS = 60_000 // 60 seconds
const MAX_DAYS_TO_RESOLUTION = 14
const MIN_ITM_PRICE = 0.9
const FEE_PER_SHARE = 0.02
const MAX_RESULTS = 20
const CONCURRENCY_LIMIT = 5

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Simple concurrency limiter (avoids needing external pLimit). */
async function pLimitMap<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = []
  let idx = 0

  async function next(): Promise<void> {
    while (idx < items.length) {
      const i = idx++
      results[i] = await fn(items[i])
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => next())
  await Promise.allSettled(workers)
  return results
}

function computeRiskLevel(price: number): 'LOW' | 'MEDIUM' | 'HIGH' {
  // Closer to 1.00 → less profit but safer; closer to 0.90 → more profit but riskier
  if (price >= 0.97) return 'LOW'
  if (price >= 0.93) return 'MEDIUM'
  return 'HIGH'
}

function computeRecommendedSize(
  liquidity: number,
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH',
): number {
  // Don't take more than 5% of liquidity; cap per risk tier
  const maxByLiquidity = Math.floor(liquidity * 0.05)
  const caps: Record<string, number> = { LOW: 5000, MEDIUM: 2000, HIGH: 1000 }
  return Math.min(maxByLiquidity, caps[riskLevel] || 1000)
}

function buildReasoning(
  outcome: string,
  price: number,
  daysToResolution: number,
  annualizedYield: number,
  riskLevel: string,
): string {
  const profitCents = Math.round((1 - price - FEE_PER_SHARE) * 100)
  return (
    `"${outcome}" is trading at ${(price * 100).toFixed(1)}¢ with ${daysToResolution.toFixed(1)} days to resolution. ` +
    `Each share yields ~${profitCents}¢ profit (after 2¢ fees) if the outcome resolves YES, ` +
    `for an annualized return of ${annualizedYield.toFixed(1)}%. ` +
    `Risk: ${riskLevel}.`
  )
}

// ---------------------------------------------------------------------------
// Core scan
// ---------------------------------------------------------------------------

async function scanTimeDecayOpportunities(): Promise<TimeDecayOpportunity[]> {
  const cached = cache.get<TimeDecayOpportunity[]>(CACHE_KEY)
  if (cached) return cached

  // Fetch active events
  const { events } = await polymarketAPI.getEvents({
    limit: 200,
    active: true,
    closed: false,
  })

  const now = Date.now()
  const opportunities: TimeDecayOpportunity[] = []

  // Process events concurrently
  await pLimitMap(events, CONCURRENCY_LIMIT, async (event: GammaEvent) => {
    const markets = event.groupedMarkets ?? []

    for (const market of markets) {
      if (!market.active || market.closed) continue
      if (!market.endDate) continue

      const endMs = new Date(market.endDate).getTime()
      const msToResolution = endMs - now
      if (msToResolution <= 0) continue

      const daysToResolution = msToResolution / (1000 * 60 * 60 * 24)
      if (daysToResolution > MAX_DAYS_TO_RESOLUTION) continue

      const hoursToResolution = msToResolution / (1000 * 60 * 60)

      // Check each outcome for deep ITM
      const prices = market.outcomePrices ?? []
      const outcomes = market.outcomes ?? []
      const tokenIds = market.clobTokenIds ?? []

      for (let i = 0; i < outcomes.length; i++) {
        const price = typeof prices[i] === 'number' ? prices[i] : parseFloat(String(prices[i]))
        if (isNaN(price) || price < MIN_ITM_PRICE) continue

        const expectedProfitPerShare = Math.max(1 - price - FEE_PER_SHARE, 0)
        const annualizedYield =
          daysToResolution > 0
            ? ((1 - price) / price) * (365 / daysToResolution) * 100
            : 0

        const riskLevel = computeRiskLevel(price)
        const recommendedSize = computeRecommendedSize(
          market.liquidity ?? 0,
          riskLevel,
        )

        opportunities.push({
          marketId: market.id,
          conditionId: market.conditionId,
          eventSlug: event.slug,
          title: market.title,
          question: market.question,
          outcome: outcomes[i],
          tokenId: tokenIds[i] ?? '',
          currentPrice: price,
          daysToResolution: Math.round(daysToResolution * 100) / 100,
          hoursToResolution: Math.round(hoursToResolution * 100) / 100,
          expectedProfitPerShare: Math.round(expectedProfitPerShare * 10000) / 10000,
          annualizedYield: Math.round(annualizedYield * 100) / 100,
          liquidity: market.liquidity ?? 0,
          volume24hr: market.volume24hr ?? 0,
          riskLevel,
          recommendedSize,
          reasoning: buildReasoning(
            outcomes[i],
            price,
            daysToResolution,
            annualizedYield,
            riskLevel,
          ),
        })
      }
    }
  })

  // Sort by annualized yield descending, take top N
  opportunities.sort((a, b) => b.annualizedYield - a.annualizedYield)
  const top = opportunities.slice(0, MAX_RESULTS)

  cache.set(CACHE_KEY, top, CACHE_TTL_MS)
  return top
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== 'GET') {
    return res.status(405).json(createErrorResponse('Method not allowed'))
  }

  try {
    const opportunities = await scanTimeDecayOpportunities()

    return res.status(200).json(
      createSuccessResponse({
        opportunities,
        meta: {
          count: opportunities.length,
          maxDaysToResolution: MAX_DAYS_TO_RESOLUTION,
          minItmPrice: MIN_ITM_PRICE,
          feePerShare: FEE_PER_SHARE,
          cacheTtlMs: CACHE_TTL_MS,
          generatedAt: new Date().toISOString(),
        },
      }),
    )
  } catch (err) {
    console.error('[time-decay-scan]', err)
    return res.status(500).json(
      createErrorResponse(
        err instanceof Error ? err.message : 'Internal server error',
      ),
    )
  }
}
