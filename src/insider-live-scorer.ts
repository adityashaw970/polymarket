// ============================================================================
// LIVE INSIDER / INFORMED-TRADING SCORER
// ============================================================================
// Scores a single live trade for how much it looks like an *informed* bet,
// using only public data available at trade time: the wallet's own trading
// history, how "decided" the market already is, and how this trade compares
// to typical size in this market. This is a leading indicator, not proof —
// pair it with InsiderTrackRecord validation after markets resolve to see
// which flagged wallets actually end up right more often than chance.
//
// KNOWN-INSIDER BOOST: if a wallet has already been identified by the P&L
// curve analyzer (high win rate, monotonic curve, low drawdown), any trade
// from that wallet gets a significant score boost — we already *know* they
// have an edge, so even a modestly-sized trade is worth surfacing.

import { INSIDER_SCORE_WEIGHTS, COORDINATION_DEFAULTS } from './constants'
import {
  CoordinationContext,
  InsiderSignalBreakdown,
  LiveInsiderSignal,
  UserTrade,
  WalletTradeHistoryStats,
} from './types'
import { calculateMedian } from './utils'

export interface ScoreTradeContext {
  trade: UserTrade
  walletStats: WalletTradeHistoryStats
  /**
   * totalCost of other recent trades in this same market, EXCLUDING the trade
   * being scored, used as a robust (median) baseline for concentration. Passing
   * the other fills — not an average that includes the whale itself — is what
   * stops a large trade from inflating its own baseline.
   */
  marketTradeSizes?: number[]
  /** Previous trade price for this token, if known (for urgency). */
  prevPrice?: number
  /** Cluster context for this outcome from the market-flow tracker. */
  coordination?: CoordinationContext
  userDisplayName?: string
  /** If true, this wallet has been identified as an insider by P&L curve analysis. */
  isKnownInsider?: boolean
  /** The curve insider score (0-100) for this wallet, if known. */
  knownInsiderScore?: number
}

function clamp(value: number, min = 0, max = 100): number {
  if (Number.isNaN(value)) return min
  return Math.max(min, Math.min(max, value))
}

/** How anomalous this trade's size is relative to the wallet's own history. */
function scoreSizeAnomaly(trade: UserTrade, stats: WalletTradeHistoryStats): number {
  if (stats.tradeCount < 2) {
    // No real baseline yet — judge purely on absolute size.
    return clamp((trade.totalCost / 500) * 100)
  }
  const std = Math.max(stats.stdDevTradeSize, stats.avgTradeSize * 0.25, 1)
  const z = (trade.totalCost - stats.avgTradeSize) / std
  // z of 0 -> 0, z of 2+ -> 100
  return clamp((z / 2) * 100)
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
  // Saturate at $500 — real Polymarket trades are often $50-$500, not $2K-$5K
  const sizeFactor = clamp((trade.totalCost / 500) * 100) / 100 // 0-1, saturates at $500+
  return clamp(uncertainty * sizeFactor * 100)
}

/** Willingness to pay through the market vs. the last observed price. */
function scoreUrgency(trade: UserTrade, prevPrice?: number): number {
  if (prevPrice === undefined || prevPrice <= 0) return 0
  const move = Math.abs(trade.pricePerShare - prevPrice) / Math.max(0.01, prevPrice)
  // A 5%+ jump caused around this trade is treated as maximally urgent.
  return clamp((move / 0.05) * 100)
}

/**
 * Trade size vs. what's typical for this specific market right now.
 * Uses the MEDIAN of the other recent fills (not the mean, and not including
 * this trade) so a single whale can't quietly inflate its own baseline and
 * hide. Falls back to an absolute-size heuristic when there's no local history.
 */
function scoreConcentration(trade: UserTrade, marketTradeSizes: number[] = []): number {
  const others = marketTradeSizes.filter((s) => s > 0)
  if (others.length < 3) {
    // Not enough neighbours for a reliable baseline — judge on absolute size.
    // Saturate at $500 for real Polymarket trade sizes
    return clamp((trade.totalCost / 500) * 100)
  }
  const baseline = calculateMedian(others)
  if (baseline <= 0) return clamp((trade.totalCost / 500) * 100)
  const ratio = trade.totalCost / baseline
  // 1x typical -> 0, 3x+ typical -> 100
  return clamp(((ratio - 1) / 2) * 100)
}

