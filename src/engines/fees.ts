// ============================================================================
// POLYMARKET FEE & MARKET FRICTION ENGINE
// ============================================================================
// Single source of truth for every mechanical friction on the Polymarket CLOB:
//   1. Quadratic taker fee curve: Fee = shares * feeRate * p * (1 - p)
//      (peaks at p = 0.50, symmetric around 0.50, 0 for makers).
//   2. Live in-play marketable order delay (`secondsDelay`) on sports/esports:
//      orders are locked & non-cancellable during the delay while makers can
//      pull quotes -> adds a delay drift hurdle, lowers taker fill probability,
//      and disables naive FOK/IOC stale-book sniping.
//   3. Dynamic tick size (`0.01` standard vs `0.001` near 0/1 extremes).
//   4. Displayed-price rule: Polymarket charts show midpoint when spread <= 10c
//      and fall back to last-trade price when spread > 10c (chart-paint risk).
//   5. Minimum order size (`minimum_order_size` shares) and reward band metadata.
//
// Design rule: NEVER hardcode one fee rate across all markets. Always resolve
// from live WS `fee_rate_bps` -> CLOB `/markets/:id` -> Gamma metadata -> safe
// category fallback.
// ============================================================================

export type FeeSource = 'WS_LIVE' | 'CLOB_API' | 'GAMMA' | 'CATEGORY_DEFAULT'

export type MarketCategoryHint = 'SPORTS' | 'ESPORTS' | 'CRYPTO' | 'GENERAL'

export interface MarketFriction {
  /** Taker feeRate in basis points (e.g. 500 = 0.05 = 5% sports feeRate; 0 = fee-free). */
  takerFeeRateBps: number
  /** Maker feeRate in basis points (0 on Polymarket CLOB). */
  makerFeeRateBps: number
  /** Provenance of `takerFeeRateBps` for auditability & UI disclosure. */
  feeSource: FeeSource
  /** Active minimum tick size (`0.01` standard, `0.001` near extremes). */
  tickSize: number
  /** Minimum order size in shares enforced by the CLOB (typically 5). */
  minOrderShares: number
  /** Live in-play marketable order delay in seconds (0 when pre-match / non-sports). */
  secondsDelay: number
  /** Liquidity rewards max qualifying spread (in decimal probability, e.g. 0.03 = 3c), if active. */
  rewardsMaxSpread: number | null
  /** Liquidity rewards minimum qualifying size in shares, if active. */
  rewardsMinSize: number | null
  /** Whether this market is backed by the NegRisk multi-outcome adapter. */
  negRisk: boolean
}

export interface FrictionResolutionInput {
  wsFeeRateBps?: number | null
  clobTakerBaseFeeBps?: number | null
  clobMakerBaseFeeBps?: number | null
  gammaFeeRateBps?: number | null
  wsTickSize?: number | null
  clobTickSize?: number | null
  gammaTickSize?: number | null
  clobMinOrderShares?: number | null
  clobSecondsDelay?: number | null
  gammaSecondsDelay?: number | null
  rewardsMaxSpread?: number | null
  rewardsMinSize?: number | null
  negRisk?: boolean | null
  categoryHint?: MarketCategoryHint
}

export interface InPlayDelayAssessment {
  secondsDelay: number
  /** Expected adverse drift / pick-off cost in cents during the locked delay window. */
  delayCostCents: number
  /** Estimated probability a delayed taker order executes before quotes move away. */
  takerFillProb: number
  /** False whenever live delay >= 2s: naive FOK/IOC sniping mostly fails against makers. */
  canSnipeStaleBook: boolean
  note: string | null
}

export interface DisplayedPriceInfo {
  displayedPrice: number
  midpoint: number
  spread: number
  mode: 'MIDPOINT' | 'LAST_TRADE'
  /** True when spread > 10c so a single tiny print can paint Polymarket's public chart. */
  chartPaintRisk: boolean
}

export interface MinOrderCheck {
  ok: boolean
  shares: number
  minShares: number
  minUsdRequired: number
}

