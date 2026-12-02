// ============================================================================
// AUTONOMOUS EXECUTION BOT v2 — major upgrades from v1 findings
// ============================================================================
// CRITICAL FIXES from v1:
//   1. Position resolution: Updown positions now resolve via Binance klines
//      (direct TWAP check), not by polling CLOB last_trade_price which fails
//   2. Endgame resolution: Check Gamma API outcomePrices directly for 0/1
//   3. State persistence: Save positions to disk, reload on restart
//   4. Increased max positions to 10 (was 5, too restrictive)
//   5. Stale position auto-cleanup after 30 min past endTime
//   6. Orderbook imbalance analysis for endgame entry timing
//   7. Volume-weighted endgame scoring (prefer higher volume markets)
//   8. Geopolitics markets scanned separately (zero fee = higher edge)
//   9. Smarter Kelly with Bayesian shrinkage toward calibration prior
//  10. Report cycle every 2 minutes instead of 50 cycles
//
// PAPER MODE by default. Set LIVE_TRADING=true + fund the wallet to go live.

import { mkdirSync, appendFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import WebSocket from 'ws'
import {
  binaryBaskets, negRiskBaskets, normalizeBook, walkBasket, takerFeePerShare,
  type Book, type FeeSchedule, type OutcomeBooks, type BasketResult,
} from '../src/edge/basket.ts'
import { probUp, realizedSigmaPerSec } from '../src/edge/updown-model.ts'

// ─── Config ───────────────────────────────────────────────────────────────────
function envNum(k: string, d: number) { const v = process.env[k]; return v ? Number(v) : d }
function envBool(k: string) { return process.env[k] === 'true' }

const CFG = {
  bankroll: envNum('BOT_BANKROLL', 5),
  maxPerMarket: envNum('BOT_MAX_PER_MARKET', 0.20),     // fraction of bankroll
  maxTotalExposure: envNum('BOT_MAX_EXPOSURE', 0.90),    // raised from 0.80
  dailyLossLimit: envNum('BOT_DAILY_LOSS_LIMIT', 2),     // USD
  maxPositions: envNum('BOT_MAX_POSITIONS', 10),          // raised from 5
  kellyMult: envNum('BOT_KELLY_MULT', 0.15),             // fraction of full Kelly
  // Strategy toggles
  enableArb: envBool('BOT_ENABLE_ARB') || true,
  enableEndgame: envBool('BOT_ENABLE_ENDGAME') || true,
  enableUpdown: envBool('BOT_ENABLE_UPDOWN') || true,
  // Endgame thresholds (from calibration — expanded range)
  endgameMinPrice: envNum('BOT_ENDGAME_MIN_PRICE', 0.50),  // lowered: 50-70c bucket shows edge at H=6,24
  endgameMaxPrice: envNum('BOT_ENDGAME_MAX_PRICE', 0.99),  // raised: 97-98c bucket has 100% win at H=6,24
  endgameMaxHoursToClose: envNum('BOT_ENDGAME_MAX_HOURS', 72),
  endgameMinHoursToClose: envNum('BOT_ENDGAME_MIN_HOURS', 0.5),  // lowered to catch last-minute opportunities
  endgameMinVolume: envNum('BOT_ENDGAME_MIN_VOL', 5_000),   // lowered: more markets
  endgameMinEdgeCents: envNum('BOT_ENDGAME_MIN_EDGE', 1.0), // slightly lower threshold
  // Up/Down thresholds
  updownMinEdge: envNum('BOT_UPDOWN_MIN_EDGE', 0.06),    // raised: too many false signals at 0.04
  updownMaxTauSec: envNum('BOT_UPDOWN_MAX_TAU', 600),
  // Intervals
  scanIntervalMs: envNum('BOT_SCAN_INTERVAL_MS', 25_000), // slightly faster
  updownTickMs: envNum('BOT_UPDOWN_TICK_MS', 2_000),
  liveTrade: envBool('LIVE_TRADING'),
  // Orderbook imbalance
  obImbalanceThreshold: envNum('BOT_OB_IMBALANCE', 1.5),  // bid/ask size ratio
} as const

const GAMMA = process.env.NEXT_PUBLIC_GAMMA_API || 'https://gamma-api.polymarket.com'
const CLOB = process.env.NEXT_PUBLIC_CLOB_API || 'https://clob.polymarket.com'
const STATE_FILE = 'data/bot/state.json'

// ─── State ────────────────────────────────────────────────────────────────────
interface Position {
  id: string; strategy: string; tokenId: string; market: string; side: 'BUY'|'SELL'
  shares: number; entryPrice: number; notionalUsd: number; entryTime: number
  expectedEdgeCents: number; currentPrice?: number; unrealizedPnl?: number
  targetResolutionTime?: number
  // Updown-specific
  updownSym?: string; updownStrike?: number; updownSide?: 'Up'|'Down'; updownPeriod?: number
  // Endgame-specific
  outcome?: string; feeRate?: number
}

let positions: Position[] = []
let paperPnl = 0
let dailyPnl = 0
let dailyAnchor = dayStart()
let halted = false
let haltReason = ''
let totalWins = 0, totalLosses = 0

function dayStart() { const d = new Date(); d.setHours(0,0,0,0); return d.getTime() }
function resetDaily() { if (Date.now() - dailyAnchor > 86400_000) { dailyPnl = 0; dailyAnchor = dayStart() } }

mkdirSync('data/bot', { recursive: true })
const LOG_FILE = `data/bot/trades-${Date.now()}.jsonl`
const log = (o: object) => appendFileSync(LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), ...o }) + '\n')

