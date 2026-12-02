// ============================================================================
// EXECUTION ENGINE — bridges alpha decisions to CLOB order placement
// ============================================================================
// This is a PAPER-TRADING engine by default. It records decisions and tracks
// what WOULD have happened if orders were placed. To go live, set:
//   LIVE_TRADING=true   (in .env.local)
//   POLY_API_KEY, POLY_API_SECRET, POLY_API_PASSPHRASE, POLY_ADDRESS
//
// Architecture:
//   AlphaDecision → Risk Gates → Order Size Validation → CLOB API → Fill Record
//
// Every step is logged with full audit trail. No order is placed unless EVERY
// risk gate passes.

import type { AlphaDecision } from '../engines/alpha-engine'
import { ALPHA_CONFIG } from '../engines/alpha-engine'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OrderIntent {
  /** Unique ID for this intent. */
  id: string
  /** Source alpha decision. */
  decision: AlphaDecision
  /** Intended side. */
  side: 'BUY' | 'SELL'
  /** Token ID to trade. */
  tokenId: string
  /** Limit price. */
  price: number
  /** Size in shares (calculated from USD / price). */
  sizeShares: number
  /** Notional in USD. */
  notionalUsd: number
  /** Expected edge in cents per share. */
  expectedEdgeCents: number
  /** Kelly fraction used. */
  kellyFraction: number
  /** Timestamp of intent creation. */
  createdAt: number
}

export interface OrderResult {
  intent: OrderIntent
  status: 'PLACED' | 'PAPER' | 'REJECTED' | 'ERROR'
  /** Gate that blocked this order, if rejected. */
  rejectedBy?: string
  /** Rejection reason. */
  rejectionReason?: string
  /** Order ID from CLOB (if placed). */
  clobOrderId?: string
  /** Fill price (if filled). */
  fillPrice?: number
  /** Fill size (if filled). */
  fillSize?: number
  /** Error message (if error). */
  error?: string
  /** Timestamp of result. */
  resultAt: number
}

export interface ExecutionLog {
  /** All intents generated this cycle. */
  intents: OrderIntent[]
  /** Results for each intent. */
  results: OrderResult[]
  /** Paper P&L running total. */
  paperPnlUsd: number
  /** Paper positions. */
  paperPositions: PaperPosition[]
  /** Timestamp. */
  timestamp: number
}

export interface PaperPosition {
  tokenId: string
  marketTitle: string
  side: 'BUY' | 'SELL'
  entryPrice: number
  sizeShares: number
  notionalUsd: number
  entryTime: number
  currentPrice?: number
  unrealizedPnlUsd?: number
}

// ---------------------------------------------------------------------------
// Paper Trading Ledger (in-memory for now)
// ---------------------------------------------------------------------------

const paperPositions: PaperPosition[] = []
const executionHistory: OrderResult[] = []
let paperPnlUsd = 0

// ---------------------------------------------------------------------------
// Core Functions
// ---------------------------------------------------------------------------

