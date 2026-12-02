// Live edge probe for the short-duration crypto Up/Down markets.
//
//   node --dns-result-order=ipv4first scripts/research/probe-updown.ts --minutes 90
//
// For every live window (BTC 5m/15m, ETH/SOL/XRP 15m) it:
//   1. streams Binance trades as the reference price,
//   2. prices P(Up) with a Brownian model of the 60s Chainlink TWAP the market
//      resolves on (see src/edge/updown-model.ts),
//   3. polls both outcome books once a second and logs every moment where
//      model value - ask - taker fee > threshold,
//   4. after the window closes, reads the official outcome from Gamma and
//      scores every logged signal as if $1 had been bought at the ask.
//
// Nothing is traded. The output is the measured hit-rate and P&L per signal —
// the only evidence that should decide whether this edge is real.

import { mkdirSync, appendFileSync } from 'node:fs'
import WebSocket from 'ws'
import { probUp, realizedSigmaPerSec } from '../../src/edge/updown-model.ts'
import { takerFeePerShare, normalizeBook, type FeeSchedule } from '../../src/edge/basket.ts'

const GAMMA = 'https://gamma-api.polymarket.com'
const CLOB = 'https://clob.polymarket.com'
const argv = process.argv.slice(2)
const arg = (k: string, d: number) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? Number(argv[i + 1]) : d }
const MINUTES = arg('minutes', 60)
const EDGE_MIN = arg('edge', 0.03)

const SERIES: { asset: string; binance: string; period: number }[] = [
  { asset: 'btc', binance: 'btcusdt', period: 300 },
  { asset: 'btc', binance: 'btcusdt', period: 900 },
  { asset: 'eth', binance: 'ethusdt', period: 900 },
  { asset: 'sol', binance: 'solusdt', period: 900 },
  { asset: 'xrp', binance: 'xrpusdt', period: 900 },
]

async function getJson(url: string, init?: RequestInit): Promise<any> {
  for (let t = 0; ; t++) {
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      return await r.json()
    } catch (e) {
      if (t >= 3) throw e
      await new Promise((res) => setTimeout(res, 300 * 2 ** t))
    }
  }
}

// ---------------------------------------------------------------- reference price
const lastPx = new Map<string, number>()
/** Per-second last price, for TWAP-so-far. */
const secPx = new Map<string, Map<number, number>>()
const sigma = new Map<string, number>()

function startBinance() {
  const streams = [...new Set(SERIES.map((s) => `${s.binance}@aggTrade`))].join('/')
  const connect = () => {
    const ws = new WebSocket(`wss://stream.binance.com:9443/stream?streams=${streams}`, { family: 4 } as any)
    ws.on('message', (buf) => {
      const m = JSON.parse(String(buf))
      const sym = m?.data?.s?.toLowerCase()
      const p = Number(m?.data?.p)
      if (!sym || !Number.isFinite(p)) return
      lastPx.set(sym, p)
      const sec = Math.floor(Number(m.data.T) / 1000)
      let mp = secPx.get(sym)
      if (!mp) { mp = new Map(); secPx.set(sym, mp) }
      mp.set(sec, p)
    })
    ws.on('close', () => setTimeout(connect, 1000))
    ws.on('error', () => ws.close())
  }
  connect()
}

async function refreshSigma() {
  for (const sym of new Set(SERIES.map((s) => s.binance))) {
    try {
      const k = await getJson(`https://api.binance.com/api/v3/klines?symbol=${sym.toUpperCase()}&interval=1m&limit=240`)
      sigma.set(sym, realizedSigmaPerSec(k.map((r: any[]) => Number(r[4])), 60))
    } catch { /* keep previous */ }
  }
}

async function startPrice(sym: string, startSec: number): Promise<number | null> {
  const k = await getJson(`https://api.binance.com/api/v3/klines?symbol=${sym.toUpperCase()}&interval=1m&startTime=${startSec * 1000}&limit=1`)
  return k?.[0] ? Number(k[0][1]) : null
}

