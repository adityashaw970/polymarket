// ============================================================================
// POLYMARKET DATA STRUCTURES
// ============================================================================

export interface GammaMarket {
  id: string;
  slug: string;
  title: string;
  description: string;
  question: string;
  eventSlug: string;
  active: boolean;
  closed: boolean;
  archived: boolean;
  volume24hr: number;
  volumeAll: number;
  liquidity: number;
  createdAt: string;
  updatedAt: string;
  endDate: string;
  outcomes: string[];
  clobTokenIds: string[];
  outcomePrices: number[]; // current price (0-1) per outcome, parallel to `outcomes`
  conditionId: string;
  tags: string[];
  events: GammaEvent[];
  minTickSize?: number;
  /** Structured Gamma sub-market label (e.g. "Map 1 Winner", "Team Falcons (-1.5)"). */
  groupItemTitle?: string;
  /** Gamma sports market classification (e.g. "moneyline", "spreads", "totals"). */
  sportsMarketType?: string;
  /** UMA optimistic oracle resolution status ("proposed", "resolved", "disputed", etc.). */
  umaResolutionStatus?: string;
  /** Structured numeric handicap / total line when provided by Gamma. */
  line?: number;
  /** Scheduled game start timestamp (ISO) for sports/esports markets. */
  gameStartTime?: string;
  /** Live in-play marketable order delay in seconds (0 for pre-match / non-sports). */
  secondsDelay?: number;
  /** Market taker fee rate in basis points when exposed by Gamma/CLOB metadata. */
  feeRateBps?: number;
  /** Whether this market is part of a NegRisk multi-outcome adapter. */
  negRisk?: boolean;
}

export interface GammaEvent {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  active: boolean;
  closed: boolean;
  archived: boolean;
  volume24hr: number;
  volumeAll: number;
  liquidity: number;
  createdAt: string;
  endDate: string;
  tags: string[];
  groupedMarkets: GammaMarket[];
  live?: boolean;
  ended?: boolean;
  score?: string | null;
  period?: string | null;
  elapsed?: string | null;
  gameId?: number | null;
}

// ============================================================================
// DATA API STRUCTURES
// ============================================================================

export interface UserPosition {
  proxyWallet: string;
  userUsername?: string;
  userDisplayName?: string;
  conditionId: string;
  marketId: string;
  marketTitle: string;
  outcome: string;
  size: number;
  avgPrice: number;
  price: number;
  cashPnl: number;
  percentPnl: number;
  initialValue: number;
  currentValue: number;
  redeemable: boolean;
  mergeable: boolean;
  resolveTime: string;
  asset?: string;
  status?: string;
  realizedPnl?: number;
  totalCostUsdc?: number;
}

export interface UserTrade {
  proxyWallet: string;
  /** Polymarket's auto-generated pseudonym, e.g. "Chilly-Jewelry". */
  userUsername?: string;
  /** The display name the trader chose. Differs from the pseudonym on every wallet. */
  traderName?: string;
  conditionId: string;
  marketId: string;
  marketTitle: string;
  outcome: string;
  side: 'BUY' | 'SELL';
  sharesTraded: number;
  pricePerShare: number;
  totalCost: number;
  timestamp: number;
  hashId: string;
  asset?: string;
  outcomeIndex?: number;
}

/**
 * THE ONE PLACE A WALLET BECOMES A NAME.
 *
 * Polymarket hands back two human-looking labels for every wallet — a chosen
 * `name` and an auto-generated `pseudonym` ("Chilly-Jewelry") — and they differ on
 * essentially every row. Before this existed, five separate expressions across the
 * API layer each picked between them with a slightly different fallback chain, so
 * ONE wallet could render as TWO different people depending on which panel you
 * were looking at, or change name in place the moment a detail request resolved.
 * That is what made a single deduped trade look like two whales agreeing.
 *
 * The precedence is deliberately NOT positional. Every caller has to say which of
 * its fields is a chosen name and which is a pseudonym, because a bare
 * `a || b || c` chain is exactly the thing that drifted — it looks correct at each
 * site and is inconsistent across them.
 *
 * Identity is the WALLET. The label is derived from it and is never used to
 * aggregate, group, or dedupe anything.
 */
