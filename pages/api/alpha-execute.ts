// ============================================================================
// API ROUTE: /api/alpha-execute — EXECUTE ALPHA DECISIONS (PAPER TRADING)
// ============================================================================
// POST /api/alpha-execute   — scan + execute all viable trades (paper)
// GET  /api/alpha-execute   — get current paper portfolio
//
// This runs the full pipeline:
//   Scan markets → Alpha engine → Preflight checks → Paper trade → Track P&L

import type { NextApiRequest, NextApiResponse } from 'next'

import { polymarketAPI } from '@/polymarket-api'
import { computeAlphaDecision, rankOpportunities, type AlphaDecision } from '../../src/engines/alpha-engine'
import { executeDecisions, markPaperPositions, getPaperPortfolio } from '../../src/risk/executor'
import { pLimit } from '@/utils'
import { cache } from '@/cache'

const SCAN_CONCURRENCY = 4

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method === 'GET') {
    // Return current paper portfolio
    const portfolio = getPaperPortfolio()
    return res.status(200).json({
      success: true,
      portfolio: {
        positions: portfolio.positions.map(p => ({
          tokenId: p.tokenId,
          market: p.marketTitle,
          side: p.side,
          entryPrice: p.entryPrice,
          shares: round(p.sizeShares, 2),
          notionalUsd: round(p.notionalUsd, 2),
          currentPrice: p.currentPrice != null ? round(p.currentPrice, 4) : null,
          unrealizedPnl: p.unrealizedPnlUsd != null ? round(p.unrealizedPnlUsd, 2) : null,
          entryTime: new Date(p.entryTime).toISOString(),
        })),
        totalPnlUsd: round(portfolio.totalPnlUsd, 2),
        totalExposureUsd: round(portfolio.totalExposureUsd, 2),
        positionCount: portfolio.positionCount,
        recentTrades: portfolio.history.slice(-20).map(r => ({
          status: r.status,
          side: r.intent.side,
          tokenId: r.intent.tokenId,
          price: round(r.fillPrice ?? r.intent.price, 4),
          shares: round(r.fillSize ?? r.intent.sizeShares, 2),
          notionalUsd: round(r.intent.notionalUsd, 2),
          edgeCents: round(r.intent.expectedEdgeCents, 1),
          rejectedBy: r.rejectedBy,
          rejectionReason: r.rejectionReason,
          time: new Date(r.resultAt).toISOString(),
        })),
      },
    })
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  const startMs = Date.now()

  try {
    const limit = Math.min(100, Number(req.query.limit) || 50)

    // Fetch markets
    let markets: Awaited<ReturnType<typeof polymarketAPI.getMarkets>>['markets'] = []
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await polymarketAPI.getMarkets({
        limit: Math.min(200, limit * 3),
        active: true,
        closed: false,
        orderBy: 'volumeAll',
        ascending: false,
      })
      markets = result.markets
      if (markets.length > 0) break
      if (attempt < 2) await new Promise(r => setTimeout(r, 500 * (attempt + 1)))
    }

    if (markets.length === 0) {
      return res.status(200).json({
        success: false,
        error: 'Could not fetch markets — Gamma API may be temporarily down',
      })
    }

    const eligible = markets.filter(m =>
      m.clobTokenIds?.length >= 1 && !m.closed && !m.archived,
    ).slice(0, limit)

    // Scan all markets
    const decisions = await pLimit(
      eligible.map(market => async (): Promise<AlphaDecision | null> => {
        try {
          const tokenIds = market.clobTokenIds ?? []
          if (tokenIds.length === 0) return null

          const [yesBook, noBook] = await Promise.all([
            polymarketAPI.getOrderBook(tokenIds[0]),
            tokenIds.length > 1
              ? polymarketAPI.getOrderBook(tokenIds[1])
              : Promise.resolve(null),
          ])

          const trades = await polymarketAPI.getTrades({
            market: market.conditionId,
            limit: 100,
          })

          return computeAlphaDecision({
            book: yesBook,
            trades,
            noBook,
            market: {
              conditionId: market.conditionId,
              marketId: market.id,
              slug: market.slug,
              title: market.title,
              question: market.question,
              volume24hr: market.volume24hr,
              liquidity: market.liquidity,
              endDate: market.endDate,
              outcomes: market.outcomes,
            },
            endDate: market.endDate,
            relatedOutcomePrices: market.outcomePrices,
            currentOutcomeIndex: 0,
          })
        } catch {
          return null
        }
      }),
      SCAN_CONCURRENCY,
    )

    const validDecisions = decisions.filter((d): d is AlphaDecision => d !== null)

    // Execute (paper trade) all viable decisions
    const executionLog = executeDecisions(validDecisions)

    // Mark positions with current fair values
    const marks = new Map<string, number>()
    for (const d of validDecisions) {
      marks.set(d.tokenId, d.fairValue.fairValue)
    }
    markPaperPositions(marks)

    const portfolio = getPaperPortfolio()
    const elapsed = Date.now() - startMs

    res.status(200).json({
      success: true,
      execution: {
        marketsScanned: validDecisions.length,
        viableFound: executionLog.intents.length,
        executed: executionLog.results.filter(r => r.status === 'PAPER').length,
        rejected: executionLog.results.filter(r => r.status === 'REJECTED').length,
        elapsedMs: elapsed,
        results: executionLog.results.map(r => ({
          market: r.intent.decision.marketTitle,
          status: r.status,
          side: r.intent.side,
          price: round(r.intent.price, 4),
          shares: round(r.intent.sizeShares, 2),
          notionalUsd: round(r.intent.notionalUsd, 2),
          edgeCents: round(r.intent.expectedEdgeCents, 1),
          rejectedBy: r.rejectedBy,
          rejectionReason: r.rejectionReason,
        })),
      },
      portfolio: {
        totalPnlUsd: round(portfolio.totalPnlUsd, 2),
        totalExposureUsd: round(portfolio.totalExposureUsd, 2),
        positionCount: portfolio.positionCount,
        positions: portfolio.positions.map(p => ({
          market: p.marketTitle,
          side: p.side,
          entryPrice: round(p.entryPrice, 4),
          shares: round(p.sizeShares, 2),
          notionalUsd: round(p.notionalUsd, 2),
          unrealizedPnl: p.unrealizedPnlUsd != null ? round(p.unrealizedPnlUsd, 2) : null,
        })),
      },
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[alpha-execute] error:', msg)
    res.status(500).json({ success: false, error: msg })
  }
}

function round(v: number, d: number): number {
  const f = 10 ** d
  return Math.round(v * f) / f
}
