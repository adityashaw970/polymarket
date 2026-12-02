'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { API_ENDPOINTS } from '../constants'
import { BookMicrostructureTracker } from '../engines/orderbook-microstructure'
import { clamp, computeQuantLeadProjection, mergeComplementBook } from '../engines/quant-alpha'
import { RobustImbalanceTracker } from '../engines/robust-imbalance'

export interface LiveLevel {
  price: number
  size: number
}

export interface LiveTradeTick {
  tokenId: string
  price: number
  size: number
  side: 'BUY' | 'SELL'
  timestamp: number
  feeRateBps?: number | null
}

export interface LiveTokenStreamState {
  tokenId: string
  bids: LiveLevel[]
  asks: LiveLevel[]
  bestBid: number
  bestAsk: number
  spread: number
  midpoint: number
  /** Size-weighted top-of-book microprice (reacts before midpoint ticks). */
  microprice: number
  /** Multi-level L1-L5 Order Flow Imbalance + pressure (-1..+1). */
  ofiScore: number
  /** Anticipatory Quant Lead Probability in logit space (Violet Line). */
  leadProb: number
  /** Confidence [0..1] of the Violet Lead projection. */
  leadConfidence: number
  /** Top signal drivers behind the Violet Lead projection. */
  leadDrivers: string[]
  /** Real-time unsigned VPIN toxicity [0..1]. */
  vpin: number
  /** Hawkes burst imbalance [-1..+1]. */
  hawkesImbalance: number
  /** Quote-pull / cancel asymmetry [-1..+1] (+ = asks pulling faster). */
  cancelSkew: number
  /** Spoof trap intensities [0..1]. */
  bidSpoofScore: number
  askSpoofScore: number
  /** Hidden iceberg absorption direction. */
  absorptionDir: 'BUY' | 'SELL' | 'NONE'
  imbalance: number
  /** Spoof-resistant weighted imbalance ∈ [-1, 1]. */
  robustImbalance: number
  /** Microprice minus midpoint in cents (bounded inside ±half-spread). */
  microMinusMidCents: number
  /** Composite signal trust score ∈ [0, 1] (>= 0.5 is trusted). */
  robustTrust: number
  /** Rolling CKS Order Flow Imbalance z-score ∈ [-4, 4]. */
  ofiZScore: number
  /** Estimated share of near-mid depth from symmetric LP reward farmers ∈ [0, 1]. */
  rewardFarmShare: number
  /** Side experiencing a <500ms unfilled flash maker pull. */
  makerPullSide: 'BID' | 'ASK' | 'NONE'
  lastTradePrice: number | null
  tickSize: number | null
  /** Live taker fee rate in bps observed from WS `last_trade_price` frames (`null` until observed). */
  feeRateBps: number | null
  recentTrades: LiveTradeTick[]
  updatedAt: number
  venueTs: number
  /** Timestamp (ms) when BBO or near-touch liquidity meaningfully moved. */
  lastBookMoveAt: number | null
}

export interface PolymarketStreamStats {
  connected: boolean
  framesReceived: number
  lastFrameAt: number | null
  /** Measured venue-to-client clock delta / update interval in ms. */
  lastLatencyMs: number | null
  /** Frames received over the trailing 1 second. */
  framesPerSec: number
}

interface InternalBook {
  bids: Map<number, number>
  asks: Map<number, number>
  bestBid: number | null
  bestAsk: number | null
  lastTradePrice: number | null
  tickSize: number | null
  feeRateBps: number | null
  recentTrades: LiveTradeTick[]
  updatedAt: number
  venueTs: number
  lastBookMoveAt?: number | null
  tracker?: BookMicrostructureTracker
  robustTracker?: RobustImbalanceTracker
  cancelSkewEma?: number
}

const WS_MARKET_URL = `${API_ENDPOINTS.WEBSOCKET}/market`
const PING_MS = 10_000
const FLUSH_MIN_MS = 50 // up to 20 updates/sec (50ms) to keep React silky-smooth

function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string' || v.length === 0) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

