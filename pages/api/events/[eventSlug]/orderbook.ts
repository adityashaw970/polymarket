import type { NextApiRequest, NextApiResponse } from 'next'
import { polymarketAPI } from '../../../../polymarket-api'
import { computeOrderBookAnalytics, createOrderBookSnapshot } from '@/orderbook-analytics'
import { cache, CacheKeys, CACHE_TTL } from '../../../../cache'
import { createSuccessResponse, createErrorResponse, pLimit } from '../../../../utils'
import {
  APIResponse,
  GammaMarket,
  OrderBook,
  OrderBookAnalytics,
  PriceLevel,
  TradeCostRung,
  WhaleOrder,
  CLOBPrice,
} from '../../../../types'

// ── Grouped analytics types ──────────────────────────────────────────────────

export interface OrderBookAnalyticsGrouped {
  /** Raw L2 book snapshot */
  book: {
    tokenId: string
    timestamp: number
    bids: PriceLevel[]
    asks: PriceLevel[]
    bidLevels: number
    askLevels: number
  }

  /** Spread / pricing */
  spread: {
    bestBid: number
    bestAsk: number
    spread: number
    spreadPercent: number
    midpoint: number
    weightedMidPrice: number
    label: string
  }

  /** Market depth */
  depth: {
    bidAskImbalance: number         // -1 (all asks) to +1 (all bids)
    imbalanceLabel: string
    totalBidSize: number
    totalAskSize: number
    bidDepth5: number               // top-5 bid levels total size
    askDepth5: number
    bidDepth10: number              // top-10 bid levels total size
    askDepth10: number
    realBidDepthUsd: number         // top-10 excluding phantom levels
    realAskDepthUsd: number
  }

  /** Order flow (from recent trades) */
  orderFlow: {
    netOrderFlow: number            // positive = more buy pressure
    buyVolume: number
    sellVolume: number
    tradeCount: number
    avgTradeSize: number
    tradesLastMinute: number        // fills printed in the last 60s
    flowBias: 'BUY_DOMINANT' | 'SELL_DOMINANT' | 'BALANCED'
  }

  /**
   * Cost to enter and exit at each size, in cents vs fair value.
   *
   * Replaces the buy/sell slippage percentages. A size the book cannot fill now
   * reports null and a reason rather than the whole-book VWAP, which was constant
   * across every rung and so described a $99 trade at the $5,000 label.
   */
  tradeCost: {
    ladder: TradeCostRung[]
    maxTradeableUsd: number
    roundTripCents100: number | null
    note: string
  }

  /** Whale / large-order detection */
  whaleActivity: {
    score: number                   // % of tape volume done by outlier-sized trades
    scoreLabel: 'NONE' | 'LOW' | 'MODERATE' | 'HIGH' | 'EXTREME'
    orders: WhaleOrder[]            // modified-z outliers (median/MAD baseline)
    sampleSize: number
    gateReason?: string
    description: string
  }

  /** Volatility */
  volatility: {
    realized: number                // from recent price history (log-returns)
    liquidityStressProxy: number    // inferred from spread + depth
    forecast: number                // blended prediction
    regime: 'LOW_VOLATILITY' | 'MODERATE_VOLATILITY' | 'HIGH_VOLATILITY'
  }

  /** Liquidity, measured rather than scored */
  liquidity: {
    /** Cents to round-trip $100. Null when $100 cannot be round-tripped. */
    roundTripCents100: number | null
    assessment: 'UNTRADEABLE' | 'THIN' | 'MODERATE' | 'GOOD' | 'EXCELLENT'
    change: number                  // % change vs previous snapshot
    trend: 'IMPROVING' | 'STABLE' | 'DETERIORATING'
  }
}

// ── Full response ────────────────────────────────────────────────────────────

interface MarketOrderbookResult {
  marketId: string
  conditionId: string
  title: string
  question: string
  outcomes: string[]
  clobTokenIds: string[]
  active: boolean
  closed: boolean
  volume24hr: number
  volumeAll: number
  liquidity: number
  endDate: string
  tokens: TokenOrderbook[]
}

interface TokenOrderbook {
  tokenId: string
  outcomeIndex: number
  raw: OrderBookAnalytics
  grouped: OrderBookAnalyticsGrouped
}

