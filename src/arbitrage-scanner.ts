// ============================================================================
// ARBITRAGE SCANNER — RISK-FREE LOCK-IN DETECTION (PURE MATH, NO I/O)
// ============================================================================
// A binary Polymarket market has two complementary CLOB tokens (YES / NO).
// Exactly one redeems for $1 at resolution, so holding one of each guarantees
// a $1 payout. Whenever the two best *ask* prices sum to less than $1, the pair
// can be bought for less than its guaranteed value — a risk-free lock-in.
//
//   edge (per $1 pair)      = 1 - (askYes + askNo)
//   profit per $100 at top  = 100 * edge / (askYes + askNo)
//
// To size the opportunity we greedily walk BOTH ask ladders together, taking
// min(remainingYes, remainingNo) shares at each price pair while the combined
// ask stays below $1. That yields the total capturable pairs, the capital
// required, and the gross profit locked in after sweeping the book.
//
// Everything here is GROSS — before gas and CLOB trading fees. Nothing places
// an order; this only reads a snapshot of the book.

import type { ArbitrageLeg, ArbitrageOpportunity, OrderBook } from './types'

/** Minimal market shape needed to describe an opportunity. */
export interface ArbitrageMarketInput {
  conditionId: string
  marketId: string
  slug: string
  title: string
  question: string
  volume24hr: number
  liquidity: number
  endDate: string
  outcomes: string[]
}

const EPS = 1e-9

function toLeg(book: OrderBook, outcome: string): ArbitrageLeg {
  const best = book.asks[0]
  return {
    tokenId: book.tokenId,
    outcome,
    bestAsk: best ? best.price : Number.NaN,
    bestAskSize: best ? best.size : 0,
    askLevels: book.asks.length,
  }
}

/**
 * Compute a risk-free arbitrage opportunity from the two outcome order books,
 * or null when there is no lock-in at or above `minEdge`.
 *
 * `yesBook` / `noBook` asks are expected pre-sorted ascending by price with
 * size > 0 (as returned by polymarketAPI.getOrderBook). We defensively re-sort
 * so the greedy walk is correct regardless of input ordering.
 */
export function computeArbitrage(
  market: ArbitrageMarketInput,
  yesBook: OrderBook,
  noBook: OrderBook,
  minEdge = 0.005,
): ArbitrageOpportunity | null {
  const asksY = [...yesBook.asks].filter((l) => l.size > 0 && l.price > 0).sort((a, b) => a.price - b.price)
  const asksN = [...noBook.asks].filter((l) => l.size > 0 && l.price > 0).sort((a, b) => a.price - b.price)
  if (asksY.length === 0 || asksN.length === 0) return null

  const bestPairCost = asksY[0].price + asksN[0].price
  const edge = 1 - bestPairCost
  // No lock-in (or too thin to bother once fees are considered).
  if (!(edge >= minEdge)) return null

  // Greedy sweep: buy complementary pairs while the combined ask stays < $1.
  let iY = 0
  let iN = 0
  let remY = asksY[0].size
  let remN = asksN[0].size
  let maxPairs = 0
  let capitalToCapture = 0

  while (iY < asksY.length && iN < asksN.length) {
    const pairCost = asksY[iY].price + asksN[iN].price
    if (pairCost >= 1) break

    const size = Math.min(remY, remN)
    maxPairs += size
    capitalToCapture += size * pairCost
    remY -= size
    remN -= size

    if (remY <= EPS) {
      iY += 1
      if (iY < asksY.length) remY = asksY[iY].size
    }
    if (remN <= EPS) {
      iN += 1
      if (iN < asksN.length) remN = asksN[iN].size
    }
  }

  if (maxPairs <= EPS) return null

  // Each captured pair redeems for exactly $1 at resolution.
  const maxProfit = maxPairs - capitalToCapture
  const profitPer100 = (edge / bestPairCost) * 100

  return {
    conditionId: market.conditionId,
    marketId: market.marketId,
    slug: market.slug,
    title: market.title,
    question: market.question,
    volume24hr: market.volume24hr,
    liquidity: market.liquidity,
    endDate: market.endDate,
    yes: toLeg(yesBook, market.outcomes[0] ?? 'Yes'),
    no: toLeg(noBook, market.outcomes[1] ?? 'No'),
    bestPairCost,
    edge,
    profitPer100,
    maxPairs,
    capitalToCapture,
    maxProfit,
    computedAt: Date.now(),
  }
}
