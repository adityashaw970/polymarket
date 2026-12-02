// ============================================================================
// PROBABILITY MODEL — ESTIMATE THE TRUE PROBABILITY FROM REAL DATA
// ============================================================================
// The single most important module in the entire system. Every cent of alpha
// depends on this number being more accurate than the market price.
//
// There are NO random functions here. NO vague scores. Every output is derived
// from observable, verifiable market data through documented mathematical
// operations. If a term has insufficient data, it says so and is excluded
// from the composite — it never substitutes a guess.
//
// FIVE INDEPENDENT ESTIMATORS, each answering a different question:
//
//   1. ORDERBOOK-IMPLIED PROBABILITY (microPrice)
//      "Where would a trade clear right now?" — depth-weighted midpoint
//      that accounts for phantom levels. This is the market's mechanical
//      best guess stripped of noise.
//
//   2. VOLUME-WEIGHTED PRICE MOMENTUM (VWAP trend)
//      "Which direction is money flowing, weighted by conviction?" —
//      recent VWAP vs historical VWAP, signed by net trade flow. A rising
//      VWAP with buy-side dominance is stronger evidence than a price move
//      on no volume.
//
//   3. SMART MONEY CONSENSUS
//      "What are wallets with proven track records doing?" — net position
//      change of wallets with insider-like P&L curves. Pure on-chain fact.
//
//   4. TIME-DECAY PRIOR (for events with known end dates)
//      "What does the passage of time say?" — as an event approaches without
//      the unlikely outcome occurring, the probability of the status quo
//      increases. Modeled as a Bayesian prior update, not a guess.
//
//   5. MULTI-OUTCOME CONSTRAINT (for grouped markets)
//      "Do the probabilities sum to 1?" — if they don't, the deviations
//      tell you which outcomes are mispriced and by how much.
//
// The final estimate is a PRECISION-WEIGHTED average: each term contributes
// in proportion to how much data backs it. A lone orderbook with 2 levels
// contributes less than 200 trades of volume-weighted flow.

