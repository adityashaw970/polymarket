import type { NextApiRequest, NextApiResponse } from 'next'

import { cache } from '@/cache'
import { polymarketAPI } from '@/polymarket-api'
import {
  analyzePnLCurve,
  scoreInsiderCurve,
  normalizeInsiderPositions,
  type IdentifiedInsider,
} from '@/insider-pnl-analyzer'
import { createErrorResponse, createSuccessResponse, pLimit } from '@/utils'
import type { APIResponse } from '@/types'

interface ProvenWalletPosition {
  marketTitle: string
  outcome: string
  size: number
  avgPrice: number
  curPrice: number
  currentValue: number
  cashPnl: number
  percentPnl: number
}

interface ProvenWallet {
  wallet: string
  displayName?: string
  profileImage?: string
  pnl: number
  volume: number
  predictions: number
  winRate: number
  joinedDaysAgo: number
  insiderScore: number
  insiderGrade: string
  reasons: string[]
  livePositions: ProvenWalletPosition[]
  livePositionsError: boolean
}

interface ProvenWalletsResponse {
  wallets: ProvenWallet[]
  totalScanned: number
  criteria: { minScore: number }
  computedAt: string
  note: string
}

const CACHE_KEY = 'proven-wallets-v2'
const CACHE_TTL = 5 * 60 * 1000
const DEFAULT_LIMIT = 8
const MAX_LIMIT = 20
const CONCURRENCY = 4

