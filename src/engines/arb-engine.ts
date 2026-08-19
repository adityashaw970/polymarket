// ============================================================================
// ENGINE A — COMPLETE-SET ARBITRAGE EXECUTOR
// ============================================================================
// Of the three engines this is the only one whose edge is arithmetic rather than
// inference. A binary market's YES and NO tokens redeem for exactly $1 between
// them, so buying both for less than $1 is profit that does not depend on being
// right about anything. That is why it goes first, and why the sample-size gate
// exempts it: there is nothing to be statistically confident about.
//
// `src/arbitrage-scanner.ts` already finds these. It cannot execute them, because
// it answers a different question than an executor needs:
//
//   1. GROSS, TOP-OF-BOOK EDGE. The scanner reports `1 - (askYes + askNo)` from
//      the best level, then separately reports how many pairs exist further down
//      the ladder. Those two numbers do not describe the same trade. Taking 5,000
//      pairs means paying the AVERAGE pair cost across everything you swept,
//      which is strictly worse than the top. Sizing off the top-of-book edge is
//      how a "2c edge" turns into a loss at size.
//
//   2. THE WRONG STOPPING RULE. The scanner walks while `pairCost < 1`. With any
//      taker fee at all the last pairs taken under that rule lose money. The
//      marginal pair is worth taking only while `pairCost * (1 + feeRate) < 1`.
//
//   3. NO LEG RISK. "Risk-free" is true of the POSITION, not of the ACT of
//      getting into it. If the YES leg fills and the NO leg does not, you are
//      holding a naked directional bet you never wanted. Both legs go out
//      fill-or-kill, and if leg two fails after leg one filled, the position is
//      unwound immediately rather than held and hoped over. `unwindLossUsd` is
//      what that unwind costs, and it is reported up front — the number a
//      dashboard showing "risk-free arbitrage" owes the reader.
//
// Pure and synchronous. It plans and prices; `src/risk/executor.ts` is the only
// thing that sends an order, and it must clear `evaluateGates` first.

import type { GateContext } from '../risk/gates'
import type { OrderBook, PriceLevel } from '../types'

