import type { NextApiRequest, NextApiResponse } from 'next'
import { polymarketAPI } from '../../polymarket-api'
import { cache } from '../../cache'
import { createSuccessResponse, createErrorResponse, pLimit } from '../../utils'
import { APIResponse, GammaMarket } from '../../types'

// Event-wide mode pools holders across every market in an event, then enriches
// up to 100 wallets — more upstream calls than the single-market path, so give
// the route headroom past the platform's default function timeout.
export const config = { maxDuration: 60 }

export interface TopHolder {
  rank: number
  proxyWallet: string
  username?: string
  displayName?: string
  profileImage?: string
  outcome: string
  outcomeIndex: number
  shares: number
  avgBuyPrice: number
  totalCost: number
  currentPrice: number
  unrealizedPnl: number
  tradeCount: number
  profileUrl: string
  totalPredictions: number
  joinedDate: number
  /** Number of markets where the user redeemed (won) */
  redeemCount: number
  /** Win rate = redeemCount / totalPredictions (0–1), or -1 if unknown */
  winRate: number
  // ── Event-wide mode only ──
  // Which market the wallet's representative (largest) position sits in, plus
  // how many of the event's markets it holds. Undefined in single-market mode,
  // where every holder shares the panel's one market.
  marketTitle?: string
  marketSlug?: string
  eventSlug?: string
  conditionId?: string
  marketCount?: number
}

export interface OutcomeGroup {
  outcome: string
  tokenId: string
  currentPrice: number
  holders: TopHolder[]
}

export interface TopHoldersResponse {
  conditionId: string
  /** Present in event-wide mode: the event these pooled holders belong to. */
  eventSlug?: string
  outcomeGroups: OutcomeGroup[]
  fetchedAt: string
}

interface RawHolder {
  proxyWallet: string
  pseudonym?: string
  name?: string
  profileImage?: string
  profileImageOptimized?: string
  amount?: number | string
  outcomeIndex?: number
  asset?: string
}

function toNum(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string') { const n = parseFloat(v); if (Number.isFinite(n)) return n }
  return 0
}

const POLY_LAUNCH_MS = new Date('2020-10-01').getTime()

/**
 * Fetch live user data from the Data API:
 * - totalPredictions: number of distinct markets the user has positions in
 * - joinedDate: timestamp of their earliest trade (first on-chain activity)
 * - avgBuyPrice / totalCost / unrealizedPnl: from the positions endpoint for this market
 */