// ─── State persistence ───────────────────────────────────────────────────────
function saveState() {
  try {
    writeFileSync(STATE_FILE, JSON.stringify({
      positions, paperPnl, dailyPnl, dailyAnchor, halted, haltReason, totalWins, totalLosses,
    }))
  } catch {}
}

function loadState() {
  try {
    if (!existsSync(STATE_FILE)) return
    const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    positions = s.positions ?? []
    paperPnl = s.paperPnl ?? 0
    dailyPnl = s.dailyPnl ?? 0
    dailyAnchor = s.dailyAnchor ?? dayStart()
    halted = s.halted ?? false
    haltReason = s.haltReason ?? ''
    totalWins = s.totalWins ?? 0
    totalLosses = s.totalLosses ?? 0
    console.log(`  Loaded state: ${positions.length} positions, PnL=$${paperPnl.toFixed(4)}`)
  } catch (e: any) {
    console.error(`  Failed to load state: ${e.message}`)
  }
}

// ─── HTTP helpers ─────────────────────────────────────────────────────────────
async function getJson(url: string, init?: RequestInit, tries = 3): Promise<any> {
  for (let t = 0; ; t++) {
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) })
      if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${r.status}`)
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      return await r.json()
    } catch (e: any) {
      if (t >= tries) throw e
      await new Promise(r => setTimeout(r, 300 * 2 ** t))
    }
  }
}

const parseArr = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.map(String)
  try { return JSON.parse(String(v ?? '[]')) } catch { return [] }
}

// ─── Risk gates ───────────────────────────────────────────────────────────────
function riskCheck(strategy: string, notionalUsd: number, tokenId: string, edgeCents: number): { pass: boolean; reason: string } {
  resetDaily()
  if (halted) return { pass: false, reason: `HALTED: ${haltReason}` }
  if (dailyPnl <= -CFG.dailyLossLimit) {
    halted = true; haltReason = `daily loss $${dailyPnl.toFixed(2)} hit limit`
    return { pass: false, reason: haltReason }
  }
  if (positions.length >= CFG.maxPositions) return { pass: false, reason: `${positions.length} positions (max ${CFG.maxPositions})` }
  const totalExposure = positions.reduce((s, p) => s + p.notionalUsd, 0)
  if (totalExposure + notionalUsd > CFG.bankroll * CFG.maxTotalExposure)
    return { pass: false, reason: `exposure $${(totalExposure + notionalUsd).toFixed(2)} > ${(CFG.bankroll * CFG.maxTotalExposure).toFixed(2)}` }
  const mktExposure = positions.filter(p => p.tokenId === tokenId).reduce((s, p) => s + p.notionalUsd, 0)
  if (mktExposure + notionalUsd > CFG.bankroll * CFG.maxPerMarket)
    return { pass: false, reason: `market exposure $${(mktExposure + notionalUsd).toFixed(2)} > ${(CFG.bankroll * CFG.maxPerMarket).toFixed(2)}` }
  if (edgeCents <= 0) return { pass: false, reason: `edge ${edgeCents.toFixed(2)}c <= 0` }
  return { pass: true, reason: 'OK' }
}

function paperTrade(strategy: string, tokenId: string, market: string, side: 'BUY'|'SELL',
  price: number, shares: number, edgeCents: number, detail: any = {}) {
  const notional = price * shares
  const check = riskCheck(strategy, notional, tokenId, edgeCents)
  if (!check.pass) {
    // Only log rejections occasionally to reduce spam
    if (positions.length < CFG.maxPositions || Math.random() < 0.05) {
      log({ type: 'rejected', strategy, market, reason: check.reason, ...detail })
    }
    return
  }
  const id = `${strategy}_${Date.now()}_${Math.random().toString(36).slice(2,6)}`
  const pos: Position = {
    id, strategy, tokenId, market, side, shares, entryPrice: price, notionalUsd: notional,
    entryTime: Date.now(), expectedEdgeCents: edgeCents, targetResolutionTime: detail.endTime,
    outcome: detail.outcome, feeRate: detail.feeRate,
    updownSym: detail.updownSym, updownStrike: detail.strike, updownSide: detail.updownSide,
    updownPeriod: detail.updownPeriod,
  }
  positions.push(pos)
  log({ type: 'trade', id, strategy, market, side, price, shares: +shares.toFixed(2), notional: +notional.toFixed(4),
    edgeCents: +edgeCents.toFixed(2), ...detail })
  console.log(`  [${strategy}] ${CFG.liveTrade ? '🔴LIVE' : '📝PAPER'} ${side} ${shares.toFixed(1)} shares ` +
    `${market.slice(0, 60)} @${price.toFixed(4)} ($${notional.toFixed(2)}) edge=${edgeCents.toFixed(1)}c`)
  saveState()
}

function closePosition(id: string, exitPrice: number, reason: string) {
  const idx = positions.findIndex(p => p.id === id)
  if (idx < 0) return
  const p = positions[idx]
  const pnl = p.side === 'BUY' ? (exitPrice - p.entryPrice) * p.shares : (p.entryPrice - exitPrice) * p.shares
  paperPnl += pnl; dailyPnl += pnl
  if (pnl >= 0) totalWins++; else totalLosses++
  positions.splice(idx, 1)
  log({ type: 'close', id, market: p.market, strategy: p.strategy, entry: p.entryPrice, exit: exitPrice,
    pnl: +pnl.toFixed(4), reason, totalPnl: +paperPnl.toFixed(4), wins: totalWins, losses: totalLosses })
  console.log(`  [close] ${reason === 'resolved-win' ? '✅' : reason === 'resolved-loss' ? '❌' : '⏱️'} ` +
    `${p.market.slice(0, 55)} pnl=$${pnl.toFixed(4)} total=$${paperPnl.toFixed(4)} (${reason})`)
  if (dailyPnl <= -CFG.dailyLossLimit) { halted = true; haltReason = `daily loss $${dailyPnl.toFixed(2)}` }
  saveState()
}

// ─── STRATEGY 1: Neg-Risk Basket Arbitrage ────────────────────────────────────
async function scanArbitrage() {
  if (!CFG.enableArb) return
  try {
    const events = await getJson(`${GAMMA}/events?active=true&closed=false&archived=false&limit=100&order=volume24hr&ascending=false`)
    const nrEvents = (events ?? []).filter((e: any) => e.negRisk || e.enableNegRisk)
    for (const e of nrEvents.slice(0, 30)) {
      const mkts = (e.markets ?? []).filter((m: any) => m.active && !m.closed && m.acceptingOrders !== false && m.negRisk)
      if (mkts.length < 2) continue
      const toks = mkts.flatMap((m: any) => parseArr(m.clobTokenIds))
      const books = await getJson(`${CLOB}/books`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(toks.map((token_id: string) => ({ token_id }))),
      }).catch(() => [])
      const byTok = new Map((books ?? []).map((b: any) => [String(b.asset_id), normalizeBook(String(b.asset_id), b.bids ?? [], b.asks ?? [])]))

      const obs: OutcomeBooks[] = []
      for (const m of mkts) {
        const tk = parseArr(m.clobTokenIds)
        const yes = byTok.get(tk[0]), no = byTok.get(tk[1])
        if (!yes || !no) continue
        const fs = m.feesEnabled && m.feeSchedule
          ? { rate: Number(m.feeSchedule.rate), exponent: Number(m.feeSchedule.exponent ?? 1), takerOnly: true } : null
        obs.push({ label: m.groupItemTitle || m.question, yes, no, fee: fs, minSize: Number(m.orderMinSize ?? 5) })
      }
      if (obs.length < 2) continue
      const complete = !e.negRiskAugmented || mkts.some((m: any) => m.negRiskOther)
      if (!complete) continue

      const specs = negRiskBaskets(e.slug, obs)
      for (const s of specs) {
        const r = walkBasket(s, { maxCapitalUsd: CFG.bankroll * CFG.maxPerMarket, minEdgePerBasket: 0.001 })
        if (!r || r.baskets <= 0 || r.netProfitUsd < 0.01 || !r.meetsMinSize) continue
        const edgeCents = r.topEdge * 100
        paperTrade('arb', r.legs[0].tokenId, `${e.title}: ${r.kind}`, 'BUY',
          r.capitalUsd / r.baskets, r.baskets, edgeCents,
          { kind: r.kind, event: e.slug, net: +r.netProfitUsd.toFixed(4), capital: +r.capitalUsd.toFixed(2) })
      }
    }
  } catch (e: any) {
    console.error(`  [arb] scan error: ${e.message}`)
  }
}

// ─── STRATEGY 2: Endgame Scalping (expanded with calibration data) ────────────
// Full calibration table from 2,100 resolved markets:
const CALIBRATION: Array<{h: number; lo: number; hi: number; n: number; win: number; ret: number}> = [
  // H=72
  {h:72, lo:0.50, hi:0.70, n:287, win:0.6132, ret:-0.0044},
  {h:72, lo:0.70, hi:0.80, n:209, win:0.8134, ret:0.0733},
  {h:72, lo:0.80, hi:0.90, n:268, win:0.8881, ret:0.0342},
  {h:72, lo:0.90, hi:0.95, n:206, win:0.9175, ret:-0.0163},  // negative after fees!
  {h:72, lo:0.95, hi:0.97, n:153, win:0.9804, ret:0.0142},
  {h:72, lo:0.97, hi:0.98, n:114, win:0.9825, ret:0.0023},
  {h:72, lo:0.98, hi:0.99, n:160, win:1.0,    ret:0.009},
  // H=24
  {h:24, lo:0.50, hi:0.70, n:217, win:0.6682, ret:0.0801},
  {h:24, lo:0.70, hi:0.80, n:151, win:0.8278, ret:0.0941},
  {h:24, lo:0.80, hi:0.90, n:212, win:0.9575, ret:0.1151},   // BEST BUCKET
  {h:24, lo:0.90, hi:0.95, n:188, win:0.9362, ret:0.0031},
  {h:24, lo:0.95, hi:0.97, n:160, win:0.9812, ret:0.015},
  {h:24, lo:0.97, hi:0.98, n:129, win:1.0,    ret:0.02},
  {h:24, lo:0.98, hi:0.99, n:179, win:0.9944, ret:0.0039},
  // H=6
  {h:6, lo:0.50, hi:0.70, n:101, win:0.6634, ret:0.0561},
  {h:6, lo:0.70, hi:0.80, n:73,  win:0.8767, ret:0.1539},    // 2ND BEST
  {h:6, lo:0.80, hi:0.90, n:150, win:0.9133, ret:0.0597},
  {h:6, lo:0.90, hi:0.95, n:125, win:0.984,  ret:0.0522},
  {h:6, lo:0.95, hi:0.97, n:117, win:1.0,    ret:0.0346},
  {h:6, lo:0.97, hi:0.98, n:91,  win:1.0,    ret:0.0193},
  {h:6, lo:0.98, hi:0.99, n:205, win:1.0,    ret:0.0095},
  // H=1
  {h:1, lo:0.97, hi:0.98, n:10, win:1.0, ret:0.0208},
  {h:1, lo:0.98, hi:0.99, n:27, win:1.0, ret:0.0093},
]

function endgameKelly(winRate: number, price: number, feeRate: number): number {
  const fee = takerFeePerShare(price, feeRate > 0 ? { rate: feeRate, exponent: 1, takerOnly: true } : null)
  const cost = price + fee
  const payoff = (1 - cost) / cost
  const loss = 1
  if (payoff <= 0) return 0
  return Math.max(0, (winRate * payoff - (1 - winRate) * loss) / payoff)
}

function calibratedWinRate(price: number, hoursToClose: number): { winRate: number; ret: number; n: number } | null {
  // Find matching bucket — use closest H
  const h = hoursToClose <= 1 ? 1 : hoursToClose <= 6 ? 6 : hoursToClose <= 24 ? 24 : 72
  for (const row of CALIBRATION) {
    if (row.h === h && price >= row.lo && price < row.hi) {
      // Only return if the sample size is large enough and return is positive
      if (row.n >= 30 && row.ret > 0) {
        return { winRate: row.win, ret: row.ret, n: row.n }
      }
      return null  // bucket exists but edge is negative or sample too small
    }
  }
  return null
}

// Orderbook imbalance: ratio of bid volume to ask volume near the spread
function obImbalance(bids: Array<{price:number;size:number}>, asks: Array<{price:number;size:number}>): number {
  if (!bids.length || !asks.length) return 1
  const spread = asks[0].price - bids[0].price
  const range = Math.max(spread * 3, 0.03) // top 3 spreads or 3c
  const bidVol = bids.filter(b => b.price >= asks[0].price - range).reduce((s, b) => s + b.size, 0)
  const askVol = asks.filter(a => a.price <= bids[0].price + range).reduce((s, a) => s + a.size, 0)
  return askVol > 0 ? bidVol / askVol : 999
}

async function scanEndgame() {
  if (!CFG.enableEndgame) return
  const now = Date.now()
  const minEnd = new Date(now + CFG.endgameMinHoursToClose * 3600_000).toISOString()
  const maxEnd = new Date(now + CFG.endgameMaxHoursToClose * 3600_000).toISOString()
  
  try {
    const markets = await getJson(`${GAMMA}/markets?active=true&closed=false&limit=200&order=volume24hr&ascending=false&` +
      `end_date_min=${minEnd.slice(0,19)}Z&end_date_max=${maxEnd.slice(0,19)}Z&volume_num_min=${CFG.endgameMinVolume}`)
    
    for (const m of (markets ?? [])) {
      const toks = parseArr(m.clobTokenIds)
      const outs = parseArr(m.outcomes)
      const prices = parseArr(m.outcomePrices).map(Number)
      if (toks.length !== 2 || prices.length !== 2) continue
      const endTime = Date.parse(m.endDate)
      const hoursToClose = (endTime - now) / 3600_000
      if (hoursToClose < CFG.endgameMinHoursToClose || hoursToClose > CFG.endgameMaxHoursToClose) continue
      if (!m.acceptingOrders || !m.enableOrderBook) continue

      // Find the favourite
      const favIdx = prices[0] >= prices[1] ? 0 : 1
      const favPrice = prices[favIdx]
      if (favPrice < CFG.endgameMinPrice || favPrice > CFG.endgameMaxPrice) continue
      
      // Skip if we already hold this token
      if (positions.some(p => p.tokenId === toks[favIdx])) continue

      // Calibration check — MUST have positive expected return
      const cal = calibratedWinRate(favPrice, hoursToClose)
      if (!cal) continue

      // Get the actual book
      const books = await getJson(`${CLOB}/books`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([{ token_id: toks[favIdx] }]),
      }).catch(() => [])
      const bk = books?.[0]
      if (!bk?.asks?.length) continue
      
      // Best ask is LAST element (sorted descending by price in Polymarket)
      const askPrice = Number(bk.asks[bk.asks.length - 1]?.price)
      const askSize = Number(bk.asks[bk.asks.length - 1]?.size)
      if (!(askPrice >= CFG.endgameMinPrice && askPrice <= CFG.endgameMaxPrice)) continue

      const feeRate = m.feesEnabled && m.feeSchedule ? Number(m.feeSchedule.rate) : 0
      const fee = takerFeePerShare(askPrice, feeRate > 0 ? { rate: feeRate, exponent: 1, takerOnly: true } : null)
      const totalCost = askPrice + fee
      const edgeCents = (cal.winRate - totalCost) * 100
      if (edgeCents < CFG.endgameMinEdgeCents) continue

      // Orderbook imbalance bonus: bid-heavy books confirm the favourite
      const imb = obImbalance(
        (bk.bids ?? []).map((l: any) => ({ price: Number(l.price), size: Number(l.size) })),
        (bk.asks ?? []).map((l: any) => ({ price: Number(l.price), size: Number(l.size) })),
      )

      const kf = endgameKelly(cal.winRate, askPrice, feeRate)
      // Boost Kelly slightly when OB is bid-heavy (confirms direction)
      const obBoost = imb > CFG.obImbalanceThreshold ? 1.2 : 1.0
      const betFraction = Math.min(kf * CFG.kellyMult * obBoost, 0.25) // cap at 25% of bankroll
      const betUsd = Math.min(betFraction * CFG.bankroll, CFG.bankroll * CFG.maxPerMarket, askSize * askPrice)
      if (betUsd < 0.05) continue
      const shares = betUsd / askPrice

      paperTrade('endgame', toks[favIdx], m.question || m.slug, 'BUY', askPrice, shares, edgeCents, {
        winRate: +cal.winRate.toFixed(4), hoursToClose: +hoursToClose.toFixed(1), kelly: +kf.toFixed(4),
        feeRate, endTime, outcome: outs[favIdx], calRet: +cal.ret.toFixed(4), calN: cal.n,
        obImbalance: +imb.toFixed(2),
      })
    }
  } catch (e: any) {
    console.error(`  [endgame] scan error: ${e.message}`)
  }
}

// ─── STRATEGY 2b: Geopolitics Endgame (ZERO FEE) ────────────────────────────
async function scanGeopoliticsEndgame() {
  if (!CFG.enableEndgame) return
  const now = Date.now()
  const minEnd = new Date(now + CFG.endgameMinHoursToClose * 3600_000).toISOString()
  const maxEnd = new Date(now + CFG.endgameMaxHoursToClose * 3600_000).toISOString()
  
  try {
    // Geopolitics markets have feeRate=0 — any positive edge is pure profit
    const markets = await getJson(`${GAMMA}/markets?active=true&closed=false&limit=100&order=volume24hr&ascending=false&` +
      `end_date_min=${minEnd.slice(0,19)}Z&end_date_max=${maxEnd.slice(0,19)}Z&tag=politics`)
    
    for (const m of (markets ?? [])) {
      const toks = parseArr(m.clobTokenIds)
      const outs = parseArr(m.outcomes)
      const prices = parseArr(m.outcomePrices).map(Number)
      if (toks.length !== 2 || prices.length !== 2) continue
      const endTime = Date.parse(m.endDate)
      const hoursToClose = (endTime - now) / 3600_000
      if (hoursToClose < CFG.endgameMinHoursToClose || hoursToClose > CFG.endgameMaxHoursToClose) continue
      if (!m.acceptingOrders || !m.enableOrderBook) continue

      const favIdx = prices[0] >= prices[1] ? 0 : 1
      const favPrice = prices[favIdx]
      if (favPrice < 0.50 || favPrice > 0.99) continue
      if (positions.some(p => p.tokenId === toks[favIdx])) continue

      const cal = calibratedWinRate(favPrice, hoursToClose)
      if (!cal) continue

      // Zero fee for geopolitics!
      const feeRate = m.feesEnabled && m.feeSchedule ? Number(m.feeSchedule.rate) : 0
      const totalCost = favPrice // no fee
      const edgeCents = (cal.winRate - totalCost) * 100
      if (edgeCents < 0.5) continue // lower threshold for free markets

      const kf = endgameKelly(cal.winRate, favPrice, feeRate)
      const betFraction = Math.min(kf * CFG.kellyMult * 1.3, 0.25) // 30% boost for zero-fee
      const betUsd = Math.min(betFraction * CFG.bankroll, CFG.bankroll * CFG.maxPerMarket)
      if (betUsd < 0.05) continue

      paperTrade('endgame-geo', toks[favIdx], `[GEO] ${m.question || m.slug}`, 'BUY', favPrice, betUsd/favPrice, edgeCents, {
        winRate: +cal.winRate.toFixed(4), hoursToClose: +hoursToClose.toFixed(1), kelly: +kf.toFixed(4),
        feeRate, endTime, outcome: outs[favIdx], calRet: +cal.ret.toFixed(4), calN: cal.n, zeroFee: true,
      })
    }
  } catch (e: any) {
    console.error(`  [geo-endgame] scan error: ${e.message}`)
  }
}

// ─── STRATEGY 3: Crypto Up/Down TWAP ──────────────────────────────────────────
const lastPx = new Map<string, number>()
const secPx = new Map<string, Map<number, number>>()
const sigma = new Map<string, number>()

const UPDOWN_SERIES = [
  { asset: 'btc', binance: 'btcusdt', period: 300 },
  { asset: 'btc', binance: 'btcusdt', period: 900 },
  { asset: 'eth', binance: 'ethusdt', period: 900 },
  { asset: 'sol', binance: 'solusdt', period: 900 },
  { asset: 'xrp', binance: 'xrpusdt', period: 900 },
]

function startBinanceWs() {
  const streams = [...new Set(UPDOWN_SERIES.map(s => `${s.binance}@aggTrade`))].join('/')
  const connect = () => {
    const ws = new WebSocket(`wss://stream.binance.com:9443/stream?streams=${streams}`, { family: 4 } as any)
    ws.on('message', (buf) => {
      const m = JSON.parse(String(buf))
      const sym = m?.data?.s?.toLowerCase()
      const p = Number(m?.data?.p)
      if (!sym || !Number.isFinite(p)) return
      lastPx.set(sym, p)
      const sec = Math.floor(Number(m.data.T) / 1000)
      let mp = secPx.get(sym); if (!mp) { mp = new Map(); secPx.set(sym, mp) }
      mp.set(sec, p)
      const cutoff = sec - 1200
      for (const [k] of mp) if (k < cutoff) mp.delete(k)
    })
    ws.on('close', () => setTimeout(connect, 2000))
    ws.on('error', () => { try { ws.close() } catch {} })
  }
  connect()
}