function envNum(key: string, fallback: number): number {
  const raw = process.env[key]
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

const EPS = 1e-9

export interface ArbCosts {
  /**
   * Taker fee in basis points, applied via Polymarket's documented shape:
   * proportional to `min(price, 1 - price)`, so fees shrink toward the extremes.
   *
   * Defaults to 0 because the live rate must be read from the venue rather than
   * assumed — but see `safetyMarginCents`, which is what actually protects a plan
   * from a fee schedule this code does not know about.
   */
  takerFeeBps: number
  /** Gas per order, USD. Two orders per pair-capture, plus the redeem. */
  gasUsdPerOrder: number
  /** Gas to redeem or merge the complete set, USD. */
  redeemGasUsd: number
  /**
   * Cents per pair withheld from the edge before calling a plan viable.
   *
   * This covers what the arithmetic cannot see: an unverified fee schedule, a
   * level that vanishes between the snapshot and the order, and rounding at the
   * venue. Real capital should err toward leaving money on the table.
   */
  safetyMarginCents: number
}

export const DEFAULT_ARB_COSTS: ArbCosts = {
  takerFeeBps: envNum('ARB_TAKER_FEE_BPS', 0),
  gasUsdPerOrder: envNum('ARB_GAS_USD_PER_ORDER', 0.02),
  redeemGasUsd: envNum('ARB_REDEEM_GAS_USD', 0.03),
  safetyMarginCents: envNum('ARB_SAFETY_MARGIN_CENTS', 1.0),
}

export const ARB_LIMITS = {
  /** Capital the planner may deploy into one opportunity, USD. */
  maxCapitalUsd: envNum('ARB_MAX_CAPITAL_USD', 25),
  /** Net profit below this is not worth two transactions, USD. */
  minNetProfitUsd: envNum('ARB_MIN_NET_PROFIT_USD', 0.25),
  /**
   * Refuse a plan whose leg-risk unwind loss exceeds this multiple of its net
   * profit. Capturing 30c with $40 at risk if one leg hangs is a bad trade even
   * though the arithmetic says "risk-free".
   */
  maxUnwindLossRatio: envNum('ARB_MAX_UNWIND_RATIO', 3),
} as const

export interface ArbPlanLeg {
  tokenId: string
  outcome: string
  /** Shares to buy. Equal across legs by construction — that is what makes a set. */
  shares: number
  /** Worst price walked to. Post the order here, FOK, so cost cannot exceed plan. */
  limitPrice: number
  /** Volume-weighted average price actually expected. */
  vwap: number
  /** Best bid available to unwind into if the other leg fails. */
  unwindBid: number
}

export interface ArbPlan {
  conditionId: string
  yes: ArbPlanLeg
  no: ArbPlanLeg
  /** Pairs (shares of each leg) the plan buys. */
  pairs: number
  /** Average cost of a pair across the whole swept size — NOT the top of book. */
  avgPairCost: number
  /** Top-of-book pair cost, for comparison with the scanner's headline number. */
  bestPairCost: number
  capitalUsd: number
  /** `pairs - capital`, before fees and gas. */
  grossProfitUsd: number
  feesUsd: number
  gasUsd: number
  /** Withheld margin covering unverified fees and vanishing levels. */
  safetyUsd: number
  /** What is actually left. This is the only profit number worth acting on. */
  netProfitUsd: number
  /** Net edge per pair, in cents. Feeds the tradeability gate. */
  netEdgeCents: number
  /** Loss if one leg fills and the other does not, and the filled leg is unwound. */
  unwindLossUsd: number
  viable: boolean
  reason: string
  computedAt: number
}

function sortedAsks(book: OrderBook): PriceLevel[] {
  return [...(book.asks ?? [])]
    .filter((l) => l.size > EPS && l.price > 0 && l.price < 1)
    .sort((a, b) => a.price - b.price)
}

function bestBid(book: OrderBook): number {
  const bids = [...(book.bids ?? [])].filter((l) => l.size > EPS && l.price > 0).sort((a, b) => b.price - a.price)
  return bids[0]?.price ?? 0
}

/**
 * Polymarket's fee shape: proportional to `min(price, 1 - price)`, so a pair
 * bought at 0.02/0.97 is charged far less than one bought at 0.50/0.49.
 *
 * With `takerFeeBps` at 0 this returns 0 and `safetyMarginCents` carries the
 * whole burden of fee uncertainty. Set the real rate once it is read off a live
 * order response.
 */
export function takerFeeUsd(price: number, shares: number, feeBps: number): number {
  if (feeBps <= 0 || shares <= 0) return 0
  return (feeBps / 10_000) * Math.min(price, 1 - price) * shares
}

/**
 * Size and price a complete-set arbitrage.
 *
 * Walks both ask ladders together, taking pairs while the MARGINAL pair is still
 * profitable after fees and while capital remains. Returns a plan whose
 * `netProfitUsd` accounts for every cost, and whose `viable` flag is the answer
 * to "should this be sent".
 */
export function planArbitrage(
  conditionId: string,
  yesBook: OrderBook,
  noBook: OrderBook,
  opts: {
    outcomes?: [string, string]
    maxCapitalUsd?: number
    costs?: ArbCosts
    minNetProfitUsd?: number
    now?: number
  } = {},
): ArbPlan | null {
  const costs = opts.costs ?? DEFAULT_ARB_COSTS
  const maxCapitalUsd = opts.maxCapitalUsd ?? ARB_LIMITS.maxCapitalUsd
  const minNetProfitUsd = opts.minNetProfitUsd ?? ARB_LIMITS.minNetProfitUsd
  const now = opts.now ?? Date.now()
  const [yesName, noName] = opts.outcomes ?? ['Yes', 'No']

  const asksY = sortedAsks(yesBook)
  const asksN = sortedAsks(noBook)
  if (asksY.length === 0 || asksN.length === 0) return null

  const bestPairCost = asksY[0].price + asksN[0].price
  const feeRate = costs.takerFeeBps / 10_000
  // A marginal pair returns exactly $1 and costs pairCost plus fee on each leg.
  // Fees are charged on min(p, 1-p), so the worst case is bounded by the pair cost
  // itself; using it directly keeps the stopping rule conservative.
  const maxPairCost = 1 / (1 + feeRate)
  if (bestPairCost >= maxPairCost) return null

  let iY = 0
  let iN = 0
  let remY = asksY[0].size
  let remN = asksN[0].size
  let pairs = 0
  let capitalUsd = 0
  let feesUsd = 0
  let costY = 0
  let costN = 0
  let lastY = asksY[0].price
  let lastN = asksN[0].price

  while (iY < asksY.length && iN < asksN.length) {
    const py = asksY[iY].price
    const pn = asksN[iN].price
    const pairCost = py + pn

    // Stop at the first pair that is not profitable net of fees, rather than at
    // the first pair costing $1.
    if (pairCost >= maxPairCost) break

    // Respect the capital cap, taking a partial slice of this level if needed.
    const capitalLeft = maxCapitalUsd - capitalUsd
    if (capitalLeft <= EPS) break
    const affordable = capitalLeft / pairCost
    const size = Math.min(remY, remN, affordable)
    if (size <= EPS) break

    pairs += size
    capitalUsd += size * pairCost
    costY += size * py
    costN += size * pn
    feesUsd += takerFeeUsd(py, size, costs.takerFeeBps) + takerFeeUsd(pn, size, costs.takerFeeBps)
    lastY = py
    lastN = pn

    remY -= size
    remN -= size
    if (remY <= EPS) {
      iY += 1
      if (iY < asksY.length) remY = asksY[iY].size
    }
    if (remN <= EPS) {
      iN += 1
      if (iN < asksN.length) remN = asksN[iN].size
    }
  }

  if (pairs <= EPS) return null

  const avgPairCost = capitalUsd / pairs
  const vwapY = costY / pairs
  const vwapN = costN / pairs
  // Each pair redeems for exactly $1.
  const grossProfitUsd = pairs - capitalUsd
  const gasUsd = 2 * costs.gasUsdPerOrder + costs.redeemGasUsd
  const safetyUsd = (costs.safetyMarginCents / 100) * pairs
  const netProfitUsd = grossProfitUsd - feesUsd - gasUsd - safetyUsd
  const netEdgeCents = (netProfitUsd / pairs) * 100

  // Leg risk: if one leg fills at its limit and the other is killed, unwinding
  // the filled leg means selling into that side's best bid.
  const unwindY = pairs * Math.max(0, lastY - bestBid(yesBook))
  const unwindN = pairs * Math.max(0, lastN - bestBid(noBook))
  const unwindLossUsd = Math.max(unwindY, unwindN)

  const reasons: string[] = []
  if (netProfitUsd < minNetProfitUsd) {
    reasons.push(
      `net $${netProfitUsd.toFixed(2)} below the $${minNetProfitUsd.toFixed(2)} floor ` +
      `(gross $${grossProfitUsd.toFixed(2)} less $${feesUsd.toFixed(2)} fees, ` +
      `$${gasUsd.toFixed(2)} gas, $${safetyUsd.toFixed(2)} safety margin)`,
    )
  }
  if (netProfitUsd > 0 && unwindLossUsd > netProfitUsd * ARB_LIMITS.maxUnwindLossRatio) {
    reasons.push(
      `leg risk too high: a hung leg costs $${unwindLossUsd.toFixed(2)} to unwind against ` +
      `$${netProfitUsd.toFixed(2)} of net profit (max ${ARB_LIMITS.maxUnwindLossRatio}x)`,
    )
  }

  const viable = reasons.length === 0
  return {
    conditionId,
    yes: {
      tokenId: yesBook.tokenId, outcome: yesName, shares: pairs,
      limitPrice: lastY, vwap: vwapY, unwindBid: bestBid(yesBook),
    },
    no: {
      tokenId: noBook.tokenId, outcome: noName, shares: pairs,
      limitPrice: lastN, vwap: vwapN, unwindBid: bestBid(noBook),
    },
    pairs,
    avgPairCost,
    bestPairCost,
    capitalUsd,
    grossProfitUsd,
    feesUsd,
    gasUsd,
    safetyUsd,
    netProfitUsd,
    netEdgeCents,
    unwindLossUsd,
    viable,
    reason: viable
      ? `${pairs.toFixed(0)} pairs at avg $${avgPairCost.toFixed(4)} ` +
        `(top of book $${bestPairCost.toFixed(4)}) — net $${netProfitUsd.toFixed(2)} on ` +
        `$${capitalUsd.toFixed(2)} deployed`
      : reasons.join('; '),
    computedAt: now,
  }
}

/**
 * Translate a plan into the context the risk gates evaluate.
 *
 * The cost term is fees plus gas plus the safety margin expressed as cents per
 * pair, so `gateTradeability` checks that overhead against the arbitrage edge —
 * the same comparison it makes for a directional trade, in the same units.
 */
export function toGateContext(plan: ArbPlan, bookAgeMs: number): GateContext {
  const overheadCents = ((plan.feesUsd + plan.gasUsd + plan.safetyUsd) / plan.pairs) * 100
  const grossEdgeCents = (plan.grossProfitUsd / plan.pairs) * 100
  return {
    tokenId: plan.yes.tokenId,
    engine: 'arb',
    intendedUsd: plan.capitalUsd,
    expectedEdgeCents: grossEdgeCents,
    roundTripCostCents: overheadCents,
    tradeCount: 0,
    windowNotionalUsd: 0,
    snapshotCount: 0,
    bookAgeMs,
  }
}