export function walletLabel(w: {
  wallet: string
  /** The name the trader set: Polymarket `name`, `userDisplayName`, profile `displayName`. */
  chosenName?: string | null
  /** Polymarket's generated handle: `pseudonym`, `userUsername`, profile `username`. */
  pseudonym?: string | null
}): string {
  const chosen = w.chosenName?.trim() || undefined
  // Polymarket substitutes "0xADDRESS" or "0xADDRESS-timestamp" for the name when a
  // trader never set one. That is not a name, it is the wallet with noise appended,
  // and it is strictly worse than the pseudonym — so it loses to it, but still beats
  // nothing at all.
  const usable = chosen && !/^0x[0-9a-f]{40}(-\d+)?$/i.test(chosen) ? chosen : undefined
  const pseudonym = w.pseudonym?.trim() || undefined
  // `|| undefined` on both, not `?.trim()` alone: a whitespace-only name trims to ''
  // which is not nullish, so `??` would happily return it and render a blank label.
  return usable ?? pseudonym ?? chosen ?? shortWallet(w.wallet)
}

/** `0x1234…abcd`. The fallback when a wallet has no name of any kind. */
export function shortWallet(wallet: string): string {
  if (!wallet) return 'unknown'
  return wallet.length <= 12 ? wallet : `${wallet.slice(0, 6)}…${wallet.slice(-4)}`
}

/** `walletLabel` for a trade row off the Data API. */
export function traderLabel(t: {
  proxyWallet: string
  traderName?: string
  userUsername?: string
}): string {
  return walletLabel({ wallet: t.proxyWallet, chosenName: t.traderName, pseudonym: t.userUsername })
}

/** `walletLabel` for a holder row off the Data API's `/holders` shape. */
export function holderLabel(h: {
  proxyWallet?: string
  wallet?: string
  name?: string
  pseudonym?: string
}): string {
  return walletLabel({ wallet: h.proxyWallet ?? h.wallet ?? '', chosenName: h.name, pseudonym: h.pseudonym })
}

export interface UserActivity {
  proxyWallet: string;
  userUsername?: string;
  timestamp: number;
  type: 'TRADE' | 'SPLIT' | 'MERGE' | 'REDEEM' | 'REWARD' | 'CONVERSION';
  conditionId: string;
  marketTitle: string;
  outcome: string;
  side?: 'BUY' | 'SELL';
  tokensChanged: number;
  cashChanged: number;
  hashId: string;
}

export interface LeaderboardUser {
  proxyWallet: string;
  userUsername?: string;
  userDisplayName?: string;
  profileImage?: string;
  xUsername?: string;
  verifiedBadge?: boolean;
  rank: number;
  pnl: number;
  volume: number;
  predictionsCount: number;
  largestTrade: number;
  joinedAt: number;
  joinedDaysAgo: number;
}

export interface MarketHolder {
  proxyWallet: string;
  userUsername?: string;
  userDisplayName?: string;
  profileImage?: string;
  outcome: string;
  size: number;
  averagePrice: number;
  currentPrice: number;
  cashPnl: number;
  percentPnl: number;
}

// ============================================================================
// USER PROFILE (REAL JOIN DATE)
// ============================================================================

export interface UserProfile {
  address: string;
  username?: string;
  displayName?: string;
  profileImage?: string;
  bio?: string;
  createdAt: number;
  positionsValue: number;
  volume: number;
  pnl: number;
  predictions: number;
}

// ============================================================================
// ENRICHED MARKET HOLDER (EXACT SHARES + PRICES)
// ============================================================================

export interface EnrichedMarketHolder extends MarketHolder {
  avgBuyPrice: number;
  avgSellPrice: number;
  totalBought: number;
  totalSold: number;
  netShares: number;
  unrealizedPnl: number;
  realizedPnl: number;
  tradeCount: number;
  firstTradeAt: number;
  lastTradeAt: number;
  trades: HolderTrade[];
}

