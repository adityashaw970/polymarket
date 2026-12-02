// ============================================================================
// MARKET REGIME DETECTOR (§8.5)
// ============================================================================
// Classifies the live market state into one of five mutually-exclusive regimes:
//   PRE_MATCH   — low jump intensity, tight books, makers & takers active
//   LIVE_CALM   — live match/event between score shocks
//   EVENT_SHOCK — score jump, sweep, heavy quote pull, or wide spread;
//                 raises Kalman jump noise Q and blocks delayed takers / makers
//   SETTLING    — UMA oracle proposed/resolved/disputed or pinned near 0/1
//   RESOLVED    — market closed or inactive
//
// Pure leaf module (zero imports from other engines).
// ============================================================================

export type MarketRegime = 'PRE_MATCH' | 'LIVE_CALM' | 'EVENT_SHOCK' | 'SETTLING' | 'RESOLVED'

export interface RegimeInput {
  active?: boolean
  closed?: boolean
  umaResolutionStatus?: string | null
  bestBid: number
  bestAsk: number
  midpoint: number
  isLiveEvent?: boolean
  msSinceFeedEvent?: number | null
  sweepDetected?: boolean
  cancelSkew?: number
  siblingJumpCents?: number
  secondsDelay?: number
}

export interface RegimeAssessment {
  regime: MarketRegime
  reason: string
  /** Process-noise multiplier for the logit-space Kalman Truth Engine. */
  jumpMultiplier: number
  allowTaker: boolean
  allowPassiveQuoting: boolean
}

const SETTLING_UMA_STATES = new Set(['proposed', 'resolved', 'disputed', 'settled', 'finalized'])

export function detectMarketRegime(input: RegimeInput): RegimeAssessment {
  if (input.closed || input.active === false) {
    return {
      regime: 'RESOLVED',
      reason: 'Market closed or inactive',
      jumpMultiplier: 0,
      allowTaker: false,
      allowPassiveQuoting: false,
    }
  }

  const uma = (input.umaResolutionStatus ?? '').toLowerCase().trim()
  if (uma && SETTLING_UMA_STATES.has(uma)) {
    return {
      regime: 'SETTLING',
      reason: `UMA resolution status: ${uma}`,
      jumpMultiplier: 0.2,
      allowTaker: false,
      allowPassiveQuoting: false,
    }
  }

  if (
    input.bestBid >= 0.985 ||
    input.bestAsk <= 0.015 ||
    input.midpoint >= 0.988 ||
    input.midpoint <= 0.012
  ) {
    return {
      regime: 'SETTLING',
      reason: `Book pinned at resolution boundary (${(input.midpoint * 100).toFixed(1)}¢)`,
      jumpMultiplier: 0.2,
      allowTaker: false,
      allowPassiveQuoting: false,
    }
  }

  const spread = Math.max(0, input.bestAsk - input.bestBid)
  const freshFeed =
    input.msSinceFeedEvent != null &&
    Number.isFinite(input.msSinceFeedEvent) &&
    input.msSinceFeedEvent >= 0 &&
    input.msSinceFeedEvent <= 10_000
  const heavyPull = Math.abs(input.cancelSkew ?? 0) >= 0.55
  const wideSpread = spread >= 0.08
  const siblingJump = Math.abs(input.siblingJumpCents ?? 0) >= 3.0

  if (freshFeed || input.sweepDetected || heavyPull || wideSpread || siblingJump) {
    const triggers: string[] = []
    if (freshFeed) triggers.push(`feed event ${(input.msSinceFeedEvent! / 1000).toFixed(1)}s ago`)
    if (input.sweepDetected) triggers.push('sweep detected')
    if (heavyPull) triggers.push('heavy quote pull')
    if (wideSpread) triggers.push(`wide spread ${(spread * 100).toFixed(1)}¢`)
    if (siblingJump) triggers.push(`sibling jump ${input.siblingJumpCents!.toFixed(1)}¢`)

    return {
      regime: 'EVENT_SHOCK',
      reason: triggers.join(' · '),
      jumpMultiplier: 6.0,
      allowTaker: (input.secondsDelay ?? 0) <= 0,
      allowPassiveQuoting: false,
    }
  }

  if (input.isLiveEvent) {
    return {
      regime: 'LIVE_CALM',
      reason: 'Live event between shocks',
      jumpMultiplier: 1.5,
      allowTaker: true,
      allowPassiveQuoting: true,
    }
  }

  return {
    regime: 'PRE_MATCH',
    reason: 'Pre-match / baseline tape',
    jumpMultiplier: 0.5,
    allowTaker: true,
    allowPassiveQuoting: true,
  }
}
