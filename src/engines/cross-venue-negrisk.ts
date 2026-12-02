/**
 * Cross-Venue De-Vigging (Shin / Power) & Multi-Outcome negRisk Consistency (§8.4 & §8.6)
 * =======================================================================================
 * Pure leaf module (zero imports from other `src/engines/*`):
 *   1. `devigPower` & `devigShin` exact overround removal preserving FLB skew.
 *   2. `computeCrossVenueConsensus`: venue-weighted consensus vs Polymarket mid
 *      gated by quadratic fees and measured cross-venue lead-lag.
 *   3. `evaluateNegRiskConsistency`: exact multi-outcome YES-set buy (`Σ ask < 1 - fees`),
 *      negRisk convert (`Σ bid > 1 + fees`), and per-leg probability residuals.
 */

export interface CrossVenueQuote {
  source: string
  decimalOdds: number[]
  targetIndex: number
  timestamp?: number
}

export interface CrossVenueConsensus {
  consensusProb: number
  polymarketMid: number
  grossEdgeCents: number
  feeCents: number
  netEdgeCents: number
  crossVenueLeads: boolean | null
  actionableLead: boolean
  sourcesUsed: string[]
  method: 'shin' | 'power'
}

export interface NegRiskLeg {
  marketId: string
  label: string
  bestBid: number
  bestAsk: number
  bidSize?: number
  askSize?: number
  feeRate?: number
  closed?: boolean
  settled?: boolean
}

export interface NegRiskLegResidual {
  marketId: string
  label: string
  mid: number
  normalizedFair: number
  mispricingCents: number
}

export interface NegRiskConsistencyReport {
  activeLegCount: number
  hasSettledLegs: boolean
  sumBestAsk: number
  sumBestBid: number
  buySetFeeCents: number
  sellSetFeeCents: number
  buySetNetEdgeCents: number
  convertNetEdgeCents: number
  maxBuySetShares: number
  maxConvertShares: number
  buySetArb: boolean
  convertArb: boolean
  hasArbitrage: boolean
  recommendedRoute: 'BUY_SET' | 'CONVERT_SELL' | 'NONE'
  legResiduals: NegRiskLegResidual[]
}

const VENUE_WEIGHTS: Record<string, number> = {
  pinnacle: 1.0,
  betfair: 0.9,
  kalshi: 0.85,
  matchbook: 0.8,
  polymarket_ref: 0.5,
}

function clampVal(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo
  return v < lo ? lo : v > hi ? hi : v
}

/**
 * Power-method de-vigging solving `Σ (1 / o_i)^k = 1` via 80-step bisection.
 */
export function devigPower(decimalOdds: number[]): number[] {
  const raw = decimalOdds.map((o) => (Number.isFinite(o) && o > 1 ? 1 / o : 0))
  const sumRaw = raw.reduce((s, p) => s + p, 0)
  if (raw.length === 0 || sumRaw <= 0) return raw.map(() => 0)
  if (Math.abs(sumRaw - 1) < 1e-8) return raw

  // Note: if sumRaw > 1 (normal overround), raising p < 1 to k > 1 shrinks sum -> 1.
  // If sumRaw < 1 (rare sub-100% exchange), k < 1 lifts sum -> 1.
  let lo = 0.05
  let hi = 20.0
  for (let iter = 0; iter < 80; iter++) {
    const midK = 0.5 * (lo + hi)
    let sumK = 0
    for (const p of raw) {
      if (p > 0) sumK += Math.pow(p, midK)
    }
    if (sumK > 1) lo = midK
    else hi = midK
    if (Math.abs(sumK - 1) < 1e-10) break
  }

  const k = 0.5 * (lo + hi)
  const probs = raw.map((p) => (p > 0 ? Math.pow(p, k) : 0))
  const norm = probs.reduce((s, p) => s + p, 0)
  return norm > 0 ? probs.map((p) => p / norm) : probs
}

/**
 * Exact Shin (1993) insider-share de-vigging solving `Σ p_shin(z) = 1` over `z ∈ [0, 0.5]`.
 */