async function fetchUserLiveData(
  proxyWallet: string,
  conditionId: string,
  tokenId: string,
  opts?: { includeWinRate?: boolean },
): Promise<{
  totalPredictions: number
  joinedDate: number
  avgBuyPrice: number
  totalCost: number
  unrealizedPnl: number
  tradeCount: number
  redeemCount: number
  winRate: number
}> {
  // Event-wide mode drops win rate (the orderbook no longer shows it), so we
  // skip the extra REDEEM activity call for all 100 pooled wallets.
  const includeWinRate = opts?.includeWinRate !== false
  const defaultResult = {
    totalPredictions: 0,
    joinedDate: 0,
    avgBuyPrice: 0,
    totalCost: 0,
    unrealizedPnl: 0,
    tradeCount: 0,
    redeemCount: 0,
    winRate: -1,
  }

  try {
    const [tradedCountResult, marketPositionResult, earliestActivityResult, marketTradesResult, redeemActivityResult] =
      await Promise.allSettled([
        fetchTradedCount(proxyWallet),
        polymarketAPI.getPositions({ user: proxyWallet, market: conditionId, limit: 10 }),
        fetchEarliestActivityTimestamp(proxyWallet),
        polymarketAPI.getTrades({ user: proxyWallet, market: conditionId, side: 'BUY', limit: 500, sortBy: 'timestamp', sortDirection: 'desc' }),
        includeWinRate ? fetchRedeemCount(proxyWallet) : Promise.resolve(0),
      ])

    const totalPredictions =
      tradedCountResult.status === 'fulfilled' ? tradedCountResult.value : 0

    let avgBuyPrice = 0
    let totalCost = 0
    let unrealizedPnl = 0

    if (marketPositionResult.status === 'fulfilled' && marketPositionResult.value.length > 0) {
      // ✅ Filter to only the position matching THIS specific tokenId/outcome
      const positions = marketPositionResult.value
      const matchingPos = positions.find(p => p.asset === tokenId) ?? positions[0]

      // ✅ Use avgPrice directly from API — don't recompute it
      avgBuyPrice = toNum(matchingPos.avgPrice)
      totalCost = toNum(matchingPos.initialValue)
      unrealizedPnl = toNum(matchingPos.cashPnl)
    } else if (marketTradesResult.status === 'fulfilled' && marketTradesResult.value.length > 0) {
      // Fallback: aggregate BUY trades for this specific token
      const trades = marketTradesResult.value.filter(t =>
        !tokenId || t.asset === tokenId
      )
      const totalShares = trades.reduce((s, t) => s + t.sharesTraded, 0)
      totalCost = trades.reduce((s, t) => s + t.totalCost, 0)
      avgBuyPrice = totalShares > 0 ? totalCost / totalShares : 0
    }

    let tradeCount = 0
    if (marketTradesResult.status === 'fulfilled') {
      tradeCount = marketTradesResult.value.length
    }

    let joinedDate = 0
    if (earliestActivityResult.status === 'fulfilled' && earliestActivityResult.value >= POLY_LAUNCH_MS) {
      joinedDate = earliestActivityResult.value
    }

    const redeemCount =
      includeWinRate && redeemActivityResult.status === 'fulfilled' ? redeemActivityResult.value : 0

    // Win rate: redeems / totalPredictions. -1 means insufficient data — also
    // used to mark event-wide mode, where win rate is intentionally not fetched.
    const winRate = includeWinRate
      ? totalPredictions > 0 ? Math.min(1, redeemCount / totalPredictions) : -1
      : -1

    return { totalPredictions, joinedDate, avgBuyPrice, totalCost, unrealizedPnl, tradeCount, redeemCount, winRate }
  } catch {
    return defaultResult
  }
}

/**
 * Fetch the number of markets the user has successfully redeemed (won) from.
 * We hit the /activity endpoint filtered by type=REDEEM and count distinct conditionIds.
 */
async function fetchRedeemCount(proxyWallet: string): Promise<number> {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 6_000)
    try {
      const url =
        `https://data-api.polymarket.com/activity` +
        `?user=${encodeURIComponent(proxyWallet)}` +
        `&type=REDEEM` +
        `&limit=500` +
        `&sortBy=TIMESTAMP&sortDirection=DESC`
      const payload = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'PolymarketTracker/1.0' },
        signal: controller.signal,
      }).then(r => r.json()) as unknown

      if (!Array.isArray(payload)) return 0

      // Count distinct conditionIds that were redeemed (each unique market = one win)
      const distinctMarkets = new Set<string>()
      for (const item of payload as Record<string, unknown>[]) {
        const cid = typeof item.conditionId === 'string' ? item.conditionId : ''
        if (cid) distinctMarkets.add(cid)
      }
      return distinctMarkets.size
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return 0
  }
}

