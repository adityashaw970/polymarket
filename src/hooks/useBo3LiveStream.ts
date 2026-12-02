'use client'

import { useEffect, useRef, useState } from 'react'

const BO3_WS_URL = 'wss://updates.bo3.gg/ws'

/**
 * Browser WebSocket subscriber for BO3.gg public live match updates (`wss://updates.bo3.gg/ws`).
 * Fires `onPushUpdate()` immediately when BO3 broadcasts match score/status/odds changes
 * so `/api/esports` refreshes right away without waiting on timer intervals.
 */
export function useBo3LiveStream(
  enabled: boolean,
  onPushUpdate?: () => void,
): { connected: boolean; lastPushAt: number | null } {
  const [connected, setConnected] = useState(false)
  const [lastPushAt, setLastPushAt] = useState<number | null>(null)
  const callbackRef = useRef(onPushUpdate)
  callbackRef.current = onPushUpdate

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      setConnected(false)
      return
    }

    let ws: WebSocket | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let pingTimer: ReturnType<typeof setInterval> | null = null
    let closed = false
    let attempt = 0
    let lastTriggerAt = 0

    const connect = () => {
      if (closed) return
      try {
        ws = new WebSocket(BO3_WS_URL)
      } catch {
        return
      }

      ws.onopen = () => {
        attempt = 0
        setConnected(true)
        try {
          ws?.send(JSON.stringify({
            type: 'subscribe',
            payload: {
              topics: [
                { key: 'matches', type: 'public' },
                { key: 'live_matches', type: 'public' },
              ],
            },
          }))
        } catch { /* ignore */ }
        pingTimer = setInterval(() => {
          if (ws?.readyState === WebSocket.OPEN) {
            try { ws.send('ping') } catch { /* ignore */ }
          }
        }, 20_000)
      }

      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return
        if (ev.data === 'pong' || ev.data === 'ping') return
        try {
          const msg = JSON.parse(ev.data) as { key?: string; action?: string }
          if (msg.key === 'system') return
          const now = Date.now()
          setLastPushAt(now)
          if (now - lastTriggerAt >= 750) {
            lastTriggerAt = now
            callbackRef.current?.()
          }
        } catch {
          // ignore non-json control frames
        }
      }

      ws.onclose = () => {
        if (pingTimer) { clearInterval(pingTimer); pingTimer = null }
        setConnected(false)
        if (!closed) {
          const delay = Math.min(10_000, 750 * 2 ** attempt)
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
      try { ws?.close(1000, 'cleanup') } catch { /* ignore */ }
    }
  }, [enabled])

  return { connected, lastPushAt }
}
