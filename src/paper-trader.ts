// ============================================================================
// PAPER TRADING LEDGER — PROVE THE EDGE BEFORE RISKING A CENT
// ============================================================================
// Every sufficiently strong signal optionally opens a *simulated* position.
// Positions are marked to market off live CLOB prices and settled when the
// outcome's price converges to 0/1 (i.e. the market resolves). The aggregate
// hit-rate / P&L / ROI — and especially the calibration table (does a higher
// insider score actually win more often?) — is the honest answer to "does this
// detector make money?". No cash is ever at risk; nothing here submits orders.
//
// A position's PnL is unified across sides via a "position price":
//   positionPrice = BUY ? outcomePrice : (1 - outcomePrice)
//   shares        = stakeUsd / entryPositionPrice
//   pnl           = shares * (currentPositionPrice - entryPositionPrice)
// so copying a SELL is modelled as going long the complement (NO) token.

import { PAPER_TRADE_DEFAULTS } from './constants'
import {
  InsiderTrackRecordSummary,
  LiveInsiderSignal,
  PaperLedgerStats,
  PaperPosition,
  ScoreCalibrationBucket,
} from './types'

const SETTLE_HIGH = 0.97 // outcome price at/above this = resolved TRUE
const SETTLE_LOW = 0.03 // outcome price at/below this = resolved FALSE

/** Price fetcher injected by the caller (defaults wire to polymarketAPI). */
export type PriceFetcher = (asset: string) => Promise<number>

function positionPriceFor(side: 'BUY' | 'SELL', outcomePrice: number): number {
  return side === 'BUY' ? outcomePrice : 1 - outcomePrice
}

export class PaperTrader {
  private readonly positions: PaperPosition[] = []
  private readonly openByKey = new Set<string>() // dedupe: one position per originating signal
  private lastMarkAt = 0

  /** Stable id / dedupe key derived from the originating signal. */
  private keyFor(signal: LiveInsiderSignal): string {
    return signal.hashId || `${signal.wallet}:${signal.conditionId}:${signal.timestamp}`
  }

  /**
   * Open a simulated position for a strong signal, if eligible. Returns the new
   * position, or null when skipped (too weak, duplicate, bad price, at cap, or
   * a synthesized/demo signal which must never touch the validated ledger).
   */
  maybeOpen(signal: LiveInsiderSignal, now: number = Date.now()): PaperPosition | null {
    if (signal.simulated) return null
    if (signal.insiderScore < PAPER_TRADE_DEFAULTS.OPEN_THRESHOLD) return null

    const key = this.keyFor(signal)
    if (this.openByKey.has(key)) return null
    if (this.positions.some((p) => p.id === key)) return null

    const openCount = this.positions.filter((p) => p.status === 'OPEN').length
    if (openCount >= PAPER_TRADE_DEFAULTS.MAX_OPEN_POSITIONS) return null

    const outcomePrice = signal.price
    const entryPositionPrice = positionPriceFor(signal.side, outcomePrice)
    // Skip essentially-decided outcomes — no room, and marks/settlement are noisy.
    if (entryPositionPrice < PAPER_TRADE_DEFAULTS.MIN_PRICE) return null
    if (entryPositionPrice > PAPER_TRADE_DEFAULTS.MAX_PRICE) return null

    const g = signal.guidance
    const stakeUsd =
      g && g.action === 'COPY' && g.suggestedStakeUsd > 0
        ? Math.min(g.suggestedStakeUsd, PAPER_TRADE_DEFAULTS.MAX_STAKE_USD)
        : PAPER_TRADE_DEFAULTS.BASE_STAKE_USD
    const shares = stakeUsd / entryPositionPrice

    const takeProfitPrice = g
      ? g.takeProfitPrice
      : signal.side === 'BUY'
        ? Math.min(0.99, outcomePrice + PAPER_TRADE_DEFAULTS.TAKE_PROFIT_DELTA)
        : Math.max(0.01, outcomePrice - PAPER_TRADE_DEFAULTS.TAKE_PROFIT_DELTA)
    const stopPrice = g
      ? g.stopPrice
      : signal.side === 'BUY'
        ? Math.max(0.01, outcomePrice - PAPER_TRADE_DEFAULTS.STOP_DELTA)
        : Math.min(0.99, outcomePrice + PAPER_TRADE_DEFAULTS.STOP_DELTA)

    const position: PaperPosition = {
      id: key,
      wallet: signal.wallet,
      conditionId: signal.conditionId,
      asset: signal.asset,
      marketTitle: signal.marketTitle,
      outcome: signal.outcome,
      side: signal.side,
      entryPrice: outcomePrice,
      shares,
      stakeUsd,
      openedAt: signal.timestamp || now,
      insiderScore: signal.insiderScore,
      status: 'OPEN',
      markPrice: outcomePrice,
      markedAt: now,
      takeProfitPrice,
      stopPrice,
      unrealizedPnl: 0,
    }

    this.positions.push(position)
    this.openByKey.add(key)

    // Bound history so a long-running process can't grow without limit.
    if (this.positions.length > PAPER_TRADE_DEFAULTS.MAX_TOTAL_POSITIONS) {
      const removed = this.positions.splice(0, this.positions.length - PAPER_TRADE_DEFAULTS.MAX_TOTAL_POSITIONS)
      for (const r of removed) this.openByKey.delete(r.id)
    }
    return position
  }

