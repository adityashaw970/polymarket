import {
  SmartMoneyTrader,
  LeaderboardUser,
  UserTrade,
  UserPosition,
  UserActivity,
} from './types';

// ============================================================================
// FORMATTING UTILITIES
// ============================================================================

export function formatCurrency(amount: number, decimals: number = 2): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(amount);
}

export function formatNumber(num: number, decimals: number = 0): string {
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(num);
}

export function formatPercent(decimal: number, decimals: number = 2): string {
  return (decimal * 100).toFixed(decimals) + '%';
}

export function formatPrice(price: number, decimals: number = 4): string {
  return price.toFixed(decimals);
}

export function formatAddress(address: string, chars: number = 6): string {
  if (!address || address.length < 10) return address;
  return address.slice(0, chars) + '...' + address.slice(-chars);
}

export function formatDate(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export function formatDateTime(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatDaysAgo(days: number): string {
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days}d ago`;
  if (days < 30) return `${Math.floor(days / 7)}w ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

// ============================================================================
// CALCULATION UTILITIES
// ============================================================================

/**
 * Win rate for a prediction-market trader.
 *
 * Prediction markets have no "winning trade" in the spot-market sense — each
 * outcome token resolves to $1 (you were right) or $0 (you were wrong), or you
 * exit early by selling. So a market (keyed by conditionId) counts as a WIN
 * when either:
 *   1. the wallet received a positive, NON-ZERO redeem — it held the winning
 *      outcome to resolution and claimed it (or the position resolved in its
 *      favor and is still claimable, i.e. `redeemable`), or
 *   2. the wallet SOLD and its sell proceeds in that market exceeded its buy
 *      cost — a profit realized before resolution ("if user had sell, must be
 *      in profit only with respect to buy").
 *
 * The denominator counts only SETTLED markets: a win, or a DECIDED loss
 * (redeemed nothing and either sold the whole position out below cost, or held
 * a resolved position that expired worthless). Markets whose position is still
 * open and undecided are skipped so they neither help nor hurt the rate.
 */
export function calculateWinRate(
  trades: UserTrade[],
  redemptions: UserActivity[] = [],
  positions: UserPosition[] = []
): number {
  const WORTHLESS_USD = 0.01; // a resolved holding worth < 1c = expired loser
  const now = Date.now();

  interface MarketAgg {
    buyCost: number;
    buyShares: number;
    sellRevenue: number;
    sellShares: number;
    redeemRevenue: number; // sum of positive REDEEM cash-outs
    hasPosition: boolean;
    resolved: boolean; // every held position for this market has resolved
    redeemable: boolean; // a resolved position is still claimable (pending win)
    residualValue: number; // USD still held in this market's positions
  }

  const markets = new Map<string, MarketAgg>();
  const ensure = (conditionId: string): MarketAgg => {
    let m = markets.get(conditionId);
    if (!m) {
      m = {
        buyCost: 0,
        buyShares: 0,
        sellRevenue: 0,
        sellShares: 0,
        redeemRevenue: 0,
        hasPosition: false,
        resolved: false,
        redeemable: false,
        residualValue: 0,
      };
      markets.set(conditionId, m);
    }
    return m;
  };

  for (const t of trades) {
    if (!t.conditionId) continue;
    const m = ensure(t.conditionId);
    if (t.side === 'BUY') {
      m.buyCost += t.totalCost;
      m.buyShares += t.sharesTraded;
    } else {
      m.sellRevenue += t.totalCost;
      m.sellShares += t.sharesTraded;
    }
  }

  // Only positive, non-zero REDEEM cash-outs count — you can never redeem the
  // losing side of a market, so a positive redeem is a proven correct call.
  for (const r of redemptions) {
    if (!r.conditionId || r.type !== 'REDEEM' || r.cashChanged <= 0) continue;
    ensure(r.conditionId).redeemRevenue += r.cashChanged;
  }

  // Fold in live position state so a decided loss can be told from an open bet.
  const posByMarket = new Map<string, UserPosition[]>();
  for (const p of positions) {
    if (!p.conditionId) continue;
    if (!posByMarket.has(p.conditionId)) posByMarket.set(p.conditionId, []);
    posByMarket.get(p.conditionId)!.push(p);
  }
  for (const [conditionId, posList] of posByMarket) {
    const m = ensure(conditionId);
    m.hasPosition = true;
    m.redeemable = posList.some((p) => p.redeemable);
    m.residualValue = posList.reduce((sum, p) => sum + (p.currentValue || 0), 0);
    m.resolved = posList.every((p) => {
      const rt = Date.parse(p.resolveTime);
      return Number.isFinite(rt) && rt > 0 && rt <= now;
    });
  }

  if (markets.size === 0) return 0;

  let wins = 0;
  let settled = 0;
  for (const m of markets.values()) {
    const claimedWin = m.redeemRevenue > 0;
    const soldInProfit = m.sellShares > 0 && m.buyCost > 0 && m.sellRevenue > m.buyCost;
    const pendingClaimWin = m.resolved && m.redeemable; // resolved in their favor, not yet redeemed
    const isWin = claimedWin || soldInProfit || pendingClaimWin;

    // Decided loss: nothing positive redeemed/claimable, and either they exited
    // the whole position below cost, or a resolved position expired worthless.
    const soldOutAtLoss =
      m.buyShares > 0 && m.sellShares >= m.buyShares * 0.999 && m.sellRevenue <= m.buyCost;
    const expiredWorthless = m.resolved && !m.redeemable && m.residualValue < WORTHLESS_USD;
    const isDecidedLoss = !isWin && (soldOutAtLoss || expiredWorthless);

    if (isWin) {
      wins++;
      settled++;
    } else if (isDecidedLoss) {
      settled++;
    }
    // else: open / undecided market — skip (neither win nor settled)
  }

  return settled > 0 ? wins / settled : 0;
}

export function calculateProfitPerPrediction(pnl: number, predictionsCount: number): number {
  if (predictionsCount === 0) return 0;
  return pnl / predictionsCount;
}

export function calculateRiskScore(
  volatility: number,
  avgTradeSize: number,
  largeTradesRatio: number
): number {
  // Risk = size * volatility * concentration
  const baseRisk = volatility * 20; // Normalize volatility
  const sizeRisk = Math.min(100, avgTradeSize / 100); // Larger avg = more risk
  const concentrationRisk = largeTradesRatio * 100; // More concentrated = more risk

  return Math.min(100, (baseRisk + sizeRisk + concentrationRisk) / 3);
}

export function calculateStandardDeviation(values: number[]): number {
  if (values.length === 0) return 0;

  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const squareDiffs = values.map((v) => Math.pow(v - mean, 2));
  const avgSquareDiff = squareDiffs.reduce((a, b) => a + b, 0) / values.length;

  return Math.sqrt(avgSquareDiff);
}

export function calculateMedian(values: number[]): number {
  if (values.length === 0) return 0;

  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);

  if (sorted.length % 2 === 0) {
    return (sorted[middle - 1] + sorted[middle]) / 2;
  }

  return sorted[middle];
}

// ============================================================================
// VALIDATION UTILITIES
// ============================================================================

export function isValidWalletAddress(address: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/.test(address);
}

export function isValidWallet(wallet: string): boolean {
  return isValidWalletAddress(wallet);
}

export function isValidConditionId(id: string): boolean {
  return /^0x[a-fA-F0-9]{64}$/.test(id);
}

export function isValidMarketId(id: string): boolean {
  // Market IDs can be slugs or condition IDs
  return /^[a-zA-Z0-9\-]+$/.test(id) || isValidConditionId(id);
}

// ============================================================================
// SORTING UTILITIES
// ============================================================================

export function sortTraders(
  traders: SmartMoneyTrader[],
  sortBy: 'score' | 'pnl' | 'profitPerPred' | 'winRate' | 'volume',
  descending: boolean = true
): SmartMoneyTrader[] {
  const sorted = [...traders];

  sorted.sort((a, b) => {
    let aValue: number;
    let bValue: number;

    switch (sortBy) {
      case 'score':
        aValue = a.smartMoneyScore.totalScore;
        bValue = b.smartMoneyScore.totalScore;
        break;
      case 'pnl':
        aValue = a.pnl;
        bValue = b.pnl;
        break;
      case 'profitPerPred':
        aValue = a.profitPerPrediction;
        bValue = b.profitPerPrediction;
        break;
      case 'winRate':
        aValue = a.winRate;
        bValue = b.winRate;
        break;
      case 'volume':
        aValue = a.volume;
        bValue = b.volume;
        break;
      default:
        return 0;
    }

    return descending ? bValue - aValue : aValue - bValue;
  });

  return sorted;
}

// ============================================================================
// FILTERING UTILITIES
// ============================================================================

export function filterTraders(
  traders: SmartMoneyTrader[],
  filters: {
    minScore?: number;
    minPnL?: number;
    maxPnL?: number;
    minPredictions?: number;
    maxPredictions?: number;
    minWinRate?: number;
    maxJoinedDaysAgo?: number;
  }
): SmartMoneyTrader[] {
  return traders.filter((t) => {
    if (filters.minScore !== undefined && t.smartMoneyScore.totalScore < filters.minScore) return false;
    if (filters.minPnL !== undefined && t.pnl < filters.minPnL) return false;
    if (filters.maxPnL !== undefined && t.pnl > filters.maxPnL) return false;
    if (filters.minPredictions !== undefined && t.predictionsCount < filters.minPredictions) return false;
    if (filters.maxPredictions !== undefined && t.predictionsCount > filters.maxPredictions) return false;
    if (filters.minWinRate !== undefined && t.winRate < filters.minWinRate) return false;
    if (filters.maxJoinedDaysAgo !== undefined && t.joinedDaysAgo > filters.maxJoinedDaysAgo) return false;
    return true;
  });
}

// ============================================================================
// PAGINATION UTILITIES
// ============================================================================

export function paginate<T>(items: T[], limit: number, offset: number): { items: T[]; total: number } {
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
  };
}

