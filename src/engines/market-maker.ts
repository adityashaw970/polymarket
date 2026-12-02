// ============================================================================
// MARKET MAKER & GREEN-BOOK HEDGER — PROFIT ON BOTH SIDES OF THE CURVE
// ============================================================================
// Two structural engines that make money regardless of which way the market
// resolves:
//
//   1. INVENTORY-SKEWED MARKET MAKER (`computeMakerQuotes`)
//      Quotes two-sided passive limit orders around fair value, aligned to the
//      venue's dynamic tick grid (0.01 or 0.001). Captures bid-ask spread with
//      0% maker fee, earns Maker Rebates + Liquidity Rewards, and guards against
//      adverse selection (OFI/spoofing/oracle jumps) by pulling the exposed side.
//
//   2. GREEN-BOOK CURVE HEDGER (`evaluateGreenBookHedge`)
//      When an open directional position moves into profit along the probability
//      curve, locks in guaranteed positive P&L regardless of final outcome by
//      comparing direct exit (`SELL_EXISTING`) vs complementary lock-in
//      (`BUY_OPPOSITE`, forming a guaranteed $1 complete set).
//
// Pure and deterministic. Zero I/O.

import { takerFeeUsd, type FeeSchedule } from '../edge/basket'
import type { MarkoutSummary } from './markouts'
import type { MicrostructureReading } from './orderbook-microstructure'
import type { TruthEstimate } from './truth-engine'

/**
 * Queue-position fill probability model:
 *   `P(fill | queueAhead Q, arrival rate λ, cancel rate μ, horizon T) = 1 - exp(-(λ + μ) * T / Q)`
 */
export function estimateQueueFillProbability(
  queueAheadUsd: number,
  arrivalRateUsdPerSec: number,
  cancelRatePerSec: number,
  horizonSec = 60,
): number {
  const q = Math.max(1, Number.isFinite(queueAheadUsd) ? queueAheadUsd : 1)
  const flow = Math.max(0, Number.isFinite(arrivalRateUsdPerSec) ? arrivalRateUsdPerSec : 0)
  const cancel = Math.max(0, Number.isFinite(cancelRatePerSec) ? cancelRatePerSec : 0)
  const t = Math.max(1, Number.isFinite(horizonSec) ? horizonSec : 60)
  const p = 1 - Math.exp(-((flow + cancel) * t) / q)
  return Math.max(0, Math.min(0.99, p))
}

export interface MakerEvBreakdown {
  fillProbBid: number
  fillProbAsk: number
  expectedSpreadCaptureCents: number
  expectedAdverseSelectionCents: number
  expectedRewardCents: number
  netMakerEvCents: number
  positiveEv: boolean
}

export interface MakerQuoteInput {
  tokenId: string
  /** Current best estimate of true probability (from FairValue + external oracle). */
  fairValue: number
  /** Current venue best bid/ask on the book. */
  bestBid: number
  bestAsk: number
  /** Dynamic tick size (`0.01` normally, `0.001` at >0.96 / <0.04). */
  tickSize?: number
  /** Signed inventory in shares (+ = long, - = short). */
  inventoryShares?: number
  /** Maximum inventory before quoting stops on the accumulating side. */
  maxInventoryShares?: number
  /** Base quote size in USD per side. */
  quoteUsd?: number
  /** Minimum half-spread in cents to quote when market is calm (default 1.0c). */
  minHalfSpreadCents?: number
  /** Optional Polymarket Liquidity Rewards max spread (price units, e.g. 0.03). */
  rewardMaxSpread?: number | null
  /** Optional live microstructure reading for toxic-flow / spoof protection. */
  microstructure?: MicrostructureReading | null
  /** Optional external oracle probability; if it diverges sharply, skew/pull. */
  externalProb?: number | null
  /** Single-truth Kalman estimate from TruthEngine (takes anchor precedence over raw fairValue). */
  truthEstimate?: TruthEstimate | null
  /** Empirical markout toxicity summary supplying adverse selection reserve AS_h. */
  markoutSummary?: MarkoutSummary | null
  /** Estimated USD depth sitting ahead of our passive bid quote. */
  queueAheadBidUsd?: number
  /** Estimated USD depth sitting ahead of our passive ask quote. */
  queueAheadAskUsd?: number
  /** Recent tape USD volume arrival rate (USD/sec) hitting passive quotes. */
  orderFlowRateUsdPerSec?: number
  /** Estimated queue cancel/churn rate ahead of us (USD/sec). */
  cancelRatePerSec?: number
  /** Optional estimated daily LP reward share accrued if inside `rewardMaxSpread` (USD/day). */
  expectedRewardDailyUsd?: number
  /** Expected quote resting horizon in seconds (default 60s). */
  horizonSec?: number
  /** Sudden sibling-market jump in cents triggering preemptive dual-side quote pull. */
  siblingJumpCents?: number
}