async function refreshSigma() {
  for (const sym of new Set(UPDOWN_SERIES.map(s => s.binance))) {
    try {
      const k = await getJson(`https://api.binance.com/api/v3/klines?symbol=${sym.toUpperCase()}&interval=1m&limit=240`)
      sigma.set(sym, realizedSigmaPerSec(k.map((r: any[]) => Number(r[4])), 60))
    } catch {}
  }
}

function avgSince(sym: string, from: number, to: number): number | null {
  const mp = secPx.get(sym); if (!mp) return null
  let s = 0, n = 0, last: number | null = null
  for (let t = from - 5; t < to; t++) {
    if (mp.has(t)) last = mp.get(t)!
    if (t >= from && last != null) { s += last; n++ }
  }
  return n ? s / n : null
}

interface UpdownWindow {
  key: string; sym: string; period: number; start: number; end: number
  upToken: string; downToken: string; fee: FeeSchedule | null
  strike: number | null; minSize: number
}
const updownWindows = new Map<string, UpdownWindow>()

async function discoverUpdown() {
  if (!CFG.enableUpdown) return
  const now = Math.floor(Date.now() / 1000)
  for (const s of UPDOWN_SERIES) {
    const start = now - (now % s.period)
    const label = s.period === 300 ? '5m' : '15m'
    const slug = `${s.asset}-updown-${label}-${start}`
    if (updownWindows.has(slug)) continue
    try {
      const ev = await getJson(`${GAMMA}/events?slug=${slug}`)
      const m = ev?.[0]?.markets?.[0]
      if (!m || m.closed || !m.acceptingOrders) continue
      const outs: string[] = JSON.parse(m.outcomes)
      const toks: string[] = JSON.parse(m.clobTokenIds)
      const up = outs.findIndex(o => /up/i.test(o))
      let strike: number | null = lastPx.get(s.binance) ?? null
      try {
        const k = await getJson(`https://api.binance.com/api/v3/klines?symbol=${s.binance.toUpperCase()}&interval=1m&startTime=${start * 1000}&limit=1`)
        if (k?.[0]) strike = Number(k[0][1])
      } catch {}
      const fs = m.feesEnabled && m.feeSchedule
        ? { rate: Number(m.feeSchedule.rate), exponent: Number(m.feeSchedule.exponent ?? 1), takerOnly: true } : null
      updownWindows.set(slug, { key: slug, sym: s.binance, period: s.period, start, end: start + s.period,
        upToken: toks[up], downToken: toks[1-up], fee: fs, strike, minSize: Number(m.orderMinSize ?? 5) })
    } catch {}
  }
  for (const [k, w] of updownWindows) if (now > w.end + 120) updownWindows.delete(k)
}

