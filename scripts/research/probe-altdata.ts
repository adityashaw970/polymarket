// ============================================================================
// ALT-DATA EDGE PROBE — test all 5 alternative data sources against live Polymarket
// ============================================================================
// Run this to measure real edges before deploying to the bot.
// It polls all data sources and checks for matches with live Polymarket markets.

import { getESPNScores, detectScoreChanges, matchGameToMarket, estimateWinProbAfterGoal } from '../../src/edge/alt-data/sports-feed.ts'
import { getBookmakerOdds, findCrossVenueEdges } from '../../src/edge/alt-data/cross-venue.ts'
import { checkBTCWhaleTransfers, aggregateWhaleSignals, recordTrade, detectLargeTrades } from '../../src/edge/alt-data/whale-tracker.ts'
import { checkEarthquakes, checkWeatherAlerts, scanRSSFeeds, checkCryptoMomentum, matchNewsToMarkets } from '../../src/edge/alt-data/news-velocity.ts'
import { recordBookSnapshot, detectFlowSignals } from '../../src/edge/alt-data/orderbook-flow.ts'
import { mkdirSync, appendFileSync } from 'node:fs'
import WebSocket from 'ws'

const GAMMA = 'https://gamma-api.polymarket.com'
const CLOB = 'https://clob.polymarket.com'

mkdirSync('data/research', { recursive: true })
const LOG = `data/research/altdata-${Date.now()}.jsonl`
const log = (o: object) => {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...o })
  appendFileSync(LOG, line + '\n')
  console.log(line)
}

async function getJson(url: string) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return r.json()
}

// ─── Fetch active Polymarket markets ─────────────────────────────────────────
async function getActiveMarkets() {
  const markets = await getJson(`${GAMMA}/markets?active=true&closed=false&limit=200&order=volume24hr&ascending=false`)
  return markets ?? []
}

async function getSportsMarkets() {
  const markets = await getJson(`${GAMMA}/markets?active=true&closed=false&limit=200&tag=sports&order=volume24hr&ascending=false`)
  return markets ?? []
}

// ─── Main probe loop ─────────────────────────────────────────────────────────
let cycle = 0

console.log('═'.repeat(70))
console.log('  ALTERNATIVE DATA EDGE PROBE')
console.log(`  Sources: ESPN Sports | Cross-Venue Odds | Whale Tracker | News Velocity | Orderbook Flow`)
console.log(`  Log: ${LOG}`)
console.log('═'.repeat(70))

// Start Binance WebSocket for whale detection
const streams = ['btcusdt@aggTrade', 'ethusdt@aggTrade', 'solusdt@aggTrade'].join('/')
const ws = new WebSocket(`wss://stream.binance.com:9443/stream?streams=${streams}`, { family: 4 } as any)
ws.on('message', (buf) => {
  const m = JSON.parse(String(buf))
  const sym = m?.data?.s?.toLowerCase()
  const p = Number(m?.data?.p)
  const q = Number(m?.data?.q)
  const isBuyer = !m?.data?.m  // m=true means buyer is maker
  if (sym && p && q) {
    recordTrade(sym, p, q, m.data.m, Number(m.data.T))
  }
})
ws.on('error', () => {})

