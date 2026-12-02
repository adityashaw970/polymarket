import { describe, expect, it } from 'vitest'
import { WalletSkillTracker, analyzeWalletSkill } from './wallet-skill'

const T0 = 1_796_400_000_000

describe('analyzeWalletSkill & WalletSkillTracker', () => {
  it('separates positive-CLV sharp wallets from negative-CLV noise wallets', () => {
    const report = analyzeWalletSkill({
      currentMid: 0.65,
      regime: 'PRE_MATCH',
      trades: [
        // Sharp wallet buys early around 52¢–55¢ before book moves to 65¢
        { proxyWallet: '0xSharp1', traderName: 'AlphaTrader', side: 'BUY', price: 0.52, size: 1000, timestamp: T0, hashId: 's1' },
        { proxyWallet: '0xSharp1', traderName: 'AlphaTrader', side: 'BUY', price: 0.54, size: 1000, timestamp: T0 + 10_000, hashId: 's2' },
        { proxyWallet: '0xSharp1', traderName: 'AlphaTrader', side: 'BUY', price: 0.56, size: 1000, timestamp: T0 + 25_000, hashId: 's3' },
        // Noise wallet buys the top / sells the bottom (-5¢ CLV)
        { proxyWallet: '0xNoise1', traderName: 'Chaser', side: 'BUY', price: 0.72, size: 1000, timestamp: T0 + 30_000, hashId: 'n1' },
        { proxyWallet: '0xNoise1', traderName: 'Chaser', side: 'SELL', price: 0.59, size: 1000, timestamp: T0 + 45_000, hashId: 'n2' },
      ],
    })

    const sharp = report.walletLookup['0xsharp1']
    const noise = report.walletLookup['0xnoise1']

    expect(sharp.role).toBe('SHARP')
    expect(sharp.skillScore).toBeGreaterThanOrEqual(0.55)
    expect(sharp.clvCents).toBeGreaterThan(9)
    expect(sharp.hitRate).toBe(1)

    expect(noise.skillScore).toBeLessThan(0.35)
    expect(noise.clvCents).toBeLessThan(-4)
    expect(report.topWallets[0].wallet).toBe('0xsharp1')
  })

  it('identifies and downweights two-sided market makers', () => {
    const report = analyzeWalletSkill({
      currentMid: 0.50,
      trades: [
        { proxyWallet: '0xMM', side: 'BUY', price: 0.49, size: 10_000, timestamp: T0, hashId: 'm1' },
        { proxyWallet: '0xMM', side: 'SELL', price: 0.51, size: 9_800, timestamp: T0 + 20_000, hashId: 'm2' },
        { proxyWallet: '0xMM', side: 'BUY', price: 0.49, size: 10_000, timestamp: T0 + 40_000, hashId: 'm3' },
        { proxyWallet: '0xMM', side: 'SELL', price: 0.51, size: 9_800, timestamp: T0 + 60_000, hashId: 'm4' },
      ],
    })

    const mm = report.walletLookup['0xmm']
    expect(mm.role).toBe('MARKET_MAKER')
    expect(mm.makerShare).toBeGreaterThanOrEqual(0.65)
    expect(mm.skillScore).toBeLessThan(0.3)
    expect(report.makersFiltered).toBe(1)
    expect(report.topWallets).toHaveLength(0)
  })

  it('detects rapid self-cross wash bots and zeroes their weight in skillWeightedNetUsd', () => {
    const report = analyzeWalletSkill({
      currentMid: 0.60,
      trades: [
        { proxyWallet: '0xWash', side: 'BUY', price: 0.55, size: 2000, timestamp: T0, hashId: 'w1' },
        { proxyWallet: '0xWash', side: 'SELL', price: 0.552, size: 2000, timestamp: T0 + 4000, hashId: 'w2' },
        { proxyWallet: '0xWash', side: 'BUY', price: 0.551, size: 2000, timestamp: T0 + 8000, hashId: 'w3' },
        { proxyWallet: '0xWash', side: 'SELL', price: 0.55, size: 1500, timestamp: T0 + 11000, hashId: 'w4' },
      ],
    })

    const wash = report.walletLookup['0xwash']
    expect(wash.role).toBe('WASH_BOT')
    expect(wash.washRatio).toBeGreaterThanOrEqual(0.45)
    expect(report.washBotsFiltered).toBe(1)
    expect(report.skillWeightedNetUsd).toBe(0)
    expect(report.skilledPrints).toHaveLength(0)
  })

  it('detects both CO_TIMED_SPLIT and COMMON_FUNDER clusters via Union-Find', () => {
    const report = analyzeWalletSkill({
      currentMid: 0.64,
      regime: 'PRE_MATCH',
      trades: [
        // 3 separate wallets co-timed BUY within 3 seconds
        { proxyWallet: '0xSplit1', side: 'BUY', price: 0.58, size: 600, timestamp: T0, hashId: 'c1' },
        { proxyWallet: '0xSplit2', side: 'BUY', price: 0.585, size: 600, timestamp: T0 + 1500, hashId: 'c2' },
        { proxyWallet: '0xSplit3', side: 'BUY', price: 0.59, size: 600, timestamp: T0 + 3000, hashId: 'c3' },
        // 2 wallets at different times sharing common funder address
        { proxyWallet: '0xFundA', side: 'BUY', price: 0.57, size: 800, timestamp: T0 + 60_000, funderAddress: '0xMasterVault', hashId: 'f1' },
        { proxyWallet: '0xFundB', side: 'BUY', price: 0.58, size: 800, timestamp: T0 + 90_000, funderAddress: '0xMasterVault', hashId: 'f2' },
      ],
    })

    const coTimed = report.clusters.find((c) => c.reason === 'CO_TIMED_SPLIT')
    const commonFunder = report.clusters.find((c) => c.reason === 'COMMON_FUNDER')

    expect(coTimed).toBeDefined()
    expect(coTimed!.wallets).toHaveLength(3)
    expect(coTimed!.side).toBe('BUY')

    expect(commonFunder).toBeDefined()
    expect(commonFunder!.wallets).toHaveLength(2)
  })

  it('flags fresh-wallet insiders and assigns elevated skill in pre-match/general regimes', () => {
    const report = analyzeWalletSkill({
      currentMid: 0.58,
      regime: 'PRE_MATCH',
      category: 'GENERAL',
      priors: {
        '0xFresh': {
          proxyWallet: '0xFresh',
          walletAgeHours: 6,
          priorMarketsCount: 1,
        },
      },
      trades: [
        { proxyWallet: '0xFresh', userUsername: 'Mint-Owl', side: 'BUY', price: 0.55, size: 2200, timestamp: T0, hashId: 'fi1' },
      ],
    })

    const fi = report.walletLookup['0xfresh']
    expect(fi.role).toBe('FRESH_INSIDER')
    expect(fi.skillScore).toBeGreaterThanOrEqual(0.68)
    expect(report.freshInsiders).toHaveLength(1)
  })

  it('applies regime weighting across PRE_MATCH, LIVE_CALM esports, and SETTLING', () => {
    const trades = [
      { proxyWallet: '0xSharp', side: 'BUY' as const, price: 0.50, size: 3000, timestamp: T0, hashId: 'r1' },
      { proxyWallet: '0xSharp', side: 'BUY' as const, price: 0.52, size: 3000, timestamp: T0 + 5000, hashId: 'r2' },
    ]

    const preMatch = analyzeWalletSkill({ trades, currentMid: 0.62, regime: 'PRE_MATCH', category: 'ESPORTS' })
    const liveEsports = analyzeWalletSkill({ trades, currentMid: 0.62, regime: 'LIVE_CALM', category: 'ESPORTS' })
    const settling = analyzeWalletSkill({ trades, currentMid: 0.62, regime: 'SETTLING', category: 'ESPORTS' })

    expect(preMatch.regimeWeight).toBe(1.0)
    expect(liveEsports.regimeWeight).toBe(0.3)
    expect(settling.regimeWeight).toBe(0)

    expect(preMatch.effectiveSmartFlowScore).toBeGreaterThan(liveEsports.effectiveSmartFlowScore)
    expect(settling.effectiveSmartFlowScore).toBe(0)
  })

  it('computes 10s & 60s delayed-follow CLV decay via WalletSkillTracker', () => {
    const tracker = new WalletSkillTracker()
    tracker.recordMid(T0, 0.50)
    // Book rapidly moves +8¢ within 10s, +10¢ by 60s
    tracker.recordMid(T0 + 10_000, 0.58)
    tracker.recordMid(T0 + 60_000, 0.60)

    const report = tracker.analyze({
      currentMid: 0.60,
      trades: [
        { proxyWallet: '0xEarly', side: 'BUY', price: 0.50, size: 1000, timestamp: T0, hashId: 'd1' },
      ],
    })

    const w = report.walletLookup['0xearly']
    expect(w.clvCents).toBeCloseTo(10, 1)
    expect(w.delayedFollow10sClvCents).toBeCloseTo(2, 1)
    expect(w.delayedFollow60sClvCents).toBeCloseTo(0, 1)
  })

  it('deduplicates hashId and aggregates strictly by normalized proxyWallet regardless of changing labels', () => {
    const report = analyzeWalletSkill({
      currentMid: 0.65,
      trades: [
        { proxyWallet: '0xAbCd1234', userUsername: 'Pseudonym-One', side: 'BUY', price: 0.55, size: 1000, timestamp: T0, hashId: 'dup-hash' },
        // Exact same hashId repeated with chosen traderName -> must dedupe trade size, not double count $1,100
        { proxyWallet: '0xabcd1234', traderName: 'ChosenName', side: 'BUY', price: 0.55, size: 1000, timestamp: T0, hashId: 'dup-hash' },
        { proxyWallet: '0xABCD1234', traderName: 'ChosenName', side: 'BUY', price: 0.56, size: 1000, timestamp: T0 + 5000, hashId: 'uniq-2' },
      ],
    })

    expect(report.uniqueWallets).toBe(1)
    const w = report.walletLookup['0xabcd1234']
    expect(w.tradeCount).toBe(2)
    expect(w.label).toBe('ChosenName')
    expect(w.totalUsd).toBeCloseTo(1110, 2)
  })
})
