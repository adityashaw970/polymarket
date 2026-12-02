// ============================================================================
// CRYPTO ORACLE — REAL EXTERNAL DATA FOR CRYPTO PRICE MARKETS
// ============================================================================
// Connects to Binance public API for real-time crypto prices, then computes
// mathematically correct probabilities using the Black-Scholes digital option
// formula. This is the FIRST exogenous data source — information the market
// has not fully absorbed yet.
//
// Why this works: Polymarket crypto price markets (e.g., "Will BTC be above
// $100K on Dec 1?") reprice slowly because retail traders don't compute
// implied probability from volatility. When BTC drops $2000 in 5 minutes,
// the Polymarket book takes 30-60 seconds to adjust. This module knows the
// correct probability instantly.

import axios from 'axios'
import WebSocket from 'ws'
import { probUp, realizedSigmaPerSec } from '../edge/updown-model'

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function envNum(key: string, fallback: number): number {
  const raw = process.env[key]
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

const CONFIG = {
  /** Annualized volatility for BTC. Historical 30d realized vol is ~60-70%. */
  btcVol: envNum('CRYPTO_BTC_VOL', 0.65),
  /** Annualized volatility for ETH. */
  ethVol: envNum('CRYPTO_ETH_VOL', 0.75),
  /** Annualized volatility for SOL. */
  solVol: envNum('CRYPTO_SOL_VOL', 1.0),
  /** Risk-free rate (annualized). */
  riskFreeRate: envNum('CRYPTO_RISK_FREE_RATE', 0.05),
  /** Max price age before we consider it stale, ms. */
  maxPriceAgeMs: envNum('CRYPTO_MAX_PRICE_AGE_MS', 60_000),
  /** REST poll interval, ms. */
  pollIntervalMs: envNum('CRYPTO_POLL_INTERVAL_MS', 10_000),
} as const

// ---------------------------------------------------------------------------
// Standard Normal CDF (Abramowitz & Stegun rational approximation)
// ---------------------------------------------------------------------------

/**
 * Cumulative distribution function of the standard normal distribution.
 * Uses the Abramowitz & Stegun approximation (formula 26.2.17).
 * Maximum error: 7.5e-8.
 */
function normalCDF(x: number): number {
  if (!Number.isFinite(x)) return x > 0 ? 1 : 0

  const a1 = 0.254829592
  const a2 = -0.284496736
  const a3 = 1.421413741
  const a4 = -1.453152027
  const a5 = 1.061405429
  const p = 0.3275911

  const sign = x < 0 ? -1 : 1
  const absX = Math.abs(x)
  const t = 1.0 / (1.0 + p * absX)
  const y = 1.0 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-absX * absX / 2)

  return 0.5 * (1.0 + sign * y)
}

// ---------------------------------------------------------------------------
// Black-Scholes Digital Option
// ---------------------------------------------------------------------------

/**
 * Probability that asset price S will be above strike K at time T.
 *
 * Uses the Black-Scholes formula for a digital (binary) call option:
 *   P(S_T > K) = Φ(d2)
 *   d2 = (ln(S/K) + (r - σ²/2) * T) / (σ * √T)
 *
 * @param spot     Current asset price
 * @param strike   Strike price
 * @param timeYears Time to expiry in years
 * @param vol      Annualized volatility (e.g., 0.65 for 65%)
 * @param rate     Risk-free rate (annualized)
 * @returns        Probability 0-1 that spot > strike at expiry
 */
export function digitalCallProb(
  spot: number,
  strike: number,
  timeYears: number,
  vol: number,
  rate: number = CONFIG.riskFreeRate,
): number {
  if (spot <= 0 || strike <= 0) return 0.5
  if (timeYears <= 0) return spot > strike ? 1 : 0
  if (vol <= 0) return spot > strike ? 1 : 0

  const d2 = (Math.log(spot / strike) + (rate - 0.5 * vol * vol) * timeYears) / (vol * Math.sqrt(timeYears))
  return normalCDF(d2)
}

