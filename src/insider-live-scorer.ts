// ============================================================================
// LIVE INSIDER / INFORMED-TRADING SCORER
// ============================================================================
// Scores a single live trade for how much it looks like an *informed* bet,
// using only public data available at trade time: the wallet's own trading
// history, how "decided" the market already is, and how this trade compares
// to typical size in this market. This is a leading indicator, not proof —
// pair it with InsiderTrackRecord validation after markets resolve to see
// which flagged wallets actually end up right more often than chance.

import { INSIDER_SCORE_WEIGHTS } from './constants'
import {
  InsiderSignalBreakdown,
  LiveInsiderSignal,
  UserTrade,
  WalletTradeHistoryStats,
} from './types'

export interface ScoreTradeContext {
  trade: UserTrade
  walletStats: WalletTradeHistoryStats
  /** Average totalCost of recent trades in this same market (for concentration). */
  marketAvgTradeSize: number
  /** Previous trade price for this token, if known (for urgency). */
  prevPrice?: number
  userDisplayName?: string
}

function clamp(value: number, min = 0, max = 100): number {
  if (Number.isNaN(value)) return min
  return Math.max(min, Math.min(max, value))
}

/** How anomalous this trade's size is relative to the wallet's own history. */
function scoreSizeAnomaly(trade: UserTrade, stats: WalletTradeHistoryStats): number {
  if (stats.tradeCount < 2) {
    // No real baseline yet — judge purely on absolute size.
    return clamp((trade.totalCost / 2000) * 100)
  }
  const std = Math.max(stats.stdDevTradeSize, stats.avgTradeSize * 0.25, 1)
  const z = (trade.totalCost - stats.avgTradeSize) / std
  // z of 0 -> 0, z of 3+ -> 100
  return clamp((z / 3) * 100)
}

/** New or thin-history wallets suddenly transacting are more interesting. */
function scoreWalletFreshness(stats: WalletTradeHistoryStats): number {
  const activityScore = stats.tradeCount <= 3 ? 60 : stats.tradeCount <= 10 ? 35 : 0
  const recencyScore = stats.joinedDaysAgo <= 14 ? 40 : stats.joinedDaysAgo <= 45 ? 20 : 0
  return clamp(activityScore + recencyScore)
}

/**
 * A large, one-directional bet placed while the market is still genuinely
 * uncertain (price near 50%) is a stronger signal than the same size bet
 * placed once the crowd has already converged near 0 or 1.
 */
function scoreConviction(trade: UserTrade): number {
  const uncertainty = Math.max(0, 1 - Math.abs(trade.pricePerShare - 0.5) * 2) // 1 at 50c, 0 at extremes
  const sizeFactor = clamp((trade.totalCost / 5000) * 100) / 100 // 0-1, saturates at $5k+
  return clamp(uncertainty * sizeFactor * 100)
}

/** Willingness to pay through the market vs. the last observed price. */
function scoreUrgency(trade: UserTrade, prevPrice?: number): number {
  if (prevPrice === undefined || prevPrice <= 0) return 0
  const move = Math.abs(trade.pricePerShare - prevPrice) / Math.max(0.01, prevPrice)
  // A 5%+ jump caused around this trade is treated as maximally urgent.
  return clamp((move / 0.05) * 100)
}

/** Trade size vs. what's typical for this specific market right now. */
function scoreConcentration(trade: UserTrade, marketAvgTradeSize: number): number {
  if (marketAvgTradeSize <= 0) return 0
  const ratio = trade.totalCost / marketAvgTradeSize
  // 1x typical -> 0, 5x+ typical -> 100
  return clamp(((ratio - 1) / 4) * 100)
}

function buildReasons(breakdown: InsiderSignalBreakdown, trade: UserTrade): string[] {
  const reasons: string[] = []
  if (breakdown.sizeAnomaly >= 60) {
    reasons.push('Trade is far larger than this wallet\u2019s typical size')
  }
  if (breakdown.walletFreshness >= 60) {
    reasons.push('New or low-activity wallet making a large move')
  }
  if (breakdown.conviction >= 60) {
    reasons.push(
      `Large one-sided ${trade.side} at ${(trade.pricePerShare * 100).toFixed(0)}\u00a2 while the market is still undecided`
    )
  }
  if (breakdown.urgency >= 60) {
    reasons.push('Moved the price noticeably \u2014 paid through the book rather than waiting')
  }
  if (breakdown.concentration >= 60) {
    reasons.push('Trade size is several multiples of this market\u2019s typical trade')
  }
  return reasons
}

export function scoreLiveTrade(ctx: ScoreTradeContext): LiveInsiderSignal {
  const { trade, walletStats, marketAvgTradeSize, prevPrice, userDisplayName } = ctx

  const breakdown: InsiderSignalBreakdown = {
    sizeAnomaly: scoreSizeAnomaly(trade, walletStats),
    walletFreshness: scoreWalletFreshness(walletStats),
    conviction: scoreConviction(trade),
    urgency: scoreUrgency(trade, prevPrice),
    concentration: scoreConcentration(trade, marketAvgTradeSize),
  }

  const insiderScore = clamp(
    breakdown.sizeAnomaly * INSIDER_SCORE_WEIGHTS.SIZE_ANOMALY +
      breakdown.walletFreshness * INSIDER_SCORE_WEIGHTS.WALLET_FRESHNESS +
      breakdown.conviction * INSIDER_SCORE_WEIGHTS.CONVICTION +
      breakdown.urgency * INSIDER_SCORE_WEIGHTS.URGENCY +
      breakdown.concentration * INSIDER_SCORE_WEIGHTS.CONCENTRATION
  )

  return {
    wallet: trade.proxyWallet,
    userUsername: trade.userUsername,
    userDisplayName: userDisplayName || trade.userUsername,
    conditionId: trade.conditionId,
    marketId: trade.marketId,
    marketTitle: trade.marketTitle,
    outcome: trade.outcome,
    side: trade.side,
    price: trade.pricePerShare,
    sharesTraded: trade.sharesTraded,
    totalCost: trade.totalCost,
    timestamp: trade.timestamp,
    hashId: trade.hashId,
    insiderScore: Math.round(insiderScore * 10) / 10,
    breakdown,
    reasons: buildReasons(breakdown, trade),
  }
}

/** Builds a wallet's own trade-size baseline from its recent trade history. */
export function buildWalletTradeHistoryStats(
  wallet: string,
  recentTrades: UserTrade[],
  joinedDaysAgo: number
): WalletTradeHistoryStats {
  const sizes = recentTrades.map((t) => t.totalCost)
  const n = sizes.length
  const avg = n > 0 ? sizes.reduce((a, b) => a + b, 0) / n : 0
  const variance = n > 1 ? sizes.reduce((a, b) => a + (b - avg) ** 2, 0) / (n - 1) : 0

  return {
    wallet,
    tradeCount: n,
    avgTradeSize: avg,
    stdDevTradeSize: Math.sqrt(variance),
    totalVolume: sizes.reduce((a, b) => a + b, 0),
    distinctMarkets: new Set(recentTrades.map((t) => t.conditionId)).size,
    joinedDaysAgo,
    computedAt: Date.now(),
  }
}