async function probeOnce() {
  cycle++
  console.log(`\n${'─'.repeat(50)} cycle ${cycle} ${'─'.repeat(10)}`)
  
  const markets = await getActiveMarkets().catch(() => [])
  const sportsMarkets = await getSportsMarkets().catch(() => [])
  
  // ═══ 1. LIVE SPORTS SCORES ═══
  try {
    const scores = await getESPNScores()
    const liveGames = scores.filter(s => s.status === 'live')
    const changes = detectScoreChanges(scores)
    
    console.log(`  [sports] ${scores.length} games tracked, ${liveGames.length} live, ${changes.length} score changes`)
    
    for (const change of changes) {
      log({
        type: 'score_change',
        source: 'ESPN',
        game: `${change.game.homeTeam} vs ${change.game.awayTeam}`,
        score: change.newScore,
        scorer: change.scoringTeam,
        minute: change.game.minute,
      })
      
      // Try to match to Polymarket
      const match = matchGameToMarket(change.game, sportsMarkets)
      if (match) {
        const winProb = estimateWinProbAfterGoal(
          change.game.homeScore, change.game.awayScore,
          change.game.minute ?? 45, 90,
          change.scoringTeam === 'home'
        )
        const homeIdx = match.outcomes.findIndex(o => /yes/i.test(o))
        const pmPrice = homeIdx >= 0 ? match.currentPrices[homeIdx] : match.currentPrices[0]
        const edge = winProb - pmPrice
        
        log({
          type: 'sports_edge',
          game: `${change.game.homeTeam} vs ${change.game.awayTeam}`,
          polymarket: match.polymarketQuestion,
          trueProb: +winProb.toFixed(3),
          pmPrice: +pmPrice.toFixed(3),
          edgeCents: +(edge * 100).toFixed(1),
          actionable: edge > 0.03,
        })
        
        if (edge > 0.03) {
          console.log(`  🎯 SPORTS EDGE: ${match.polymarketQuestion} — true=${(winProb*100).toFixed(0)}% pm=${(pmPrice*100).toFixed(0)}c EDGE=${(edge*100).toFixed(1)}c`)
        }
      }
    }
  } catch (e: any) {
    console.error(`  [sports] error: ${e.message}`)
  }
  
  // ═══ 2. CROSS-VENUE ODDS ═══
  try {
    const odds = await getBookmakerOdds()
    const crossEdges = findCrossVenueEdges(odds, sportsMarkets)
    
    console.log(`  [cross-venue] ${odds.length} bookmaker prices, ${crossEdges.length} edges found`)
    
    for (const edge of crossEdges.slice(0, 5)) {
      log({
        type: 'cross_venue_edge',
        market: edge.polymarketQuestion,
        pmPrice: edge.polymarketPrice,
        bookmakerProb: +edge.bookmakerImpliedProb.toFixed(3),
        source: edge.bookmakerSource,
        edgeCents: edge.edgeCents,
      })
      
      if (edge.edgeCents > 3) {
        console.log(`  🎯 CROSS-VENUE: ${edge.polymarketQuestion} — bookie=${(edge.bookmakerImpliedProb*100).toFixed(0)}% pm=${(edge.polymarketPrice*100).toFixed(0)}c EDGE=${edge.edgeCents}c (${edge.bookmakerSource})`)
      }
    }
  } catch (e: any) {
    console.error(`  [cross-venue] error: ${e.message}`)
  }
  
  // ═══ 3. WHALE TRACKER ═══
  try {
    const btcWhales = await checkBTCWhaleTransfers(50) // 50 BTC minimum
    const signals = aggregateWhaleSignals(btcWhales)
    
    // Also check Binance large trades
    for (const sym of ['btcusdt', 'ethusdt', 'solusdt']) {
      const largeTrade = detectLargeTrades(sym, 30, 100_000) // $100k in 30 seconds
      if (largeTrade) {
        log({
          type: 'large_trade',
          symbol: sym,
          side: largeTrade.side,
          totalUsd: +largeTrade.totalUsd.toFixed(0),
          trades: largeTrade.tradeCount,
        })
        console.log(`  🐋 LARGE TRADE: ${sym.toUpperCase()} ${largeTrade.side.toUpperCase()} $${(largeTrade.totalUsd/1000).toFixed(0)}k (${largeTrade.tradeCount} trades in ${largeTrade.windowSec}s)`)
      }
    }
    
    console.log(`  [whales] ${btcWhales.length} BTC transfers detected, ${signals.length} aggregate signals`)
    
    for (const signal of signals) {
      log({
        type: 'whale_signal',
        asset: signal.asset,
        direction: signal.direction,
        strength: +signal.strength.toFixed(2),
        reason: signal.reason,
      })
      console.log(`  🐋 WHALE: ${signal.reason} → signal=${signal.direction.toUpperCase()} strength=${(signal.strength*100).toFixed(0)}%`)
    }
  } catch (e: any) {
    console.error(`  [whales] error: ${e.message}`)
  }
  
  // ═══ 4. NEWS VELOCITY ═══
  try {
    const [earthquakes, weather, rss, cryptoMomentum] = await Promise.all([
      checkEarthquakes(4.5),
      checkWeatherAlerts(),
      scanRSSFeeds(),
      checkCryptoMomentum(),
    ])
    
    const allNews = [...earthquakes, ...weather, ...rss, ...cryptoMomentum]
    const newsSignals = matchNewsToMarkets(allNews, markets)
    
    console.log(`  [news] ${allNews.length} events (${earthquakes.length} quakes, ${weather.length} weather, ${rss.length} articles, ${cryptoMomentum.length} crypto)`)
    
    for (const sig of newsSignals.slice(0, 5)) {
      log({
        type: 'news_signal',
        headline: sig.event.headline,
        market: sig.matchedMarket,
        direction: sig.direction,
        confidence: +sig.confidence.toFixed(2),
        edgeCents: sig.estimatedEdgeCents,
      })
      console.log(`  📰 NEWS: "${sig.event.headline.slice(0,50)}" → ${sig.matchedMarket.slice(0,40)} EDGE~${sig.estimatedEdgeCents}c`)
    }
    
    // Log breaking news separately
    for (const event of allNews.filter(e => e.severity === 'critical' || e.severity === 'high')) {
      log({ type: 'breaking_news', headline: event.headline, source: event.source, severity: event.severity })
      console.log(`  ⚡ BREAKING: [${event.source}] ${event.headline.slice(0, 70)}`)
    }
  } catch (e: any) {
    console.error(`  [news] error: ${e.message}`)
  }
  
  // ═══ 5. ORDERBOOK FLOW ═══
  try {
    // Track orderbooks for top-volume markets
    const topMarkets = markets.slice(0, 20)
    let flowSignalCount = 0
    
    for (const m of topMarkets) {
      const toks = typeof m.clobTokenIds === 'string' ? JSON.parse(m.clobTokenIds) : m.clobTokenIds
      if (!toks?.length) continue
      
      const books = await getJson(`${CLOB}/books`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(toks.map((t: string) => ({ token_id: t }))),
      } as any).catch(() => [])
      
      for (const bk of (books ?? [])) {
        const bids = (bk.bids ?? []).map((l: any) => ({ price: Number(l.price), size: Number(l.size) }))
        const asks = (bk.asks ?? []).map((l: any) => ({ price: Number(l.price), size: Number(l.size) }))
        recordBookSnapshot(String(bk.asset_id), bids, asks)
        
        const signals = detectFlowSignals(String(bk.asset_id), m.question ?? m.slug)
        for (const sig of signals) {
          flowSignalCount++
          if (sig.strength > 0.5) {
            log({
              type: 'flow_signal',
              market: sig.market.slice(0, 60),
              signalType: sig.type,
              direction: sig.direction,
              strength: +sig.strength.toFixed(2),
              details: sig.details,
            })
            console.log(`  📊 FLOW: [${sig.type}] ${sig.market.slice(0,40)} → ${sig.direction.toUpperCase()} strength=${(sig.strength*100).toFixed(0)}% ${sig.details}`)
          }
        }
      }
    }
    
    console.log(`  [flow] ${flowSignalCount} flow signals from ${topMarkets.length} markets`)
  } catch (e: any) {
    console.error(`  [flow] error: ${e.message}`)
  }
}

// Run probe every 15 seconds
const intervalMs = 15_000
console.log(`\nProbing every ${intervalMs/1000}s... Press Ctrl+C to stop.\n`)

await probeOnce()
setInterval(probeOnce, intervalMs)

// Keep running
await new Promise(() => {})
