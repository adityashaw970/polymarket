'use client'

import { useEffect, useRef, useState } from 'react'
import { probUp, realizedSigmaPerSec } from '../edge/updown-model'
import type { CryptoSpotLeadInput } from '../engines/curve-predictor'

const BINANCE_ASSET_MAP: Record<string, string> = {
  BTC: 'btcusdt',
  BITCOIN: 'btcusdt',
  ETH: 'ethusdt',
  ETHEREUM: 'ethusdt',
  SOL: 'solusdt',
  SOLANA: 'solusdt',
  XRP: 'xrpusdt',
  DOGE: 'dogeusdt',
  BNB: 'bnbusdt',
  ADA: 'adausdt',
}

/**
 * Direct browser WebSocket hook to Binance `aggTrade` stream (<50ms latency)
 * for Polymarket crypto strike / Up-Down markets.
 *
 * Only connects when `asset` and `strikePrice` are known (zero overhead on esports/non-crypto markets).
 */
export function useCryptoSpotLead(params: {
  asset?: string | null
  strikePrice?: number | null
  endDate?: string | null
  /** Direction: true for "above / up", false for "below / down". Defaults to true. */
  isAboveStrike?: boolean
}): { cryptoLead: CryptoSpotLeadInput | null; connected: boolean } {
  const assetKey = (params.asset ?? '').trim().toUpperCase()
  const symbol = BINANCE_ASSET_MAP[assetKey] ?? null
  const strike = params.strikePrice != null && Number.isFinite(params.strikePrice) && params.strikePrice > 0
    ? params.strikePrice
    : null
  const endMs = params.endDate ? Date.parse(params.endDate) : NaN
  const isAbove = params.isAboveStrike !== false

  const [connected, setConnected] = useState(false)
  const [cryptoLead, setCryptoLead] = useState<CryptoSpotLeadInput | null>(null)
  const secClosesRef = useRef<Array<{ sec: number; price: number }>>([])
  const lastEmitRef = useRef<number>(0)

  useEffect(() => {
    if (!symbol || strike == null || typeof window === 'undefined') {
      return
    }

    let ws: WebSocket | null = null
    let closed = false
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let attempt = 0
    secClosesRef.current = []

    const connect = () => {
      if (closed) return
      try {
        ws = new WebSocket(`wss://stream.binance.com:9443/ws/${symbol}@aggTrade`)
      } catch {
        return
      }

      ws.onopen = () => {
        attempt = 0
        setConnected(true)
      }

      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return
        try {
          const msg = JSON.parse(ev.data) as { p?: string; T?: number }
          const price = Number(msg.p)
          if (!Number.isFinite(price) || price <= 0) return

          const now = Date.now()
          const tradeTs = typeof msg.T === 'number' && msg.T > 0 ? msg.T : now
          const latencyMs = Math.max(10, Math.min(2000, now - tradeTs))
          const sec = Math.floor(now / 1000)

          const buf = secClosesRef.current
          if (buf.length === 0 || buf[buf.length - 1].sec !== sec) {
            buf.push({ sec, price })
            if (buf.length > 180) buf.shift()
          } else {
            buf[buf.length - 1].price = price
          }

          // Throttle UI updates to ~4Hz (250ms) so React stays silky smooth
          if (now - lastEmitRef.current < 250) return
          lastEmitRef.current = now

          const closes = buf.map((b) => b.price)
          const estSigma = closes.length >= 10 ? realizedSigmaPerSec(closes, 1) : 0
          // Sensible baseline realized crypto vol (~0.00018/s ≈ 55% annualized) while warming up
          const sigmaPerSec = estSigma > 1e-6 ? Math.max(0.00005, Math.min(0.002, estSigma)) : 0.00018
          const tauSec = Number.isFinite(endMs) ? Math.max(10, (endMs - now) / 1000) : 900
          const rawProbUp = probUp({
            spot: price,
            strike,
            tauSec,
            sigmaPerSec,
            twapWindowSec: Math.min(60, tauSec),
          })
          const probFromSpot = isAbove ? rawProbUp : 1 - rawProbUp
          const basePrice = closes.length >= 5 ? closes[Math.max(0, closes.length - 5)] : price
          const spotMomentumBps = basePrice > 0 ? ((price - basePrice) / basePrice) * 10_000 : 0

          setCryptoLead({
            asset: assetKey,
            spotPrice: price,
            strikePrice: strike,
            probFromSpot,
            sigmaPerSec,
            tauSec,
            spotMomentumBps,
            latencyMs,
          })
        } catch {
          // ignore malformed frames
        }
      }

      ws.onclose = () => {
        setConnected(false)
        if (!closed) {
          const delay = Math.min(8000, 500 * 2 ** attempt)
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
      if (reconnectTimer) clearTimeout(reconnectTimer)
      try { ws?.close(1000, 'cleanup') } catch { /* ignore */ }
    }
  }, [symbol, strike, endMs, isAbove, assetKey])

  if (!symbol || strike == null) {
    return { cryptoLead: null, connected: false }
  }
  return { cryptoLead, connected }
}
