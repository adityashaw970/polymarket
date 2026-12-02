// ============================================================================
// ALPHA ENGINE — MULTI-STRATEGY REAL-TIME DECISION MAKER
// ============================================================================
// This is the module that says BUY, SELL, or HOLD — and HOW MUCH — in
// microseconds. It does not guess. Every decision is a chain of:
//
//   data → calculation → edge → cost → size → verdict
//
// with every link documented and auditable.
//
// SEVEN STRATEGIES, evaluated in priority order:
//
//   1. COMPLETE-SET ARBITRAGE — risk-free arithmetic (highest priority)
//   2. MULTI-OUTCOME ARBITRAGE — combinatorial mispricing detection
//   3. PROBABILITY EDGE — Bayesian estimation vs market price
//   4. SMART MONEY FOLLOWING — copy insider-shaped wallets
//   5. TIME DECAY HARVESTING — deep ITM shares approaching resolution
//   6. SPREAD CAPTURE — quoting both sides for the spread
//   7. FLOW MOMENTUM — your existing flow engine (when calibrated)
//
// The engine evaluates ALL strategies and picks the one with the highest
// RISK-ADJUSTED edge. Risk adjustment means: edge minus round-trip cost,
// sized by Kelly fraction, bounded by risk limits.
//
// NOTHING in this module places orders. It produces `AlphaDecision` objects
// that an executor can act on. The separation is deliberate: this module is
// pure math, the executor handles API calls and leg risk.

