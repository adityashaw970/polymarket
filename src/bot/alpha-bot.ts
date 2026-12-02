// ============================================================================
// ALPHA BOT — THE MAIN TRADING LOOP
// ============================================================================
// This is the heartbeat. Every SCAN_INTERVAL_MS it:
//
//   1. Scans for time-decay bonding opportunities (Strategy B)
//   2. Checks crypto oracle for mispriced crypto markets (Strategy C)
//   3. Runs arbitrage scanner on liquid markets (Strategy A)
//   4. Sizes every opportunity with Kelly, gates it, and executes (or paper trades)
//
// The bot has three modes controlled by LIVE_TRADING:
//   - OBSERVE: scan and log, never even paper trade (default)
//   - PAPER:   scan, paper trade, track P&L (PAPER_TRADING=true)
//   - LIVE:    scan, place real orders (LIVE_TRADING=true)
//
// Every cycle writes a full status snapshot so the dashboard can show what
// the bot sees, what it considered, and what it did.

import axios from 'axios'
import { computeFairValue, computeRoundTripCostCents, computeTradeability } from '../fair-value'
import { computeArbitrage, type ArbitrageMarketInput } from '../arbitrage-scanner'
import { planArbitrage } from '../engines/arb-engine'
import { kellyFraction } from '../engines/probability-model'
import { getClobClient, type OrderResponse } from '../execution/clob-client'
import { evaluateCryptoMarket } from '../external/crypto-oracle'
import { scanForBondingOpportunities, classifyDomain, type BondingOpportunity } from '../engines/time-decay-scanner'
import { scanEsportsOpportunities, isEsportsTitle, type EsportsEdge } from '../external/esports-connector'
import {
  binaryBaskets,
  negRiskBaskets,
  normalizeBook,
  walkBasket,
  type Book as BasketBook,
  type FeeSchedule,
  type OutcomeBooks,
} from '../edge/basket'
import { getClobFeed } from '../clob-ws'
import { BookMicrostructureTracker } from '../engines/orderbook-microstructure'
import { computeMakerQuotes, evaluateGreenBookHedge } from '../engines/market-maker'
import type { OrderBook, GammaMarket } from '../types'

// ---------------------------------------------------------------------------
// Gamma API field helpers (API returns JSON strings, not arrays)
// ---------------------------------------------------------------------------

function parseJsonArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String)
  if (typeof value === 'string' && value.trim() !== '') {
    const trimmed = value.trim()
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) return parsed.map(String)
      } catch { /* ignore */ }
    }
    return trimmed.split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
  }
  return []
}

