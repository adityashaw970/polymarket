import type { NextApiRequest, NextApiResponse } from 'next'
import { polymarketAPI } from '../../polymarket-api'
import { getSnapshotSeries } from '@/store/db'
import { getClobFeed } from '@/clob-ws'
import { evaluateCryptoMarket } from '@/external/crypto-oracle'

export interface PriceHistoryPoint {
  t: number
  p: number
  fv?: number
}

export interface ImbalanceHistoryPoint {
  t: number
  imb: number
}

export interface TokenHistorySeries {
  tokenId: string
  points: PriceHistoryPoint[]
  imbalancePoints?: ImbalanceHistoryPoint[]
}

export interface PriceHistoryApiResponse {
  success: boolean
  mode: 'all' | 'game' | 'live'
  tokens: TokenHistorySeries[]
  cryptoModel?: {
    asset: string
    currentPrice: number
    strikePrice: number
    computedProbability: number
    edgeCents: number
  } | null
  error?: string
}

const MODE_CONFIG = {
  all: { interval: 'max' as const, fidelity: 60, lookbackMs: 7 * 86400_000, bucketMs: 300_000 },
  game: { interval: '6h' as const, fidelity: 5, lookbackMs: 6 * 3600_000, bucketMs: 60_000 },
  live: { interval: '1h' as const, fidelity: 1, lookbackMs: 3600_000, bucketMs: 15_000 },
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<PriceHistoryApiResponse>,
) {
  if (req.method !== 'GET') {
    return res.status(405).json({ success: false, mode: 'game', tokens: [], error: 'Method not allowed' })
  }

  const rawTokens = String(req.query.tokens ?? '').trim()
  const tokenIds = rawTokens.split(',').map(s => s.trim()).filter(Boolean).slice(0, 4)
  const rawMode = String(req.query.mode ?? 'game').toLowerCase()
  const mode: 'all' | 'game' | 'live' = rawMode === 'all' ? 'all' : rawMode === 'live' ? 'live' : 'game'
  const cfg = MODE_CONFIG[mode]

  if (tokenIds.length === 0) {
    return res.status(400).json({ success: false, mode, tokens: [], error: 'Missing tokens query param' })
  }

  try {
    const feed = getClobFeed()
    const seriesList = await Promise.all(
      tokenIds.map(async (tokenId): Promise<TokenHistorySeries> => {
        const [clobHistory, dbSnaps] = await Promise.all([
          polymarketAPI.getPriceHistory({
            tokenId,
            interval: cfg.interval,
            fidelity: cfg.fidelity,
          }).catch(() => []),
          Promise.resolve(getSnapshotSeries(tokenId, cfg.lookbackMs, 2000)),
        ])

        const byBucket = new Map<number, PriceHistoryPoint>()
        let lastClobTs = 0

        for (const pt of clobHistory) {
          if (Number.isFinite(pt.timestamp) && Number.isFinite(pt.price) && pt.price >= 0 && pt.price <= 1) {
            const ts = Math.round(pt.timestamp / 1000) * 1000
            if (ts > lastClobTs) lastClobTs = ts
            byBucket.set(ts, { t: ts, p: pt.price })
          }
        }

        // Preserve exact ms-timestamp orderbook imbalance snapshots from SQLite across all modes
        const rawImb: ImbalanceHistoryPoint[] = []
        for (const s of dbSnaps) {
          if (Number.isFinite(s.ts) && Number.isFinite(s.imbTop10)) {
            rawImb.push({
              t: s.ts,
              imb: Math.max(-1, Math.min(1, s.imbTop10)),
            })
          }
        }

        // In `live` mode, only append bucketed local snapshots strictly AFTER the last CLOB bar
        // (and prefer fairValue when spread > 10c so thin-book top-of-book flickers never zigzag).
        if (mode === 'live') {
          for (const s of dbSnaps) {
            if (!Number.isFinite(s.ts) || s.ts <= lastClobTs) continue
            const price = s.spread > 0.10
              ? (Number.isFinite(s.fairValue) ? s.fairValue : s.mid)
              : s.mid
            if (!Number.isFinite(price) || price <= 0 || price >= 1) continue
            if (s.spread > 0.50 && Math.abs(price - 0.5) < 0.02) continue
            const bucket = Math.floor(s.ts / cfg.bucketMs) * cfg.bucketMs
            byBucket.set(bucket, {
              t: bucket,
              p: price,
              fv: Number.isFinite(s.fairValue) ? s.fairValue : undefined,
            })
          }
        }

        // Append latest live WS reading only if spread is tight (<= 10c) and consistent
        const wsReading = feed.getBook(tokenId)
        if (wsReading && wsReading.book.bids.length > 0 && wsReading.book.asks.length > 0) {
          const bestBid = wsReading.book.bids[0].price
          const bestAsk = wsReading.book.asks[0].price
          const spread = bestAsk - bestBid
          const lastBar = lastClobTs > 0 ? byBucket.get(lastClobTs)?.p ?? null : null
          const wsPrice = spread <= 0.10
            ? (bestBid + bestAsk) / 2
            : (wsReading.lastTradePrice != null && (lastBar == null || Math.abs(wsReading.lastTradePrice - lastBar) <= 0.15)
                ? wsReading.lastTradePrice
                : null)
          if (wsPrice != null && Number.isFinite(wsPrice) && wsPrice > 0 && wsPrice < 1) {
            const ts = Math.max(lastClobTs + 1000, Math.floor(wsReading.book.timestamp / cfg.bucketMs) * cfg.bucketMs)
            byBucket.set(ts, { t: ts, p: wsPrice })
          }

          // Append exact-ms live top-10 imbalance reading
          const wsBidSize = wsReading.book.bids.slice(0, 10).reduce((s, l) => s + l.size, 0)
          const wsAskSize = wsReading.book.asks.slice(0, 10).reduce((s, l) => s + l.size, 0)
          const wsTot = wsBidSize + wsAskSize
          if (wsTot > 0 && Number.isFinite(wsReading.book.timestamp)) {
            const wsImb = Math.max(-1, Math.min(1, (wsBidSize - wsAskSize) / wsTot))
            const lastImbTs = rawImb.length > 0 ? rawImb[rawImb.length - 1].t : 0
            if (wsReading.book.timestamp > lastImbTs) {
              rawImb.push({ t: wsReading.book.timestamp, imb: wsImb })
            }
          }
        }

        const points = [...byBucket.values()].sort((a, b) => a.t - b.t)
        const maxPts = 280
        const finalPoints = points.length <= maxPts
          ? points
          : points.filter((_, idx) => idx % Math.ceil(points.length / maxPts) === 0 || idx === points.length - 1)

        // Keep full ms resolution on recent samples (last 200) while evenly bounding older points
        const sortedImb = rawImb.sort((a, b) => a.t - b.t)
        let finalImbPoints = sortedImb
        if (sortedImb.length > 360) {
          const head = sortedImb.slice(0, sortedImb.length - 200)
          const tail = sortedImb.slice(-200)
          const stride = Math.ceil(head.length / 160)
          finalImbPoints = [
            ...head.filter((_, idx) => idx % stride === 0),
            ...tail,
          ]
        }

        return { tokenId, points: finalPoints, imbalancePoints: finalImbPoints }
      }),
    )

    // Optional Crypto Oracle evaluation when market metadata is supplied
    let cryptoModel: PriceHistoryApiResponse['cryptoModel'] = null
    const title = String(req.query.title ?? '')
    const question = String(req.query.question ?? '')
    const endDate = String(req.query.endDate ?? '')
    const firstPrice = seriesList[0]?.points[seriesList[0].points.length - 1]?.p
    if (title || question) {
      const evalRes = evaluateCryptoMarket({
        title,
        question,
        outcomePrices: firstPrice != null ? [firstPrice, 1 - firstPrice] : [0.5, 0.5],
        endDate,
      })
      if (evalRes) {
        cryptoModel = {
          asset: evalRes.asset,
          currentPrice: evalRes.currentPrice,
          strikePrice: evalRes.strikePrice,
          computedProbability: evalRes.computedProbability,
          edgeCents: evalRes.edgeCents,
        }
      }
    }

    return res.status(200).json({
      success: true,
      mode,
      tokens: seriesList,
      cryptoModel,
    })
  } catch (err) {
    return res.status(500).json({
      success: false,
      mode,
      tokens: [],
      error: err instanceof Error ? err.message : 'Failed to fetch price history',
    })
  }
}
