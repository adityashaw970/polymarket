// Historical calibration of Polymarket prices near resolution.
//
//   node --dns-result-order=ipv4first scripts/research/calibration.ts --markets 2000 --days 60
//
// Question it answers: if you buy the side priced p at H hours before close,
// how often does it win, and what is the return per dollar after the taker fee
// and half the spread? This is the test of the popular "buy the 95c favourite"
// endgame strategy. Price source is /prices-history (trade-based), so a
// half-spread haircut is applied to approximate paying the ask.

import { mkdirSync, writeFileSync } from 'node:fs'
import { takerFeePerShare } from '../../src/edge/basket.ts'

const GAMMA = 'https://gamma-api.polymarket.com'
const CLOB = 'https://clob.polymarket.com'
const argv = process.argv.slice(2)
const arg = (k: string, d: number) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? Number(argv[i + 1]) : d }
const N_MARKETS = arg('markets', 2000)
const DAYS = arg('days', 60)
const MIN_VOL = arg('minvol', 5000)
const HALF_SPREAD = arg('halfspread', 0.005)
const HORIZONS_H = [72, 24, 6, 1]

async function getJson(url: string): Promise<any> {
  for (let t = 0; ; t++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15_000) })
      if (r.status === 429) throw new Error('429')
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      return await r.json()
    } catch (e) {
      if (t >= 4) throw e
      await new Promise((res) => setTimeout(res, 400 * 2 ** t))
    }
  }
}

interface Closed { slug: string; token: string; end: number; yesWon: boolean; feeRate: number; category: string; volume: number }

async function closedMarkets(): Promise<Closed[]> {
  const out: Closed[] = []
  const since = new Date(Date.now() - DAYS * 86400_000).toISOString().slice(0, 10)
  for (let offset = 0; out.length < N_MARKETS && offset < 50_000; offset += 100) {
    const page = await getJson(`${GAMMA}/markets?closed=true&limit=100&offset=${offset}&order=endDate&ascending=false&end_date_min=${since}&volume_num_min=${MIN_VOL}`)
      .catch(() => [])
    if (!Array.isArray(page) || !page.length) break
    for (const m of page) {
      const prices = JSON.parse(m.outcomePrices ?? '[]').map(Number)
      const toks = JSON.parse(m.clobTokenIds ?? '[]')
      if (toks.length !== 2 || prices.length !== 2) continue
      if (!(prices[0] >= 0.99 || prices[1] >= 0.99)) continue // unresolved / 50-50
      const end = Date.parse(m.closedTime ?? m.endDate)
      if (!Number.isFinite(end)) continue
      out.push({
        slug: m.slug, token: toks[0], end, yesWon: prices[0] >= 0.99,
        feeRate: m.feesEnabled && m.feeSchedule ? Number(m.feeSchedule.rate) : 0,
        category: m.feeType ?? 'none', volume: Number(m.volumeNum ?? 0),
      })
    }
  }
  return out.slice(0, N_MARKETS)
}

interface Obs { h: number; p: number; won: boolean; feeRate: number; category: string }

async function main() {
  const markets = await closedMarkets()
  console.log(`closed, resolved binary markets: ${markets.length}`)
  const obs: Obs[] = []
  let cursor = 0, done = 0
  const worker = async () => {
    while (cursor < markets.length) {
      const m = markets[cursor++]
      const startTs = Math.floor(m.end / 1000) - (HORIZONS_H[0] + 2) * 3600
      const hist = await getJson(`${CLOB}/prices-history?market=${m.token}&startTs=${startTs}&endTs=${Math.floor(m.end / 1000)}&fidelity=10`).catch(() => null)
      const pts: { t: number; p: number }[] = hist?.history ?? []
      done++
      if (done % 200 === 0) console.log(`  history ${done}/${markets.length}`)
      if (pts.length < 3) continue
      for (const h of HORIZONS_H) {
        const target = m.end / 1000 - h * 3600
        let best: { t: number; p: number } | null = null
        for (const x of pts) if (x.t <= target && (!best || x.t > best.t)) best = x
        if (!best || target - best.t > 3 * 3600) continue
        // Record from the FAVOURITE's side: it is what an endgame buyer buys.
        const pYes = Number(best.p)
        const favIsYes = pYes >= 0.5
        obs.push({ h, p: favIsYes ? pYes : 1 - pYes, won: favIsYes === m.yesWon, feeRate: m.feeRate, category: m.category })
      }
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker))

  const buckets = [[0.5, 0.7], [0.7, 0.8], [0.8, 0.9], [0.9, 0.95], [0.95, 0.97], [0.97, 0.98], [0.98, 0.99], [0.99, 0.995], [0.995, 1.0001]]
  const rows: any[] = []
  for (const h of HORIZONS_H) {
    console.log(`\nH = ${h}h before close`)
    console.log('  bucket        n     avg p   win%    edge(c)   ret/$ after fee+half-spread   95% CI on win%')
    for (const [lo, hi] of buckets) {
      const xs = obs.filter((o) => o.h === h && o.p >= lo && o.p < hi)
      if (xs.length < 10) continue
      const n = xs.length
      const avgP = xs.reduce((s, o) => s + o.p, 0) / n
      const wins = xs.filter((o) => o.won).length
      const w = wins / n
      const ret = xs.reduce((s, o) => {
        const ask = Math.min(0.999, o.p + HALF_SPREAD)
        const cost = ask + takerFeePerShare(ask, o.feeRate ? { rate: o.feeRate, exponent: 1, takerOnly: true } : null)
        return s + ((o.won ? 1 : 0) - cost) / cost
      }, 0) / n
      const se = Math.sqrt(w * (1 - w) / n)
      const row = { h, bucket: `${lo}-${hi}`, n, avgP: +avgP.toFixed(4), win: +w.toFixed(4), edgeCents: +((w - avgP) * 100).toFixed(2), retPerDollar: +ret.toFixed(4), ci: [+(w - 1.96 * se).toFixed(4), +(w + 1.96 * se).toFixed(4)] }
      rows.push(row)
      console.log(`  ${row.bucket.padEnd(12)} ${String(n).padStart(5)}   ${avgP.toFixed(4)}  ${(w * 100).toFixed(2).padStart(6)}  ${row.edgeCents.toFixed(2).padStart(7)}    ${ret.toFixed(4).padStart(8)}                     [${(row.ci[0] * 100).toFixed(1)}, ${(row.ci[1] * 100).toFixed(1)}]`)
    }
  }
  mkdirSync('data/research', { recursive: true })
  const f = `data/research/calibration-${Date.now()}.json`
  writeFileSync(f, JSON.stringify({ markets: markets.length, obs: obs.length, rows }, null, 2))
  console.log(`\nwrote ${f}`)
}

await main()
