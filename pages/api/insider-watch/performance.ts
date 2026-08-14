import { NextApiRequest, NextApiResponse } from 'next'
import { getPaperTrader } from '@/paper-trader'

/**
 * Simulated (paper) performance of the insider-copy strategy.
 * GET /api/insider-watch/performance
 *
 * Returns the ledger scorecard: hit-rate, net P&L, ROI, open/unrealized
 * marks, the calibration table (does a higher insider score win more often?),
 * and the per-wallet validated track record (the InsiderTrackRecord feedback
 * loop). All simulated — no cash is at risk and nothing here places orders.
 */
export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.status(405).end()
    return
  }
  const ledger = getPaperTrader()
  res.status(200).json({
    success: true,
    timestamp: Date.now(),
    stats: ledger.getStats(),
    positions: ledger.listPositions().slice(0, 50),
  })
}
