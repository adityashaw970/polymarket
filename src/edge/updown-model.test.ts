import { describe, expect, it } from 'vitest'
import { normCdf, probUp, realizedSigmaPerSec } from './updown-model'

describe('normCdf', () => {
  it('matches known values', () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 7)
    expect(normCdf(1.96)).toBeCloseTo(0.975, 4)
    expect(normCdf(-1)).toBeCloseTo(0.158655, 5)
  })
})

describe('probUp', () => {
  const base = { spot: 100_000, strike: 100_000, sigmaPerSec: 0.00003, twapWindowSec: 60, basisFrac: 0 }

  it('is 50% at the money with time left', () => {
    expect(probUp({ ...base, tauSec: 600 })).toBeCloseTo(0.5, 6)
  })

  it('moves toward certainty as time runs out with spot above strike', () => {
    const far = probUp({ ...base, spot: 100_100, tauSec: 600 })
    const near = probUp({ ...base, spot: 100_100, tauSec: 70 })
    expect(near).toBeGreaterThan(far)
    expect(far).toBeGreaterThan(0.5)
  })

  it('inside the TWAP window, the already-printed average dominates', () => {
    // 50s of the 60s window printed at +200 above strike; spot just dipped below.
    const p = probUp({ ...base, spot: 99_990, tauSec: 10, elapsedTwapAvg: 100_200 })
    expect(p).toBeGreaterThan(0.99)
  })

  it('basis uncertainty keeps a near-strike price away from certainty', () => {
    const p = probUp({ ...base, spot: 100_005, tauSec: 1, basisFrac: 0.0002, elapsedTwapAvg: 100_005 })
    expect(p).toBeLessThan(0.7)
  })
})

describe('realizedSigmaPerSec', () => {
  it('recovers per-second vol from 60s closes', () => {
    // alternating +/-1% per minute -> per-minute sd ~1%, per-second = 0.01/sqrt(60)
    const closes = [100]
    for (let i = 0; i < 200; i++) closes.push(closes[i] * (i % 2 ? 1.01 : 1 / 1.01))
    expect(realizedSigmaPerSec(closes, 60)).toBeCloseTo(0.01 / Math.sqrt(60), 3)
  })
})