/** Category fallback taker fee rates (bps) used ONLY when WS, CLOB, and Gamma all omit fee data. */
export const CATEGORY_DEFAULT_FEE_BPS: Record<MarketCategoryHint, number> = {
  SPORTS: 500,   // 5% feeRate -> max 1.25c/share at p = 0.50
  ESPORTS: 500,  // 5% feeRate -> max 1.25c/share at p = 0.50
  CRYPTO: 300,   // 3% conservative fallback for short-horizon crypto markets
  GENERAL: 0,    // Most political/macro Polymarket markets are 0% taker fee
}

function clampProb(p: number): number {
  if (!Number.isFinite(p)) return 0.5
  return Math.max(0.001, Math.min(0.999, p))
}

function validNonNeg(v?: number | null): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0
}

function validPositive(v?: number | null): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0
}

// ---------------------------------------------------------------------------
// 1. Polymarket Quadratic Taker Fee Curve: Fee = C * feeRate * p * (1 - p)
// ---------------------------------------------------------------------------

/**
 * Polymarket taker fee in USD per share at execution price `p`:
 *   feePerShare = feeRate * p * (1 - p)
 *
 * Symmetric around p = 0.50, peaking at `0.25 * feeRate` (e.g. $0.0125/share
 * when `feeRateBps = 500` = 5% at p = 0.50, and $0.0045/share at p = 0.10 or 0.90).
 */
export function polymarketTakerFeePerShareUsd(price: number, feeRateBps: number): number {
  if (!Number.isFinite(feeRateBps) || feeRateBps <= 0) return 0
  const p = clampProb(price)
  const feeRate = feeRateBps / 10_000
  return feeRate * p * (1 - p)
}

/** Polymarket taker fee in cents per share (`0` for makers or zero-fee markets). */
export function polymarketTakerFeeCents(price: number, feeRateBps: number): number {
  return polymarketTakerFeePerShareUsd(price, feeRateBps) * 100
}

/** Total Polymarket taker fee in USD for `shares` contracts filled at `price`. */
export function polymarketTakerFeeUsd(price: number, shares: number, feeRateBps: number): number {
  if (!Number.isFinite(shares) || shares <= 0) return 0
  return shares * polymarketTakerFeePerShareUsd(price, feeRateBps)
}

/**
 * Effective taker fee as a percentage of capital spent (`price * shares`):
 *   fee / (price * shares) = feeRate * (1 - p)
 */
export function polymarketEffectiveFeePct(price: number, feeRateBps: number): number {
  if (!Number.isFinite(feeRateBps) || feeRateBps <= 0) return 0
  const p = clampProb(price)
  return (feeRateBps / 10_000) * (1 - p) * 100
}

/** Polymarket maker fee in cents/share (0 on standard CLOB markets). */
export function polymarketMakerFeeCents(price: number, makerFeeRateBps = 0): number {
  if (!Number.isFinite(makerFeeRateBps) || makerFeeRateBps <= 0) return 0
  return polymarketTakerFeeCents(price, makerFeeRateBps)
}

// ---------------------------------------------------------------------------
// 2. Friction Metadata Resolver (WS -> CLOB API -> Gamma -> Category Default)
// ---------------------------------------------------------------------------

/**
 * Resolve the authoritative `MarketFriction` for a token using strict source precedence:
 *   Fee rate:  live WS `last_trade_price.fee_rate_bps` > CLOB `/markets` > Gamma > Category default
 *   Tick size: live WS `tick_size` > CLOB `minimum_tick_size` > Gamma `minTickSize` > 0.01
 *   Delay:     CLOB `seconds_delay` > Gamma `secondsDelay` > 0
 *
 * Note on WS `fee_rate_bps === 0`: a zero from WS is trusted only if explicitly present
 * (not null/undefined), so callers pass `null` for WS until a trade frame arrives.
 */
