/**
 * Wallet Skill Attribution, Maker/Wash Filtering, Fresh-Insider & Cluster Engine
 * ===============================================================================
 * Pure leaf module (zero imports from other `src/engines/*`) implementing §7.3 & §7.5
 * of `docs/ADVANCED_ORDERBOOK_SYSTEM.md`:
 *   - Strict wallet-address attribution & dedupe (`hashId` / composite key)
 *   - Empirical-Bayes Closing Line Value (CLV), hit-rate & Brier skill scoring
 *   - 10s / 60s delayed-follow CLV decay evaluation
 *   - Two-sided liquidity provider (market maker) & rapid self-cross wash-bot filtering
 *   - Fresh-wallet insider detection (new wallet + large one-sided bet)
 *   - Union-Find cluster detection (`COMMON_FUNDER` and `CO_TIMED_SPLIT`)
 *   - Regime-weighted `SmartFlow` score & `USD × skill` whale pins
 */

export type WalletRole =
  | 'SHARP'
  | 'FRESH_INSIDER'
  | 'MARKET_MAKER'
  | 'WASH_BOT'
  | 'NOISE'

export type WalletMarketRegime =
  | 'PRE_MATCH'
  | 'LIVE_CALM'
  | 'EVENT_SHOCK'
  | 'SETTLING'
  | 'RESOLVED'

export type WalletCategory = 'ESPORTS' | 'SPORTS' | 'GENERAL'

export interface WalletTradeInput {
  proxyWallet?: string
  traderName?: string
  userUsername?: string
  side: 'BUY' | 'SELL'
  price: number
  size: number
  timestamp: number
  hashId?: string
  isMaker?: boolean
  funderAddress?: string
}

export interface WalletPriorProfile {
  proxyWallet: string
  historicalClvCents?: number
  categoryBrier?: number
  realizedPnlUsd?: number
  sharpe?: number
  historicalTrades?: number
  walletAgeHours?: number
  priorMarketsCount?: number
  funderAddress?: string
}

export interface MidPointSample {
  ts: number
  mid: number
}

export interface WalletSkillProfile {
  wallet: string
  label: string
  role: WalletRole
  skillScore: number
  clvCents: number
  delayedFollow10sClvCents: number | null
  delayedFollow60sClvCents: number | null
  hitRate: number
  brierScore: number | null
  makerShare: number
  washRatio: number
  buyUsd: number
  sellUsd: number
  netUsd: number
  totalUsd: number
  tradeCount: number
  lastTradeAt: number
  avgEntryPrice: number
  clusterId: string | null
}

export interface WalletClusterAlert {
  clusterId: string
  wallets: string[]
  labels: string[]
  side: 'BUY' | 'SELL'
  totalUsd: number
  avgPrice: number
  spanMs: number
  avgSkill: number
  reason: 'COMMON_FUNDER' | 'CO_TIMED_SPLIT'
}

export interface SkilledWhalePrint {
  wallet: string
  label: string
  role: WalletRole
  side: 'BUY' | 'SELL'
  price: number
  size: number
  notionalUsd: number
  effectiveUsd: number
  skillScore: number
  clvCents: number
  timestamp: number
}

export interface WalletSkillReport {
  rawNetFlowUsd: number
  skillWeightedNetUsd: number
  regimeWeight: number
  effectiveSmartFlowScore: number
  attributedTradeShare: number
  uniqueWallets: number
  makersFiltered: number
  washBotsFiltered: number
  topWallets: WalletSkillProfile[]
  allWallets: WalletSkillProfile[]
  clusters: WalletClusterAlert[]
  freshInsiders: WalletSkillProfile[]
  skilledPrints: SkilledWhalePrint[]
  walletLookup: Record<string, WalletSkillProfile>
}

export interface WalletSkillConfig {
  clusterWindowMs?: number
  clusterMinUsd?: number
  washWindowMs?: number
  washMaxPriceDiff?: number
  freshInsiderMinUsd?: number
  minMarkerSkill?: number
  smartFlowScaleUsd?: number
  resolvedOutcome?: 0 | 1 | null
}

const DEFAULT_CONFIG: Required<Omit<WalletSkillConfig, 'resolvedOutcome'>> & {
  resolvedOutcome: 0 | 1 | null
} = {
  clusterWindowMs: 8000,
  clusterMinUsd: 400,
  washWindowMs: 15000,
  washMaxPriceDiff: 0.015,
  freshInsiderMinUsd: 500,
  minMarkerSkill: 0.35,
  smartFlowScaleUsd: 2000,
  resolvedOutcome: null,
}