export function devigShin(decimalOdds: number[]): number[] {
  const raw = decimalOdds.map((o) => (Number.isFinite(o) && o > 1 ? 1 / o : 0))
  const sumRaw = raw.reduce((s, p) => s + p, 0)
  if (raw.length === 0 || sumRaw <= 0) return raw.map(() => 0)
  if (Math.abs(sumRaw - 1) < 1e-8) return raw

  const shinProb = (p: number, z: number): number => {
    const disc = z * z + (4 * (1 - z) * p * p) / sumRaw
    return (Math.sqrt(Math.max(0, disc)) - z) / (2 * (1 - z))
  }

  let lo = 0
  let hi = 0.4999
  for (let iter = 0; iter < 80; iter++) {
    const midZ = 0.5 * (lo + hi)
    let sumS = 0
    for (const p of raw) {
      if (p > 0) sumS += shinProb(p, midZ)
    }
    // At z = 0 sumS = sumRaw (> 1 when overround > 0); larger z lowers sumS
    if (sumS > 1) lo = midZ
    else hi = midZ
    if (Math.abs(sumS - 1) < 1e-10) break
  }

  const zStar = 0.5 * (lo + hi)
  const probs = raw.map((p) => (p > 0 ? Math.max(0, shinProb(p, zStar)) : 0))
  const norm = probs.reduce((s, p) => s + p, 0)
  return norm > 0 ? probs.map((p) => p / norm) : probs
}

/**
 * Aggregates de-vigged cross-venue quotes weighted by sharpness and checks fee/lead gates.
 */
export function computeCrossVenueConsensus(params: {
  quotes: CrossVenueQuote[]
  polymarketMid: number
  polymarketFeeRate?: number
  method?: 'shin' | 'power'
  venueLeadMs?: number | null
}): CrossVenueConsensus {
  const method = params.method ?? 'shin'
  const polyMid = clampVal(params.polymarketMid, 0.005, 0.995)
  const feeRate = Math.max(0, params.polymarketFeeRate ?? 0)
  const feeCents = feeRate * polyMid * (1 - polyMid) * 100

  let wSum = 0
  let pSum = 0
  const sourcesUsed: string[] = []

  for (const q of params.quotes) {
    if (!q.decimalOdds || q.targetIndex < 0 || q.targetIndex >= q.decimalOdds.length) continue
    const probs = method === 'power' ? devigPower(q.decimalOdds) : devigShin(q.decimalOdds)
    const targetP = probs[q.targetIndex]
    if (!Number.isFinite(targetP) || targetP <= 0 || targetP >= 1) continue

    const w = VENUE_WEIGHTS[q.source.trim().toLowerCase()] ?? 0.35
    wSum += w
    pSum += w * targetP
    sourcesUsed.push(q.source)
  }

  const consensusProb = wSum > 0 ? clampVal(pSum / wSum, 0.005, 0.995) : polyMid
  const grossEdgeCents = (consensusProb - polyMid) * 100
  const netEdgeCents =
    Math.abs(grossEdgeCents) > feeCents
      ? Math.sign(grossEdgeCents) * (Math.abs(grossEdgeCents) - feeCents)
      : 0

  const crossVenueLeads =
    params.venueLeadMs == null ? null : params.venueLeadMs >= 300

  const actionableLead =
    sourcesUsed.length > 0 && Math.abs(netEdgeCents) > 0.5 && crossVenueLeads !== false

  return {
    consensusProb: Number(consensusProb.toFixed(4)),
    polymarketMid: polyMid,
    grossEdgeCents: Number(grossEdgeCents.toFixed(2)),
    feeCents: Number(feeCents.toFixed(2)),
    netEdgeCents: Number(netEdgeCents.toFixed(2)),
    crossVenueLeads,
    actionableLead,
    sourcesUsed,
    method,
  }
}

/**
 * Evaluates multi-outcome `negRisk` consistency:
 *   - Buy-All-YES set arb when `Σ bestAsk(YES_i) < 1 − fees`
 *   - Convert / Sell-All-YES arb when `Σ bestBid(YES_i) > 1 + fees` and adapter conversion is supported
 */
