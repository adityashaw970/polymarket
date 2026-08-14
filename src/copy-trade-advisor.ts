// ============================================================================
// COPY-TRADE ADVISOR — TURNS A SIGNAL INTO A MANUAL EXECUTION PLAN
// ============================================================================
// Given a flagged live signal (and, when available, the current order book),
// this produces a self-contained plan the USER places by hand: which side,
// the worst price worth paying, how much to stake (fractional-Kelly off a
// modelled edge), a take-profit and a stop, and a plain-language rationale
// including liquidity caveats.
//
// It NEVER submits an order. It is decision support with hard risk limits.
//
// Edge model (deliberately explicit so the number is auditable):
//   positionPrice  = the cost to enter the copied direction
//                    (BUY -> p, SELL/against -> 1 - p)
//   edgeBump       = (insiderScore/100) * MAX_EDGE, plus a small coordination
//                    kicker — how underpriced we think the copied side is
//   trueProb       = min(cap, positionPrice + edgeBump)
//   edge           = trueProb - positionPrice
//   fullKelly      = edge / (1 - positionPrice)
//   stake          = fullKelly * KELLY_FRACTION * bankroll, capped
// Fractional Kelly + a hard MAX_STAKE keep a single bad model call survivable.

import { COPY_TRADE_DEFAULTS, PAPER_TRADE_DEFAULTS } from './constants'
import { CopyTradeGuidance, LiveInsiderSignal, OrderBook } from './types'

const MAX_EDGE = 0.12 // a maxed-out (score 100) signal implies the side is ~12c underpriced
const TRUE_PROB_CAP = 0.97 // never model a copied side as more than 97% likely

function clamp01(v: number): number {
  if (Number.isNaN(v)) return 0
  return Math.max(0, Math.min(1, v))
}

function clampPrice(p: number): number {
  return Math.max(0.01, Math.min(0.99, p))
}

/**
 * Fraction of price slippage incurred filling `stakeUsd` by walking `levels`
 * from best outward. Returns a fraction (0.02 = 2%), or 0 when there's no book.
 * For a BUY we pass asks (ascending); for a SELL we pass bids (descending).
 */
function estimateSlippage(
  levels: { price: number; size: number }[] | undefined,
  stakeUsd: number,
  isBuy: boolean
): number {
  if (!levels || levels.length === 0 || stakeUsd <= 0) return 0
  const best = levels[0].price
  if (best <= 0) return 0
  let remaining = stakeUsd
  let shares = 0
  let cost = 0
  for (const level of levels) {
    if (remaining <= 0) break
    const levelValue = level.size * level.price
    if (levelValue >= remaining) {
      shares += remaining / level.price
      cost += remaining
      remaining = 0
    } else {
      shares += level.size
      cost += levelValue
      remaining -= levelValue
    }
  }
  if (shares === 0) return 0
  const avgFill = cost / shares
  const slip = isBuy ? (avgFill - best) / best : (best - avgFill) / best
  return Math.max(0, slip)
}

export interface AdviseInput {
  signal: LiveInsiderSignal
  book?: OrderBook | null // order book for the signal's outcome token (YES side), if fetched
  bankroll?: number // bankroll to size against (defaults to the paper bankroll)
}

