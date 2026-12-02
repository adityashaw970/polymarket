import { EventEmitter } from 'events'
import { polymarketAPI } from '../polymarket-api'
import { cache } from '../cache'
import type { UserPosition, SmartMoneyTrader } from '../types'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SmartMoneyAlert {
  id: string
  wallet: string
  username: string
  marketId: string
  marketTitle: string
  conditionId: string
  outcome: string
  side: 'BUY' | 'NEW_POSITION'
  size: number // shares
  avgPrice: number
  currentValue: number
  timestamp: number
  // Smart money context
  walletPnl: number
  walletPredictions: number
  walletScore: number // smart money score 0-100
  confidence: 'HIGH' | 'MEDIUM' | 'LOW'
}

interface TrackedWallet {
  wallet: string
  username: string
  pnl: number
  predictionsCount: number
  smartMoneyScore: number
  source: 'leaderboard' | 'insider'
  addedAt: number
}

interface TrackerStatus {
  running: boolean
  trackedWallets: number
  alertCount: number
  lastPollTime: number | null
  pollIntervalMs: number
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const POLL_INTERVAL_MS = 30_000 // 30 seconds
const MAX_ALERTS = 100
const MAX_TRACKED_WALLETS = 50
const CACHE_KEY_WATCHLIST = 'smart_money_watchlist'
const WATCHLIST_CACHE_TTL = 5 * 60 * 1000 // 5 min

// ---------------------------------------------------------------------------
// SmartMoneyTracker
// ---------------------------------------------------------------------------

export class SmartMoneyTracker extends EventEmitter {
  private alerts: SmartMoneyAlert[] = []
  private trackedWallets: Map<string, TrackedWallet> = new Map()
  private previousPositions: Map<string, Map<string, UserPosition>> = new Map()
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private lastPollTime: number | null = null
  private running = false
  private initializing = false

  // ---- Lifecycle -----------------------------------------------------------

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    this.emit('status', 'starting')

    try {
      await this.refreshWatchlist()
      // Take an initial snapshot so the first real poll only surfaces *new* deltas
      await this.snapshotAllPositions()

      this.pollTimer = setInterval(() => {
        this.poll().catch((err) =>
          this.emit('error', err instanceof Error ? err : new Error(String(err))),
        )
      }, POLL_INTERVAL_MS)

      this.emit('status', 'running')
    } catch (err) {
      this.running = false
      this.emit('error', err instanceof Error ? err : new Error(String(err)))
    }
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    this.running = false
    this.emit('status', 'stopped')
  }

  isRunning(): boolean {
    return this.running
  }

  getStatus(): TrackerStatus {
    return {
      running: this.running,
      trackedWallets: this.trackedWallets.size,
      alertCount: this.alerts.length,
      lastPollTime: this.lastPollTime,
      pollIntervalMs: POLL_INTERVAL_MS,
    }
  }

  // ---- Public accessors ----------------------------------------------------

  getAlerts(limit = MAX_ALERTS): SmartMoneyAlert[] {
    return this.alerts.slice(0, limit)
  }

  getTrackedWallets(): TrackedWallet[] {
    return Array.from(this.trackedWallets.values())
  }

  /** Manually add a wallet (e.g. a flagged insider) */
  addWallet(wallet: string, username: string, meta?: Partial<TrackedWallet>): void {
    if (this.trackedWallets.size >= MAX_TRACKED_WALLETS) return
    if (this.trackedWallets.has(wallet)) return
    this.trackedWallets.set(wallet, {
      wallet,
      username: username || wallet.slice(0, 8),
      pnl: meta?.pnl ?? 0,
      predictionsCount: meta?.predictionsCount ?? 0,
      smartMoneyScore: meta?.smartMoneyScore ?? 0,
      source: meta?.source ?? 'insider',
      addedAt: Date.now(),
    })
  }

  // ---- Internals -----------------------------------------------------------