export function resolveMarketFriction(input: FrictionResolutionInput): MarketFriction {
  let takerFeeRateBps: number
  let feeSource: FeeSource

  if (validNonNeg(input.wsFeeRateBps)) {
    takerFeeRateBps = input.wsFeeRateBps
    feeSource = 'WS_LIVE'
  } else if (validNonNeg(input.clobTakerBaseFeeBps)) {
    takerFeeRateBps = input.clobTakerBaseFeeBps
    feeSource = 'CLOB_API'
  } else if (validNonNeg(input.gammaFeeRateBps)) {
    takerFeeRateBps = input.gammaFeeRateBps
    feeSource = 'GAMMA'
  } else {
    takerFeeRateBps = CATEGORY_DEFAULT_FEE_BPS[input.categoryHint ?? 'GENERAL']
    feeSource = 'CATEGORY_DEFAULT'
  }

  const makerFeeRateBps = validNonNeg(input.clobMakerBaseFeeBps) ? input.clobMakerBaseFeeBps : 0

  const rawTick = validPositive(input.wsTickSize)
    ? input.wsTickSize
    : validPositive(input.clobTickSize)
      ? input.clobTickSize
      : validPositive(input.gammaTickSize)
        ? input.gammaTickSize
        : 0.01
  const tickSize = rawTick <= 0.002 ? 0.001 : rawTick <= 0.02 ? 0.01 : rawTick

  const minOrderShares = validPositive(input.clobMinOrderShares) ? input.clobMinOrderShares : 5

  const secondsDelay = validNonNeg(input.clobSecondsDelay)
    ? input.clobSecondsDelay
    : validNonNeg(input.gammaSecondsDelay)
      ? input.gammaSecondsDelay
      : 0

  // Gamma/CLOB sometimes returns rewards max_spread in cents (e.g. 3.5) vs decimal (0.035)
  let rewardsMaxSpread: number | null = null
  if (validPositive(input.rewardsMaxSpread)) {
    rewardsMaxSpread = input.rewardsMaxSpread > 1 ? input.rewardsMaxSpread / 100 : input.rewardsMaxSpread
  }

  const rewardsMinSize = validPositive(input.rewardsMinSize) ? input.rewardsMinSize : null

  return {
    takerFeeRateBps,
    makerFeeRateBps,
    feeSource,
    tickSize,
    minOrderShares,
    secondsDelay,
    rewardsMaxSpread,
    rewardsMinSize,
    negRisk: Boolean(input.negRisk),
  }
}

// ---------------------------------------------------------------------------
// 3. In-Play Marketable Order Delay Cost & Fill Probability
// ---------------------------------------------------------------------------

/**
 * Quantify the execution cost of Polymarket's live in-play marketable order delay.
 *
 * While a taker order sits locked for `secondsDelay` seconds, makers can cancel/reprice
 * freely on faster data feeds. The cost scales with sqrt(delay) * local volatility/spread
 * and increases sharply during high-toxicity / event-shock regimes.
 */
export function estimateInPlayDelayCost(params: {
  secondsDelay: number
  spread: number
  /** Local toxicity / event volatility factor in [0, 1] (e.g. VPIN or markout percentile). */
  toxicity?: number
}): InPlayDelayAssessment {
  const secondsDelay = Math.max(0, Number.isFinite(params.secondsDelay) ? params.secondsDelay : 0)
  if (secondsDelay <= 0) {
    return {
      secondsDelay: 0,
      delayCostCents: 0,
      takerFillProb: 0.92,
      canSnipeStaleBook: true,
      note: null,
    }
  }

  const spreadCents = Math.max(0.5, Math.min(20, (Number.isFinite(params.spread) ? params.spread : 0.02) * 100))
  const tox = Math.max(0, Math.min(1, params.toxicity ?? 0.35))

  // Base drift reserve: ~0.45c/sqrt(s) in calm books, rising with spread & toxicity
  const volScale = 0.75 + spreadCents * 0.12 + tox * 0.9
  const delayCostCents = Number((0.45 * Math.sqrt(secondsDelay) * volScale).toFixed(2))

  // Exponential decay in fill probability as delay lengthens and spread widens
  const spreadPenalty = Math.max(0, (spreadCents - 2) * 0.025)
  const takerFillProb = Number(
    Math.max(0.20, Math.min(0.88, 0.88 * Math.exp(-0.18 * secondsDelay) - spreadPenalty)).toFixed(3),
  )

  const canSnipeStaleBook = secondsDelay < 2
  const note = canSnipeStaleBook
    ? `${secondsDelay}s live delay adds ~${delayCostCents.toFixed(1)}¢ drift reserve`
    : `${secondsDelay}s in-play order delay locks takers — makers can pull quotes before fill (prefer passive quotes)`

  return {
    secondsDelay,
    delayCostCents,
    takerFillProb,
    canSnipeStaleBook,
    note,
  }
}