interface EventOrderbookResponse {
  eventSlug: string
  eventTitle: string
  eventDescription: string
  active: boolean
  closed: boolean
  computedAt: string
  markets: MarketOrderbookResult[]
  summary: {
    totalMarkets: number
    totalTokensAnalyzed: number
    /** Tokens where $100 can actually be round-tripped. */
    tokensWithRoundTrip: number
    /**
     * Mean round-trip cost in cents ACROSS TOKENS THAT HAVE ONE — null when none
     * do. Untradeable books are excluded rather than counted as zero cost.
     */
    avgRoundTripCents100: number | null
    highestWhaleActivity: number
    avgSpread: number
    tip: string
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function labelImbalance(imbalance: number): string {
  if (imbalance > 0.5) return 'HEAVILY_BID_DOMINATED'
  if (imbalance > 0.2) return 'BID_DOMINATED'
  if (imbalance > 0.05) return 'SLIGHTLY_BID_HEAVY'
  if (imbalance < -0.5) return 'HEAVILY_ASK_DOMINATED'
  if (imbalance < -0.2) return 'ASK_DOMINATED'
  if (imbalance < -0.05) return 'SLIGHTLY_ASK_HEAVY'
  return 'BALANCED'
}

function labelSpread(spread: number, midpoint: number): string {
  const pct = midpoint > 0 ? (spread / midpoint) * 100 : 0
  if (pct < 1) return 'VERY_TIGHT'
  if (pct < 3) return 'TIGHT'
  if (pct < 7) return 'NORMAL'
  if (pct < 15) return 'WIDE'
  return 'VERY_WIDE'
}

function labelWhaleScore(score: number): 'NONE' | 'LOW' | 'MODERATE' | 'HIGH' | 'EXTREME' {
  if (score === 0) return 'NONE'
  if (score < 20) return 'LOW'
  if (score < 50) return 'MODERATE'
  if (score < 75) return 'HIGH'
  return 'EXTREME'
}

/**
 * Liquidity, from the measured round-trip cost rather than a made-up 0-100.
 *
 * The old `liquidityScore` added a depth term, a spread term, a level-count term
 * and a balance term with hand-picked weights, then reported the total as though
 * 55/100 meant something. Cents-to-round-trip is the quantity a trade actually has
 * to overcome, and it is either measurable or it is not.
 */
function labelLiquidity(roundTripCents: number | null): 'UNTRADEABLE' | 'THIN' | 'MODERATE' | 'GOOD' | 'EXCELLENT' {
  if (roundTripCents == null) return 'UNTRADEABLE'
  if (roundTripCents <= 0.5) return 'EXCELLENT'
  if (roundTripCents <= 1.5) return 'GOOD'
  if (roundTripCents <= 4) return 'MODERATE'
  return 'THIN'
}

function groupAnalytics(a: OrderBookAnalytics, book: OrderBook): OrderBookAnalyticsGrouped {
  const liqChange = a.liquidityChange
  const liqTrend: 'IMPROVING' | 'STABLE' | 'DETERIORATING' =
    liqChange > 5 ? 'IMPROVING' : liqChange < -5 ? 'DETERIORATING' : 'STABLE'

  const topWhale = a.whaleOrders[0]

  return {
    book: {
      tokenId: book.tokenId,
      timestamp: book.timestamp,
      bids: book.bids,
      asks: book.asks,
      bidLevels: book.bids.length,
      askLevels: book.asks.length,
    },
    spread: {
      bestBid: a.bestBid,
      bestAsk: a.bestAsk,
      spread: a.spread,
      spreadPercent: a.spreadPercent,
      midpoint: a.midpoint,
      weightedMidPrice: a.weightedMidPrice,
      label: labelSpread(a.spread, a.midpoint),
    },
    depth: {
      bidAskImbalance: a.bidAskImbalance,
      imbalanceLabel: labelImbalance(a.bidAskImbalance),
      totalBidSize: a.totalBidSize,
      totalAskSize: a.totalAskSize,
      bidDepth5: a.bidDepth5,
      askDepth5: a.askDepth5,
      bidDepth10: a.bidDepth10,
      askDepth10: a.askDepth10,
      realBidDepthUsd: a.realBidDepthUsd,
      realAskDepthUsd: a.realAskDepthUsd,
    },
    orderFlow: {
      netOrderFlow: a.netOrderFlow,
      buyVolume: a.buyVolume,
      sellVolume: a.sellVolume,
      tradeCount: a.tradeCount,
      avgTradeSize: a.avgTradeSize,
      tradesLastMinute: a.tradesLastMinute,
      flowBias:
        a.netOrderFlow > 100 ? 'BUY_DOMINANT' :
        a.netOrderFlow < -100 ? 'SELL_DOMINANT' : 'BALANCED',
    },
    tradeCost: {
      ladder: a.costLadder,
      maxTradeableUsd: a.maxTradeableUsd,
      roundTripCents100: a.roundTripCents100,
      note:
        'Cents vs fair value to fill each size, and to round-trip it. A null cost with ' +
        'a reason means real depth cannot fill that size — not that the cost is zero.',
    },
    whaleActivity: {
      score: a.whaleActivity,
      scoreLabel: labelWhaleScore(a.whaleActivity),
      orders: a.whaleOrders,
      sampleSize: a.whaleSampleSize,
      gateReason: a.whaleGateReason,
      description:
        a.whaleGateReason
          ? a.whaleGateReason
          : topWhale
            ? `${a.whaleOrders.length} outlier-sized trade(s) over ${a.whaleSampleSize} trades. ` +
              `Largest: ${topWhale.size.toFixed(0)} shares @ ${topWhale.price.toFixed(4)} ` +
              `(${topWhale.sizeVsMedian.toFixed(1)}x median, modified z ${topWhale.modifiedZ.toFixed(1)})`
            : `No outlier-sized trades across ${a.whaleSampleSize} trades`,
    },
    volatility: {
      realized: a.realizedVolatility,
      liquidityStressProxy: a.liquidityStressProxy,
      forecast: a.volatilityForecast,
      regime:
        a.volatilityForecast > 10 ? 'HIGH_VOLATILITY' :
        a.volatilityForecast > 4 ? 'MODERATE_VOLATILITY' : 'LOW_VOLATILITY',
    },
    liquidity: {
      roundTripCents100: a.roundTripCents100,
      assessment: labelLiquidity(a.roundTripCents100),
      change: a.liquidityChange,
      trend: liqTrend,
    },
  }
}

// ── Main market orderbook fetch ───────────────────────────────────────────────

async function analyzeMarket(market: GammaMarket): Promise<TokenOrderbook[]> {
  if (!market.clobTokenIds || market.clobTokenIds.length === 0) return []

  return pLimit(
    market.clobTokenIds.map((tokenId, idx) => async () => {
      const snapshotKey = `ob-snapshot:${tokenId}`
      const previousSnapshot = cache.get<ReturnType<typeof createOrderBookSnapshot>>(snapshotKey)

      const [bookRes, tradesRes, pricesRes] = await Promise.allSettled([
        polymarketAPI.getOrderBook(tokenId),
        polymarketAPI.getTrades({ market: market.conditionId || market.id, limit: 200 }),
        Promise.race([
          polymarketAPI.getPriceHistory({ tokenId, interval: '1h', fidelity: 10 }),
          new Promise<CLOBPrice[]>(resolve => setTimeout(() => resolve([]), 3_000))
        ]),
      ])

      if (bookRes.status === 'rejected') return null  // skip failed tokens
      const book = bookRes.value
      const trades = tradesRes.status === 'fulfilled' ? tradesRes.value : []
      const priceHistory = pricesRes.status === 'fulfilled' ? pricesRes.value : []

      const conditionId = market.conditionId || market.id
      const clobMarket = conditionId ? await polymarketAPI.getClobMarket(conditionId) : null
      const minTickSize = clobMarket?.minTickSize ?? 0.001

      const tokenTrades = trades.filter(t => {
        if (t.asset) return t.asset === tokenId
        if (t.outcomeIndex !== undefined) return t.outcomeIndex === idx
        // Dropped, not smeared. This used to `return true`, which put every
        // unlabelled trade into EVERY token's list — so one match became two, and
        // its size was counted twice in the whale baseline.
        return false
      })

      const raw = computeOrderBookAnalytics(book, tokenTrades, priceHistory, previousSnapshot, minTickSize)
      const grouped = groupAnalytics(raw, book)

      // Save snapshot for next diff
      cache.set(snapshotKey, createOrderBookSnapshot(book), 600_000)

      return {
        tokenId,
        outcomeIndex: idx,
        raw,
        grouped,
      }
    }),
    3
  ).then(results => results.filter((r): r is TokenOrderbook => r !== null))
}

// ── Handler ───────────────────────────────────────────────────────────────────

/**
 * GET /api/events/[eventSlug]/orderbook
 *
 * Level-2 orderbook DESCRIPTION for every market within a Polymarket event. Works
 * for any category: sports, politics, crypto, entertainment, science.
 *
 * Deliberately makes no directional claim. The gated signal — score, terms, risk
 * vetoes — lives in /api/live-orderbook; duplicating a weaker version of it here is
 * what produced two different "composite imbalance" numbers on one page.
 *
 * Metrics computed:
 *   • Bid/ask imbalance            • Depth, 5 and 10 levels, raw and phantom-filtered
 *   • Order flow (net, buy/sell)   • Trades printed in the last 60s
 *   • Cost ladder: cents vs fair value to fill and to round-trip $100–$5k,
 *     with a reason instead of a number when depth cannot fill the size
 *   • Outlier-sized trades (median/MAD modified z, gated on sample size)
 *   • Volatility (realized + liquidity-stress proxy + blend)
 *   • Round-trip cost in cents, plus its change vs the previous snapshot
 *
 * Parameters:
 *   ?markets=1  — number of markets to analyze per event (default 3, max 6)
 */
export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<APIResponse<EventOrderbookResponse>>
) {
  if (req.method !== 'GET') {
    return res.status(405).json(createErrorResponse('Method not allowed'))
  }

  const { eventSlug } = req.query
  if (!eventSlug || typeof eventSlug !== 'string') {
    return res.status(400).json(createErrorResponse('Missing eventSlug parameter'))
  }

  const maxMarkets = Math.min(6, Math.max(1,
    Number.parseInt((req.query.markets as string) || '3', 10)
  ))

  // Cache key
  const cacheKey = `ob-event:${eventSlug}:m${maxMarkets}`
  const cached = cache.get<EventOrderbookResponse>(cacheKey)
  if (cached) {
    return res.status(200).json(createSuccessResponse(cached))
  }

  try {
    // Resolve event
    const event = await polymarketAPI.getEvent(eventSlug)
    if (!event) {
      return res.status(404).json(
        createErrorResponse(
          `Event slug "${eventSlug}" not found. ` +
          `Use /api/events/browse or /api/search?q=<keyword> to discover correct slugs.`
        )
      )
    }

    const markets = (event.groupedMarkets ?? []).slice(0, maxMarkets)
    if (markets.length === 0) {
      return res.status(404).json(
        createErrorResponse(
          `Event "${event.title}" has no tradeable markets yet.`
        )
      )
    }

    // Analyze each market (each token = one outcome)
    const marketResults: MarketOrderbookResult[] = await pLimit(
      markets.map((market) => async () => {
        let tokens: TokenOrderbook[] = []
        try {
          tokens = await analyzeMarket(market)
        } catch (err) {
          console.warn(`[orderbook] Skipped market ${market.id}:`, err)
        }

        return {
          marketId: market.id,
          conditionId: market.conditionId,
          title: market.title,
          question: market.question,
          outcomes: market.outcomes,
          clobTokenIds: market.clobTokenIds,
          active: market.active,
          closed: market.closed,
          volume24hr: market.volume24hr,
          volumeAll: market.volumeAll,
          liquidity: market.liquidity,
          endDate: market.endDate,
          tokens,
        }
      }),
      3
    )

    // ── Summary metrics ───────────────────────────────────────────────────
    const allTokens = marketResults.flatMap(m => m.tokens)
    const totalTokens = allTokens.length

    // Averaged over the tokens that HAVE a round-trip cost. Averaging in a null as
    // a zero would report an untradeable book as free to trade, which is backwards.
    const rtCosts = allTokens
      .map(t => t.raw.roundTripCents100)
      .filter((c): c is number => c != null)
    const avgRoundTripCents100 = rtCosts.length > 0
      ? Number((rtCosts.reduce((s, c) => s + c, 0) / rtCosts.length).toFixed(3))
      : null

    const avgSpread = totalTokens > 0
      ? allTokens.reduce((s, t) => s + t.raw.spread, 0) / totalTokens
      : 0

    const highestWhale = allTokens.reduce((m, t) => Math.max(m, t.raw.whaleActivity), 0)

    const response: EventOrderbookResponse = {
      eventSlug,
      eventTitle: event.title,
      eventDescription: event.description ?? '',
      active: event.active,
      closed: event.closed,
      computedAt: new Date().toISOString(),
      markets: marketResults,
      summary: {
        totalMarkets: markets.length,
        totalTokensAnalyzed: totalTokens,
        tokensWithRoundTrip: rtCosts.length,
        avgRoundTripCents100,
        highestWhaleActivity: highestWhale,
        avgSpread: Number(avgSpread.toFixed(4)),
        tip:
          `Each token in "markets[].tokens[]" contains a "grouped" object with all ` +
          `L2 metrics organized by category (spread, depth, orderFlow, tradeCost, ` +
          `whaleActivity, volatility, liquidity). Directional scoring lives in ` +
          `/api/live-orderbook, which runs the gated signal pipeline; this route is ` +
          `book description only and deliberately makes no up/down claim.`,
      },
    }

    cache.set(cacheKey, response, CACHE_TTL.PRICE_DATA)
    return res.status(200).json(createSuccessResponse(response))
  } catch (error) {
    console.error(`[orderbook/${eventSlug}] Error:`, error)
    return res.status(500).json(
      createErrorResponse(error instanceof Error ? error.message : 'Internal server error')
    )
  }
}