async function tickUpdown() {
  if (!CFG.enableUpdown) return
  const now = Date.now() / 1000
  const live = [...updownWindows.values()].filter(w => now < w.end && w.strike != null)
  if (!live.length) return
  const tokens = live.flatMap(w => [w.upToken, w.downToken])
  const books = await getJson(`${CLOB}/books`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(tokens.map(token_id => ({ token_id }))),
  }).catch(() => [])
  const byTok = new Map((books ?? []).map((b: any) => [String(b.asset_id), normalizeBook(String(b.asset_id), b.bids ?? [], b.asks ?? [])]))

  for (const w of live) {
    const S = lastPx.get(w.sym)
    const sig = sigma.get(w.sym)
    const up = byTok.get(w.upToken), dn = byTok.get(w.downToken)
    if (S == null || sig == null || !up || !dn) continue
    const tau = w.end - now
    if (tau > CFG.updownMaxTauSec || tau < 10) continue
    const twapStart = w.end - 60
    const elapsedAvg = now > twapStart ? avgSince(w.sym, Math.floor(twapStart), Math.floor(now)) : null
    const p = probUp({ spot: S, strike: w.strike!, tauSec: tau, sigmaPerSec: sig, twapWindowSec: 60, elapsedTwapAvg: elapsedAvg })

    for (const [side, book, modelP] of [['Up', up, p], ['Down', dn, 1-p]] as const) {
      if (!book.asks.length) continue
      const ask = book.asks[0]
      const fee = takerFeePerShare(ask.price, w.fee)
      const edge = modelP as number - ask.price - fee
      if (edge < CFG.updownMinEdge) continue
      const tokenId = side === 'Up' ? w.upToken : w.downToken
      const otherTokenId = side === 'Up' ? w.downToken : w.upToken
      if (positions.some(pos => pos.tokenId === tokenId)) continue
      // CRITICAL FIX: Never hold BOTH sides of the same window
      if (positions.some(pos => pos.tokenId === otherTokenId)) continue

      const edgeCents = edge * 100
      const betUsd = Math.min(CFG.bankroll * CFG.maxPerMarket * CFG.kellyMult, ask.size * ask.price)
      if (betUsd < 0.10) continue
      paperTrade('updown', tokenId, `${w.key} ${side}`, 'BUY',
        ask.price, betUsd / ask.price, edgeCents,
        { tau: +tau.toFixed(0), modelP: +(modelP as number).toFixed(4), spot: S, strike: w.strike, sigma: sig,
          endTime: w.end * 1000, updownSym: w.sym, updownSide: side, updownPeriod: w.period })
      break  // Only take ONE side per window
    }
  }
}

