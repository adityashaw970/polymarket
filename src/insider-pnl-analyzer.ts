// ============================================================================
// INSIDER P&L CURVE ANALYZER
// ============================================================================
// Identifies wallets with "insider-like" P&L curves by analyzing the SHAPE of
// their profit/loss trajectory — not individual trades. A true insider (or
// someone with a real, repeatable edge) shows:
//
//   1. Monotonically rising P&L curve (almost always going up)
//   2. Tiny max drawdown (rarely loses, and when they do, they recover fast)
//   3. High Sharpe-like ratio (consistent returns, low volatility)
//   4. Sustained high win rate across different time windows
//   5. Profits spread across many predictions (not one lucky hit)
//   6. Fast ramp from $0 to high PnL relative to how long they've been active
//
// Compare: a lucky gambler's curve is jagged/random, a market maker's is flat
// with small steady gains, and an insider's is a smooth upward curve.

import type { LeaderboardUser, UserPosition, UserTrade } from './types'

// ============================================================================
// TYPES
// ============================================================================

export interface PnLCurveMetrics {
  /** What % of time windows show positive cumulative movement (0-1). Insider: >0.75 */
  monotonicity: number
  /** Largest peak-to-trough decline as fraction of peak PnL (0-1). Insider: <0.10 */
  maxDrawdown: number
  /** Return-to-volatility ratio. Insider: >2.0 */
  sharpeRatio: number
  /** Win rate across ALL trades (0-1). Insider: >0.80 */
  winRate: number
  /** Are profits spread across many bets (0-1) or concentrated in one? Insider: >0.70 */
  profitDistribution: number
  /** How smoothly does the P&L curve rise? Low std of returns / mean. Insider: >0.70 */
  curveSmooth: number
  /** How fast did they ramp to current PnL? USD per day active. */
  rampSpeed: number
  /** Total trades analyzed */
  tradeCount: number
  /** Total PnL observed from trade history */
  totalPnl: number
}

export interface InsiderCurveScore {
  /** Overall insider confidence score (0-100) */
  score: number
  /** Grade label */
  grade: 'DEFINITE_INSIDER' | 'LIKELY_INSIDER' | 'POSSIBLE_EDGE' | 'INCONCLUSIVE' | 'NORMAL'
  /** The individual metrics */
  metrics: PnLCurveMetrics
  /** Human-readable reasons why this wallet scored high/low */
  reasons: string[]
}

export interface IdentifiedInsider {
  /** Wallet address */
  wallet: string
  /** Display name from profile/leaderboard */
  displayName?: string
  /** Profile image URL */
  profileImage?: string
  /** Leaderboard PnL */
  pnl: number
  /** Leaderboard volume */
  volume: number
  /** Number of predictions on leaderboard */
  predictions: number
  /** Win rate from leaderboard */
  winRate: number
  /** Days since joined */
  joinedDaysAgo: number
  /** The curve analysis score and metrics */
  curveAnalysis: InsiderCurveScore
  /** Their current LIVE positions on Polymarket */
  livePositions: LiveInsiderPosition[]
  /** Whether live position fetch failed */
  livePositionsError: boolean
  /** When this analysis was computed */
  analyzedAt: number
}

export interface LiveInsiderPosition {
  conditionId: string
  marketTitle: string
  outcome: string
  side: 'BUY' | 'SELL'
  size: number
  avgPrice: number
  curPrice: number
  currentValue: number
  cashPnl: number
  percentPnl: number
  /** How recently was this position opened/modified */
  isRecent: boolean
}

// ============================================================================
// CURVE ANALYSIS ALGORITHM
// ============================================================================

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0
  return Math.max(0, Math.min(1, v))
}

/**
 * Build a cumulative P&L series from a list of trades (must be sorted
 * chronologically, oldest first). Each trade contributes its net cash
 * impact: BUY = -totalCost, SELL = +totalCost. We use price-at-close
 * approximation — the realized P&L from the trade cost vs. what it's
 * worth at the trade price. For a simpler model we track cumulative
 * totalCost weighted by side.
 */
function buildCumulativePnL(trades: UserTrade[]): number[] {
  if (trades.length === 0) return []

  // Group trades by conditionId+outcome to track per-market P&L
  // Simplified: use totalCost * (side factor) as the running contribution
  const curve: number[] = []
  let cumPnl = 0

  for (const trade of trades) {
    // BUY: spending money (-cost), SELL: receiving money (+cost * price factor)
    // For prediction markets: BUY at price p means you pay p per share.
    // If the outcome wins, each share pays $1. So expected profit = (1-p) * shares.
    // We approximate per-trade P&L as:
    //   BUY: potential profit = shares * (1 - price) * estimated_win_prob
    //   SELL: realized = totalCost (you got your money)
    // Simpler approach: track net cash flow direction
    if (trade.side === 'SELL') {
      // Selling = taking profit / cutting loss
      cumPnl += trade.totalCost
    } else {
      // Buying = deploying capital
      cumPnl -= trade.totalCost
    }
    curve.push(cumPnl)
  }

  return curve
}