  private async refreshWatchlist(): Promise<void> {
    if (this.initializing) return
    this.initializing = true

    try {
      const cached = cache.get<TrackedWallet[]>(CACHE_KEY_WATCHLIST)
      if (cached) {
        for (const w of cached) this.trackedWallets.set(w.wallet, w)
        this.initializing = false
        return
      }

      const leaderboard = await polymarketAPI.getLeaderboard({ limit: MAX_TRACKED_WALLETS })

      const wallets: TrackedWallet[] = leaderboard
        .slice(0, MAX_TRACKED_WALLETS)
        .map((u: any) => ({
          wallet: u.proxyWallet ?? u.wallet ?? u.address ?? '',
          username: u.username ?? u.displayName ?? '',
          pnl: u.pnl ?? u.profit ?? 0,
          predictionsCount: u.predictionsCount ?? u.markets ?? 0,
          smartMoneyScore: u.smartMoneyScore?.totalScore ?? 0,
          source: 'leaderboard' as const,
          addedAt: Date.now(),
        }))
        .filter((w) => w.wallet)

      for (const w of wallets) {
        if (this.trackedWallets.size >= MAX_TRACKED_WALLETS) break
        this.trackedWallets.set(w.wallet, w)
      }

      cache.set(CACHE_KEY_WATCHLIST, wallets, WATCHLIST_CACHE_TTL)
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)))
    } finally {
      this.initializing = false
    }
  }

  /** Capture baseline positions for every tracked wallet (no alerts). */
  private async snapshotAllPositions(): Promise<void> {
    const wallets = Array.from(this.trackedWallets.keys())
    const batchSize = 5
    for (let i = 0; i < wallets.length; i += batchSize) {
      const batch = wallets.slice(i, i + batchSize)
      await Promise.allSettled(
        batch.map(async (wallet) => {
          try {
            const positions = await polymarketAPI.getPositions({ user: wallet })
            const posMap = new Map<string, UserPosition>()
            for (const p of positions) {
              const key = `${p.conditionId}_${p.outcome}`
              posMap.set(key, p)
            }
            this.previousPositions.set(wallet, posMap)
          } catch {
            // skip – will be picked up on next poll
          }
        }),
      )
    }
  }

  private async poll(): Promise<void> {
    const wallets = Array.from(this.trackedWallets.keys())
    const batchSize = 5

    for (let i = 0; i < wallets.length; i += batchSize) {
      const batch = wallets.slice(i, i + batchSize)
      await Promise.allSettled(
        batch.map((wallet) => this.checkWallet(wallet)),
      )
    }

    this.lastPollTime = Date.now()
    this.emit('poll', { timestamp: this.lastPollTime, wallets: wallets.length })
  }

  private async checkWallet(wallet: string): Promise<void> {
    try {
      const current = await polymarketAPI.getPositions({ user: wallet })
      const prev = this.previousPositions.get(wallet) ?? new Map<string, UserPosition>()
      const newPosMap = new Map<string, UserPosition>()

      for (const pos of current) {
        const key = `${pos.conditionId}_${pos.outcome}`
        newPosMap.set(key, pos)

        const prevPos = prev.get(key)

        // Detect new or increased positions
        const isNew = !prevPos
        const isIncreased = prevPos && pos.size > prevPos.size

        if ((isNew || isIncreased) && pos.size > 0) {
          const alert = this.buildAlert(wallet, pos, isNew ? 'NEW_POSITION' : 'BUY')
          this.pushAlert(alert)
        }
      }

      this.previousPositions.set(wallet, newPosMap)
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)))
    }
  }

  private buildAlert(
    wallet: string,
    pos: UserPosition,
    side: 'BUY' | 'NEW_POSITION',
  ): SmartMoneyAlert {
    const info = this.trackedWallets.get(wallet)
    const score = info?.smartMoneyScore ?? 0

    let confidence: 'HIGH' | 'MEDIUM' | 'LOW' = 'LOW'
    if (score >= 70) confidence = 'HIGH'
    else if (score >= 40) confidence = 'MEDIUM'

    return {
      id: `sma_${wallet.slice(0, 8)}_${pos.conditionId.slice(0, 8)}_${Date.now()}`,
      wallet,
      username: info?.username ?? pos.userUsername ?? wallet.slice(0, 8),
      marketId: pos.marketId,
      marketTitle: pos.marketTitle,
      conditionId: pos.conditionId,
      outcome: pos.outcome,
      side,
      size: pos.size,
      avgPrice: pos.avgPrice,
      currentValue: pos.currentValue,
      timestamp: Date.now(),
      walletPnl: info?.pnl ?? 0,
      walletPredictions: info?.predictionsCount ?? 0,
      walletScore: score,
      confidence,
    }
  }

  private pushAlert(alert: SmartMoneyAlert): void {
    this.alerts.unshift(alert)
    if (this.alerts.length > MAX_ALERTS) {
      this.alerts = this.alerts.slice(0, MAX_ALERTS)
    }
    this.emit('alert', alert)
  }
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

let instance: SmartMoneyTracker | null = null

export function getSmartMoneyTracker(): SmartMoneyTracker {
  if (!instance) {
    instance = new SmartMoneyTracker()
  }
  return instance
}