export function createPaginatedResponse<T>(
  items: T[],
  total: number,
  limit: number,
  offset: number
) {
  return {
    data: items.slice(offset, offset + limit),
    total,
    limit,
    offset,
    hasMore: offset + limit < total,
  };
}

// ============================================================================
// API RESPONSE UTILITIES
// ============================================================================

export function createSuccessResponse<T>(data: T, timestamp: number = Date.now()) {
  return {
    success: true,
    data,
    timestamp,
  };
}

export function createErrorResponse(error: string, timestamp: number = Date.now()) {
  return {
    success: false,
    error,
    timestamp,
  };
}

// ============================================================================
// AGGREGATION UTILITIES
// ============================================================================

export function aggregateTraderMetrics(
  trader: LeaderboardUser,
  trades: UserTrade[],
  positions: UserPosition[],
  redemptions: UserActivity[] = []
) {
  const winRate = calculateWinRate(trades, redemptions, positions);
  const predictionCount = Math.max(1, new Set(trades.map((trade) => trade.marketId)).size || trader.predictionsCount);
  const profitPerPrediction = calculateProfitPerPrediction(trader.pnl, predictionCount);

  const sizes = trades.map((t) => t.sharesTraded);
  const avgTradeSize = sizes.length > 0 ? sizes.reduce((a, b) => a + b, 0) / sizes.length : 0;
  const largeTradesCount = sizes.filter((s) => s > 1000).length;

  const earlyEntries = trades.filter(
    (t) => t.side === 'BUY' && t.pricePerShare < 0.3
  );
  const earlyEntryCount = earlyEntries.length;

  const buys = trades.filter((t) => t.side === 'BUY');
  const highConvictionCount = buys.length > 0 && buys.length / trades.length > 0.7 ? 1 : 0;
  const avgPositionValue =
    positions.length > 0 ? positions.reduce((sum, position) => sum + position.currentValue, 0) / positions.length : 0;

  const riskScore = calculateRiskScore(
    calculateStandardDeviation(sizes) / Math.max(1, avgTradeSize),
    avgTradeSize,
    Math.min(1, largeTradesCount / Math.max(1, trades.length)) + Math.min(1, avgPositionValue / 10000)
  );

  return {
    winRate,
    profitPerPrediction,
    avgTradeSize,
    largeTradesCount,
    earlyEntryCount,
    highConvictionCount,
    riskScore,
  };
}