/**
 * Compute the monotonicity of a P&L curve — what fraction of successive
 * windows show the curve going up. A value of 1.0 means the curve only
 * ever went up; 0.5 means random walk; >0.75 is insider-like.
 */
function computeMonotonicity(curve: number[]): number {
  if (curve.length < 3) return 0.5

  // Use windows of ~5% of the curve length (min 2, max 20)
  const windowSize = Math.max(2, Math.min(20, Math.floor(curve.length * 0.05)))
  let ups = 0
  let total = 0

  for (let i = windowSize; i < curve.length; i += windowSize) {
    const prev = curve[i - windowSize]
    const cur = curve[i]
    if (cur > prev) ups++
    total++
  }

  return total > 0 ? ups / total : 0.5
}

/**
 * Compute maximum drawdown — the largest peak-to-trough decline as a
 * fraction of the peak. A low drawdown (<0.10) means the wallet almost
 * never experiences significant losses. Uses the cumulative P&L curve.
 */
function computeMaxDrawdown(curve: number[]): number {
  if (curve.length < 2) return 0

  let peak = curve[0]
  let maxDD = 0

  for (let i = 1; i < curve.length; i++) {
    if (curve[i] > peak) peak = curve[i]
    if (peak > 0) {
      const dd = (peak - curve[i]) / peak
      if (dd > maxDD) maxDD = dd
    }
  }

  return clamp01(maxDD)
}

/**
 * Compute a Sharpe-like ratio from trade-level returns. We compute the
 * mean return per trade and divide by the standard deviation. A ratio
 * above 2.0 indicates very consistent profitability.
 */
function computeSharpeRatio(trades: UserTrade[]): number {
  if (trades.length < 5) return 0

  // Per-trade "return" = totalCost for sells (profit), -totalCost for buys (cost)
  const returns = trades.map(t => t.side === 'SELL' ? t.totalCost : -t.totalCost)
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / (returns.length - 1)
  const std = Math.sqrt(variance)

  if (std <= 0) return mean > 0 ? 5 : 0
  return mean / std
}

/**
 * Compute win rate from trades. A "win" is a SELL at a price higher than
 * the average buy price for that market, or simply having >80% sells be
 * profitable. We use a simplified approach: group by conditionId and check
 * if total sells exceed total buys (net positive).
 */
function computeWinRate(trades: UserTrade[]): number {
  if (trades.length < 3) return 0

  // Group by conditionId
  const byMarket = new Map<string, { buyCost: number; sellRevenue: number }>()
  for (const t of trades) {
    const key = t.conditionId
    if (!byMarket.has(key)) byMarket.set(key, { buyCost: 0, sellRevenue: 0 })
    const entry = byMarket.get(key)!
    if (t.side === 'BUY') entry.buyCost += t.totalCost
    else entry.sellRevenue += t.totalCost
  }

  // Markets where the trader made money
  let wins = 0
  let total = 0
  for (const [, entry] of byMarket) {
    // Only count markets where they both bought and sold (resolved positions)
    if (entry.buyCost > 0 && entry.sellRevenue > 0) {
      total++
      if (entry.sellRevenue > entry.buyCost) wins++
    }
  }

  return total > 0 ? wins / total : 0
}

/**
 * Compute how distributed the profits are. A score near 1.0 means profits
 * come from many different markets. Near 0.0 means one lucky hit.
 */
function computeProfitDistribution(trades: UserTrade[]): number {
  if (trades.length < 5) return 0

  // Group profit by market
  const profitByMarket = new Map<string, number>()
  for (const t of trades) {
    const key = t.conditionId
    const current = profitByMarket.get(key) ?? 0
    profitByMarket.set(key, current + (t.side === 'SELL' ? t.totalCost : -t.totalCost))
  }

  const profits = [...profitByMarket.values()].filter(p => p > 0)
  if (profits.length === 0) return 0

  const totalProfit = profits.reduce((a, b) => a + b, 0)
  if (totalProfit <= 0) return 0

  // Herfindahl-Hirschman Index (HHI) — lower = more distributed
  const hhi = profits.reduce((sum, p) => sum + (p / totalProfit) ** 2, 0)
  // HHI = 1.0 means all profit from one market, 1/n means perfectly distributed
  // Convert: 1 - HHI gives us 0 (concentrated) to ~1 (distributed)
  return clamp01(1 - hhi)
}