function clampVal(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo
  return v < lo ? lo : v > hi ? hi : v
}

function normTs(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0
  return raw < 1e12 ? raw * 1000 : raw
}

function shortAddr(addr: string): string {
  if (addr.length <= 12) return addr
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`
}

export function resolveRegimeWeight(
  regime: WalletMarketRegime = 'LIVE_CALM',
  category: WalletCategory = 'GENERAL'
): number {
  if (regime === 'SETTLING' || regime === 'RESOLVED') return 0
  if (regime === 'EVENT_SHOCK') return 0.15
  if (regime === 'PRE_MATCH') return 1.0
  // LIVE_CALM: live esports/sports flow typically reacts AFTER book / scoreboard moves
  if (category === 'ESPORTS' || category === 'SPORTS') return 0.3
  return 0.65
}

interface NormalizedTrade {
  wallet: string
  label: string
  side: 'BUY' | 'SELL'
  price: number
  size: number
  usd: number
  ts: number
  isMaker?: boolean
  funderAddress?: string
}

function findNearestMid(sortedMids: MidPointSample[], targetTs: number, maxTolMs: number): number | null {
  if (sortedMids.length === 0) return null
  let lo = 0
  let hi = sortedMids.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (sortedMids[mid].ts < targetTs) lo = mid + 1
    else hi = mid
  }
  let best = sortedMids[lo]
  if (lo > 0) {
    const prev = sortedMids[lo - 1]
    if (Math.abs(prev.ts - targetTs) < Math.abs(best.ts - targetTs)) best = prev
  }
  return Math.abs(best.ts - targetTs) <= maxTolMs ? best.mid : null
}

/**
 * Pure batch wallet-skill, maker/wash filter, fresh-insider & cluster analyzer.
 */
export function analyzeWalletSkill(params: {
  trades: WalletTradeInput[]
  currentMid: number
  midHistory?: MidPointSample[]
  priors?: Record<string, WalletPriorProfile>
  regime?: WalletMarketRegime
  category?: WalletCategory
  now?: number
  config?: WalletSkillConfig
}): WalletSkillReport {
  const cfg = { ...DEFAULT_CONFIG, ...params.config }
  const regime = params.regime ?? 'LIVE_CALM'
  const category = params.category ?? 'GENERAL'
  const regimeWeight = resolveRegimeWeight(regime, category)

  const safeCurrentMid = clampVal(params.currentMid, 0.005, 0.995)
  const refMid = cfg.resolvedOutcome != null ? cfg.resolvedOutcome : safeCurrentMid

  const sortedMids = (params.midHistory ?? [])
    .filter((m) => Number.isFinite(m.ts) && Number.isFinite(m.mid) && m.mid > 0 && m.mid < 1)
    .map((m) => ({ ts: normTs(m.ts), mid: m.mid }))
    .sort((a, b) => a.ts - b.ts)

  // Normalized prior lookup (lowercase key)
  const normalizedPriors = new Map<string, WalletPriorProfile>()
  if (params.priors) {
    for (const [k, v] of Object.entries(params.priors)) {
      const addr = (v.proxyWallet || k).trim().toLowerCase()
      if (addr) normalizedPriors.set(addr, { ...v, proxyWallet: addr })
    }
  }

  // Deduplicate trades strictly before attribution
  const seenKeys = new Set<string>()
  const dedupedRaw: WalletTradeInput[] = []
  let rawNetFlowUsd = 0
  let totalRawUsd = 0
  let attributedRawUsd = 0

  for (const t of params.trades) {
    if (!Number.isFinite(t.price) || !Number.isFinite(t.size) || t.price <= 0 || t.price >= 1 || t.size <= 0) {
      continue
    }
    const ts = normTs(t.timestamp)
    if (ts <= 0) continue
    const key = t.hashId?.trim()
      ? `h:${t.hashId.trim()}`
      : `k:${ts}:${t.side}:${t.price.toFixed(4)}:${t.size.toFixed(2)}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    dedupedRaw.push({ ...t, timestamp: ts })

    const usd = t.price * t.size
    totalRawUsd += usd
    rawNetFlowUsd += t.side === 'BUY' ? usd : -usd
    if (t.proxyWallet && t.proxyWallet.trim().length > 0) {
      attributedRawUsd += usd
    }
  }

  const attributedTradeShare = totalRawUsd > 0 ? clampVal(attributedRawUsd / totalRawUsd, 0, 1) : 0

  // Group normalized attributed trades strictly by lowercase proxyWallet address
  const tradesByWallet = new Map<string, NormalizedTrade[]>()
  for (const t of dedupedRaw) {
    const wallet = t.proxyWallet?.trim().toLowerCase()
    if (!wallet) continue
    const label = t.traderName?.trim() || t.userUsername?.trim() || shortAddr(wallet)
    const entry: NormalizedTrade = {
      wallet,
      label,
      side: t.side,
      price: t.price,
      size: t.size,
      usd: t.price * t.size,
      ts: t.timestamp,
      isMaker: t.isMaker,
      funderAddress: t.funderAddress?.trim().toLowerCase() || undefined,
    }
    const list = tradesByWallet.get(wallet)
    if (list) list.push(entry)
    else tradesByWallet.set(wallet, [entry])
  }

  const profileMap = new Map<string, WalletSkillProfile>()
  const funderByWallet = new Map<string, string>()

  for (const [wallet, wTrades] of tradesByWallet.entries()) {
    wTrades.sort((a, b) => a.ts - b.ts)
    const prior = normalizedPriors.get(wallet)

    let buyUsd = 0
    let sellUsd = 0
    let explicitMakerUsd = 0
    let weightedPriceNum = 0
    let clvWeightedSum = 0
    let brierSum = 0
    let hitCount = 0
    let delay10Sum = 0
    let delay10Weight = 0
    let delay60Sum = 0
    let delay60Weight = 0
    let label = wTrades[0].label
    let lastTradeAt = 0
    let funder = prior?.funderAddress?.trim().toLowerCase() || ''

    for (const tr of wTrades) {
      if (tr.label && tr.label !== shortAddr(wallet)) label = tr.label
      if (!funder && tr.funderAddress) funder = tr.funderAddress
      if (tr.ts > lastTradeAt) lastTradeAt = tr.ts
      if (tr.side === 'BUY') buyUsd += tr.usd
      else sellUsd += tr.usd
      if (tr.isMaker) explicitMakerUsd += tr.usd

      weightedPriceNum += tr.price * tr.usd
      const sign = tr.side === 'BUY' ? 1 : -1
      const tradeClv = sign * (refMid - tr.price) * 100
      clvWeightedSum += tradeClv * tr.usd
      if (tradeClv > 0.25) hitCount++

      const impliedProb = tr.side === 'BUY' ? tr.price : 1 - tr.price
      const err = impliedProb - refMid
      brierSum += err * err

      if (sortedMids.length > 0) {
        const m10 = findNearestMid(sortedMids, tr.ts + 10_000, 8_000)
        if (m10 != null) {
          delay10Sum += sign * (refMid - m10) * 100 * tr.usd
          delay10Weight += tr.usd
        }
        const m60 = findNearestMid(sortedMids, tr.ts + 60_000, 25_000)
        if (m60 != null) {
          delay60Sum += sign * (refMid - m60) * 100 * tr.usd
          delay60Weight += tr.usd
        }
      }
    }

    if (funder) funderByWallet.set(wallet, funder)

    const totalUsd = buyUsd + sellUsd
    const netUsd = buyUsd - sellUsd
    const avgEntryPrice = totalUsd > 0 ? weightedPriceNum / totalUsd : refMid
    const clvCents = totalUsd > 0 ? clvWeightedSum / totalUsd : 0
    const hitRate = wTrades.length > 0 ? hitCount / wTrades.length : 0
    const brierScore = wTrades.length > 0 ? brierSum / wTrades.length : null
    const delayedFollow10sClvCents = delay10Weight > 0 ? delay10Sum / delay10Weight : null
    const delayedFollow60sClvCents = delay60Weight > 0 ? delay60Sum / delay60Weight : null

    const twoSidedBalance = totalUsd > 0 ? (2 * Math.min(buyUsd, sellUsd)) / totalUsd : 0
    const explicitMakerShare = totalUsd > 0 ? explicitMakerUsd / totalUsd : 0
    const makerShare = clampVal(Math.max(explicitMakerShare, 0.85 * twoSidedBalance), 0, 1)

    // Wash-bot detector: rapid opposite-side flips at almost identical prices
    const washedIdx = new Set<number>()
    for (let i = 0; i < wTrades.length; i++) {
      for (let j = i + 1; j < wTrades.length; j++) {
        if (wTrades[j].ts - wTrades[i].ts > cfg.washWindowMs) break
        if (
          wTrades[i].side !== wTrades[j].side &&
          Math.abs(wTrades[i].price - wTrades[j].price) <= cfg.washMaxPriceDiff
        ) {
          washedIdx.add(i)
          washedIdx.add(j)
        }
      }
    }
    let washedUsd = 0
    for (const idx of washedIdx) washedUsd += wTrades[idx].usd
    const washRatio = totalUsd > 0 ? clampVal(washedUsd / totalUsd, 0, 1) : 0

    // Empirical-Bayes skill estimation combining current CLV + optional historical prior
    const histWeight = prior?.historicalTrades != null ? Math.min(10, prior.historicalTrades * 0.25) : 0
    const obsWeight = wTrades.length
    const blendedClv =
      obsWeight + histWeight > 0
        ? (clvCents * obsWeight + (prior?.historicalClvCents ?? 0) * histWeight) /
          (obsWeight + histWeight + 2)
        : 0

    const clvComponent = 1 / (1 + Math.exp(-blendedClv / 1.8))
    const shrunkHitRate = (hitCount + 1) / (wTrades.length + 2)
    let rawSkill = 0.68 * clvComponent + 0.32 * shrunkHitRate

    if (prior?.categoryBrier != null && Number.isFinite(prior.categoryBrier)) {
      const brierBonus = clampVal((0.25 - prior.categoryBrier) * 0.8, -0.15, 0.15)
      rawSkill = clampVal(rawSkill + brierBonus, 0, 1)
    }
    if (prior?.sharpe != null && Number.isFinite(prior.sharpe) && prior.sharpe > 1) {
      rawSkill = clampVal(rawSkill + Math.min(0.1, (prior.sharpe - 1) * 0.04), 0, 1)
    }

    let skillScore = clampVal(rawSkill * (1 - 0.85 * makerShare) * (1 - washRatio), 0, 1)

    const isFreshProfile =
      (prior?.walletAgeHours != null && prior.walletAgeHours <= 48) ||
      (prior?.priorMarketsCount != null && prior.priorMarketsCount <= 2)
    const isMassiveSingleUnattributedEntry =
      !prior && wTrades.length === 1 && totalUsd >= cfg.freshInsiderMinUsd * 3

    let role: WalletRole = 'NOISE'
    if (washRatio >= 0.45) {
      role = 'WASH_BOT'
    } else if (makerShare >= 0.65 && (wTrades.length >= 4 || explicitMakerShare >= 0.65)) {
      role = 'MARKET_MAKER'
    } else if (
      twoSidedBalance <= 0.10 &&
      totalUsd >= cfg.freshInsiderMinUsd &&
      wTrades.length <= 5 &&
      (isFreshProfile || isMassiveSingleUnattributedEntry)
    ) {
      role = 'FRESH_INSIDER'
      const floor = regime === 'PRE_MATCH' || category === 'GENERAL' ? 0.68 : 0.45
      skillScore = Math.max(skillScore, floor)
    } else if (skillScore >= 0.55) {
      role = 'SHARP'
    }

    profileMap.set(wallet, {
      wallet,
      label,
      role,
      skillScore,
      clvCents,
      delayedFollow10sClvCents,
      delayedFollow60sClvCents,
      hitRate,
      brierScore,
      makerShare,
      washRatio,
      buyUsd,
      sellUsd,
      netUsd,
      totalUsd,
      tradeCount: wTrades.length,
      lastTradeAt,
      avgEntryPrice,
      clusterId: null,
    })
  }

  // Union-Find clustering across directional (non-maker, non-wash) wallets
  const directionalWallets = Array.from(profileMap.values())
    .filter((p) => p.role !== 'MARKET_MAKER' && p.role !== 'WASH_BOT')
    .map((p) => p.wallet)

  const parent = new Map<string, string>()
  const edgeReason = new Map<string, 'COMMON_FUNDER' | 'CO_TIMED_SPLIT'>()
  for (const w of directionalWallets) parent.set(w, w)

  const find = (x: string): string => {
    let r = parent.get(x) ?? x
    while (r !== (parent.get(r) ?? r)) r = parent.get(r) ?? r
    let cur = x
    while (cur !== r) {
      const nxt = parent.get(cur) ?? cur
      parent.set(cur, r)
      cur = nxt
    }
    return r
  }
  const union = (a: string, b: string, reason: 'COMMON_FUNDER' | 'CO_TIMED_SPLIT') => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent.set(rb, ra)
    const curReason = edgeReason.get(ra) ?? edgeReason.get(rb)
    edgeReason.set(ra, curReason === 'COMMON_FUNDER' || reason === 'COMMON_FUNDER' ? 'COMMON_FUNDER' : 'CO_TIMED_SPLIT')
  }

  // 1. Common-funder clustering
  const walletsByFunder = new Map<string, string[]>()
  for (const w of directionalWallets) {
    const f = funderByWallet.get(w)
    if (!f) continue
    const arr = walletsByFunder.get(f) ?? []
    arr.push(w)
    walletsByFunder.set(f, arr)
  }
  for (const ws of walletsByFunder.values()) {
    for (let i = 1; i < ws.length; i++) union(ws[0], ws[i], 'COMMON_FUNDER')
  }

  // 2. Co-timed same-side trade clustering (within clusterWindowMs)
  const dirSet = new Set(directionalWallets)
  const dirTrades = dedupedRaw
    .filter((t) => {
      const w = t.proxyWallet?.trim().toLowerCase()
      return w != null && dirSet.has(w)
    })
    .sort((a, b) => normTs(a.timestamp) - normTs(b.timestamp))

  for (let i = 0; i < dirTrades.length; i++) {
    const wi = dirTrades[i].proxyWallet!.trim().toLowerCase()
    const ti = normTs(dirTrades[i].timestamp)
    for (let j = i + 1; j < dirTrades.length; j++) {
      const tj = normTs(dirTrades[j].timestamp)
      if (tj - ti > cfg.clusterWindowMs) break
      const wj = dirTrades[j].proxyWallet!.trim().toLowerCase()
      if (wi === wj || dirTrades[i].side !== dirTrades[j].side) continue
      union(wi, wj, 'CO_TIMED_SPLIT')
    }
  }

  const components = new Map<string, string[]>()
  for (const w of directionalWallets) {
    const root = find(w)
    const arr = components.get(root) ?? []
    arr.push(w)
    components.set(root, arr)
  }

  const clusters: WalletClusterAlert[] = []
  let clusterIdx = 1
  for (const [root, ws] of components.entries()) {
    const reason = edgeReason.get(root) ?? 'CO_TIMED_SPLIT'
    const minMembers = reason === 'COMMON_FUNDER' ? 2 : 3
    if (ws.length < minMembers) continue

    const profiles = ws.map((w) => profileMap.get(w)!).filter(Boolean)
    const netSum = profiles.reduce((s, p) => s + p.netUsd, 0)
    const totalUsd = profiles.reduce((s, p) => s + p.totalUsd, 0)
    if (totalUsd < cfg.clusterMinUsd) continue

    const side: 'BUY' | 'SELL' = netSum >= 0 ? 'BUY' : 'SELL'
    // Verify majority agrees with cluster side so opposing stragglers don't merge falsely
    const aligned = profiles.filter((p) => (side === 'BUY' ? p.netUsd > 0 : p.netUsd < 0))
    if (aligned.length < minMembers) continue

    const compTrades = dirTrades.filter((t) => aligned.some((p) => p.wallet === t.proxyWallet!.trim().toLowerCase()))
    const minTs = compTrades.length > 0 ? Math.min(...compTrades.map((t) => normTs(t.timestamp))) : 0
    const maxTs = compTrades.length > 0 ? Math.max(...compTrades.map((t) => normTs(t.timestamp))) : 0

    const clusterId = `C${clusterIdx++}`
    for (const p of aligned) p.clusterId = clusterId

    clusters.push({
      clusterId,
      wallets: aligned.map((p) => p.wallet),
      labels: aligned.map((p) => p.label),
      side,
      totalUsd: aligned.reduce((s, p) => s + p.totalUsd, 0),
      avgPrice:
        aligned.reduce((s, p) => s + p.avgEntryPrice * p.totalUsd, 0) /
        Math.max(1e-6, aligned.reduce((s, p) => s + p.totalUsd, 0)),
      spanMs: Math.max(0, maxTs - minTs),
      avgSkill: aligned.reduce((s, p) => s + p.skillScore, 0) / aligned.length,
      reason,
    })
  }
  clusters.sort((a, b) => b.totalUsd - a.totalUsd)

  const allWallets = Array.from(profileMap.values()).sort(
    (a, b) => b.skillScore * Math.sqrt(b.totalUsd) - a.skillScore * Math.sqrt(a.totalUsd)
  )
  const walletLookup: Record<string, WalletSkillProfile> = {}
  for (const p of allWallets) walletLookup[p.wallet] = p

  let makersFiltered = 0
  let washBotsFiltered = 0
  let skillWeightedNetUsd = 0

  for (const p of allWallets) {
    if (p.role === 'MARKET_MAKER') makersFiltered++
    if (p.role === 'WASH_BOT') {
      washBotsFiltered++
      continue
    }
    skillWeightedNetUsd += p.netUsd * p.skillScore * (1 - p.makerShare)
  }

  const effectiveSmartFlowScore = clampVal(
    (skillWeightedNetUsd * regimeWeight) / Math.max(1, cfg.smartFlowScaleUsd),
    -3,
    3
  )

  const topWallets = allWallets
    .filter((p) => p.role !== 'MARKET_MAKER' && p.role !== 'WASH_BOT')
    .slice(0, 3)

  const freshInsiders = allWallets.filter((p) => p.role === 'FRESH_INSIDER')

  const skilledPrints: SkilledWhalePrint[] = []
  for (const t of dedupedRaw) {
    const w = t.proxyWallet?.trim().toLowerCase()
    if (!w) continue
    const prof = profileMap.get(w)
    if (!prof || prof.role === 'WASH_BOT' || prof.role === 'MARKET_MAKER') continue
    if (prof.skillScore < cfg.minMarkerSkill) continue
    const notionalUsd = t.price * t.size
    skilledPrints.push({
      wallet: prof.wallet,
      label: prof.label,
      role: prof.role,
      side: t.side,
      price: t.price,
      size: t.size,
      notionalUsd,
      effectiveUsd: notionalUsd * prof.skillScore,
      skillScore: prof.skillScore,
      clvCents: prof.clvCents,
      timestamp: normTs(t.timestamp),
    })
  }
  skilledPrints.sort((a, b) => a.timestamp - b.timestamp)

  return {
    rawNetFlowUsd,
    skillWeightedNetUsd,
    regimeWeight,
    effectiveSmartFlowScore,
    attributedTradeShare,
    uniqueWallets: allWallets.length,
    makersFiltered,
    washBotsFiltered,
    topWallets,
    allWallets,
    clusters,
    freshInsiders,
    skilledPrints,
    walletLookup,
  }
}