// ============================================================================
// COMPARISON UTILITIES
// ============================================================================

export function compareTraders(trader1: SmartMoneyTrader, trader2: SmartMoneyTrader) {
  return {
    scoreRatio: trader2.smartMoneyScore.totalScore === 0 ? 0 : trader1.smartMoneyScore.totalScore / trader2.smartMoneyScore.totalScore,
    pnlRatio: trader2.pnl === 0 ? 0 : trader1.pnl / trader2.pnl,
    winRateRatio: trader2.winRate === 0 ? 0 : trader1.winRate / trader2.winRate,
    volumeRatio: trader2.volume === 0 ? 0 : trader1.volume / trader2.volume,
  };
}

// ============================================================================
// TIME UTILITIES
// ============================================================================

export function daysAgo(timestamp: number): number {
  const normalized = timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp;
  return Math.floor((Date.now() - normalized) / (24 * 60 * 60 * 1000));
}

export function hoursAgo(timestamp: number): number {
  return Math.floor((Date.now() - timestamp) / (60 * 60 * 1000));
}

export function minutesAgo(timestamp: number): number {
  return Math.floor((Date.now() - timestamp) / (60 * 1000));
}

export function getTimestampDaysAgo(days: number): number {
  return Date.now() - days * 24 * 60 * 60 * 1000;
}

// ============================================================================
// BATCH UTILITIES
// ============================================================================

export async function batchMap<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
  batchSize: number = 5
): Promise<R[]> {
  const results: R[] = [];

  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    const settled = await Promise.allSettled(batch.map(fn));
    for (const result of settled) {
      if (result.status === 'fulfilled') {
        results.push(result.value);
      } else {
        console.warn('[batchMap] item failed:', result.reason);
      }
    }
  }

  return results;
}

export async function batchFetch<T>(
  ids: string[],
  fn: (id: string) => Promise<T>,
  batchSize: number = 10
): Promise<Map<string, T>> {
  const results = new Map<string, T>();

  for (let i = 0; i < ids.length; i += batchSize) {
    const batch = ids.slice(i, i + batchSize);
    const batchResults = await Promise.all(batch.map((id) => fn(id).then((data) => ({ id, data }))));
    batchResults.forEach(({ id, data }) => results.set(id, data));
  }

  return results;
}

// ============================================================================
// CONCURRENCY LIMITER
// ============================================================================

export async function pLimit<T>(
  tasks: (() => Promise<T>)[],
  limit: number
): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let index = 0;

  async function worker() {
    while (index < tasks.length) {
      const i = index++;
      results[i] = await tasks[i]();
    }
  }

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, worker);
  await Promise.all(workers);
  return results;
}