export interface HolderTrade {
  side: 'BUY' | 'SELL';
  shares: number;
  price: number;
  cost: number;
  timestamp: number;
  hashId: string;
}

// ============================================================================
// ORDER BOOK ANALYTICS (PROFESSIONAL LEVEL-2/3)
// ============================================================================

export interface OrderBookAnalytics {
  tokenId: string;
  timestamp: number;

  // Core spread metrics
  bestBid: number;
  bestAsk: number;
  spread: number;
  spreadPercent: number;
  midpoint: number;
  weightedMidPrice: number;

  // Depth analysis
  bidAskImbalance: number;
  totalBidSize: number;
  totalAskSize: number;
  bidDepth5: number;
  askDepth5: number;
  bidDepth10: number;
  askDepth10: number;
  bidLevels: number;
  askLevels: number;
  /** Top-10 depth in USD counting only levels above the phantom floor. */
  realBidDepthUsd: number;
  realAskDepthUsd: number;

  /**
   * Cost to enter and exit each size, in cents vs fair value.
   *
   * Replaces the eight slippage percentages. Unfillable sizes report null plus a
   * reason instead of the whole-book VWAP dressed up as the cost of a size the
   * book never had.
   */
  costLadder: TradeCostRung[];
  /** Largest ladder rung that round-trips in full, USD. 0 when none does. */
  maxTradeableUsd: number;

  // Order flow
  netOrderFlow: number;
  buyVolume: number;
  sellVolume: number;
  tradeCount: number;
  avgTradeSize: number;
  /** Trades printed in the last 60s. A fill rate, not an order-submission rate. */
  tradesLastMinute: number;

  // Whale detection
  whaleOrders: WhaleOrder[];
  /** Share of tape volume done by outlier-sized trades, 0-100. */
  whaleActivity: number;
  /** Trades the whale test ran on. Below the floor there is no reading at all. */
  whaleSampleSize: number;
  /** Why there is no whale reading. Set only when there isn't one. */
  whaleGateReason?: string;

  // Volatility
  realizedVolatility: number;
  liquidityStressProxy: number;
  volatilityForecast: number;

  // Liquidity
  /** Cents to round-trip $100. Null when $100 cannot be round-tripped at all. */
  roundTripCents100: number | null;
  liquidityChange: number;
}

export interface VolumeBucket {
  startTime: number
  endTime: number
  buyVolume: number      // USD notional
  sellVolume: number
  imbalance: number      // (buy - sell) / (buy + sell), -1 to 1
}

export interface SweepEvent {
  timestamp: number
  side: 'BUY' | 'SELL'
  notional: number
  levelsWalked: number   // how many book levels it crossed
  priceImpactPercent: number
}

export interface FlowSignal {
  tokenId: string
  timestamp: number
  imbalanceZScore: number      // vs this market's own trailing baseline
  recentSweep: SweepEvent | null
  bucketCount: number          // sample size backing the z-score — show this, low N = untrustworthy
}

export interface BacktestResult {
  horizonSeconds: number
  sampleSize: number
  outOfSampleHitRate: number
  outOfSampleCorrelation: number
}

export interface PriceSizeLevel {
  price: number;
  size: number;
  cumulative: number;
}

export interface WhaleOrder {
  side: 'BUY' | 'SELL';
  price: number;
  size: number;
  timestamp: number;
  /**
   * MODIFIED z-score — (size - median) / (1.4826 * MAD) — not the classical
   * (size - mean) / stdDev, which is what produced the 8.0σ readings on a
   * 100-trade tape.
   *
   * Two things were wrong with the classical version. It put the whale into its
   * own baseline, so one enormous trade dragged up both the mean and the std-dev
   * it was being measured against. And a "σ" on n samples cannot exceed
   * (n-1)/sqrt(n) — 4.0σ at n=20, 9.9σ at n=100 — so 8.0σ off 100 trades was
   * near the arithmetic ceiling, describing the length of the tape rather than
   * the size of the trade. Median and MAD are unmoved by the outlier being
   * tested, which is the whole point of using them.
   *
   * Still not a Gaussian tail probability: trade sizes are heavy-tailed. Read it
   * as a robust ranking, and read `sizeVsMedian` for the plain-language version.
   */
  modifiedZ: number;
  /** Size as a multiple of the median trade on the tape. */
  sizeVsMedian: number;
}

