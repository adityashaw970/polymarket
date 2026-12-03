import type { NextApiRequest, NextApiResponse } from 'next'
import { polymarketAPI } from '../../polymarket-api'
import { getLeaderSeries, getSnapshotSeries } from '@/store/db'
import { getClobFeed } from '@/clob-ws'
import { evaluateCryptoMarket } from '@/external/crypto-oracle'
import {
  buildCryptoLeaderCurve,
  buildEsportsSiblingLeaderCurve,
  type CryptoKlinePoint,
  type LeaderSeriesPayload,
  type ParentMarketRelation,
} from '@/engines/leader-curve'

export interface PriceHistoryPoint {
  t: number
  p: number
  fv?: number
}

export interface ImbalanceHistoryPoint {
  t: number
  imb: number
  micro?: number
  microDeltaCents?: number
  spread?: number
  bidUsd?: number
  askUsd?: number
  fv?: number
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
  /** Real external causal leader curves from t_0 -> NOW (Binance spot, Esports liquid parent, 1s SQLite sharp odds/score). */
  leaderSeries?: LeaderSeriesPayload[]
  cryptoModel?: {
    asset: string
    currentPrice: number
    strikePrice: number
    computedProbability: number
    edgeCents: number
  } | null
  error?: string
}

const BINANCE_SYMBOLS: Record<string, { sym: string; vol: number }> = {
  BTC: { sym: 'BTCUSDT', vol: 0.65 },
  BITCOIN: { sym: 'BTCUSDT', vol: 0.65 },
  ETH: { sym: 'ETHUSDT', vol: 0.75 },
  ETHEREUM: { sym: 'ETHUSDT', vol: 0.75 },
  SOL: { sym: 'SOLUSDT', vol: 1.0 },
  SOLANA: { sym: 'SOLUSDT', vol: 1.0 },
  XRP: { sym: 'XRPUSDT', vol: 0.9 },
  DOGE: { sym: 'DOGEUSDT', vol: 1.1 },
  BNB: { sym: 'BNBUSDT', vol: 0.7 },
}