async function fetchHoldersForToken(
  conditionId: string,
  tokenId: string,
  outcomeIndex: number,
  limit: number,
): Promise<RawHolder[]> {
  const primaryUrl =
    `https://data-api.polymarket.com/holders` +
    `?asset=${encodeURIComponent(tokenId)}` +
    `&limit=${limit + 20}` +
    `&sortBy=amount&sortDirection=desc`

  const controller1 = new AbortController()
  const timer1 = setTimeout(() => controller1.abort(), 5_000)
  try {
    const payload = await fetch(primaryUrl, {
      headers: { Accept: 'application/json', 'User-Agent': 'PolymarketTracker/1.0' },
      signal: controller1.signal,
    }).then(r => r.json()) as unknown

    if (Array.isArray(payload) && payload.length > 0) {
      const holders: RawHolder[] = []
      for (const item of payload as unknown[]) {
        if (!item || typeof item !== 'object') continue
        const obj = item as Record<string, unknown>
        if ('proxyWallet' in obj) {
          holders.push(obj as unknown as RawHolder)
        } else if ('holders' in obj && Array.isArray((obj as Record<string, unknown[]>).holders)) {
          const bucket = obj as { holders: RawHolder[] }
          holders.push(...bucket.holders)
        }
      }
      if (holders.length > 0) return holders
    }
  } catch { /* fallthrough */ } finally {
    clearTimeout(timer1)
  }

  const fallbackUrl =
    `https://data-api.polymarket.com/holders` +
    `?market=${encodeURIComponent(conditionId)}` +
    `&limit=${(limit + 20) * 4}` +
    `&sortBy=amount&sortDirection=desc`

  const controller2 = new AbortController()
  const timer2 = setTimeout(() => controller2.abort(), 5_000)
  try {
    const payload = await fetch(fallbackUrl, {
      headers: { Accept: 'application/json', 'User-Agent': 'PolymarketTracker/1.0' },
      signal: controller2.signal,
    }).then(r => r.json()) as unknown

    if (!Array.isArray(payload)) return []

    const all: RawHolder[] = []
    for (const item of payload as unknown[]) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>

      if ('holders' in obj && Array.isArray((obj as { holders: unknown[] }).holders)) {
        const bucket = obj as { token?: string; asset?: string; holders: RawHolder[] }
        const bucketToken = bucket.token ?? bucket.asset ?? ''
        if (!tokenId || bucketToken === tokenId || bucketToken.toLowerCase() === tokenId.toLowerCase()) {
          all.push(...bucket.holders)
        }
      } else if ('proxyWallet' in obj) {
        const h = obj as unknown as RawHolder
        if (h.outcomeIndex === outcomeIndex || !tokenId) {
          all.push(h)
        }
      }
    }

    if (all.length === 0) {
      for (const item of payload as unknown[]) {
        if (!item || typeof item !== 'object') continue
        const obj = item as Record<string, unknown>
        if ('proxyWallet' in obj) all.push(obj as unknown as RawHolder)
        else if ('holders' in obj && Array.isArray((obj as { holders: unknown[] }).holders)) {
          all.push(...(obj as { holders: RawHolder[] }).holders)
        }
      }
    }

    const filtered = all.filter(h => h.outcomeIndex === outcomeIndex)
    return filtered.length > 0 ? filtered : all
  } catch { return [] } finally {
    clearTimeout(timer2)
  }
}

/**
 * Fetch the current midpoint price for a token from the CLOB API.
 * Returns 0 on failure.
 */
async function fetchTradedCount(proxyWallet: string): Promise<number> {
  try {
    const res = await fetch(
      `https://data-api.polymarket.com/traded?user=${encodeURIComponent(proxyWallet)}`,
      { headers: { Accept: 'application/json', 'User-Agent': 'PolymarketTracker/1.0' } }
    ).then(r => r.json()) as { traded?: number }
    return toNum(res?.traded)
  } catch {
    return 0
  }
}

async function fetchEarliestActivityTimestamp(proxyWallet: string): Promise<number> {
  try {
    const res = await fetch(
      `https://data-api.polymarket.com/activity?user=${encodeURIComponent(proxyWallet)}` +
      `&limit=1&sortBy=TIMESTAMP&sortDirection=ASC`,
      { headers: { Accept: 'application/json', 'User-Agent': 'PolymarketTracker/1.0' } }
    ).then(r => r.json()) as unknown

    if (Array.isArray(res) && res.length > 0) {
      const raw = toNum((res[0] as { timestamp?: number }).timestamp)
      if (raw <= 0) return 0
      // Data API /activity returns seconds, not ms — normalize defensively
      return raw < 1e12 ? raw * 1000 : raw
    }
    return 0
  } catch {
    return 0
  }
}

