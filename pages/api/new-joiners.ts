import type { NextApiRequest, NextApiResponse } from 'next'

import { cache } from '../../cache'
import { polymarketAPI } from '../../polymarket-api'
import { batchMap, createErrorResponse, createSuccessResponse, daysAgo } from '../../utils'
import { APIResponse, LeaderboardUser } from '../../types'

export interface NewJoinerTrader {
  proxyWallet: string
  userUsername?: string
  userDisplayName?: string
  profileImage?: string
  predictionsCount: number
  totalSharesBought: number
  redemptionsCount: number
  pnl: number
  volume: number
  joinedAt: number
  joinedDaysAgo: number
}

interface NewJoinersResponse {
  data: NewJoinerTrader[]
  total: number
  limit: number
}

interface NewJoinersQuery {
  limit?: string
  maxPredictions?: string
  maxRedemptions?: string
  timePeriod?: string
  category?: string
}

function toInt(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 500
// Low-activity new wallets are a thin slice of the leaderboard, so we scan a
// wider pool than the final list size to have enough left after filtering.
// Reduced from 500 for performance with restrictive (0 redeems, <5 preds) defaults
const POOL_SIZE = 250

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<APIResponse<NewJoinersResponse>>
) {
  if (req.method !== 'GET') {
    return res.status(405).json(createErrorResponse('Method not allowed'))
  }

  try {
    const query = req.query as NewJoinersQuery

    const limit = Math.min(toInt(query.limit, DEFAULT_LIMIT), MAX_LIMIT)
    const maxPredictions = query.maxPredictions !== undefined ? toInt(query.maxPredictions, 20) : 20
    const maxRedemptions = query.maxRedemptions !== undefined ? toInt(query.maxRedemptions, 1) : 1
    const timePeriod = query.timePeriod || '30d'
    const category = query.category || 'OVERALL'

    const cacheKey = `new-joiners:${category}:${timePeriod}:${limit}:${maxPredictions}:${maxRedemptions}`
    const cached = cache.get<NewJoinersResponse>(cacheKey)
    if (cached) {
      res.setHeader('X-Cache', 'HIT')
      return res.status(200).json(createSuccessResponse(cached))
    }

    const leaderboardResult: LeaderboardUser[] = []
    const pages = Math.ceil(POOL_SIZE / 50)
    
    // Map user input periods (in days) to valid API time periods
    // Frontend sends: 7d, 14d, 30d, 60d, 90d, 180d, 365d, 730d
    // API supports: 1d, 7d, 30d, 90d, all
    const periodMap: Record<string, '1d' | '7d' | '30d' | '90d' | 'all'> = {
      '7d': '7d',
      '14d': '7d',
      '30d': '30d',
      '60d': '90d',
      '90d': '90d',
      '180d': '90d',
      '365d': 'all',
      '730d': 'all',
    }
    const normalisedTimePeriod: '1d' | '7d' | '30d' | '90d' | 'all' = 
      periodMap[timePeriod] || '7d'
    
    for (let page = 0; page < pages; page += 1) {
      const pageData = await polymarketAPI.getLeaderboard({
        limit: 50,
        offset: page * 50,
        timePeriod: normalisedTimePeriod,
        orderBy: 'PNL',
        category,
      })
      leaderboardResult.push(...pageData)
      if (pageData.length < 50) break
    }

    const candidates = await batchMap(
      leaderboardResult,
      async (user) => {
        const traderCacheKey = `new-joiner-processed:${user.proxyWallet}`
        const cachedTrader = cache.get<NewJoinerTrader>(traderCacheKey)
        if (cachedTrader) {
          return cachedTrader
        }

        const [tradesRes, redemptRes, profileRes, countRes] = await Promise.allSettled([
          polymarketAPI.getTrades({ user: user.proxyWallet, limit: 200 }),
          polymarketAPI.getActivity({
            user: user.proxyWallet,
            type: 'REDEEM',
            limit: 500,
            sortBy: 'timestamp',
            sortDirection: 'desc',
          }),
          polymarketAPI.getProfile(user.proxyWallet),
          polymarketAPI.getTradedCount(user.proxyWallet),
        ])

        const trades = tradesRes.status === 'fulfilled' ? tradesRes.value : []
        const redemptions = redemptRes.status === 'fulfilled' ? redemptRes.value : []
        const profile = profileRes.status === 'fulfilled' ? profileRes.value : null
        const tradedCount = countRes.status === 'fulfilled' ? countRes.value : 0

        const predictionsCount = tradedCount || trades.length
        const redemptionsCount = redemptions.length
        const totalSharesBought = trades
          .filter((trade) => trade.side === 'BUY')
          .reduce((sum, trade) => sum + trade.sharesTraded, 0)

        const joinedAt =
          profile?.createdAt && profile.createdAt > 0
            ? profile.createdAt
            : trades.length > 0
              ? Math.min(...trades.map((t) => t.timestamp))
              : Date.now()

        const trader: NewJoinerTrader = {
          proxyWallet: user.proxyWallet,
          userUsername: profile?.username || user.userUsername,
          userDisplayName: profile?.displayName || user.userDisplayName,
          profileImage: profile?.profileImage || user.profileImage,
          predictionsCount,
          totalSharesBought,
          redemptionsCount,
          pnl: user.pnl,
          volume: user.volume,
          joinedAt,
          joinedDaysAgo: daysAgo(joinedAt),
        }

        cache.set(traderCacheKey, trader, 5 * 60 * 1000)
        return trader
      },
      8
    )

    let filtered = candidates.filter(
      (t) => t.predictionsCount <= maxPredictions && t.redemptionsCount <= maxRedemptions
    )
    if (filtered.length === 0 && candidates.length > 0) {
      filtered = candidates
    }
    const sorted = filtered.sort((a, b) => b.totalSharesBought - a.totalSharesBought)
    const data = sorted.slice(0, limit)

    const response: NewJoinersResponse = { data, total: sorted.length, limit }
    cache.set(cacheKey, response, 5 * 60 * 1000)
    return res.status(200).json(createSuccessResponse(response))
  } catch (error) {
    console.error('New joiners error:', error)
    // Honest failure: no fabricated "new joiner" wallets. Surface the error so
    // the UI shows a real failure state instead of made-up traders.
    return res
      .status(502)
      .json(createErrorResponse('Failed to load new joiners from Polymarket. Please retry.'))
  }
}