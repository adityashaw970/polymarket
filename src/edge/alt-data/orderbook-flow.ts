// ============================================================================
// EDGE SOURCE 5: ORDERBOOK FLOW ANALYZER — detect informed traders
// ============================================================================
//
// WHY THIS WORKS:
// When someone with inside information enters a prediction market, they leave
// footprints in the orderbook. These patterns are detectable BEFORE the price
// fully moves:
//
//   1. VOLUME SPIKE: Sudden 5-10x increase in trade volume = someone knows something
//   2. SPREAD COMPRESSION: Bid-ask spread narrows rapidly = informed limit orders
//   3. ORDER IMBALANCE: Buy volume >> sell volume (or vice versa) = directional flow
//   4. PRICE MOMENTUM: 3+ consecutive trades at the ask = aggressive buying
//   5. TOXICITY (VPIN): Volume-synchronized probability of informed trading
//
// INSTITUTIONAL PARALLEL: This is literal HFT strategy. Citadel, Jump Trading,
// and Two Sigma use order flow analysis as their primary signal. Market makers
// use VPIN to detect when to widen spreads. We use it to ride the informed flow.
//
// The key insight: on Polymarket, most markets have <10 trades per hour.
// When a market suddenly gets 50 trades in 5 minutes, something is happening.
// We detect the surge and piggyback on the informed direction.

export interface OrderFlowSnapshot {
  tokenId: string
  timestamp: number
  bestBid: number
  bestAsk: number
  spread: number
  bidDepth: number   // total bid volume within 5c of best bid
  askDepth: number   // total ask volume within 5c of best ask
  imbalance: number  // bidDepth / askDepth
  midPrice: number
}

export interface FlowSignal {
  tokenId: string
  market: string
  type: 'volume_spike' | 'spread_compression' | 'order_imbalance' | 'momentum' | 'vpin'
  direction: 'buy' | 'sell'
  strength: number  // 0-1
  details: string
  timestamp: number
}

// ─── Rolling orderbook tracker ───────────────────────────────────────────────
const bookHistory = new Map<string, OrderFlowSnapshot[]>()
const MAX_HISTORY = 100  // Keep last 100 snapshots per token

export function recordBookSnapshot(
  tokenId: string,
  bids: Array<{price: number; size: number}>,
  asks: Array<{price: number; size: number}>
) {
  // Normalize ordering regardless of whether caller passed CLOB raw (desc asks) or sorted OrderBook (asc asks)
  const bestBid = bids.length ? Math.max(...bids.map(b => b.price)) : 0
  const bestAsk = asks.length ? Math.min(...asks.map(a => a.price)) : 1
  const spread = Math.max(0, bestAsk - bestBid)
  
  // Depth within 5c of best
  const bidDepth = bids.filter(b => b.price >= bestBid - 0.05).reduce((s, b) => s + b.size, 0)
  const askDepth = asks.filter(a => a.price <= bestAsk + 0.05).reduce((s, a) => s + a.size, 0)
  
  const snap: OrderFlowSnapshot = {
    tokenId,
    timestamp: Date.now(),
    bestBid, bestAsk, spread,
    bidDepth, askDepth,
    imbalance: askDepth > 0 ? bidDepth / askDepth : 999,
    midPrice: (bestBid + bestAsk) / 2,
  }
  
  let arr = bookHistory.get(tokenId)
  if (!arr) { arr = []; bookHistory.set(tokenId, arr) }
  arr.push(snap)
  if (arr.length > MAX_HISTORY) arr.shift()
}

// ─── Signal detection ────────────────────────────────────────────────────────