/**
 * What one round-trip at a given size actually costs, measured against fair value.
 *
 * This replaces the `slippage100/500/1000/5000` percentages, which reported the
 * SAME number at every size on a thin book — 75.563% at $100, $500, $1k and $5k
 * alike. The old walk consumed every level for every rung once the book was worth
 * less than the request, so `avgFillPrice` collapsed to the whole-book VWAP: a
 * constant, independent of order size, describing a $99 trade while labelled
 * $5,000.
 *
 * Here an unfillable size gets `null` and a reason, never a number. Costs are in
 * CENTS against fair value, because cents-per-share is what a signal's edge has to
 * clear; a percentage of a 0.002 mid is not.
 */
export interface TradeCostRung {
  /** Size this rung quotes, USD. */
  sizeUsd: number;
  /** Cents worse than fair value to BUY this size. Null when not fully fillable. */
  buyCostCents: number | null;
  /** Cents worse than fair value to SELL this size. Null when not fully fillable. */
  sellCostCents: number | null;
  /** Ask VWAP minus bid VWAP, cents — the hurdle. Null if either leg fails. */
  roundTripCents: number | null;
  /** Share of `sizeUsd` that real (non-phantom) ask depth can absorb, 0-1. */
  buyFillRatio: number;
  /** Share of `sizeUsd` that real (non-phantom) bid depth can absorb, 0-1. */
  sellFillRatio: number;
  /** True only when BOTH legs fill essentially in full. */
  tradeable: boolean;
  /** Why this size cannot be round-tripped. Always set when `tradeable` is false. */
  reason?: string;
}

export interface OrderBookSnapshot {
  tokenId: string;
  timestamp: number;
  totalBidSize: number;
  totalAskSize: number;
  spread: number;
  midpoint: number;
  imbalance: number;
  bids?: PriceLevel[];
  asks?: PriceLevel[];
}

// ============================================================================
// USER P&L TIME-SERIES (the real profit/loss graph on a trader's profile)
// ============================================================================
// One point of the exact cumulative-P&L curve Polymarket renders on a public
// profile, from the user-pnl API. This is the ground-truth "graph shape" used
// to identify insiders (continuous upward, tiny drawdowns) rather than any
// approximation derived from trade cash-flow.
export interface PnLPoint {
  t: number; // ms epoch of the sample
  p: number; // cumulative P&L in USD at time t
}

// ============================================================================
// LIVE LARGE-VOLUME TRADE ANALYSER
// ============================================================================
// A plain, honest record of a single large fill seen on the GLOBAL Data API
// /trades feed — no scoring, no simulation, no guidance. The live panel streams
// these (filtered by SHARE count) and lazily expands each into a full trader
// profile (win rate, join date, prediction count, per-window P&L graphs) via
// /api/insider-watch/trader-detail.

export interface LargeTrade {
  wallet: string;
  userUsername?: string;
  userDisplayName?: string;
  conditionId: string;
  marketId: string;
  marketTitle: string;
  outcome: string;
  side: 'BUY' | 'SELL';
  price: number; // price per share (0-1)
  sharesTraded: number; // the size the threshold filters on
  totalCost: number; // USD notional
  timestamp: number; // ms epoch
  hashId: string;
  asset?: string; // CLOB token id for the outcome, when known
  outcomeIndex?: number;
}

export interface LargeVolumeWatchConfig {
  minShares?: number; // emit only fills at/above this many shares (the floor)
  pollIntervalMs?: number; // global feed poll cadence
  feedLimit?: number; // recent global trades to pull each poll
}