/**
 * Curve smoothness — how steady is the upward movement? We compute the
 * coefficient of variation of the first differences (daily returns).
 * A smooth curve has low CV (consistent returns), a jagged one has high CV.
 */
function computeCurveSmoothness(curve: number[]): number {
  if (curve.length < 5) return 0

  // First differences (returns between successive points)
  const diffs: number[] = []
  const step = Math.max(1, Math.floor(curve.length / 50)) // Sample ~50 points
  for (let i = step; i < curve.length; i += step) {
    diffs.push(curve[i] - curve[i - step])
  }

  if (diffs.length < 3) return 0

  const mean = diffs.reduce((a, b) => a + b, 0) / diffs.length
  if (mean <= 0) return 0 // Downward curve = not smooth in the way we care about

  const std = Math.sqrt(diffs.reduce((a, b) => a + (b - mean) ** 2, 0) / (diffs.length - 1))
  const cv = std / Math.abs(mean) // Coefficient of variation

  // CV of 0 = perfectly smooth, CV of 3+ = very noisy
  // Map: cv=0 -> 1.0, cv=3 -> 0.0
  return clamp01(1 - cv / 3)
}

/**
 * Full P&L curve analysis for a wallet's trade history.
 */
export function analyzePnLCurve(
  trades: UserTrade[],
  leaderboardPnl: number,
  joinedDaysAgo: number,
): PnLCurveMetrics {
  // Sort oldest first
  const sorted = [...trades].sort((a, b) => a.timestamp - b.timestamp)
  const curve = buildCumulativePnL(sorted)

  const monotonicity = computeMonotonicity(curve)
  const maxDrawdown = computeMaxDrawdown(curve)
  const sharpeRatio = computeSharpeRatio(sorted)
  const winRate = computeWinRate(sorted)
  const profitDistribution = computeProfitDistribution(sorted)
  const curveSmooth = computeCurveSmoothness(curve)
  const rampSpeed = joinedDaysAgo > 0 ? leaderboardPnl / joinedDaysAgo
    : sorted.length > 1
      ? (() => {
          // Estimate days from trade history when joinedDaysAgo is missing
          const timestamps = sorted.map(t => t.timestamp).filter(t => t > 0)
          if (timestamps.length < 2) return 0
          const span = Math.max(timestamps[timestamps.length - 1], ...timestamps) - Math.min(timestamps[0], ...timestamps)
          const days = Math.max(1, span / (24 * 60 * 60 * 1000))
          return leaderboardPnl / days
        })()
      : 0

  return {
    monotonicity,
    maxDrawdown,
    sharpeRatio,
    winRate,
    profitDistribution,
    curveSmooth,
    rampSpeed,
    tradeCount: trades.length,
    totalPnl: leaderboardPnl,
  }
}

// ============================================================================
// SCORING
// ============================================================================

const CURVE_WEIGHTS = {
  MONOTONICITY: 0.20,   // Curve goes up consistently
  MAX_DRAWDOWN: 0.20,   // Never loses big
  WIN_RATE: 0.20,        // Wins most predictions
  SHARPE: 0.15,          // Consistent returns
  DISTRIBUTION: 0.10,   // Not one lucky bet
  SMOOTHNESS: 0.15,     // Smooth upward trajectory
} as const

/**
 * Score a wallet's P&L curve for insider-like characteristics.
 * Returns a 0-100 score and a grade.
 */