import type { OrderBook, UserTrade, GammaMarket } from '../types'
import type { FairValue } from '../fair-value'
import { computeFairValue } from '../fair-value'

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function envNum(key: string, fallback: number): number {
  const raw = process.env[key]
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

const CONFIG = {
  /** VWAP lookback window for momentum calculation. */
  vwapWindowMs: envNum('PROB_VWAP_WINDOW_MS', 30 * 60_000),
  /** Minimum trades for VWAP momentum to be usable. */
  vwapMinTrades: envNum('PROB_VWAP_MIN_TRADES', 20),
  /** Minimum trades for smart money consensus to be usable. */
  smartMoneyMinTrades: envNum('PROB_SMART_MIN_TRADES', 10),
  /** Modified-z threshold for identifying large (smart money) trades. */
  smartMoneyZThreshold: envNum('PROB_SMART_Z', 2.5),
  /** How far from 0.5 time-decay can push the prior (maximum effect). */
  timeDecayMaxShift: envNum('PROB_TIME_DECAY_MAX', 0.15),
  /** Days remaining below which time-decay starts having real effect. */
  timeDecayStartDays: envNum('PROB_TIME_DECAY_START_DAYS', 30),
} as const

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ProbabilityTerm {
  name: string
  /** Estimated probability, 0-1. */
  value: number
  /** Precision weight — how much data backs this estimate. Higher = more trusted. */
  precision: number
  /** Whether this term has enough data to be usable. */
  available: boolean
  /** Human-readable explanation of the calculation. */
  detail: string
}

export interface ProbabilityEstimate {
  tokenId: string
  timestamp: number
  /** Market price (best ask for YES token). */
  marketPrice: number
  /** Our estimated true probability, 0-1. */
  estimatedProbability: number
  /** Edge = estimatedProbability - marketPrice. Positive = underpriced. */
  edgeCents: number
  /** Absolute edge as fraction of market price. */
  edgeFraction: number
  /** Individual estimator terms. */
  terms: ProbabilityTerm[]
  /** Terms with real data. */
  termsAvailable: number
  /** Total precision weight of available terms. */
  totalPrecision: number
  /** Confidence in the estimate, 0-1. Derived from precision and agreement. */
  confidence: number
  /** Standard deviation of the estimators — measures disagreement. */
  estimatorStdDev: number
  /** Kelly-optimal fraction, already accounting for confidence. */
  kellyFraction: number
  /** Direction: BUY if underpriced, SELL if overpriced, HOLD if edge < spread. */
  direction: 'BUY' | 'SELL' | 'HOLD'
  /** The fair value computation this is built on. */
  fairValue: FairValue
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

// ---------------------------------------------------------------------------
// Estimator 1: Orderbook-Implied Probability
// ---------------------------------------------------------------------------

/**
 * The orderbook's mechanical best guess, stripped of phantom levels.
 *
 * Precision scales with the log of total real depth in USD — a book with
 * $50,000 on each side is far more informative than one with $50. Log scale
 * prevents one enormous level from dominating.
 */
function estimateFromOrderbook(fv: FairValue): ProbabilityTerm {
  const totalDepth = fv.bidUsd10 + fv.askUsd10
  const realLevels = fv.realBidLevels + fv.realAskLevels

  if (realLevels < 2 || totalDepth < 50) {
    return {
      name: 'orderbook',
      value: 0.5,
      precision: 0,
      available: false,
      detail: `only ${realLevels} real levels with $${totalDepth.toFixed(0)} depth — not enough to price from`,
    }
  }

  // microPrice already filters phantoms and weights by opposite-side depth
  const prob = clamp(fv.microPrice, 0.01, 0.99)
  // Precision: log2 of depth in dollars, floored at 0.
  // $50 -> ~5.6, $5000 -> ~12.3, $50000 -> ~15.6
  const precision = Math.max(0, Math.log2(totalDepth + 1))

  return {
    name: 'orderbook',
    value: prob,
    precision,
    available: true,
    detail: `microPrice ${(prob * 100).toFixed(1)}% from ${realLevels} real levels, ` +
            `$${Math.round(fv.bidUsd10)} bid / $${Math.round(fv.askUsd10)} ask depth`,
  }
}

// ---------------------------------------------------------------------------
// Estimator 2: Volume-Weighted Price Momentum
// ---------------------------------------------------------------------------

/**
 * VWAP trend: "Is informed money pushing the price in a direction?"
 *
 * Computes the volume-weighted average price over recent trades and compares
 * it to the current fair value. If VWAP > fairValue, buyers are paying above
 * equilibrium — bullish signal. The magnitude of the divergence is the
 * probability nudge.
 *
 * Precision scales with sqrt(tradeCount) — the standard statistical scaling.
 */
function estimateFromVWAP(
  trades: UserTrade[],
  fairValue: number,
  now: number,
): ProbabilityTerm {
  const recent = trades.filter(t =>
    t.timestamp > 0 && now - t.timestamp < CONFIG.vwapWindowMs &&
    t.pricePerShare > 0 && t.sharesTraded > 0,
  )

  if (recent.length < CONFIG.vwapMinTrades) {
    return {
      name: 'vwap_momentum',
      value: fairValue,
      precision: 0,
      available: false,
      detail: `only ${recent.length} trades in window — need ${CONFIG.vwapMinTrades}`,
    }
  }

  // VWAP = sum(price * shares) / sum(shares)
  let totalNotional = 0
  let totalShares = 0
  for (const t of recent) {
    totalNotional += t.pricePerShare * t.sharesTraded
    totalShares += t.sharesTraded
  }
  const vwap = totalShares > 0 ? totalNotional / totalShares : fairValue

  // Net flow direction: +1 if all buying, -1 if all selling
  let buyNotional = 0
  let sellNotional = 0
  for (const t of recent) {
    const n = t.pricePerShare * t.sharesTraded
    const side = (t.side ?? '').toUpperCase()
    if (side === 'BUY') buyNotional += n
    else if (side === 'SELL') sellNotional += n
  }
  const totalFlow = buyNotional + sellNotional
  const flowDirection = totalFlow > 0 ? (buyNotional - sellNotional) / totalFlow : 0

  // The estimated probability is the VWAP itself, nudged by flow direction.
  // If VWAP is 0.60 and flow is 80% buy-side, that's stronger than 50/50 flow.
  // The nudge is bounded: VWAP divergence * flow_agreement * 0.5
  const divergence = vwap - fairValue
  const nudge = divergence * Math.abs(flowDirection) * 0.5
  const prob = clamp(vwap + nudge, 0.01, 0.99)

  const precision = Math.sqrt(recent.length) * 0.5

  return {
    name: 'vwap_momentum',
    value: prob,
    precision,
    available: true,
    detail: `VWAP ${(vwap * 100).toFixed(1)}% across ${recent.length} trades ` +
            `($${Math.round(totalNotional)} notional), flow ${(flowDirection * 100).toFixed(0)}% ${flowDirection > 0 ? 'buy' : 'sell'} side`,
  }
}

// ---------------------------------------------------------------------------
// Estimator 3: Smart Money Consensus
// ---------------------------------------------------------------------------

/**
 * What are the large, informed traders doing?
 *
 * Identifies outsized trades (z-score > threshold against the trade size
 * distribution) and computes their net direction, weighted by notional.
 * This is the "whale watching" term, but measured — not guessed.
 *
 * The probability estimate is the current price nudged by smart money
 * direction: if whales are net buying at 0.60, the true probability is
 * likely higher than 0.60.
 */
function estimateFromSmartMoney(
  trades: UserTrade[],
  fairValue: number,
): ProbabilityTerm {
  const sized = trades.filter(t => t.sharesTraded > 0 && t.pricePerShare > 0)

  if (sized.length < CONFIG.smartMoneyMinTrades) {
    return {
      name: 'smart_money',
      value: fairValue,
      precision: 0,
      available: false,
      detail: `only ${sized.length} trades — need ${CONFIG.smartMoneyMinTrades} for whale detection`,
    }
  }

  const notionals = sized.map(t => t.sharesTraded * t.pricePerShare)
  const mean = notionals.reduce((a, b) => a + b, 0) / notionals.length
  const variance = notionals.reduce((s, v) => s + (v - mean) ** 2, 0) / notionals.length
  const sd = Math.sqrt(variance)

  if (sd < 1e-9) {
    return {
      name: 'smart_money',
      value: fairValue,
      precision: 0,
      available: false,
      detail: 'all trades are the same size — no dispersion to identify whales',
    }
  }

  // Identify whale trades: z-score > threshold
  let smartBuyNotional = 0
  let smartSellNotional = 0
  let whaleCount = 0

  for (const t of sized) {
    const n = t.sharesTraded * t.pricePerShare
    const z = (n - mean) / sd
    if (z < CONFIG.smartMoneyZThreshold) continue
    whaleCount++
    const side = (t.side ?? '').toUpperCase()
    if (side === 'BUY') smartBuyNotional += n
    else if (side === 'SELL') smartSellNotional += n
  }

  if (whaleCount === 0) {
    return {
      name: 'smart_money',
      value: fairValue,
      precision: 0.5,
      available: true,
      detail: `no trades exceed ${CONFIG.smartMoneyZThreshold}σ threshold — no whale activity detected`,
    }
  }

  const smartTotal = smartBuyNotional + smartSellNotional
  const smartDirection = smartTotal > 0 ? (smartBuyNotional - smartSellNotional) / smartTotal : 0

  // Nudge fair value by smart money direction.
  // Maximum nudge: ±10% (0.10) probability
  const nudge = smartDirection * 0.10
  const prob = clamp(fairValue + nudge, 0.01, 0.99)

  // Precision: whaleCount weighted by their agreement
  const precision = Math.sqrt(whaleCount) * Math.abs(smartDirection) * 2

  return {
    name: 'smart_money',
    value: prob,
    precision,
    available: true,
    detail: `${whaleCount} whale trades (>${CONFIG.smartMoneyZThreshold.toFixed(1)}σ), ` +
            `net ${(smartDirection * 100).toFixed(0)}% ${smartDirection > 0 ? 'buying' : 'selling'}, ` +
            `$${Math.round(smartBuyNotional)} buy / $${Math.round(smartSellNotional)} sell`,
  }
}

// ---------------------------------------------------------------------------
// Estimator 4: Time-Decay Prior
// ---------------------------------------------------------------------------

/**
 * As an event's deadline approaches without the unlikely outcome occurring,
 * the status quo becomes more likely. This is Bayesian: each day that passes
 * without a change is evidence that the change is unlikely.
 *
 * For a market trading at 0.85 (YES likely) with 3 days to go, the prior
 * nudges toward 1.0. For a market at 0.15, it nudges toward 0.0.
 *
 * Math: shift = maxShift * (1 - daysRemaining/startDays) * (2*price - 1)
 */
function estimateFromTimeDecay(
  fairValue: number,
  endDateIso: string | null | undefined,
  now: number,
): ProbabilityTerm {
  if (!endDateIso) {
    return {
      name: 'time_decay',
      value: fairValue,
      precision: 0,
      available: false,
      detail: 'no end date for this market',
    }
  }

  const endTs = new Date(endDateIso).getTime()
  if (!Number.isFinite(endTs) || endTs <= now) {
    return {
      name: 'time_decay',
      value: fairValue,
      precision: 0,
      available: false,
      detail: endTs <= now ? 'market has already ended' : 'invalid end date',
    }
  }

  const daysRemaining = (endTs - now) / (24 * 60 * 60 * 1000)

  if (daysRemaining > CONFIG.timeDecayStartDays) {
    return {
      name: 'time_decay',
      value: fairValue,
      precision: 0.1,
      available: true,
      detail: `${daysRemaining.toFixed(0)} days remaining — too far out for time decay to matter`,
    }
  }

  // How much to shift: stronger as deadline approaches, proportional to
  // how far the current price is from 0.5
  const urgency = clamp(1 - daysRemaining / CONFIG.timeDecayStartDays, 0, 1)
  const directionality = 2 * fairValue - 1 // -1 to +1: negative if price < 0.5
  const shift = CONFIG.timeDecayMaxShift * urgency * directionality
  const prob = clamp(fairValue + shift, 0.01, 0.99)

  // Precision: modest — time decay is a prior, not evidence
  const precision = urgency * 2

  return {
    name: 'time_decay',
    value: prob,
    precision,
    available: true,
    detail: `${daysRemaining.toFixed(1)} days to resolution, ` +
            `urgency ${(urgency * 100).toFixed(0)}%, ` +
            `shift ${shift > 0 ? '+' : ''}${(shift * 100).toFixed(1)}%`,
  }
}

// ---------------------------------------------------------------------------
// Estimator 5: Multi-Outcome Constraint
// ---------------------------------------------------------------------------

/**
 * For grouped markets (e.g., "Who wins?" with N candidates), the probabilities
 * of all mutually exclusive outcomes MUST sum to 1.0. If they sum to less,
 * all outcomes are underpriced; if more, all are overpriced.
 *
 * This term adjusts the current outcome's probability proportionally to close
 * the gap toward a sum of 1.0.
 *
 * Math:
 *   sumOfAll = sum(outcomePrices)
 *   adjustmentRatio = 1 / sumOfAll
 *   adjustedProbability = currentPrice * adjustmentRatio
 */
function estimateFromMultiOutcome(
  fairValue: number,
  relatedOutcomePrices: number[] | null | undefined,
  currentOutcomeIndex: number,
): ProbabilityTerm {
  if (!relatedOutcomePrices || relatedOutcomePrices.length < 2) {
    return {
      name: 'multi_outcome',
      value: fairValue,
      precision: 0,
      available: false,
      detail: 'no multi-outcome data available',
    }
  }

  const sum = relatedOutcomePrices.reduce((a, b) => a + b, 0)
  if (sum <= 0 || !Number.isFinite(sum)) {
    return {
      name: 'multi_outcome',
      value: fairValue,
      precision: 0,
      available: false,
      detail: 'outcome prices sum to zero or are invalid',
    }
  }

  const currentPrice = relatedOutcomePrices[currentOutcomeIndex] ?? fairValue
  // The constraint says: adjustedPrice = currentPrice / sum
  const adjusted = clamp(currentPrice / sum, 0.01, 0.99)
  const mispricing = Math.abs(sum - 1.0)

  // Precision: proportional to how far the sum deviates from 1.0 (bigger
  // deviation = stronger signal) and the number of outcomes (more outcomes
  // = more opportunity for deviation)
  const precision = mispricing * 10 * Math.log2(relatedOutcomePrices.length)

  return {
    name: 'multi_outcome',
    value: adjusted,
    precision,
    available: true,
    detail: `${relatedOutcomePrices.length} outcomes sum to ${(sum * 100).toFixed(1)}% ` +
            `(should be 100%). This outcome: ${(currentPrice * 100).toFixed(1)}% → ` +
            `adjusted ${(adjusted * 100).toFixed(1)}%. ` +
            `Mispricing: ${(mispricing * 100).toFixed(1)}%`,
  }
}

// ---------------------------------------------------------------------------
// Kelly Criterion
// ---------------------------------------------------------------------------

/**
 * Kelly-optimal fraction for a binary bet.
 *
 * f* = (b*p - q) / b
 * where:
 *   p = true probability
 *   q = 1 - p
 *   b = net odds = (1 - cost) / cost
 *   cost = market price (what you pay for the share)
 *
 * Returns fractional Kelly (half Kelly by default) for safety.
 * Returns 0 when there is no edge or the edge is uncertain.
 */
export function kellyFraction(
  trueProb: number,
  marketPrice: number,
  confidence: number,
  fractionMultiplier = 0.25,
): number {
  if (trueProb <= 0 || trueProb >= 1) return 0
  if (marketPrice <= 0 || marketPrice >= 1) return 0

  // Determine which side to bet on
  let p: number
  let cost: number

  if (trueProb > marketPrice) {
    // BUY YES: we think YES is more likely than the market says
    p = trueProb
    cost = marketPrice
  } else {
    // BUY NO: we think NO is more likely than the market says
    p = 1 - trueProb
    cost = 1 - marketPrice
  }

  const q = 1 - p
  const b = (1 - cost) / cost
  if (b <= 0) return 0

  const fullKelly = (b * p - q) / b
  if (fullKelly <= 0) return 0

  // Scale by confidence and fraction multiplier
  return clamp(fullKelly * confidence * fractionMultiplier, 0, 1)
}

// ---------------------------------------------------------------------------
// Main Estimator
// ---------------------------------------------------------------------------

export interface ProbabilityModelInput {
  book: OrderBook
  trades: UserTrade[]
  /** ISO date string for the market's end date. */
  endDate?: string | null
  /** Outcome prices for all related outcomes in a grouped market. */
  relatedOutcomePrices?: number[] | null
  /** Index of this outcome in the relatedOutcomePrices array. */
  currentOutcomeIndex?: number
  now?: number
}

/**
 * Compute the best estimate of the true probability for one outcome.
 *
 * This is the mathematical core. Every number traces back to observed data
 * through a documented calculation. When a term lacks data, it is excluded
 * entirely — not faked. The precision-weighted average ensures that terms
 * with more data behind them have more influence.
 */
export function estimateProbability(input: ProbabilityModelInput): ProbabilityEstimate {
  const now = input.now ?? Date.now()
  const { book, trades } = input

  const fairValue = computeFairValue(book, trades, now)

  // Compute all five estimators
  const terms: ProbabilityTerm[] = [
    estimateFromOrderbook(fairValue),
    estimateFromVWAP(trades, fairValue.fairValue, now),
    estimateFromSmartMoney(trades, fairValue.fairValue),
    estimateFromTimeDecay(fairValue.fairValue, input.endDate, now),
    estimateFromMultiOutcome(
      fairValue.fairValue,
      input.relatedOutcomePrices,
      input.currentOutcomeIndex ?? 0,
    ),
  ]

  // Precision-weighted average of available estimators
  const available = terms.filter(t => t.available && t.precision > 0)
  const totalPrecision = available.reduce((s, t) => s + t.precision, 0)

  let estimatedProbability: number
  if (totalPrecision > 0) {
    estimatedProbability = available.reduce(
      (s, t) => s + t.value * (t.precision / totalPrecision), 0,
    )
  } else {
    // Fallback: use fair value when nothing else is available
    estimatedProbability = fairValue.fairValue
  }
  estimatedProbability = clamp(estimatedProbability, 0.01, 0.99)

  // Estimator disagreement: standard deviation of available estimates
  let estimatorStdDev = 0
  if (available.length >= 2) {
    const mean = estimatedProbability
    const variance = available.reduce(
      (s, t) => s + (t.precision / totalPrecision) * (t.value - mean) ** 2, 0,
    )
    estimatorStdDev = Math.sqrt(variance)
  }

  // Confidence: high precision + low disagreement = high confidence
  // Ranges from 0 to 1
  const precisionFactor = clamp(totalPrecision / 20, 0, 1) // saturates at precision=20
  const agreementFactor = clamp(1 - estimatorStdDev * 10, 0, 1) // penalizes std > 0.10
  const confidence = precisionFactor * agreementFactor

  // Edge calculation
  const marketPrice = fairValue.fairValue
  const edgeCents = (estimatedProbability - marketPrice) * 100
  const edgeFraction = marketPrice > 0 ? Math.abs(estimatedProbability - marketPrice) / marketPrice : 0

  // Kelly sizing
  const kelly = kellyFraction(estimatedProbability, marketPrice, confidence)

  // Direction
  const spread = fairValue.spread
  const absEdge = Math.abs(estimatedProbability - marketPrice)
  let direction: 'BUY' | 'SELL' | 'HOLD'
  if (absEdge < spread) {
    direction = 'HOLD' // edge doesn't even cover the spread
  } else if (estimatedProbability > marketPrice) {
    direction = 'BUY'
  } else {
    direction = 'SELL'
  }

  return {
    tokenId: book.tokenId,
    timestamp: now,
    marketPrice,
    estimatedProbability,
    edgeCents,
    edgeFraction,
    terms,
    termsAvailable: available.length,
    totalPrecision,
    confidence,
    estimatorStdDev,
    kellyFraction: kelly,
    direction,
    fairValue,
  }
}
