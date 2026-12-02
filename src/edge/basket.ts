// ============================================================================
// BASKET ARBITRAGE — the only family of Polymarket trades whose profit is an
// identity of the contracts rather than a forecast.
// ============================================================================
// Every trade here is a "basket": some legs bought at the ask, some sold at the
// bid, plus a constant cash flow fixed by the contract mechanics. The constant
// is what makes it arbitrage:
//
//   BINARY_BUY_SET   buy YES + buy NO                const +1  (the set redeems for $1)
//   BINARY_SELL_SET  sell YES + sell NO              const -1  (split $1 into the set first)
//   NR_BUY_ALL_YES   buy YES in every outcome        const +1  (exactly one YES pays)
//   NR_SELL_ALL_YES  sell YES in every outcome       const -1  ($1 -> split one market,
//                                                               convert its NO -> all other YES)
//   NR_BUY_ALL_NO    buy NO in every outcome         const N-1 (exactly N-1 NOs pay)
//   NR_CONVERT_i     buy NO_i, sell YES_j (j != i)   const 0   (convert NO_i -> YES_j atomically)
//
// The walker takes EQUAL share counts on every leg (that is what keeps the
// identity intact) down the ladders, and keeps going while the MARGINAL basket
// is still worth more than `minEdgePerBasket` after taker fees. It returns the
// size-weighted result, not the top-of-book headline.
//
// Fees use the venue's documented schedule (docs.polymarket.com/trading/fees):
//     fee = shares * rate * (p * (1 - p)) ^ exponent        (taker only)
//
// Pure and synchronous. No I/O.

export interface Level { price: number; size: number }

export interface Book {
  tokenId: string
  /** Ascending by price (best ask first). */
  asks: Level[]
  /** Descending by price (best bid first). */
  bids: Level[]
}

export interface FeeSchedule {
  rate: number
  exponent: number
  takerOnly: boolean
}

export type BasketKind =
  | 'BINARY_BUY_SET'
  | 'BINARY_SELL_SET'
  | 'NR_BUY_ALL_YES'
  | 'NR_SELL_ALL_YES'
  | 'NR_BUY_ALL_NO'
  | 'NR_CONVERT'

export interface BasketLeg {
  book: Book
  side: 'BUY' | 'SELL'
  fee: FeeSchedule | null
  label: string
  /** Venue minimum order size for this token, shares. */
  minSize?: number
}

export interface BasketSpec {
  kind: BasketKind
  key: string
  legs: BasketLeg[]
  /**
   * Cash flow per basket fixed by the contracts: +payout for buy-side baskets,
   * -acquisition cost for sell-side ones (split / convert).
   */
  constant: number
  /** On-chain operations needed besides the orders (split, convert, merge, redeem). */
  chainOps: string[]
}

export interface FilledLeg {
  label: string
  tokenId: string
  side: 'BUY' | 'SELL'
  shares: number
  vwap: number
  /** Worst price reached — post the order here (FOK) so cost cannot exceed plan. */
  limitPrice: number
  feeUsd: number
}

export interface BasketResult {
  kind: BasketKind
  key: string
  /** Value of the first basket (top of book), net of fees, $ per basket. */
  topEdge: number
  /** Baskets the walk took. */
  baskets: number
  /** Net profit across all baskets, after taker fees, before gas. */
  netProfitUsd: number
  /** Cash needed up front: buy notional + split/acquisition cost + fees. */
  capitalUsd: number
  feesUsd: number
  legs: FilledLeg[]
  chainOps: string[]
  /** Whether every leg clears the venue's minimum order size at this basket count. */
  meetsMinSize: boolean
}

const EPS = 1e-9

export function takerFeePerShare(price: number, fee: FeeSchedule | null): number {
  if (!fee || !(fee.rate > 0)) return 0
  const pq = price * (1 - price)
  if (pq <= 0) return 0
  return fee.rate * Math.pow(pq, fee.exponent || 1)
}

/** Venue rounds fees to 5 dp; anything under 0.00001 is free. */
export function takerFeeUsd(price: number, shares: number, fee: FeeSchedule | null): number {
  const raw = takerFeePerShare(price, fee) * shares
  return Math.round(raw * 1e5) / 1e5
}

export function normalizeBook(tokenId: string, rawBids: Level[], rawAsks: Level[]): Book {
  const clean = (ls: Level[]) =>
    ls.map((l) => ({ price: Number(l.price), size: Number(l.size) }))
      .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.size > EPS && l.price > 0 && l.price < 1)
  return {
    tokenId,
    asks: clean(rawAsks).sort((a, b) => a.price - b.price),
    bids: clean(rawBids).sort((a, b) => b.price - a.price),
  }
}

function ladder(leg: BasketLeg): Level[] {
  return leg.side === 'BUY' ? leg.book.asks : leg.book.bids
}

/**
 * Walk a basket down its ladders.
 *
 * Returns null if any leg has an empty ladder. Otherwise always returns a
 * result; `baskets === 0` means the top basket was not worth taking, and
 * `topEdge` says by how much it missed.
 */
