import type { NextApiRequest, NextApiResponse } from 'next'

import { getInsiderPoller } from '@/live-insider-poller'
import type { LiveInsiderSignal } from '@/types'

/**
 * GET /api/insider-watch/live
 *
 * Server-Sent Events stream of live LiveInsiderSignal objects. Each event
 * is a single flagged trade (insiderScore >= threshold) as it happens.
 *
 * Query params:
 *   ?markets=<conditionId,conditionId,...>  — explicit markets to watch
 *   ?topN=<n>                               — auto-watch top-N by volume (default 25)
 *   ?threshold=<0-100>                      — minimum insiderScore to emit (default 60)
 *   ?minSize=<usd>                          — ignore trades below this size (default 250)
 *
 * Usage from the frontend:
 *   const es = new EventSource('/api/insider-watch/live')
 *   es.onmessage = (e) => { const signal: LiveInsiderSignal = JSON.parse(e.data) }
 */
export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.status(405).end()
    return
  }

  // Prevent socket timeout for long-lived SSE connections
  res.socket?.setTimeout(0)

  const conditionIds =
    typeof req.query.markets === 'string' && req.query.markets.length > 0
      ? req.query.markets.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined
  const autoWatchTopN = req.query.topN ? Number.parseInt(req.query.topN as string, 10) : undefined
  const scoreThreshold = req.query.threshold ? Number.parseInt(req.query.threshold as string, 10) : undefined
  const minTradeSize = req.query.minSize ? Number.parseInt(req.query.minSize as string, 10) : undefined

  const poller = getInsiderPoller({ conditionIds, autoWatchTopN, scoreThreshold, minTradeSize })

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
    'X-Accel-Buffering': 'no', // disable nginx buffering if present
  })
  res.write('retry: 3000\n\n')

  const sendSignal = (signal: LiveInsiderSignal) => {
    if (scoreThreshold !== undefined && !Number.isNaN(scoreThreshold) && signal.insiderScore < scoreThreshold) {
      return
    }
    if (minTradeSize !== undefined && !Number.isNaN(minTradeSize) && signal.totalCost < minTradeSize) {
      return
    }
    res.write(`event: signal\ndata: ${JSON.stringify(signal)}\n\n`)
  }

  const sendError = (err: unknown) => {
    const message = err instanceof Error ? err.message : 'Unknown error'
    res.write(`event: poll-error\ndata: ${JSON.stringify({ message })}\n\n`)
  }

  poller.on('signal', sendSignal)
  poller.on('error', sendError)
  poller.addSubscriber()

  const heartbeat = setInterval(() => {
    res.write(': heartbeat\n\n')
  }, 15_000)

  req.on('close', () => {
    clearInterval(heartbeat)
    poller.off('signal', sendSignal)
    poller.off('error', sendError)
    poller.removeSubscriber()
    res.end()
  })
}

export const config = {
  api: {
    responseLimit: false,
  },
}