import type { NextApiRequest, NextApiResponse } from 'next'
import { polymarketAPI } from '../../polymarket-api'
import { cache } from '../../cache'
import { createSuccessResponse, createErrorResponse } from '../../utils'

/** Clamp a value between min and max. */
function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v))
}

/* ─────────────────────────── response types ─────────────────────────── */

interface StrategyVerdict {
  name: string
  verdict: string
  edge: number
}

interface TokenAlphaSignal {
  tokenId: string
  outcome: string
  action: 'STRONG_BUY' | 'BUY' | 'HOLD' | 'SELL' | 'STRONG_SELL'
  confidence: number   // 0-100
  edge: number         // cents
  strategies: StrategyVerdict[]
  reasoning: string
  entryPrice: number | null
  targetPrice: number | null
  stopLoss: number | null
}

interface AlphaSignalResponse {
  eventSlug: string
  timestamp: string
  signals: TokenAlphaSignal[]
}

/* ────────────────────────── strategy helpers ─────────────────────────── */

function evalCompleteSetArb(
  bestPrices: number[],
): StrategyVerdict {
  const sum = bestPrices.reduce((a, b) => a + b, 0)
  const edge = sum > 0 ? Math.round((1 - sum) * 100) : 0   // positive = overround profit
  const viable = edge > 2
  return {
    name: 'Complete-Set Arbitrage',
    verdict: viable ? `${edge}¢ overround profit` : 'No arb detected',
    edge: viable ? edge : 0,
  }
}

function evalMultiOutcomeArb(
  bestPrices: number[],
): StrategyVerdict {
  // If the sum of cheapest YES prices < 1, buying all outcomes locks profit
  const sum = bestPrices.reduce((a, b) => a + b, 0)
  const edge = sum > 0 ? Math.round((1 - sum) * 100) : 0
  const viable = edge > 1 && bestPrices.length > 2
  return {
    name: 'Multi-Outcome Arbitrage',
    verdict: viable
      ? `Buy all outcomes for ${edge}¢ guaranteed profit`
      : 'Insufficient outcome spread',
    edge: viable ? edge : 0,
  }
}

function evalProbabilityEdge(
  marketPrice: number,
  fairValue: number | null,
): StrategyVerdict {
  if (fairValue === null || fairValue <= 0) {
    return { name: 'Probability Edge', verdict: 'No fair-value estimate', edge: 0 }
  }
  const edgeCents = Math.round((fairValue - marketPrice) * 100)
  const absEdge = Math.abs(edgeCents)
  const viable = absEdge >= 3
  const dir = edgeCents > 0 ? 'Under-priced' : 'Over-priced'
  return {
    name: 'Probability Edge',
    verdict: viable ? `${dir} by ${absEdge}¢` : 'Within fair-value band',
    edge: viable ? edgeCents : 0,
  }
}

function evalSmartMoney(
  flowDirection: string | undefined,
  flowScore: number | undefined,
): StrategyVerdict {
  const score = flowScore ?? 0
  const dir = flowDirection ?? 'flat'
  const viable = score >= 60 && dir !== 'flat'
  return {
    name: 'Smart Money Following',
    verdict: viable
      ? `${dir === 'long' ? 'Bullish' : 'Bearish'} flow (score ${score})`
      : `Weak flow (score ${score})`,
    edge: viable ? Math.round(score * 0.15) : 0,
  }
}

function evalTimeDecay(
  marketPrice: number,
): StrategyVerdict {
  // Simple heuristic – extreme prices decay toward resolution
  const distFromExtreme = Math.min(marketPrice, 1 - marketPrice)
  const viable = distFromExtreme < 0.08 && distFromExtreme > 0.01
  const edge = viable ? Math.round((0.08 - distFromExtreme) * 100) : 0
  return {
    name: 'Time Decay Harvesting',
    verdict: viable
      ? `Price near extreme (${Math.round(marketPrice * 100)}¢) — decay edge`
      : 'No decay opportunity',
    edge,
  }
}

function evalSpreadCapture(
  bestBid: number,
  bestAsk: number,
): StrategyVerdict {
  const spread = bestAsk - bestBid
  const spreadCents = Math.round(spread * 100)
  const viable = spreadCents >= 3
  return {
    name: 'Spread Capture',
    verdict: viable
      ? `${spreadCents}¢ spread — market-make opportunity`
      : `Tight spread (${spreadCents}¢)`,
    edge: viable ? Math.round(spreadCents * 0.4) : 0,
  }
}

