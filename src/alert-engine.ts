import { FlowSignal, OrderBook, PriceLevel } from './types'

function calcBuySlippage(asks: PriceLevel[], orderSizeUsd: number): number {
  if (asks.length === 0 || orderSizeUsd <= 0) return 0
  const bestAsk = asks[0].price
  let remaining = orderSizeUsd
  let totalShares = 0
  let totalCost = 0

  for (const level of asks) {
    if (remaining <= 0) break
    const levelValue = level.size * level.price
    if (levelValue >= remaining) {
      const sharesToFill = remaining / level.price
      totalShares += sharesToFill
      totalCost += remaining
      remaining = 0
    } else {
      totalShares += level.size
      totalCost += levelValue
      remaining -= levelValue
    }
  }

  if (totalShares === 0) return 0
  const avgFillPrice = totalCost / totalShares
  return Math.max(0, ((avgFillPrice - bestAsk) / bestAsk) * 100)
}

function calcSellSlippage(bids: PriceLevel[], orderSizeUsd: number): number {
  if (bids.length === 0 || orderSizeUsd <= 0) return 0
  const bestBid = bids[0].price
  let remaining = orderSizeUsd
  let totalShares = 0
  let totalRevenue = 0

  for (const level of bids) {
    if (remaining <= 0) break
    const levelValue = level.size * level.price
    if (levelValue >= remaining) {
      const sharesToFill = remaining / level.price
      totalShares += sharesToFill
      totalRevenue += remaining
      remaining = 0
    } else {
      totalShares += level.size
      totalRevenue += levelValue
      remaining -= levelValue
    }
  }

  if (totalShares === 0) return 0
  const avgFillPrice = totalRevenue / totalShares
  return Math.max(0, ((bestBid - avgFillPrice) / bestBid) * 100)
}

export function evaluateAlert(
  flowSignal: FlowSignal,
  book: OrderBook,
  intendedSizeUsd: number,
  historicalHitRate: number // from your backtest, not invented
): { fire: boolean; message: string } | null {
  if (Math.abs(flowSignal.imbalanceZScore) < 2) return null
  if (!flowSignal.recentSweep) return null
  if (flowSignal.bucketCount < 20) return null // not enough history to trust the z-score

  const slippage = flowSignal.imbalanceZScore > 0
    ? calcBuySlippage(book.asks, intendedSizeUsd)
    : calcSellSlippage(book.bids, intendedSizeUsd)
  if (slippage > 1.5) return null // eats the edge

  return {
    fire: true,
    message: `${flowSignal.imbalanceZScore > 0 ? 'Buy' : 'Sell'} pressure, z=${flowSignal.imbalanceZScore.toFixed(1)}, historical hit rate at this level: ${(historicalHitRate * 100).toFixed(0)}%`,
  }
}