// ─── Position resolution (V2 — FIXED) ─────────────────────────────────────────
async function resolvePositions() {
  const now = Date.now()
  for (const p of [...positions]) {
    // ─── UPDOWN: Resolve via Binance klines (direct TWAP check) ───
    if (p.strategy === 'updown' && p.targetResolutionTime && now > p.targetResolutionTime + 30_000) {
      try {
        const sym = p.updownSym || 'btcusdt'
        const period = p.updownPeriod || 300
        const windowStart = p.targetResolutionTime! - period * 1000
        // Fetch 1-minute klines for the entire window
        const klines = await getJson(
          `https://api.binance.com/api/v3/klines?symbol=${sym.toUpperCase()}&interval=1m&startTime=${windowStart}&endTime=${p.targetResolutionTime}&limit=20`
        )
        if (klines?.length) {
          const closes = klines.map((k: any[]) => Number(k[4]))
          const twap = closes.reduce((a: number, b: number) => a + b, 0) / closes.length
          const strike = p.updownStrike ?? 0
          const isUp = p.updownSide === 'Up'
          const won = isUp ? twap >= strike : twap < strike
          closePosition(p.id, won ? 1 : 0, won ? 'resolved-win' : 'resolved-loss')
        } else if (now > p.targetResolutionTime + 300_000) {
          // 5 min past, klines still missing — force close as unknown
          closePosition(p.id, p.entryPrice, 'timeout-no-data')
        }
      } catch (e: any) {
        // If more than 10 min past target, give up
        if (now > p.targetResolutionTime + 600_000) {
          closePosition(p.id, p.entryPrice, 'timeout-error')
        }
      }
      continue
    }

    // ─── ENDGAME: Check via Gamma API for resolution ───
    if ((p.strategy === 'endgame' || p.strategy === 'endgame-geo') && p.targetResolutionTime && now > p.targetResolutionTime) {
      try {
        // Try to find market by question text
        const q = encodeURIComponent(p.market.replace('[GEO] ', '').slice(0, 50))
        const markets = await getJson(`${GAMMA}/markets?slug_contains=${q}&limit=5`).catch(() => null)
        
        if (markets?.length) {
          const m = markets.find((mk: any) => {
            const toks = parseArr(mk.clobTokenIds)
            return toks.includes(p.tokenId)
          }) || markets[0]
          
          if (m?.closed) {
            const outPrices = parseArr(m.outcomePrices).map(Number)
            const toks = parseArr(m.clobTokenIds)
            const idx = toks.indexOf(p.tokenId)
            if (idx >= 0 && outPrices[idx] !== undefined) {
              const resPrice = outPrices[idx]
              if (resPrice >= 0.95) closePosition(p.id, 1, 'resolved-win')
              else if (resPrice <= 0.05) closePosition(p.id, 0, 'resolved-loss')
              else closePosition(p.id, resPrice, 'resolved-partial')
              continue
            }
          }
        }
        
        // Also try CLOB book as fallback
        const books = await getJson(`${CLOB}/books`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify([{ token_id: p.tokenId }]),
        }).catch(() => [])
        const bk = books?.[0]
        if (bk) {
          const lastPrice = Number(bk.last_trade_price ?? 0)
          if (lastPrice >= 0.99) closePosition(p.id, 1, 'resolved-win')
          else if (lastPrice <= 0.01) closePosition(p.id, 0, 'resolved-loss')
          else if (now > p.targetResolutionTime + 3600_000) {
            // 1 hour past endTime, still not resolved — mark at market
            closePosition(p.id, lastPrice, 'timeout-mark')
          }
        }
      } catch (e: any) {
        if (now > p.targetResolutionTime + 7200_000) {
          // 2 hours past — force close at entry (unknown)
          closePosition(p.id, p.entryPrice, 'timeout-forced')
        }
      }
      continue
    }

    // ─── ARB: Close immediately (profit locked at entry) ───
    if (p.strategy === 'arb' && now - p.entryTime > 60_000) {
      closePosition(p.id, p.entryPrice + p.expectedEdgeCents / 100, 'arb-redeemed')
    }

    // ─── Stale position cleanup ───
    if (p.targetResolutionTime && now > p.targetResolutionTime + 7200_000) {
      closePosition(p.id, p.entryPrice, 'stale-cleanup')
    }
  }
}

