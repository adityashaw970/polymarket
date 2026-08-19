import {
  OrderBook,
  OrderBookAnalytics,
  TradeCostRung,
  WhaleOrder,
  OrderBookSnapshot,
  UserTrade,
  CLOBPrice,
  PriceLevel,
} from './types'
import {
  computeFairValue,
  computeRoundTripCostCents,
  filterPhantomLevels,
} from './fair-value'

/**
 * Sizes the cost ladder quotes, USD.
 *
 * The same four rungs the old slippage table used, so the shape is familiar — but
 * each one now either fills or says it cannot. See `TradeCostRung`.
 */
export const COST_LADDER_SIZES_USD = [100, 500, 1_000, 5_000] as const

/**
 * Trades required before any size is called unusual.
 *
 * 30 is the floor at which a robust dispersion estimate has something to work
 * with. Below it the honest answer is "not enough tape", which is what
 * `whaleGateReason` says — rather than a σ figure whose magnitude is set by how
 * short the tape is.
 */
const WHALE_MIN_TRADES = 30

/**
 * Modified-z cutoff for calling a trade an outlier.
 *
 * 3.5 is the Iglewicz–Hoaglin threshold for median/MAD outlier detection. The old
 * code used 2.0 against a mean/std-dev baseline, which on a heavy-tailed size
 * distribution flags roughly the top decile as whales.
 */
const WHALE_MODIFIED_Z_THRESHOLD = 3.5

// ============================================================================
// CORE ANALYTICS COMPUTATION
// ============================================================================

export function computeOrderBookAnalytics(
  book: OrderBook,
  recentTrades: UserTrade[],
  priceHistory: CLOBPrice[],
  previousSnapshot?: OrderBookSnapshot | null,
  _tickSize: number = 0.001
): OrderBookAnalytics {
  const now = Date.now()

  const bestBid = book.bids[0]?.price ?? 0
  const bestAsk = book.asks[0]?.price ?? 1
  const spread = Math.max(0, bestAsk - bestBid)
  const midpoint = (bestBid + bestAsk) / 2
  const spreadPercent = midpoint > 0 ? (spread / midpoint) * 100 : 0

  const totalBidSize = sumSizes(book.bids)
  const totalAskSize = sumSizes(book.asks)
  // Use top-10 depth-weighted imbalance for tighter signal
  const top10Bids = book.bids.slice(0, 10)
  const top10Asks = book.asks.slice(0, 10)
  const bidUsd = top10Bids.reduce((s, l) => s + l.price * l.size, 0)
  const askUsd = top10Asks.reduce((s, l) => s + l.price * l.size, 0)

  const finalBidVal = bidUsd > 0 ? bidUsd : totalBidSize * (book.bids[0]?.price ?? 0.5)
  const finalAskVal = askUsd > 0 ? askUsd : totalAskSize * (book.asks[0]?.price ?? 0.5)

  const imbalance = calcBidAskImbalance(finalBidVal, finalAskVal)
  const weightedMidPrice = calcWeightedMidPrice(bestBid, bestAsk, finalBidVal, finalAskVal)

  // USD-notional depth
  const bidDepth5 = book.bids.slice(0, 5).reduce((s, l) => s + l.price * l.size, 0)
  const askDepth5 = book.asks.slice(0, 5).reduce((s, l) => s + l.price * l.size, 0)
  const bidDepth10 = bidUsd
  const askDepth10 = askUsd

  // Depth that is actually there to trade against: the same phantom filter the
  // signal pipeline uses, so the dashboard and the gate cannot disagree about how
  // deep the book is.
  const realBidDepthUsd = filterPhantomLevels(top10Bids).reduce((s, l) => s + l.price * l.size, 0)
  const realAskDepthUsd = filterPhantomLevels(top10Asks).reduce((s, l) => s + l.price * l.size, 0)

  // Cost is quoted against fair value, not against top-of-book. On a 0.001/0.999
  // book the best price is a meaningless reference; fair value at least accounts
  // for which side the depth sits on.
  const fair = computeFairValue(book, recentTrades, now)
  const costLadder = buildCostLadder(book, fair.fairValue)
  const filled = costLadder.filter((r) => r.tradeable)
  const maxTradeableUsd = filled.length > 0 ? Math.max(...filled.map((r) => r.sizeUsd)) : 0
  const roundTripCents100 = costLadder.find((r) => r.sizeUsd === 100)?.roundTripCents ?? null

  const orderFlow = calcNetOrderFlow(recentTrades)
  const whaleData = calcWhaleActivity(recentTrades)
  const volatility = calcVolatilityMetrics(priceHistory, book)

  const liquidityChange = previousSnapshot
    ? calcLiquidityChange(totalBidSize + totalAskSize, previousSnapshot.totalBidSize + previousSnapshot.totalAskSize)
    : 0

  // Trades printed in the last 60s. Named for what it is: REST snapshots show
  // fills, never order submissions, so the old `newOrdersPerSecond` was this same
  // number divided by 60 and labelled as an order rate it cannot observe.
  const ONE_MIN_MS = 60_000
  const tradesLastMinute = recentTrades.filter(
    (t) => t.timestamp > 0 && now - t.timestamp < ONE_MIN_MS
  ).length

  return {
    tokenId: book.tokenId,
    timestamp: now,

    bestBid,
    bestAsk,
    spread,
    spreadPercent,
    midpoint,
    weightedMidPrice,

    bidAskImbalance: imbalance,
    totalBidSize,
    totalAskSize,
    bidDepth5,
    askDepth5,
    bidDepth10,
    askDepth10,
    bidLevels: book.bids.length,
    askLevels: book.asks.length,
    realBidDepthUsd,
    realAskDepthUsd,

    costLadder,
    maxTradeableUsd,

    netOrderFlow: orderFlow.netFlow,
    buyVolume: orderFlow.buyVolume,
    sellVolume: orderFlow.sellVolume,
    tradeCount: recentTrades.length,
    avgTradeSize: orderFlow.avgSize,
    tradesLastMinute,

    whaleOrders: whaleData.whaleOrders,
    whaleActivity: whaleData.score,
    whaleSampleSize: whaleData.sampleSize,
    whaleGateReason: whaleData.gateReason,

    realizedVolatility: volatility.realized,
    liquidityStressProxy: volatility.implied,
    volatilityForecast: volatility.forecast,

    roundTripCents100,
    liquidityChange,
  }
}