export function scoreInsiderCurve(
  metrics: PnLCurveMetrics,
  leaderboardWinRate?: number,
): InsiderCurveScore {
  // Use leaderboard win rate if available (more accurate than trade-derived)
  const effectiveWinRate = leaderboardWinRate ?? metrics.winRate

  // Individual component scores (each 0-100)
  // Monotonicity: 0.5 = random = 0, 0.75 = good = 50, 0.9+ = insider = 100
  const monoScore = Math.min(100, Math.max(0, (metrics.monotonicity - 0.5) / 0.4 * 100))

  // Max drawdown: 0 = perfect = 100, 0.05 = good = 70, 0.20 = bad = 20, 0.50+ = 0
  const ddScore = Math.min(100, Math.max(0, (1 - metrics.maxDrawdown / 0.30) * 100))

  // Win rate: 0.5 = normal = 0, 0.7 = good = 50, 0.85+ = insider = 100
  const wrScore = Math.min(100, Math.max(0, (effectiveWinRate - 0.5) / 0.4 * 100))

  // Sharpe: 0 = bad, 1 = ok = 50, 3+ = excellent = 100
  const sharpeScore = Math.min(100, Math.max(0, metrics.sharpeRatio / 3 * 100))

  // Distribution: 0 = all in one bet = 0, 0.5 = moderate = 50, 0.8+ = 100
  const distScore = Math.min(100, Math.max(0, metrics.profitDistribution / 0.8 * 100))

  // Smoothness: already 0-1, just scale to 0-100
  const smoothScore = metrics.curveSmooth * 100

  // Weighted composite
  const composite =
    monoScore * CURVE_WEIGHTS.MONOTONICITY +
    ddScore * CURVE_WEIGHTS.MAX_DRAWDOWN +
    wrScore * CURVE_WEIGHTS.WIN_RATE +
    sharpeScore * CURVE_WEIGHTS.SHARPE +
    distScore * CURVE_WEIGHTS.DISTRIBUTION +
    smoothScore * CURVE_WEIGHTS.SMOOTHNESS

  // Bonuses for extreme insider signals
  let bonus = 0
  if (effectiveWinRate > 0.90 && metrics.tradeCount > 50) bonus += 10
  if (effectiveWinRate > 0.85 && metrics.maxDrawdown < 0.05 && metrics.tradeCount > 30) bonus += 10
  if (metrics.rampSpeed > 5000) bonus += 5 // >$5K per day

  // Penalties — reduced to avoid filtering out concentrated traders
  let penalty = 0
  if (metrics.tradeCount < 5) penalty += 20 // Not enough data
  else if (metrics.tradeCount < 10) penalty += 10
  if (metrics.totalPnl < 500) penalty += 10 // Too small to matter

  const finalScore = Math.min(100, Math.max(0, Math.round(composite + bonus - penalty)))

  // Grade
  let grade: InsiderCurveScore['grade']
  if (finalScore >= 80) grade = 'DEFINITE_INSIDER'
  else if (finalScore >= 65) grade = 'LIKELY_INSIDER'
  else if (finalScore >= 50) grade = 'POSSIBLE_EDGE'
  else if (finalScore >= 35) grade = 'INCONCLUSIVE'
  else grade = 'NORMAL'

  // Build human-readable reasons
  const reasons: string[] = []
  if (effectiveWinRate > 0.85) reasons.push(`Exceptional ${(effectiveWinRate * 100).toFixed(0)}% win rate over ${metrics.tradeCount} trades`)
  if (effectiveWinRate > 0.70 && effectiveWinRate <= 0.85) reasons.push(`Strong ${(effectiveWinRate * 100).toFixed(0)}% win rate`)
  if (metrics.maxDrawdown < 0.05 && metrics.tradeCount > 10) reasons.push('Almost never loses — max drawdown under 5%')
  if (metrics.maxDrawdown < 0.10 && metrics.maxDrawdown >= 0.05) reasons.push('Very small drawdowns — recovers quickly from losses')
  if (metrics.monotonicity > 0.80) reasons.push('P&L curve goes up in 80%+ of time windows')
  if (metrics.profitDistribution > 0.60) reasons.push('Profits spread across many different markets (not one lucky bet)')
  if (metrics.curveSmooth > 0.60) reasons.push('Smooth, consistent upward P&L trajectory')
  if (metrics.rampSpeed > 3000) reasons.push(`Fast profit accumulation: $${Math.round(metrics.rampSpeed).toLocaleString()}/day`)
  if (metrics.sharpeRatio > 2) reasons.push(`High return consistency (Sharpe-like ratio: ${metrics.sharpeRatio.toFixed(1)})`)
  if (metrics.tradeCount < 15) reasons.push('⚠ Limited trade history — score may be unreliable')

  return { score: finalScore, grade, metrics, reasons }
}

// ============================================================================
// POSITION NORMALIZATION
// ============================================================================

/**
 * Convert raw UserPosition[] into the display-ready LiveInsiderPosition[].
 */
export function normalizeInsiderPositions(
  positions: UserPosition[],
  recentThresholdMs = 7 * 24 * 60 * 60 * 1000,
): LiveInsiderPosition[] {
  const now = Date.now()
  return positions
    .filter(p => p.currentValue > 0)
    .sort((a, b) => b.currentValue - a.currentValue)
    .slice(0, 10)
    .map(p => ({
      conditionId: p.conditionId,
      marketTitle: p.marketTitle,
      outcome: p.outcome,
      side: 'BUY' as const, // positions are always "long"
      size: p.size,
      avgPrice: p.avgPrice,
      curPrice: p.price,
      currentValue: p.currentValue,
      cashPnl: p.cashPnl,
      percentPnl: p.percentPnl,
      isRecent: p.resolveTime ? (new Date(p.resolveTime).getTime() - now > 0) : false,
    }))
}