// ============================================================================
// BIG HOLDINGS SCANNER
// ============================================================================
// One wallet's current position in one market, valued at the LIVE outcome
// price. This is what the Big Holdings scanner ranks: `value = shares × current
// outcome price`, aggregated per (wallet, market) from the real /holders feed —
// so a wallet that built a large position through many small buys still shows
// up, even though no single fill ever cleared the live-watch share threshold.
// Purely observed data; a wallet with no qualifying position simply isn't
// listed (honest empty state), never a fabricated row.

// One market a wallet holds a qualifying position in — the breakdown behind an
// aggregated BigHolder row.
export interface BigHolderMarket {
  conditionId: string;
  marketTitle: string;
  marketSlug: string;
  eventSlug: string;
  outcome: string; // dominant outcome name in this market (largest-value leg)
  shares: number; // shares held in this market (summed across outcomes)
  value: number; // current USD value in this market = shares × outcome price
  price: number; // current price (0-1) of the dominant outcome in this market
}

// A wallet's holdings, DEDUPED across markets: one row per wallet ranked by its
// TOTAL current position value. The top-level conditionId/marketTitle/outcome/
// price describe the dominant (largest-value) market for the headline; shares
// and value are the TOTALS across every market in `markets`.
export interface BigHolder {
  wallet: string;
  displayName?: string;
  profileImage?: string;
  conditionId: string; // dominant (largest-value) market — headline display
  marketTitle: string;
  marketSlug: string;
  eventSlug: string;
  outcome: string; // dominant outcome name (largest-value leg of dominant market)
  shares: number; // TOTAL shares held across all markets in `markets`
  value: number; // TOTAL current USD value across all markets in `markets`
  price: number; // current price (0-1) of the dominant outcome
  marketCount?: number; // distinct markets this wallet holds a ≥FLOOR position in
  markets?: BigHolderMarket[]; // per-market breakdown, sorted by value desc
}

// ============================================================================
// CLOB API STRUCTURES
// ============================================================================

export interface CLOBPrice {
  tokenId: string;
  price: number;
  timestamp: number;
  bid?: number;
  ask?: number;
  midpoint?: number;
}

export interface OrderBook {
  tokenId: string;
  bids: PriceLevel[];
  asks: PriceLevel[];
  timestamp: number;
  conditionId?: string;
}

export interface PriceLevel {
  price: number;
  size: number;
}

// ============================================================================
// SMART MONEY DETECTION STRUCTURES
// ============================================================================

export interface SmartMoneyScore {
  totalScore: number; // 0-100
  efficiency: number; // PnL per prediction
  timing: number; // Early entry detection
  conviction: number; // Position consistency
  consistency: number; // Win rate
  explanation: string;
}

export interface SmartMoneyTrader extends LeaderboardUser {
  smartMoneyScore: SmartMoneyScore;
  profitPerPrediction: number;
  winRate: number;
  avgTradeSize: number;
  largeTradesCount: number;
  earlyEntryCount: number; // Entered <30% price
  highConvictionCount: number; // Consistent sizing
  riskScore: number; // 0-100, higher = more aggressive
}

export interface EventOutcomeMetrics {
  eventSlug: string;
  eventTitle: string;
  marketId: string;
  outcome: string;
  price: number;
  volume24hr: number;
  totalHolders: number;
  topHolders: MarketHolder[];
  smartMoneyHolders: SmartMoneyTraderPosition[];
  enrichedHolders?: EnrichedMarketHolder[];
  orderBookAnalytics?: OrderBookAnalytics;
}

export interface SmartMoneyTraderPosition {
  wallet: string;
  username?: string;
  displayName?: string;
  smartMoneyScore: number;
  position: {
    size: number;
    avgPrice: number;
    currentValue: number;
    cashPnl: number;
  };
  tradingPattern: {
    totalTrades: number;
    buySells: number; // Ratio of buys to sells
    averageTradeSize: number;
    entryPrice: number;
    entryTimestamp: number;
  };
}