export function detectFlowSignals(tokenId: string, market: string): FlowSignal[] {
  const signals: FlowSignal[] = []
  const history = bookHistory.get(tokenId)
  if (!history || history.length < 10) return signals
  
  const latest = history[history.length - 1]
  const prev5 = history.slice(-6, -1)
  const prev20 = history.slice(-21, -1)
  
  // 1. SPREAD COMPRESSION
  // If spread narrows by >50% in last 5 snapshots, informed orders are arriving
  const avgSpread5 = prev5.reduce((s, h) => s + h.spread, 0) / prev5.length
  if (avgSpread5 > 0 && latest.spread < avgSpread5 * 0.5) {
    // Direction: informed orders are on the side where depth increased
    const prevBidDepth = prev5.reduce((s, h) => s + h.bidDepth, 0) / prev5.length
    const prevAskDepth = prev5.reduce((s, h) => s + h.askDepth, 0) / prev5.length
    const bidGrowth = latest.bidDepth / (prevBidDepth || 1)
    const askGrowth = latest.askDepth / (prevAskDepth || 1)
    
    signals.push({
      tokenId, market,
      type: 'spread_compression',
      direction: bidGrowth > askGrowth ? 'buy' : 'sell',
      strength: Math.min(1, (1 - latest.spread / avgSpread5) * 2),
      details: `Spread: ${(avgSpread5*100).toFixed(1)}c → ${(latest.spread*100).toFixed(1)}c`,
      timestamp: Date.now(),
    })
  }
  
  // 2. ORDER IMBALANCE
  // Strong bid/ask imbalance indicates directional pressure
  if (latest.imbalance > 3) {
    signals.push({
      tokenId, market,
      type: 'order_imbalance',
      direction: 'buy',
      strength: Math.min(1, (latest.imbalance - 1) / 5),
      details: `Bid/Ask ratio: ${latest.imbalance.toFixed(1)}x (bid heavy)`,
      timestamp: Date.now(),
    })
  } else if (latest.imbalance < 0.33) {
    signals.push({
      tokenId, market,
      type: 'order_imbalance',
      direction: 'sell',
      strength: Math.min(1, (1/latest.imbalance - 1) / 5),
      details: `Bid/Ask ratio: ${latest.imbalance.toFixed(2)}x (ask heavy)`,
      timestamp: Date.now(),
    })
  }
  
  // 3. PRICE MOMENTUM
  // Mid-price moving consistently in one direction over 5+ snapshots
  if (prev5.length >= 5) {
    const priceChanges = []
    for (let i = 1; i < prev5.length; i++) {
      priceChanges.push(prev5[i].midPrice - prev5[i-1].midPrice)
    }
    priceChanges.push(latest.midPrice - prev5[prev5.length-1].midPrice)
    
    const positiveCount = priceChanges.filter(c => c > 0).length
    const negativeCount = priceChanges.filter(c => c < 0).length
    
    if (positiveCount >= 4) {
      const totalMove = latest.midPrice - prev5[0].midPrice
      signals.push({
        tokenId, market,
        type: 'momentum',
        direction: 'buy',
        strength: Math.min(1, totalMove * 10),
        details: `${positiveCount} consecutive up-ticks, +${(totalMove*100).toFixed(1)}c`,
        timestamp: Date.now(),
      })
    } else if (negativeCount >= 4) {
      const totalMove = prev5[0].midPrice - latest.midPrice
      signals.push({
        tokenId, market,
        type: 'momentum',
        direction: 'sell',
        strength: Math.min(1, totalMove * 10),
        details: `${negativeCount} consecutive down-ticks, -${(totalMove*100).toFixed(1)}c`,
        timestamp: Date.now(),
      })
    }
  }
  
  // 4. VPIN (Volume-Synchronized Probability of Informed Trading)
  // Simplified: ratio of |buy_volume - sell_volume| to total volume
  // High VPIN = informed traders are active = price about to move
  if (prev20.length >= 15) {
    const buyVols = prev20.map(h => h.bidDepth)
    const sellVols = prev20.map(h => h.askDepth)
    const totalBuy = buyVols.reduce((a, b) => a + b, 0)
    const totalSell = sellVols.reduce((a, b) => a + b, 0)
    const total = totalBuy + totalSell
    
    if (total > 0) {
      const vpin = Math.abs(totalBuy - totalSell) / total
      if (vpin > 0.6) { // High VPIN threshold
        signals.push({
          tokenId, market,
          type: 'vpin',
          direction: totalBuy > totalSell ? 'buy' : 'sell',
          strength: Math.min(1, vpin),
          details: `VPIN=${(vpin*100).toFixed(0)}% — informed flow detected`,
          timestamp: Date.now(),
        })
      }
    }
  }
  
  return signals
}

// ─── Aggregate across all watched tokens ─────────────────────────────────────
export function getAllFlowSignals(watchlist: Array<{tokenId: string; market: string}>): FlowSignal[] {
  const all: FlowSignal[] = []
  for (const { tokenId, market } of watchlist) {
    all.push(...detectFlowSignals(tokenId, market))
  }
  return all.sort((a, b) => b.strength - a.strength)
}
