import { describe, expect, it } from 'vitest'
import { calculateWinRate, computeTrueWalletWinRate } from './utils'
import type { UserActivity, UserPosition, UserTrade } from './types'

function makePos(overrides: Partial<UserPosition>): UserPosition {
  return {
    proxyWallet: '0x1111111111111111111111111111111111111111',
    conditionId: '0x' + 'a'.repeat(64),
    marketId: 'mkt-1',
    marketTitle: 'Test Market',
    outcome: 'Yes',
    size: 0,
    avgPrice: 0.5,
    price: 1,
    cashPnl: 0,
    percentPnl: 0,
    initialValue: 100,
    currentValue: 0,
    redeemable: false,
    mergeable: false,
    resolveTime: '2026-01-01',
    status: 'CLOSED',
    realizedPnl: 0,
    ...overrides,
  }
}

describe('computeTrueWalletWinRate', () => {
  it('computes exact settled market win rate including closed losses and early profitable sells', () => {
    const closed: UserPosition[] = [
      makePos({ conditionId: 'c1', asset: 't1', realizedPnl: 250 }),  // win
      makePos({ conditionId: 'c2', asset: 't2', realizedPnl: -100 }), // loss (sold or expired)
      makePos({ conditionId: 'c3', asset: 't3', realizedPnl: 80 }),   // win (early sell)
      makePos({ conditionId: 'c4', asset: 't4', realizedPnl: -40 }),  // loss
    ]
    const stats = computeTrueWalletWinRate(closed)
    expect(stats.wins).toBe(2)
    expect(stats.losses).toBe(2)
    expect(stats.settledMarkets).toBe(4)
    expect(stats.winRate).toBeCloseTo(0.5, 4)
    expect(stats.realizedPnl).toBeCloseTo(190, 4)
  })

  it('nets hedged YES and NO legs within the same conditionId instead of double-counting', () => {
    const closed: UserPosition[] = [
      makePos({ conditionId: 'c1', asset: 'yes', outcome: 'Yes', realizedPnl: 300 }),
      makePos({ conditionId: 'c1', asset: 'no', outcome: 'No', realizedPnl: -180 }), // net +120 => 1 win
      makePos({ conditionId: 'c2', asset: 'yes', outcome: 'Yes', realizedPnl: 40 }),
      makePos({ conditionId: 'c2', asset: 'no', outcome: 'No', realizedPnl: -120 }), // net -80 => 1 loss
    ]
    const stats = computeTrueWalletWinRate(closed)
    expect(stats.wins).toBe(1)
    expect(stats.losses).toBe(1)
    expect(stats.settledMarkets).toBe(2)
    expect(stats.winRate).toBeCloseTo(0.5, 4)
  })

  it('counts unredeemed claimable wins and expired worthless open losses accurately', () => {
    const now = Date.parse('2026-11-30T12:00:00Z')
    const open: UserPosition[] = [
      makePos({
        conditionId: 'c-claim',
        status: 'OPEN',
        redeemable: true,
        currentValue: 200,
        initialValue: 100,
        cashPnl: 100,
        resolveTime: '2026-11-29T00:00:00Z',
      }),
      makePos({
        conditionId: 'c-expired-loss',
        status: 'OPEN',
        redeemable: false,
        currentValue: 0,
        initialValue: 150,
        cashPnl: -150,
        resolveTime: '2026-11-29T00:00:00Z',
      }),
      makePos({
        conditionId: 'c-live-open',
        status: 'OPEN',
        redeemable: false,
        currentValue: 120,
        initialValue: 100,
        cashPnl: 20,
        resolveTime: '2026-12-15T00:00:00Z',
      }),
    ]
    const stats = computeTrueWalletWinRate([], open, now)
    expect(stats.wins).toBe(1)
    expect(stats.losses).toBe(1)
    expect(stats.settledMarkets).toBe(2)
    expect(stats.winRate).toBeCloseTo(0.5, 4)
  })

  it('counts unredeemed $0 losing OPEN positions marked redeemable: true even with future resolveTime', () => {
    const now = Date.parse('2026-11-30T12:00:00Z')
    const closed: UserPosition[] = [
      makePos({ conditionId: 'c-win-1', asset: 't1', avgPrice: 0.6, realizedPnl: 500 }),
      makePos({ conditionId: 'c-win-2', asset: 't2', avgPrice: 0.7, realizedPnl: 500 }),
    ]
    const open: UserPosition[] = [
      makePos({
        conditionId: 'c-unredeemed-zero-loss',
        asset: 't3',
        status: 'OPEN',
        avgPrice: 0.65,
        price: 0,
        redeemable: true,
        currentValue: 0,
        initialValue: 2000,
        cashPnl: -2000,
        realizedPnl: -2000,
        resolveTime: '2026-12-10T00:00:00Z',
      }),
    ]
    const stats = computeTrueWalletWinRate(closed, open, now)
    expect(stats.wins).toBe(2)
    expect(stats.losses).toBe(1)
    expect(stats.settledMarkets).toBe(3)
    expect(stats.realizedPnl).toBeCloseTo(-1000, 2)
    expect(stats.dollarWinRate).toBeCloseTo(1000 / 3000, 4)
    expect(stats.profitFactor).toBeCloseTo(0.5, 4)
  })

  it('separates >=98c post-match bond farms from directional bets and computes honest dollarWinRate & profitFactor', () => {
    const bondFarms: UserPosition[] = Array.from({ length: 20 }, (_, i) =>
      makePos({
        conditionId: `bond-${i}`,
        asset: `b-${i}`,
        avgPrice: 0.999,
        realizedPnl: 5, // 20 x +$5 = +$100 tiny bond wins
      }),
    )
    const directional: UserPosition[] = [
      makePos({ conditionId: 'dir-w1', asset: 'dw1', avgPrice: 0.55, realizedPnl: 400 }),
      makePos({ conditionId: 'dir-w2', asset: 'dw2', avgPrice: 0.45, realizedPnl: 300 }),
      makePos({ conditionId: 'dir-l1', asset: 'dl1', avgPrice: 0.60, realizedPnl: -1200 }),
      makePos({ conditionId: 'dir-l2', asset: 'dl2', avgPrice: 0.75, realizedPnl: -800 }),
    ]
    const stats = computeTrueWalletWinRate([...bondFarms, ...directional], [])
    expect(stats.wins).toBe(22)
    expect(stats.losses).toBe(2)
    expect(stats.rawWinRate).toBeCloseTo(22 / 24, 4)
    expect(stats.realWins).toBe(2)
    expect(stats.realLosses).toBe(2)
    expect(stats.realSettledMarkets).toBe(4)
    // Primary winRate reflects directional markets (50%) instead of masking behind 91.7% bond farms
    expect(stats.winRate).toBeCloseTo(0.5, 4)
    // Dollar win rate & profit factor show net losing profile ($800 won vs $2000 lost -> 28.6%, 0.40x PF)
    expect(stats.dollarWinRate).toBeCloseTo(800 / 2800, 4)
    expect(stats.profitFactor).toBeCloseTo(800 / 2000, 4)
  })

  it('does not count a partial-hedge dust redeem below buy cost as a win in calculateWinRate', () => {
    const trades: UserTrade[] = [
      {
        proxyWallet: '0x1',
        conditionId: 'c1',
        marketId: 'c1',
        marketTitle: 'M1',
        outcome: 'Yes',
        side: 'BUY',
        sharesTraded: 500,
        pricePerShare: 0.8,
        totalCost: 400,
        timestamp: 1000,
        hashId: 'h1',
      },
    ]
    const redeems: UserActivity[] = [
      {
        proxyWallet: '0x1',
        timestamp: 2000,
        type: 'REDEEM',
        conditionId: 'c1',
        marketTitle: 'M1',
        outcome: 'No',
        tokensChanged: 10,
        cashChanged: 10, // redeemed $10 vs $400 spent -> net loss!
        hashId: 'h2',
      },
    ]
    expect(calculateWinRate(trades, redeems, [])).toBe(0)
  })
})