export interface SmartMoneySignal {
  type: 'EARLY_ENTRY' | 'LARGE_ACCUMULATION' | 'HIGH_CONVICTION' | 'TIMING_PATTERN';
  confidence: number; // 0-1
  description: string;
  trader: SmartMoneyTrader;
  relatedMarkets: string[];
  timestamp: number;
}

// ============================================================================
// API RESPONSE STRUCTURES
// ============================================================================

export interface APIResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
  timestamp: number;
}

export interface PaginatedResponse<T> {
  data: T[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface LeaderboardResponse extends PaginatedResponse<SmartMoneyTrader> {
  timeframe: string;
  category: string;
}

export interface TraderActivityResponse {
  trader: SmartMoneyTrader;
  recentTrades: UserTrade[];
  recentActivity: UserActivity[];
  positions: UserPosition[];
  marketHoldings: EventOutcomeMetrics[];
}

export interface EventAnalysisResponse {
  event: GammaEvent;
  markets: GammaMarket[];
  smartMoneySignals: SmartMoneySignal[];
  outcomeMetrics: EventOutcomeMetrics[];
}

// ============================================================================
// FILTERING & SORTING
// ============================================================================

export interface FilterOptions {
  minSmartScore?: number;
  minPnL?: number;
  minPredictions?: number;
  maxPredictions?: number;
  minTradeSize?: number;
  category?: string;
  joinedDaysAgo?: number;
}

export type SortField = 'smartScore' | 'pnl' | 'profitPerPrediction' | 'winRate' | 'volume' | 'predictionsCount';

export interface SortOptions {
  field: SortField;
  ascending: boolean;
}

// ============================================================================
// CACHE & PERFORMANCE
// ============================================================================

export interface CacheEntry<T> {
  data: T;
  timestamp: number;
  ttl: number; // milliseconds
}

export interface CacheStats {
  hits: number;
  misses: number;
  size: number;
  entries: number;
}

// ============================================================================
// WEBSOCKET
// ============================================================================

export interface WebSocketMessage {
  type: 'PRICE_UPDATE' | 'ORDER_BOOK_UPDATE' | 'TRADE' | 'POSITION_CHANGE';
  payload: unknown;
  timestamp: number;
}

export interface PriceUpdate {
  tokenId: string;
  price: number;
  bid: number;
  ask: number;
  timestamp: number;
}

// ============================================================================
// ARBITRAGE (RISK-FREE LOCK-IN SCANNER)
// ============================================================================
// In a binary market the two CLOB tokens (YES / NO) are complementary: exactly
// one redeems for $1 at resolution. So buying one of each guarantees a $1
// payout. Whenever the two best *ask* prices sum to less than $1 you can buy
// the pair for less than it is guaranteed to be worth — a risk-free lock-in.
// All figures are GROSS (before gas + CLOB fees) and are computed from the
// live order book only; nothing here places an order.

export interface ArbitrageLeg {
  tokenId: string; // CLOB token id for this outcome
  outcome: string; // e.g. "Yes" / "No"
  bestAsk: number; // lowest ask price currently offered
  bestAskSize: number; // size (shares) available at the best ask
  askLevels: number; // number of ask levels present in the book
}

export interface ArbitrageOpportunity {
  conditionId: string;
  marketId: string;
  slug: string;
  title: string;
  question: string;
  volume24hr: number;
  liquidity: number;
  endDate: string;
  yes: ArbitrageLeg; // outcome index 0
  no: ArbitrageLeg; // outcome index 1
  bestPairCost: number; // bestAsk(yes) + bestAsk(no) — the "S" below $1
  edge: number; // 1 - bestPairCost, gross profit per $1 pair at top of book
  profitPer100: number; // gross $ profit per $100 deployed at the best pair
  maxPairs: number; // total complementary pairs capturable while the sum stays < $1
  capitalToCapture: number; // USD needed to sweep every profitable pair
  maxProfit: number; // gross USD locked in after sweeping all profitable pairs
  computedAt: number;
}