// ---------------------------------------------------------------------------
// Price Feed (WebSocket sub-second stream + REST fallback)
// ---------------------------------------------------------------------------

interface PriceEntry {
  price: number
  updatedAt: number
}

interface BookTickerEntry {
  bidPrice: number
  bidQty: number
  askPrice: number
  askQty: number
  updatedAt: number
}

const priceCache = new Map<string, PriceEntry>()
const bookTickerCache = new Map<string, BookTickerEntry>()
/** Per-second last spot price, keyed by lowercase symbol (e.g. 'btcusdt'). */
const secPriceHistory = new Map<string, Map<number, number>>()
let pollTimer: ReturnType<typeof setInterval> | null = null
let binanceWs: WebSocket | null = null
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null
let wsClosing = false

const SYMBOL_MAP: Record<string, string> = {
  BTC: 'BTCUSDT',
  ETH: 'ETHUSDT',
  SOL: 'SOLUSDT',
  DOGE: 'DOGEUSDT',
  XRP: 'XRPUSDT',
  MATIC: 'MATICUSDT',
  AVAX: 'AVAXUSDT',
  ADA: 'ADAUSDT',
  DOT: 'DOTUSDT',
  LINK: 'LINKUSDT',
}

const VOL_MAP: Record<string, number> = {
  BTC: CONFIG.btcVol,
  ETH: CONFIG.ethVol,
  SOL: CONFIG.solVol,
}

const WS_SYMBOLS = ['btcusdt', 'ethusdt', 'solusdt', 'xrpusdt', 'dogeusdt'] as const

function recordSecPrice(symbolUpper: string, price: number, tsMs: number): void {
  const sec = Math.floor(tsMs / 1000)
  let mp = secPriceHistory.get(symbolUpper)
  if (!mp) {
    mp = new Map()
    secPriceHistory.set(symbolUpper, mp)
  }
  mp.set(sec, price)
  if (mp.size > 1500) {
    const cutoff = sec - 1200
    for (const k of mp.keys()) {
      if (k < cutoff) mp.delete(k)
    }
  }
}

/**
 * Start Binance WebSocket stream (`@aggTrade` + `@bookTicker`) for sub-second
 * spot prices, TWAP history, and spot orderbook imbalance.
 */
export function startCryptoWsFeed(): void {
  if (binanceWs || wsClosing) return
  const streams = WS_SYMBOLS.flatMap(s => [`${s}@aggTrade`, `${s}@bookTicker`]).join('/')
  const url = `wss://stream.binance.com:9443/stream?streams=${streams}`

  try {
    const ws = new WebSocket(url)
    binanceWs = ws

    ws.on('message', (buf) => {
      try {
        const msg = JSON.parse(String(buf)) as { stream?: string; data?: Record<string, unknown> }
        const d = msg?.data
        if (!d) return
        const sym = String(d.s ?? '').toUpperCase()
        if (!sym) return
        const now = Date.now()

        if (msg.stream?.endsWith('@aggTrade')) {
          const price = Number(d.p)
          const tradeTs = Number(d.T) || now
          if (Number.isFinite(price) && price > 0) {
            priceCache.set(sym, { price, updatedAt: now })
            recordSecPrice(sym, price, tradeTs)
          }
        } else if (msg.stream?.endsWith('@bookTicker')) {
          const bidPrice = Number(d.b)
          const bidQty = Number(d.B)
          const askPrice = Number(d.a)
          const askQty = Number(d.A)
          if (Number.isFinite(bidPrice) && Number.isFinite(askPrice) && bidPrice > 0 && askPrice > 0) {
            bookTickerCache.set(sym, { bidPrice, bidQty, askPrice, askQty, updatedAt: now })
            if (!priceCache.has(sym)) {
              priceCache.set(sym, { price: (bidPrice + askPrice) / 2, updatedAt: now })
            }
          }
        }
      } catch { /* ignore malformed frame */ }
    })

    ws.on('close', () => {
      binanceWs = null
      if (!wsClosing && !wsReconnectTimer) {
        wsReconnectTimer = setTimeout(() => {
          wsReconnectTimer = null
          startCryptoWsFeed()
        }, 2_000)
        wsReconnectTimer.unref?.()
      }
    })

    ws.on('error', () => {
      try { ws.close() } catch { /* ignore */ }
    })
  } catch { /* REST fallback keeps working */ }
}

