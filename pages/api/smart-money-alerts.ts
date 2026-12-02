import type { NextApiRequest, NextApiResponse } from 'next'
import { getSmartMoneyTracker } from '../../src/engines/smart-money-tracker'
import { createSuccessResponse, createErrorResponse } from '../../utils'

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== 'GET') {
    return res.status(405).json(createErrorResponse('Method not allowed'))
  }

  try {
    const tracker = getSmartMoneyTracker()

    // Auto-start on first request
    if (!tracker.isRunning()) {
      await tracker.start()
    }

    const limit = Math.min(
      Math.max(parseInt(String(req.query.limit ?? '50'), 10) || 50, 1),
      100,
    )

    const alerts = tracker.getAlerts(limit)
    const status = tracker.getStatus()
    const trackedWallets = tracker.getTrackedWallets()

    return res.status(200).json(
      createSuccessResponse({
        alerts,
        meta: {
          alertCount: alerts.length,
          totalAlerts: status.alertCount,
          trackedWalletCount: status.trackedWallets,
          lastPollTime: status.lastPollTime,
          pollIntervalMs: status.pollIntervalMs,
          trackerRunning: status.running,
        },
        trackedWallets: trackedWallets.map((w) => ({
          wallet: w.wallet,
          username: w.username,
          source: w.source,
          smartMoneyScore: w.smartMoneyScore,
          pnl: w.pnl,
        })),
      }),
    )
  } catch (err) {
    console.error('[smart-money-alerts]', err)
    return res.status(500).json(
      createErrorResponse(
        err instanceof Error ? err.message : 'Internal server error',
      ),
    )
  }
}
