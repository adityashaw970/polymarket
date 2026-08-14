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
import type { APIResponse, LeaderboardUser } from '@/types'

interface TopInsidersResponse {
  insiders: IdentifiedInsider[]
  scannedWallets: number
  identifiedCount: number
  computedAt: string
  note: string
}

const CACHE_KEY = 'top-insiders'
const CACHE_TTL = 5 * 60 * 1000 // 5 min — leaderboard doesn't change fast
const LEADERBOARD_FETCH_LIMIT = 50
const TRADE_HISTORY_LIMIT = 200
const POSITION_CONCURRENCY = 4
const MIN_PREDICTIONS_TO_ANALYZE = 10
const MIN_INSIDER_SCORE = 35 // Show anything above "INCONCLUSIVE"

/**
 * GET /api/insider-watch/top-insiders
 *
 * Scans the Polymarket leaderboard across multiple time periods, fetches
 * trade history for each top wallet, runs P&L curve analysis to identify
 * insiders, and returns their current live positions.
 *
 * This replaces the paper-trader-based approach — instead of waiting months
 * for simulated positions to resolve, we analyze ACTUAL historical P&L
 * curves from the leaderboard RIGHT NOW.
 *
 * Query params:
 *   ?limit=<n>        — max insiders to return (default 10, max 20)
 *   ?minScore=<0-100> — minimum curve insider score (default 35)
 */
