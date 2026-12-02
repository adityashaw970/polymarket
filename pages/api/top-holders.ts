import type { NextApiRequest, NextApiResponse } from 'next'
import { cache } from '../../cache'
import { polymarketAPI, fetchDataApiV2 } from '../../polymarket-api'
import { computeTrueWalletWinRate, createSuccessResponse, createErrorResponse, pLimit, type WalletWinRateStats } from '../../utils'
import { APIResponse, GammaMarket, holderLabel, type UserPosition } from '../../types'

// Event-wide mode pools holders across every market in an event, then enriches
// up to 100 wallets — more upstream calls than the single-market path, so give
// the route headroom past the platform's default function timeout.
export const config = { maxDuration: 60 }

export interface TopHolder {
  rank: number
  proxyWallet: string
  /**
   * The single rendered name for this wallet, from `holderLabel`.
   *
   * Deliberately one field rather than the `username` + `displayName` pair this
   * used to carry: those were computed by two different rules from the same two
   * source fields, so two panels reading two fields showed one wallet as two
   * people. A single field removes the choice at the type level.
   */
  label: string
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
  /** Number of settled winning markets (realized net PnL > $0.01) */
  redeemCount: number
  /** Real directional settled-market win rate in [0, 1] (excludes >=98c bond farms when >=3 real markets exist), or -1 */
  winRate: number
  winCount?: number
  lossCount?: number
  settledMarkets?: number
  rawWinRate?: number
  allWins?: number
  allLosses?: number
  dollarWinRate?: number
  profitFactor?: number | null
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

const EMPTY_WIN_RATE_STATS: WalletWinRateStats = {
  winRate: -1,
  rawWinRate: -1,
  dollarWinRate: -1,
  profitFactor: null,
  wins: 0,
  losses: 0,
  settledMarkets: 0,
  realWins: 0,
  realLosses: 0,
  realSettledMarkets: 0,
  winUsd: 0,
  lossUsd: 0,
  realizedPnl: 0,
}

async function fetchTrueWinRateStats(
  proxyWallet: string,
  maxPages = 3,
): Promise<WalletWinRateStats> {
  const key = `wallet-winrate-v3:${proxyWallet.toLowerCase()}`
  const cached = cache.get<WalletWinRateStats>(key)
  if (cached) return cached

  // Polymarket omits unredeemed $0 losing tokens from CLOSED (they stay in OPEN
  // with redeemable: true, current_price: 0, total_pnl < 0). Reconcile both.
  const [closed, openAll] = await Promise.all([
    polymarketAPI.getClosedPositions({ user: proxyWallet, limit: 500, maxPages }).catch((): UserPosition[] => []),
    polymarketAPI.getPositions({ user: proxyWallet, limit: 500 }).catch((): UserPosition[] => []),
  ])
  const stats = computeTrueWalletWinRate(closed, openAll)
  if (stats.settledMarkets > 0) {
    cache.set(key, stats, 10 * 60 * 1000)
  }
  return stats
}

interface UserLiveData {
  totalPredictions: number
  joinedDate: number
  avgBuyPrice: number
  totalCost: number
  unrealizedPnl: number
  tradeCount: number
  redeemCount: number
  winRate: number
  winCount: number
  lossCount: number
  settledMarkets: number
  rawWinRate: number
  allWins: number
  allLosses: number
  dollarWinRate: number
  profitFactor: number | null
}

/**
 * Fetch live user data from the Data API:
 * - totalPredictions: number of distinct markets the user has positions in
 * - joinedDate: timestamp of their earliest trade (first on-chain activity)
 * - avgBuyPrice / totalCost / unrealizedPnl: from the positions endpoint for this market
 * - winRate / dollarWinRate / profitFactor: true net-realized-PnL stats across CLOSED + settled OPEN markets
 */
async function fetchUserLiveData(
  proxyWallet: string,
  conditionId: string,
  tokenId: string,
  opts?: { includeWinRate?: boolean; winRateMaxPages?: number },
): Promise<UserLiveData> {
  const includeWinRate = opts?.includeWinRate !== false
  const defaultResult: UserLiveData = {
    totalPredictions: 0,
    joinedDate: 0,
    avgBuyPrice: 0,
    totalCost: 0,
    unrealizedPnl: 0,
    tradeCount: 0,
    redeemCount: 0,
    winRate: -1,
    winCount: 0,
    lossCount: 0,
    settledMarkets: 0,
    rawWinRate: -1,
    allWins: 0,
    allLosses: 0,
    dollarWinRate: -1,
    profitFactor: null,
  }

  try {
    const [tradedCountResult, marketPositionResult, earliestActivityResult, marketTradesResult, winStatsResult] =
      await Promise.allSettled([
        fetchTradedCount(proxyWallet),
        polymarketAPI.getPositions({ user: proxyWallet, market: conditionId, limit: 10 }),
        fetchEarliestActivityTimestamp(proxyWallet),
        polymarketAPI.getTrades({ user: proxyWallet, market: conditionId, side: 'BUY', limit: 500, sortBy: 'timestamp', sortDirection: 'desc' }),
        includeWinRate
          ? fetchTrueWinRateStats(proxyWallet, opts?.winRateMaxPages ?? 3)
          : Promise.resolve<WalletWinRateStats>(EMPTY_WIN_RATE_STATS),
      ])

    const totalPredictions =
      tradedCountResult.status === 'fulfilled' ? tradedCountResult.value : 0

    let avgBuyPrice = 0
    let totalCost = 0
    let unrealizedPnl = 0
    const openPosList = marketPositionResult.status === 'fulfilled' ? marketPositionResult.value : []

    if (openPosList.length > 0) {
      const matchingPos = openPosList.find(p => p.asset === tokenId) ?? openPosList[0]
      avgBuyPrice = toNum(matchingPos.avgPrice)
      totalCost = toNum(matchingPos.initialValue)
      unrealizedPnl = toNum(matchingPos.cashPnl)
    } else if (marketTradesResult.status === 'fulfilled' && marketTradesResult.value.length > 0) {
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

    const winStats = winStatsResult.status === 'fulfilled'
      ? winStatsResult.value
      : EMPTY_WIN_RATE_STATS
    const useReal = winStats.realSettledMarkets >= 3

    return {
      totalPredictions,
      joinedDate,
      avgBuyPrice,
      totalCost,
      unrealizedPnl,
      tradeCount,
      redeemCount: winStats.wins,
      winRate: winStats.winRate,
      winCount: useReal ? winStats.realWins : winStats.wins,
      lossCount: useReal ? winStats.realLosses : winStats.losses,
      settledMarkets: useReal ? winStats.realSettledMarkets : winStats.settledMarkets,
      rawWinRate: winStats.rawWinRate,
      allWins: winStats.wins,
      allLosses: winStats.losses,
      dollarWinRate: winStats.dollarWinRate,
      profitFactor: winStats.profitFactor,
    }
  } catch {
    return defaultResult
  }
}

/**
 * Holders for one outcome token. Data API v2 /holders filters by `condition`
 * and returns one bucket per outcome token; keep the bucket matching `tokenId`
 * (falling back to the outcome index when the token can't be matched).
 */
async function fetchHoldersForToken(
  conditionId: string,
  tokenId: string,
  outcomeIndex: number,
  limit: number,
): Promise<RawHolder[]> {
  try {
    const page = await fetchDataApiV2(
      '/v2/holders',
      { condition: conditionId, limit: limit + 20 },
      { timeoutMs: 6_000 },
    )

    const all: RawHolder[] = []
    const matched: RawHolder[] = []
    for (const obj of page.rows) {
      if (!Array.isArray((obj as { holders?: unknown }).holders)) continue
      const bucket = obj as { token?: string; asset?: string; holders: RawHolder[] }
      const bucketToken = String(bucket.token ?? bucket.asset ?? '')
      all.push(...bucket.holders)
      if (tokenId && bucketToken.toLowerCase() === tokenId.toLowerCase()) matched.push(...bucket.holders)
    }
    if (matched.length > 0) return matched

    const byIndex = all.filter(h => h.outcomeIndex === outcomeIndex)
    return byIndex.length > 0 ? byIndex : all
  } catch {
    return []
  }
}

/** Prediction count from Data API v2 /user-stats (replaces retired /traded). */
async function fetchTradedCount(proxyWallet: string): Promise<number> {
  try {
    return await polymarketAPI.getTradedCount(proxyWallet)
  } catch {
    return 0
  }
}

/**
 * Wallet join date (ms). v2 /activity is newest-first only, so the old
 * "earliest activity row" trick no longer works; /user-stats exposes the real
 * join date directly.
 */
async function fetchEarliestActivityTimestamp(proxyWallet: string): Promise<number> {
  try {
    const stats = await polymarketAPI.getUserStats(proxyWallet)
    return stats?.joinedAt ?? 0
  } catch {
    return 0
  }
}

/**
 * Fetch the current midpoint price for a token from the CLOB API.
 * Returns 0 on failure.
 */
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
          label: holderLabel(raw),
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
          winCount: liveData.winCount,
          lossCount: liveData.lossCount,
          settledMarkets: liveData.settledMarkets,
          rawWinRate: liveData.rawWinRate,
          allWins: liveData.allWins,
          allLosses: liveData.allLosses,
          dollarWinRate: liveData.dollarWinRate,
          profitFactor: liveData.profitFactor,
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
      label: holderLabel(raw),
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
  try {
    // Data API v2: one /holders?condition= call returns a bucket per outcome token.
    const page = await fetchDataApiV2(
      '/v2/holders',
      { condition: market.conditionId, limit },
      { timeoutMs: 6_000 },
    )

    const legs: PooledLeg[] = []
    for (const obj of page.rows) {
      if (Array.isArray((obj as { holders?: unknown }).holders)) {
        const bucket = obj as { token?: string; asset?: string; holders: RawHolder[] }
        const bucketToken = String(bucket.token ?? bucket.asset ?? '')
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
  }
}

function holderFromLeg(rep: PooledLeg, rank: number, marketCount: number, liveData?: UserLiveData): TopHolder {
  return {
    rank,
    proxyWallet: rep.proxyWallet,
    label: holderLabel(rep),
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
    redeemCount: liveData?.redeemCount ?? 0,
    winRate: liveData?.winRate ?? -1,
    winCount: liveData?.winCount ?? 0,
    lossCount: liveData?.lossCount ?? 0,
    settledMarkets: liveData?.settledMarkets ?? 0,
    rawWinRate: liveData?.rawWinRate ?? -1,
    allWins: liveData?.allWins ?? 0,
    allLosses: liveData?.allLosses ?? 0,
    dollarWinRate: liveData?.dollarWinRate ?? -1,
    profitFactor: liveData?.profitFactor ?? null,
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

  // Enrich all ranked holders with live position stats and real settled win rate
  // (results are cached 10m per wallet; pages 1-3 fetch up to 1,500 closed rows,
  // deeper pages fetch up to 1,000 closed rows + 500 open rows for fast pagination).
  const holders = await pLimit(
    ranked.map((entry, idx) => async () => {
      const { rep, markets: mkts } = entry
      try {
        const liveData = await fetchUserLiveData(rep.proxyWallet, rep.conditionId, rep.tokenId, {
          includeWinRate: true,
          winRateMaxPages: idx < 45 ? 3 : 2,
        })
        return holderFromLeg(rep, idx + 1, mkts.size, liveData)
      } catch {
        return holderFromLeg(rep, idx + 1, mkts.size)
      }
    }),
    8,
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
    const eventCacheKey = `top-holders-event-v4:${eventSlug}:${eventLimit}`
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

  const cacheKey = `top-holders-v8:${conditionId}:${tokenIds.join('+')}:${limitParam}`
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