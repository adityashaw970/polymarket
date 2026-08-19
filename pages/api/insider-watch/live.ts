import type { NextApiRequest, NextApiResponse } from 'next'

import { getLargeVolumePoller, getRecentLargeBuys } from '@/live-insider-poller'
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
  // smaller trades), so filter to this connection's exact threshold. BUY only:
  // a SELL in a prediction market presupposes an earlier BUY, so buys are the
  // entry signal — sells are never streamed.
  let closed = false
  const sendTrade = (trade: LargeTrade) => {
    if (closed) return // the async backfill may resolve after the client left
    if (trade.side !== 'BUY') return
    if (trade.sharesTraded < minShares) return
    res.write(`event: trade\ndata: ${JSON.stringify(trade)}\n\n`)
  }

  poller.on('trade', sendTrade)
  poller.addSubscriber()

  // Backfill: replay RECENT large BUYs so the panel shows PAST fills on connect,
  // not just ones observed after this SSE connection opened. Oldest-first, so
  // the client's prepend leaves the newest on top. Route-level and independent
  // of the poller's dedupe set, so it never suppresses live emission to other
  // subscribers; the client dedupes any overlap by row key.
  void getRecentLargeBuys(minShares, {})
    .then((history) => {
      for (const trade of history) sendTrade(trade)
    })
    .catch(() => {
      // Honest: a failed backfill just means no history this connection — the
      // live stream still flows. Never fabricate past trades.
    })

  const heartbeat = setInterval(() => {
    res.write(': heartbeat\n\n')
  }, 15_000)

  req.on('close', () => {
    closed = true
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
