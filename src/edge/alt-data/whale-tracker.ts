// ============================================================================
// EDGE SOURCE 3: ON-CHAIN WHALE TRACKER — predict crypto moves before they happen
// ============================================================================
//
// WHY THIS WORKS:
// When a whale moves $50M of BTC to an exchange, it's a leading indicator of a
// sell-off (they're depositing to sell). When they withdraw from exchange, it's
// bullish (moving to cold storage = hodling). These signals precede price moves
// by 1-30 minutes.
//
// For Polymarket's crypto Up/Down markets (5m/15m), even a 1-minute head start
// on a whale-induced price move is enormously valuable. If we detect a whale
// deposit → expect price drop → buy DOWN at current cheap ask → collect when
// price drops and market resolves DOWN.
//
// INSTITUTIONAL PARALLEL: Firms like Chainalysis, Nansen, and Arkham sell
// on-chain analytics to hedge funds for $100k+/year. We use free public APIs.
//
// DATA SOURCES:
//   - Blockchain.com API (free, BTC mempool and large txs)
//   - Etherscan API (free tier, ETH large transfers)
//   - Whale Alert API (free tier, real-time large transfers)
//   - Binance order flow (via WebSocket trade stream)

export interface WhaleTransfer {
  chain: 'btc' | 'eth' | 'sol'
  fromType: 'exchange' | 'wallet' | 'unknown'
  toType: 'exchange' | 'wallet' | 'unknown'
  amountUsd: number
  txHash: string
  timestamp: number
  signal: 'bearish' | 'bullish' | 'neutral'
  confidence: number
}

export interface WhaleSignal {
  asset: string
  direction: 'up' | 'down'
  strength: number  // 0-1
  reason: string
  transfers: WhaleTransfer[]
  timestamp: number
}

// Known exchange addresses (top exchanges by volume)
// In production, use a full database. These are examples.
const KNOWN_EXCHANGES: Record<string, string[]> = {
  btc: [
    // Binance hot wallets (examples)
    '34xp4vRoCGJym3xR7yCVPFHoCNxv4Twseo',
    '3LYJfcfHPXYJreMsASk2jkn69LWEYKzexb',
    'bc1qm34lsc65zpw79lxes69zkqmk6ee3ewf0j77s3h',
  ],
  eth: [
    // Binance
    '0x28C6c06298d514Db089934071355E5743bf21d60',
    '0x21a31Ee1afC51d94C2eFcCAa2092aD1028285549',
    // Coinbase
    '0x71660c4005BA85c37ccec55d0C4493E66Fe775d3',
    // Kraken
    '0x2910543Af39abA0Cd09dBb2D50200b3E800A63D2',
  ],
}

// ─── Blockchain.com API (BTC mempool monitoring) ──────────────────────────────
async function fetchJson(url: string, timeoutMs = 10000): Promise<any> {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return r.json()
}

export async function checkBTCWhaleTransfers(minAmountBTC = 100): Promise<WhaleTransfer[]> {
  const transfers: WhaleTransfer[] = []
  
  try {
    // Get latest unconfirmed transactions
    const data = await fetchJson('https://blockchain.info/unconfirmed-transactions?format=json')
    const txs = data?.txs ?? []
    
    for (const tx of txs) {
      // Calculate total output value
      const totalBTC = (tx.out ?? []).reduce((s: number, o: any) => s + (o.value ?? 0), 0) / 1e8
      if (totalBTC < minAmountBTC) continue
      
      // Check if going to/from known exchanges
      const inputAddrs = (tx.inputs ?? []).map((i: any) => i.prev_out?.addr).filter(Boolean)
      const outputAddrs = (tx.out ?? []).map((o: any) => o.addr).filter(Boolean)
      
      const fromExchange = inputAddrs.some((a: string) => KNOWN_EXCHANGES.btc.includes(a))
      const toExchange = outputAddrs.some((a: string) => KNOWN_EXCHANGES.btc.includes(a))
      
      let signal: WhaleTransfer['signal'] = 'neutral'
      let confidence = 0.5
      
      if (toExchange && !fromExchange) {
        signal = 'bearish'  // Moving to exchange = likely selling
        confidence = 0.7
      } else if (fromExchange && !toExchange) {
        signal = 'bullish'  // Withdrawing from exchange = hodling
        confidence = 0.65
      }
      
      // Get BTC price for USD conversion
      const btcPrice = 59000 // approximation, should use live price
      
      transfers.push({
        chain: 'btc',
        fromType: fromExchange ? 'exchange' : 'wallet',
        toType: toExchange ? 'exchange' : 'wallet',
        amountUsd: totalBTC * btcPrice,
        txHash: tx.hash,
        timestamp: (tx.time ?? Math.floor(Date.now() / 1000)) * 1000,
        signal,
        confidence,
      })
    }
  } catch {}
  
  return transfers
}

// ─── Etherscan API (ETH large transfers) ──────────────────────────────────────
const ETHERSCAN_KEY = process.env.ETHERSCAN_API_KEY || ''

