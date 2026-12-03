'use client'

import { useEffect, useRef, useState } from 'react'

const BO3_WS_URL = 'wss://updates.bo3.gg/ws'

export interface Bo3PushEvent {
  receivedAt: number
  key?: string
  action?: string
  raw: Record<string, unknown>
}

/**
 * Browser WebSocket subscriber for BO3.gg public live match updates (`wss://updates.bo3.gg/ws`).
 * Fires `onPushUpdate()` immediately when BO3 broadcasts match score/status/odds changes
 * (throttled to 350ms) and exposes the raw push frame for zero-hop inspection.
 */
export function useBo3LiveStream(
  enabled: boolean,
  onPushUpdate?: (event?: Bo3PushEvent) => void,
): { connected: boolean; lastPushAt: number | null; lastPushEvent: Bo3PushEvent | null } {
  const [connected, setConnected] = useState(false)
  const [lastPushAt, setLastPushAt] = useState<number | null>(null)
  const [lastPushEvent, setLastPushEvent] = useState<Bo3PushEvent | null>(null)
  const callbackRef = useRef(onPushUpdate)

  useEffect(() => {
    callbackRef.current = onPushUpdate
  }, [onPushUpdate])

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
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
          const msg = JSON.parse(ev.data) as Record<string, unknown>
          if (msg.key === 'system') return
          const now = Date.now()
          const pushEvent: Bo3PushEvent = {
            receivedAt: now,
            key: typeof msg.key === 'string' ? msg.key : undefined,
            action: typeof msg.action === 'string' ? msg.action : undefined,
            raw: msg,
          }
          setLastPushAt(now)
          setLastPushEvent(pushEvent)
          if (now - lastTriggerAt >= 350) {
            lastTriggerAt = now
            callbackRef.current?.(pushEvent)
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

  return { connected: enabled ? connected : false, lastPushAt, lastPushEvent }
}