/**
 * Stateful tracker accumulating 1s midpoint history per token so wallet trades
 * can be scored for CLV, 10s/60s delayed-follow CLV decay, and clustering.
 */
export class WalletSkillTracker {
  private readonly cfg: WalletSkillConfig
  private readonly midHistory: MidPointSample[] = []
  private readonly maxHistoryPoints = 600

  constructor(config: WalletSkillConfig = {}) {
    this.cfg = config
  }

  reset(): void {
    this.midHistory.length = 0
  }

  recordMid(ts: number, mid: number): void {
    if (!Number.isFinite(ts) || !Number.isFinite(mid) || mid <= 0 || mid >= 1) return
    const nTs = normTs(ts)
    const last = this.midHistory[this.midHistory.length - 1]
    if (last && nTs - last.ts < 1000) {
      last.ts = nTs
      last.mid = mid
      return
    }
    this.midHistory.push({ ts: nTs, mid })
    while (this.midHistory.length > this.maxHistoryPoints) {
      this.midHistory.shift()
    }
  }

  analyze(params: {
    trades: WalletTradeInput[]
    currentMid: number
    priors?: Record<string, WalletPriorProfile>
    regime?: WalletMarketRegime
    category?: WalletCategory
    now?: number
  }): WalletSkillReport {
    return analyzeWalletSkill({
      ...params,
      midHistory: this.midHistory,
      config: this.cfg,
    })
  }
}