function toInt(value: unknown, fallback: number): number {
  if (typeof value !== 'string') return fallback
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

/**
 * GET /api/insider-watch/proven-wallets
 *
 * Identifies wallets with insider-like P&L curves from the Polymarket
 * leaderboard and shows their current live positions. Uses P&L curve
 * analysis (monotonicity, drawdown, win-rate consistency, profit
 * distribution) instead of the paper-trading ledger, so results appear
 * immediately from real historical data.
 *
 * Query params:
 *   ?limit=<n>        — max wallets to return (default 8, max 20)
 *   ?minScore=<0-100> — minimum curve insider score (default 40)
 */
export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<APIResponse<ProvenWalletsResponse>>,
) {
  if (req.method !== 'GET') {
    return res.status(405).json(createErrorResponse('Method not allowed'))
  }

  const limit = Math.min(MAX_LIMIT, Math.max(1, toInt(req.query.limit, DEFAULT_LIMIT)))
  const minScore = Math.min(100, Math.max(0, toInt(req.query.minScore, 40)))

  const cached = cache.get<ProvenWalletsResponse>(CACHE_KEY)
  if (cached) {
    res.setHeader('X-Cache', 'HIT')
    const filtered = {
      ...cached,
      wallets: cached.wallets
        .filter(w => w.insiderScore >= minScore)
        .slice(0, limit),
    }
    return res.status(200).json(createSuccessResponse(filtered))
  }

  try {
    // Fetch leaderboard across time periods for diverse wallet coverage
    const [monthLeaders, weekLeaders, dayLeaders] = await Promise.all([
      polymarketAPI.getLeaderboard({ limit: 50, timePeriod: 'MONTH', orderBy: 'pnl' }),
      polymarketAPI.getLeaderboard({ limit: 50, timePeriod: 'WEEK', orderBy: 'pnl' }),
      polymarketAPI.getLeaderboard({ limit: 50, timePeriod: 'DAY', orderBy: 'pnl' }),
    ])

    // Deduplicate
    const walletMap = new Map<string, typeof monthLeaders[0]>()
    for (const user of [...monthLeaders, ...weekLeaders, ...dayLeaders]) {
      if (!user.proxyWallet) continue
      const existing = walletMap.get(user.proxyWallet)
      if (!existing || user.pnl > existing.pnl) {
        walletMap.set(user.proxyWallet, user)
      }
    }

    // Soft filter: only require positive PnL. We validate trade count AFTER
    // fetching trades, since predictionsCount from the leaderboard API may be 0.
    const candidates = [...walletMap.values()]
      .filter(u => u.pnl > 0)
      .sort((a, b) => b.pnl - a.pnl)
      .slice(0, 25)

    const analyzed = await pLimit(
      candidates.map((user) => async (): Promise<ProvenWallet | null> => {
        try {
          // Enrich predictionsCount if the leaderboard didn't provide it
          let predictionsCount = user.predictionsCount
          if (predictionsCount <= 0) {
            try {
              predictionsCount = await polymarketAPI.getTradedCount(user.proxyWallet)
            } catch { predictionsCount = 0 }
          }
          // Skip wallets with too few trades (now validated with real data)
          if (predictionsCount > 0 && predictionsCount < 5) return null

          const trades = await polymarketAPI.getTrades({
            user: user.proxyWallet,
            limit: 200,
            sortBy: 'timestamp',
            sortDirection: 'desc',
          })

          if (trades.length < 5) return null

          // Estimate joinedDaysAgo from trade timestamps if not provided
          let joinedDaysAgo = user.joinedDaysAgo
          if (joinedDaysAgo <= 0 && trades.length > 0) {
            const oldest = Math.min(...trades.map(t => t.timestamp).filter(t => t > 0))
            if (oldest > 0) {
              joinedDaysAgo = Math.max(1, Math.floor((Date.now() - oldest) / (24 * 60 * 60 * 1000)))
            } else {
              joinedDaysAgo = 30 // fallback
            }
          }
          if (joinedDaysAgo <= 0) joinedDaysAgo = 30

          const curveMetrics = analyzePnLCurve(trades, user.pnl, joinedDaysAgo)

          // Estimate win rate: use predictionsCount if available, or trade count
          const effectivePredictions = predictionsCount > 0 ? predictionsCount : trades.length
          const estimatedWinRate = user.volume > 0
            ? Math.max(0, Math.min(1, 0.5 + Math.min(0.45, (user.pnl / user.volume) * 1.5)))
            : undefined
          const curveAnalysis = scoreInsiderCurve(curveMetrics, estimatedWinRate)

          if (curveAnalysis.score < 30) return null

          // Fetch live positions
          let livePositions: ProvenWalletPosition[] = []
          let livePositionsError = false
          try {
            const rawPositions = await polymarketAPI.getPositions({
              user: user.proxyWallet,
              limit: 100,
            })
            livePositions = rawPositions
              .filter(p => p.currentValue > 0)
              .sort((a, b) => b.currentValue - a.currentValue)
              .slice(0, 5)
              .map(p => ({
                marketTitle: p.marketTitle,
                outcome: p.outcome,
                size: p.size,
                avgPrice: p.avgPrice,
                curPrice: p.price,
                currentValue: p.currentValue,
                cashPnl: p.cashPnl,
                percentPnl: p.percentPnl,
              }))
          } catch {
            livePositionsError = true
          }

          return {
            wallet: user.proxyWallet,
            displayName: user.userDisplayName || user.userUsername,
            profileImage: user.profileImage,
            pnl: user.pnl,
            volume: user.volume,
            predictions: predictionsCount > 0 ? predictionsCount : trades.length,
            winRate: estimatedWinRate ?? curveMetrics.winRate,
            joinedDaysAgo,
            insiderScore: curveAnalysis.score,
            insiderGrade: curveAnalysis.grade,
            reasons: curveAnalysis.reasons,
            livePositions,
            livePositionsError,
          }
        } catch {
          return null
        }
      }),
      CONCURRENCY,
    )

    const wallets = analyzed
      .filter((w): w is ProvenWallet => w !== null)
      .sort((a, b) => b.insiderScore - a.insiderScore)

    const response: ProvenWalletsResponse = {
      wallets: wallets.slice(0, MAX_LIMIT),
      totalScanned: candidates.length,
      criteria: { minScore },
      computedAt: new Date().toISOString(),
      note: 'Insider scores are based on P&L curve analysis of real Polymarket trading history. Wallets with consistently rising profit curves, low drawdowns, and high win rates across many predictions score highest. Live positions show what these wallets are holding RIGHT NOW.',
    }

    cache.set(CACHE_KEY, response, CACHE_TTL)

    const filtered = {
      ...response,
      wallets: response.wallets
        .filter(w => w.insiderScore >= minScore)
        .slice(0, limit),
    }

    return res.status(200).json(createSuccessResponse(filtered))
  } catch (error) {
    console.error('[proven-wallets] failed:', error)
    return res
      .status(502)
      .json(createErrorResponse('Failed to scan for proven wallets. Please retry.'))
  }
}
