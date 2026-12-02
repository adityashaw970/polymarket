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

export interface WalletWinRateStats {
  /** Primary display win rate: real non-bond (<98c entry) settled win rate when available, else overall settled win rate; -1 if unknown. */
  winRate: number;
  /** Overall settled market-count win rate including 98c+ bond farms. */
  rawWinRate: number;
  /** Dollar-weighted win rate: winUsd / (winUsd + lossUsd) in [0, 1], or -1 if unknown. */
  dollarWinRate: number;
  /** Profit factor: winUsd / lossUsd (null when zero losses). */
  profitFactor: number | null;
  wins: number;
  losses: number;
  settledMarkets: number;
  /** Non-bond (<98c entry) settled wins & losses (filters out 99.9c post-match yield farming). */
  realWins: number;
  realLosses: number;
  realSettledMarkets: number;
  winUsd: number;
  lossUsd: number;
  realizedPnl: number;
}

/**
 * Compute true prediction-market win rate from closed/settled positions AND
 * settled open positions (including unredeemed $0 losers where Polymarket sets
 * `redeemable: true` and `current_price: 0`).
 *
 * Groups by `conditionId` so hedging YES + NO or partial splits/merges within
 * the same market net to a single honest market outcome:
 *   - WIN  = net market PnL > $0.01
 *   - LOSS = net market PnL < -$0.01
 *
 * Also separates real directional bets (`avgPrice < 0.98`) from 98c-99.9c
 * settled-match bond farms, and computes Dollar-Weighted Win Rate + Profit
 * Factor so a wallet making $1 on 99.9c farms while losing -$50K on underdogs
 * cannot masquerade as a 99% winner.
 */
export function computeTrueWalletWinRate(
  closedPositions: UserPosition[],
  openPositions: UserPosition[] = [],
  now: number = Date.now(),
): WalletWinRateStats {
  const byCondition = new Map<string, { netPnl: number; cost: number; minAvgPrice: number }>();
  const seenAssetKey = new Set<string>();

  const addLeg = (p: UserPosition, pnl: number) => {
    const cid = p.conditionId || p.marketId;
    if (!cid) return;
    const assetKey = `${cid}:${p.asset || p.outcome || ''}:${p.status || ''}`;
    if (seenAssetKey.has(assetKey)) return;
    seenAssetKey.add(assetKey);
    const prev = byCondition.get(cid) ?? { netPnl: 0, cost: 0, minAvgPrice: 1 };
    prev.netPnl += pnl;
    prev.cost += p.totalCostUsdc ?? p.initialValue ?? 0;
    if (p.avgPrice > 0 && p.avgPrice < prev.minAvgPrice) {
      prev.minAvgPrice = p.avgPrice;
    }
    byCondition.set(cid, prev);
  };

  for (const p of closedPositions) {
    const pnl = p.realizedPnl !== undefined && Number.isFinite(p.realizedPnl)
      ? p.realizedPnl
      : p.cashPnl;
    if (!Number.isFinite(pnl)) continue;
    addLeg(p, pnl);
  }

  for (const p of openPositions) {
    if (String(p.status ?? '').toUpperCase() === 'CLOSED') {
      const pnl = p.realizedPnl !== undefined && Number.isFinite(p.realizedPnl)
        ? p.realizedPnl
        : p.cashPnl;
      if (Number.isFinite(pnl)) addLeg(p, pnl);
      continue;
    }
    const rt = Date.parse(p.resolveTime);
    const isResolvedByDate = Number.isFinite(rt) && rt > 0 && rt <= now;
    // IMPORTANT: On Polymarket Data API v2, unredeemed $0 losers stay in `OPEN`
    // with `redeemable: true`, `current_price: 0`, `current_value: 0`, and `total_pnl < 0`!
    // Never require `!p.redeemable` to count an expired worthless loser.
    const expiredWorthless =
      p.currentValue < 0.01 &&
      p.initialValue > 0.01 &&
      (p.redeemable || p.price <= 0.001 || isResolvedByDate);
    const claimableWin = p.redeemable && (p.currentValue > 0.01 || p.cashPnl > 0.01);
    const settledAt100 = p.price >= 0.999 && p.initialValue > 0.01 && isResolvedByDate;
    if (p.redeemable || expiredWorthless || claimableWin || settledAt100) {
      const pnl = Number.isFinite(p.cashPnl) && p.cashPnl !== 0
        ? p.cashPnl
        : p.currentValue - p.initialValue;
      addLeg(p, pnl);
    }
  }

  let wins = 0;
  let losses = 0;
  let realWins = 0;
  let realLosses = 0;
  let winUsd = 0;
  let lossUsd = 0;

  for (const m of byCondition.values()) {
    if (m.netPnl > 0.01) {
      wins++;
      winUsd += m.netPnl;
      if (m.minAvgPrice < 0.98) realWins++;
    } else if (m.netPnl < -0.01) {
      losses++;
      lossUsd += Math.abs(m.netPnl);
      if (m.minAvgPrice < 0.98) realLosses++;
    }
  }

  const settledMarkets = wins + losses;
  const realSettledMarkets = realWins + realLosses;
  const rawWinRate = settledMarkets > 0 ? wins / settledMarkets : -1;
  const realWinRate = realSettledMarkets > 0 ? realWins / realSettledMarkets : rawWinRate;
  const totalVolPnl = winUsd + lossUsd;
  const dollarWinRate = totalVolPnl > 0 ? winUsd / totalVolPnl : -1;
  const profitFactor = lossUsd > 0.01 ? winUsd / lossUsd : winUsd > 0.01 ? null : null;

  return {
    winRate: realSettledMarkets >= 3 ? realWinRate : rawWinRate,
    rawWinRate,
    dollarWinRate,
    profitFactor,
    wins,
    losses,
    settledMarkets,
    realWins,
    realLosses,
    realSettledMarkets,
    winUsd,
    lossUsd,
    realizedPnl: winUsd - lossUsd,
  };
}

