// Check the status of open positions from bot trade logs
import { readFileSync, readdirSync } from 'node:fs'

const GAMMA = 'https://gamma-api.polymarket.com'

async function getJson(url: string) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`)
  return r.json()
}

async function main() {
  // Load all trade logs
  const files = readdirSync('data/bot').filter(f => f.startsWith('trades-') && f.endsWith('.jsonl'))
  const trades: any[] = []
  for (const f of files) {
    const lines = readFileSync(`data/bot/${f}`, 'utf8').trim().split('\n')
    for (const l of lines) trades.push(JSON.parse(l))
  }

  const opens = trades.filter(t => t.type === 'trade')
  const closes = trades.filter(t => t.type === 'close')
  const closedIds = new Set(closes.map(c => c.id))
  const stillOpen = opens.filter(t => !closedIds.has(t.id))

  console.log(`Total trades: ${opens.length}, Closed: ${closes.length}, Still open: ${stillOpen.length}\n`)

  for (const t of stillOpen) {
    console.log(`--- ${t.strategy}: ${t.market.slice(0, 70)} ---`)
    console.log(`  Entry: @${t.price} $${t.notional.toFixed(2)} edge=${t.edgeCents.toFixed(1)}c`)
    console.log(`  EndTime: ${t.endTime ? new Date(t.endTime).toISOString() : 'N/A'}`)
    const hoursToEnd = t.endTime ? (t.endTime - Date.now()) / 3600_000 : NaN
    console.log(`  Hours to end: ${hoursToEnd.toFixed(1)} (${hoursToEnd < 0 ? 'PAST' : 'future'})`)

    if (t.strategy === 'updown') {
      // Check BTC price at the window
      try {
        const klines = await getJson(`https://api.binance.com/api/v3/klines?symbol=${t.market.includes('btc') ? 'BTCUSDT' : t.market.includes('eth') ? 'ETHUSDT' : t.market.includes('sol') ? 'SOLUSDT' : 'XRPUSDT'}&interval=1m&startTime=${t.endTime - (t.market.includes('5m') ? 300000 : 900000)}&endTime=${t.endTime}&limit=20`)
        const closes = klines.map((k: any[]) => Number(k[4]))
        const avg = closes.reduce((a: number, b: number) => a + b, 0) / closes.length
        const isUp = t.market.includes('Up')
        const won = isUp ? avg > t.strike : avg <= t.strike
        console.log(`  TWAP: ${avg.toFixed(2)}, Strike: ${t.strike}, Side: ${isUp ? 'Up' : 'Down'}`)
        console.log(`  RESULT: ${won ? '✅ WIN' : '❌ LOSS'} → PnL: $${won ? ((1 - t.price) * (t.notional / t.price)).toFixed(4) : (-t.notional).toFixed(4)}`)
      } catch (e: any) {
        console.log(`  Error checking klines: ${e.message}`)
      }
    }

    if (t.strategy === 'endgame') {
      // Check via Gamma
      try {
        const markets = await getJson(`${GAMMA}/markets?slug_contains=${encodeURIComponent(t.market.slice(0, 30))}&limit=5`)
        const m = markets?.[0]
        if (m) {
          console.log(`  Gamma: closed=${m.closed} active=${m.active} outcomePrices=${m.outcomePrices}`)
          if (m.closed) {
            const prices = JSON.parse(m.outcomePrices)
            const toks = JSON.parse(m.clobTokenIds)
            console.log(`  Resolution: prices=${prices}, outcomes=${JSON.parse(m.outcomes)}`)
          }
        }
      } catch (e: any) {
        console.log(`  Gamma lookup error: ${e.message}`)
      }
    }
  }

  // Also check BTC price
  try {
    const ticker = await getJson('https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT')
    console.log(`\nCurrent BTC: $${ticker.price}`)
  } catch {}
  
  // Check ETH, SOL
  try {
    const eth = await getJson('https://api.binance.com/api/v3/ticker/price?symbol=ETHUSDT')
    const sol = await getJson('https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT')
    console.log(`Current ETH: $${eth.price}`)
    console.log(`Current SOL: $${sol.price}`)
  } catch {}
}

main().catch(e => console.error(e))