async function fetchCurrentPrice(tokenId: string): Promise<number> {
  if (!tokenId) return 0
  try {
    const price = await polymarketAPI.getPrice(tokenId)
    return price.midpoint ?? price.price ?? 0
  } catch {
    // Fallback: try getMidpoint
    try {
      return await polymarketAPI.getMidpoint(tokenId)
    } catch {
      return 0
    }
  }
}

async function fetchOutcomeHolders(
  conditionId: string,
  tokenId: string,
  outcomeName: string,
  outcomeIndex: number,
  limit: number,
): Promise<OutcomeGroup> {
  const rawHolders = await fetchHoldersForToken(conditionId, tokenId, outcomeIndex, limit)

  const seen = new Set<string>()
  const topRaw = rawHolders
    .filter(h => {
      if (!h.proxyWallet || seen.has(h.proxyWallet)) return false
      seen.add(h.proxyWallet)
      return true
    })
    .map(h => ({ ...h, _amount: toNum(h.amount) }))
    .filter(h => h._amount > 0)
    .sort((a, b) => b._amount - a._amount)
    .slice(0, limit)

  // Fetch current live price from CLOB
  const currentPrice = await fetchCurrentPrice(tokenId)

  // Enrich each holder with live data from the Data API
  const enriched = await pLimit(
    topRaw.map((raw, idx) => async () => {
      try {
        const liveData = await fetchUserLiveData(raw.proxyWallet, conditionId, tokenId)

        const shares = raw._amount

        // Trust the positions API for unrealized PnL
        const unrealizedPnl = liveData.unrealizedPnl

        const holder: TopHolder = {
          rank: idx + 1,
          proxyWallet: raw.proxyWallet,
          username: (raw.name && !raw.name.startsWith('0x')) ? raw.name : (raw.pseudonym || raw.name || undefined),
          displayName: raw.name || raw.pseudonym || undefined,
          profileImage: raw.profileImageOptimized || raw.profileImage,
          outcome: outcomeName,
          outcomeIndex,
          shares,
          avgBuyPrice: liveData.avgBuyPrice,
          totalCost: liveData.totalCost,
          currentPrice,
          unrealizedPnl,
          tradeCount: liveData.tradeCount,
          profileUrl: `https://polymarket.com/profile/${raw.proxyWallet}`,
          totalPredictions: liveData.totalPredictions,
          joinedDate: liveData.joinedDate,
          redeemCount: liveData.redeemCount,
          winRate: liveData.winRate,
        }
        return { status: 'fulfilled' as const, value: holder }
      } catch (err) {
        return { status: 'rejected' as const, reason: err }
      }
    }),
    5
  )

  const holders: TopHolder[] = enriched.map((r, idx) => {
    if (r.status === 'fulfilled') return r.value
    const raw = topRaw[idx]
    return {
      rank: idx + 1,
      proxyWallet: raw.proxyWallet,
      username: (raw.name && !raw.name.startsWith('0x')) ? raw.name : (raw.pseudonym || raw.name || undefined),
      displayName: raw.name || raw.pseudonym || undefined,
      profileImage: raw.profileImageOptimized || raw.profileImage,
      outcome: outcomeName,
      outcomeIndex,
      shares: raw._amount,
      avgBuyPrice: 0,
      totalCost: 0,
      currentPrice,
      unrealizedPnl: 0,
      tradeCount: 0,
      profileUrl: `https://polymarket.com/profile/${raw.proxyWallet}`,
      totalPredictions: 0,
      joinedDate: 0,
      redeemCount: 0,
      winRate: -1,
    }
  })

  holders.sort((a, b) => b.shares - a.shares)
  holders.forEach((h, i) => { h.rank = i + 1 })

  return { outcome: outcomeName, tokenId, currentPrice, holders }
}