/**
 * Win rate for a prediction-market trader.
 *
 * When `positions` contains settled/closed rows (`status === 'CLOSED'` or
 * `realizedPnl`), uses exact net-PnL-per-market classification; otherwise falls
 * back to trade + redemption + position reconciliation while guarding against
 * partial-hedge redeems below buy cost.
 */
export function calculateWinRate(
  trades: UserTrade[],
  redemptions: UserActivity[] = [],
  positions: UserPosition[] = []
): number {
  const closedRows = positions.filter((p) => String(p.status ?? '').toUpperCase() === 'CLOSED');
  const openRows = positions.filter((p) => String(p.status ?? '').toUpperCase() !== 'CLOSED');
  if (closedRows.length > 0) {
    const stats = computeTrueWalletWinRate(closedRows, openRows);
    if (stats.settledMarkets > 0) return stats.winRate;
  }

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
    cashPnlSum: number;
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
        cashPnlSum: 0,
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

  for (const r of redemptions) {
    if (!r.conditionId || r.type !== 'REDEEM' || r.cashChanged <= 0) continue;
    ensure(r.conditionId).redeemRevenue += r.cashChanged;
  }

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
    m.cashPnlSum = posList.reduce((sum, p) => sum + (p.cashPnl || 0), 0);
    m.resolved = posList.every((p) => {
      const rt = Date.parse(p.resolveTime);
      return Number.isFinite(rt) && rt > 0 && rt <= now;
    });
  }

  if (markets.size === 0) return 0;

  let wins = 0;
  let settled = 0;
  for (const m of markets.values()) {
    const totalReturned = m.redeemRevenue + m.sellRevenue;
    // Guard against partial-hedge dust redeems: if we have buyCost in window,
    // total cash returned must exceed buyCost to count as a net win.
    const claimedWin = m.redeemRevenue > 0 && (m.buyCost <= 0 || totalReturned > m.buyCost);
    const soldInProfit = m.sellShares > 0 && m.buyCost > 0 && m.sellRevenue > m.buyCost;
    const pendingClaimWin = m.resolved && m.redeemable && (m.buyCost <= 0 || m.cashPnlSum > 0);
    const isWin = claimedWin || soldInProfit || pendingClaimWin;

    const soldOutAtLoss =
      m.buyShares > 0 && m.sellShares >= m.buyShares * 0.999 && totalReturned <= m.buyCost;
    const expiredWorthless = m.resolved && !m.redeemable && m.residualValue < WORTHLESS_USD;
    const redeemAtNetLoss = m.redeemRevenue > 0 && m.buyCost > 0 && totalReturned <= m.buyCost;
    const isDecidedLoss = !isWin && (soldOutAtLoss || expiredWorthless || redeemAtNetLoss);

    if (isWin) {
      wins++;
      settled++;
    } else if (isDecidedLoss) {
      settled++;
    }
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
