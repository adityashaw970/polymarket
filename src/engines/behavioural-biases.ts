/**
 * Behavioural Biases Engine (Factor #9 — §2)
 * ==========================================
 * Pure leaf module (zero imports from other `src/engines/*`) modeling repeatable
 * prediction-market behavioural distortions:
 *   1. Favourite–Longshot Bias (FLB): logit-slope `gamma > 1` shrinkage showing
 *      <20¢ longshots overbid and >80¢ heavy favourites underpriced.
 *   2. Unconfirmed Momentum / Pistol-Eco Overreaction Fade: detects sharp midpoint
 *      spikes lacking confirmation from game/model inputs — gated OFF whenever
 *      sharp CLV wallets or private-info warnings indicate informed trading.
 *   3. Psychological Round-Number Wall Pinning & Breakout: flags 10¢ / 25¢ / 50¢ /
 *      75¢ / 90¢ liquidity walls under heavy OFI pressure (`|ofiZ| >= 1.5`).
 */

export type BiasCategory = 'ESPORTS' | 'SPORTS' | 'GENERAL'

export interface RoundNumberWall {
  level: number
  side: 'BID' | 'ASK'
  distanceCents: number
  breakoutImminent: boolean
  breakoutDirection: 'UP' | 'DOWN' | 'NONE'
}

export interface BehaviouralBiasInput {
  midpoint: number
  bestBid?: number | null
  bestAsk?: number | null
  ofiZ?: number | null
  midMoveCents?: number | null
  modelMoveCents?: number | null
  category?: BiasCategory
  sharpWalletFlowAligned?: boolean
  privateInfoWarning?: boolean
}

export interface BehaviouralBiasReport {
  flbAdjustmentCents: number
  overreactionFadeCents: number
  roundNumberWall: RoundNumberWall | null
  netBiasFairShiftCents: number
  tradeableFade: boolean
  suppressedByInformedFlow: boolean
  reason: string
}

const PSYCHOLOGICAL_LEVELS = [0.10, 0.25, 0.50, 0.75, 0.90] as const

function clampVal(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo
  return v < lo ? lo : v > hi ? hi : v
}

function safeLogit(p: number): number {
  const c = clampVal(p, 0.005, 0.995)
  return Math.log(c / (1 - c))
}

function invLogit(x: number): number {
  const cx = clampVal(x, -8, 8)
  return 1 / (1 + Math.exp(-cx))
}

/**
 * Evaluates Favourite–Longshot Bias, retail overreaction fades, and round-number pinning.
 */
export function computeBehaviouralBiases(input: BehaviouralBiasInput): BehaviouralBiasReport {
  const mid = clampVal(input.midpoint, 0.005, 0.995)
  const category = input.category ?? 'GENERAL'

  // 1. Favourite–Longshot Bias calibration (Stekler/Snowberg/Wolfers empirical logit slope > 1)
  const gamma = category === 'ESPORTS' || category === 'SPORTS' ? 1.07 : 1.10
  const flbProb = invLogit(gamma * safeLogit(mid))
  const flbAdjustmentCents = clampVal((flbProb - mid) * 100, -3.0, 3.0)

  // 2. Unconfirmed Momentum / Pistol-Eco Overreaction Fade
  const midMove = Number.isFinite(input.midMoveCents) ? input.midMoveCents! : 0
  const modelMove = Number.isFinite(input.modelMoveCents) ? input.modelMoveCents! : null
  const informedBlock = Boolean(input.sharpWalletFlowAligned || input.privateInfoWarning)

  let overreactionFadeCents = 0
  let suppressedByInformedFlow = false

  if (modelMove != null) {
    const excess = midMove - modelMove
    if (Math.abs(excess) >= 2.5) {
      if (informedBlock) {
        suppressedByInformedFlow = true
      } else {
        overreactionFadeCents = clampVal(-0.45 * excess, -4.0, 4.0)
      }
    }
  } else if (Math.abs(midMove) >= 4.0) {
    if (informedBlock) {
      suppressedByInformedFlow = true
    } else {
      overreactionFadeCents = clampVal(-0.35 * midMove, -3.5, 3.5)
    }
  }

  // 3. Psychological Round-Number Wall Pinning & Breakout
  const ofiZ = Number.isFinite(input.ofiZ) ? input.ofiZ! : 0
  const bestBid = input.bestBid != null && Number.isFinite(input.bestBid) ? input.bestBid : mid - 0.005
  const bestAsk = input.bestAsk != null && Number.isFinite(input.bestAsk) ? input.bestAsk : mid + 0.005

  let roundNumberWall: RoundNumberWall | null = null
  let closestDistCents = Infinity

  for (const level of PSYCHOLOGICAL_LEVELS) {
    const askDist = Math.abs(bestAsk - level) * 100
    const bidDist = Math.abs(bestBid - level) * 100

    if (askDist <= 1.0 && askDist < closestDistCents) {
      closestDistCents = askDist
      const breakoutImminent = ofiZ >= 1.5
      roundNumberWall = {
        level,
        side: 'ASK',
        distanceCents: Number(askDist.toFixed(2)),
        breakoutImminent,
        breakoutDirection: breakoutImminent ? 'UP' : 'NONE',
      }
    }
    if (bidDist <= 1.0 && bidDist < closestDistCents) {
      closestDistCents = bidDist
      const breakoutImminent = ofiZ <= -1.5
      roundNumberWall = {
        level,
        side: 'BID',
        distanceCents: Number(bidDist.toFixed(2)),
        breakoutImminent,
        breakoutDirection: breakoutImminent ? 'DOWN' : 'NONE',
      }
    }
  }

  const netBiasFairShiftCents = clampVal(flbAdjustmentCents + overreactionFadeCents, -5.0, 5.0)
  const tradeableFade = Math.abs(overreactionFadeCents) >= 1.5

  const parts: string[] = []
  if (Math.abs(flbAdjustmentCents) >= 0.35) {
    parts.push(`FLB ${flbAdjustmentCents >= 0 ? '+' : ''}${flbAdjustmentCents.toFixed(2)}¢`)
  }
  if (tradeableFade) {
    parts.push(`Overreaction fade ${overreactionFadeCents >= 0 ? '+' : ''}${overreactionFadeCents.toFixed(2)}¢`)
  } else if (suppressedByInformedFlow) {
    parts.push('Fade suppressed (informed flow)')
  }
  if (roundNumberWall?.breakoutImminent) {
    parts.push(`${roundNumberWall.breakoutDirection} breakout @ ${(roundNumberWall.level * 100).toFixed(0)}¢`)
  }

  return {
    flbAdjustmentCents: Number(flbAdjustmentCents.toFixed(3)),
    overreactionFadeCents: Number(overreactionFadeCents.toFixed(3)),
    roundNumberWall,
    netBiasFairShiftCents: Number(netBiasFairShiftCents.toFixed(3)),
    tradeableFade,
    suppressedByInformedFlow,
    reason: parts.length > 0 ? parts.join(' · ') : 'No material behavioural distortion',
  }
}
