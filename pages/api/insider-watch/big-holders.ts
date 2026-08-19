import type { NextApiRequest, NextApiResponse } from 'next'

import { cache } from '@/cache'
import { polymarketAPI, RateLimitError } from '@/polymarket-api'
import { createErrorResponse, createSuccessResponse } from '@/utils'
import { BIG_HOLDER_DEFAULTS } from '@/constants'
import { holderLabel } from '@/types'
import type { APIResponse, BigHolder, BigHolderMarket, GammaMarket } from '@/types'

// ============================================================================
// BIG HOLDINGS SCANNER — rank wallets by CURRENT position value, per market
// ============================================================================
// The live large-volume watch only surfaces a wallet when a SINGLE fill clears
// the share threshold. That misses the quieter, bigger signal: a wallet that
// accumulated a large position through many small buys. This route sweeps the
// top markets by volume and lists, per (wallet, market), the wallet's CURRENT
// position value — `shares held × current outcome price` — wherever it clears
// the selected threshold.
//
// Reading holders for hundreds of markets (one HTTP call each) blows past the
// 60s route budget, so the scan is INCREMENTAL — modeled directly on
// `pnl-leaders.ts`: each request builds the market pool if needed, scans a
// time-budgeted chunk, appends the qualifying holders to a per-scanTarget
// cache, advances a cursor, and paginates from whatever has accumulated. The
// client polls, the cursor walks the pool, and the list fills in live with a
// scan-progress field so the UI can show "scanned X of N markets".
export const config = {
  maxDuration: 60,
}

const {
  FLOOR_VALUE,
  DEFAULT_MIN_VALUE,
  DEFAULT_SCAN,
  MAX_SCAN,
  HOLDERS_PER_MARKET,
  CONCURRENCY,
  REQUEST_BUDGET_MS,
  REFRESH_MS,
  STATE_TTL,
} = BIG_HOLDER_DEFAULTS

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 50
const MARKET_PAGE_SIZE = 100 // Gamma /markets page size while building the pool

// Only the fields the scan needs, so the cached state stays compact.
interface ScanMarket {
  conditionId: string
  title: string
  slug: string
  eventSlug: string
  outcomes: string[]
  outcomePrices: number[]
  clobTokenIds: string[]
  volumeAll: number
}

// Progressive scan state, cached per scanTarget and warmed across requests
// until the whole market pool has been scanned. Holders are accumulated at the
// fixed FLOOR (smallest selectable threshold); the requested minValue is
// applied per-response, so switching thresholds never re-scans.
interface ScanState {
  scanTarget: number
  markets: ScanMarket[] // ordered pool (top markets by volume)
  cursor: number // next market index to scan
  holders: BigHolder[] // (wallet, market) aggregates ≥ FLOOR found so far
  startedAt: number
  computedAt: string
}

interface BigHoldersResponse {
  data: BigHolder[]
  total: number
  limit: number
  offset: number
  hasMore: boolean
  minValue: number
  scanTarget: number
  scannedCount: number // markets a holder list has been read for so far
  candidatePool: number // total markets queued for this scan
  scanComplete: boolean
  matched: number // wallets whose TOTAL value is at/above minValue so far
  computedAt: string
  note: string
}

// Guards against two concurrent requests warming (and double-scanning) the same
// pool. Single-process, cooperative — good enough for this in-memory pipeline.
const warming = new Set<string>()

function cacheKey(scanTarget: number): string {
  return `big-holders-v1:${scanTarget}`
}

function toInt(value: unknown, fallback: number): number {
  const raw = Array.isArray(value) ? value[0] : value
  if (typeof raw !== 'string') return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

type SortKey = 'value' | 'shares'
function toSortKey(value: unknown): SortKey {
  const raw = Array.isArray(value) ? value[0] : value
  return raw === 'shares' ? 'shares' : 'value'
}

function toNum(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string') {
    const n = Number.parseFloat(v)
    if (Number.isFinite(n)) return n
  }
  return 0
}

function sortHolders(holders: BigHolder[], key: SortKey): BigHolder[] {
  const sorted = [...holders]
  if (key === 'shares') sorted.sort((a, b) => b.shares - a.shares || b.value - a.value)
  else sorted.sort((a, b) => b.value - a.value || b.shares - a.shares)
  return sorted
}