// ---------------------------------------------------------------------------
// 4. Polymarket Displayed-Price Rule & Tick Arithmetic
// ---------------------------------------------------------------------------

/** Polymarket public UI shows midpoint when spread <= 10c, else last trade price. */
export const POLYMARKET_DISPLAY_SPREAD_THRESHOLD = 0.10

export function getPolymarketDisplayedPrice(params: {
  bestBid: number
  bestAsk: number
  lastTradePrice?: number | null
}): DisplayedPriceInfo {
  const bestBid = Math.max(0, Math.min(1, params.bestBid))
  const bestAsk = Math.max(0, Math.min(1, params.bestAsk))
  const spread = Math.max(0, bestAsk - bestBid)
  const midpoint = bestBid > 0 && bestAsk < 1 ? (bestBid + bestAsk) / 2 : (params.lastTradePrice ?? 0.5)

  const wideSpread = spread > POLYMARKET_DISPLAY_SPREAD_THRESHOLD + 1e-9
  const hasLast =
    typeof params.lastTradePrice === 'number' &&
    Number.isFinite(params.lastTradePrice) &&
    params.lastTradePrice > 0 &&
    params.lastTradePrice < 1

  if (wideSpread && hasLast) {
    return {
      displayedPrice: params.lastTradePrice!,
      midpoint,
      spread,
      mode: 'LAST_TRADE',
      chartPaintRisk: true,
    }
  }

  return {
    displayedPrice: midpoint,
    midpoint,
    spread,
    mode: 'MIDPOINT',
    chartPaintRisk: wideSpread,
  }
}

/** Round a probability price to the nearest valid CLOB tick (`0.01` or `0.001`). */
export function roundToTick(price: number, tickSize = 0.01, mode: 'nearest' | 'floor' | 'ceil' = 'nearest'): number {
  const tick = validPositive(tickSize) ? tickSize : 0.01
  const decimals = tick < 0.01 ? 3 : 2
  const scaled = price / tick
  const snapped =
    mode === 'floor'
      ? Math.floor(scaled + 1e-9) * tick
      : mode === 'ceil'
        ? Math.ceil(scaled - 1e-9) * tick
        : Math.round(scaled) * tick
  const clamped = Math.max(tick, Math.min(1 - tick, snapped))
  return Number(clamped.toFixed(decimals))
}

/**
 * Compute passive maker quote price: improve the touch by 1 tick when spread >= 2 ticks,
 * otherwise join the existing touch (never crossing the opposite side).
 */
export function computeMakerQuotePrice(params: {
  side: 'BUY' | 'SELL'
  bestBid: number
  bestAsk: number
  tickSize?: number
}): number {
  const tick = validPositive(params.tickSize) ? params.tickSize : 0.01
  const spread = Math.max(0, params.bestAsk - params.bestBid)
  const canImprove = spread >= tick * 2 - 1e-9
  if (params.side === 'BUY') {
    const raw = canImprove ? params.bestBid + tick : params.bestBid
    const maxSafe = Math.max(tick, params.bestAsk - tick)
    return roundToTick(Math.min(raw, maxSafe), tick, 'floor')
  }
  const raw = canImprove ? params.bestAsk - tick : params.bestAsk
  const minSafe = Math.min(1 - tick, params.bestBid + tick)
  return roundToTick(Math.max(raw, minSafe), tick, 'ceil')
}

/** Verify whether a USD order size clears the CLOB minimum share count at `price`. */
export function checkMinOrderSize(usdSize: number, price: number, minOrderShares = 5): MinOrderCheck {
  const p = clampProb(price)
  const minShares = validPositive(minOrderShares) ? minOrderShares : 5
  const shares = usdSize > 0 ? usdSize / p : 0
  const minUsdRequired = Number((minShares * p).toFixed(2))
  return {
    ok: shares + 1e-9 >= minShares,
    shares: Number(shares.toFixed(2)),
    minShares,
    minUsdRequired,
  }
}
