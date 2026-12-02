import { describe, expect, it } from 'vitest'
import {
  FactorAttributionTracker,
  computeLeadLag,
  computeSpearmanIC,
  purgedWalkForwardCV,
  runBatchFactorAttribution,
  safeLogit,
  solveRidgeRegression,
  type FactorBar,
} from './factor-attribution'

function makePrng(seed = 1337) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 4294967296
  }
}

function buildSyntheticBars(length: number, seed = 42): FactorBar[] {
  const rand = makePrng(seed)
  const game = new Array<number>(length).fill(0)
  const ofi = new Array<number>(length).fill(0)
  const noiseFactor = new Array<number>(length).fill(0)
  const eps = new Array<number>(length).fill(0)

  for (let t = 0; t < length; t++) {
    game[t] = (rand() - 0.5) * 2
    ofi[t] = (rand() - 0.5) * 2
    noiseFactor[t] = (rand() - 0.5) * 2
    eps[t] = (rand() - 0.5) * 0.008
  }

  let logit = 0
  const bars: FactorBar[] = []
  const t0 = 1_796_300_000

  for (let t = 0; t < length; t++) {
    if (t >= 2) {
      // gameModel leads by 2s, ofiZ leads by 1s -> strong predictable future move
      logit += 0.045 * game[t - 2] + 0.03 * ofi[t - 1] + eps[t]
    }
    const mid = 1 / (1 + Math.exp(-logit))
    bars.push({
      sec: t0 + t,
      ts: (t0 + t) * 1000,
      midpoint: mid,
      logitMid: safeLogit(mid),
      values: {
        gameModel: game[t],
        ofiZ: ofi[t],
        cancelSkew: noiseFactor[t],
      },
    })
  }
  return bars
}