// ============================================================================
// CREATE SNAPSHOT FOR TRACKING CHANGES
// ============================================================================

export function createOrderBookSnapshot(book: OrderBook): OrderBookSnapshot {
  const totalBidSize = sumSizes(book.bids)
  const totalAskSize = sumSizes(book.asks)
  const bestBid = book.bids[0]?.price ?? 0
  const bestAsk = book.asks[0]?.price ?? 1

  return {
    tokenId: book.tokenId,
    timestamp: Date.now(),
    totalBidSize,
    totalAskSize,
    spread: Math.max(0, bestAsk - bestBid),
    midpoint: (bestBid + bestAsk) / 2,
    imbalance: calcBidAskImbalance(totalBidSize, totalAskSize),
    bids: book.bids,
    asks: book.asks,
  }
}

// ============================================================================
// INDIVIDUAL METRIC FUNCTIONS
// ============================================================================

function sumSizes(levels: PriceLevel[]): number {
  return levels.reduce((sum, l) => sum + l.size, 0)
}

function calcBidAskImbalance(totalBid: number, totalAsk: number): number {
  const total = totalBid + totalAsk
  if (total === 0) return 0
  return (totalBid - totalAsk) / total // -1 to 1
}

function calcWeightedMidPrice(bestBid: number, bestAsk: number, bidSize: number, askSize: number): number {
  const total = bidSize + askSize
  if (total === 0) return (bestBid + bestAsk) / 2
  // Weighted by opposite side (more bids → price pushed up)
  return (bestBid * askSize + bestAsk * bidSize) / total
}

