// ============================================================================
// TIME-DECAY BONDING SCANNER — FIND HIGH-YIELD NEAR-CERTAIN MARKETS
// ============================================================================
// Scans Polymarket for the "boring" trade that actually works: buying deep
// in-the-money shares near resolution and collecting the payout.
//
// Buy YES at $0.95, hold 3 days, collect $1.00 → 5% return → ~600% APY
//
// The risk is a tail event flipping the outcome. Risk is managed by:
//   1. Domain classification (sports < crypto < politics for tail risk)
//   2. Kelly sizing (smaller bets on less certain outcomes)
//   3. Diversification (never > 10% of bankroll per market)

import axios from 'axios'
import { kellyFraction } from './probability-model'

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function envNum(key: string, fallback: number): number {
  const raw = process.env[key]
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

const GAMMA_API = process.env.NEXT_PUBLIC_GAMMA_API || 'https://gamma-api.polymarket.com'

const SCAN_CONFIG = {
  minPrice: envNum('BOND_MIN_PRICE', 0.90),
  maxDaysToExpiry: envNum('BOND_MAX_DAYS', 14),
  minAnnualizedYield: envNum('BOND_MIN_APY', 50),
  minLiquidity: envNum('BOND_MIN_LIQUIDITY', 1000),
  bankrollUsd: envNum('ALPHA_BANKROLL_USD', 100),
  maxPerMarket: envNum('RISK_PER_MARKET_USD', 5),
  kellyMultiplier: envNum('ALPHA_KELLY_MULT', 0.25),
  /** Max markets to fetch from Gamma. */
  fetchLimit: envNum('BOND_FETCH_LIMIT', 200),
} as const

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BondingOpportunity {
  conditionId: string
  marketId: string
  slug: string
  title: string
  question: string

  // Pricing
  currentPrice: number
  bestAsk: number
  askDepthUsd: number

  // Time
  endDate: string
  daysToExpiry: number
  hoursToExpiry: number

  // Returns
  grossEdgeCents: number
  netEdgeCents: number
  annualizedYieldPct: number
  yieldPerDay: number

  // Risk assessment
  riskTier: 'LOW' | 'MEDIUM' | 'HIGH'
  riskReason: string
  tailRiskScore: number

  // Sizing
  kellyFraction: number
  recommendedSizeUsd: number
  maxSizeUsd: number
  expectedProfitUsd: number

  // Domain classification
  domain: 'crypto' | 'sports' | 'politics' | 'other'

  // Scoring
  bondScore: number

  computedAt: number
}

// ---------------------------------------------------------------------------
// Domain Classification
// ---------------------------------------------------------------------------

const SPORTS_PATTERNS = [
  /\b(win|won|beat|defeat|game|match|series|playoffs|championship)\b/i,
  /\b(nfl|nba|mlb|nhl|mls|epl|ucl|ufc|atp|wta|pga)\b/i,
  /\b(premier league|champions league|world cup|super bowl|stanley cup)\b/i,
  /\b(lakers|yankees|chiefs|packers|rams|warriors|celtics)\b/i,
  /\b(soccer|football|basketball|baseball|hockey|tennis|cricket|golf)\b/i,
  /\b(bo1|bo3|bo5|counter-?strike|dota|league of legends|valorant)\b/i,
  /\b(pgl|major|esl|blast|iem)\b/i,
  /\bfc\s+\w+|^\w+\s+fc\b/i,
  /\b(o\/u\s+\d|over\/under|spread|moneyline)\b/i,
]

const CRYPTO_PATTERNS = [
  /\b(bitcoin|btc|ethereum|eth|solana|sol|crypto)\b/i,
  /\b(token|coin|defi|nft|blockchain)\b/i,
  /\bprice\s+(of|above|below)\b/i,
  /\$\d{1,3}(,\d{3})+/,
]

const POLITICS_PATTERNS = [
  /\b(election|president|vote|ballot|primary|nominee|caucus)\b/i,
  /\b(senate|congress|governor|mayor|parliament|minister)\b/i,
  /\b(democrat|republican|gop|liberal|conservative|labour|tory)\b/i,
  /\b(trump|biden|harris|desantis|newsom)\b/i,
  /\b(legislation|bill|law|court|supreme court|scotus|ruling)\b/i,
]

export function classifyDomain(
  title: string,
  question: string = '',
  tags: string[] = [],
): 'crypto' | 'sports' | 'politics' | 'other' {
  const text = `${title} ${question} ${tags.join(' ')}`

  // Check in priority order
  if (SPORTS_PATTERNS.some(p => p.test(text))) return 'sports'
  if (CRYPTO_PATTERNS.some(p => p.test(text))) return 'crypto'
  if (POLITICS_PATTERNS.some(p => p.test(text))) return 'politics'
  return 'other'
}

// ---------------------------------------------------------------------------
// Risk Assessment
// ---------------------------------------------------------------------------

const TAIL_RISK: Record<string, number> = {
  sports: 0.05,   // Games rarely reverse from deep leads
  crypto: 0.10,   // Prices can crash but probabilities adjust
  politics: 0.40, // Elections are inherently unpredictable
  other: 0.30,    // Unknown domain = higher risk
}

function assessRisk(
  price: number,
  daysToExpiry: number,
  domain: 'crypto' | 'sports' | 'politics' | 'other',
): { tier: 'LOW' | 'MEDIUM' | 'HIGH'; reason: string; tailRisk: number } {
  const tailRisk = TAIL_RISK[domain] ?? 0.30

  if (price > 0.95 && daysToExpiry < 3 && (domain === 'sports' || domain === 'crypto')) {
    return {
      tier: 'LOW',
      reason: `Deep ITM (${(price * 100).toFixed(0)}%), near expiry (${daysToExpiry.toFixed(1)}d), low-risk domain (${domain})`,
      tailRisk,
    }
  }

  if (price > 0.90 && daysToExpiry < 7) {
    return {
      tier: 'MEDIUM',
      reason: `ITM (${(price * 100).toFixed(0)}%), ${daysToExpiry.toFixed(1)}d to expiry, domain=${domain}`,
      tailRisk,
    }
  }

  return {
    tier: 'HIGH',
    reason: `Price ${(price * 100).toFixed(0)}% with ${daysToExpiry.toFixed(1)}d remaining in ${domain} — higher uncertainty`,
    tailRisk,
  }
}

// ---------------------------------------------------------------------------
// Scanner
// ---------------------------------------------------------------------------

interface GammaMarketRaw {
  id: string
  slug: string
  title: string
  description: string
  question: string
  active: boolean
  closed: boolean
  archived: boolean
  volume24hr: number | string
  volumeAll: number | string
  liquidity: number | string
  endDate: string
  outcomes: string[] | string
  clobTokenIds: string[] | string
  outcomePrices: number[] | string
  conditionId: string
  tags: string[] | string
}

/** Gamma API returns arrays as JSON strings — parse them. */
function parseJsonArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String)
  if (typeof value === 'string' && value.trim() !== '') {
    const trimmed = value.trim()
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) return parsed.map(String)
      } catch { /* ignore */ }
    }
    return trimmed.split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
  }
  return []
}