  /**
   * Re-mark every OPEN position off the latest outcome price and apply the
   * take-profit / stop / resolution rules. Throttled by MARK_STALE_MS unless
   * `force` is set. Uses the injected price fetcher; positions without an asset
   * (CLOB token id) can't be marked and are left untouched.
   */
  async markToMarket(fetchPrice: PriceFetcher, now: number = Date.now(), force = false): Promise<void> {
    if (!force && now - this.lastMarkAt < PAPER_TRADE_DEFAULTS.MARK_STALE_MS) return
    this.lastMarkAt = now

    const open = this.positions.filter((p) => p.status === 'OPEN' && p.asset)
    // De-dupe price lookups across positions on the same token.
    const assets = Array.from(new Set(open.map((p) => p.asset as string)))
    const priceByAsset = new Map<string, number>()
    await Promise.all(
      assets.map(async (asset) => {
        try {
          const price = await fetchPrice(asset)
          if (price > 0 && price < 1.0001) priceByAsset.set(asset, price)
        } catch {
          // leave unmarked on failure
        }
      })
    )

    for (const position of open) {
      const outcomePrice = priceByAsset.get(position.asset as string)
      if (outcomePrice === undefined) continue
      this.markOne(position, outcomePrice, now)
    }
  }

  /** Apply a single fresh outcome price to one open position. */
  private markOne(position: PaperPosition, outcomePrice: number, now: number): void {
    position.markPrice = outcomePrice
    position.markedAt = now

    const entryPos = positionPriceFor(position.side, position.entryPrice)
    const curPos = positionPriceFor(position.side, outcomePrice)
    position.unrealizedPnl = position.shares * (curPos - entryPos)

    // Resolution first (a resolved market dominates TP/stop).
    if (outcomePrice >= SETTLE_HIGH || outcomePrice <= SETTLE_LOW) {
      const won = position.side === 'BUY' ? outcomePrice >= SETTLE_HIGH : outcomePrice <= SETTLE_LOW
      this.close(position, won ? 0.999 : 0.001, now, won ? 'RESOLVED_WIN' : 'RESOLVED_LOSS')
      return
    }
    // Take-profit / stop in the outcome's own price space.
    if (position.side === 'BUY') {
      if (outcomePrice >= position.takeProfitPrice) return this.close(position, outcomePrice, now, 'TAKE_PROFIT')
      if (outcomePrice <= position.stopPrice) return this.close(position, outcomePrice, now, 'STOP')
    } else {
      if (outcomePrice <= position.takeProfitPrice) return this.close(position, outcomePrice, now, 'TAKE_PROFIT')
      if (outcomePrice >= position.stopPrice) return this.close(position, outcomePrice, now, 'STOP')
    }
  }

  private close(
    position: PaperPosition,
    exitOutcomePrice: number,
    now: number,
    reason: NonNullable<PaperPosition['closeReason']>
  ): void {
    const entryPos = positionPriceFor(position.side, position.entryPrice)
    const exitPos = positionPriceFor(position.side, exitOutcomePrice)
    const realized = position.shares * (exitPos - entryPos)

    position.exitPrice = exitOutcomePrice
    position.closedAt = now
    position.closeReason = reason
    position.realizedPnl = realized
    position.unrealizedPnl = 0
    position.markPrice = exitOutcomePrice
    position.markedAt = now
    position.status = reason === 'RESOLVED_WIN' || reason === 'RESOLVED_LOSS' ? 'SETTLED' : 'CLOSED'
    this.openByKey.delete(position.id)
  }