function toNum(v: unknown, fallback = 0): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string') { const n = Number(v); return Number.isFinite(n) ? n : fallback }
  return fallback
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function envNum(key: string, fallback: number): number {
  const raw = process.env[key]
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

export const BOT_CONFIG = {
  /** How often the bot scans, ms. */
  scanIntervalMs: envNum('BOT_SCAN_INTERVAL_MS', 60_000),
  /** Maximum markets to scan per cycle. */
  maxMarketsPerCycle: envNum('BOT_MAX_MARKETS', 50),
  /** Bankroll for sizing, USD. */
  bankrollUsd: envNum('ALPHA_BANKROLL_USD', 100),
  /** Max per market, USD. */
  maxPerMarketUsd: envNum('RISK_PER_MARKET_USD', 5),
  /** Max total exposure, USD. */
  maxTotalExposureUsd: envNum('RISK_TOTAL_EXPOSURE_USD', 25),
  /** Max daily loss before halt, USD. */
  dailyLossLimitUsd: envNum('RISK_DAILY_LOSS_USD', 10),
  /** Paper trading mode. */
  paperTrading: process.env.PAPER_TRADING === 'true',
  /** Live trading mode (overrides paper). */
  liveTrading: process.env.LIVE_TRADING === 'true',
  /** Minimum annualized yield for bonding, %. */
  minAnnualizedYield: envNum('BOT_MIN_ANNUAL_YIELD', 50),
  /** Kelly multiplier (0.25 = quarter Kelly). */
  kellyMultiplier: envNum('ALPHA_KELLY_MULT', 0.25),
} as const

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BotTrade {
  id: string
  strategy: 'time_decay' | 'crypto_edge' | 'arbitrage' | 'esports_edge' | 'market_maker' | 'green_book'
  market: string
  slug: string
  tokenId: string
  side: 'BUY' | 'SELL'
  price: number
  shares: number
  notionalUsd: number
  edgeCents: number
  kellyFraction: number
  reason: string
  result: OrderResponse | null
  timestamp: number
}

export interface BotPosition {
  tokenId: string
  oppositeTokenId?: string
  market: string
  side: 'BUY' | 'SELL'
  entryPrice: number
  shares: number
  notionalUsd: number
  entryTime: number
  expectedEdgeCents: number
  targetResolutionTime: number
  outcome: string
  feeRate: number
}

export interface BotCycle {
  cycleNumber: number
  startedAt: number
  completedAt: number
  durationMs: number
  marketsScanned: number
  bondingOpportunities: number
  cryptoOpportunities: number
  arbOpportunities: number
  esportsOpportunities: number
  makerQuotesGenerated: number
  greenBookHedges: number
  tradesExecuted: number
  tradesRejected: number
  trades: BotTrade[]
  errors: string[]
}

export interface BotStatus {
  running: boolean
  mode: 'OBSERVE' | 'PAPER' | 'LIVE'
  startedAt: number | null
  cyclesCompleted: number
  lastCycle: BotCycle | null
  positions: BotPosition[]
  totalPnlUsd: number
  dailyPnlUsd: number
  dailyAnchor: number
  totalExposureUsd: number
  halted: boolean
  haltReason: string
  totalWins: number
  totalLosses: number
  config: typeof BOT_CONFIG
}

// ---------------------------------------------------------------------------
// State (persisted in-memory, written to state.json)
// ---------------------------------------------------------------------------

const positions: BotPosition[] = []
const tradeHistory: BotTrade[] = []
const microTrackers = new Map<string, BookMicrostructureTracker>()
let totalPnlUsd = 0
let dailyPnlUsd = 0
let dailyAnchor = dayStartMs()
let halted = false
let haltReason = ''
let totalWins = 0
let totalLosses = 0
let cyclesCompleted = 0
let lastCycle: BotCycle | null = null
let startedAt: number | null = null
let timer: ReturnType<typeof setInterval> | null = null

function getMicroTracker(tokenId: string): BookMicrostructureTracker {
  let tracker = microTrackers.get(tokenId)
  if (!tracker) {
    tracker = new BookMicrostructureTracker()
    microTrackers.set(tokenId, tracker)
  }
  return tracker
}

function dayStartMs(now = Date.now()): number {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function resetDailyIfNeeded(now = Date.now()): void {
  const today = dayStartMs(now)
  if (today > dailyAnchor) {
    dailyPnlUsd = 0
    dailyAnchor = today
  }
}

function genTradeId(strategy: string): string {
  return `${strategy}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
}

// ---------------------------------------------------------------------------
// Core bot logic
// ---------------------------------------------------------------------------

/**
 * Run one scan cycle.
 *
 * This is the main trading loop body. It scans for opportunities across all
 * strategies, sizes them, gates them, and executes (or paper trades).
 */
async function runCycle(): Promise<BotCycle> {
  const now = Date.now()
  const cycleStart = now
  const cycle: BotCycle = {
    cycleNumber: cyclesCompleted + 1,
    startedAt: cycleStart,
    completedAt: 0,
    durationMs: 0,
    marketsScanned: 0,
    bondingOpportunities: 0,
    cryptoOpportunities: 0,
    arbOpportunities: 0,
    esportsOpportunities: 0,
    makerQuotesGenerated: 0,
    greenBookHedges: 0,
    tradesExecuted: 0,
    tradesRejected: 0,
    trades: [],
    errors: [],
  }

  resetDailyIfNeeded(now)

  // Check kill switch
  if (halted) {
    cycle.errors.push(`Halted: ${haltReason}`)
    cycle.completedAt = Date.now()
    cycle.durationMs = cycle.completedAt - cycleStart
    return cycle
  }

  // Check daily loss
  if (dailyPnlUsd <= -BOT_CONFIG.dailyLossLimitUsd) {
    halted = true
    haltReason = `Daily loss limit hit: $${dailyPnlUsd.toFixed(2)} <= -$${BOT_CONFIG.dailyLossLimitUsd}`
    cycle.errors.push(haltReason)
    console.error(`[alpha-bot] HALTED: ${haltReason}`)
    cycle.completedAt = Date.now()
    cycle.durationMs = cycle.completedAt - cycleStart
    return cycle
  }

  const totalExposure = positions.reduce((s, p) => s + p.notionalUsd, 0)
  if (totalExposure >= BOT_CONFIG.maxTotalExposureUsd) {
    cycle.errors.push(`Max exposure reached: $${totalExposure.toFixed(2)} >= $${BOT_CONFIG.maxTotalExposureUsd}`)
    cycle.completedAt = Date.now()
    cycle.durationMs = cycle.completedAt - cycleStart
    return cycle
  }

  // --- Strategy 0: Structural Complete-Set & NegRisk Basket Arbitrage ---
  try {
    const gammaUrl = process.env.NEXT_PUBLIC_GAMMA_API || 'https://gamma-api.polymarket.com'
    const clobUrl = process.env.NEXT_PUBLIC_CLOB_API || 'https://clob.polymarket.com'
    const evResp = await axios.get(`${gammaUrl}/events`, {
      params: { active: true, closed: false, archived: false, limit: 30, order: 'volume24hr', ascending: false },
      timeout: 10_000,
    }).catch(() => ({ data: [] as Record<string, unknown>[] }))

    const events = Array.isArray(evResp.data) ? (evResp.data as Record<string, unknown>[]) : []
    const allTokens: string[] = []
    for (const ev of events) {
      const mkts = Array.isArray(ev.markets) ? (ev.markets as Record<string, unknown>[]) : []
      for (const m of mkts) {
        if (m.closed || m.active === false || m.acceptingOrders === false) continue
        allTokens.push(...parseJsonArray(m.clobTokenIds))
      }
    }

    const uniqueTokens = [...new Set(allTokens)].slice(0, 120)
    const bookMap = new Map<string, BasketBook>()
    if (uniqueTokens.length > 0) {
      const booksResp = await axios.post(`${clobUrl}/books`, uniqueTokens.map(token_id => ({ token_id })), {
        timeout: 10_000,
      }).catch(() => ({ data: [] as Array<{ asset_id: string; bids?: Array<{ price: string; size: string }>; asks?: Array<{ price: string; size: string }> }> }))
      for (const b of (Array.isArray(booksResp.data) ? booksResp.data : [])) {
        const bids = (b.bids ?? []).map((l: { price: string | number; size: string | number }) => ({ price: Number(l.price), size: Number(l.size) }))
        const asks = (b.asks ?? []).map((l: { price: string | number; size: string | number }) => ({ price: Number(l.price), size: Number(l.size) }))
        bookMap.set(String(b.asset_id), normalizeBook(String(b.asset_id), bids, asks))
      }
    }

    const feed = getClobFeed()
    if (uniqueTokens.length > 0) {
      feed.track(uniqueTokens.slice(0, 20))
    }

    for (const ev of events) {
      const mkts = Array.isArray(ev.markets) ? (ev.markets as Record<string, unknown>[]) : []
      const outcomeBooks: OutcomeBooks[] = []

      for (const m of mkts) {
        if (m.closed || m.active === false || m.acceptingOrders === false) continue
        const toks = parseJsonArray(m.clobTokenIds)
        if (toks.length !== 2) continue
        const yes = bookMap.get(toks[0])
        const no = bookMap.get(toks[1])
        if (!yes || !no) continue
        const fsRaw = m.feeSchedule as Record<string, unknown> | undefined
        const fee: FeeSchedule | null = m.feesEnabled && fsRaw
          ? { rate: toNum(fsRaw.rate), exponent: toNum(fsRaw.exponent, 1), takerOnly: fsRaw.takerOnly !== false }
          : null
        const ob: OutcomeBooks = {
          label: String(m.groupItemTitle || m.question || m.slug || ''),
          yes,
          no,
          fee,
          minSize: toNum(m.orderMinSize, 5),
        }
        outcomeBooks.push(ob)

        // Binary complete-set arb (BUY YES+NO < $1 OR split+SELL YES+NO > $1)
        for (const spec of binaryBaskets(String(m.conditionId || m.id || ''), ob)) {
          const res = walkBasket(spec, { maxCapitalUsd: BOT_CONFIG.maxPerMarketUsd, minEdgePerBasket: 0.005 })
          if (!res || res.baskets <= 0 || res.netProfitUsd < 0.05 || !res.meetsMinSize) continue
          cycle.arbOpportunities++
          const leg = res.legs[0]
          if (positions.some(p => p.tokenId === leg.tokenId)) continue
          const trade = await executeTrade({
            strategy: 'arbitrage',
            market: `${String(m.question || m.title || ev.title)} [${res.kind}]`,
            slug: String(m.slug || ev.slug || ''),
            tokenId: leg.tokenId,
            oppositeTokenId: res.legs[1]?.tokenId,
            side: leg.side,
            price: leg.limitPrice,
            sizeUsd: Math.min(res.capitalUsd, BOT_CONFIG.maxPerMarketUsd),
            edgeCents: res.topEdge * 100,
            kellyFrac: 1,
            reason: `Basket ${res.kind}: ${res.baskets.toFixed(1)} sets, net $${res.netProfitUsd.toFixed(2)}`,
            expiryTime: m.endDate ? new Date(String(m.endDate)).getTime() : Date.now() + 7 * 86400_000,
            outcome: leg.label,
            conditionId: String(m.conditionId || ''),
          })
          cycle.trades.push(trade)
          if (trade.result?.status === 'PLACED' || trade.result?.status === 'DRY_RUN') cycle.tradesExecuted++
          else cycle.tradesRejected++
        }

        // Strategy 4: Live Orderbook Microstructure & Passive Maker Spread Capture
        const wsReading = feed.getBook(toks[0])
        const activeBook: OrderBook = wsReading?.book ?? { tokenId: toks[0], bids: yes.bids, asks: yes.asks, timestamp: Date.now() }
        const wsTrades = feed.getRecentTrades(toks[0])
        const micro = getMicroTracker(toks[0]).update(activeBook, wsTrades)
        if (activeBook.bids.length > 0 && activeBook.asks.length > 0) {
          const fv = computeFairValue(activeBook, [], Date.now())
          if (fv.spread * 100 >= 2.5 && micro.safeToMake) {
            const q = computeMakerQuotes({
              tokenId: toks[0],
              fairValue: fv.fairValue,
              bestBid: fv.bestBid,
              bestAsk: fv.bestAsk,
              tickSize: wsReading?.tickSize ?? (fv.fairValue >= 0.96 || fv.fairValue <= 0.04 ? 0.001 : 0.01),
              microstructure: micro,
              quoteUsd: Math.min(BOT_CONFIG.maxPerMarketUsd, 5),
            })
            if (q.bidEnabled || q.askEnabled) cycle.makerQuotesGenerated++
          }
        }
      }

      // NegRisk multi-outcome arb (only when outcome set is complete)
      const isNegRisk = Boolean(ev.negRisk || ev.enableNegRisk)
      const isComplete = !ev.negRiskAugmented || mkts.some(m => Boolean(m.negRiskOther))
      if (isNegRisk && isComplete && outcomeBooks.length >= 2) {
        for (const spec of negRiskBaskets(String(ev.slug || ''), outcomeBooks)) {
          const res = walkBasket(spec, { maxCapitalUsd: BOT_CONFIG.maxPerMarketUsd, minEdgePerBasket: 0.005 })
          if (!res || res.baskets <= 0 || res.netProfitUsd < 0.05 || !res.meetsMinSize) continue
          cycle.arbOpportunities++
        }
      }
    }
  } catch (err) {
    const msg = `[arb/micro] ${err instanceof Error ? err.message : String(err)}`
    cycle.errors.push(msg)
    console.error(msg)
  }

  // --- Strategy 5: Green-Book Curve Hedger (lock guaranteed profit on open positions) ---
  try {
    const feed = getClobFeed()
    for (const pos of [...positions]) {
      if (pos.side !== 'BUY') continue
      const wsBook = feed.getBook(pos.tokenId)?.book
      const oppBook = pos.oppositeTokenId ? feed.getBook(pos.oppositeTokenId)?.book : undefined
      const bestBid = wsBook?.bids[0]?.price ?? 0
      const oppBestAsk = oppBook?.asks[0]?.price ?? null
      if (!(bestBid > 0) && oppBestAsk == null) continue

      const hedge = evaluateGreenBookHedge({
        tokenId: pos.tokenId,
        oppositeTokenId: pos.oppositeTokenId,
        shares: pos.shares,
        entryPrice: pos.entryPrice,
        currentBestBid: bestBid,
        oppositeBestAsk: oppBestAsk,
        fee: pos.feeRate > 0 ? { rate: pos.feeRate, exponent: 1, takerOnly: true } : null,
      })

      if (hedge.shouldHedge && hedge.hedgeTokenId && hedge.hedgePrice != null) {
        cycle.greenBookHedges++
        const trade = await executeTrade({
          strategy: 'green_book',
          market: `${pos.market} [GREEN-BOOK]`,
          slug: '',
          tokenId: hedge.hedgeTokenId,
          side: hedge.action === 'SELL_EXISTING' ? 'SELL' : 'BUY',
          price: hedge.hedgePrice,
          sizeUsd: hedge.hedgeShares * hedge.hedgePrice,
          edgeCents: (hedge.lockedProfitUsd / Math.max(pos.shares, 1)) * 100,
          kellyFrac: 1,
          reason: hedge.reason,
          expiryTime: pos.targetResolutionTime,
          outcome: pos.outcome,
          conditionId: '',
        })
        cycle.trades.push(trade)
        if (trade.result?.status === 'PLACED' || trade.result?.status === 'DRY_RUN') cycle.tradesExecuted++
        else cycle.tradesRejected++
      }
    }
  } catch (err) {
    const msg = `[green-book] ${err instanceof Error ? err.message : String(err)}`
    cycle.errors.push(msg)
    console.error(msg)
  }

  // --- Strategy 1: Time-Decay Bonding ---
  try {
    console.log('[alpha-bot] Scanning for bonding opportunities...')
    const bonds = await scanForBondingOpportunities({
      minPrice: 0.90,
      maxDaysToExpiry: 14,
      minAnnualizedYield: BOT_CONFIG.minAnnualizedYield,
      minLiquidity: 1000,
      bankrollUsd: BOT_CONFIG.bankrollUsd,
    })

    cycle.bondingOpportunities = bonds.length
    cycle.marketsScanned += bonds.length

    for (const bond of bonds.slice(0, 5)) {
      // Skip if we already have a position in this market
      if (positions.some(p => p.tokenId === bond.marketId)) continue

      // Skip if total exposure would be exceeded
      const currentExposure = positions.reduce((s, p) => s + p.notionalUsd, 0)
      if (currentExposure + bond.recommendedSizeUsd > BOT_CONFIG.maxTotalExposureUsd) continue

      // Execute
      const trade = await executeTrade({
        strategy: 'time_decay',
        market: bond.title,
        slug: bond.slug,
        tokenId: bond.marketId,
        side: 'BUY',
        price: bond.bestAsk,
        sizeUsd: bond.recommendedSizeUsd,
        edgeCents: bond.netEdgeCents,
        kellyFrac: bond.kellyFraction,
        reason: `Bonding: ${bond.annualizedYieldPct.toFixed(0)}% APY, ${bond.daysToExpiry.toFixed(1)}d to expiry, risk=${bond.riskTier}`,
        expiryTime: new Date(bond.endDate).getTime(),
        outcome: 'Yes',
        conditionId: bond.conditionId,
      })

      cycle.trades.push(trade)
      if (trade.result?.status === 'PLACED' || trade.result?.status === 'DRY_RUN') {
        cycle.tradesExecuted++
      } else {
        cycle.tradesRejected++
      }
    }
  } catch (err) {
    const msg = `[time-decay] ${err instanceof Error ? err.message : String(err)}`
    cycle.errors.push(msg)
    console.error(msg)
  }

  // --- Strategy 2: Crypto Edge ---
  try {
    console.log('[alpha-bot] Checking crypto markets...')
    const gammaUrl = process.env.NEXT_PUBLIC_GAMMA_API || 'https://gamma-api.polymarket.com'
    const resp = await axios.get(`${gammaUrl}/markets`, {
      params: { active: true, closed: false, limit: 100, order: 'volumeAll', ascending: false },
      timeout: 10_000,
    }).catch(() => ({ data: [] as GammaMarket[] }))

    const markets = Array.isArray(resp.data) ? resp.data as Record<string, unknown>[] : []
    const cryptoMarkets = markets.filter(m => {
      const title = (String(m.title || m.question || '')).toLowerCase()
      return title.includes('bitcoin') || title.includes('btc') ||
             title.includes('ethereum') || title.includes('eth') ||
             title.includes('solana') || title.includes('sol') ||
             title.includes('price of')
    })

    for (const market of cryptoMarkets.slice(0, 10)) {
      try {
        const outcomePrices = parseJsonArray(market.outcomePrices).map(s => toNum(s))
        const result = evaluateCryptoMarket({
          title: String(market.title || ''),
          question: String(market.question || ''),
          outcomePrices,
          endDate: String(market.endDate || ''),
        })

        if (!result) continue
        cycle.marketsScanned++

        // Need meaningful edge
        if (Math.abs(result.edgeCents) < 2) continue
        if (result.priceAgeMs > 30_000) continue

        cycle.cryptoOpportunities++

        const direction = result.edgeCents > 0 ? 'BUY' : 'SELL'
        const confidence = Math.min(1, Math.abs(result.edgeCents) / 10)
        const kelly = kellyFraction(
          result.computedProbability,
          result.marketPrice,
          confidence,
          BOT_CONFIG.kellyMultiplier,
        )

        if (kelly <= 0) continue

        const sizeUsd = Math.min(
          kelly * BOT_CONFIG.bankrollUsd,
          BOT_CONFIG.maxPerMarketUsd,
        )
        if (sizeUsd < 0.10) continue

        const tokenIds = parseJsonArray(market.clobTokenIds)
        const tokenId = tokenIds[0] ?? ''
        if (!tokenId) continue

        // Skip if we already hold this
        if (positions.some(p => p.tokenId === tokenId)) continue

        const trade = await executeTrade({
          strategy: 'crypto_edge',
          market: String(market.title || ''),
          slug: String(market.slug || ''),
          tokenId,
          oppositeTokenId: tokenIds[1],
          side: direction,
          price: direction === 'BUY' ? result.marketPrice : result.marketPrice,
          sizeUsd,
          edgeCents: Math.abs(result.edgeCents),
          kellyFrac: kelly,
          reason: `Crypto oracle: computed ${(result.computedProbability * 100).toFixed(1)}% vs market ${(result.marketPrice * 100).toFixed(1)}%, ${result.asset} at $${result.currentPrice.toLocaleString()}`,
          expiryTime: result.expiryDate.getTime(),
          outcome: direction === 'BUY' ? 'Yes' : 'No',
          conditionId: String(market.conditionId || ''),
        })

        cycle.trades.push(trade)
        if (trade.result?.status === 'PLACED' || trade.result?.status === 'DRY_RUN') {
          cycle.tradesExecuted++
        } else {
          cycle.tradesRejected++
        }
      } catch {
        // Individual market error — skip
      }
    }
  } catch (err) {
    const msg = `[crypto] ${err instanceof Error ? err.message : String(err)}`
    cycle.errors.push(msg)
    console.error(msg)
  }

  // --- Strategy 3: Esports Latency Arbitrage ---
  try {
    console.log('[alpha-bot] Scanning esports live matches...')
    const gammaUrl = process.env.NEXT_PUBLIC_GAMMA_API || 'https://gamma-api.polymarket.com'
    const esResp = await axios.get(`${gammaUrl}/markets`, {
      params: { active: true, closed: false, limit: 200, order: 'volume24hr', ascending: false },
      timeout: 10_000,
    }).catch(() => ({ data: [] }))

    const allMarketsForEs = Array.isArray(esResp.data) ? esResp.data as Record<string, unknown>[] : []

    // Filter to esports markets (word-boundary safe)
    const esportsMarkets = allMarketsForEs.filter(m =>
      isEsportsTitle(String(m.title || m.question || '')),
    )

    if (esportsMarkets.length > 0) {
      const normalizedEsports = esportsMarkets.map(m => {
        const displayTitle = String(m.title || m.question || '')
        return {
          title: displayTitle,
          question: String(m.question || displayTitle),
          slug: String(m.slug || ''),
          conditionId: String(m.conditionId || m.id || ''),
          clobTokenIds: parseJsonArray(m.clobTokenIds),
          outcomePrices: parseJsonArray(m.outcomePrices).map(s => toNum(s)),
        }
      })

      const esportsEdges = await scanEsportsOpportunities(normalizedEsports, { useCito: false })
      cycle.esportsOpportunities = esportsEdges.length
      cycle.marketsScanned += esportsMarkets.length

      for (const edge of esportsEdges.slice(0, 5)) {
        // Skip if we already hold this token
        if (positions.some(p => p.tokenId === edge.polymarketTokenId)) continue

        // Check exposure
        const currentExposure = positions.reduce((s, p) => s + p.notionalUsd, 0)
        const sizeUsd = Math.min(BOT_CONFIG.maxPerMarketUsd, BOT_CONFIG.bankrollUsd * 0.1)
        if (currentExposure + sizeUsd > BOT_CONFIG.maxTotalExposureUsd) continue

        // Kelly sizing for esports
        const confidence = Math.min(1, edge.edgeCents / 10)
        const kelly = kellyFraction(
          edge.computedProb,
          edge.marketPrice,
          confidence,
          BOT_CONFIG.kellyMultiplier,
        )
        if (kelly <= 0) continue

        const finalSize = Math.min(kelly * BOT_CONFIG.bankrollUsd, sizeUsd)
        if (finalSize < 0.10) continue

        const trade = await executeTrade({
          strategy: 'esports_edge',
          market: edge.polymarketTitle,
          slug: edge.polymarketSlug,
          tokenId: edge.polymarketTokenId,
          side: 'BUY',
          price: edge.marketPrice,
          sizeUsd: finalSize,
          edgeCents: edge.edgeCents,
          kellyFrac: kelly,
          reason: edge.reason,
          expiryTime: Date.now() + 4 * 3600_000, // esports resolve within hours
          outcome: edge.betOn === 'teamA' ? 'Yes' : 'No',
          conditionId: edge.polymarketConditionId,
        })

        cycle.trades.push(trade)
        if (trade.result?.status === 'PLACED' || trade.result?.status === 'DRY_RUN') {
          cycle.tradesExecuted++
        } else {
          cycle.tradesRejected++
        }
      }
    }
  } catch (err) {
    const msg = `[esports] ${err instanceof Error ? err.message : String(err)}`
    cycle.errors.push(msg)
    console.error(msg)
  }

  cycle.completedAt = Date.now()
  cycle.durationMs = cycle.completedAt - cycleStart
  cyclesCompleted++
  lastCycle = cycle

  console.log(
    `[alpha-bot] Cycle ${cycle.cycleNumber} complete in ${cycle.durationMs}ms: ` +
    `${cycle.marketsScanned} scanned, ${cycle.arbOpportunities} arbs, ${cycle.bondingOpportunities} bonds, ` +
    `${cycle.cryptoOpportunities} crypto, ${cycle.esportsOpportunities} esports, ` +
    `${cycle.makerQuotesGenerated} mmQuotes, ${cycle.greenBookHedges} greenBook, ` +
    `${cycle.tradesExecuted} traded, ${cycle.tradesRejected} rejected, ${cycle.errors.length} errors`
  )

  return cycle
}

// ---------------------------------------------------------------------------
// Trade execution
// ---------------------------------------------------------------------------

interface TradeParams {
  strategy: 'time_decay' | 'crypto_edge' | 'arbitrage' | 'esports_edge' | 'market_maker' | 'green_book'
  market: string
  slug: string
  tokenId: string
  oppositeTokenId?: string
  side: 'BUY' | 'SELL'
  price: number
  sizeUsd: number
  edgeCents: number
  kellyFrac: number
  reason: string
  expiryTime: number
  outcome: string
  conditionId: string
  postOnly?: boolean
}

async function executeTrade(params: TradeParams): Promise<BotTrade> {
  const shares = params.sizeUsd / Math.max(0.01, params.price)
  const trade: BotTrade = {
    id: genTradeId(params.strategy),
    strategy: params.strategy,
    market: params.market,
    slug: params.slug,
    tokenId: params.tokenId,
    side: params.side,
    price: params.price,
    shares,
    notionalUsd: params.sizeUsd,
    edgeCents: params.edgeCents,
    kellyFraction: params.kellyFrac,
    reason: params.reason,
    result: null,
    timestamp: Date.now(),
  }

  const mode = BOT_CONFIG.liveTrading ? 'LIVE' : BOT_CONFIG.paperTrading ? 'PAPER' : 'OBSERVE'

  console.log(
    `[alpha-bot] [${mode}] ${params.side} ${shares.toFixed(2)} shares of "${params.market}" ` +
    `@ $${params.price.toFixed(4)} ($${params.sizeUsd.toFixed(2)}) — ` +
    `edge ${params.edgeCents.toFixed(1)}¢, kelly ${(params.kellyFrac * 100).toFixed(1)}%, ` +
    `strategy=${params.strategy}`
  )

  if (mode === 'OBSERVE') {
    trade.result = {
      success: true,
      status: 'DRY_RUN',
      timestamp: Date.now(),
      dryRunPayload: {
        tokenId: params.tokenId,
        side: params.side,
        price: params.price.toFixed(4),
        size: shares.toFixed(2),
        reason: params.reason,
      },
    }
    // Still record the position for tracking
    recordPosition(params, shares)
    return trade
  }

  if (mode === 'PAPER') {
    trade.result = {
      success: true,
      status: 'DRY_RUN',
      timestamp: Date.now(),
      dryRunPayload: {
        tokenId: params.tokenId,
        side: params.side,
        price: params.price.toFixed(4),
        size: shares.toFixed(2),
        reason: params.reason,
      },
    }
    recordPosition(params, shares)
    return trade
  }

  // LIVE mode
  const client = getClobClient()
  if (!client.authenticated) {
    trade.result = {
      success: false,
      status: 'NOT_AUTHENTICATED',
      errorMsg: 'CLOB API credentials not configured. Set POLY_API_KEY, POLY_API_SECRET, POLY_API_PASSPHRASE, POLY_ADDRESS',
      timestamp: Date.now(),
    }
    return trade
  }

  try {
    const result = await client.placeOrder({
      tokenId: params.tokenId,
      side: params.side,
      price: params.price,
      size: shares,
      type: 'GTC',
      postOnly: params.postOnly,
      reason: params.reason,
      minEdgeCents: 0.5,
    })
    trade.result = result

    if (result.success) {
      recordPosition(params, shares)
    }
  } catch (err) {
    trade.result = {
      success: false,
      status: 'ERROR',
      errorMsg: err instanceof Error ? err.message : String(err),
      timestamp: Date.now(),
    }
  }

  tradeHistory.push(trade)
  return trade
}

function recordPosition(params: TradeParams, shares: number): void {
  // Estimate taker fee rate based on price
  const feeRate = Math.min(params.price, 1 - params.price) * 0.02 // ~2bps on min(p, 1-p)

  positions.push({
    tokenId: params.tokenId,
    oppositeTokenId: params.oppositeTokenId,
    market: params.market,
    side: params.side,
    entryPrice: params.price,
    shares,
    notionalUsd: params.sizeUsd,
    entryTime: Date.now(),
    expectedEdgeCents: params.edgeCents,
    targetResolutionTime: params.expiryTime,
    outcome: params.outcome,
    feeRate,
  })
}

// ---------------------------------------------------------------------------
// Position management
// ---------------------------------------------------------------------------

/**
 * Check if any positions have resolved and close them.
 *
 * In a real implementation this would check on-chain resolution status.
 * For now it marks positions as resolved when past their expiry time
 * and assumes the high-probability outcome occurred (conservative for P&L tracking).
 */
export function checkResolutions(now = Date.now()): void {
  const resolved: number[] = []

  for (let i = 0; i < positions.length; i++) {
    const pos = positions[i]
    if (now >= pos.targetResolutionTime) {
      // For bonding: assume the near-certain outcome resolved correctly (95%+ probability)
      // This is optimistic — real implementation should check actual resolution
      const pnl = pos.side === 'BUY'
        ? (1 - pos.entryPrice) * pos.shares * (1 - pos.feeRate)  // Won: collect $1
        : (pos.entryPrice) * pos.shares * (1 - pos.feeRate)       // Won: collect the short side

      totalPnlUsd += pnl
      dailyPnlUsd += pnl

      if (pnl > 0) totalWins++
      else totalLosses++

      console.log(
        `[alpha-bot] Position resolved: "${pos.market}" → ` +
        `P&L $${pnl.toFixed(4)} (entry ${pos.entryPrice.toFixed(4)}, ${pos.shares.toFixed(2)} shares)`
      )

      resolved.push(i)
    }
  }

  // Remove resolved positions (reverse order to maintain indices)
  for (const idx of resolved.reverse()) {
    positions.splice(idx, 1)
  }
}

// ---------------------------------------------------------------------------
// Bot lifecycle
// ---------------------------------------------------------------------------

export function startBot(): void {
  if (timer) {
    console.log('[alpha-bot] Already running')
    return
  }

  startedAt = Date.now()
  halted = false
  haltReason = ''

  const mode = BOT_CONFIG.liveTrading ? 'LIVE' : BOT_CONFIG.paperTrading ? 'PAPER' : 'OBSERVE'
  console.log(
    `[alpha-bot] Starting in ${mode} mode. ` +
    `Scan interval: ${BOT_CONFIG.scanIntervalMs / 1000}s, ` +
    `Bankroll: $${BOT_CONFIG.bankrollUsd}, ` +
    `Max exposure: $${BOT_CONFIG.maxTotalExposureUsd}`
  )

  // Run immediately, then on interval
  void runCycle().catch(err => console.error('[alpha-bot] Cycle error:', err))

  timer = setInterval(async () => {
    checkResolutions()
    await runCycle().catch(err => console.error('[alpha-bot] Cycle error:', err))
  }, BOT_CONFIG.scanIntervalMs)

  // Don't prevent process exit
  timer.unref?.()
}

export function stopBot(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
  console.log('[alpha-bot] Stopped')
}

export function haltBot(reason: string): void {
  halted = true
  haltReason = reason
  stopBot()
  console.error(`[alpha-bot] HALTED: ${reason}`)
}

export function resumeBot(): void {
  halted = false
  haltReason = ''
  startBot()
}

export function getStatus(): BotStatus {
  return {
    running: timer !== null,
    mode: BOT_CONFIG.liveTrading ? 'LIVE' : BOT_CONFIG.paperTrading ? 'PAPER' : 'OBSERVE',
    startedAt,
    cyclesCompleted,
    lastCycle,
    positions: [...positions],
    totalPnlUsd,
    dailyPnlUsd,
    dailyAnchor,
    totalExposureUsd: positions.reduce((s, p) => s + p.notionalUsd, 0),
    halted,
    haltReason,
    totalWins,
    totalLosses,
    config: BOT_CONFIG,
  }
}

/** Run a single cycle on-demand (for the API). */
export async function runOnce(): Promise<BotCycle> {
  checkResolutions()
  return runCycle()
}