function evalFlowMomentum(
  flowDirection: string | undefined,
  flowScore: number | undefined,
  gatesPass: boolean,
): StrategyVerdict {
  const score = flowScore ?? 0
  const dir = flowDirection ?? 'flat'
  const viable = score >= 55 && dir !== 'flat' && gatesPass
  return {
    name: 'Flow Momentum',
    verdict: viable
      ? `${dir === 'long' ? '▲ Long' : '▼ Short'} momentum, gates clear`
      : gatesPass
        ? 'Insufficient momentum'
        : 'Risk gates blocked',
    edge: viable ? Math.round(score * 0.12) : 0,
  }
}

/* ──────────────────────── aggregate decision ─────────────────────────── */

function deriveAction(
  strategies: StrategyVerdict[],
  flowDirection: string | undefined,
  gatesPass: boolean,
): { action: TokenAlphaSignal['action']; confidence: number; totalEdge: number; reasoning: string } {
  const positiveEdge = strategies.filter((s) => s.edge > 0)
  const totalEdge = strategies.reduce((s, v) => s + v.edge, 0)
  const avgEdge = strategies.length ? totalEdge / strategies.length : 0

  // Confidence based on how many strategies agree & gate status
  let confidence = clamp(Math.round(positiveEdge.length / strategies.length * 60 + Math.min(avgEdge, 20) * 2), 0, 100)
  if (!gatesPass) confidence = Math.min(confidence, 35)

  // Decide action
  let action: TokenAlphaSignal['action'] = 'HOLD'
  const dir = flowDirection ?? 'flat'

  if (totalEdge >= 15 && confidence >= 65 && gatesPass) {
    action = dir === 'short' ? 'STRONG_SELL' : 'STRONG_BUY'
  } else if (totalEdge >= 6 && confidence >= 45) {
    action = dir === 'short' ? 'SELL' : 'BUY'
  } else if (totalEdge <= -6) {
    action = dir === 'long' ? 'SELL' : 'HOLD'
  }

  const topStrategies = positiveEdge
    .sort((a, b) => b.edge - a.edge)
    .slice(0, 3)
    .map((s) => s.name)

  const reasoning =
    positiveEdge.length === 0
      ? 'No strategies show positive edge — hold position.'
      : `${positiveEdge.length}/7 strategies positive (${topStrategies.join(', ')}). ` +
        `Combined edge ${totalEdge}¢. ` +
        (gatesPass ? 'All risk gates clear.' : 'Risk gates blocking — reduce size.')

  return { action, confidence, totalEdge, reasoning }
}