export interface MakerQuotePlan {
  tokenId: string
  bidEnabled: boolean
  askEnabled: boolean
  bidPrice: number | null
  askPrice: number | null
  bidShares: number
  askShares: number
  reservationPrice: number
  quotedSpreadCents: number
  qualifiesForRewards: boolean
  pulledByRegime: boolean
  makerEv: MakerEvBreakdown
  reason: string
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

export function roundDownToTick(price: number, tickSize: number): number {
  const tick = tickSize > 0 ? tickSize : 0.01
  const inv = Math.round(1 / tick)
  return Math.floor(price * inv + 1e-9) / inv
}

export function roundUpToTick(price: number, tickSize: number): number {
  const tick = tickSize > 0 ? tickSize : 0.01
  const inv = Math.round(1 / tick)
  return Math.ceil(price * inv - 1e-9) / inv
}

/**
 * Compute inventory-skewed, adverse-selection-guarded two-sided maker quotes.
 */
export function computeMakerQuotes(input: MakerQuoteInput): MakerQuotePlan {
  const tick = input.tickSize && input.tickSize > 0 ? input.tickSize : 0.01
  const maxInv = Math.max(1, input.maxInventoryShares ?? 100)
  const inv = input.inventoryShares ?? 0
  const invRatio = clamp(inv / maxInv, -1, 1)
  const quoteUsd = Math.max(1, input.quoteUsd ?? 10)
  const minHalf = (input.minHalfSpreadCents ?? 1.0) / 100

  // Anchor to TruthEngine fair when provided, else blend fairValue with external oracle
  const baseFair = input.truthEstimate ? input.truthEstimate.fair : input.fairValue
  const anchor =
    !input.truthEstimate && input.externalProb != null
      ? clamp(0.65 * input.externalProb + 0.35 * baseFair, tick, 1 - tick)
      : clamp(baseFair, tick, 1 - tick)

  const micro = input.microstructure
  const pressure = micro?.netPressure ?? 0
  const adverseCents = Math.max(0, input.markoutSummary?.adverseSelectionCents ?? 0)
  const truthUncertaintyCents = Math.max(0, input.truthEstimate?.sigmaCents ?? 0)

  // Half-spread expands when toxic flow, adverse selection, or Truth uncertainty spikes
  const toxicityExtra = Math.abs(pressure) * 0.015 + adverseCents / 100 + (0.5 * truthUncertaintyCents) / 100
  let halfSpread = Math.max(minHalf, Math.max(0, input.bestAsk - input.bestBid) * 0.45) + toxicityExtra
  if (input.rewardMaxSpread && input.rewardMaxSpread > tick * 2) {
    // Stay strictly inside reward max spread if calm and adverse selection isn't extreme
    if ((!micro || micro.safeToMake) && adverseCents < 1.0) {
      halfSpread = Math.min(halfSpread, input.rewardMaxSpread * 0.45)
    }
  }

  // Avellaneda-Stoikov inventory skew + microstructure lean
  const invSkew = invRatio * halfSpread * 0.8
  const microLean = pressure * halfSpread * 0.35
  const reservationPrice = clamp(anchor - invSkew + microLean, tick * 2, 1 - tick * 2)

  let rawBid = reservationPrice - halfSpread
  let rawAsk = reservationPrice + halfSpread

  // Never cross the opposite top-of-book unintentionally (stay passive maker!)
  if (input.bestAsk > 0 && input.bestAsk < 1) {
    rawBid = Math.min(rawBid, input.bestAsk - tick)
  }
  if (input.bestBid > 0 && input.bestBid < 1) {
    rawAsk = Math.max(rawAsk, input.bestBid + tick)
  }

  let bidPrice = clamp(roundDownToTick(rawBid, tick), tick, 1 - tick * 2)
  let askPrice = clamp(roundUpToTick(rawAsk, tick), tick * 2, 1 - tick)
  if (bidPrice >= askPrice) {
    bidPrice = clamp(roundDownToTick(reservationPrice - tick, tick), tick, 1 - tick * 2)
    askPrice = clamp(roundUpToTick(bidPrice + tick * 2, tick), tick * 2, 1 - tick)
  }

  // After tick rounding, ensure calm reward-eligible quotes actually fit inside rewardMaxSpread
  if (
    input.rewardMaxSpread &&
    input.rewardMaxSpread >= tick * 2 - 1e-9 &&
    (!micro || micro.safeToMake)
  ) {
    while (askPrice - bidPrice > input.rewardMaxSpread + 1e-9 && askPrice - bidPrice > tick * 2 + 1e-9) {
      const distBid = reservationPrice - bidPrice
      const distAsk = askPrice - reservationPrice
      if (distAsk >= distBid && askPrice - tick > bidPrice) {
        askPrice = roundDownToTick(askPrice - tick, tick)
      } else if (bidPrice + tick < askPrice) {
        bidPrice = roundUpToTick(bidPrice + tick, tick)
      } else {
        break
      }
    }
  }

  // Adverse-selection & inventory-cap side guards
  let bidEnabled = inv < maxInv * 0.95
  let askEnabled = inv > -maxInv * 0.95
  const notes: string[] = []

  if (micro) {
    if (micro.bidSpoofScore >= 0.45) {
      bidEnabled = false
      notes.push('bid pulled (bid spoof detected)')
    }
    if (micro.askSpoofScore >= 0.45) {
      askEnabled = false
      notes.push('ask pulled (ask spoof detected)')
    }
    if (micro.buyOrderDetected) {
      // Strong aggressive buy wave: don't get picked off on our ask!
      askEnabled = false
      notes.push('ask pulled (buy wave)')
    }
    if (micro.sellOrderDetected) {
      // Strong aggressive sell wave: don't catch a falling knife on our bid!
      bidEnabled = false
      notes.push('bid pulled (sell wave)')
    }
  }

  if (input.externalProb != null) {
    const extDiv = input.externalProb - anchor
    if (extDiv > 0.03) {
      askEnabled = false
      notes.push('ask pulled (oracle higher)')
    } else if (extDiv < -0.03) {
      bidEnabled = false
      notes.push('bid pulled (oracle lower)')
    }
  }

  let pulledByRegime = false
  if (input.truthEstimate && !input.truthEstimate.allowPassiveQuoting) {
    bidEnabled = false
    askEnabled = false
    pulledByRegime = true
    notes.push(`pulled by regime (${input.truthEstimate.regime})`)
  }
  if (input.markoutSummary?.regime === 'TOXIC_TAKER_ONLY') {
    bidEnabled = false
    askEnabled = false
    pulledByRegime = true
    notes.push(`pulled (toxic markouts ${input.markoutSummary.adverseSelectionCents.toFixed(1)}¢)`)
  }
  if (Math.abs(input.siblingJumpCents ?? 0) >= 2.5) {
    bidEnabled = false
    askEnabled = false
    pulledByRegime = true
    notes.push(`pulled (sibling jump ${(input.siblingJumpCents ?? 0).toFixed(1)}¢)`)
  }

  const horizonSec = Math.max(5, input.horizonSec ?? 60)
  const flowRate = Math.max(0, input.orderFlowRateUsdPerSec ?? 2.5)
  const cancelRate = Math.max(0, input.cancelRatePerSec ?? 0.5)
  const fillProbBid = bidEnabled
    ? estimateQueueFillProbability(input.queueAheadBidUsd ?? 100, flowRate, cancelRate, horizonSec)
    : 0
  const fillProbAsk = askEnabled
    ? estimateQueueFillProbability(input.queueAheadAskUsd ?? 100, flowRate, cancelRate, horizonSec)
    : 0

  const bidShares = bidEnabled ? quoteUsd / bidPrice : 0
  const askShares = askEnabled ? quoteUsd / askPrice : 0
  const quotedSpread = askPrice - bidPrice
  const qualifiesForRewards = Boolean(
    bidEnabled &&
    askEnabled &&
    input.rewardMaxSpread != null &&
    quotedSpread <= input.rewardMaxSpread + 1e-9,
  )

  const avgFillProb =
    bidEnabled && askEnabled
      ? 0.5 * (fillProbBid + fillProbAsk)
      : bidEnabled
        ? fillProbBid
        : askEnabled
          ? fillProbAsk
          : 0
  const expectedSpreadCaptureCents = avgFillProb * (quotedSpread * 50)
  const expectedAdverseSelectionCents = avgFillProb * adverseCents
  const expectedRewardCents = qualifiesForRewards
    ? ((input.expectedRewardDailyUsd ?? 0) * (horizonSec / 86_400) / Math.max(1, quoteUsd)) * 100
    : 0
  const netMakerEvCents =
    expectedSpreadCaptureCents + expectedRewardCents - expectedAdverseSelectionCents

  return {
    tokenId: input.tokenId,
    bidEnabled,
    askEnabled,
    bidPrice: bidEnabled ? bidPrice : null,
    askPrice: askEnabled ? askPrice : null,
    bidShares,
    askShares,
    reservationPrice,
    quotedSpreadCents: quotedSpread * 100,
    qualifiesForRewards,
    pulledByRegime,
    makerEv: {
      fillProbBid: Number(fillProbBid.toFixed(3)),
      fillProbAsk: Number(fillProbAsk.toFixed(3)),
      expectedSpreadCaptureCents: Number(expectedSpreadCaptureCents.toFixed(3)),
      expectedAdverseSelectionCents: Number(expectedAdverseSelectionCents.toFixed(3)),
      expectedRewardCents: Number(expectedRewardCents.toFixed(3)),
      netMakerEvCents: Number(netMakerEvCents.toFixed(3)),
      positiveEv: netMakerEvCents > 0,
    },
    reason: notes.length > 0 ? notes.join('; ') : `two-sided passive quote (${(quotedSpread * 100).toFixed(1)}c spread)`,
  }
}

// ---------------------------------------------------------------------------
// Green-Book Curve Hedger
// ---------------------------------------------------------------------------

export interface GreenBookInput {
  tokenId: string
  oppositeTokenId?: string
  /** Shares currently held on the long side. */
  shares: number
  /** Average entry price paid per share (0..1). */
  entryPrice: number
  /** Current best bid to sell our existing shares directly. */
  currentBestBid: number
  /** Optional current best ask on the complementary outcome to form a $1 set. */
  oppositeBestAsk?: number | null
  /** Taker fee schedule on exit/hedge orders (null = 0 fee). */
  fee?: FeeSchedule | null
  /** Minimum guaranteed locked profit (USD) required to trigger a green-book hedge. */
  minLockedProfitUsd?: number
  /** Minimum ROI on entry cost required (e.g. 0.05 = 5%). */
  minRoiPct?: number
}

export interface GreenBookDecision {
  shouldHedge: boolean
  action: 'SELL_EXISTING' | 'BUY_OPPOSITE' | 'HOLD'
  hedgeTokenId: string | null
  hedgePrice: number | null
  hedgeShares: number
  lockedProfitUsd: number
  roiPct: number
  reason: string
}

/**
 * Evaluate whether an open position can lock in guaranteed risk-free profit
 * regardless of where the probability curve settles.
 */
export function evaluateGreenBookHedge(input: GreenBookInput): GreenBookDecision {
  const shares = input.shares
  const entry = input.entryPrice
  const entryCost = shares * entry
  const minProfit = input.minLockedProfitUsd ?? 0.05
  const minRoi = input.minRoiPct ?? 5

  if (!(shares > 0) || !(entry > 0) || entry >= 1) {
    return {
      shouldHedge: false,
      action: 'HOLD',
      hedgeTokenId: null,
      hedgePrice: null,
      hedgeShares: 0,
      lockedProfitUsd: 0,
      roiPct: 0,
      reason: 'invalid position parameters',
    }
  }

  // Path A: Sell existing shares directly into bestBid
  let directProfit = -Infinity
  if (input.currentBestBid > 0 && input.currentBestBid < 1) {
    const exitFee = takerFeeUsd(input.currentBestBid, shares, input.fee ?? null)
    directProfit = shares * (input.currentBestBid - entry) - exitFee
  }

  // Path B: Buy equal shares of opposite outcome at oppositeBestAsk -> $1 redemption
  let oppositeProfit = -Infinity
  if (input.oppositeTokenId && input.oppositeBestAsk != null && input.oppositeBestAsk > 0 && input.oppositeBestAsk < 1) {
    const oppFee = takerFeeUsd(input.oppositeBestAsk, shares, input.fee ?? null)
    oppositeProfit = shares * (1 - entry - input.oppositeBestAsk) - oppFee
  }

  const bestIsDirect = directProfit >= oppositeProfit
  const bestProfit = Math.max(directProfit, oppositeProfit)
  const roiPct = entryCost > 0 ? (bestProfit / entryCost) * 100 : 0

  if (!Number.isFinite(bestProfit) || bestProfit < minProfit || roiPct < minRoi) {
    return {
      shouldHedge: false,
      action: 'HOLD',
      hedgeTokenId: null,
      hedgePrice: null,
      hedgeShares: 0,
      lockedProfitUsd: Number.isFinite(bestProfit) ? bestProfit : 0,
      roiPct: Number.isFinite(roiPct) ? roiPct : 0,
      reason: Number.isFinite(bestProfit)
        ? `locked profit $${bestProfit.toFixed(3)} (${roiPct.toFixed(1)}% ROI) below floor`
        : 'no exit liquidity available',
    }
  }

  if (bestIsDirect) {
    return {
      shouldHedge: true,
      action: 'SELL_EXISTING',
      hedgeTokenId: input.tokenId,
      hedgePrice: input.currentBestBid,
      hedgeShares: shares,
      lockedProfitUsd: bestProfit,
      roiPct,
      reason: `green-book SELL ${shares.toFixed(2)} @${input.currentBestBid.toFixed(3)} locks $${bestProfit.toFixed(3)} (+${roiPct.toFixed(1)}%)`,
    }
  }

  return {
    shouldHedge: true,
    action: 'BUY_OPPOSITE',
    hedgeTokenId: input.oppositeTokenId!,
    hedgePrice: input.oppositeBestAsk!,
    hedgeShares: shares,
    lockedProfitUsd: bestProfit,
    roiPct,
    reason: `green-book COMPLETE-SET @${input.oppositeBestAsk!.toFixed(3)} locks $${bestProfit.toFixed(3)} (+${roiPct.toFixed(1)}%)`,
  }
}
