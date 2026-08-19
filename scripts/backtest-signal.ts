import { polymarketAPI } from '../src/polymarket-api'
import { bucketTradesByVolume, suggestBucketSize } from '../src/volume-bucketed-flow'
import { CLOBPrice } from '../src/types'

function findPriceAt(priceHistory: CLOBPrice[], targetMs: number): number | null {
  if (priceHistory.length === 0) return null
  let closest = priceHistory[0]
  let minDiff = Math.abs(priceHistory[0].timestamp - targetMs)

  for (const p of priceHistory) {
    const diff = Math.abs(p.timestamp - targetMs)
    if (diff < minDiff) {
      minDiff = diff
      closest = p
    }
  }

  // If closest timestamp is more than 1 hour away from target, count as missing
  if (minDiff > 3600 * 1000) return null
  return closest.price
}

function calculateCorrelation(x: number[], y: number[]): number {
  if (x.length !== y.length || x.length === 0) return 0
  const n = x.length
  const meanX = x.reduce((a, b) => a + b, 0) / n
  const meanY = y.reduce((a, b) => a + b, 0) / n

  let num = 0
  let denX = 0
  let denY = 0

  for (let i = 0; i < n; i++) {
    const dx = x[i] - meanX
    const dy = y[i] - meanY
    num += dx * dy
    denX += dx * dx
    denY += dy * dy
  }

  if (denX === 0 || denY === 0) return 0
  return num / Math.sqrt(denX * denY)
}

function calculateHitRate(results: { imbalance: number; forwardReturn: number }[]): number {
  if (results.length === 0) return 0
  let hits = 0
  for (const r of results) {
    if ((r.imbalance > 0 && r.forwardReturn > 0) || (r.imbalance < 0 && r.forwardReturn < 0)) {
      hits++
    }
  }
  return hits / results.length
}

export async function backtestImbalanceSignal(conditionId: string, tokenId: string) {
  console.log(`[Backtest] Starting signal evaluation for conditionId=${conditionId}, tokenId=${tokenId}...`)
  
  const trades = await polymarketAPI.getTradesForMarket(conditionId, 5000)
  if (trades.length === 0) {
    console.warn(`[Backtest] No trades found for market ${conditionId}`)
    return
  }

  const priceHistory = await polymarketAPI.getPriceHistory({ tokenId, interval: '1w', fidelity: 1 })
  if (priceHistory.length === 0) {
    console.warn(`[Backtest] No price history found for tokenId ${tokenId}`)
    return
  }

  const bucketSize = suggestBucketSize(trades)
  const buckets = bucketTradesByVolume(trades, bucketSize)
  console.log(`[Backtest] Created ${buckets.length} volume buckets (size ~$${bucketSize.toFixed(0)} USD)`)

  // split chronologically — NEVER shuffle, this is time series
  const splitIdx = Math.floor(buckets.length * 0.7)
  const test = buckets.slice(splitIdx)

  for (const horizonSec of [30, 120, 600]) {
    const results: { imbalance: number; forwardReturn: number }[] = []
    
    for (const bucket of test) {
      const futurePrice = findPriceAt(priceHistory, bucket.endTime + horizonSec * 1000)
      const currentPrice = findPriceAt(priceHistory, bucket.endTime)
      
      if (futurePrice !== null && currentPrice !== null && currentPrice > 0) {
        const forwardReturn = (futurePrice - currentPrice) / currentPrice
        results.push({ imbalance: bucket.imbalance, forwardReturn })
      }
    }

    const imbalances = results.map(r => r.imbalance)
    const returns = results.map(r => r.forwardReturn)
    const corr = calculateCorrelation(imbalances, returns)
    const hitRate = calculateHitRate(results)

    console.log(`Horizon ${horizonSec}s: Sample Size = ${results.length}, Correlation = ${corr.toFixed(4)}, Hit Rate = ${(hitRate * 100).toFixed(1)}%`)
  }
}

// Runnable CLI when executed directly
if (require.main === module) {
  const sampleConditionId = process.argv[2] || '0x0000000000000000000000000000000000000000000000000000000000000000'
  const sampleTokenId = process.argv[3] || '0'
  backtestImbalanceSignal(sampleConditionId, sampleTokenId).catch(console.error)
}