/** Mean of per-second prices in [from, to). */
function avgSince(sym: string, from: number, to: number): number | null {
  const mp = secPx.get(sym)
  if (!mp) return null
  let s = 0, n = 0, last: number | null = null
  for (let t = from - 5; t < to; t++) {
    if (mp.has(t)) last = mp.get(t)!
    if (t >= from && last != null) { s += last; n++ }
  }
  return n ? s / n : null
}

// ---------------------------------------------------------------- windows
interface Win {
  key: string; asset: string; sym: string; period: number; start: number; end: number
  slug: string; upToken: string; downToken: string; fee: FeeSchedule | null
  strike: number | null; signals: any[]; resolved?: 'Up' | 'Down'
}
const windows = new Map<string, Win>()

async function discover() {
  const now = Math.floor(Date.now() / 1000)
  for (const s of SERIES) {
    const start = now - (now % s.period)
    const label = s.period === 300 ? '5m' : '15m'
    const slug = `${s.asset}-updown-${label}-${start}`
    if (windows.has(slug)) continue
    try {
      const ev = await getJson(`${GAMMA}/events?slug=${slug}`)
      const m = ev?.[0]?.markets?.[0]
      if (!m) continue
      const outs: string[] = JSON.parse(m.outcomes)
      const toks: string[] = JSON.parse(m.clobTokenIds)
      const up = outs.findIndex((o) => /up/i.test(o))
      windows.set(slug, {
        key: slug, asset: s.asset, sym: s.binance, period: s.period, start, end: start + s.period, slug,
        upToken: toks[up], downToken: toks[1 - up],
        fee: m.feesEnabled && m.feeSchedule ? { rate: Number(m.feeSchedule.rate), exponent: Number(m.feeSchedule.exponent ?? 1), takerOnly: true } : null,
        strike: await startPrice(s.binance, start).catch(() => null),
        signals: [],
      })
    } catch { /* next tick */ }
  }
}

mkdirSync('data/research', { recursive: true })
const OUT = `data/research/updown-${Date.now()}.jsonl`
const log = (o: object) => appendFileSync(OUT, JSON.stringify(o) + '\n')

const stats = { signals: 0, scored: 0, wins: 0, pnlPerDollar: 0, windowsScored: 0, obs: 0, brierModel: 0, brierMkt: 0 }
const calib: { p: number; mid: number; win: string; tau: number; outcome?: number }[] = []

async function tick() {
  const now = Date.now() / 1000
  const live = [...windows.values()].filter((w) => !w.resolved && now < w.end && w.strike != null)
  if (!live.length) return
  const tokens = live.flatMap((w) => [w.upToken, w.downToken])
  let books: any[] = []
  try {
    books = await getJson(`${CLOB}/books`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(tokens.map((token_id) => ({ token_id }))) })
  } catch { return }
  const byTok = new Map(books.map((b: any) => [String(b.asset_id), normalizeBook(String(b.asset_id), b.bids ?? [], b.asks ?? [])]))

  for (const w of live) {
    const S = lastPx.get(w.sym)
    const sig = sigma.get(w.sym)
    const up = byTok.get(w.upToken), dn = byTok.get(w.downToken)
    if (S == null || sig == null || !up || !dn || !up.asks.length || !dn.asks.length) continue
    const tau = w.end - now
    const twapStart = w.end - 60
    const elapsedAvg = now > twapStart ? avgSince(w.sym, Math.floor(twapStart), Math.floor(now)) : null
    const p = probUp({ spot: S, strike: w.strike!, tauSec: tau, sigmaPerSec: sig, twapWindowSec: 60, elapsedTwapAvg: elapsedAvg })
    const aU = up.asks[0], aD = dn.asks[0]
    const edgeUp = p - aU.price - takerFeePerShare(aU.price, w.fee)
    const edgeDn = (1 - p) - aD.price - takerFeePerShare(aD.price, w.fee)
    const mid = up.bids.length ? (up.bids[0].price + aU.price) / 2 : aU.price

    stats.obs++
    if (Math.floor(now) % 5 === 0) calib.push({ p, mid, win: w.key, tau })

    for (const [side, edge, ask] of [['Up', edgeUp, aU], ['Down', edgeDn, aD]] as const) {
      if (edge < EDGE_MIN) continue
      const s = { ts: Math.round(now), win: w.key, side, tau: +tau.toFixed(1), p: +p.toFixed(4), ask: ask.price, askSize: ask.size,
        edge: +edge.toFixed(4), spot: S, strike: w.strike, sigma: sig }
      w.signals.push(s)
      stats.signals++
      log({ type: 'signal', ...s })
    }
  }
}