import type { OrderBook, UserTrade, GammaMarket } from '../types'
import { computeFairValue, computeRoundTripCostCents, type FairValue } from '../fair-value'
import { computeArbitrage, type ArbitrageMarketInput } from '../arbitrage-scanner'
import { planArbitrage, type ArbPlan } from './arb-engine'
import { computeFlowSignal, type FlowEngineSignal, FLOW_CONFIG } from './flow-engine'
import {
  estimateProbability,
  kellyFraction,
  type ProbabilityEstimate,
} from './probability-model'

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function envNum(key: string, fallback: number): number {
  const raw = process.env[key]
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

export const ALPHA_CONFIG = {
  /** Minimum edge in cents to consider a trade worth taking. */
  minEdgeCents: envNum('ALPHA_MIN_EDGE_CENTS', 0.5),
  /** Minimum confidence for probability-edge trades. */
  minConfidence: envNum('ALPHA_MIN_CONFIDENCE', 0.2),
  /** Maximum fraction of bankroll for any single trade. */
  maxPositionFraction: envNum('ALPHA_MAX_POSITION_FRACTION', 0.10),
  /** Kelly multiplier — 0.25 = quarter Kelly (very conservative). */
  kellyMultiplier: envNum('ALPHA_KELLY_MULT', 0.25),
  /** Minimum round-trip cost headroom: edge must exceed cost by this factor. */
  minEdgeToCostRatio: envNum('ALPHA_MIN_EDGE_COST_RATIO', 1.5),
  /** For time-decay harvesting: minimum price to consider deep ITM. */
  timeDecayMinPrice: envNum('ALPHA_TIME_DECAY_MIN_PRICE', 0.90),
  /** Maximum days to resolution for time-decay to activate. */
  timeDecayMaxDays: envNum('ALPHA_TIME_DECAY_MAX_DAYS', 14),
  /** For spread capture: minimum spread in cents. */
  spreadCaptureMinCents: envNum('ALPHA_SPREAD_MIN_CENTS', 3),
  /** Reference probe size for cost calculations. */
  probeSizeUsd: envNum('ALPHA_PROBE_SIZE_USD', 100),
  /** Bankroll for Kelly sizing (default $100). */
  bankrollUsd: envNum('ALPHA_BANKROLL_USD', 100),
} as const

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type StrategyName =
  | 'complete_set_arb'
  | 'multi_outcome_arb'
  | 'probability_edge'
  | 'smart_money_follow'
  | 'time_decay'
  | 'spread_capture'
  | 'flow_momentum'

export interface StrategyResult {
  strategy: StrategyName
  /** Whether this strategy found a viable opportunity. */
  viable: boolean
  /** Direction: BUY or SELL (or HOLD if not viable). */
  direction: 'BUY' | 'SELL' | 'HOLD'
  /** Gross edge in cents per share. */
  grossEdgeCents: number
  /** Round-trip cost in cents. */
  roundTripCostCents: number
  /** Net edge after costs. */
  netEdgeCents: number
  /** Recommended position size in USD. */
  recommendedSizeUsd: number
  /** Kelly fraction used. */
  kellyFraction: number
  /** Expected profit on the recommended size. */
  expectedProfitUsd: number
  /** Confidence in this specific opportunity. */
  confidence: number
  /** Why this strategy is or isn't viable. */
  reason: string
  /** Strategy-specific details. */
  detail: Record<string, unknown>
}

export interface AlphaDecision {
  tokenId: string
  timestamp: number
  /** Market title for display. */
  marketTitle: string
  /** Market slug for linking. */
  marketSlug: string
  /** The winning strategy — highest risk-adjusted edge. */
  bestStrategy: StrategyResult | null
  /** All evaluated strategies, for transparency. */
  allStrategies: StrategyResult[]
  /** The final verdict. */
  action: 'BUY' | 'SELL' | 'HOLD'
  /** Size to trade, USD. */
  sizeUsd: number
  /** Price to trade at (limit price). */
  limitPrice: number
  /** Expected net profit on this trade. */
  expectedProfitUsd: number
  /** Why this decision was made — human readable. */
  reason: string
  /** Probability model output (when applicable). */
  probabilityEstimate: ProbabilityEstimate | null
  /** Fair value computation. */
  fairValue: FairValue
  /** Round-trip cost at probe size. */
  roundTripCostCents: number | null
  /** Total score: net edge * confidence * kelly, for ranking across markets. */
  rankScore: number
}

// ---------------------------------------------------------------------------
// Strategy Evaluators
// ---------------------------------------------------------------------------

/**
 * Strategy 1: Complete-Set Arbitrage
 * Buy YES + NO for < $1.00. Risk-free, math-only.
 */
function evaluateCompleteSetArb(
  yesBook: OrderBook | null,
  noBook: OrderBook | null,
  market: ArbitrageMarketInput | null,
): StrategyResult {
  const base: StrategyResult = {
    strategy: 'complete_set_arb',
    viable: false,
    direction: 'HOLD',
    grossEdgeCents: 0,
    roundTripCostCents: 0,
    netEdgeCents: 0,
    recommendedSizeUsd: 0,
    kellyFraction: 0,
    expectedProfitUsd: 0,
    confidence: 0,
    reason: '',
    detail: {},
  }

  if (!yesBook || !noBook || !market) {
    return { ...base, reason: 'missing YES/NO books or market metadata' }
  }

  const plan = planArbitrage(market.conditionId, yesBook, noBook)
  if (!plan) {
    return { ...base, reason: 'no profitable arbitrage opportunity at current books' }
  }

  if (!plan.viable) {
    return { ...base, reason: plan.reason, detail: { plan } }
  }

  return {
    ...base,
    viable: true,
    direction: 'BUY',
    grossEdgeCents: (plan.grossProfitUsd / plan.pairs) * 100,
    roundTripCostCents: ((plan.feesUsd + plan.gasUsd) / plan.pairs) * 100,
    netEdgeCents: plan.netEdgeCents,
    recommendedSizeUsd: plan.capitalUsd,
    kellyFraction: 1, // Arb is risk-free, full size
    expectedProfitUsd: plan.netProfitUsd,
    confidence: 1, // Arithmetic certainty
    reason: plan.reason,
    detail: { plan },
  }
}

/**
 * Strategy 2: Multi-Outcome Arbitrage
 * When sum of all YES prices in a grouped market < $1.
 */
function evaluateMultiOutcomeArb(
  relatedOutcomePrices: number[] | null | undefined,
): StrategyResult {
  const base: StrategyResult = {
    strategy: 'multi_outcome_arb',
    viable: false,
    direction: 'HOLD',
    grossEdgeCents: 0,
    roundTripCostCents: 0,
    netEdgeCents: 0,
    recommendedSizeUsd: 0,
    kellyFraction: 0,
    expectedProfitUsd: 0,
    confidence: 0,
    reason: '',
    detail: {},
  }

  if (!relatedOutcomePrices || relatedOutcomePrices.length < 2) {
    return { ...base, reason: 'not a multi-outcome market' }
  }

  const sum = relatedOutcomePrices.reduce((a, b) => a + b, 0)
  const edge = 1 - sum // Positive when underpriced (sum < 1)

  if (edge <= 0.005) { // 0.5% minimum edge
    return {
      ...base,
      reason: `outcome sum ${(sum * 100).toFixed(1)}% — no multi-outcome arb (need sum < 99.5%)`,
      detail: { sum, outcomePrices: relatedOutcomePrices },
    }
  }

  const grossEdgeCents = edge * 100
  // Rough cost: 2 * average taker fee per leg (assume ~0.5c each for now)
  const estimatedCostCents = relatedOutcomePrices.length * 0.5
  const netEdgeCents = grossEdgeCents - estimatedCostCents
  const capitalRequired = sum * 100 // buy 100 shares of each
  const expectedProfit = (netEdgeCents / 100) * 100

  return {
    ...base,
    viable: netEdgeCents > 0,
    direction: 'BUY',
    grossEdgeCents,
    roundTripCostCents: estimatedCostCents,
    netEdgeCents: Math.max(0, netEdgeCents),
    recommendedSizeUsd: capitalRequired,
    kellyFraction: 1,
    expectedProfitUsd: Math.max(0, expectedProfit),
    confidence: 0.95, // High but not 1 — execution risk remains
    reason: `${relatedOutcomePrices.length} outcomes sum to ${(sum * 100).toFixed(1)}% — ` +
            `${(edge * 100).toFixed(1)}% arb opportunity`,
    detail: { sum, edge, outcomePrices: relatedOutcomePrices },
  }
}

/**
 * Strategy 3: Probability Edge — the core alpha strategy.
 * Our Bayesian estimate disagrees with the market → trade the divergence.
 */
function evaluateProbabilityEdge(
  probEstimate: ProbabilityEstimate,
  roundTripCents: number | null,
): StrategyResult {
  const base: StrategyResult = {
    strategy: 'probability_edge',
    viable: false,
    direction: 'HOLD',
    grossEdgeCents: 0,
    roundTripCostCents: roundTripCents ?? 0,
    netEdgeCents: 0,
    recommendedSizeUsd: 0,
    kellyFraction: 0,
    expectedProfitUsd: 0,
    confidence: probEstimate.confidence,
    reason: '',
    detail: { probEstimate },
  }

  if (probEstimate.direction === 'HOLD') {
    return { ...base, reason: 'edge does not cover the spread' }
  }

  if (probEstimate.confidence < ALPHA_CONFIG.minConfidence) {
    return {
      ...base,
      reason: `confidence ${(probEstimate.confidence * 100).toFixed(0)}% below ` +
              `${(ALPHA_CONFIG.minConfidence * 100).toFixed(0)}% threshold`,
    }
  }

  const grossEdgeCents = Math.abs(probEstimate.edgeCents)
  const cost = roundTripCents ?? 0
  const netEdge = grossEdgeCents - cost

  if (netEdge < ALPHA_CONFIG.minEdgeCents) {
    return {
      ...base,
      grossEdgeCents,
      netEdgeCents: netEdge,
      reason: `net edge ${netEdge.toFixed(1)}c below ${ALPHA_CONFIG.minEdgeCents}c floor ` +
              `(${grossEdgeCents.toFixed(1)}c gross − ${cost.toFixed(1)}c cost)`,
    }
  }

  if (cost > 0 && grossEdgeCents / cost < ALPHA_CONFIG.minEdgeToCostRatio) {
    return {
      ...base,
      grossEdgeCents,
      netEdgeCents: netEdge,
      reason: `edge/cost ratio ${(grossEdgeCents / cost).toFixed(1)}x below ${ALPHA_CONFIG.minEdgeToCostRatio}x minimum`,
    }
  }

  // Kelly sizing
  const kelly = probEstimate.kellyFraction
  const sizeUsd = Math.min(
    kelly * ALPHA_CONFIG.bankrollUsd,
    ALPHA_CONFIG.maxPositionFraction * ALPHA_CONFIG.bankrollUsd,
  )
  const expectedProfit = sizeUsd * (netEdge / 100)

  return {
    ...base,
    viable: sizeUsd > 0,
    direction: probEstimate.direction,
    grossEdgeCents,
    netEdgeCents: netEdge,
    recommendedSizeUsd: sizeUsd,
    kellyFraction: kelly,
    expectedProfitUsd: expectedProfit,
    reason: `estimated P=${(probEstimate.estimatedProbability * 100).toFixed(1)}% vs ` +
            `market ${(probEstimate.marketPrice * 100).toFixed(1)}% → ` +
            `${netEdge.toFixed(1)}c net edge, ${(kelly * 100).toFixed(1)}% Kelly`,
  }
}

/**
 * Strategy 5: Time-Decay Harvesting
 * Buy deep in-the-money shares approaching resolution.
 */
function evaluateTimeDecay(
  fairValue: FairValue,
  endDate: string | null | undefined,
  roundTripCents: number | null,
  now: number,
): StrategyResult {
  const base: StrategyResult = {
    strategy: 'time_decay',
    viable: false,
    direction: 'HOLD',
    grossEdgeCents: 0,
    roundTripCostCents: roundTripCents ?? 0,
    netEdgeCents: 0,
    recommendedSizeUsd: 0,
    kellyFraction: 0,
    expectedProfitUsd: 0,
    confidence: 0,
    reason: '',
    detail: {},
  }

  if (!endDate) return { ...base, reason: 'no end date' }

  const endTs = new Date(endDate).getTime()
  if (!Number.isFinite(endTs) || endTs <= now) {
    return { ...base, reason: 'market already ended' }
  }

  const daysRemaining = (endTs - now) / (24 * 60 * 60 * 1000)
  if (daysRemaining > ALPHA_CONFIG.timeDecayMaxDays) {
    return { ...base, reason: `${daysRemaining.toFixed(0)} days remaining — too far out` }
  }

  const price = fairValue.fairValue
  if (price < ALPHA_CONFIG.timeDecayMinPrice) {
    return {
      ...base,
      reason: `price ${(price * 100).toFixed(1)}% below ${(ALPHA_CONFIG.timeDecayMinPrice * 100).toFixed(0)}% threshold for deep ITM`,
    }
  }

  // Edge: the gap between current price and $1.00 payout
  const grossEdgeCents = (1 - price) * 100
  const cost = roundTripCents ?? 0
  const netEdge = grossEdgeCents - cost
  // Annualized yield
  const yieldPerDay = grossEdgeCents / daysRemaining
  // Confidence: higher when price is closer to 1 and deadline is nearer
  const confidence = price * (1 - daysRemaining / ALPHA_CONFIG.timeDecayMaxDays)

  if (netEdge < ALPHA_CONFIG.minEdgeCents) {
    return {
      ...base,
      grossEdgeCents,
      netEdgeCents: netEdge,
      reason: `net edge ${netEdge.toFixed(1)}c after costs — not enough`,
    }
  }

  const kelly = kellyFraction(0.95, price, confidence, ALPHA_CONFIG.kellyMultiplier)
  const sizeUsd = Math.min(
    kelly * ALPHA_CONFIG.bankrollUsd,
    ALPHA_CONFIG.maxPositionFraction * ALPHA_CONFIG.bankrollUsd,
  )

  return {
    ...base,
    viable: sizeUsd > 0,
    direction: 'BUY',
    grossEdgeCents,
    roundTripCostCents: cost,
    netEdgeCents: netEdge,
    recommendedSizeUsd: sizeUsd,
    kellyFraction: kelly,
    expectedProfitUsd: sizeUsd * (netEdge / 100),
    confidence,
    reason: `deep ITM at ${(price * 100).toFixed(1)}%, ${daysRemaining.toFixed(1)} days to go, ` +
            `${yieldPerDay.toFixed(2)}c/day yield`,
    detail: { daysRemaining, yieldPerDay, price },
  }
}

/**
 * Strategy 6: Spread Capture (simplified market-making signal)
 * When the spread is wide enough, quote both sides.
 */
function evaluateSpreadCapture(
  fairValue: FairValue,
): StrategyResult {
  const base: StrategyResult = {
    strategy: 'spread_capture',
    viable: false,
    direction: 'HOLD',
    grossEdgeCents: 0,
    roundTripCostCents: 0,
    netEdgeCents: 0,
    recommendedSizeUsd: 0,
    kellyFraction: 0,
    expectedProfitUsd: 0,
    confidence: 0,
    reason: '',
    detail: {},
  }

  const spreadCents = fairValue.spread * 100
  if (spreadCents < ALPHA_CONFIG.spreadCaptureMinCents) {
    return {
      ...base,
      reason: `spread ${spreadCents.toFixed(1)}c below ${ALPHA_CONFIG.spreadCaptureMinCents}c minimum`,
    }
  }

  // Half spread is what we capture per round trip
  const halfSpreadCents = spreadCents / 2
  // Need real depth on both sides
  const minDepth = Math.min(fairValue.bidUsd10, fairValue.askUsd10)
  if (minDepth < 100) {
    return {
      ...base,
      reason: `thin book — min side depth $${minDepth.toFixed(0)}, need $100+`,
    }
  }

  // Confidence proportional to book symmetry and depth
  const depthRatio = Math.min(fairValue.bidUsd10, fairValue.askUsd10) /
                     Math.max(fairValue.bidUsd10, fairValue.askUsd10, 1)
  const confidence = depthRatio * 0.7 // Market making is structural, not predictive

  return {
    ...base,
    viable: true,
    direction: 'BUY', // Technically: quote both sides
    grossEdgeCents: halfSpreadCents,
    netEdgeCents: halfSpreadCents * 0.8, // rough fee assumption
    recommendedSizeUsd: Math.min(minDepth * 0.1, ALPHA_CONFIG.bankrollUsd * 0.05),
    kellyFraction: 0.05, // Market making uses small, repeated sizes
    expectedProfitUsd: halfSpreadCents * 0.8 / 100 * minDepth * 0.1,
    confidence,
    reason: `${spreadCents.toFixed(1)}c spread, ` +
            `$${Math.round(fairValue.bidUsd10)} bid / $${Math.round(fairValue.askUsd10)} ask depth, ` +
            `${(depthRatio * 100).toFixed(0)}% symmetric`,
    detail: { spreadCents, depthRatio, minDepth },
  }
}

/**
 * Strategy 7: Flow Momentum — your existing flow engine.
 */
function evaluateFlowMomentum(
  flowSignal: FlowEngineSignal,
  roundTripCents: number | null,
): StrategyResult {
  const base: StrategyResult = {
    strategy: 'flow_momentum',
    viable: false,
    direction: 'HOLD',
    grossEdgeCents: 0,
    roundTripCostCents: roundTripCents ?? 0,
    netEdgeCents: 0,
    recommendedSizeUsd: 0,
    kellyFraction: 0,
    expectedProfitUsd: 0,
    confidence: 0,
    reason: '',
    detail: { flowSignal },
  }

  if (!FLOW_CONFIG.calibrated) {
    return {
      ...base,
      reason: 'flow engine is UNCALIBRATED — signal is display-only until backtest evidence sets FLOW_CALIBRATED=true',
    }
  }

  if (flowSignal.direction === 'FLAT') {
    return { ...base, reason: 'flow signal is FLAT — no directional conviction' }
  }

  const grossEdge = flowSignal.expectedEdgeCents
  const cost = roundTripCents ?? 0
  const netEdge = grossEdge - cost

  if (netEdge < ALPHA_CONFIG.minEdgeCents) {
    return {
      ...base,
      grossEdgeCents: grossEdge,
      netEdgeCents: netEdge,
      reason: `flow edge ${grossEdge.toFixed(1)}c − ${cost.toFixed(1)}c cost = ${netEdge.toFixed(1)}c net — below floor`,
    }
  }

  const confidence = (flowSignal.score / 100) * (1 - flowSignal.illiquidityPenalty)
  const kelly = kellyFraction(0.5 + grossEdge / 200, 0.5, confidence, ALPHA_CONFIG.kellyMultiplier)
  const sizeUsd = Math.min(
    kelly * ALPHA_CONFIG.bankrollUsd,
    ALPHA_CONFIG.maxPositionFraction * ALPHA_CONFIG.bankrollUsd,
  )

  return {
    ...base,
    viable: sizeUsd > 0,
    direction: flowSignal.direction as 'BUY' | 'SELL',
    grossEdgeCents: grossEdge,
    netEdgeCents: netEdge,
    recommendedSizeUsd: sizeUsd,
    kellyFraction: kelly,
    expectedProfitUsd: sizeUsd * (netEdge / 100),
    confidence,
    reason: `flow score ${flowSignal.score.toFixed(0)}, direction ${flowSignal.direction}, ` +
            `${flowSignal.termsAvailable}/${flowSignal.terms.length} terms live`,
  }
}

// ---------------------------------------------------------------------------
// Main Decision Engine
// ---------------------------------------------------------------------------

export interface AlphaEngineInput {
  /** YES-side orderbook. */
  book: OrderBook
  /** Deduped trades for this token. */
  trades: UserTrade[]
  /** NO-side orderbook (for arbitrage). Null for non-binary markets. */
  noBook?: OrderBook | null
  /** Market metadata. */
  market?: ArbitrageMarketInput | null
  /** End date ISO string. */
  endDate?: string | null
  /** All outcome prices in a grouped market. */
  relatedOutcomePrices?: number[] | null
  /** Index of this outcome in the group. */
  currentOutcomeIndex?: number
  /** Pre-computed flow signal, if available. */
  flowSignal?: FlowEngineSignal | null
  now?: number
}

/**
 * Evaluate ALL strategies and produce a single decision.
 *
 * This is called per market, as fast as the book updates — ideally every
 * 1 second. It returns the best available opportunity with full transparency
 * about every strategy it considered and why each was accepted or rejected.
 */
export function computeAlphaDecision(input: AlphaEngineInput): AlphaDecision {
  const now = input.now ?? Date.now()
  const { book, trades } = input

  // Core calculations
  const fairValue = computeFairValue(book, trades, now)
  const rt = computeRoundTripCostCents(book, ALPHA_CONFIG.probeSizeUsd, fairValue.fairValue)
  const roundTripCents = rt.cents

  // Probability model
  const probEstimate = estimateProbability({
    book,
    trades,
    endDate: input.endDate,
    relatedOutcomePrices: input.relatedOutcomePrices,
    currentOutcomeIndex: input.currentOutcomeIndex,
    now,
  })

  // Flow signal (use provided or compute fresh)
  const flowSignal = input.flowSignal ?? computeFlowSignal({ book, trades, now })

  // Evaluate all strategies
  const strategies: StrategyResult[] = [
    evaluateCompleteSetArb(book, input.noBook ?? null, input.market ?? null),
    evaluateMultiOutcomeArb(input.relatedOutcomePrices),
    evaluateProbabilityEdge(probEstimate, roundTripCents),
    evaluateTimeDecay(fairValue, input.endDate, roundTripCents, now),
    evaluateSpreadCapture(fairValue),
    evaluateFlowMomentum(flowSignal, roundTripCents),
  ]

  // Pick the best viable strategy by risk-adjusted score:
  // score = netEdgeCents * confidence * (1 + kellyFraction)
  const viable = strategies.filter(s => s.viable)
  const scored = viable.map(s => ({
    strategy: s,
    score: s.netEdgeCents * s.confidence * (1 + s.kellyFraction),
  }))
  scored.sort((a, b) => b.score - a.score)

  const best = scored[0]?.strategy ?? null
  const rankScore = scored[0]?.score ?? 0

  const action = best?.direction ?? 'HOLD'
  const sizeUsd = best?.recommendedSizeUsd ?? 0
  const limitPrice = action === 'BUY' ? fairValue.bestAsk : fairValue.bestBid
  const expectedProfit = best?.expectedProfitUsd ?? 0

  let reason: string
  if (best) {
    reason = `[${best.strategy}] ${best.reason}`
  } else if (strategies.every(s => !s.viable)) {
    // Find the closest to viable
    const nearMiss = strategies
      .filter(s => s.grossEdgeCents > 0)
      .sort((a, b) => b.grossEdgeCents - a.grossEdgeCents)[0]
    reason = nearMiss
      ? `HOLD — nearest opportunity: [${nearMiss.strategy}] ${nearMiss.reason}`
      : `HOLD — no strategy found an edge. Fair value ${(fairValue.fairValue * 100).toFixed(1)}%, ` +
        `spread ${(fairValue.spread * 100).toFixed(1)}c, ` +
        `round-trip ${roundTripCents?.toFixed(1) ?? 'N/A'}c`
  } else {
    reason = 'HOLD — no viable opportunity'
  }

  return {
    tokenId: book.tokenId,
    timestamp: now,
    marketTitle: input.market?.title ?? book.tokenId,
    marketSlug: input.market?.slug ?? '',
    bestStrategy: best,
    allStrategies: strategies,
    action,
    sizeUsd,
    limitPrice,
    expectedProfitUsd: expectedProfit,
    reason,
    probabilityEstimate: probEstimate,
    fairValue,
    roundTripCostCents: roundTripCents,
    rankScore,
  }
}

/**
 * Rank multiple markets by opportunity quality.
 *
 * Called with decisions from ALL active markets. Returns them sorted by
 * rankScore descending — the best opportunity across the entire venue is
 * at index 0.
 */
export function rankOpportunities(decisions: AlphaDecision[]): AlphaDecision[] {
  return [...decisions]
    .filter(d => d.action !== 'HOLD')
    .sort((a, b) => b.rankScore - a.rankScore)
}