export function evaluateNegRiskConsistency(params: {
  legs: NegRiskLeg[]
  negRiskEnabled: boolean
  convertAdapterSupported?: boolean
}): NegRiskConsistencyReport {
  let hasSettledLegs = false
  const activeLegs: NegRiskLeg[] = []

  for (const leg of params.legs) {
    if (leg.closed || leg.settled) {
      hasSettledLegs = true
      continue
    }
    if (
      !Number.isFinite(leg.bestBid) ||
      !Number.isFinite(leg.bestAsk) ||
      leg.bestBid <= 0 ||
      leg.bestAsk >= 1 ||
      leg.bestAsk < leg.bestBid
    ) {
      continue
    }
    activeLegs.push(leg)
  }

  if (activeLegs.length < 2) {
    return {
      activeLegCount: activeLegs.length,
      hasSettledLegs,
      sumBestAsk: 0,
      sumBestBid: 0,
      buySetFeeCents: 0,
      sellSetFeeCents: 0,
      buySetNetEdgeCents: 0,
      convertNetEdgeCents: 0,
      maxBuySetShares: 0,
      maxConvertShares: 0,
      buySetArb: false,
      convertArb: false,
      hasArbitrage: false,
      recommendedRoute: 'NONE',
      legResiduals: [],
    }
  }

  let sumBestAsk = 0
  let sumBestBid = 0
  let buySetFeeCents = 0
  let sellSetFeeCents = 0
  let maxBuySetShares = Infinity
  let maxConvertShares = Infinity
  let sumMids = 0

  const mids: number[] = []
  for (const leg of activeLegs) {
    const fee = Math.max(0, leg.feeRate ?? 0)
    sumBestAsk += leg.bestAsk
    sumBestBid += leg.bestBid
    buySetFeeCents += fee * leg.bestAsk * (1 - leg.bestAsk) * 100
    sellSetFeeCents += fee * leg.bestBid * (1 - leg.bestBid) * 100

    const askCap = leg.askSize != null && Number.isFinite(leg.askSize) ? leg.askSize : 100
    const bidCap = leg.bidSize != null && Number.isFinite(leg.bidSize) ? leg.bidSize : 100
    if (askCap < maxBuySetShares) maxBuySetShares = askCap
    if (bidCap < maxConvertShares) maxConvertShares = bidCap

    const mid = clampVal((leg.bestBid + leg.bestAsk) * 0.5, 0.001, 0.999)
    mids.push(mid)
    sumMids += mid
  }

  if (!Number.isFinite(maxBuySetShares)) maxBuySetShares = 0
  if (!Number.isFinite(maxConvertShares)) maxConvertShares = 0

  const buySetNetEdgeCents = (1 - sumBestAsk) * 100 - buySetFeeCents
  const convertNetEdgeCents = (sumBestBid - 1) * 100 - sellSetFeeCents

  const buySetArb = !hasSettledLegs && buySetNetEdgeCents > 0.3 && maxBuySetShares >= 5
  const convertAllowed = params.negRiskEnabled && params.convertAdapterSupported !== false
  const convertArb =
    !hasSettledLegs && convertAllowed && convertNetEdgeCents > 0.3 && maxConvertShares >= 5

  const legResiduals: NegRiskLegResidual[] = activeLegs
    .map((leg, i) => {
      const normalizedFair = sumMids > 0 ? mids[i] / sumMids : 1 / activeLegs.length
      return {
        marketId: leg.marketId,
        label: leg.label,
        mid: Number(mids[i].toFixed(4)),
        normalizedFair: Number(normalizedFair.toFixed(4)),
        mispricingCents: Number(((normalizedFair - mids[i]) * 100).toFixed(2)),
      }
    })
    .sort((a, b) => Math.abs(b.mispricingCents) - Math.abs(a.mispricingCents))

  const recommendedRoute: 'BUY_SET' | 'CONVERT_SELL' | 'NONE' =
    buySetArb && (!convertArb || buySetNetEdgeCents >= convertNetEdgeCents)
      ? 'BUY_SET'
      : convertArb
        ? 'CONVERT_SELL'
        : 'NONE'

  return {
    activeLegCount: activeLegs.length,
    hasSettledLegs,
    sumBestAsk: Number(sumBestAsk.toFixed(4)),
    sumBestBid: Number(sumBestBid.toFixed(4)),
    buySetFeeCents: Number(buySetFeeCents.toFixed(2)),
    sellSetFeeCents: Number(sellSetFeeCents.toFixed(2)),
    buySetNetEdgeCents: Number(buySetNetEdgeCents.toFixed(2)),
    convertNetEdgeCents: Number(convertNetEdgeCents.toFixed(2)),
    maxBuySetShares,
    maxConvertShares,
    buySetArb,
    convertArb,
    hasArbitrage: buySetArb || convertArb,
    recommendedRoute,
    legResiduals,
  }
}