/* ──────────────────────────── handler ────────────────────────────────── */

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  const { slug, conditionId, tokenId } = req.query as {
    slug?: string
    conditionId?: string
    tokenId?: string
  }

  if (!slug && !conditionId && !tokenId) {
    return res.status(400).json({ error: 'Provide slug, conditionId, or tokenId' })
  }

  const cacheKey = `alpha-signal:${slug ?? conditionId ?? tokenId}`
  const cached = cache.get<AlphaSignalResponse>(cacheKey)
  if (cached) return res.status(200).json(cached)

  try {
    /* ── resolve event ── */
    let eventSlugResolved = slug ?? conditionId ?? tokenId ?? ''
    let markets: any[] = []

    if (slug) {
      const event = await polymarketAPI.getEvent(slug)
      markets = event?.groupedMarkets ?? []
      eventSlugResolved = event?.slug ?? slug
    } else if (conditionId) {
      // Fetch a single market by conditionId via CLOB
      try {
        const mkt = await polymarketAPI.getClobMarket(conditionId)
        if (mkt) {
          markets = [{
            conditionId,
            question: (mkt as any).question ?? conditionId,
            outcomes: (mkt as any).outcomes ?? ['Yes', 'No'],
            clobTokenIds: (mkt as any).tokens?.map((t: any) => t.token_id) ?? [],
            outcomePrices: (mkt as any).tokens?.map((t: any) => parseFloat(t.price ?? '0.5')) ?? [],
          }]
        }
      } catch { /* fall through */ }
    }

    if (!markets.length) {
      return res.status(404).json(createErrorResponse('No markets found'))
    }

    /* ── evaluate each token ── */
    const signals: TokenAlphaSignal[] = []

    // Collect all YES prices for arb calculations
    const allBestPrices: number[] = []
    for (const mkt of markets) {
      const prices = mkt.outcomePrices ?? []
      if (prices.length > 0) {
        allBestPrices.push(typeof prices[0] === 'number' ? prices[0] : parseFloat(String(prices[0] ?? '0.5')))
      }
    }

    // Arb strategies (event-level)
    const completeSetArb = evalCompleteSetArb(allBestPrices)
    const multiOutcomeArb = evalMultiOutcomeArb(allBestPrices)

    for (const mkt of markets) {
      const tokenIds: string[] = mkt.clobTokenIds ?? []
      const outcomes: string[] = mkt.outcomes ?? ['Yes', 'No']
      const prices: number[] = (mkt.outcomePrices ?? []).map((p: any) =>
        typeof p === 'number' ? p : parseFloat(String(p ?? '0.5'))
      )

      for (let ti = 0; ti < tokenIds.length; ti++) {
        const tid = tokenIds[ti]
        const outcome = outcomes[ti] ?? `Outcome ${ti}`
        const price = prices[ti] ?? 0.5

        // Try fetching live-orderbook signal data for this token
        let signal: any = null
        try {
          const lobResp = await fetch(
            `${process.env.NEXT_PUBLIC_BASE_URL ?? 'http://localhost:3000'}/api/live-orderbook?tokenId=${tid}`,
          )
          if (lobResp.ok) {
            const lobData = await lobResp.json()
            const tokenData = lobData?.tokens?.find((t: any) => t.tokenId === tid)
            signal = tokenData?.signal ?? null
          }
        } catch {
          /* no signal available */
        }

        const flowDir = signal?.direction
        const flowScore = signal?.score ?? 0
        const gatesPass = signal?.gates?.pass ?? true
        const expectedEdge = signal?.expectedEdgeCents ?? 0

        // Fair value estimate from signal
        const fairValue = expectedEdge !== 0 ? price + expectedEdge / 100 : null

        // Best bid/ask from a rough heuristic (we don't have full book here)
        const bestBid = price - 0.01
        const bestAsk = price + 0.01

        // Evaluate all 7 strategies
        const strategies: StrategyVerdict[] = [
          completeSetArb,
          multiOutcomeArb,
          evalProbabilityEdge(price, fairValue),
          evalSmartMoney(flowDir, flowScore),
          evalTimeDecay(price),
          evalSpreadCapture(bestBid, bestAsk),
          evalFlowMomentum(flowDir, flowScore, gatesPass),
        ]

        const { action, confidence, totalEdge, reasoning } = deriveAction(
          strategies,
          flowDir,
          gatesPass,
        )

        // Entry / target / stop
        let entryPrice: number | null = null
        let targetPrice: number | null = null
        let stopLoss: number | null = null

        if (action === 'BUY' || action === 'STRONG_BUY') {
          entryPrice = Math.round((price - 0.005) * 100) / 100
          targetPrice = Math.round(Math.min(price + totalEdge / 100, 0.99) * 100) / 100
          stopLoss = Math.round(Math.max(price - 0.08, 0.01) * 100) / 100
        } else if (action === 'SELL' || action === 'STRONG_SELL') {
          entryPrice = Math.round((price + 0.005) * 100) / 100
          targetPrice = Math.round(Math.max(price - totalEdge / 100, 0.01) * 100) / 100
          stopLoss = Math.round(Math.min(price + 0.08, 0.99) * 100) / 100
        }

        signals.push({
          tokenId: tid,
          outcome,
          action,
          confidence,
          edge: totalEdge,
          strategies,
          reasoning,
          entryPrice,
          targetPrice,
          stopLoss,
        })
      }
    }

    const response: AlphaSignalResponse = {
      eventSlug: eventSlugResolved,
      timestamp: new Date().toISOString(),
      signals,
    }

    cache.set(cacheKey, response, 2000) // 2s TTL
    return res.status(200).json(response)
  } catch (err: any) {
    console.error('[alpha-signal] Error:', err)
    return res.status(500).json({ error: err.message ?? 'Internal server error' })
  }
}