// ============================================================================
// EVENT-WIDE MODE — pool the top holders across every market in one event
// ============================================================================
// Instead of one market's holders, list the biggest wallets across ALL of the
// event's markets. Each wallet appears once; its row shows its single largest
// position (the "representative" leg), and rows rank by that position's shares.
// Everything is real observed data: shares from /holders, price from the
// market's live outcomePrices, P&L/join/predictions from the same live calls
// the single-market path uses. Win rate is intentionally not fetched here.

interface EventMarket {
  conditionId: string
  title: string
  slug: string
  eventSlug: string
  tokenIds: string[]
  outcomes: string[]
  outcomePrices: number[]
}

interface PooledLeg {
  proxyWallet: string
  name?: string
  pseudonym?: string
  profileImage?: string
  profileImageOptimized?: string
  shares: number
  outcomeIndex: number
  outcome: string
  tokenId: string
  currentPrice: number
  conditionId: string
  marketTitle: string
  marketSlug: string
  eventSlug: string
}

/** Turn one raw holder into a priced leg, or null if it carries no position. */
function makeLeg(h: RawHolder, outcomeIndex: number, market: EventMarket): PooledLeg | null {
  const shares = toNum(h.amount)
  if (!h.proxyWallet || shares <= 0) return null
  const oi = outcomeIndex >= 0 && outcomeIndex < market.outcomes.length ? outcomeIndex : 0
  return {
    proxyWallet: h.proxyWallet,
    name: h.name,
    pseudonym: h.pseudonym,
    profileImage: h.profileImage,
    profileImageOptimized: h.profileImageOptimized,
    shares,
    outcomeIndex: oi,
    outcome: market.outcomes[oi] ?? `Outcome ${oi + 1}`,
    tokenId: market.tokenIds[oi] ?? '',
    currentPrice: toNum(market.outcomePrices[oi]),
    conditionId: market.conditionId,
    marketTitle: market.title,
    marketSlug: market.slug,
    eventSlug: market.eventSlug,
  }
}

/**
 * Fetch holders for EVERY outcome of one market (one /holders?market= call,
 * which returns per-token buckets) and price each into a leg. On failure the
 * market simply contributes nothing this cycle — honest partial coverage that
 * the 60s cache retries — rather than a fabricated stand-in.
 */
async function fetchMarketHoldersAllOutcomes(market: EventMarket, limit: number): Promise<PooledLeg[]> {
  const url =
    `https://data-api.polymarket.com/holders` +
    `?market=${encodeURIComponent(market.conditionId)}` +
    `&limit=${limit}` +
    `&sortBy=amount&sortDirection=desc`

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 6_000)
  try {
    const payload = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'PolymarketTracker/1.0' },
      signal: controller.signal,
    }).then(r => r.json()) as unknown

    if (!Array.isArray(payload)) return []

    const legs: PooledLeg[] = []
    for (const item of payload as unknown[]) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>

      if ('holders' in obj && Array.isArray((obj as { holders: unknown[] }).holders)) {
        const bucket = obj as { token?: string; asset?: string; holders: RawHolder[] }
        const bucketToken = bucket.token ?? bucket.asset ?? ''
        const oiFromToken = market.tokenIds.findIndex(
          t => t === bucketToken || t.toLowerCase() === bucketToken.toLowerCase(),
        )
        for (const h of bucket.holders) {
          const oi = typeof h.outcomeIndex === 'number' ? h.outcomeIndex : (oiFromToken >= 0 ? oiFromToken : 0)
          const leg = makeLeg(h, oi, market)
          if (leg) legs.push(leg)
        }
      } else if ('proxyWallet' in obj) {
        const h = obj as unknown as RawHolder
        const oi = typeof h.outcomeIndex === 'number' ? h.outcomeIndex : 0
        const leg = makeLeg(h, oi, market)
        if (leg) legs.push(leg)
      }
    }
    return legs
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}

