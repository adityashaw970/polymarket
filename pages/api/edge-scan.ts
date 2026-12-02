import type { NextApiRequest, NextApiResponse } from 'next'
import { polymarketAPI } from '../../polymarket-api'
import { cache, CACHE_TTL } from '../../cache'
import { createSuccessResponse, createErrorResponse } from '../../utils'
import { computeEdgeSignal, type EdgeDetectorResult } from '@/engines/edge-detector'
import type { APIResponse } from '../../types'

interface EdgeScanResponse {
  tokenId: string
  edge: EdgeDetectorResult
  computedAt: string
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<APIResponse<EdgeScanResponse>>
) {
  if (req.method !== 'GET') return res.status(405).json(createErrorResponse('Method not allowed'))

  const tokenId = req.query.tokenId as string
  const conditionId = req.query.conditionId as string

  if (!tokenId) return res.status(400).json(createErrorResponse('tokenId required'))

  try {
    // Check cache first (1s TTL)
    const cacheKey = `edge-scan:${tokenId}`
    const cached = cache.get<EdgeScanResponse>(cacheKey)
    if (cached) return res.status(200).json(createSuccessResponse(cached))

    // Fetch data in parallel
    const [bookRes, tradesRes] = await Promise.allSettled([
      polymarketAPI.getOrderBook(tokenId),
      conditionId ? polymarketAPI.getTrades({ market: conditionId, limit: 200 }) : Promise.resolve([]),
    ])

    const book = bookRes.status === 'fulfilled' ? bookRes.value : null
    if (!book) return res.status(503).json(createErrorResponse('Orderbook unavailable'))

    const trades = tradesRes.status === 'fulfilled' ? tradesRes.value : []
    const tokenTrades = trades.filter(t => !t.asset || t.asset === tokenId)

    // Compute edge
    const edge = computeEdgeSignal({ book, trades: tokenTrades })

    const response: EdgeScanResponse = {
      tokenId,
      edge,
      computedAt: new Date().toISOString(),
    }

    cache.set(cacheKey, response, 1_000)
    return res.status(200).json(createSuccessResponse(response))
  } catch (error) {
    console.error('Edge scan error:', error)
    return res.status(500).json(createErrorResponse(error instanceof Error ? error.message : 'Internal server error'))
  }
}