/**
 * Fetch current prices from Binance REST API.
 * Public endpoint, no auth needed. Rate limit: 1200/min.
 */
async function fetchPrices(): Promise<void> {
  try {
    const symbols = Object.values(SYMBOL_MAP)
    const resp = await axios.get<Array<{ symbol: string; price: string }>>(
      'https://api.binance.com/api/v3/ticker/price',
      { timeout: 5_000 },
    )

    if (!Array.isArray(resp.data)) return

    const now = Date.now()
    for (const item of resp.data) {
      const price = Number(item.price)
      if (symbols.includes(item.symbol) && Number.isFinite(price) && price > 0) {
        // Don't overwrite a fresher (<1s) WS tick with a slower REST snapshot
        const existing = priceCache.get(item.symbol)
        if (!existing || now - existing.updatedAt > 1_000) {
          priceCache.set(item.symbol, { price, updatedAt: now })
          recordSecPrice(item.symbol, price, now)
        }
      }
    }
  } catch (err) {
    // Silent fail — the cache retains the last good price
    console.warn(`[crypto-oracle] Binance fetch failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** Start both WS and REST fallback feeds if not already running. */
function ensureFeed(): void {
  wsClosing = false
  startCryptoWsFeed()
  if (pollTimer) return
  void fetchPrices()
  pollTimer = setInterval(() => void fetchPrices(), CONFIG.pollIntervalMs)
  pollTimer.unref?.()
}

/**
 * Get the current price for a crypto asset.
 * Returns null if no price is available or it's stale.
 */
export function getPrice(asset: string): { price: number; ageMs: number } | null {
  ensureFeed()
  const symbol = SYMBOL_MAP[asset.toUpperCase()]
  if (!symbol) return null

  const entry = priceCache.get(symbol)
  if (!entry) return null

  const ageMs = Date.now() - entry.updatedAt
  if (ageMs > CONFIG.maxPriceAgeMs) return null

  return { price: entry.price, ageMs }
}

/**
 * Spot orderbook top-of-book imbalance from Binance `@bookTicker` in [-1, 1].
 * Positive = bid-heavy buying pressure on Binance spot.
 */
export function getCryptoOrderbookImbalance(asset: string): number | null {
  ensureFeed()
  const symbol = SYMBOL_MAP[asset.toUpperCase()]
  if (!symbol) return null
  const bt = bookTickerCache.get(symbol)
  if (!bt || Date.now() - bt.updatedAt > CONFIG.maxPriceAgeMs) return null
  const total = bt.bidQty + bt.askQty
  if (total <= 0) return 0
  return (bt.bidQty - bt.askQty) / total
}

/** Average per-second reference spot price over [fromSec, toSec). */
export function getSpotTwap(asset: string, fromSec: number, toSec: number): number | null {
  const symbol = SYMBOL_MAP[asset.toUpperCase()]
  if (!symbol) return null
  const mp = secPriceHistory.get(symbol)
  if (!mp) return null
  let sum = 0
  let count = 0
  let last: number | null = null
  for (let t = fromSec - 5; t < toSec; t++) {
    if (mp.has(t)) last = mp.get(t)!
    if (t >= fromSec && last != null) {
      sum += last
      count++
    }
  }
  return count > 0 ? sum / count : null
}

/** Get annualized volatility, dynamically blending realized 1s vol when available. */
export function getVolatility(asset: string): number {
  const prior = VOL_MAP[asset.toUpperCase()] ?? 0.80
  const symbol = SYMBOL_MAP[asset.toUpperCase()]
  if (!symbol) return prior
  const mp = secPriceHistory.get(symbol)
  if (!mp || mp.size < 30) return prior
  const closes = [...mp.entries()].sort((a, b) => a[0] - b[0]).slice(-180).map(([, p]) => p)
  const sigPerSec = realizedSigmaPerSec(closes, 1)
  if (!(sigPerSec > 0)) return prior
  const annualized = sigPerSec * Math.sqrt(365 * 24 * 3600)
  // Shrink toward prior so short bursts don't blow up vol estimates
  return Math.max(0.20, Math.min(2.50, 0.5 * prior + 0.5 * annualized))
}

/**
 * Price a Polymarket short-duration crypto Up/Down market using the Chainlink
 * 60s TWAP Brownian model (`src/edge/updown-model.ts`).
 */
export function evaluateCryptoUpDown(input: {
  asset: string
  strike: number
  windowEndSec: number
  twapWindowSec?: number
  nowSec?: number
}): { probUp: number; spot: number; sigmaPerSec: number; tauSec: number } | null {
  const spotData = getPrice(input.asset)
  if (!spotData) return null
  const nowSec = input.nowSec ?? Date.now() / 1000
  const tauSec = Math.max(0, input.windowEndSec - nowSec)
  const twapWindowSec = input.twapWindowSec ?? 60
  const annualizedVol = getVolatility(input.asset)
  const sigmaPerSec = annualizedVol / Math.sqrt(365 * 24 * 3600)
  const twapStart = input.windowEndSec - twapWindowSec
  const elapsedTwapAvg = nowSec > twapStart ? getSpotTwap(input.asset, Math.floor(twapStart), Math.floor(nowSec)) : null

  const p = probUp({
    spot: spotData.price,
    strike: input.strike,
    tauSec,
    sigmaPerSec,
    twapWindowSec,
    elapsedTwapAvg,
  })
  return { probUp: p, spot: spotData.price, sigmaPerSec, tauSec }
}

// ---------------------------------------------------------------------------
// Market Title Parser
// ---------------------------------------------------------------------------

export interface ParsedCryptoMarket {
  asset: string            // BTC, ETH, SOL
  strikePrice: number      // 62000
  direction: 'above' | 'below'
  expiryDate: Date | null
}

/**
 * Parse a Polymarket title like:
 *   "Will the price of Bitcoin be above $62,000 on November 25?"
 *   "Will Bitcoin be above $100,000 on December 31, 2024?"
 *   "Will ETH be below $3,000 on Jan 1?"
 */
export function parseCryptoMarket(title: string, question?: string): ParsedCryptoMarket | null {
  const text = `${title} ${question ?? ''}`.toLowerCase()

  // Must be a price market
  if (!text.includes('price') && !text.includes('above') && !text.includes('below')) return null

  // Extract asset
  let asset: string | null = null
  if (text.includes('bitcoin') || text.match(/\bbtc\b/)) asset = 'BTC'
  else if (text.includes('ethereum') || text.match(/\beth\b/)) asset = 'ETH'
  else if (text.includes('solana') || text.match(/\bsol\b/)) asset = 'SOL'
  else if (text.includes('dogecoin') || text.match(/\bdoge\b/)) asset = 'DOGE'
  else if (text.match(/\bxrp\b/) || text.includes('ripple')) asset = 'XRP'

  if (!asset) return null

  // Extract direction
  const direction = text.includes('below') ? 'below' : 'above'

  // Extract strike price: $62,000 or $100,000 or $3000
  const priceMatch = text.match(/\$\s*([\d,]+(?:\.\d+)?)/)?.[1]
  if (!priceMatch) return null
  const strikePrice = Number(priceMatch.replace(/,/g, ''))
  if (!Number.isFinite(strikePrice) || strikePrice <= 0) return null

  // Extract date (best effort)
  let expiryDate: Date | null = null
  // Try ISO-ish patterns or month-day patterns
  const monthNames = ['january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december']
  const shortMonths = ['jan', 'feb', 'mar', 'apr', 'may', 'jun',
    'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

  for (let mi = 0; mi < monthNames.length; mi++) {
    const longRe = new RegExp(`${monthNames[mi]}\\s+(\\d{1,2})(?:[,\\s]+(\\d{4}))?`)
    const shortRe = new RegExp(`${shortMonths[mi]}[a-z]*\\s+(\\d{1,2})(?:[,\\s]+(\\d{4}))?`)
    const match = text.match(longRe) ?? text.match(shortRe)
    if (match) {
      const day = Number(match[1])
      const year = match[2] ? Number(match[2]) : new Date().getFullYear()
      expiryDate = new Date(year, mi, day, 23, 59, 59)
      // If the date is in the past without a year, it's next year
      if (expiryDate.getTime() < Date.now() && !match[2]) {
        expiryDate = new Date(year + 1, mi, day, 23, 59, 59)
      }
      break
    }
  }

  return { asset, strikePrice, direction, expiryDate }
}

// ---------------------------------------------------------------------------
// Main evaluation
// ---------------------------------------------------------------------------

export interface CryptoOracleResult {
  asset: string
  currentPrice: number
  strikePrice: number
  direction: 'above' | 'below'
  expiryDate: Date
  daysToExpiry: number
  impliedVolatility: number
  computedProbability: number  // 0-1
  marketPrice: number          // what Polymarket says
  edgeCents: number            // (computed - market) * 100
  priceAgeMs: number
}

/**
 * Evaluate a Polymarket market against the crypto oracle.
 *
 * Returns null if the market is not a crypto price market, or if we
 * don't have price data.
 */
export function evaluateCryptoMarket(
  market: { title: string; question: string; outcomePrices: number[]; endDate: string },
  now: number = Date.now(),
): CryptoOracleResult | null {
  const parsed = parseCryptoMarket(market.title, market.question)
  if (!parsed) return null

  // Get live price
  const priceData = getPrice(parsed.asset)
  if (!priceData) return null

  // Determine expiry
  let expiryDate: Date
  if (parsed.expiryDate) {
    expiryDate = parsed.expiryDate
  } else if (market.endDate) {
    expiryDate = new Date(market.endDate)
  } else {
    return null
  }

  const timeToExpiryMs = expiryDate.getTime() - now
  if (timeToExpiryMs <= 0) return null

  const daysToExpiry = timeToExpiryMs / (24 * 60 * 60 * 1000)
  const timeYears = daysToExpiry / 365

  // Compute probability
  const vol = getVolatility(parsed.asset)
  let prob = digitalCallProb(priceData.price, parsed.strikePrice, timeYears, vol)

  // If the market asks "below", flip
  if (parsed.direction === 'below') {
    prob = 1 - prob
  }

  // Compare to market price (YES outcome price)
  const marketPrice = market.outcomePrices?.[0] ?? 0.5
  const edgeCents = (prob - marketPrice) * 100

  return {
    asset: parsed.asset,
    currentPrice: priceData.price,
    strikePrice: parsed.strikePrice,
    direction: parsed.direction,
    expiryDate,
    daysToExpiry,
    impliedVolatility: vol,
    computedProbability: prob,
    marketPrice,
    edgeCents,
    priceAgeMs: priceData.ageMs,
  }
}

/** Stop the price feeds (for cleanup). */
export function stopCryptoOracle(): void {
  wsClosing = true
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer)
    wsReconnectTimer = null
  }
  if (binanceWs) {
    try { binanceWs.close() } catch { /* ignore */ }
    binanceWs = null
  }
}