export function walkBasket(
  spec: BasketSpec,
  opts: { maxCapitalUsd?: number; minEdgePerBasket?: number; maxBaskets?: number } = {},
): BasketResult | null {
  const maxCapital = opts.maxCapitalUsd ?? Infinity
  const minEdge = opts.minEdgePerBasket ?? 0
  const maxBaskets = opts.maxBaskets ?? Infinity

  const ladders = spec.legs.map(ladder)
  if (ladders.some((l) => l.length === 0)) return null

  const idx = spec.legs.map(() => 0)
  const rem = ladders.map((l) => l[0].size)
  const filled = spec.legs.map(() => ({ shares: 0, notional: 0, fee: 0, last: 0 }))

  const marginal = () => {
    let v = spec.constant
    let cashOut = spec.constant < 0 ? -spec.constant : 0
    for (let k = 0; k < spec.legs.length; k++) {
      const p = ladders[k][idx[k]].price
      const f = takerFeePerShare(p, spec.legs[k].fee)
      if (spec.legs[k].side === 'BUY') { v -= p + f; cashOut += p + f }
      else { v += p - f; cashOut += f }
    }
    return { value: v, cashOut }
  }

  const top = marginal().value
  let baskets = 0
  let capital = 0
  let net = 0

  while (baskets < maxBaskets - EPS) {
    if (spec.legs.some((_, k) => idx[k] >= ladders[k].length)) break
    const { value, cashOut } = marginal()
    if (value <= minEdge + EPS) break

    let size = Math.min(...rem, maxBaskets - baskets)
    if (cashOut > EPS) size = Math.min(size, (maxCapital - capital) / cashOut)
    if (size <= EPS) break

    for (let k = 0; k < spec.legs.length; k++) {
      const p = ladders[k][idx[k]].price
      filled[k].shares += size
      filled[k].notional += size * p
      filled[k].fee += size * takerFeePerShare(p, spec.legs[k].fee)
      filled[k].last = p
      rem[k] -= size
      if (rem[k] <= EPS) {
        idx[k] += 1
        if (idx[k] < ladders[k].length) rem[k] = ladders[k][idx[k]].size
      }
    }
    baskets += size
    capital += size * cashOut
    net += size * value
  }

  const legs: FilledLeg[] = spec.legs.map((leg, k) => ({
    label: leg.label,
    tokenId: leg.book.tokenId,
    side: leg.side,
    shares: filled[k].shares,
    vwap: filled[k].shares > EPS ? filled[k].notional / filled[k].shares : ladders[k][0].price,
    limitPrice: filled[k].shares > EPS ? filled[k].last : ladders[k][0].price,
    feeUsd: filled[k].fee,
  }))

  return {
    kind: spec.kind,
    key: spec.key,
    topEdge: top,
    baskets,
    netProfitUsd: net,
    capitalUsd: capital,
    feesUsd: legs.reduce((s, l) => s + l.feeUsd, 0),
    legs,
    chainOps: spec.chainOps,
    meetsMinSize: spec.legs.every((leg) => baskets + EPS >= (leg.minSize ?? 0)),
  }
}

// ---------------------------------------------------------------------------
// Basket constructors
// ---------------------------------------------------------------------------

export interface OutcomeBooks {
  label: string
  yes: Book
  no: Book
  fee: FeeSchedule | null
  minSize?: number
}

export function binaryBaskets(key: string, m: OutcomeBooks): BasketSpec[] {
  const leg = (book: Book, side: 'BUY' | 'SELL', label: string): BasketLeg =>
    ({ book, side, fee: m.fee, label, minSize: m.minSize })
  return [
    {
      kind: 'BINARY_BUY_SET', key, constant: 1, chainOps: ['merge (or hold to redeem)'],
      legs: [leg(m.yes, 'BUY', `${m.label}:YES`), leg(m.no, 'BUY', `${m.label}:NO`)],
    },
    {
      kind: 'BINARY_SELL_SET', key, constant: -1, chainOps: ['split'],
      legs: [leg(m.yes, 'SELL', `${m.label}:YES`), leg(m.no, 'SELL', `${m.label}:NO`)],
    },
  ]
}

/**
 * Neg-risk baskets for an event whose outcome set is COMPLETE (exactly one of
 * `outcomes` resolves YES). Callers must not pass an event with unnamed
 * placeholder outcomes that are missing from `outcomes`.
 */
export function negRiskBaskets(key: string, outcomes: OutcomeBooks[]): BasketSpec[] {
  const n = outcomes.length
  if (n < 2) return []
  const yesLegs = (side: 'BUY' | 'SELL') => outcomes.map((o): BasketLeg =>
    ({ book: o.yes, side, fee: o.fee, label: `${o.label}:YES`, minSize: o.minSize }))
  const specs: BasketSpec[] = [
    { kind: 'NR_BUY_ALL_YES', key, constant: 1, chainOps: ['hold to redeem'], legs: yesLegs('BUY') },
    { kind: 'NR_SELL_ALL_YES', key, constant: -1, chainOps: ['split', 'convert'], legs: yesLegs('SELL') },
    {
      kind: 'NR_BUY_ALL_NO', key, constant: n - 1, chainOps: ['hold to redeem (or convert)'],
      legs: outcomes.map((o) => ({ book: o.no, side: 'BUY', fee: o.fee, label: `${o.label}:NO`, minSize: o.minSize })),
    },
  ]
  for (let i = 0; i < n; i++) {
    const legs: BasketLeg[] = [
      { book: outcomes[i].no, side: 'BUY', fee: outcomes[i].fee, label: `${outcomes[i].label}:NO`, minSize: outcomes[i].minSize },
    ]
    for (let j = 0; j < n; j++) {
      if (j === i) continue
      legs.push({ book: outcomes[j].yes, side: 'SELL', fee: outcomes[j].fee, label: `${outcomes[j].label}:YES`, minSize: outcomes[j].minSize })
    }
    specs.push({ kind: 'NR_CONVERT', key: `${key}#${i}`, constant: 0, chainOps: ['convert'], legs })
  }
  return specs
}