async function resolveFinished() {
  const now = Date.now() / 1000
  for (const w of windows.values()) {
    if (w.resolved || now < w.end + 60) continue
    try {
      const ev = await getJson(`${GAMMA}/events?slug=${w.slug}`)
      const m = ev?.[0]?.markets?.[0]
      const prices: number[] = JSON.parse(m?.outcomePrices ?? '[]').map(Number)
      const outs: string[] = JSON.parse(m?.outcomes ?? '[]')
      const iWin = prices.findIndex((x) => x >= 0.99)
      if (iWin < 0) { if (now > w.end + 1800) windows.delete(w.key); continue }
      w.resolved = /up/i.test(outs[iWin]) ? 'Up' : 'Down'
      stats.windowsScored++
      // One position per (window, side): the FIRST signal, as a real bot would take.
      const firstBySide = new Map<string, any>()
      for (const s of w.signals) if (!firstBySide.has(s.side)) firstBySide.set(s.side, s)
      for (const s of firstBySide.values()) {
        const fee = takerFeePerShare(s.ask, w.fee)
        const won = s.side === w.resolved
        const pnl = ((won ? 1 : 0) - s.ask - fee) / (s.ask + fee)
        stats.scored++; if (won) stats.wins++; stats.pnlPerDollar += pnl
        log({ type: 'scored', win: w.key, side: s.side, won, ask: s.ask, tau: s.tau, edge: s.edge, pnlPerDollar: +pnl.toFixed(4) })
      }
      const y = w.resolved === 'Up' ? 1 : 0
      for (const c of calib) if (c.win === w.key && c.outcome == null) {
        c.outcome = y
        stats.brierModel += (c.p - y) ** 2
        stats.brierMkt += (c.mid - y) ** 2
      }
      log({ type: 'resolved', win: w.key, outcome: w.resolved, strike: w.strike, signals: w.signals.length })
    } catch { /* retry later */ }
  }
}

function report() {
  const n = calib.filter((c) => c.outcome != null).length
  console.log(`[${new Date().toISOString()}] windows=${windows.size} scored=${stats.windowsScored} obs=${stats.obs} ` +
    `signals=${stats.signals} positions=${stats.scored} wins=${stats.wins} ` +
    `hit=${stats.scored ? (100 * stats.wins / stats.scored).toFixed(1) : '-'}% ` +
    `avgPnL/$=${stats.scored ? (stats.pnlPerDollar / stats.scored).toFixed(4) : '-'} ` +
    `brier model=${n ? (stats.brierModel / n).toFixed(4) : '-'} market=${n ? (stats.brierMkt / n).toFixed(4) : '-'} (n=${n})`)
}

startBinance()
await refreshSigma()
await discover()
const stopAt = Date.now() + MINUTES * 60_000
const timers = [
  setInterval(() => void tick(), 1000),
  setInterval(() => void discover(), 15_000),
  setInterval(() => void resolveFinished(), 30_000),
  setInterval(() => void refreshSigma(), 600_000),
  setInterval(report, 60_000),
]
while (Date.now() < stopAt) await new Promise((r) => setTimeout(r, 5000))
// Let the last windows resolve before scoring.
timers[0] && clearInterval(timers[0])
const drainUntil = Date.now() + 20 * 60_000
while (Date.now() < drainUntil && [...windows.values()].some((w) => !w.resolved && w.signals.length)) {
  await resolveFinished(); await new Promise((r) => setTimeout(r, 30_000))
}
report()
log({ type: 'summary', ...stats })
console.log(`wrote ${OUT}`)
process.exit(0)