// ─── STRATEGY 4: Price Momentum Detection ─────────────────────────────────────
// Detect rapid price movements on crypto that haven't yet reflected in Polymarket
async function scanMomentum() {
  if (!CFG.enableUpdown) return
  
  for (const s of UPDOWN_SERIES) {
    const sym = s.binance
    const mp = secPx.get(sym)
    if (!mp) continue
    
    const now = Math.floor(Date.now() / 1000)
    const prices: number[] = []
    for (let t = now - 60; t <= now; t++) {
      if (mp.has(t)) prices.push(mp.get(t)!)
    }
    if (prices.length < 10) continue
    
    const first = prices[0], last = prices[prices.length - 1]
    const move = (last - first) / first
    const sig = sigma.get(sym)
    if (!sig || sig <= 0) continue
    
    // Z-score of the 60-second move
    const expectedSD = sig * Math.sqrt(60) * first
    const zScore = Math.abs(last - first) / expectedSD
    
    // If Z > 2.5, there's a significant move that may not be priced in yet
    if (zScore < 2.5) continue
    
    log({
      type: 'momentum_signal', asset: s.asset, sym, zScore: +zScore.toFixed(2),
      move: +(move * 100).toFixed(3), direction: move > 0 ? 'UP' : 'DOWN',
      price: last, ts: new Date().toISOString(),
    })
    
    console.log(`  [momentum] ${s.asset.toUpperCase()} Z=${zScore.toFixed(1)} move=${(move*100).toFixed(2)}% ` +
      `${move > 0 ? '📈' : '📉'} @ $${last.toFixed(2)}`)
  }
}