export function projectBook(
  tokenId: string,
  b: InternalBook,
  complement?: InternalBook | null,
): LiveTokenStreamState {
  const rawBids: LiveLevel[] = []
  const rawAsks: LiveLevel[] = []
  for (const [price, size] of b.bids) if (size > 0) rawBids.push({ price, size })
  for (const [price, size] of b.asks) if (size > 0) rawAsks.push({ price, size })
  rawBids.sort((a, c) => c.price - a.price)
  rawAsks.sort((a, c) => a.price - c.price)

  // Reconcile map levels against venue's authoritative BBO so stale crossed levels
  // from missed intermediate deltas never distort bestBid / bestAsk / midpoint.
  const hasVenueBbo =
    b.bestBid != null && b.bestAsk != null && b.bestBid > 0 && b.bestAsk < 1 && b.bestAsk > b.bestBid
  const bids = hasVenueBbo ? rawBids.filter((l) => l.price <= b.bestBid! + 1e-6) : rawBids
  const asks = hasVenueBbo ? rawAsks.filter((l) => l.price >= b.bestAsk! - 1e-6) : rawAsks

  const bestBid =
    hasVenueBbo && (!bids[0] || Math.abs(bids[0].price - b.bestBid!) > 0.005)
      ? b.bestBid!
      : (bids[0]?.price ?? b.bestBid ?? 0)
  const bestAsk =
    hasVenueBbo && (!asks[0] || Math.abs(asks[0].price - b.bestAsk!) > 0.005)
      ? b.bestAsk!
      : (asks[0]?.price ?? b.bestAsk ?? 1)
  const spread = Math.max(0, bestAsk - bestBid)
  const midpoint = bestBid > 0 && bestAsk < 1 ? (bestBid + bestAsk) / 2 : (b.lastTradePrice ?? 0.5)

  if (!b.tracker) {
    b.tracker = new BookMicrostructureTracker({ flowWindowMs: 15_000, spoofMinWallUsd: 75 })
  }
  if (!b.robustTracker) {
    b.robustTracker = new RobustImbalanceTracker()
  }

  const wsTrades = b.recentTrades.map((t) => ({
    tokenId,
    side: t.side,
    price: t.price,
    size: t.size,
    feeRateBps: t.feeRateBps ?? b.feeRateBps ?? 0,
    venueTs: t.timestamp,
    localTs: t.timestamp,
  }))

  const microReading = b.tracker.update(
    { tokenId, bids, asks, timestamp: b.updatedAt },
    wsTrades,
    b.updatedAt,
  )

  // Optional complement book (NO side in binary pair)
  let complementBook: { bids: LiveLevel[]; asks: LiveLevel[] } | null = null
  if (complement && (complement.bids.size > 0 || complement.asks.size > 0)) {
    const cBids: LiveLevel[] = []
    const cAsks: LiveLevel[] = []
    for (const [price, size] of complement.bids) if (size > 0) cBids.push({ price, size })
    for (const [price, size] of complement.asks) if (size > 0) cAsks.push({ price, size })
    cBids.sort((a, c) => c.price - a.price)
    cAsks.sort((a, c) => a.price - c.price)
    complementBook = { bids: cBids, asks: cAsks }
  }

  const mergedForRobust = mergeComplementBook({ bids, asks }, complementBook)
  const mergedMid =
    mergedForRobust.syntheticBestBid > 0 && mergedForRobust.syntheticBestAsk < 1
      ? (mergedForRobust.syntheticBestBid + mergedForRobust.syntheticBestAsk) / 2
      : midpoint

  const robust = b.robustTracker.update({
    now: b.updatedAt,
    bids: mergedForRobust.bids,
    asks: mergedForRobust.asks,
    recentTrades: b.recentTrades.map((t) => ({
      side: t.side,
      price: t.price,
      size: t.size,
      timestamp: t.timestamp,
    })),
    midpoint: mergedMid,
    spread: mergedForRobust.syntheticSpread,
  })

  const quantLead = computeQuantLeadProjection({
    bids,
    asks,
    complementBook,
    cleanOfi: microReading.netPressure,
    cancelSkew: b.cancelSkewEma ?? 0,
    bidSpoofScore: microReading.bidSpoofScore,
    askSpoofScore: microReading.askSpoofScore,
    absorptionDir: microReading.absorption.direction,
    absorptionStrength: microReading.absorption.strength,
    recentTrades: b.recentTrades.map((t) => ({
      side: t.side,
      pricePerShare: t.price,
      sharesTraded: t.size,
      timestamp: t.timestamp,
      proxyWallet: '',
    })),
    now: b.updatedAt,
  })

  // Unified OFI score reflects multi-factor pressure & spoof filtering
  const ofiScore = clamp(quantLead.compositePressure, -1, 1)

  return {
    tokenId,
    bids,
    asks,
    bestBid,
    bestAsk,
    spread,
    midpoint,
    microprice: robust.trusted ? robust.microprice : quantLead.microprice,
    ofiScore,
    leadProb: quantLead.leadProb,
    leadConfidence: quantLead.confidence,
    leadDrivers: quantLead.drivers,
    vpin: quantLead.vpin,
    hawkesImbalance: quantLead.hawkesImbalance,
    cancelSkew: b.cancelSkewEma ?? 0,
    bidSpoofScore: microReading.bidSpoofScore,
    askSpoofScore: microReading.askSpoofScore,
    absorptionDir: microReading.absorption.direction,
    imbalance: robust.robustImbalance,
    robustImbalance: robust.robustImbalance,
    microMinusMidCents: robust.microMinusMidCents,
    robustTrust: robust.trust,
    ofiZScore: robust.ofiZScore,
    rewardFarmShare: robust.rewardFarmShare,
    makerPullSide: robust.makerPullSide,
    lastTradePrice: b.lastTradePrice,
    tickSize: b.tickSize,
    feeRateBps: b.feeRateBps,
    recentTrades: [...b.recentTrades],
    updatedAt: b.updatedAt,
    venueTs: b.venueTs,
    lastBookMoveAt: b.lastBookMoveAt ?? null,
  }
}

