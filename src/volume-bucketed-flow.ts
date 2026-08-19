import { UserTrade, VolumeBucket } from './types'

export function bucketTradesByVolume(
  trades: UserTrade[],
  bucketNotionalUsd: number
): VolumeBucket[] {
  const sorted = [...trades].sort((a, b) => a.timestamp - b.timestamp)
  const buckets: VolumeBucket[] = []
  let buyAcc = 0, sellAcc = 0, bucketStart = sorted[0]?.timestamp ?? 0

  for (const t of sorted) {
    const notional = t.sharesTraded * t.pricePerShare
    if (t.side === 'BUY') buyAcc += notional
    else sellAcc += notional

    if (buyAcc + sellAcc >= bucketNotionalUsd) {
      buckets.push({
        startTime: bucketStart,
        endTime: t.timestamp,
        buyVolume: buyAcc,
        sellVolume: sellAcc,
        imbalance: (buyAcc - sellAcc) / (buyAcc + sellAcc),
      })
      buyAcc = 0; sellAcc = 0; bucketStart = t.timestamp
    }
  }
  return buckets
}

// Calibrate bucket size per-market instead of a global constant
export function suggestBucketSize(recentTrades: UserTrade[]): number {
  const dailyNotional = recentTrades.reduce((s, t) => s + t.sharesTraded * t.pricePerShare, 0)
  return Math.max(50, dailyNotional / 40) // aim for ~40 buckets/day, floor at $50
}