  /** Snapshot of all positions (most recent first). */
  listPositions(): PaperPosition[] {
    return [...this.positions].reverse()
  }

  /** Aggregate performance — the honest scorecard for the detector. */
  getStats(now: number = Date.now()): PaperLedgerStats {
    const all = this.positions
    const open = all.filter((p) => p.status === 'OPEN')
    const done = all.filter((p) => p.status !== 'OPEN')

    let wins = 0
    let losses = 0
    let grossProfit = 0
    let grossLoss = 0
    let totalStaked = 0
    let holdMsSum = 0

    for (const p of done) {
      const pnl = p.realizedPnl ?? 0
      if (pnl >= 0) {
        wins++
        grossProfit += pnl
      } else {
        losses++
        grossLoss += pnl
      }
      totalStaked += p.stakeUsd
      if (p.closedAt) holdMsSum += p.closedAt - p.openedAt
    }

    const netPnl = grossProfit + grossLoss
    const unrealizedPnl = open.reduce((s, p) => s + p.unrealizedPnl, 0)
    const settledCount = done.length

    return {
      openPositions: open.length,
      closedPositions: settledCount,
      totalPositions: all.length,
      wins,
      losses,
      hitRate: settledCount > 0 ? wins / settledCount : 0,
      grossProfit,
      grossLoss,
      netPnl,
      totalStaked,
      roi: totalStaked > 0 ? netPnl / totalStaked : 0,
      unrealizedPnl,
      avgHoldMs: settledCount > 0 ? holdMsSum / settledCount : 0,
      calibration: this.buildCalibration(done),
      topWallets: this.buildWalletRecords(all),
      updatedAt: now,
    }
  }

  /** Does a higher insider score actually mean a higher realized hit-rate? */
  private buildCalibration(done: PaperPosition[]): ScoreCalibrationBucket[] {
    const bands: Array<[number, number]> = [
      [60, 69],
      [70, 79],
      [80, 89],
      [90, 100],
    ]
    return bands.map(([min, max]) => {
      const inBucket = done.filter((p) => p.insiderScore >= min && p.insiderScore <= max)
      const bucketWins = inBucket.filter((p) => (p.realizedPnl ?? 0) >= 0).length
      const netPnl = inBucket.reduce((s, p) => s + (p.realizedPnl ?? 0), 0)
      return {
        bucket: `${min}-${max}`,
        minScore: min,
        maxScore: max,
        positions: inBucket.length,
        wins: bucketWins,
        hitRate: inBucket.length > 0 ? bucketWins / inBucket.length : 0,
        netPnl,
      }
    })
  }

  /** Per-wallet validated track record — the real InsiderTrackRecord loop. */
  private buildWalletRecords(all: PaperPosition[]): InsiderTrackRecordSummary[] {
    const byWallet = new Map<string, PaperPosition[]>()
    for (const p of all) {
      if (!byWallet.has(p.wallet)) byWallet.set(p.wallet, [])
      byWallet.get(p.wallet)!.push(p)
    }

    const records: InsiderTrackRecordSummary[] = []
    for (const [wallet, ps] of byWallet) {
      const settled = ps.filter((p) => p.status !== 'OPEN')
      const wins = settled.filter((p) => (p.realizedPnl ?? 0) >= 0).length
      const netPnl = settled.reduce((s, p) => s + (p.realizedPnl ?? 0), 0)
      const avgScore = ps.reduce((s, p) => s + p.insiderScore, 0) / ps.length
      records.push({
        wallet,
        signals: ps.length,
        settled: settled.length,
        wins,
        hitRate: settled.length > 0 ? wins / settled.length : 0,
        netPnl,
        avgInsiderScore: Math.round(avgScore * 10) / 10,
      })
    }

    // Best validated copy targets first: settled hit-rate, then net PnL.
    return records
      .sort((a, b) => {
        if (b.settled !== a.settled && (a.settled === 0 || b.settled === 0)) return b.settled - a.settled
        if (b.hitRate !== a.hitRate) return b.hitRate - a.hitRate
        return b.netPnl - a.netPnl
      })
      .slice(0, 10)
  }
}

let sharedTrader: PaperTrader | null = null

/** Process-wide singleton so all SSE clients share one simulated ledger. */
export function getPaperTrader(): PaperTrader {
  if (!sharedTrader) sharedTrader = new PaperTrader()
  return sharedTrader
}
