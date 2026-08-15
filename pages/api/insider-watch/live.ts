import type { NextApiRequest, NextApiResponse } from 'next'

import { getLargeVolumePoller } from '@/live-insider-poller'
import { LARGE_VOLUME_DEFAULTS } from '@/constants'
import type { LargeTrade } from '@/types'

/**
 * GET /api/insider-watch/live
 *
 * Server-Sent Events stream of live LARGE trades — real fills observed on
 * Polymarket's global trades feed whose SHARE size is at/above the requested
 * threshold. Each `trade` event is one real fill. There is no scoring and no
 * simulation: this is a pure large-volume feed.
 *
 * Query params:
 *   ?minShares=<n>  only stream fills of at least this many shares
 *                   (default 10000; the UI offers 10000 / 50000 / 100000)
 *
 * Usage from the frontend:
 *   const es = new EventSource('/api/insider-watch/live?minShares=50000')
 *   es.addEventListener('trade', (e) => { const t: LargeTrade = JSON.parse(e.data) })
 */
export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.status(405).end()
    return
  }

  // Prevent socket timeout for long-lived SSE connections.
  res.socket?.setTimeout(0)

  const requested = Number.parseInt((req.query.minShares as string) ?? '', 10)
  const minShares =
    Number.isFinite(requested) && requested > 0 ? requested : LARGE_VOLUME_DEFAULTS.MIN_SHARES

  // Registering our threshold lets the shared poller lower its emit floor if we
  // want a smaller one than any current subscriber.
  const poller = getLargeVolumePoller({ minShares })

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
    'X-Accel-Buffering': 'no', // disable nginx buffering if present
  })
  res.write('retry: 3000\n\n')

  // The shared poller floor may be lower than ours (another subscriber wants
  // smaller trades), so filter to this connection's exact threshold.
  const sendTrade = (trade: LargeTrade) => {
    if (trade.sharesTraded < minShares) return
    res.write(`event: trade\ndata: ${JSON.stringify(trade)}\n\n`)
  }

  poller.on('trade', sendTrade)
  poller.addSubscriber()

  const heartbeat = setInterval(() => {
    res.write(': heartbeat\n\n')
  }, 15_000)

  req.on('close', () => {
    clearInterval(heartbeat)
    poller.off('trade', sendTrade)
    poller.removeSubscriber()
    res.end()
  })
}

export const config = {
  api: {
    responseLimit: false,
  },
}