// Collapse the per-(wallet, market) rows into ONE row per wallet, ranked by the
// wallet's TOTAL current position value across every market it holds. This is
// what the user sees: a single ID with its combined holding, not the same wallet
// repeated once per neg-risk sibling market. `shares`/`value` become the totals;
// the headline market fields (conditionId/title/outcome/price) describe the
// wallet's DOMINANT (largest single-market value) position; the full per-market
// breakdown is carried in `markets` for the expanded row. O(n) per request.
function aggregateByWallet(perMarket: BigHolder[]): BigHolder[] {
  interface WalletAgg {
    base: BigHolder // the dominant (largest single-market value) row seen so far
    totalValue: number
    totalShares: number
    markets: BigHolderMarket[]
  }
  const map = new Map<string, WalletAgg>()

  for (const h of perMarket) {
    let agg = map.get(h.wallet)
    if (!agg) {
      agg = { base: h, totalValue: 0, totalShares: 0, markets: [] }
      map.set(h.wallet, agg)
    }
    agg.totalValue += h.value
    agg.totalShares += h.shares
    agg.markets.push({
      conditionId: h.conditionId,
      marketTitle: h.marketTitle,
      marketSlug: h.marketSlug,
      eventSlug: h.eventSlug,
      outcome: h.outcome,
      shares: h.shares,
      value: h.value,
      price: h.price,
    })
    // Dominant = the market where this wallet holds the most value; drives the
    // headline outcome/price and (via displayName/profileImage) the identity.
    if (h.value > agg.base.value) agg.base = h
  }

  const out: BigHolder[] = []
  for (const agg of map.values()) {
    const breakdown = agg.markets.sort((a, b) => b.value - a.value)
    out.push({
      wallet: agg.base.wallet,
      displayName: agg.base.displayName,
      profileImage: agg.base.profileImage,
      conditionId: agg.base.conditionId,
      marketTitle: agg.base.marketTitle,
      marketSlug: agg.base.marketSlug,
      eventSlug: agg.base.eventSlug,
      outcome: agg.base.outcome,
      shares: agg.totalShares,
      value: agg.totalValue,
      price: agg.base.price,
      marketCount: breakdown.length,
      markets: breakdown,
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// Market pool: top `scanTarget` live markets by all-time volume.
// ---------------------------------------------------------------------------
async function buildMarketPool(scanTarget: number): Promise<ScanMarket[]> {
  const pages = Math.ceil(scanTarget / MARKET_PAGE_SIZE)
  const batches = await Promise.all(
    Array.from({ length: pages }, (_, p) =>
      polymarketAPI
        .getMarkets({
          active: true,
          closed: false,
          orderBy: 'volumeAll',
          ascending: false,
          limit: MARKET_PAGE_SIZE,
          offset: p * MARKET_PAGE_SIZE,
        })
        .then((r) => r.markets)
        .catch(() => [] as GammaMarket[]),
    ),
  )

  const pool: ScanMarket[] = []
  const seen = new Set<string>()
  for (const m of batches.flat()) {
    if (!m.conditionId || seen.has(m.conditionId)) continue
    // Need at least one priced outcome to value a position; drop the rest.
    if (!m.outcomePrices || m.outcomePrices.length === 0) continue
    seen.add(m.conditionId)
    pool.push({
      conditionId: m.conditionId,
      title: m.title,
      slug: m.slug,
      eventSlug: m.eventSlug,
      outcomes: m.outcomes,
      outcomePrices: m.outcomePrices,
      clobTokenIds: m.clobTokenIds,
      volumeAll: m.volumeAll,
    })
  }

  // Guarantee highest-volume-first regardless of upstream ordering.
  pool.sort((a, b) => b.volumeAll - a.volumeAll)
  return pool.slice(0, scanTarget)
}

// ---------------------------------------------------------------------------
// Route-local holder fetch (modeled on top-holders.ts `fetchHoldersForToken`),
// but it THROWS RateLimitError on HTTP 429 (incl. Cloudflare 1015) so the scan
// pauses WITHOUT advancing the cursor — never silently shrinking coverage. A
// genuine network failure returns [] (honest "no holders this market"), which
// lets the scan advance past it. One /holders?market= call returns holders for
// all outcomes; we resolve each holder's outcome index from the CLOB token.
// ---------------------------------------------------------------------------
interface RawMarketHolder {
  proxyWallet?: string
  pseudonym?: string
  name?: string
  profileImage?: string
  profileImageOptimized?: string
  amount?: number | string
  outcomeIndex?: number
  asset?: string
  token?: string
}

interface ValuedHolder {
  wallet: string
  amount: number
  outcomeIndex: number
  name?: string
  pseudonym?: string
  profileImage?: string
}

async function fetchMarketHolders(market: ScanMarket): Promise<ValuedHolder[]> {
  const url =
    `https://data-api.polymarket.com/holders` +
    `?market=${encodeURIComponent(market.conditionId)}` +
    `&limit=${HOLDERS_PER_MARKET}` +
    `&sortBy=amount&sortDirection=desc`

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8_000)
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'PolymarketTracker/1.0' },
      signal: controller.signal,
    })
    // 429 (incl. Cloudflare 1015) is NOT "no holders" — pause the scan.
    if (res.status === 429) throw new RateLimitError(url)
    if (!res.ok) return []

    const payload = (await res.json().catch(() => null)) as unknown
    if (!Array.isArray(payload)) return []

    // Map CLOB token id → outcome index so bucketed responses resolve cleanly.
    const tokenIndex = new Map<string, number>()
    market.clobTokenIds.forEach((t, i) => {
      if (t) tokenIndex.set(t.toLowerCase(), i)
    })

    const out: ValuedHolder[] = []
    const push = (h: RawMarketHolder, fallbackIdx: number) => {
      if (!h || !h.proxyWallet) return
      const amount = toNum(h.amount)
      if (amount <= 0) return
      let idx = typeof h.outcomeIndex === 'number' ? h.outcomeIndex : fallbackIdx
      if (idx < 0 || idx >= market.outcomePrices.length) idx = fallbackIdx >= 0 ? fallbackIdx : 0
      out.push({
        wallet: h.proxyWallet,
        amount,
        outcomeIndex: idx,
        name: h.name,
        pseudonym: h.pseudonym,
        profileImage: h.profileImageOptimized || h.profileImage,
      })
    }

    let bucketPos = 0
    for (const item of payload as unknown[]) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>
      if (Array.isArray((obj as { holders?: unknown }).holders)) {
        const bucket = obj as { token?: string; asset?: string; holders: RawMarketHolder[] }
        const bt = (bucket.token ?? bucket.asset ?? '').toLowerCase()
        // Prefer token→index match; else fall back to bucket array position.
        const bucketIdx = tokenIndex.has(bt) ? (tokenIndex.get(bt) as number) : bucketPos
        for (const h of bucket.holders) push(h, bucketIdx)
        bucketPos++
      } else if ('proxyWallet' in obj) {
        push(obj as RawMarketHolder, -1)
      }
    }
    return out
  } catch (err) {
    if (err instanceof RateLimitError) throw err
    return [] // network error / abort / timeout → honest empty for this market
  } finally {
    clearTimeout(timer)
  }
}