export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<APIResponse<TopInsidersResponse>>,
) {
  if (req.method !== 'GET') {
    return res.status(405).json(createErrorResponse('Method not allowed'))
  }

  const limit = Math.min(20, Math.max(1, toInt(req.query.limit, 10)))
  const minScore = Math.min(100, Math.max(0, toInt(req.query.minScore, MIN_INSIDER_SCORE)))

  // Check cache first
  const cached = cache.get<TopInsidersResponse>(CACHE_KEY)
  if (cached) {
    res.setHeader('X-Cache', 'HIT')
    // Apply client-side filters to cached data
    const filtered = {
      ...cached,
      insiders: cached.insiders
        .filter(i => i.curveAnalysis.score >= minScore)
        .slice(0, limit),
    }
    return res.status(200).json(createSuccessResponse(filtered))
  }

  try {
    // Fetch leaderboard across multiple time periods to get a diverse set of wallets
    const [monthLeaders, weekLeaders, dayLeaders] = await Promise.all([
      polymarketAPI.getLeaderboard({ limit: LEADERBOARD_FETCH_LIMIT, timePeriod: 'MONTH', orderBy: 'pnl' }),
      polymarketAPI.getLeaderboard({ limit: LEADERBOARD_FETCH_LIMIT, timePeriod: 'WEEK', orderBy: 'pnl' }),
      polymarketAPI.getLeaderboard({ limit: LEADERBOARD_FETCH_LIMIT, timePeriod: 'DAY', orderBy: 'pnl' }),
    ])

    // Deduplicate wallets across time periods
    const walletMap = new Map<string, LeaderboardUser>()
    for (const user of [...monthLeaders, ...weekLeaders, ...dayLeaders]) {
      if (!user.proxyWallet) continue
      // Keep the entry with more data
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
      .slice(0, 40) // Analyze top 40 wallets max

    console.log(`[top-insiders] Analyzing ${candidates.length} wallets from leaderboard...`)

    // Analyze each candidate in parallel (bounded concurrency)
    const analyzed = await pLimit(
      candidates.map((user) => async (): Promise<IdentifiedInsider | null> => {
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

          // Fetch trade history for curve analysis
          const trades = await polymarketAPI.getTrades({
            user: user.proxyWallet,
            limit: TRADE_HISTORY_LIMIT,
            sortBy: 'timestamp',
            sortDirection: 'desc',
          })

          if (trades.length < 5) return null // Not enough data

          // Compute win rate from leaderboard data
          // The leaderboard gives us pnl and volume. Win rate can be estimated
          // from the profile or derived from trades.
          // Estimate joinedDaysAgo from trade timestamps if not provided
          let joinedDaysAgo = user.joinedDaysAgo
          if (joinedDaysAgo <= 0 && trades.length > 0) {
            const oldest = Math.min(...trades.map(t => t.timestamp).filter(t => t > 0))
            if (oldest > 0) {
              joinedDaysAgo = Math.max(1, Math.floor((Date.now() - oldest) / (24 * 60 * 60 * 1000)))
            } else {
              joinedDaysAgo = 30
            }
          }
          if (joinedDaysAgo <= 0) joinedDaysAgo = 30

          // Run P&L curve analysis
          const curveMetrics = analyzePnLCurve(trades, user.pnl, joinedDaysAgo)

          // Compute win rate from leaderboard data if available
          // We'll use the trade-derived one as fallback
          const effectivePredictions = predictionsCount > 0 ? predictionsCount : trades.length
          const leaderboardWinRate = effectivePredictions > 0 && user.pnl > 0
            ? estimateWinRateFromPnL(user.pnl, user.volume, effectivePredictions)
            : undefined

          const curveAnalysis = scoreInsiderCurve(curveMetrics, leaderboardWinRate)

          // Only fetch positions for wallets that score high enough
          if (curveAnalysis.score < MIN_INSIDER_SCORE) return null

          // Fetch current live positions
          let livePositions: IdentifiedInsider['livePositions'] = []
          let livePositionsError = false
          try {
            const rawPositions = await polymarketAPI.getPositions({
              user: user.proxyWallet,
              limit: 100,
            })
            livePositions = normalizeInsiderPositions(rawPositions)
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
            winRate: leaderboardWinRate ?? curveMetrics.winRate,
            joinedDaysAgo,
            curveAnalysis,
            livePositions,
            livePositionsError,
            analyzedAt: Date.now(),
          }
        } catch (err) {
          console.warn(`[top-insiders] Failed to analyze wallet ${user.proxyWallet}:`, err)
          return null
        }
      }),
      POSITION_CONCURRENCY,
    )

    // Filter out nulls and sort by insider score
    const insiders = analyzed
      .filter((i): i is IdentifiedInsider => i !== null)
      .sort((a, b) => b.curveAnalysis.score - a.curveAnalysis.score)

    const response: TopInsidersResponse = {
      insiders: insiders.slice(0, 20), // Cache up to 20
      scannedWallets: candidates.length,
      identifiedCount: insiders.length,
      computedAt: new Date().toISOString(),
      note: 'Insider scores are based on P&L curve analysis: monotonicity, max drawdown, win rate consistency, profit distribution, and ramp speed. Higher scores indicate a smoother, more consistently profitable trading pattern typical of informed traders.',
    }

    cache.set(CACHE_KEY, response, CACHE_TTL)

    // Apply client-side limit
    const filtered = {
      ...response,
      insiders: response.insiders
        .filter(i => i.curveAnalysis.score >= minScore)
        .slice(0, limit),
    }

    console.log(`[top-insiders] Found ${insiders.length} insiders from ${candidates.length} wallets`)
    return res.status(200).json(createSuccessResponse(filtered))
  } catch (error) {
    console.error('[top-insiders] scan failed:', error)
    return res
      .status(502)
      .json(createErrorResponse('Failed to scan leaderboard for insiders. Please retry.'))
  }
}

function toInt(value: unknown, fallback: number): number {
  if (typeof value !== 'string') return fallback
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

/**
 * Rough win-rate estimation from PnL, volume, and prediction count.
 * On Polymarket, average trade size ≈ volume / predictions.
 * If PnL is high relative to volume, win rate must be high.
 * This is a heuristic — the real win rate comes from analyzing trades.
 */
function estimateWinRateFromPnL(pnl: number, volume: number, predictions: number): number | undefined {
  if (volume <= 0 || predictions <= 0) return undefined
  // PnL / Volume gives us the "edge" — how much profit per dollar traded
  const edge = pnl / volume
  // A 50% win rate with even odds gives edge ≈ 0
  // A 90% win rate gives edge ≈ 0.3-0.5 depending on prices
  // Map edge → win rate estimate
  // edge of 0 → ~50%, edge of 0.2 → ~70%, edge of 0.5 → ~90%
  const estimated = 0.5 + Math.min(0.45, edge * 1.5)
  return Math.max(0, Math.min(1, estimated))
}
