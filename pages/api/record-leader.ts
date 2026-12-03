import type { NextApiRequest, NextApiResponse } from 'next'
import { recordLeaderTick, type LeaderTickRow } from '@/store/db'

const ALLOWED_SOURCES = new Set<LeaderTickRow['source']>([
  'crypto_binance',
  'sharp_odds',
  'live_score',
  'esports_sibling',
])

export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' })
  }

  try {
    const rawItems = Array.isArray(req.body?.ticks) ? req.body.ticks : [req.body]
    let recorded = 0
    for (const item of rawItems.slice(0, 12)) {
      if (!item || typeof item !== 'object') continue
      const tokenId = String(item.tokenId ?? '').trim()
      const source = String(item.source ?? '').trim() as LeaderTickRow['source']
      const label = String(item.label ?? source).trim().slice(0, 80)
      const prob = Number(item.prob)
      const ts = Number(item.ts) || Date.now()
      const spot = item.spot != null ? Number(item.spot) : null

      if (!tokenId || !ALLOWED_SOURCES.has(source)) continue
      if (!Number.isFinite(prob) || prob <= 0.001 || prob >= 0.999) continue

      if (recordLeaderTick({ tokenId, ts, source, label, prob, spot })) {
        recorded += 1
      }
    }

    return res.status(200).json({ success: true, recorded })
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}
