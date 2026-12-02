import type { NextApiRequest, NextApiResponse } from 'next'

import { cache } from '@/cache'
import { polymarketAPI } from '@/polymarket-api'
import { analyzeRealPnLCurve, downsamplePnLSeries } from '@/insider-pnl-analyzer'
import {
  calculateWinRate,
  computeTrueWalletWinRate,
  createErrorResponse,
  createSuccessResponse,
  daysAgo,
  isValidWalletAddress,
} from '@/utils'
import { walletLabel } from '@/types'
import type {
  APIResponse,
  LeaderboardUser,
  PnLPoint,
  UserActivity,
  UserPosition,
  UserTrade,
} from '@/types'

// ============================================================================
// TRADER DETAIL — lazy per-wallet profile for the live large-volume analyser
// ============================================================================
// Called when the user expands a flagged large trade. Returns only REAL data:
//   • join date            (public profile createdAt, or earliest trade)
//   • # predictions        (leaderboard predictionsCount / distinct markets)
//   • win rate             (corrected prediction-market win rate — see utils)
//   • volume & total P&L   (all-time leaderboard row)
//   • 1D / 1W / 1M P&L graphs (the wallet's real cumulative-P&L curve, rebased
//                              to the window start so each graph measures that
//                              window)
// Nothing here is scored, simulated, or fabricated.
export const config = {
  maxDuration: 30,
}

type Window = '1d' | '1w' | '1m'

const WINDOWS: Record<Window, { interval: '1d' | '1w' | '1m'; fidelity: '1h' | '1d' }> = {
  '1d': { interval: '1d', fidelity: '1h' },
  '1w': { interval: '1w', fidelity: '1h' },
  '1m': { interval: '1m', fidelity: '1d' },
}

// Raw graph-shape stats for one window, measured on the window-rebased
// cumulative-P&L curve. NO score — just the three properties the orderbook
// surfaces so the reader can judge the shape themselves.
export interface WindowShapeMetrics {
  positiveRatio: number // 0-1: fraction of the window spent at/above where it began
  maxDrawdown: number // 0-1: worst peak-to-trough dip within the window
  slopeAngleDeg: number // 0-90: steepness of the climb in normalized space
}

export interface TraderWindow {
  netPnl: number // net P&L accumulated within the window (rebased last − first)
  spark: number[] // downsampled window-rebased cumulative-P&L values
  metrics: WindowShapeMetrics | null // null when the window has < 2 samples
}

export interface TraderDetail {
  wallet: string
  displayName?: string
  profileImage?: string
  joinedAt: number // ms epoch (0 if unknown)
  joinedDaysAgo: number
  predictions: number
  winRate: number // 0-1 directional settled win rate, or -1 if no settled markets
  winCount?: number
  lossCount?: number
  settledMarkets?: number
  rawWinRate?: number
  allWins?: number
  allLosses?: number
  dollarWinRate?: number
  profitFactor?: number | null
  volume: number
  pnl: number // all-time board P&L
  windows: Record<Window, TraderWindow>
}

/**
 * Rebase a P&L series to start at 0, then downsample to a sparkline. Rebasing
 * makes netPnl / the graph measure the WINDOW itself, correct whether the
 * user-pnl API resets cumulative P&L at the window start or truncates the
 * all-time curve to the window.
 */
function rebaseAndSpark(series: PnLPoint[]): TraderWindow {
  const pts = series
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.p) && p.t > 0)
    .sort((a, b) => a.t - b.t)
  if (pts.length === 0) return { netPnl: 0, spark: [], metrics: null }
  const base = pts[0].p
  const rebased = pts.map((p) => ({ t: p.t, p: p.p - base }))
  // Shape stats read off the window-rebased curve itself — positive %, max
  // drawdown, slope angle — with NO score derived from them. Needs ≥2 samples
  // to be meaningful; otherwise null so the UI shows an honest "—".
  const metrics: WindowShapeMetrics | null =
    rebased.length >= 2
      ? (() => {
          const m = analyzeRealPnLCurve(rebased)
          return {
            positiveRatio: m.positiveRatio,
            maxDrawdown: m.maxDrawdown,
            slopeAngleDeg: m.slopeAngleDeg,
          }
        })()
      : null
  return { netPnl: rebased[rebased.length - 1].p, spark: downsamplePnLSeries(rebased, 40), metrics }
}

/**
 * GET /api/insider-watch/trader-detail?wallet=0x...
 */