function toNum(v: unknown, fallback = 0): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string') {
    const n = Number(v)
    return Number.isFinite(n) ? n : fallback
  }
  return fallback
}

export async function scanForBondingOpportunities(opts: {
  minPrice?: number
  maxDaysToExpiry?: number
  minAnnualizedYield?: number
  minLiquidity?: number
  bankrollUsd?: number
} = {}): Promise<BondingOpportunity[]> {
  const minPrice = opts.minPrice ?? SCAN_CONFIG.minPrice
  const maxDays = opts.maxDaysToExpiry ?? SCAN_CONFIG.maxDaysToExpiry
  const minApy = opts.minAnnualizedYield ?? SCAN_CONFIG.minAnnualizedYield
  const minLiq = opts.minLiquidity ?? SCAN_CONFIG.minLiquidity
  const bankroll = opts.bankrollUsd ?? SCAN_CONFIG.bankrollUsd
  const now = Date.now()

  console.log(`[time-decay] Scanning: minPrice=${minPrice}, maxDays=${maxDays}, minAPY=${minApy}%`)

  // Fetch markets
  let markets: GammaMarketRaw[] = []
  try {
    const resp = await axios.get(`${GAMMA_API}/markets`, {
      params: {
        active: true,
        closed: false,
        limit: SCAN_CONFIG.fetchLimit,
        order: 'volume24hr',
        ascending: false,
      },
      timeout: 15_000,
    })
    markets = Array.isArray(resp.data) ? resp.data : []
  } catch (err) {
    console.error(`[time-decay] Failed to fetch markets: ${err instanceof Error ? err.message : String(err)}`)
    return []
  }

  console.log(`[time-decay] Fetched ${markets.length} markets`)

  const opportunities: BondingOpportunity[] = []

  for (const market of markets) {
    try {
      // Skip closed/archived
      if (market.closed || market.archived || !market.active) continue

      // Must have an end date
      if (!market.endDate) continue
      const endTs = new Date(market.endDate).getTime()
      if (!Number.isFinite(endTs) || endTs <= now) continue

      const daysToExpiry = (endTs - now) / (24 * 60 * 60 * 1000)
      if (daysToExpiry > maxDays) continue

      // Must have liquidity
      const liq = toNum(market.liquidity)
      if (liq < minLiq) continue

      // Parse outcome prices from Gamma API (JSON string → number array)
      const rawPrices = parseJsonArray(market.outcomePrices).map(s => toNum(s))
      if (rawPrices.length === 0) continue

      // Find the highest-priced outcome (the near-certain one)
      let bestIdx = 0
      let bestPrice = 0
      for (let i = 0; i < rawPrices.length; i++) {
        if (rawPrices[i] > bestPrice) {
          bestPrice = rawPrices[i]
          bestIdx = i
        }
      }

      if (bestPrice < minPrice) continue

      // Compute returns
      const grossEdgeCents = (1 - bestPrice) * 100
      // Rough cost estimate: ~1% of edge for fees + spread
      const estimatedCostCents = Math.max(0.5, grossEdgeCents * 0.15)
      const netEdgeCents = grossEdgeCents - estimatedCostCents

      if (netEdgeCents <= 0) continue

      const yieldPerDay = netEdgeCents / daysToExpiry
      const annualizedYieldPct = (yieldPerDay / bestPrice) * 365

      if (annualizedYieldPct < minApy) continue

      // Domain classification
      const marketTitle = market.title || market.question || 'Untitled'
      const marketQuestion = market.question || market.title || ''
      const marketTags = Array.isArray(market.tags) ? market.tags : parseJsonArray(market.tags)
      const domain = classifyDomain(marketTitle, marketQuestion, marketTags)

      // Risk assessment
      const risk = assessRisk(bestPrice, daysToExpiry, domain)

      // Kelly sizing
      // The "true probability" is the price itself adjusted for tail risk
      const trueProb = Math.min(0.99, bestPrice * (1 - risk.tailRisk) + risk.tailRisk * 0.5)
      const kelly = kellyFraction(trueProb, bestPrice, 1 - risk.tailRisk, SCAN_CONFIG.kellyMultiplier)

      const recommendedSize = Math.min(
        kelly * bankroll,
        SCAN_CONFIG.maxPerMarket,
        liq * 0.01, // Don't take more than 1% of liquidity
      )

      if (recommendedSize < 0.10) continue

      const expectedProfit = recommendedSize * (netEdgeCents / 100)

      // Ask depth estimate (rough — based on liquidity)
      const askDepthUsd = Math.min(liq * 0.1, 10000)
      const maxSizeUsd = Math.min(askDepthUsd, SCAN_CONFIG.maxPerMarket)

      // Composite bond score for ranking
      const bondScore =
        annualizedYieldPct * 0.3 +
        (1 - risk.tailRisk) * 100 * 0.3 +
        Math.log10(Math.max(1, liq)) * 10 * 0.2 +
        (1 - daysToExpiry / maxDays) * 100 * 0.2

      const parsedClobTokenIds = parseJsonArray(market.clobTokenIds)
      opportunities.push({
        conditionId: market.conditionId || market.id || '',
        marketId: parsedClobTokenIds[bestIdx] ?? market.id,
        slug: market.slug || '',
        title: marketTitle,
        question: marketQuestion,
        currentPrice: bestPrice,
        bestAsk: bestPrice,
        askDepthUsd,
        endDate: market.endDate,
        daysToExpiry,
        hoursToExpiry: daysToExpiry * 24,
        grossEdgeCents,
        netEdgeCents,
        annualizedYieldPct,
        yieldPerDay,
        riskTier: risk.tier,
        riskReason: risk.reason,
        tailRiskScore: risk.tailRisk,
        kellyFraction: kelly,
        recommendedSizeUsd: recommendedSize,
        maxSizeUsd,
        expectedProfitUsd: expectedProfit,
        domain,
        bondScore,
        computedAt: now,
      })
    } catch {
      // Skip individual market errors silently
    }
  }

  // Sort by bond score descending
  opportunities.sort((a, b) => b.bondScore - a.bondScore)

  console.log(`[time-decay] Found ${opportunities.length} bonding opportunities`)
  if (opportunities.length > 0) {
    const top = opportunities[0]
    console.log(
      `[time-decay] Top: "${top.title}" @ ${(top.currentPrice * 100).toFixed(1)}%, ` +
      `${top.daysToExpiry.toFixed(1)}d, ${top.annualizedYieldPct.toFixed(0)}% APY, ` +
      `risk=${top.riskTier}, domain=${top.domain}`
    )
  }

  return opportunities
}