function holderFromLeg(rep: PooledLeg, rank: number, marketCount: number, liveData?: {
  totalPredictions: number
  joinedDate: number
  avgBuyPrice: number
  totalCost: number
  unrealizedPnl: number
  tradeCount: number
}): TopHolder {
  return {
    rank,
    proxyWallet: rep.proxyWallet,
    username: (rep.name && !rep.name.startsWith('0x')) ? rep.name : (rep.pseudonym || rep.name || undefined),
    displayName: rep.name || rep.pseudonym || undefined,
    profileImage: rep.profileImageOptimized || rep.profileImage,
    outcome: rep.outcome,
    outcomeIndex: rep.outcomeIndex,
    shares: rep.shares,
    avgBuyPrice: liveData?.avgBuyPrice ?? 0,
    totalCost: liveData?.totalCost ?? 0,
    currentPrice: rep.currentPrice,
    unrealizedPnl: liveData?.unrealizedPnl ?? 0,
    tradeCount: liveData?.tradeCount ?? 0,
    profileUrl: `https://polymarket.com/profile/${rep.proxyWallet}`,
    totalPredictions: liveData?.totalPredictions ?? 0,
    joinedDate: liveData?.joinedDate ?? 0,
    redeemCount: 0,
    winRate: -1,
    marketTitle: rep.marketTitle,
    marketSlug: rep.marketSlug,
    eventSlug: rep.eventSlug,
    conditionId: rep.conditionId,
    marketCount,
  }
}