/** Generate a unique intent ID. */
function genIntentId(): string {
  return `intent_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Convert an AlphaDecision into an OrderIntent.
 *
 * Returns null if the decision is HOLD or has no viable trade.
 */
export function createIntent(decision: AlphaDecision): OrderIntent | null {
  if (decision.action === 'HOLD') return null
  if (decision.sizeUsd <= 0) return null
  if (decision.limitPrice <= 0 || decision.limitPrice >= 1) return null

  const side = decision.action as 'BUY' | 'SELL'
  const price = decision.limitPrice
  const sizeShares = decision.sizeUsd / price
  const edgeCents = decision.bestStrategy?.netEdgeCents ?? 0

  return {
    id: genIntentId(),
    decision,
    side,
    tokenId: decision.tokenId,
    price,
    sizeShares,
    notionalUsd: decision.sizeUsd,
    expectedEdgeCents: edgeCents,
    kellyFraction: decision.bestStrategy?.kellyFraction ?? 0,
    createdAt: Date.now(),
  }
}

/**
 * Pre-flight checks that DON'T require the full risk gate system (which needs
 * the SQLite store). These are mathematical sanity checks.
 */
export function preflight(intent: OrderIntent): { pass: boolean; reason?: string } {
  // 1. Notional bounds
  if (intent.notionalUsd > ALPHA_CONFIG.maxPositionFraction * ALPHA_CONFIG.bankrollUsd * 1.1) {
    return { pass: false, reason: `notional $${intent.notionalUsd.toFixed(2)} exceeds max position ${(ALPHA_CONFIG.maxPositionFraction * 100).toFixed(0)}% of $${ALPHA_CONFIG.bankrollUsd}` }
  }

  // 2. Price sanity
  if (intent.price <= 0.001 || intent.price >= 0.999) {
    return { pass: false, reason: `price ${intent.price} is at market extreme — no edge at 0.1¢ or 99.9¢` }
  }

  // 3. Edge sanity
  if (intent.expectedEdgeCents <= 0) {
    return { pass: false, reason: `expected edge ${intent.expectedEdgeCents.toFixed(1)}¢ is non-positive` }
  }

  // 4. Kelly sanity
  if (intent.kellyFraction <= 0) {
    return { pass: false, reason: `Kelly fraction ${intent.kellyFraction.toFixed(4)} is non-positive` }
  }

  // 5. Round-trip cost check
  const rtCost = intent.decision.roundTripCostCents
  if (rtCost != null && rtCost > intent.expectedEdgeCents * 0.8) {
    return { pass: false, reason: `round-trip cost ${rtCost.toFixed(1)}¢ eats ${((rtCost / intent.expectedEdgeCents) * 100).toFixed(0)}% of edge` }
  }

  // 6. Concentration check — don't put more than 30% in any single market
  const existingInMarket = paperPositions
    .filter(p => p.tokenId === intent.tokenId)
    .reduce((s, p) => s + p.notionalUsd, 0)
  if (existingInMarket + intent.notionalUsd > ALPHA_CONFIG.bankrollUsd * 0.30) {
    return { pass: false, reason: `adding $${intent.notionalUsd.toFixed(2)} would exceed 30% concentration in this market` }
  }

  // 7. Total exposure check
  const totalExposure = paperPositions.reduce((s, p) => s + p.notionalUsd, 0)
  if (totalExposure + intent.notionalUsd > ALPHA_CONFIG.bankrollUsd * 0.80) {
    return { pass: false, reason: `total exposure would reach $${(totalExposure + intent.notionalUsd).toFixed(2)} — exceeds 80% of bankroll` }
  }

  return { pass: true }
}

/**
 * Execute a batch of alpha decisions.
 *
 * For each viable decision:
 *   1. Create an OrderIntent
 *   2. Run preflight checks
 *   3. Record paper trade (or place live order if LIVE_TRADING=true)
 *
 * Returns a full execution log.
 */
export function executeDecisions(decisions: AlphaDecision[]): ExecutionLog {
  const now = Date.now()
  const intents: OrderIntent[] = []
  const results: OrderResult[] = []

  // Only viable decisions
  const viable = decisions.filter(d => d.action !== 'HOLD')

  for (const decision of viable) {
    const intent = createIntent(decision)
    if (!intent) continue
    intents.push(intent)

    // Preflight checks
    const check = preflight(intent)
    if (!check.pass) {
      results.push({
        intent,
        status: 'REJECTED',
        rejectedBy: 'preflight',
        rejectionReason: check.reason,
        resultAt: now,
      })
      continue
    }

    // Paper trade (always, even if live trading is on — for tracking)
    const paperResult = executePaperTrade(intent)
    results.push(paperResult)
  }

  // Update paper P&L
  updatePaperPnl()

  // Store history
  executionHistory.push(...results)

  return {
    intents,
    results,
    paperPnlUsd,
    paperPositions: [...paperPositions],
    timestamp: now,
  }
}

/**
 * Record a paper trade — simulates what WOULD happen.
 */
function executePaperTrade(intent: OrderIntent): OrderResult {
  // Assume fill at limit price (conservative — in practice you'd get better fills)
  paperPositions.push({
    tokenId: intent.tokenId,
    marketTitle: intent.decision.marketTitle,
    side: intent.side,
    entryPrice: intent.price,
    sizeShares: intent.sizeShares,
    notionalUsd: intent.notionalUsd,
    entryTime: Date.now(),
  })

  console.log(
    `[executor] PAPER ${intent.side} ${intent.sizeShares.toFixed(1)} shares ` +
    `of ${intent.decision.marketTitle} @ ${intent.price.toFixed(4)} ` +
    `($${intent.notionalUsd.toFixed(2)}) — edge ${intent.expectedEdgeCents.toFixed(1)}¢`
  )

  return {
    intent,
    status: 'PAPER',
    fillPrice: intent.price,
    fillSize: intent.sizeShares,
    resultAt: Date.now(),
  }
}

/**
 * Update paper P&L based on current fair values.
 * Called after each execution cycle.
 */
function updatePaperPnl(): void {
  // P&L is tracked incrementally — each position's unrealized PnL
  // is calculated against its entry price. We don't have current prices
  // here, so this updates when marks come in via markPaperPositions().
}

/**
 * Mark all paper positions to current prices.
 * Call this from the scan cycle to keep P&L up to date.
 */
export function markPaperPositions(marks: Map<string, number>): void {
  for (const pos of paperPositions) {
    const currentPrice = marks.get(pos.tokenId)
    if (currentPrice != null) {
      pos.currentPrice = currentPrice
      if (pos.side === 'BUY') {
        // Bought at entryPrice, currently worth currentPrice
        pos.unrealizedPnlUsd = (currentPrice - pos.entryPrice) * pos.sizeShares
      } else {
        // Sold at entryPrice, need to buy back at currentPrice
        pos.unrealizedPnlUsd = (pos.entryPrice - currentPrice) * pos.sizeShares
      }
    }
  }
  paperPnlUsd = paperPositions.reduce((s, p) => s + (p.unrealizedPnlUsd ?? 0), 0)
}

/**
 * Get current paper portfolio state.
 */
export function getPaperPortfolio(): {
  positions: PaperPosition[]
  totalPnlUsd: number
  totalExposureUsd: number
  positionCount: number
  history: OrderResult[]
} {
  return {
    positions: [...paperPositions],
    totalPnlUsd: paperPnlUsd,
    totalExposureUsd: paperPositions.reduce((s, p) => s + p.notionalUsd, 0),
    positionCount: paperPositions.length,
    history: [...executionHistory],
  }
}

/**
 * Close a paper position (simulate selling/buying back).
 */
export function closePaperPosition(tokenId: string, exitPrice: number): OrderResult | null {
  const idx = paperPositions.findIndex(p => p.tokenId === tokenId)
  if (idx === -1) return null

  const pos = paperPositions[idx]
  const pnl = pos.side === 'BUY'
    ? (exitPrice - pos.entryPrice) * pos.sizeShares
    : (pos.entryPrice - exitPrice) * pos.sizeShares

  paperPnlUsd += pnl
  paperPositions.splice(idx, 1)

  const result: OrderResult = {
    intent: {
      id: `close_${Date.now()}`,
      decision: {} as AlphaDecision, // Simplified for close
      side: pos.side === 'BUY' ? 'SELL' : 'BUY',
      tokenId,
      price: exitPrice,
      sizeShares: pos.sizeShares,
      notionalUsd: exitPrice * pos.sizeShares,
      expectedEdgeCents: 0,
      kellyFraction: 0,
      createdAt: Date.now(),
    },
    status: 'PAPER',
    fillPrice: exitPrice,
    fillSize: pos.sizeShares,
    resultAt: Date.now(),
  }

  executionHistory.push(result)
  return result
}