describe('factor-attribution engine', () => {
  it('admits true leading factors (gameModel, ofiZ) and demotes independent noise (cancelSkew)', () => {
    const bars = buildSyntheticBars(180, 99)
    const report = runBatchFactorAttribution(bars, {
      horizonsSec: [1, 2, 5, 30],
      minSamples: 25,
    })

    expect(report.warmingUp).toBe(false)
    expect(report.modelR2Oos).toBeGreaterThan(0.25)

    const gameHealth = report.allFeatureHealth.find((f) => f.id === 'gameModel')!
    const ofiHealth = report.allFeatureHealth.find((f) => f.id === 'ofiZ')!
    const noiseHealth = report.allFeatureHealth.find((f) => f.id === 'cancelSkew')!

    expect(gameHealth.status).toBe('ADMITTED')
    expect(Math.abs(gameHealth.ic)).toBeGreaterThanOrEqual(0.03)
    expect(Math.abs(gameHealth.tStat)).toBeGreaterThanOrEqual(3)
    expect(gameHealth.bestLagMs).toBeGreaterThan(0)
    expect(gameHealth.incrementalR2).toBeGreaterThan(0)

    expect(ofiHealth.status).toBe('ADMITTED')
    expect(ofiHealth.bestLagMs).toBeGreaterThan(0)
    expect(ofiHealth.incrementalR2).toBeGreaterThan(0)

    expect(noiseHealth.status).toBe('DEMOTED')
    expect(report.demotedFactors).toContain('cancelSkew')
    expect(report.drivers.some((d) => d.id === 'cancelSkew')).toBe(false)
  })

  it('demotes lagging factors that follow Δmid instead of leading it', () => {
    const rand = makePrng(777)
    const n = 160
    const t0 = 1_796_310_000
    const dLogits: number[] = []
    let logit = 0
    const rawMids: number[] = []

    for (let t = 0; t < n; t++) {
      const step = (rand() - 0.5) * 0.08
      dLogits.push(step)
      logit += step
      rawMids.push(1 / (1 + Math.exp(-logit)))
    }

    const bars: FactorBar[] = rawMids.map((mid, t) => ({
      sec: t0 + t,
      ts: (t0 + t) * 1000,
      midpoint: mid,
      logitMid: safeLogit(mid),
      values: {
        // Purely lagging: refOdds echoes what the book ALREADY did 2 seconds ago
        refOdds: t >= 2 ? dLogits[t - 2] : 0,
      },
    }))

    const x = bars.slice(0, n - 1).map((b) => b.values.refOdds ?? 0)
    const y = bars.slice(1).map((b, i) => b.logitMid - bars[i].logitMid)
    const ll = computeLeadLag(x, y, 10)
    expect(ll.leadsBook).toBe(false)
    expect(ll.bestLagMs).toBeLessThanOrEqual(0)

    const report = runBatchFactorAttribution(bars, { horizonsSec: [1, 5], minSamples: 25 })
    const refHealth = report.allFeatureHealth.find((f) => f.id === 'refOdds')!
    expect(refHealth.leadsBook).toBe(false)
    expect(refHealth.status).toBe('DEMOTED')
  })

  it('enforces embargo >= h in purgedWalkForwardCV and distinguishes signal from noise', () => {
    const rand = makePrng(2026)
    const n = 120
    const XSig: number[][] = []
    const ySig: number[] = []
    const XNoise: number[][] = []
    const yNoise: number[] = []

    for (let i = 0; i < n; i++) {
      const x1 = (rand() - 0.5) * 2
      const x2 = (rand() - 0.5) * 2
      XSig.push([x1, x2])
      ySig.push(0.6 * x1 - 0.35 * x2 + (rand() - 0.5) * 0.15)
      XNoise.push([x1, x2])
      yNoise.push((rand() - 0.5) * 2)
    }

    const cvSig = purgedWalkForwardCV(XSig, ySig, 5, 1.0, 4)
    const cvNoise = purgedWalkForwardCV(XNoise, yNoise, 5, 1.0, 4)

    expect(cvSig.nTest).toBeGreaterThan(10)
    expect(cvSig.r2Oos).toBeGreaterThan(0.5)
    expect(cvNoise.r2Oos).toBeLessThan(0.08)

    // Verify ridge solver recovers direction accurately
    const ridge = solveRidgeRegression(XSig, ySig, 0.5)
    expect(ridge.betas[0]).toBeGreaterThan(0.4)
    expect(ridge.betas[1]).toBeLessThan(-0.2)
  })

  it('triggers privateInfoWarning when midpoint moves sharply with flat/unexplained factors', () => {
    const n = 60
    const t0 = 1_796_320_000
    const bars: FactorBar[] = []
    for (let t = 0; t < n; t++) {
      const mid = t < 30 ? 0.50 : 0.50 + ((t - 29) / 30) * 0.06
      bars.push({
        sec: t0 + t,
        ts: (t0 + t) * 1000,
        midpoint: mid,
        logitMid: safeLogit(mid),
        values: {
          ofiZ: 0,
          gameModel: 0,
        },
      })
    }

    const report = runBatchFactorAttribution(bars, {
      horizonsSec: [1, 5],
      attributionWindowSec: 60,
      minSamples: 20,
    })

    expect(report.totalMoveCents).toBeGreaterThan(5)
    expect(report.unexplainedShare).toBeGreaterThan(0.7)
    expect(report.privateInfoWarning).toBe(true)
  })

  it('enforces multi-week IC sign stability across 3 weekly slices', () => {
    const continuous = buildSyntheticBars(270, 55)
    const w1 = continuous.slice(0, 90)
    const w2 = continuous.slice(90, 180)
    const w3Consistent = continuous.slice(180, 270)

    // 2 weeks positive + 1 week flipped negative -> fails stability gate
    const w3Flipped = w3Consistent.map((b) => ({
      ...b,
      values: {
        ...b.values,
        gameModel: -(b.values.gameModel ?? 0), // Flipped sign in week 3!
      },
    }))
    const pooledUnstable = [...w1, ...w2, ...w3Flipped].slice(0, 270)

    const reportFlip = runBatchFactorAttribution(
      pooledUnstable,
      { horizonsSec: [1, 2, 5], minSamples: 25, minStableWeeks: 3 },
      [w1, w2, w3Flipped]
    )
    const flipGame = reportFlip.allFeatureHealth.find((f) => f.id === 'gameModel')!
    expect(flipGame.stabilityPassed).toBe(false)
    expect(flipGame.status).toBe('DEMOTED')

    // All 3 continuous weeks positive -> passes stability gate
    const reportStable = runBatchFactorAttribution(
      continuous,
      { horizonsSec: [1, 2, 5], minSamples: 25, minStableWeeks: 3 },
      [w1, w2, w3Consistent]
    )
    const stableGame = reportStable.allFeatureHealth.find((f) => f.id === 'gameModel')!
    expect(stableGame.weeksObserved).toBe(3)
    expect(stableGame.weeksPositive).toBe(3)
    expect(stableGame.stabilityPassed).toBe(true)
    expect(stableGame.status).toBe('ADMITTED')
  })

  it('handles cold-start warmup cleanly with zero false demotions', () => {
    const bars = buildSyntheticBars(12, 5)
    const report = runBatchFactorAttribution(bars, { horizonsSec: [1, 5], minSamples: 20 })

    expect(report.warmingUp).toBe(true)
    expect(report.demotedFactors).toHaveLength(0)
    expect(report.allFeatureHealth.every((f) => f.status === 'WARMING_UP')).toBe(true)
    expect(Number.isFinite(report.explainedPct)).toBe(true)
  })

  it('resamples rapid sub-second ticks into 1-second bars cleanly in FactorAttributionTracker', () => {
    const tracker = new FactorAttributionTracker({ minSamples: 20 })
    const baseMs = 1_796_330_000_000

    // 4 rapid ticks within same second (sec + 100ms, 300ms, 600ms, 900ms) -> 1 bar
    tracker.update({ ts: baseMs + 100, midpoint: 0.50, gameModelProb: 0.52, ofiZ: 0.5 })
    tracker.update({ ts: baseMs + 300, midpoint: 0.505, gameModelProb: 0.54, ofiZ: 0.8 })
    tracker.update({ ts: baseMs + 600, midpoint: 0.51, gameModelProb: 0.55, ofiZ: 1.1 })
    const r1 = tracker.update({ ts: baseMs + 900, midpoint: 0.51, gameModelProb: 0.56, ofiZ: 1.2 })

    expect(r1.barsCollected).toBe(1)

    // Next second should produce bar #2 with non-zero Δlogit for gameModel
    const r2 = tracker.update({ ts: baseMs + 1200, midpoint: 0.53, gameModelProb: 0.62, ofiZ: 1.6 })
    expect(r2.barsCollected).toBe(2)

    const bars = tracker.getBars()
    expect(bars).toHaveLength(2)
    expect(bars[0].values.ofiZ).toBe(1.2)
    expect(bars[1].values.gameModel).toBeGreaterThan(0.15)

    // Verify Spearman helper sanity as well
    const ic = computeSpearmanIC([1, 2, 3, 4, 5], [10, 20, 30, 40, 50])
    expect(ic.ic).toBeCloseTo(1, 5)
    expect(ic.tStat).toBeGreaterThan(10)
  })
})