export function buildCopyTradeGuidance(input: AdviseInput): CopyTradeGuidance {
  const { signal, book } = input
  const bankroll = input.bankroll ?? PAPER_TRADE_DEFAULTS.STARTING_BANKROLL

  const p = clampPrice(signal.price)
  const isBuy = signal.side === 'BUY'
  // Cost to enter the same directional bet the insider made.
  const positionPrice = isBuy ? p : 1 - p

  // ---- Edge estimate -------------------------------------------------------
  const rawBump = (signal.insiderScore / 100) * MAX_EDGE
  const coord = signal.coordination
  const coordKicker = coord ? clamp01(coord.freshWallets / 5) * 0.03 : 0
  const trueProb = Math.min(TRUE_PROB_CAP, positionPrice + rawBump + coordKicker)
  const edge = Math.max(0, trueProb - positionPrice)

  // ---- Fractional-Kelly stake ---------------------------------------------
  const room = Math.max(0.02, 1 - positionPrice)
  const fullKelly = edge / room
  let suggestedStakeUsd = Math.max(
    0,
    Math.min(PAPER_TRADE_DEFAULTS.MAX_STAKE_USD, fullKelly * COPY_TRADE_DEFAULTS.KELLY_FRACTION * bankroll)
  )
  suggestedStakeUsd = Math.round(suggestedStakeUsd)

  // ---- Price guard rails (expressed in the outcome's own price) ------------
  const maxEntryPrice = isBuy
    ? clampPrice(p + COPY_TRADE_DEFAULTS.MAX_CHASE)
    : clampPrice(p - COPY_TRADE_DEFAULTS.MAX_CHASE)
  const takeProfitPrice = isBuy
    ? clampPrice(p + COPY_TRADE_DEFAULTS.TAKE_PROFIT_DELTA)
    : clampPrice(p - COPY_TRADE_DEFAULTS.TAKE_PROFIT_DELTA)
  const stopPrice = isBuy
    ? clampPrice(p - COPY_TRADE_DEFAULTS.STOP_DELTA)
    : clampPrice(p + COPY_TRADE_DEFAULTS.STOP_DELTA)

  // ---- Liquidity / slippage check -----------------------------------------
  // For a BUY we'd lift asks; for a SELL we'd hit bids.
  const slippage = book
    ? estimateSlippage(isBuy ? book.asks : book.bids, suggestedStakeUsd || 100, isBuy)
    : 0

  // ---- Confidence & action -------------------------------------------------
  let confidence = clamp01(signal.insiderScore / 100) * 100
  const rationale: string[] = []

  rationale.push(
    `Insider score ${signal.insiderScore.toFixed(0)}/100 implies the ${signal.side === 'BUY' ? 'YES' : 'NO'} side of "${signal.outcome}" is ~${(edge * 100).toFixed(1)}¢ underpriced.`
  )
  if (coord && coord.distinctWallets >= 3) {
    rationale.push(
      `${coord.distinctWallets} wallets (${coord.freshWallets} fresh) hit this outcome within ${Math.round(coord.windowMs / 60000)}m — cluster reinforces the read.`
    )
  }

  let action: CopyTradeGuidance['action']

  if (positionPrice < COPY_TRADE_DEFAULTS.MIN_ENTRY_PRICE) {
    action = 'AVOID'
    rationale.push(`Entry at ${(positionPrice * 100).toFixed(0)}¢ is a longshot — skip; the edge model is unreliable at the extremes.`)
  } else if (positionPrice > COPY_TRADE_DEFAULTS.MAX_ENTRY_PRICE) {
    action = 'AVOID'
    rationale.push(`Entry at ${(positionPrice * 100).toFixed(0)}¢ leaves too little upside for the risk — skip.`)
  } else if (edge <= 0 || suggestedStakeUsd <= 0) {
    action = 'WATCH'
    rationale.push('Modelled edge is negligible after costs — watch, don’t commit.')
  } else if (confidence < COPY_TRADE_DEFAULTS.MIN_CONFIDENCE_TO_COPY) {
    action = 'WATCH'
    rationale.push(`Confidence ${confidence.toFixed(0)} is below the ${COPY_TRADE_DEFAULTS.MIN_CONFIDENCE_TO_COPY} copy bar — watch for confirmation.`)
  } else {
    action = 'COPY'
    rationale.push(
      `Plan: ${signal.side} ${signal.outcome} up to ${(maxEntryPrice * 100).toFixed(0)}¢, stake ~$${suggestedStakeUsd}, take profit ${(takeProfitPrice * 100).toFixed(0)}¢, stop ${(stopPrice * 100).toFixed(0)}¢.`
    )
  }

  // Liquidity downgrade: if copying our own stake would slip too much, back off.
  if (book && slippage > COPY_TRADE_DEFAULTS.MAX_SLIPPAGE_TOLERANCE) {
    confidence = Math.max(0, confidence - 20)
    rationale.push(
      `Thin book: filling ~$${suggestedStakeUsd || 100} would slip ${(slippage * 100).toFixed(1)}% — size down or wait for depth.`
    )
    if (action === 'COPY') action = 'WATCH'
  } else if (book) {
    rationale.push(`Book depth OK: ~$${suggestedStakeUsd || 100} fills within ${(slippage * 100).toFixed(1)}% slippage.`)
  } else {
    rationale.push('No live order book checked — verify depth before sizing in.')
  }

  return {
    action,
    side: signal.side,
    outcome: signal.outcome,
    entryPrice: p,
    maxEntryPrice,
    suggestedStakeUsd,
    takeProfitPrice,
    stopPrice,
    estimatedEdge: Math.round(edge * 1000) / 1000,
    confidence: Math.round(confidence),
    rationale,
  }
}