/**
 * The strongest *live* tell: several distinct wallets — especially fresh ones —
 * piling into the same outcome inside a short window, all on the same side.
 * A lone whale can be a market maker or a degen; a coordinated fresh-wallet
 * cluster looks far more like distributed informed money.
 */
function scoreCoordination(coordination?: CoordinationContext): number {
  if (!coordination) return 0
  const { distinctWallets, freshWallets, sameDirectionRatio } = coordination
  if (distinctWallets < COORDINATION_DEFAULTS.MIN_CLUSTER_WALLETS) return 0

  // Distinct-wallet count: MIN -> ~20, STRONG+ -> 70 (before fresh/dir factors)
  const span = Math.max(
    1,
    COORDINATION_DEFAULTS.STRONG_CLUSTER_WALLETS - COORDINATION_DEFAULTS.MIN_CLUSTER_WALLETS
  )
  const clusterScore = clamp(
    ((distinctWallets - COORDINATION_DEFAULTS.MIN_CLUSTER_WALLETS) / span) * 70 + 20,
    0,
    70
  )
  // Fresh-wallet fraction adds up to +30.
  const freshFraction = distinctWallets > 0 ? freshWallets / distinctWallets : 0
  const freshBonus = clamp(freshFraction, 0, 1) * 30
  // A split cluster (people taking both sides) is not coordination — gate on it.
  const directional = clamp(sameDirectionRatio, 0, 1)
  return clamp((clusterScore + freshBonus) * directional)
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
  if (breakdown.coordination >= 60) {
    reasons.push('Multiple wallets hit this same outcome within minutes \u2014 coordinated cluster')
  }
  return reasons
}

export function scoreLiveTrade(ctx: ScoreTradeContext): LiveInsiderSignal {
  const { trade, walletStats, marketTradeSizes, prevPrice, coordination, userDisplayName, isKnownInsider, knownInsiderScore } = ctx

  const breakdown: InsiderSignalBreakdown = {
    sizeAnomaly: scoreSizeAnomaly(trade, walletStats),
    walletFreshness: scoreWalletFreshness(walletStats),
    conviction: scoreConviction(trade),
    urgency: scoreUrgency(trade, prevPrice),
    concentration: scoreConcentration(trade, marketTradeSizes),
    coordination: scoreCoordination(coordination),
  }

  let insiderScore = clamp(
    breakdown.sizeAnomaly * INSIDER_SCORE_WEIGHTS.SIZE_ANOMALY +
      breakdown.walletFreshness * INSIDER_SCORE_WEIGHTS.WALLET_FRESHNESS +
      breakdown.conviction * INSIDER_SCORE_WEIGHTS.CONVICTION +
      breakdown.urgency * INSIDER_SCORE_WEIGHTS.URGENCY +
      breakdown.concentration * INSIDER_SCORE_WEIGHTS.CONCENTRATION +
      breakdown.coordination * INSIDER_SCORE_WEIGHTS.COORDINATION
  )

  // KNOWN-INSIDER BOOST: if the P&L curve analyzer has already identified this
  // wallet as having an insider-like trading pattern, boost the score significantly.
  // A wallet with a 80+ curve score gets +25, a 60+ gets +15, 40+ gets +8.
  // This ensures ANY trade from a known insider gets surfaced.
  if (isKnownInsider && knownInsiderScore) {
    const boost = knownInsiderScore >= 80 ? 25 : knownInsiderScore >= 60 ? 15 : 8
    insiderScore = clamp(insiderScore + boost)
  }

  const reasons = buildReasons(breakdown, trade)
  if (isKnownInsider) {
    reasons.unshift(`🔴 Known insider wallet (curve score: ${knownInsiderScore ?? '?'})`)
  }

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
    asset: trade.asset,
    outcomeIndex: trade.outcomeIndex,
    insiderScore: Math.round(insiderScore * 10) / 10,
    breakdown,
    reasons,
    coordination,
    isKnownInsider,
    knownInsiderScore,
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