// Read one market's holders and value each wallet's position. Returns one
// BigHolder per (wallet, market) whose CURRENT value ≥ FLOOR. Only rethrows
// RateLimitError (so warmChunk can pause); every other failure yields [].
async function analyzeMarket(market: ScanMarket): Promise<BigHolder[]> {
  const holders = await fetchMarketHolders(market)
  if (holders.length === 0) return []

  interface Agg {
    wallet: string
    name?: string
    pseudonym?: string
    profileImage?: string
    shares: number
    value: number
    bestValue: number
    bestIdx: number
  }
  const map = new Map<string, Agg>()

  for (const h of holders) {
    const price = market.outcomePrices[h.outcomeIndex]
    if (!Number.isFinite(price) || price <= 0) continue // can't value this leg
    const value = h.amount * price
    let agg = map.get(h.wallet)
    if (!agg) {
      agg = {
        wallet: h.wallet,
        name: h.name,
        pseudonym: h.pseudonym,
        profileImage: h.profileImage,
        shares: 0,
        value: 0,
        bestValue: 0,
        bestIdx: h.outcomeIndex,
      }
      map.set(h.wallet, agg)
    }
    agg.shares += h.amount
    agg.value += value
    // Track the dominant (largest-value) leg for the row's outcome + price.
    if (value > agg.bestValue) {
      agg.bestValue = value
      agg.bestIdx = h.outcomeIndex
      if (h.name) agg.name = h.name
      if (h.pseudonym) agg.pseudonym = h.pseudonym
      if (h.profileImage) agg.profileImage = h.profileImage
    }
  }

  const rows: BigHolder[] = []
  for (const agg of map.values()) {
    if (agg.value < FLOOR_VALUE) continue
    const idx = agg.bestIdx
    rows.push({
      wallet: agg.wallet,
      displayName: holderLabel({ wallet: agg.wallet, name: agg.name, pseudonym: agg.pseudonym }),
      profileImage: agg.profileImage,
      conditionId: market.conditionId,
      marketTitle: market.title,
      marketSlug: market.slug,
      eventSlug: market.eventSlug,
      outcome: market.outcomes[idx] ?? `Outcome ${idx + 1}`,
      shares: agg.shares,
      value: agg.value,
      price: market.outcomePrices[idx] ?? 0,
    })
  }
  return rows
}

