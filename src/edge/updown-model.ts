// ============================================================================
// UP/DOWN WINDOW MODEL — P(Up) for Polymarket's short crypto windows
// ============================================================================
// These markets resolve "Up" if the Chainlink 60-second TWAP at the end of the
// window is >= the price at the start (per the market rules). Pricing the TWAP
// rather than the final tick matters: an average is less volatile than its last
// point, so a naive spot model is overconfident far from expiry and very wrong
// inside the last minute, where part of the average is already fixed.
//
// Model: log price is driftless Brownian with per-second vol sigma.
//   tau >= W:  TWAP - S  ~  N(0, sigma^2 S^2 (tau - W + W/3))
//   tau <  W:  TWAP = ((W - tau) * A + tau * avgFuture) / W, where A is the
//              average already printed; avgFuture - S ~ N(0, sigma^2 S^2 tau / 3)
//
// The reference price (Binance) is not the resolution source (Chainlink), so a
// basis term is added to the variance rather than pretending they are equal.

export interface UpDownInput {
  spot: number
  strike: number
  tauSec: number
  sigmaPerSec: number
  twapWindowSec: number
  /** Average reference price over the part of the TWAP window already elapsed. */
  elapsedTwapAvg?: number | null
  /** Std-dev of reference-vs-resolution-source basis, as a fraction of price. */
  basisFrac?: number
}

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 via erf), |err| < 1.5e-7. */
export function normCdf(x: number): number {
  const z = Math.abs(x) / Math.SQRT2
  const t = 1 / (1 + 0.3275911 * z)
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z)
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y)
}

export function probUp(i: UpDownInput): number {
  const W = i.twapWindowSec
  const tau = Math.max(0, i.tauSec)
  const basis = (i.basisFrac ?? 0.0002) * i.spot
  let mean: number
  let varPx: number
  if (tau >= W) {
    mean = i.spot
    varPx = (i.sigmaPerSec * i.spot) ** 2 * (tau - W + W / 3)
  } else {
    const A = i.elapsedTwapAvg ?? i.spot
    mean = ((W - tau) * A + tau * i.spot) / W
    varPx = (tau / W) ** 2 * (i.sigmaPerSec * i.spot) ** 2 * (tau / 3)
  }
  const sd = Math.sqrt(varPx + basis * basis)
  if (!(sd > 0)) return mean >= i.strike ? 1 : 0
  return normCdf((mean - i.strike) / sd)
}

/** Per-second vol from a series of closes sampled every `stepSec` seconds. */
export function realizedSigmaPerSec(closes: number[], stepSec: number): number {
  const r: number[] = []
  for (let k = 1; k < closes.length; k++) {
    if (closes[k] > 0 && closes[k - 1] > 0) r.push(Math.log(closes[k] / closes[k - 1]))
  }
  if (r.length < 2) return 0
  const m = r.reduce((a, b) => a + b, 0) / r.length
  const v = r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1)
  return Math.sqrt(v / stepSec)
}