async function fetchEventTopHolders(eventSlug: string, limit: number): Promise<TopHoldersResponse> {
  const event = await polymarketAPI.getEvent(eventSlug)
  if (!event) throw new Error('Event not found')

  const markets: EventMarket[] = (event.groupedMarkets ?? [])
    .filter((m: GammaMarket) =>
      !!m.conditionId &&
      /^0x[a-fA-F0-9]{64}$/.test(m.conditionId) &&
      Array.isArray(m.outcomePrices) && m.outcomePrices.length > 0,
    )
    .map((m: GammaMarket) => ({
      conditionId: m.conditionId,
      title: m.title || m.question || m.slug,
      slug: m.slug,
      eventSlug: m.eventSlug || event.slug,
      tokenIds: m.clobTokenIds ?? [],
      outcomes: m.outcomes ?? [],
      outcomePrices: m.outcomePrices ?? [],
    }))

  const emptyResponse = (): TopHoldersResponse => ({
    conditionId: '',
    eventSlug: event.slug,
    outcomeGroups: [{ outcome: 'Top', tokenId: '', currentPrice: 0, holders: [] }],
    fetchedAt: new Date().toISOString(),
  })

  if (markets.length === 0) return emptyResponse()

  // 1 /holders call per market (all outcomes), concurrency-limited.
  const perMarket = await pLimit(
    markets.map(m => () => fetchMarketHoldersAllOutcomes(m, 300)),
    4,
  )
  const allLegs = perMarket.flat()
  if (allLegs.length === 0) return emptyResponse()

  // Pool by wallet: representative = the wallet's single largest position (by
  // shares) anywhere in the event; also track how many markets it holds.
  const byWallet = new Map<string, { rep: PooledLeg; markets: Set<string> }>()
  for (const leg of allLegs) {
    const key = leg.proxyWallet.toLowerCase()
    const existing = byWallet.get(key)
    if (!existing) {
      byWallet.set(key, { rep: leg, markets: new Set([leg.conditionId]) })
    } else {
      existing.markets.add(leg.conditionId)
      if (leg.shares > existing.rep.shares) existing.rep = leg
    }
  }

  const ranked = Array.from(byWallet.values())
    .sort((a, b) => b.rep.shares - a.rep.shares)
    .slice(0, limit)

  // Enrich only the top `limit` wallets — drop the win-rate/redeem call.
  const holders = await pLimit(
    ranked.map((entry, idx) => async () => {
      const { rep, markets: mkts } = entry
      try {
        const liveData = await fetchUserLiveData(rep.proxyWallet, rep.conditionId, rep.tokenId, { includeWinRate: false })
        return holderFromLeg(rep, idx + 1, mkts.size, liveData)
      } catch {
        return holderFromLeg(rep, idx + 1, mkts.size)
      }
    }),
    5,
  )

  holders.forEach((h, i) => { h.rank = i + 1 })

  return {
    conditionId: '',
    eventSlug: event.slug,
    outcomeGroups: [{ outcome: 'Top', tokenId: '', currentPrice: 0, holders }],
    fetchedAt: new Date().toISOString(),
  }
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<APIResponse<TopHoldersResponse>>
) {
  if (req.method !== 'GET') {
    return res.status(405).json(createErrorResponse('Method not allowed'))
  }

  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=120')

  // ── Event-wide mode: pool the top holders across every market in the event ──
  const eventSlug = typeof req.query.eventSlug === 'string' ? req.query.eventSlug.trim() : ''
  if (eventSlug) {
    const eventLimit = Math.min(100, Math.max(1, Number.parseInt((req.query.limit as string) || '100', 10)))
    const eventCacheKey = `top-holders-event-v1:${eventSlug}:${eventLimit}`
    const cachedEvent = cache.get<TopHoldersResponse>(eventCacheKey)
    if (cachedEvent) {
      return res.status(200).json(createSuccessResponse(cachedEvent))
    }
    try {
      const response = await fetchEventTopHolders(eventSlug, eventLimit)
      cache.set(eventCacheKey, response, 60_000)
      return res.status(200).json(createSuccessResponse(response))
    } catch (err) {
      console.error('[top-holders] event error:', err)
      return res.status(500).json(
        createErrorResponse(err instanceof Error ? err.message : 'Internal server error'),
      )
    }
  }

  const conditionId = req.query.conditionId as string | undefined
  const tokenIdsParam = (req.query.tokenIds as string | undefined) ?? ''
  const outcomesParam = (req.query.outcomes as string | undefined) ?? ''
  const limitParam = Math.min(50, Math.max(1, Number.parseInt((req.query.limit as string) || '50', 10)))

  if (!conditionId) {
    return res.status(400).json(createErrorResponse('Missing required query param: conditionId'))
  }
  if (!/^0x[a-fA-F0-9]{64}$/.test(conditionId)) {
    return res.status(400).json(createErrorResponse('Invalid conditionId'))
  }

  const tokenIds = tokenIdsParam ? tokenIdsParam.split(',').map(s => s.trim()).filter(Boolean) : []
  const outcomes = outcomesParam ? outcomesParam.split(',').map(s => s.trim()).filter(Boolean) : []

  const cacheKey = `top-holders-v6:${conditionId}:${tokenIds.join('+')}:${limitParam}`
  const cached = cache.get<TopHoldersResponse>(cacheKey)
  if (cached) {
    return res.status(200).json(createSuccessResponse(cached))
  }

  try {
    const groupDefs: { tokenId: string; outcome: string; outcomeIndex: number }[] =
      tokenIds.length > 0
        ? tokenIds.map((tid, i) => ({
            tokenId: tid,
            outcome: outcomes[i] ?? `Outcome ${i + 1}`,
            outcomeIndex: i,
          }))
        : [{ tokenId: '', outcome: 'All', outcomeIndex: 0 }]

    const outcomeGroups = await pLimit(
      groupDefs.map(g => () =>
        fetchOutcomeHolders(conditionId, g.tokenId, g.outcome, g.outcomeIndex, limitParam)
      ),
      2
    )

    const response: TopHoldersResponse = {
      conditionId,
      outcomeGroups,
      fetchedAt: new Date().toISOString(),
    }

    cache.set(cacheKey, response, 60_000)
    return res.status(200).json(createSuccessResponse(response))
  } catch (err) {
    console.error('[top-holders] Error:', err)
    return res.status(500).json(
      createErrorResponse(err instanceof Error ? err.message : 'Internal server error')
    )
  }
}