export async function checkETHWhaleTransfers(minAmountETH = 500): Promise<WhaleTransfer[]> {
  const transfers: WhaleTransfer[] = []
  
  if (!ETHERSCAN_KEY) return transfers
  
  try {
    // Get latest blocks and check large transfers
    const data = await fetchJson(
      `https://api.etherscan.io/api?module=proxy&action=eth_blockNumber&apikey=${ETHERSCAN_KEY}`
    )
    const blockNum = parseInt(data.result, 16)
    
    // Get transactions from latest block
    const block = await fetchJson(
      `https://api.etherscan.io/api?module=proxy&action=eth_getBlockByNumber&tag=0x${blockNum.toString(16)}&boolean=true&apikey=${ETHERSCAN_KEY}`
    )
    
    for (const tx of (block.result?.transactions ?? [])) {
      const valueWei = BigInt(tx.value || '0')
      const valueETH = Number(valueWei) / 1e18
      if (valueETH < minAmountETH) continue
      
      const from = tx.from?.toLowerCase()
      const to = tx.to?.toLowerCase()
      
      const fromExchange = KNOWN_EXCHANGES.eth.some(a => a.toLowerCase() === from)
      const toExchange = KNOWN_EXCHANGES.eth.some(a => a.toLowerCase() === to)
      
      let signal: WhaleTransfer['signal'] = 'neutral'
      if (toExchange && !fromExchange) signal = 'bearish'
      else if (fromExchange && !toExchange) signal = 'bullish'
      
      const ethPrice = 1660
      
      transfers.push({
        chain: 'eth',
        fromType: fromExchange ? 'exchange' : 'wallet',
        toType: toExchange ? 'exchange' : 'wallet',
        amountUsd: valueETH * ethPrice,
        txHash: tx.hash,
        timestamp: Date.now(),
        signal,
        confidence: 0.6,
      })
    }
  } catch {}
  
  return transfers
}

// ─── Aggregate whale signals ─────────────────────────────────────────────────
// Combine multiple whale transfers into a single directional signal
export function aggregateWhaleSignals(transfers: WhaleTransfer[], windowMs = 300_000): WhaleSignal[] {
  const signals: WhaleSignal[] = []
  const now = Date.now()
  const recent = transfers.filter(t => now - t.timestamp < windowMs)
  
  // Group by chain
  const byChain = new Map<string, WhaleTransfer[]>()
  for (const t of recent) {
    const arr = byChain.get(t.chain) ?? []
    arr.push(t)
    byChain.set(t.chain, arr)
  }
  
  for (const [chain, txs] of byChain) {
    const bearishUsd = txs.filter(t => t.signal === 'bearish').reduce((s, t) => s + t.amountUsd, 0)
    const bullishUsd = txs.filter(t => t.signal === 'bullish').reduce((s, t) => s + t.amountUsd, 0)
    const totalUsd = bearishUsd + bullishUsd
    
    if (totalUsd < 1_000_000) continue // Need at least $1M in flow to matter
    
    const netFlow = bullishUsd - bearishUsd
    const direction = netFlow > 0 ? 'up' as const : 'down' as const
    const strength = Math.min(1, Math.abs(netFlow) / 50_000_000) // Normalize: $50M = max strength
    
    if (strength < 0.1) continue // Too weak
    
    const asset = chain === 'btc' ? 'btcusdt' : chain === 'eth' ? 'ethusdt' : 'solusdt'
    
    signals.push({
      asset,
      direction,
      strength,
      reason: `${direction === 'up' ? 'Net withdrawal' : 'Net deposit'} of $${(Math.abs(netFlow)/1e6).toFixed(1)}M on ${chain.toUpperCase()} (${txs.length} txs)`,
      transfers: txs,
      timestamp: now,
    })
  }
  
  return signals
}

// ─── Binance large trade detection ──────────────────────────────────────────
// Even without on-chain data, we can detect whale activity from the trade stream
export interface LargeTradeSignal {
  symbol: string
  side: 'buy' | 'sell'
  totalUsd: number
  tradeCount: number
  avgPrice: number
  windowSec: number
  timestamp: number
}

const recentTrades = new Map<string, Array<{ price: number; qty: number; isBuyerMaker: boolean; time: number }>>()

export function recordTrade(symbol: string, price: number, qty: number, isBuyerMaker: boolean, time: number) {
  let arr = recentTrades.get(symbol)
  if (!arr) { arr = []; recentTrades.set(symbol, arr) }
  arr.push({ price, qty, isBuyerMaker, time })
  // Keep last 5 minutes
  const cutoff = time - 300_000
  while (arr.length > 0 && arr[0].time < cutoff) arr.shift()
}

export function detectLargeTrades(symbol: string, windowSec = 30, minUsd = 500_000): LargeTradeSignal | null {
  const arr = recentTrades.get(symbol)
  if (!arr) return null
  
  const now = Date.now()
  const cutoff = now - windowSec * 1000
  const recent = arr.filter(t => t.time >= cutoff)
  
  if (recent.length < 5) return null
  
  // Separate buy and sell volume
  let buyVol = 0, sellVol = 0, buyCount = 0, sellCount = 0
  let totalPrice = 0, totalQty = 0
  
  for (const t of recent) {
    const usd = t.price * t.qty
    if (t.isBuyerMaker) {
      sellVol += usd
      sellCount++
    } else {
      buyVol += usd
      buyCount++
    }
    totalPrice += t.price * t.qty
    totalQty += t.qty
  }
  
  const netFlow = buyVol - sellVol
  const totalVol = buyVol + sellVol
  
  if (totalVol < minUsd) return null
  if (Math.abs(netFlow) < minUsd * 0.3) return null // Need at least 30% imbalance
  
  return {
    symbol,
    side: netFlow > 0 ? 'buy' : 'sell',
    totalUsd: totalVol,
    tradeCount: recent.length,
    avgPrice: totalQty > 0 ? totalPrice / totalQty : 0,
    windowSec,
    timestamp: now,
  }
}