/**
 * Pure frame processor for client WebSocket frames (`book`, `price_change`,
 * `best_bid_ask`, `last_trade_price`, `tick_size_change`).
 */
export function processMarketWsMessage(
  rawData: string,
  books: Map<string, InternalBook>,
  trackedSet: Set<string>,
  now = Date.now(),
): { touched: Set<string>; latestVenueTs: number | null } {
  const touched = new Set<string>()
  let latestVenueTs: number | null = null
  if (!rawData || rawData === 'PONG') return { touched, latestVenueTs }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawData)
  } catch {
    return { touched, latestVenueTs }
  }

  const frames = (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, unknown>>

  const ensureBook = (id: string): InternalBook => {
    let b = books.get(id)
    if (!b) {
      b = {
        bids: new Map(),
        asks: new Map(),
        bestBid: null,
        bestAsk: null,
        lastTradePrice: null,
        tickSize: null,
        feeRateBps: null,
        recentTrades: [],
        updatedAt: now,
        venueTs: now,
      }
      books.set(id, b)
    }
    return b
  }

  for (const f of frames) {
    const ev = f?.event_type
    if (ev === 'book') {
      const id = String(f.asset_id ?? '')
      if (!id || !trackedSet.has(id)) continue
      const b = ensureBook(id)
      b.bids.clear()
      b.asks.clear()
      b.bestBid = null
      b.bestAsk = null
      for (const l of (f.bids as Array<{ price: string; size: string }> | undefined) ?? []) {
        const p = num(l.price), s = num(l.size)
        if (p != null && s != null && s > 0) b.bids.set(p, s)
      }
      for (const l of (f.asks as Array<{ price: string; size: string }> | undefined) ?? []) {
        const p = num(l.price), s = num(l.size)
        if (p != null && s != null && s > 0) b.asks.set(p, s)
      }
      const vts = num(f.timestamp) ?? now
      b.venueTs = vts
      b.updatedAt = now
      latestVenueTs = vts
      const tick = num(f.tick_size)
      if (tick != null) b.tickSize = tick
      const ltp = num(f.last_trade_price)
      if (ltp != null) b.lastTradePrice = ltp
      touched.add(id)
    } else if (ev === 'price_change') {
      const vts = num(f.timestamp)
      if (vts != null) latestVenueTs = vts
      const changes = (f.price_changes as Array<Record<string, unknown>> | undefined) ?? []
      for (const c of changes) {
        const id = String(c.asset_id ?? '')
        if (!id || !trackedSet.has(id)) continue
        const b = books.get(id)
        if (!b) continue
        const p = num(c.price), s = num(c.size)
        if (p == null || s == null) continue
        const sideMap = c.side === 'BUY' ? b.bids : c.side === 'SELL' ? b.asks : null
        if (!sideMap) continue
        const prevSize = sideMap.get(p) ?? 0
        const deltaUsd = (s - prevSize) * p
        if (s <= 0) sideMap.delete(p)
        else sideMap.set(p, s)

        // Quote-pull / cancel asymmetry: if asks shrink or bids thicken near touch, skew +
        const refMid = b.bestBid != null && b.bestAsk != null ? (b.bestBid + b.bestAsk) / 2 : p
        if (Math.abs(p - refMid) <= 0.06 && Math.abs(deltaUsd) >= 15) {
          const signedDelta = c.side === 'BUY' ? deltaUsd : -deltaUsd
          const instSkew = clamp(signedDelta / 500, -1, 1)
          b.cancelSkewEma = 0.3 * instSkew + 0.7 * (b.cancelSkewEma ?? 0)
        }

        const bb = num(c.best_bid)
        const ba = num(c.best_ask)
        let bboMoved = false
        if (bb != null && bb > 0 && bb < 1) {
          if (b.bestBid != null && Math.abs(bb - b.bestBid) >= 0.005) bboMoved = true
          b.bestBid = bb
          for (const price of [...b.bids.keys()]) {
            if (price > bb + 1e-6) b.bids.delete(price)
          }
        }
        if (ba != null && ba > 0 && ba < 1) {
          if (b.bestAsk != null && Math.abs(ba - b.bestAsk) >= 0.005) bboMoved = true
          b.bestAsk = ba
          for (const price of [...b.asks.keys()]) {
            if (price < ba - 1e-6) b.asks.delete(price)
          }
        }
        if (bboMoved || (Math.abs(p - refMid) <= 0.03 && Math.abs(deltaUsd) >= 50)) {
          b.lastBookMoveAt = now
        }
        b.venueTs = vts ?? b.venueTs
        b.updatedAt = now
        touched.add(id)
      }
    } else if (ev === 'best_bid_ask') {
      const id = String(f.asset_id ?? '')
      if (!id || !trackedSet.has(id)) continue
      const b = ensureBook(id)
      const bb = num(f.best_bid)
      const ba = num(f.best_ask)
      let bboMoved = false
      if (bb != null && bb > 0 && bb < 1) {
        if (b.bestBid != null && Math.abs(bb - b.bestBid) >= 0.005) bboMoved = true
        b.bestBid = bb
        for (const price of [...b.bids.keys()]) {
          if (price > bb + 1e-6) b.bids.delete(price)
        }
      }
      if (ba != null && ba > 0 && ba < 1) {
        if (b.bestAsk != null && Math.abs(ba - b.bestAsk) >= 0.005) bboMoved = true
        b.bestAsk = ba
        for (const price of [...b.asks.keys()]) {
          if (price < ba - 1e-6) b.asks.delete(price)
        }
      }
      if (bboMoved) b.lastBookMoveAt = now
      const vts = num(f.timestamp) ?? now
      b.venueTs = vts
      b.updatedAt = now
      latestVenueTs = vts
      touched.add(id)
    } else if (ev === 'last_trade_price') {
      const id = String(f.asset_id ?? '')
      if (!id || !trackedSet.has(id)) continue
      const b = ensureBook(id)
      const p = num(f.price)
      const s = num(f.size)
      const feeBps = num(f.fee_rate_bps)
      if (feeBps != null && feeBps >= 0) {
        b.feeRateBps = feeBps
      }
      const side = f.side === 'BUY' || f.side === 'SELL' ? f.side : null
      if (p != null) {
        b.lastTradePrice = p
        if (s != null && s > 0 && side) {
          const vts = num(f.timestamp) ?? now
          b.recentTrades.push({
            tokenId: id,
            price: p,
            size: s,
            side,
            timestamp: vts,
            feeRateBps: feeBps != null && feeBps >= 0 ? feeBps : b.feeRateBps,
          })
          if (b.recentTrades.length > 250) b.recentTrades.shift()
          b.venueTs = vts
          latestVenueTs = vts
        }
        b.updatedAt = now
        touched.add(id)
      }
    } else if (ev === 'tick_size_change') {
      const id = String(f.asset_id ?? '')
      const nt = num(f.new_tick_size)
      if (!id || !trackedSet.has(id) || nt == null) continue
      const b = books.get(id)
      if (b) {
        b.tickSize = nt
        b.updatedAt = now
        touched.add(id)
      }
    }
  }

  return { touched, latestVenueTs }
}

