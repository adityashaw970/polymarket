import { OrderBook, UserTrade, SweepEvent } from './types'

export function detectSweep(trade: UserTrade, bookBeforeTrade: OrderBook): SweepEvent | null {
  const levels = trade.side === 'BUY' ? bookBeforeTrade.asks : bookBeforeTrade.bids
  if (levels.length === 0) return null

  const bestPrice = levels[0].price
  let remaining = trade.sharesTraded
  let levelsWalked = 0

  for (const level of levels) {
    if (remaining <= 0) break
    remaining -= level.size
    levelsWalked++
  }

  if (levelsWalked <= 1) return null // stayed at best price, not a sweep

  const priceImpactPercent = Math.abs((trade.pricePerShare - bestPrice) / bestPrice) * 100
  return {
    timestamp: trade.timestamp,
    side: trade.side,
    notional: trade.sharesTraded * trade.pricePerShare,
    levelsWalked,
    priceImpactPercent,
  }
}