/**
 * The cost ladder — what it costs to get in and back out at each size.
 *
 * Each rung is computed independently by `computeRoundTripCostCents`, which stops
 * and reports a reason when real depth runs out instead of averaging over the
 * levels that do not exist. That is the whole fix for the flat-slippage bug: four
 * rungs against a $99 book used to return four identical percentages, and now
 * return one fill and three refusals with the fillable fraction attached.
 */
export function buildCostLadder(book: OrderBook, fairValue: number | null): TradeCostRung[] {
  return COST_LADDER_SIZES_USD.map((sizeUsd) => {
    const rt = computeRoundTripCostCents(book, sizeUsd, fairValue)
    const tradeable = rt.cents != null
    return {
      sizeUsd,
      buyCostCents: rt.buy.tradeable ? rt.buy.costVsFairValueCents : null,
      sellCostCents: rt.sell.tradeable ? rt.sell.costVsFairValueCents : null,
      roundTripCents: rt.cents,
      buyFillRatio: rt.buy.fillRatio,
      sellFillRatio: rt.sell.fillRatio,
      tradeable,
      reason: tradeable ? undefined : rt.reason,
    }
  })
}

function calcNetOrderFlow(trades: UserTrade[]): {
  netFlow: number
  buyVolume: number
  sellVolume: number
  avgSize: number
} {
  let buyVolume = 0
  let sellVolume = 0

  for (const trade of trades) {
    const value = trade.sharesTraded * trade.pricePerShare
    const side = (trade.side ?? '').toString().toUpperCase()
    if (side === 'BUY') buyVolume += value
    else if (side === 'SELL') sellVolume += value
  }

  const avgSize = trades.length > 0
    ? trades.reduce((sum, t) => sum + t.sharesTraded, 0) / trades.length
    : 0

  return {
    netFlow: buyVolume - sellVolume,
    buyVolume,
    sellVolume,
    avgSize,
  }
}

/** Linear-interpolation-free percentile: the lower of the two middle values. */
function median(sortedAsc: number[]): number {
  const n = sortedAsc.length
  if (n === 0) return 0
  const mid = Math.floor(n / 2)
  return n % 2 === 0 ? (sortedAsc[mid - 1] + sortedAsc[mid]) / 2 : sortedAsc[mid]
}

/**
 * Outlier-sized trades on the tape, gated on sample size and measured robustly.
 *
 * Two changes from the version that reported 8.0σ off a 100-trade tape, each
 * fixing a different half of the illusion:
 *
 *   GATE   fewer than `WHALE_MIN_TRADES` trades produces no reading at all, just
 *          a reason. A σ on n samples is capped at (n-1)/sqrt(n) — 4.0 at n=20 —
 *          so on a short tape the number is a fact about the tape.
 *   BASELINE  median and MAD instead of mean and std-dev. The classical z put the
 *          whale into its own baseline: one enormous trade lifts both the mean
 *          and the std-dev it is being compared against, which compresses its own
 *          score while inflating everything about the distribution it belongs to.
 *          Median and MAD do not move when the largest value grows.
 */