// Scan markets in small batches until the pool is exhausted or time runs out.
// Commit only the LEADING run of successfully-scanned markets: the first
// rejection is a rate-limit signal (analyzeMarket only rethrows
// RateLimitError), so stop WITHOUT advancing past it — that market and the rest
// of the batch are retried on a later request once the host has cooled down.
// Advancing here would permanently skip rate-limited markets and silently
// shrink the scan.
async function warmChunk(state: ScanState, deadline: number): Promise<void> {
  while (state.cursor < state.markets.length && Date.now() < deadline) {
    const batch = state.markets.slice(state.cursor, state.cursor + CONCURRENCY)
    const settled = await Promise.allSettled(batch.map((m) => analyzeMarket(m)))

    let advanced = 0
    for (const r of settled) {
      if (r.status === 'rejected') break
      state.holders.push(...r.value)
      advanced++
    }
    state.cursor += advanced

    if (advanced < batch.length) return // hit a rate limit — pause the scan
  }
}

function isStaleComplete(state: ScanState): boolean {
  return state.cursor >= state.markets.length && Date.now() - state.startedAt > REFRESH_MS
}

/**
 * GET /api/insider-watch/big-holders
 *
 * Query params:
 *   ?minValue=<usd>   minimum current position value (default 50000, floored at 10000)
 *   ?scan=<n>         markets to sweep, by volume (default 250, max 500)
 *   ?limit=<n>        page size (default 50, max 50)
 *   ?offset=<n>       pagination offset (default 0)
 *   ?sortBy=value|shares (default value)
 */
export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<APIResponse<BigHoldersResponse>>,
) {
  if (req.method !== 'GET') {
    return res.status(405).json(createErrorResponse('Method not allowed'))
  }

  const handlerStart = Date.now()
  const scanTarget = Math.min(MAX_SCAN, Math.max(50, toInt(req.query.scan ?? req.query.scanTarget, DEFAULT_SCAN)))
  const minValue = Math.max(FLOOR_VALUE, toInt(req.query.minValue, DEFAULT_MIN_VALUE))
  const limit = Math.min(MAX_LIMIT, Math.max(1, toInt(req.query.limit, DEFAULT_LIMIT)))
  const offset = Math.max(0, toInt(req.query.offset, 0))
  const sortBy = toSortKey(req.query.sortBy)
  const key = cacheKey(scanTarget)

  try {
    // Warm the scan (build the pool if needed, then scan a time-budgeted
    // chunk), unless another request is already doing so for this key.
    if (!warming.has(key)) {
      warming.add(key)
      try {
        let state = cache.get<ScanState>(key)
        if (!state || isStaleComplete(state)) {
          const markets = await buildMarketPool(scanTarget)
          state = {
            scanTarget,
            markets,
            cursor: 0,
            holders: [],
            startedAt: Date.now(),
            computedAt: new Date().toISOString(),
          }
          cache.set(key, state, STATE_TTL)
        }
        if (state.cursor < state.markets.length) {
          await warmChunk(state, handlerStart + REQUEST_BUDGET_MS)
          state.computedAt = new Date().toISOString()
          cache.set(key, state, STATE_TTL)
        }
      } finally {
        warming.delete(key)
      }
    }

    const state = cache.get<ScanState>(key)
    const note = `Current position value = shares held × current outcome price. Sweeping the top ${scanTarget} markets by all-time volume, then combining each wallet's positions into ONE row ranked by its TOTAL live value across every market — so a wallet appears once, whether it holds one big bet or many. Listing every wallet whose combined position value is at least $${minValue.toLocaleString()} (including positions built from many small buys). The list fills in live as markets are scanned.`

    if (!state) {
      // Another request is building the very first pool — report "scanning".
      const empty: BigHoldersResponse = {
        data: [],
        total: 0,
        limit,
        offset,
        hasMore: false,
        minValue,
        scanTarget,
        scannedCount: 0,
        candidatePool: 0,
        scanComplete: false,
        matched: 0,
        computedAt: new Date().toISOString(),
        note,
      }
      return res.status(200).json(createSuccessResponse(empty))
    }

    // Collapse per-(wallet, market) rows to one row per wallet by TOTAL value
    // across markets, THEN apply the requested threshold to that total.
    const aggregated = aggregateByWallet(state.holders)
    const filtered = sortHolders(
      aggregated.filter((h) => h.value >= minValue),
      sortBy,
    )
    const page = filtered.slice(offset, offset + limit)

    const response: BigHoldersResponse = {
      data: page,
      total: filtered.length,
      limit,
      offset,
      hasMore: offset + limit < filtered.length,
      minValue,
      scanTarget,
      scannedCount: state.cursor,
      candidatePool: state.markets.length,
      scanComplete: state.cursor >= state.markets.length,
      matched: filtered.length,
      computedAt: state.computedAt,
      note,
    }

    return res.status(200).json(createSuccessResponse(response))
  } catch (error) {
    console.error('[big-holders] failed:', error)
    return res.status(502).json(createErrorResponse('Failed to scan market holdings. Please retry.'))
  }
}