async function fetchBinanceKlines(
  symbol: string,
  mode: 'all' | 'game' | 'live',
): Promise<CryptoKlinePoint[]> {
  const interval = mode === 'live' ? '1m' : mode === 'game' ? '5m' : '1h'
  const limit = mode === 'live' ? 90 : mode === 'game' ? 90 : 168
  const hosts = ['https://api.binance.com', 'https://api.binance.us']

  for (const host of hosts) {
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 3_500)
      const resp = await fetch(
        `${host}/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}`,
        { signal: controller.signal },
      )
      clearTimeout(timer)
      if (!resp.ok) continue
      const rows = (await resp.json()) as unknown[]
      if (!Array.isArray(rows) || rows.length === 0) continue
      const out: CryptoKlinePoint[] = []
      for (const row of rows) {
        if (!Array.isArray(row) || row.length < 5) continue
        const openTime = Number(row[0])
        const closePrice = Number(row[4])
        if (Number.isFinite(openTime) && Number.isFinite(closePrice) && closePrice > 0) {
          out.push({ t: openTime, close: closePrice })
        }
      }
      if (out.length > 0) return out
    } catch {
      // try fallback host
    }
  }
  return []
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

        // Preserve exact ms-timestamp orderbook telemetry snapshots from SQLite across all modes
        const rawImb: ImbalanceHistoryPoint[] = []
        for (const s of dbSnaps) {
          if (Number.isFinite(s.ts) && Number.isFinite(s.imbTop10)) {
            rawImb.push({
              t: s.ts,
              imb: Math.max(-1, Math.min(1, s.imbTop10)),
              micro: Number.isFinite(s.microPrice) && s.microPrice > 0 && s.microPrice < 1 ? s.microPrice : undefined,
              spread: Number.isFinite(s.spread) && s.spread >= 0 ? s.spread : undefined,
              bidUsd: Number.isFinite(s.bidUsd10) && s.bidUsd10 >= 0 ? s.bidUsd10 : undefined,
              askUsd: Number.isFinite(s.askUsd10) && s.askUsd10 >= 0 ? s.askUsd10 : undefined,
              fv: Number.isFinite(s.fairValue) && s.fairValue > 0 && s.fairValue < 1 ? s.fairValue : undefined,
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

          // Append exact-ms live top-10 imbalance + microprice/spread/depth reading
          const wsBidSize = wsReading.book.bids.slice(0, 10).reduce((s, l) => s + l.size, 0)
          const wsAskSize = wsReading.book.asks.slice(0, 10).reduce((s, l) => s + l.size, 0)
          const wsBidUsd = wsReading.book.bids.slice(0, 10).reduce((s, l) => s + l.price * l.size, 0)
          const wsAskUsd = wsReading.book.asks.slice(0, 10).reduce((s, l) => s + l.price * l.size, 0)
          const b1 = wsReading.book.bids[0]?.size ?? 0
          const a1 = wsReading.book.asks[0]?.size ?? 0
          const wsMicro = b1 + a1 > 0 ? (bestBid * a1 + bestAsk * b1) / (b1 + a1) : undefined
          const wsTot = wsBidSize + wsAskSize
          if (wsTot > 0 && Number.isFinite(wsReading.book.timestamp)) {
            const wsImb = Math.max(-1, Math.min(1, (wsBidSize - wsAskSize) / wsTot))
            const lastImbTs = rawImb.length > 0 ? rawImb[rawImb.length - 1].t : 0
            if (wsReading.book.timestamp > lastImbTs) {
              rawImb.push({
                t: wsReading.book.timestamp,
                imb: wsImb,
                micro: wsMicro,
                spread: Number.isFinite(spread) && spread >= 0 ? spread : undefined,
                bidUsd: wsBidUsd,
                askUsd: wsAskUsd,
              })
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

    // ── Build Real External Causal Leader Curves from t_0 -> NOW ───────────────
    const leaderSeries: LeaderSeriesPayload[] = []

    // 1. Crypto Leader Curve: Historical Binance Klines -> Exact Digital Option / TWAP Prob Curve
    if (cryptoModel) {
      const meta = BINANCE_SYMBOLS[cryptoModel.asset.toUpperCase()]
      if (meta) {
        const klines = await fetchBinanceKlines(meta.sym, mode)
        if (klines.length >= 2) {
          const isAbove = !/\b(below|under|dip|drop|down)\b/i.test(`${question} ${title}`)
          const endMs = endDate ? Date.parse(endDate) : NaN
          const pts = buildCryptoLeaderCurve({
            klines,
            strikePrice: cryptoModel.strikePrice,
            endDateMs: Number.isFinite(endMs) ? endMs : null,
            isAboveStrike: isAbove,
            defaultAnnualVol: meta.vol,
          })
          if (pts.length >= 2) {
            leaderSeries.push({
              id: `binance_${meta.sym}`,
              label: `Binance ${meta.sym} Spot → Digital %`,
              kind: 'crypto_binance',
              detail: `Historical Binance ${mode === 'live' ? '1m' : mode === 'game' ? '5m' : '1h'} spot klines + live <50ms WS vs $${cryptoModel.strikePrice.toLocaleString()} strike`,
              points: pts,
            })
          }
        }
      }
    }

    // 2. Esports Liquid Parent Market Implied Curve (t_0 -> NOW): e.g. Match Winner -> Map N / O/U 2.5 / Handicap -1.5
    const parentToken = String(req.query.parentToken ?? '').trim()
    const parentRelation = String(req.query.parentRelation ?? '').trim() as ParentMarketRelation
    const parentInvert = String(req.query.parentInvert ?? '') === '1'
    const parentLabel = String(req.query.parentLabel ?? 'Parent Market').trim()
    const bestOf = Number(req.query.bestOf ?? 3) || 3
    const parentLine = req.query.parentLine != null && req.query.parentLine !== '' ? Number(req.query.parentLine) : undefined

    if (parentToken && parentToken !== tokenIds[0] && parentRelation) {
      try {
        const parentHist = await polymarketAPI.getPriceHistory({
          tokenId: parentToken,
          interval: cfg.interval,
          fidelity: cfg.fidelity,
        })
        const rawParentPts = parentHist
          .filter((pt) => Number.isFinite(pt.timestamp) && Number.isFinite(pt.price) && pt.price > 0.001 && pt.price < 0.999)
          .map((pt) => ({ t: Math.round(pt.timestamp / 1000) * 1000, p: pt.price }))
        if (rawParentPts.length >= 2) {
          const impliedPts = buildEsportsSiblingLeaderCurve({
            parentPoints: rawParentPts,
            relation: parentRelation,
            bestOf,
            line: parentLine,
            invertParent: parentInvert,
          })
          if (impliedPts.length >= 2) {
            leaderSeries.push({
              id: `sibling_${parentToken.slice(0, 10)}`,
              label: `${parentLabel} → Implied Curve`,
              kind: 'esports_sibling',
              detail: `Bo${bestOf} series-tree mathematical inversion of liquid ${parentLabel} history (t₀ → NOW)`,
              points: impliedPts,
            })
          }
        }
      } catch {
        // parent market history optional
      }
    }

    // 3. Recorded 1s SQLite External Leader Series (Sharp Sportsbook Odds, Live Score DP, Crypto WS)
    const primaryTokenId = tokenIds[0]
    if (primaryTokenId) {
      const dbLeaderRows = getLeaderSeries(primaryTokenId, cfg.lookbackMs, 1500)
      const bySource = new Map<string, { label: string; kind: LeaderSeriesPayload['kind']; points: Array<{ t: number; p: number; spot?: number }> }>()
      for (const r of dbLeaderRows) {
        let entry = bySource.get(r.source)
        if (!entry) {
          entry = {
            label: r.label || r.source,
            kind: r.source,
            points: [],
          }
          bySource.set(r.source, entry)
        }
        entry.points.push({
          t: r.ts,
          p: r.prob,
          spot: r.spot != null ? r.spot : undefined,
        })
      }
      for (const [src, entry] of bySource.entries()) {
        if (entry.points.length < 2) continue
        // Avoid duplicating Binance curve if klines already built a denser full-history curve
        if (src === 'crypto_binance' && leaderSeries.some((s) => s.kind === 'crypto_binance')) continue
        leaderSeries.push({
          id: `db_${src}`,
          label: `${entry.label} (1s Recorder)`,
          kind: entry.kind,
          detail: `${entry.points.length} SQLite recorded external leader ticks`,
          points: entry.points,
        })
      }
    }

    return res.status(200).json({
      success: true,
      mode,
      tokens: seriesList,
      leaderSeries,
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