function calcWhaleActivity(trades: UserTrade[]): {
  whaleOrders: WhaleOrder[]
  score: number
  sampleSize: number
  gateReason?: string
} {
  const sized = trades.filter((t) => t.sharesTraded > 0)
  const n = sized.length

  if (n < WHALE_MIN_TRADES) {
    // (n-1)/sqrt(n) is the largest z-score n samples can arithmetically produce.
    const ceiling = n > 0 ? (n - 1) / Math.sqrt(n) : 0
    return {
      whaleOrders: [],
      score: 0,
      sampleSize: n,
      gateReason:
        `${n} trade${n === 1 ? '' : 's'} on the tape — need ${WHALE_MIN_TRADES} before a size is ` +
        `unusual. The largest z-score ${n} samples can produce at all is ${ceiling.toFixed(1)}σ, ` +
        `so any reading here would describe the length of the tape, not the trade.`,
    }
  }

  const sizes = sized.map((t) => t.sharesTraded).sort((a, b) => a - b)
  const med = median(sizes)
  const mad = median(sizes.map((s) => Math.abs(s - med)).sort((a, b) => a - b))

  // 1.4826 * MAD is the normal-consistent scale estimate.
  let scale = 1.4826 * mad
  if (scale <= 0) {
    // MAD is zero whenever a majority of the tape is one size, which is ordinary
    // on markets a bot quotes in a fixed clip. Fall back to the MEAN absolute
    // deviation (normal-consistent factor sqrt(pi/2) = 1.2533), which is zero only
    // when every single trade is identical.
    const meanAbsDev = sizes.reduce((s, v) => s + Math.abs(v - med), 0) / n
    scale = 1.2533 * meanAbsDev
  }
  if (scale <= 0) {
    return {
      whaleOrders: [],
      score: 0,
      sampleSize: n,
      gateReason: `all ${n} trades are the same size — no dispersion to measure an outlier against`,
    }
  }

  const whaleOrders: WhaleOrder[] = sized
    .map((t) => ({
      side: (t.side ?? '').toString().toUpperCase() === 'SELL' ? ('SELL' as const) : ('BUY' as const),
      price: t.pricePerShare,
      size: t.sharesTraded,
      timestamp: t.timestamp,
      modifiedZ: (t.sharesTraded - med) / scale,
      sizeVsMedian: med > 0 ? t.sharesTraded / med : 0,
    }))
    .filter((w) => w.modifiedZ >= WHALE_MODIFIED_Z_THRESHOLD)
    .sort((a, b) => b.modifiedZ - a.modifiedZ)
    .slice(0, 10)

  // Share of tape volume done by outlier-sized trades. The old version multiplied
  // this by 150 before capping at 100, so 67% of volume read as a full 100 — a
  // presentational thumb on the scale with no meaning behind it.
  const whaleVolume = whaleOrders.reduce((sum, w) => sum + w.size, 0)
  const totalVolume = sizes.reduce((a, b) => a + b, 0)
  const score = totalVolume > 0 ? Math.round((whaleVolume / totalVolume) * 100) : 0

  return { whaleOrders, score, sampleSize: n }
}

function calcVolatilityMetrics(priceHistory: CLOBPrice[], book: OrderBook): {
  realized: number
  implied: number
  forecast: number
} {
  // Realized volatility from price returns
  let realized = 0
  if (priceHistory.length >= 3) {
    const returns: number[] = []
    for (let i = 1; i < priceHistory.length; i++) {
      if (priceHistory[i - 1].price > 0) {
        const r = (priceHistory[i].price - priceHistory[i - 1].price) / priceHistory[i - 1].price
        if (Number.isFinite(r)) {
          returns.push(r)
        }
      }
    }

    if (returns.length > 0) {
      const mean = returns.reduce((a, b) => a + b, 0) / returns.length
      const variance = returns.reduce((sum, r) => sum + Math.pow(r - mean, 2), 0) / returns.length
      realized = Math.sqrt(variance) * 100 // as percentage
    }
  }

  // Implied volatility from orderbook spread and depth
  const bestBid = book.bids[0]?.price ?? 0
  const bestAsk = book.asks[0]?.price ?? 1
  const spread = bestAsk - bestBid
  const midpoint = (bestBid + bestAsk) / 2
  const totalDepth = sumSizes(book.bids) + sumSizes(book.asks)

  // Wider spread + lower depth → higher implied vol
  const spreadComponent = midpoint > 0 ? (spread / midpoint) * 100 : 0
  const depthComponent = totalDepth > 0 ? Math.max(0, 100 - totalDepth * 0.01) : 100
  const implied = (spreadComponent * 60 + depthComponent * 40) / 100

  // Blended forecast
  const forecast = realized > 0 ? realized * 0.6 + implied * 0.4 : implied

  return { realized, implied, forecast }
}

function calcLiquidityChange(currentTotal: number, previousTotal: number): number {
  if (previousTotal === 0) return 0
  return ((currentTotal - previousTotal) / previousTotal) * 100
}
