// Live structural-arbitrage scan across every open Polymarket event.
//
//   node scripts/research/scan-baskets.ts                 one pass
//   node scripts/research/scan-baskets.ts --rounds 30 --interval 60
//
// Writes every positive-edge basket it sees to data/research/baskets-<ts>.jsonl
// so persistence (how long an edge survives) can be measured afterwards.

import { mkdirSync, appendFileSync } from 'node:fs'
import {
  binaryBaskets, negRiskBaskets, normalizeBook, walkBasket,
  type Book, type FeeSchedule, type OutcomeBooks, type BasketResult,
} from '../../src/edge/basket.ts'

const GAMMA = 'https://gamma-api.polymarket.com'
const CLOB = 'https://clob.polymarket.com'

const argv = process.argv.slice(2)
const arg = (k: string, d: number) => {
  const i = argv.indexOf(`--${k}`)
  return i >= 0 ? Number(argv[i + 1]) : d
}
const ROUNDS = arg('rounds', 1)
const INTERVAL_S = arg('interval', 60)
const BANKROLL = arg('bankroll', 5)

async function getJson(url: string, init?: RequestInit, tries = 4): Promise<any> {
  for (let t = 0; ; t++) {
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) })
      if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${r.status}`)
      if (!r.ok) throw new Error(`HTTP ${r.status} ${await r.text()}`)
      return await r.json()
    } catch (e: any) {
      if (t >= tries) throw new Error(`${url.slice(0, 120)}: ${e?.cause?.code ?? e?.message}`)
      await new Promise((res) => setTimeout(res, 500 * 2 ** t))
    }
  }
}

/** Gamma pages occasionally get reset mid-body; retry a failing page as smaller pages. */
async function eventsPage(offset: number, limit: number): Promise<any[]> {
  const url = `${GAMMA}/events?active=true&closed=false&archived=false&limit=${limit}&offset=${offset}`
  try {
    return await getJson(url, undefined, 2)
  } catch (e) {
    if (limit <= 5) { console.warn(`  skip events ${offset}+${limit}: ${(e as Error).message}`); return [] }
    const half = Math.ceil(limit / 2)
    return [...await eventsPage(offset, half), ...await eventsPage(offset + half, limit - half)]
  }
}

const parseArr = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.map(String)
  try { return JSON.parse(String(v ?? '[]')) } catch { return [] }
}

interface Mkt {
  question: string
  label: string
  conditionId: string
  yesToken: string
  noToken: string
  fee: FeeSchedule | null
  minSize: number
  negRisk: boolean
  negRiskOther: boolean
}
interface Evt { slug: string; title: string; negRisk: boolean; augmented: boolean; markets: Mkt[] }

async function fetchUniverse(): Promise<Evt[]> {
  const out: Evt[] = []
  for (let offset = 0; offset < 20_000; offset += 100) {
    const page = await eventsPage(offset, 100)
    if (!Array.isArray(page) || page.length === 0) break
    for (const e of page) {
      const markets: Mkt[] = []
      for (const m of e.markets ?? []) {
        if (m.closed || m.active === false || m.enableOrderBook === false || m.acceptingOrders === false) continue
        const toks = parseArr(m.clobTokenIds)
        const outs = parseArr(m.outcomes)
        if (toks.length !== 2) continue
        const fs = m.feesEnabled && m.feeSchedule
          ? { rate: Number(m.feeSchedule.rate), exponent: Number(m.feeSchedule.exponent ?? 1), takerOnly: m.feeSchedule.takerOnly !== false }
          : null
        // Token order follows `outcomes`; YES is index 0 for Yes/No markets.
        markets.push({
          question: m.question,
          label: m.groupItemTitle || outs[0] || m.question,
          conditionId: m.conditionId,
          yesToken: toks[0],
          noToken: toks[1],
          fee: fs,
          minSize: Number(m.orderMinSize ?? 5),
          negRisk: !!m.negRisk,
          negRiskOther: !!m.negRiskOther,
        })
      }
      if (markets.length) {
        out.push({
          slug: e.slug, title: e.title,
          negRisk: !!(e.negRisk || e.enableNegRisk),
          augmented: !!e.negRiskAugmented,
          markets,
        })
      }
    }
    if (page.length < 100) break
  }
  return out
}

async function fetchBooks(tokens: string[]): Promise<Map<string, Book>> {
  const books = new Map<string, Book>()
  const BATCH = 200
  const batches: string[][] = []
  for (let i = 0; i < tokens.length; i += BATCH) batches.push(tokens.slice(i, i + BATCH))
  let cursor = 0
  const worker = async () => {
    while (cursor < batches.length) {
      const b = batches[cursor++]
      const res = await getJson(`${CLOB}/books`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(b.map((token_id) => ({ token_id }))),
      }).catch((e) => { console.warn(`  books batch failed: ${e.message}`); return [] })
      for (const r of res ?? []) books.set(String(r.asset_id), normalizeBook(String(r.asset_id), r.bids ?? [], r.asks ?? []))
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker))
  return books
}

function summarize(r: BasketResult) {
  return {
    kind: r.kind, key: r.key,
    topEdgeCents: +(r.topEdge * 100).toFixed(3),
    baskets: +r.baskets.toFixed(2),
    netProfitUsd: +r.netProfitUsd.toFixed(4),
    capitalUsd: +r.capitalUsd.toFixed(2),
    feesUsd: +r.feesUsd.toFixed(4),
    meetsMinSize: r.meetsMinSize,
    legs: r.legs.map((l) => `${l.side} ${l.label} ${l.shares.toFixed(1)}@${l.vwap.toFixed(4)}`),
  }
}

async function scanOnce(round: number, outFile: string) {
  const t0 = Date.now()
  const universe = await fetchUniverse()
  const tokens = universe.flatMap((e) => e.markets.flatMap((m) => [m.yesToken, m.noToken]))
  const books = await fetchBooks([...new Set(tokens)])
  const tFetched = Date.now()

  const results: { full: BasketResult; small: BasketResult | null; evt: Evt }[] = []
  const nearMiss: { kind: string; key: string; edgeCents: number }[] = []
  let specCount = 0
  let skippedIncomplete = 0

  for (const e of universe) {
    const ob = (m: Mkt): OutcomeBooks | null => {
      const yes = books.get(m.yesToken)
      const no = books.get(m.noToken)
      return yes && no ? { label: m.label, yes, no, fee: m.fee, minSize: m.minSize } : null
    }
    const specs = []
    for (const m of e.markets) {
      const o = ob(m)
      if (o) specs.push(...binaryBaskets(m.conditionId, o))
    }
    const nrMarkets = e.markets.filter((m) => m.negRisk)
    if (e.negRisk && nrMarkets.length >= 2) {
      // An augmented event is only complete if its explicit "Other" is listed.
      const complete = !e.augmented || nrMarkets.some((m) => m.negRiskOther)
      const obs = nrMarkets.map(ob)
      if (complete && obs.every(Boolean)) specs.push(...negRiskBaskets(e.slug, obs as OutcomeBooks[]))
      else skippedIncomplete++
    }
    for (const s of specs) {
      specCount++
      const full = walkBasket(s)
      if (!full) continue
      if (full.topEdge > -0.005) nearMiss.push({ kind: s.kind, key: s.key, edgeCents: full.topEdge * 100 })
      if (full.baskets > 0) results.push({ full, small: walkBasket(s, { maxCapitalUsd: BANKROLL }), evt: e })
    }
  }

  results.sort((a, b) => b.full.netProfitUsd - a.full.netProfitUsd)
  const ts = new Date().toISOString()
  for (const r of results) {
    appendFileSync(outFile, JSON.stringify({ ts, round, event: r.evt.slug, ...summarize(r.full),
      bankroll: r.small ? summarize(r.small) : null }) + '\n')
  }

  const byKind = new Map<string, { n: number; usd: number }>()
  for (const r of results) {
    const k = byKind.get(r.full.kind) ?? { n: 0, usd: 0 }
    k.n++; k.usd += r.full.netProfitUsd
    byKind.set(r.full.kind, k)
  }
  console.log(`\n[round ${round}] ${ts}  events=${universe.length} tokens=${tokens.length} books=${books.size} ` +
    `baskets=${specCount} incompleteNR=${skippedIncomplete} fetch=${((tFetched - t0) / 1000).toFixed(1)}s`)
  console.log(`  positive-edge baskets: ${results.length}`)
  for (const [k, v] of byKind) console.log(`    ${k.padEnd(16)} n=${v.n}  total net=$${v.usd.toFixed(2)}`)
  for (const r of results.slice(0, 12)) {
    const s = summarize(r.full)
    const b = r.small
    console.log(`  ${s.kind.padEnd(16)} ${r.evt.slug.slice(0, 50).padEnd(50)} top=${s.topEdgeCents.toFixed(2)}c ` +
      `n=${s.baskets} net=$${s.netProfitUsd.toFixed(2)} cap=$${s.capitalUsd.toFixed(0)} ` +
      `| $${BANKROLL}: net=$${(b?.netProfitUsd ?? 0).toFixed(3)} minSizeOK=${b?.meetsMinSize}`)
  }
  nearMiss.sort((a, b) => b.edgeCents - a.edgeCents)
  console.log(`  closest-to-zero baskets (top-of-book edge, cents, after fees):`)
  for (const m of nearMiss.slice(0, 8)) console.log(`    ${m.kind.padEnd(16)} ${m.key.slice(0, 60).padEnd(60)} ${m.edgeCents.toFixed(3)}c`)
}

mkdirSync('data/research', { recursive: true })
const outFile = `data/research/baskets-${Date.now()}.jsonl`
for (let round = 1; round <= ROUNDS; round++) {
  try { await scanOnce(round, outFile) } catch (e) { console.error(`[round ${round}] failed:`, e) }
  if (round < ROUNDS) await new Promise((r) => setTimeout(r, INTERVAL_S * 1000))
}
console.log(`\nwrote ${outFile}`)