export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<APIResponse<TraderDetail>>,
) {
  if (req.method !== 'GET') {
    return res.status(405).json(createErrorResponse('Method not allowed'))
  }

  const wallet = typeof req.query.wallet === 'string' ? req.query.wallet : ''
  if (!isValidWalletAddress(wallet)) {
    return res.status(400).json(createErrorResponse('Invalid wallet address'))
  }

  const cacheKey = `trader-detail-v2:${wallet.toLowerCase()}`
  const cached = cache.get<TraderDetail>(cacheKey)
  if (cached) {
    return res.status(200).json(createSuccessResponse(cached))
  }

  try {
    const [profile, trades, positions, closedPositions, redeems, tradedCount, board, s1d, s1w, s1m] =
      await Promise.all([
        polymarketAPI.getProfile(wallet).catch(() => null),
        polymarketAPI
          .getTrades({ user: wallet, limit: 500, sortBy: 'timestamp', sortDirection: 'desc' })
          .catch((): UserTrade[] => []),
        polymarketAPI.getPositions({ user: wallet, limit: 500 }).catch((): UserPosition[] => []),
        polymarketAPI.getClosedPositions({ user: wallet, limit: 500, maxPages: 3 }).catch((): UserPosition[] => []),
        polymarketAPI
          .getActivity({ user: wallet, type: 'REDEEM', limit: 500 })
          .catch((): UserActivity[] => []),
        polymarketAPI.getTradedCount(wallet).catch(() => 0),
        polymarketAPI
          .getLeaderboard({ user: wallet, limit: 20, timePeriod: 'ALL' })
          .catch((): LeaderboardUser[] => []),
        polymarketAPI
          .getUserPnLSeries({ user: wallet, interval: WINDOWS['1d'].interval, fidelity: WINDOWS['1d'].fidelity })
          .catch((): PnLPoint[] => []),
        polymarketAPI
          .getUserPnLSeries({ user: wallet, interval: WINDOWS['1w'].interval, fidelity: WINDOWS['1w'].fidelity })
          .catch((): PnLPoint[] => []),
        polymarketAPI
          .getUserPnLSeries({ user: wallet, interval: WINDOWS['1m'].interval, fidelity: WINDOWS['1m'].fidelity })
          .catch((): PnLPoint[] => []),
      ])

    const trueWinStats = computeTrueWalletWinRate(closedPositions, positions)
    const useReal = trueWinStats.realSettledMarkets >= 3
    const winRate =
      trueWinStats.settledMarkets > 0
        ? trueWinStats.winRate
        : calculateWinRate(trades, redeems, positions)

    const boardRow =
      board.find((b) => b.proxyWallet.toLowerCase() === wallet.toLowerCase()) ?? board[0]

    const distinctMarkets = new Set(trades.map((t) => t.marketId)).size
    const predictions =
      (boardRow?.predictionsCount && boardRow.predictionsCount > 0
        ? boardRow.predictionsCount
        : 0) ||
      distinctMarkets ||
      tradedCount

    const volume = boardRow?.volume ?? profile?.volume ?? trades.reduce((sum, t) => sum + t.totalCost, 0)
    const pnl = boardRow?.pnl ?? profile?.pnl ?? 0

    const earliestTrade = trades.length > 0 ? Math.min(...trades.map((t) => t.timestamp)) : 0
    const joinedAt =
      profile?.createdAt && profile.createdAt > 0
        ? profile.createdAt
        : earliestTrade > 0
          ? earliestTrade < 1e12
            ? earliestTrade * 1000
            : earliestTrade
          : 0

    const detail: TraderDetail = {
      wallet,
      // Same rule as every other surface. The profile is richer than the tape, so
      // this can reveal a chosen name the live row did not carry — the panel treats
      // that as extra information rather than replacing the row's own label, so a
      // wallet never renames itself when you expand it.
      displayName: walletLabel({
        wallet,
        chosenName: profile?.displayName || boardRow?.userDisplayName,
        pseudonym: profile?.username || boardRow?.userUsername,
      }),
      profileImage: profile?.profileImage || boardRow?.profileImage,
      joinedAt,
      joinedDaysAgo: joinedAt > 0 ? daysAgo(joinedAt) : 0,
      predictions,
      winRate,
      winCount: useReal ? trueWinStats.realWins : trueWinStats.wins,
      lossCount: useReal ? trueWinStats.realLosses : trueWinStats.losses,
      settledMarkets: useReal ? trueWinStats.realSettledMarkets : trueWinStats.settledMarkets,
      rawWinRate: trueWinStats.rawWinRate,
      allWins: trueWinStats.wins,
      allLosses: trueWinStats.losses,
      dollarWinRate: trueWinStats.dollarWinRate,
      profitFactor: trueWinStats.profitFactor,
      volume,
      pnl,
      windows: {
        '1d': rebaseAndSpark(s1d),
        '1w': rebaseAndSpark(s1w),
        '1m': rebaseAndSpark(s1m),
      },
    }

    // Short cache — trader stats don't move fast, and expansions are bursty.
    cache.set(cacheKey, detail, 2 * 60 * 1000)
    return res.status(200).json(createSuccessResponse(detail))
  } catch (error) {
    console.error('[trader-detail] failed:', error)
    return res.status(502).json(createErrorResponse('Failed to load trader detail. Please retry.'))
  }
}