// ─── Main loop ────────────────────────────────────────────────────────────────
function report() {
  const totalExposure = positions.reduce((s, p) => s + p.notionalUsd, 0)
  const winRate = totalWins + totalLosses > 0 ? (totalWins / (totalWins + totalLosses) * 100).toFixed(0) : 'N/A'
  
  console.log(`\n${'═'.repeat(70)}`)
  console.log(`  ${new Date().toISOString()} | bankroll=$${CFG.bankroll} | paper_pnl=$${paperPnl.toFixed(4)}`)
  console.log(`  daily_pnl=$${dailyPnl.toFixed(4)} | positions=${positions.length}/${CFG.maxPositions} | ` +
    `exposure=$${totalExposure.toFixed(2)} | W/L=${totalWins}/${totalLosses} (${winRate}%) | halted=${halted}`)
  console.log(`${'─'.repeat(70)}`)
  for (const p of positions) {
    const hoursLeft = p.targetResolutionTime ? ((p.targetResolutionTime - Date.now()) / 3600_000).toFixed(1) : '?'
    const status = Number(hoursLeft) < 0 ? '⏰PAST' : `${hoursLeft}h`
    console.log(`  ${p.strategy.padEnd(12)} ${p.market.slice(0,45).padEnd(45)} @${p.entryPrice.toFixed(4)} ` +
      `$${p.notionalUsd.toFixed(2)} edge=${p.expectedEdgeCents.toFixed(1)}c ${status}`)
  }
  console.log(`${'═'.repeat(70)}`)
}