/**
 * Direct browser-to-Polymarket CLOB WebSocket hook.
 * Streams L2 orderbook deltas, best_bid_ask, and last_trade_price in milliseconds
 * (~50ms React flush cap) with zero server polling hop.
 */
export function usePolymarketLiveStream(
  tokenIds: string[],
  seedTrades?: Record<string, LiveTradeTick[]>,
): {
  books: Record<string, LiveTokenStreamState>
  stats: PolymarketStreamStats
} {
  const cleanIds = useMemo(
    () => [...new Set(tokenIds.filter(Boolean))].sort(),
    [tokenIds],
  )
  const idsKey = cleanIds.join(',')

  const [booksState, setBooksState] = useState<Record<string, LiveTokenStreamState>>({})
  const [stats, setStats] = useState<PolymarketStreamStats>({
    connected: false,
    framesReceived: 0,
    lastFrameAt: null,
    lastLatencyMs: null,
    framesPerSec: 0,
  })

  const internalBooksRef = useRef<Map<string, InternalBook>>(new Map())
  const seedTradesRef = useRef<Record<string, LiveTradeTick[]> | undefined>(undefined)
  const frameTimesRef = useRef<number[]>([])
  const framesCountRef = useRef(0)
  const pendingFlushRef = useRef<number | null>(null)
  const lastFlushAtRef = useRef(0)

  // Seed initial trades from REST snapshot so VPIN / Hawkes / VSIP are warm immediately
  useEffect(() => {
    seedTradesRef.current = seedTrades
    if (!seedTrades) return
    for (const [id, trades] of Object.entries(seedTrades)) {
      if (!trades || trades.length === 0) continue
      const b = internalBooksRef.current.get(id)
      if (!b) continue
      if (b.recentTrades.length < 15) {
        const seen = new Set(b.recentTrades.map(t => `${t.timestamp}-${t.price}-${t.size}-${t.side}`))
        const extras = trades.filter(t => !seen.has(`${t.timestamp}-${t.price}-${t.size}-${t.side}`))
        if (extras.length > 0) {
          b.recentTrades = [...extras, ...b.recentTrades]
            .sort((a, c) => a.timestamp - c.timestamp)
            .slice(-250)
        }
      }
    }
  }, [seedTrades])

  useEffect(() => {
    if (cleanIds.length === 0 || typeof window === 'undefined') {
      setBooksState({})
      setStats({ connected: false, framesReceived: 0, lastFrameAt: null, lastLatencyMs: null, framesPerSec: 0 })
      return
    }

    const trackedSet = new Set(cleanIds)
    // Prune untracked tokens
    for (const key of internalBooksRef.current.keys()) {
      if (!trackedSet.has(key)) internalBooksRef.current.delete(key)
    }

    let ws: WebSocket | null = null
    let pingTimer: ReturnType<typeof setInterval> | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let closed = false
    let attempt = 0

    const flushToReact = (latestVenueTs: number | null) => {
      const now = Date.now()
      lastFlushAtRef.current = now
      pendingFlushRef.current = null

      const next: Record<string, LiveTokenStreamState> = {}
      const complementFor = (id: string): InternalBook | null => {
        if (cleanIds.length !== 2) return null
        const siblingId = cleanIds[0] === id ? cleanIds[1] : cleanIds[0]
        return internalBooksRef.current.get(siblingId) ?? null
      }
      for (const id of cleanIds) {
        const b = internalBooksRef.current.get(id)
        const hasTwoSidedBook =
          b != null &&
          ((b.bids.size > 0 && b.asks.size > 0) ||
            (b.bestBid != null && b.bestAsk != null && b.bestBid > 0 && b.bestAsk < 1 && b.bestAsk > b.bestBid))
        if (hasTwoSidedBook) {
          if (b!.recentTrades.length === 0 && seedTradesRef.current?.[id]?.length) {
            b!.recentTrades = seedTradesRef.current[id].slice(-250)
          }
          next[id] = projectBook(id, b!, complementFor(id))
        }
      }
      setBooksState(next)

      const cutoff = now - 1000
      frameTimesRef.current = frameTimesRef.current.filter(t => t >= cutoff)
      const measuredLatency = latestVenueTs != null && latestVenueTs > 1_000_000_000_000
        ? Math.max(1, Math.min(5000, now - latestVenueTs))
        : null

      setStats(prev => ({
        connected: true,
        framesReceived: framesCountRef.current,
        lastFrameAt: now,
        lastLatencyMs: measuredLatency ?? prev.lastLatencyMs,
        framesPerSec: frameTimesRef.current.length,
      }))
    }

    const scheduleFlush = (latestVenueTs: number | null) => {
      const now = Date.now()
      if (now - lastFlushAtRef.current >= FLUSH_MIN_MS && pendingFlushRef.current == null) {
        flushToReact(latestVenueTs)
        return
      }
      if (pendingFlushRef.current == null) {
        pendingFlushRef.current = window.setTimeout(() => {
          flushToReact(latestVenueTs)
        }, FLUSH_MIN_MS)
      }
    }

    const connect = () => {
      if (closed) return
      try {
        ws = new WebSocket(WS_MARKET_URL)
      } catch {
        return
      }

      ws.onopen = () => {
        attempt = 0
        setStats(prev => ({ ...prev, connected: true }))
        ws?.send(JSON.stringify({
          assets_ids: cleanIds,
          type: 'market',
          custom_feature_enabled: true,
        }))
        pingTimer = setInterval(() => {
          if (ws?.readyState === WebSocket.OPEN) {
            try { ws.send('PING') } catch { /* ignore */ }
          }
        }, PING_MS)
      }

      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return
        const now = Date.now()
        framesCountRef.current += 1
        frameTimesRef.current.push(now)
        const { touched, latestVenueTs } = processMarketWsMessage(ev.data, internalBooksRef.current, trackedSet, now)
        if (touched.size > 0) {
          scheduleFlush(latestVenueTs)
        }
      }

      ws.onclose = () => {
        if (pingTimer) { clearInterval(pingTimer); pingTimer = null }
        setStats(prev => ({ ...prev, connected: false, framesPerSec: 0 }))
        if (!closed) {
          const delay = Math.min(5000, 300 * 2 ** attempt)
          attempt += 1
          reconnectTimer = setTimeout(connect, delay)
        }
      }

      ws.onerror = () => {
        try { ws?.close() } catch { /* ignore */ }
      }
    }

    connect()

    return () => {
      closed = true
      if (pingTimer) clearInterval(pingTimer)
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (pendingFlushRef.current != null) {
        clearTimeout(pendingFlushRef.current)
        pendingFlushRef.current = null
      }
      try { ws?.close(1000, 'cleanup') } catch { /* ignore */ }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey])

  return { books: booksState, stats }
}