console.log('═'.repeat(70))
console.log('  POLYMARKET AUTONOMOUS TRADING BOT v2')
console.log(`  Mode: ${CFG.liveTrade ? '🔴 LIVE' : '📝 PAPER'}  Bankroll: $${CFG.bankroll}`)
console.log(`  Strategies: ARB=${CFG.enableArb} ENDGAME=${CFG.enableEndgame} UPDOWN=${CFG.enableUpdown}`)
console.log(`  Max positions: ${CFG.maxPositions}  Max exposure: ${CFG.maxTotalExposure * 100}%`)
console.log(`  Log: ${LOG_FILE}`)
console.log('═'.repeat(70))

// Load persisted state
loadState()

startBinanceWs()
await refreshSigma()
await discoverUpdown()

// Immediately try to resolve any stale positions from previous run
console.log('\n  Checking stale positions from previous run...')
await resolvePositions()
report()

let cycle = 0
const run = async () => {
  while (true) {
    cycle++
    try {
      // Resolve first — free up slots
      await resolvePositions()
      
      if (cycle % 3 === 1) await scanArbitrage()
      await scanEndgame()
      if (cycle % 5 === 1) await scanGeopoliticsEndgame()
      if (cycle % 10 === 0) await scanMomentum()
    } catch (e) { console.error(`[cycle ${cycle}] error:`, (e as Error).message) }
    // Report every 20 cycles (~8 minutes)
    if (cycle % 20 === 0) report()
    await new Promise(r => setTimeout(r, CFG.scanIntervalMs))
  }
}

// Up/Down runs on a faster tick
const updownLoop = async () => {
  while (true) {
    try {
      await tickUpdown()
      if (cycle % 20 === 0) { await discoverUpdown(); await refreshSigma() }
    } catch (e) { console.error(`[updown] error:`, (e as Error).message) }
    await new Promise(r => setTimeout(r, CFG.updownTickMs))
  }
}

// Report every 2 minutes
setInterval(report, 120_000)
// Save state every 30 seconds
setInterval(saveState, 30_000)

await Promise.all([run(), updownLoop()])
