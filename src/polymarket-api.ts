import crypto from 'crypto'
import dns from 'node:dns'
import axios from 'axios'

if (typeof window === 'undefined' && typeof dns.setDefaultResultOrder === 'function') {
  try {
    dns.setDefaultResultOrder('ipv4first')
  } catch { /* ignore in restricted runtimes */ }
}
import {
  API_ENDPOINTS,
  RATE_LIMITS,
} from './constants'
import { cache, CACHE_TTL } from './cache'
import {
  isValidConditionId,
  isValidWallet,
} from './utils'
import {
  CLOBPrice,
  GammaEvent,
  GammaMarket,
  LeaderboardUser,
  MarketHolder,
  OrderBook,
  PnLPoint,
  PriceLevel,
  UserActivity,
  UserPosition,
  UserProfile,
  UserTrade,
} from './types'

export interface ClobMarketMetadata {
  minTickSize: number
  minOrderSize?: number
  takerBaseFeeBps?: number
  makerBaseFeeBps?: number
  secondsDelay?: number
  negRisk?: boolean
  rewardsMaxSpread?: number
  rewardsMinSize?: number
}

type RawLeaderboardRow = {
  rank?: string | number
  // v1 used proxyWallet; v2 uses user_id
  proxyWallet?: string
  proxy_wallet?: string
  user_id?: string         // v2 primary wallet identifier
  userName?: string
  user_name?: string       // v2 snake_case alias
  vol?: number
  volume?: number          // v2 uses `volume` instead of `vol`
  pnl?: number
  profileImage?: string
  profile_image?: string   // v2 snake_case alias
  xUsername?: string
  x_username?: string      // v2 snake_case alias
  verifiedBadge?: boolean
  verified_badge?: boolean
  verified?: boolean       // v2 uses `verified`
  // Fields the Data API leaderboard may return:
  traded?: number          // number of distinct markets traded
  markets_traded?: number  // alias for traded
  predictions?: number     // number of predictions placed
  lastTradeTimestamp?: number | string
  last_trade_timestamp?: number | string
  joinTimestamp?: number | string
  join_timestamp?: number | string
  joinDate?: string
  join_date?: string
  largestPosition?: number
  largest_position?: number
}

type RawMarket = Omit<Partial<GammaMarket>, 'line' | 'secondsDelay' | 'feeRateBps'> & {
  market_slug?: string
  question?: string
  volume?: number
  volume24hr?: number
  liquidity?: number
  closingTime?: string
  createdAt?: string
  updatedAt?: string
  groupItemTitle?: string
  group_item_title?: string
  sportsMarketType?: string
  sports_market_type?: string
  umaResolutionStatus?: string
  uma_resolution_status?: string
  line?: number | string
  gameStartTime?: string
  game_start_time?: string
  secondsDelay?: number | string
  seconds_delay?: number | string
  feeRateBps?: number | string
  fee_rate_bps?: number | string
  takerBaseFee?: number | string
  negRisk?: boolean
  neg_risk?: boolean
}

type RawEvent = Partial<GammaEvent> & {
  volume?: number
  volume24hr?: number
  liquidity?: number
  eventDate?: string
  // The Gamma API returns embedded markets in a `markets` field (not groupedMarkets)
  markets?: RawMarket[]
}

type RawPosition = {
  // v1 camelCase fields
  proxyWallet?: string
  asset?: string
  conditionId?: string
  size?: number
  avgPrice?: number
  initialValue?: number
  currentValue?: number
  cashPnl?: number
  percentPnl?: number
  curPrice?: number
  redeemable?: boolean
  mergeable?: boolean
  title?: string
  slug?: string
  icon?: string
  eventSlug?: string
  outcome?: string
  endDate?: string
  // v2 snake_case fields
  proxy_wallet?: string
  token_id?: string
  condition_id?: string
  current_size?: number
  avg_price?: number
  entry_cost_usdc?: number
  total_cost_usdc?: number
  totalCostUsdc?: number
  current_value?: number
  current_price?: number
  realized_pnl?: number
  realizedPnl?: number
  total_pnl?: number
  percent_pnl?: number
  event_slug?: string
  end_date?: string
  outcome_index?: number
  status?: string
}

type RawTrade = {
  // v1 camelCase fields
  proxyWallet?: string
  side?: 'BUY' | 'SELL'
  asset?: string
  conditionId?: string
  size?: number
  price?: number
  timestamp?: number
  title?: string
  slug?: string
  eventSlug?: string
  outcome?: string
  transactionHash?: string
  /**
   * Polymarket returns TWO always-different labels for every wallet: `name` is the
   * one the trader chose, `pseudonym` is auto-generated ("Chilly-Jewelry"). Both are
   * human-looking, so a panel showing one and a panel showing the other makes a
   * single trader read as two different people doing the same trade. Both are
   * carried through deliberately; see `UserTrade.traderName`.
   */
  name?: string
  pseudonym?: string
  bio?: string
  profileImage?: string
  profileImageOptimized?: string
  outcomeIndex?: number
  // v2 snake_case fields
  proxy_wallet?: string
  token_id?: string
  condition_id?: string
  event_slug?: string
  transaction_hash?: string
  profile_image?: string
  profile_image_optimized?: string
  outcome_index?: number
  usdc_size?: number
}

type RawActivity = RawTrade & {
  type?: UserActivity['type']
  usdcSize?: number
}

type RawHolderBucket = {
  token?: string
  token_id?: string        // v2 field name
  holders?: Array<{
    proxyWallet?: string
    proxy_wallet?: string  // v2
    pseudonym?: string
    name?: string
    profileImage?: string
    profileImageOptimized?: string
    profile_image?: string           // v2
    profile_image_optimized?: string // v2
    displayUsernamePublic?: boolean
    display_username_public?: boolean // v2
    outcomeIndex?: number
    outcome_index?: number  // v2
    amount?: number
    asset?: string
    token_id?: string       // v2
    bio?: string
    verified?: boolean      // v2
  }>
}

/**
 * Thrown when an upstream returns HTTP 429 (including Cloudflare's Error 1015
 * "You are being rate limited"). Distinct from a generic request failure so
 * callers can pause/retry a wallet later instead of treating it as "no data".
 */
export class RateLimitError extends Error {
  readonly status = 429
  /** Suggested wait before retrying, in ms, if the server sent Retry-After. */
  readonly retryAfterMs?: number
  constructor(url: string, retryAfterMs?: number) {
    super(`Rate limited (429) for ${url}`)
    this.name = 'RateLimitError'
    this.retryAfterMs = retryAfterMs
  }
}

/** Parse an HTTP Retry-After header (delta-seconds or HTTP-date) into ms. */
function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined
  const secs = Number(header)
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000)
  const date = Date.parse(header)
  if (Number.isFinite(date)) return Math.max(0, date - Date.now())
  return undefined
}

class RateLimiter {
  private readonly capacity: number
  private readonly refillEveryMs: number
  private tokens: number
  private lastRefill = Date.now()

  constructor(capacity: number, refillEveryMs = 10_000) {
    this.capacity = Math.max(1, capacity)
    this.tokens = this.capacity
    this.refillEveryMs = refillEveryMs
  }

  async wait(): Promise<void> {
    this.refill()

    if (this.tokens < 1) {
      const waitTime = Math.ceil((1 - this.tokens) * (this.refillEveryMs / this.capacity))
      await new Promise((resolve) => setTimeout(resolve, waitTime))
      this.refill()
    }

    this.tokens -= 1
  }

  private refill(): void {
    const now = Date.now()
    const elapsed = now - this.lastRefill
    if (elapsed <= 0) return

    const refillAmount = (elapsed / this.refillEveryMs) * this.capacity
    this.tokens = Math.min(this.capacity, this.tokens + refillAmount)
    this.lastRefill = now
  }
}

function toNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : fallback
  }
  return fallback
}

function toMsTimestamp(value: unknown): number {
  const numeric = toNumber(value)
  if (numeric <= 0) return 0
  return numeric < 1_000_000_000_000 ? numeric * 1000 : numeric
}

function normalizeArray<T>(payload: unknown, fallbackKey?: string): T[] {
  if (Array.isArray(payload)) return payload as T[]
  if (payload && typeof payload === 'object' && fallbackKey) {
    const maybeArray = (payload as Record<string, unknown>)[fallbackKey]
    if (Array.isArray(maybeArray)) return maybeArray as T[]
  }
  return []
}

function buildUrl(base: string, path: string, params?: Record<string, string | number | boolean | undefined>): string {
  const url = new URL(path, base)
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === '') continue
      url.searchParams.set(key, String(value))
    }
  }
  return url.toString()
}

// ============================================================================
// DATA API v2 ADAPTER
// ============================================================================
// Polymarket retired Data API v1 (HTTP 410). v2 differs in four ways that all
// silently produced empty panels when only the path was changed:
//   1. Responses are wrapped: { data: [...] | {...}, pagination: { next_cursor } }
//   2. Every field is snake_case (proxy_wallet, condition_id, token_id, ...)
//   3. `offset` is REJECTED — pagination is cursor-only
//   4. Filters/sorts were renamed (market → condition, VOL → VOLUME, ...)
// Everything below funnels v2 back into the v1 shape the rest of the app
// already understands, so normalizers and route code stay unchanged.

export type V2Params = Record<string, string | number | boolean | undefined>
export interface V2Page {
  rows: Record<string, unknown>[]
  nextCursor: string | null
}

function snakeToCamel(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase())
}

/** Recursively camelCase keys and add the v1 aliases callers still read. */
function adaptV2Value(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(adaptV2Value)
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[snakeToCamel(k)] = adaptV2Value(v)
  }
  const alias = (from: string, to: string) => {
    if (out[to] === undefined && out[from] !== undefined && out[from] !== null) out[to] = out[from]
  }
  alias('tokenId', 'asset')          // trades / positions / holders
  alias('tokenId', 'token')          // holder buckets
  alias('userId', 'proxyWallet')     // leaderboard
  alias('volume', 'vol')             // leaderboard
  alias('verified', 'verifiedBadge') // leaderboard
  alias('rankPnl', 'rank')           // leaderboard ?user= lookup
  alias('currentSize', 'size')       // positions
  alias('currentPrice', 'curPrice')  // positions
  alias('totalPnl', 'cashPnl')       // positions
  alias('entryCostUsdc', 'initialValue') // positions
  return out
}

// v2 /positions only accepts these sort keys (verified against the live API).
const V2_POSITION_SORT: Record<string, string> = {
  tokens: 'TOKENS',
  value: 'CURRENT_VALUE',
  current: 'CURRENT_VALUE',
  cashpnl: 'TOTAL_PNL',
  percentpnl: 'TOTAL_PNL',
  totalpnl: 'TOTAL_PNL',
  realizedpnl: 'REALIZED_PNL',
  realized_pnl: 'REALIZED_PNL',
  timestamp: 'TIMESTAMP',
  price: 'PRICE',
}

/** Translate v1-style query params into what each v2 endpoint accepts. */
function translateV2Params(path: string, params: V2Params): V2Params {
  const out: V2Params = {}
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === '' || k === 'offset' || k === 'cursor') continue
    out[k] = v
  }

  // v2 filters by condition id with `condition`; `market` is rejected outright.
  const condition = out.condition ?? out.market ?? out.conditionId
  delete out.market
  delete out.conditionId
  if (condition !== undefined) out.condition = condition

  if (path.endsWith('/positions') && out.sortBy !== undefined) {
    const mapped = V2_POSITION_SORT[String(out.sortBy).toLowerCase()]
    if (mapped) out.sortBy = mapped
    else delete out.sortBy
  }
  // v2 /activity supports only TIMESTAMP DESC (its default); /holders sorts by amount.
  if (path.endsWith('/activity') || path.endsWith('/holders')) {
    delete out.sortBy
    delete out.sortDirection
  }
  if (path.endsWith('/leaderboard') && out.orderBy !== undefined) {
    const o = String(out.orderBy).toUpperCase()
    out.orderBy = o === 'VOL' ? 'VOLUME' : o
  }
  return out
}

function parseV2Page(payload: unknown): V2Page {
  if (Array.isArray(payload)) {
    return { rows: payload.map(adaptV2Value) as Record<string, unknown>[], nextCursor: null }
  }
  if (!payload || typeof payload !== 'object') return { rows: [], nextCursor: null }
  const p = payload as { data?: unknown; pagination?: { next_cursor?: unknown; has_more?: unknown } }
  const rows = Array.isArray(p.data) ? p.data : p.data && typeof p.data === 'object' ? [p.data] : []
  const next = p.pagination?.next_cursor
  const nextCursor = typeof next === 'string' && next && p.pagination?.has_more !== false ? next : null
  return { rows: rows.map(adaptV2Value) as Record<string, unknown>[], nextCursor }
}

function v2Key(path: string, params: V2Params): string {
  const entries = Object.entries(translateV2Params(path, params)).sort(([a], [b]) => a.localeCompare(b))
  return `${path}?${entries.map(([k, v]) => `${k}=${v}`).join('&')}`
}

/**
 * Single-page Data API v2 fetch for route-local callers. Throws RateLimitError
 * on 429 (so incremental scans can pause) and Error on any other failure.
 * Rows come back adapted to the v1 camelCase shape.
 */
export async function fetchDataApiV2(
  path: string,
  params: V2Params = {},
  opts: { timeoutMs?: number; cursor?: string } = {},
): Promise<V2Page> {
  const query = translateV2Params(path, params)
  if (opts.cursor) query.cursor = opts.cursor
  const url = buildUrl(API_ENDPOINTS.DATA_API, path, query)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 8_000)
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'PolymarketTracker/1.0' },
      signal: controller.signal,
    })
    if (res.status === 429) throw new RateLimitError(url, parseRetryAfter(res.headers.get('retry-after')))
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`Request failed (${res.status}) for ${url}${body ? `: ${body.slice(0, 200)}` : ''}`)
    }
    return parseV2Page(await res.json())
  } finally {
    clearTimeout(timer)
  }
}

function normalizeLeaderboardTimePeriod(
  value?: '1d' | '7d' | '30d' | '90d' | 'all' | 'DAY' | 'WEEK' | 'MONTH' | 'ALL' | string
): 'DAY' | 'WEEK' | 'MONTH' | 'ALL' {
  switch (String(value || 'DAY').toUpperCase()) {
    case '1D':
    case 'DAY':
      return 'DAY'
    case '7D':
    case 'WEEK':
      return 'WEEK'
    case '30D':
    case '90D':
    case 'MONTH':
      return 'MONTH'
    case 'ALL':
      return 'ALL'
    default:
      return 'DAY'
  }
}

function normalizeLeaderboardRow(row: RawLeaderboardRow): LeaderboardUser {
  // v2 returns `user_id` as the wallet identifier; fall back to v1 field names
  const wallet = row.user_id || row.proxyWallet || row.proxy_wallet || ''
  const userName = row.userName || row.user_name
  const profileImage = row.profileImage || row.profile_image
  const xUsername = row.xUsername || row.x_username
  const verifiedBadge = row.verifiedBadge ?? row.verified_badge ?? row.verified

  // Extract predictions count from whichever field the API provides
  const predictionsCount = toNumber(row.traded) || toNumber(row.markets_traded) || toNumber(row.predictions) || 0

  // Compute joinedAt from joinTimestamp / join_timestamp or joinDate / join_date
  let joinedAt = 0
  const joinTs = row.joinTimestamp || row.join_timestamp
  const joinDt = row.joinDate || row.join_date
  if (joinTs) {
    joinedAt = toMsTimestamp(joinTs)
  } else if (joinDt && typeof joinDt === 'string') {
    const parsed = new Date(joinDt).getTime()
    if (Number.isFinite(parsed) && parsed > 0) joinedAt = parsed
  }
  const joinedDaysAgo = joinedAt > 0
    ? Math.max(0, Math.floor((Date.now() - joinedAt) / (24 * 60 * 60 * 1000)))
    : 0

  return {
    proxyWallet: wallet,
    userUsername: userName,
    userDisplayName: userName,
    profileImage,
    xUsername,
    verifiedBadge,
    rank: toNumber(row.rank),
    pnl: toNumber(row.pnl),
    volume: toNumber(row.volume ?? row.vol),
    predictionsCount,
    largestTrade: toNumber(row.largestPosition ?? row.largest_position),
    joinedAt,
    joinedDaysAgo,
  }
}

function normalizeTrade(row: RawTrade): UserTrade {
  const size = toNumber(row.size)
  const price = toNumber(row.price)

  return {
    proxyWallet: row.proxyWallet || row.proxy_wallet || '',
    userUsername: row.pseudonym,
    conditionId: row.conditionId || row.condition_id || '',
    marketId: row.conditionId || row.condition_id || '',
    marketTitle: row.title || row.slug || 'Unknown market',
    outcome: row.outcome || 'Unknown',
    side: row.side || 'BUY',
    sharesTraded: size,
    pricePerShare: price,
    totalCost: size * price,
    timestamp: toMsTimestamp(row.timestamp),
    hashId: row.transactionHash || row.transaction_hash || '',
    asset: row.asset || row.token_id || '',
    outcomeIndex: row.outcomeIndex ?? row.outcome_index,
    // Carry the chosen name too. Picking only one of the two labels here is what
    // made the same wallet appear under two names in different panels.
    traderName: row.name || undefined,
  }
}

function normalizePosition(row: RawPosition): UserPosition {
  const wallet = row.proxyWallet || row.proxy_wallet || ''
  const conditionId = row.conditionId || row.condition_id || ''

  return {
    proxyWallet: wallet,
    userUsername: undefined,
    userDisplayName: undefined,
    conditionId,
    marketId: conditionId,
    marketTitle: row.title || row.slug || 'Unknown market',
    outcome: row.outcome || 'Unknown',
    size: toNumber(row.current_size ?? row.size),
    avgPrice: toNumber(row.avg_price ?? row.avgPrice),
    price: toNumber(row.current_price ?? row.curPrice ?? row.avg_price ?? row.avgPrice),
    cashPnl: toNumber(row.total_pnl ?? row.cashPnl),
    percentPnl: toNumber(row.percent_pnl ?? row.percentPnl),
    initialValue: toNumber(row.entry_cost_usdc ?? row.initialValue),
    currentValue: toNumber(row.current_value ?? row.currentValue),
    redeemable: Boolean(row.redeemable),
    mergeable: Boolean(row.mergeable),
    resolveTime: row.end_date || row.endDate || '',
    asset: row.asset || row.token_id || '',
    status: row.status,
    realizedPnl: row.realized_pnl !== undefined ? toNumber(row.realized_pnl) : undefined,
    totalCostUsdc: row.total_cost_usdc !== undefined ? toNumber(row.total_cost_usdc) : undefined,
  }
}

function normalizeActivity(row: RawActivity): UserActivity {
  return {
    proxyWallet: row.proxyWallet || row.proxy_wallet || '',
    userUsername: row.pseudonym,
    timestamp: toMsTimestamp(row.timestamp),
    type: row.type || 'TRADE',
    conditionId: row.conditionId || row.condition_id || '',
    marketTitle: row.title || row.slug || 'Unknown market',
    outcome: row.outcome || 'Unknown',
    side: row.side,
    tokensChanged: toNumber(row.size),
    cashChanged: toNumber(row.usdc_size ?? row.usdcSize ?? row.price),
    hashId: row.transactionHash || row.transaction_hash || '',
  }
}

function parseStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String)
  if (typeof value === 'string' && value.trim() !== '') {
    const trimmed = value.trim()
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) return parsed.map(String)
      } catch {
        // ignore parse failure and fall back
      }
    }
    return trimmed.split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
  }
  return []
}

function normalizeMarket(raw: RawMarket): GammaMarket {
  const outcomes = parseStringArray(raw.outcomes)
  const clobTokenIds = parseStringArray(raw.clobTokenIds)
  // Gamma returns outcomePrices as a JSON-string array of decimal strings
  // (e.g. "[\"0.06\",\"0.94\"]"), parallel to `outcomes`. parseStringArray
  // handles the string→array unwrap; toNumber turns each into a 0-1 price.
  const outcomePrices = parseStringArray(raw.outcomePrices).map((s) => toNumber(s))
  const events = Array.isArray(raw.events) ? raw.events : []
  const tags = Array.isArray(raw.tags) ? raw.tags : []

  return {
    id: raw.id || raw.conditionId || raw.slug || '',
    slug: raw.slug || raw.market_slug || '',
    title: raw.title || raw.question || 'Untitled market',
    description: raw.description || '',
    question: raw.question || raw.title || '',
    eventSlug: raw.eventSlug || '',
    active: Boolean(raw.active),
    closed: Boolean(raw.closed),
    archived: Boolean(raw.archived),
    volume24hr: toNumber(raw.volume24hr ?? raw.volume),
    volumeAll: toNumber(raw.volumeAll ?? raw.volume),
    liquidity: toNumber(raw.liquidity),
    createdAt: raw.createdAt || '',
    updatedAt: raw.updatedAt || '',
    endDate: raw.endDate || raw.closingTime || '',
    outcomes,
    clobTokenIds,
    outcomePrices,
    conditionId: raw.conditionId || raw.id || '',
    tags,
    events,
    groupItemTitle: raw.groupItemTitle || raw.group_item_title || undefined,
    sportsMarketType: raw.sportsMarketType || raw.sports_market_type || undefined,
    umaResolutionStatus: raw.umaResolutionStatus || raw.uma_resolution_status || undefined,
    line: raw.line != null && raw.line !== '' && Number.isFinite(Number(raw.line)) ? Number(raw.line) : undefined,
    gameStartTime: raw.gameStartTime || raw.game_start_time || undefined,
    secondsDelay:
      raw.secondsDelay != null || raw.seconds_delay != null
        ? toNumber(raw.secondsDelay ?? raw.seconds_delay, 0)
        : undefined,
    feeRateBps:
      raw.feeRateBps != null || raw.fee_rate_bps != null || raw.takerBaseFee != null
        ? toNumber(raw.feeRateBps ?? raw.fee_rate_bps ?? raw.takerBaseFee, 0)
        : undefined,
    negRisk: raw.negRisk ?? raw.neg_risk ?? undefined,
  }
}

function normalizeEvent(raw: RawEvent): GammaEvent {
  // Gamma API returns embedded markets in raw.markets (not raw.groupedMarkets)
  // We normalize both to cover any API version differences
  const rawMarkets: RawMarket[] = [
    ...(Array.isArray(raw.markets) ? raw.markets : []),
    ...(Array.isArray(raw.groupedMarkets) ? (raw.groupedMarkets as RawMarket[]) : []),
  ]
  const groupedMarkets = rawMarkets.map(normalizeMarket)
  const tags = Array.isArray(raw.tags) ? raw.tags : []

  return {
    id: raw.id || raw.slug || '',
    slug: raw.slug || '',
    title: raw.title || raw.description || 'Untitled event',
    description: raw.description || '',
    active: Boolean(raw.active),
    closed: Boolean(raw.closed),
    archived: Boolean(raw.archived),
    volume24hr: toNumber(raw.volume24hr ?? raw.volume),
    volumeAll: toNumber(raw.volumeAll ?? raw.volume),
    liquidity: toNumber(raw.liquidity),
    createdAt: raw.createdAt || '',
    endDate: raw.endDate || raw.eventDate || '',
    tags,
    groupedMarkets,
    live: typeof raw.live === 'boolean' ? raw.live : undefined,
    ended: typeof raw.ended === 'boolean' ? raw.ended : undefined,
    score: typeof raw.score === 'string' ? raw.score : null,
    period: typeof raw.period === 'string' ? raw.period : null,
    elapsed: typeof raw.elapsed === 'string' ? raw.elapsed : null,
    gameId: typeof raw.gameId === 'number' && Number.isFinite(raw.gameId) ? raw.gameId : null,
  }
}

// ============================================================================
// CLOB L2 HMAC Authentication
// Set POLY_API_KEY, POLY_API_SECRET, POLY_API_PASSPHRASE, POLY_ADDRESS in .env.local
// See: https://docs.polymarket.com/developers/clob-api/authentication
// ============================================================================
function buildClobL2Headers(method: string, path: string, body = ''): Record<string, string> {
  const apiKey = process.env.POLY_API_KEY
  const secret = process.env.POLY_API_SECRET
  const passphrase = process.env.POLY_API_PASSPHRASE
  const address = process.env.POLY_ADDRESS

  if (!apiKey || !secret || !passphrase || !address) return {}

  const timestamp = Math.floor(Date.now() / 1000).toString()
  // Message = timestamp + method + path + body
  const message = timestamp + method.toUpperCase() + path + body
  const hmac = crypto.createHmac('sha256', Buffer.from(secret, 'base64'))
  hmac.update(message)
  const signature = hmac.digest('base64')

  return {
    'POLY_ADDRESS': address,
    'POLY_SIGNATURE': signature,
    'POLY_TIMESTAMP': timestamp,
    'POLY_API_KEY': apiKey,
    'POLY_PASSPHRASE': passphrase,
  }
}

export class PolymarketAPI {
  private readonly gammaLimiter = new RateLimiter(RATE_LIMITS.GAMMA_API_GENERAL)
  private readonly dataLimiter = new RateLimiter(RATE_LIMITS.DATA_API_GENERAL)
  private readonly clobLimiter = new RateLimiter(RATE_LIMITS.CLOB_API_GENERAL)

  // user-pnl-api.polymarket.com is a SEPARATE Cloudflare-fronted host with a
  // much stricter limit than the Data API — bursting it returns Error 1015.
  // Instead of a token bucket (which permits a big instantaneous burst), we
  // serialize user-pnl requests behind a promise chain and space them by a
  // fixed minimum gap, so no more than ~1 request starts per gap. On a 429 we
  // additionally cool the whole host down for a while.
  private readonly USER_PNL_MIN_GAP_MS = 200 // ~5 requests/sec, no bursts
  private readonly USER_PNL_COOLDOWN_MS = 15_000 // pause the host after a 1015
  private userPnlChain: Promise<void> = Promise.resolve()
  private lastUserPnlAt = 0
  private userPnlCooldownUntil = 0

  private async requestJson<T>(url: string, init?: RequestInit, retries = 4): Promise<T> {
    let lastError: Error | null = null
    for (let i = 0; i < retries; i++) {
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 8_000)
      let retryAfterMs: number | undefined
      let fatalClientError = false
      try {
        const response = await fetch(url, {
          ...init,
          signal: controller.signal,
          headers: {
            'Accept': 'application/json',
            'User-Agent': 'Mozilla/5.0 (compatible; PolymarketTracker/1.0)',
            ...(init?.headers as Record<string, string> | undefined),
          },
        })
        clearTimeout(timeoutId)
        if (response.ok) {
          return await response.json() as T
        }
        let body = ''
        try { body = await response.text() } catch { /* ignore */ }

        // 429 is retryable (honor Retry-After below); other 4xx won't change on
        // retry, so fail fast. 5xx falls through to the exponential backoff.
        if (response.status === 429) {
          retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
          lastError = new RateLimitError(url, retryAfterMs)
        } else {
          lastError = new Error(`Request failed (${response.status}) for ${url}${body ? `: ${body.slice(0, 200)}` : ''}`)
          // Non-429 client errors won't change on retry — fail fast.
          if (response.status >= 400 && response.status < 500) fatalClientError = true
        }
      } catch (err) {
        clearTimeout(timeoutId)
        if (err instanceof Error && err.name === 'AbortError') {
          lastError = new Error(`Request timed out after 8s for ${url}`)
        } else {
          lastError = err instanceof Error ? err : new Error(String(err))
        }
        // Windows Node undici sometimes drops keep-alive sockets with ECONNRESET;
        // fallback cleanly to axios on the retry attempt.
        if (typeof window === 'undefined' && (!init?.method || init.method === 'GET')) {
          try {
            const axResp = await axios.get<T>(url, { timeout: 6_000, headers: { Accept: 'application/json' } })
            return axResp.data
          } catch { /* continue retry backoff */ }
        }
      }
      if (fatalClientError) break
      if (i < retries - 1) {
        // Honor Retry-After when the server sends it (capped), else exponential backoff.
        const backoff = 300 * Math.pow(2, i)
        const wait = Math.min(2_000, Math.max(backoff, retryAfterMs ?? 0))
        await new Promise((resolve) => setTimeout(resolve, wait))
      }
    }
    throw lastError || new Error(`Request failed for ${url}`)
  }

  /** Make an authenticated CLOB API request using L2 HMAC headers (if credentials set) */
  private async requestClobJson<T>(url: string, init?: RequestInit, retries = 3): Promise<T> {
    const parsedUrl = new URL(url)
    const path = parsedUrl.pathname + parsedUrl.search
    const method = (init?.method ?? 'GET').toUpperCase()
    const body = typeof init?.body === 'string' ? init.body : ''
    let authHeaders = buildClobL2Headers(method, path, body)

    let lastError: Error | null = null
    for (let i = 0; i < retries; i++) {
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 8_000)
      try {
        const response = await fetch(url, {
          ...init,
          signal: controller.signal,
          headers: {
            'Accept': 'application/json',
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0 (compatible; PolymarketTracker/1.0)',
            ...authHeaders,
            ...(init?.headers as Record<string, string> | undefined),
          },
        })
        clearTimeout(timeoutId)
        if (response.ok) {
          return await response.json() as T
        }
        let responseBody = ''
        try { responseBody = await response.text() } catch { /* ignore */ }
        
        // If auth failed (400, 401, 403) and we used auth headers, fallback to public (clear headers)
        if ((response.status === 400 || response.status === 401 || response.status === 403) && Object.keys(authHeaders).length > 0) {
          console.warn(`[CLOB API] Request failed (${response.status}) for ${url}. Falling back to unauthenticated request...`)
          authHeaders = {}
          continue
        }

        // If it's a client error (except 429), throw immediately and don't retry
        if (response.status >= 400 && response.status < 500 && response.status !== 429) {
          throw new Error(`CLOB request failed (${response.status}) for ${url}${responseBody ? `: ${responseBody.slice(0, 200)}` : ''}`)
        }
        lastError = new Error(`CLOB request failed (${response.status}) for ${url}${responseBody ? `: ${responseBody.slice(0, 200)}` : ''}`)
      } catch (err) {
        clearTimeout(timeoutId)
        if (err instanceof Error && err.name === 'AbortError') {
          lastError = new Error(`CLOB request timed out after 8s for ${url}`)
        } else {
          lastError = err instanceof Error ? err : new Error(String(err))
        }
      }
      if (i < retries - 1) {
        await new Promise((resolve) => setTimeout(resolve, 200 * Math.pow(2, i)))
      }
    }
    throw lastError || new Error(`CLOB request failed for ${url}`)
  }

  async getMarkets(params?: {
    limit?: number
    offset?: number
    active?: boolean
    closed?: boolean
    tag?: string
    slug?: string
    orderBy?: 'volume' | 'liquidity' | 'volumeAll'
    ascending?: boolean
  }): Promise<{ markets: GammaMarket[]; count: number }> {
    try {
      await this.gammaLimiter.wait()

      const url = buildUrl(API_ENDPOINTS.GAMMA_API, '/markets', {
        limit: params?.limit,
        offset: params?.offset,
        active: params?.active,
        closed: params?.closed,
        tag: params?.tag,
        slug: params?.slug,
        orderBy: params?.orderBy,
        ascending: params?.ascending,
      })

      const payload = await this.requestJson<unknown>(url)
      const markets = normalizeArray<RawMarket>(payload, 'markets').map(normalizeMarket)
      const count =
        payload && typeof payload === 'object' && 'count' in payload
          ? toNumber((payload as Record<string, unknown>).count, markets.length)
          : markets.length

      return { markets, count }
    } catch (err) {
      // Honest failure: no fabricated markets. Callers get an empty set and can
      // surface a "couldn't load" / empty state rather than fake data.
      console.warn('[Polymarket API] getMarkets failed:', err)
      return { markets: [], count: 0 }
    }
  }

  async getMarket(idOrSlug: string): Promise<GammaMarket | null> {
    const bySlug = await this.getMarkets({ slug: idOrSlug, limit: 1 })
    if (bySlug.markets[0]) return bySlug.markets[0]
    return null
  }

  async getEvents(params?: {
    limit?: number
    offset?: number
    active?: boolean
    closed?: boolean
    tag?: string
    slug?: string
    orderBy?: 'volume' | 'liquidity' | 'volumeAll'
    ascending?: boolean
  }): Promise<{ events: GammaEvent[]; count: number }> {
    try {
      await this.gammaLimiter.wait()

      const url = buildUrl(API_ENDPOINTS.GAMMA_API, '/events', {
        limit: params?.limit,
        offset: params?.offset,
        active: params?.active,
        closed: params?.closed,
        tag: params?.tag,
        slug: params?.slug,
        orderBy: params?.orderBy,
        ascending: params?.ascending,
      })

      const payload = await this.requestJson<unknown>(url)
      const events = normalizeArray<RawEvent>(payload, 'events').map(normalizeEvent)
      const count =
        payload && typeof payload === 'object' && 'count' in payload
          ? toNumber((payload as Record<string, unknown>).count, events.length)
          : events.length

      return { events, count }
    } catch (err) {
      // Honest failure: no fabricated events.
      console.warn('[Polymarket API] getEvents failed:', err)
      return { events: [], count: 0 }
    }
  }

  private readonly lastGoodEvents = new Map<string, GammaEvent>()

  /**
   * Look up an event by its slug.
   * Caches valid events for 60s and falls back to the last known copy if Gamma
   * hits a transient ECONNRESET so live polling never drops into a spurious 404.
   *
   * NOTE: The Gamma API does NOT support /events/{slug} path lookups (returns 422).
   * The ONLY supported lookup is GET /events?slug=<slug>.
   */
  async getEvent(idOrSlug: string): Promise<GammaEvent | null> {
    const cacheKey = `gamma-event:${idOrSlug}`
    const cached = cache.get<GammaEvent>(cacheKey)
    if (cached) return cached

    const bySlug = await this.getEvents({ slug: idOrSlug, limit: 1 })
    if (bySlug.events[0]) {
      const ev = bySlug.events[0]
      // Keep live event scores fresh (~3s) while closed/static events cache 60s
      const ttlMs = ev.live && !ev.ended ? 3_000 : 60_000
      cache.set(cacheKey, ev, ttlMs)
      this.lastGoodEvents.set(idOrSlug, ev)
      return ev
    }
    return this.lastGoodEvents.get(idOrSlug) ?? null
  }

  async search(query: string, limit = 10): Promise<unknown> {
    try {
      await this.gammaLimiter.wait()
      const url = buildUrl(API_ENDPOINTS.GAMMA_API, '/public-search', { query, limit })
      return await this.requestJson<unknown>(url)
    } catch {
      // Honest failure: no fabricated search hits.
      return { events: [], markets: [] }
    }
  }

  // --------------------------------------------------------------------------
  // Data API v2 transport: one page per request, offset emulated via cursors.
  // --------------------------------------------------------------------------
  private readonly v2Chain = new Map<string, { at: number; promise: Promise<V2Page> }>()
  private readonly V2_CHAIN_TTL_MS = 60_000

  private async requestV2Page(path: string, params: V2Params, cursor?: string): Promise<V2Page> {
    await this.dataLimiter.wait()
    const query = translateV2Params(path, params)
    if (cursor) query.cursor = cursor
    const payload = await this.requestJson<unknown>(buildUrl(API_ENDPOINTS.DATA_API, path, query))
    return parseV2Page(payload)
  }

  /**
   * Page `pageIndex` of a cursor walk. Memoized per (query, page) so concurrent
   * callers asking for offsets 0, 50, 100, ... share ONE sequential walk instead
   * of each re-walking from the start.
   */
  private chainedV2Page(path: string, params: V2Params, pageIndex: number): Promise<V2Page> {
    const key = `${v2Key(path, params)}#${pageIndex}`
    const now = Date.now()
    const hit = this.v2Chain.get(key)
    if (hit && now - hit.at < this.V2_CHAIN_TTL_MS) return hit.promise

    const promise = (async (): Promise<V2Page> => {
      if (pageIndex === 0) return this.requestV2Page(path, params)
      const prev = await this.chainedV2Page(path, params, pageIndex - 1)
      if (!prev.nextCursor) return { rows: [], nextCursor: null }
      return this.requestV2Page(path, params, prev.nextCursor)
    })()

    this.v2Chain.set(key, { at: now, promise })
    promise.catch(() => this.v2Chain.delete(key))
    if (this.v2Chain.size > 2000) {
      for (const [k, v] of this.v2Chain) if (now - v.at >= this.V2_CHAIN_TTL_MS) this.v2Chain.delete(k)
    }
    return promise
  }

  /** v1-style offset/limit read on top of v2 cursor pagination. */
  private async readV2(path: string, params: V2Params, offset = 0, limit?: number): Promise<Record<string, unknown>[]> {
    const off = Math.max(0, Math.floor(offset || 0))
    if (off === 0) {
      return (await this.requestV2Page(path, { ...params, limit })).rows
    }
    const size = Math.max(1, limit ?? 100)
    const p: V2Params = { ...params, limit: size }
    const first = Math.floor(off / size)
    const last = Math.floor((off + size - 1) / size)
    const rows: Record<string, unknown>[] = []
    for (let i = first; i <= last; i++) {
      const page = await this.chainedV2Page(path, p, i)
      rows.push(...page.rows)
      if (!page.nextCursor) break
    }
    const start = off - first * size
    return rows.slice(start, start + size)
  }

  async getPositions(params: {
    user: string
    limit?: number
    offset?: number
    conditionId?: string
    market?: string
    sortBy?: 'tokens' | 'value' | 'cashPnl' | 'percentPnl'
    sortDirection?: 'asc' | 'desc'
  }): Promise<UserPosition[]> {
    if (!isValidWallet(params.user)) {
      throw new Error('Invalid wallet address')
    }

    const cacheKey = `positions:${params.user}:${params.limit ?? 'all'}:${params.offset ?? 0}:${params.conditionId ?? ''}:${params.market ?? ''}:${params.sortBy ?? ''}:${params.sortDirection ?? ''}`
    const cached = cache.get<UserPosition[]>(cacheKey)
    if (cached) return cached

    try {
      const rows = await this.readV2('/v2/positions', {
        user: params.user,
        condition: params.conditionId || params.market,
        sortBy: params.sortBy,
        sortDirection: params.sortDirection,
      }, params.offset, params.limit)
      const result = rows.map((r) => normalizePosition(r as unknown as RawPosition))
      cache.set(cacheKey, result, CACHE_TTL.POSITIONS ?? 2 * 60 * 1000)
      return result
    } catch (err) {
      // Honest failure: return no positions rather than fabricated ones.
      console.warn('[Polymarket API] getPositions failed:', err)
      return []
    }
  }

  /**
   * Fetch closed/settled positions from Data API v2 (`status=CLOSED`, sorted newest first).
   * Walks up to `maxPages` (500 rows/page) via cursor pagination so active wallets
   * with >500 closed markets include deeper historical wins and losses.
   */
  async getClosedPositions(params: {
    user: string
    limit?: number
    maxPages?: number
  }): Promise<UserPosition[]> {
    if (!isValidWallet(params.user)) {
      throw new Error('Invalid wallet address')
    }
    const perPage = Math.min(Math.max(params.limit ?? 500, 1), 500)
    const maxPages = Math.min(Math.max(params.maxPages ?? 3, 1), 6)
    const cacheKey = `closed-positions-v2:${params.user.toLowerCase()}:${perPage}:${maxPages}`
    const cached = cache.get<UserPosition[]>(cacheKey)
    if (cached) return cached

    try {
      const allRows: Record<string, unknown>[] = []
      let cursor: string | undefined
      for (let i = 0; i < maxPages; i++) {
        const page = await this.requestV2Page('/v2/positions', {
          user: params.user,
          status: 'CLOSED',
          sortBy: 'TIMESTAMP',
          sortDirection: 'DESC',
          limit: perPage,
        }, cursor)
        allRows.push(...page.rows)
        if (!page.nextCursor || page.rows.length < perPage) break
        cursor = page.nextCursor
      }
      const result = allRows.map((r) => normalizePosition(r as unknown as RawPosition))
      cache.set(cacheKey, result, 5 * 60 * 1000)
      return result
    } catch (err) {
      console.warn('[Polymarket API] getClosedPositions failed:', err)
      return []
    }
  }

  async getTrades(params: {
    user?: string
    limit?: number
    offset?: number
    conditionId?: string
    market?: string
    side?: 'BUY' | 'SELL'
    sortBy?: 'timestamp' | 'tokens' | 'cash'
    sortDirection?: 'asc' | 'desc'
    start?: number
    end?: number
  }): Promise<UserTrade[]> {
    if (params.user && !isValidWallet(params.user)) {
      throw new Error('Invalid wallet address')
    }
    if (params.conditionId && !isValidConditionId(params.conditionId)) {
      throw new Error('Invalid condition ID')
    }

    const cacheKey = `trades:${params.user ?? ''}:${params.limit ?? 'all'}:${params.offset ?? 0}:${params.conditionId ?? ''}:${params.market ?? ''}:${params.side ?? ''}:${params.sortBy ?? ''}:${params.sortDirection ?? ''}:${params.start ?? ''}:${params.end ?? ''}`
    const cached = cache.get<UserTrade[]>(cacheKey)
    if (cached) return cached

    try {
      const rows = await this.readV2('/v2/trades', {
        user: params.user,
        condition: params.market || params.conditionId,
        side: params.side,
        sortBy: params.sortBy,
        sortDirection: params.sortDirection,
        start: params.start,
        end: params.end,
      }, params.offset, params.limit)
      const result = rows.map((r) => normalizeTrade(r as unknown as RawTrade))
      cache.set(cacheKey, result, CACHE_TTL.TRADER_ACTIVITY ?? 3 * 60 * 1000)
      return result
    } catch (err) {
      // Honest failure: return no trades. Fabricated fills here would feed the
      // live poller and open bogus paper positions, corrupting the track record.
      console.warn('[Polymarket API] getTrades failed:', err)
      return []
    }
  }

  async getActivity(params: {
    user: string
    limit?: number
    offset?: number
    type?: string
    conditionId?: string
    market?: string
    startTime?: number
    endTime?: number
    sortBy?: 'timestamp' | 'tokens' | 'cash'
    sortDirection?: 'asc' | 'desc'
    side?: 'BUY' | 'SELL'
  }): Promise<UserActivity[]> {
    if (!isValidWallet(params.user)) {
      throw new Error('Invalid wallet address')
    }
    // v2 /activity is newest-first only. An oldest-first request cannot be
    // honoured, so return nothing rather than mislabelled rows. For a wallet's
    // first-activity / join date use getUserStats().joinedAt instead.
    if (params.sortDirection === 'asc') return []

    const cacheKey = `activity:${params.user}:${params.limit ?? 'all'}:${params.offset ?? 0}:${params.type ?? ''}:${params.conditionId ?? ''}:${params.market ?? ''}:${params.startTime ?? ''}:${params.endTime ?? ''}:${params.side ?? ''}`
    const cached = cache.get<UserActivity[]>(cacheKey)
    if (cached) return cached

    try {
      const rows = await this.readV2('/v2/activity', {
        user: params.user,
        type: params.type,
        condition: params.conditionId || params.market,
        start: params.startTime,
        end: params.endTime,
        side: params.side,
      }, params.offset, params.limit)
      const result = rows.map((r) => normalizeActivity(r as unknown as RawActivity))
      cache.set(cacheKey, result, CACHE_TTL.TRADER_ACTIVITY ?? 3 * 60 * 1000)
      return result
    } catch (err) {
      console.warn('[Polymarket API] getActivity failed:', err)
      return []
    }
  }

  /**
   * Wallet stats from v2 /user-stats (replaces the retired /traded endpoint and
   * gives a real join date). Returns null when the upstream has no data.
   */
  async getUserStats(user: string): Promise<{ trades: number; joinedAt: number; biggestWin: number } | null> {
    if (!isValidWallet(user)) {
      throw new Error('Invalid wallet address')
    }
    const cacheKey = `userStats:${user.toLowerCase()}`
    const cached = cache.get<{ trades: number; joinedAt: number; biggestWin: number } | null>(cacheKey)
    if (cached) return cached

    try {
      const page = await this.requestV2Page('/v2/user-stats', { user })
      const row = page.rows[0]
      if (!row) return null
      const result = {
        trades: toNumber(row.trades),
        joinedAt: toMsTimestamp(row.joinDate),
        biggestWin: toNumber(row.biggestWin),
      }
      cache.set(cacheKey, result, 10 * 60 * 1000)
      return result
    } catch (err) {
      console.warn('[Polymarket API] getUserStats failed:', err)
      return null
    }
  }

  /** Number of predictions for a wallet (v2 /user-stats `trades`). 0 = unknown. */
  async getTradedCount(user: string): Promise<number> {
    if (!isValidWallet(user)) {
      throw new Error('Invalid wallet address')
    }
    const stats = await this.getUserStats(user)
    return stats?.trades ?? 0
  }

  async getLeaderboard(params?: {
    limit?: number
    offset?: number
    timePeriod?: '1d' | '7d' | '30d' | '90d' | 'all' | 'DAY' | 'WEEK' | 'MONTH' | 'ALL'
    orderBy?: 'pnl' | 'volume' | 'PNL' | 'VOL'
    category?: string
    user?: string
    userName?: string
  }): Promise<LeaderboardUser[]> {
    try {
      const timePeriod = normalizeLeaderboardTimePeriod(params?.timePeriod)
      const orderBy = params?.orderBy ? String(params.orderBy).toUpperCase() : 'PNL'
      const limit = Math.min(Math.max(params?.limit ?? 25, 1), 50)
      const offset = Math.min(Math.max(params?.offset ?? 0, 0), 1000)

      const rows = await this.readV2('/v2/leaderboard', {
        timePeriod,
        orderBy,
        category: params?.category,
        user: params?.user,
        userName: params?.userName,
      }, offset, limit)
      return rows
        .map((r) => normalizeLeaderboardRow(r as unknown as RawLeaderboardRow))
        .filter((u) => Boolean(u.proxyWallet))
    } catch (err) {
      // Honest failure: return no rows rather than fabricated leaderboard users.
      console.warn('[Polymarket API] getLeaderboard failed:', err)
      return []
    }
  }

  async getMarketHolders(params: {
    marketId: string
    conditionId?: string
    limit?: number
    offset?: number
    sortBy?: 'size' | 'value' | 'pnl'
    sortDirection?: 'asc' | 'desc'
  }): Promise<MarketHolder[]> {
    if (!isValidConditionId(params.marketId)) {
      throw new Error('Invalid market ID')
    }

    try {
      const buckets = (await this.readV2('/v2/holders', {
        condition: params.conditionId || params.marketId,
      }, params.offset, params.limit)) as unknown as RawHolderBucket[]

      return buckets.flatMap((bucket) =>
        (bucket.holders || []).map((holder) => ({
          proxyWallet: holder.proxyWallet || '',
          userUsername: holder.pseudonym || holder.name,
          userDisplayName: holder.name || holder.pseudonym,
          profileImage: holder.profileImageOptimized || holder.profileImage,
          outcome: String(holder.outcomeIndex ?? bucket.token ?? 'Unknown'),
          size: toNumber(holder.amount),
          averagePrice: 0,
          currentPrice: 0,
          cashPnl: 0,
          percentPnl: 0,
        }))
      ).filter((h) => Boolean(h.proxyWallet))
    } catch (err) {
      console.warn('[Polymarket API] getMarketHolders failed:', err)
      return []
    }
  }

  async getPrice(tokenId: string): Promise<CLOBPrice> {
    await this.clobLimiter.wait()
    const url = buildUrl(API_ENDPOINTS.CLOB_API, '/price', { token_id: tokenId })
    const payload = await this.requestClobJson<Record<string, unknown>>(url)
    // NOTE: on failure we intentionally reject rather than return a fabricated
    // price. The paper-trading ledger only accepts a mark when the fetcher
    // resolves, so a throw leaves positions honestly unmarked instead of
    // settling/marking them against a made-up number.
    return {
      tokenId,
      price: toNumber(payload.price, 0.5),
      timestamp: toNumber(payload.timestamp, Date.now()),
      bid: toNumber(payload.bid, NaN) || undefined,
      ask: toNumber(payload.ask, NaN) || undefined,
      midpoint: toNumber(payload.midpoint, NaN) || undefined,
    }
  }

  async getClobMarket(conditionId: string): Promise<ClobMarketMetadata | null> {
    try {
      await this.clobLimiter.wait()
      const url = buildUrl(API_ENDPOINTS.CLOB_API, `/markets/${conditionId}`)
      const payload = await this.requestClobJson<Record<string, unknown>>(url)
      const rewards =
        payload.rewards && typeof payload.rewards === 'object'
          ? (payload.rewards as Record<string, unknown>)
          : null
      const optNum = (v: unknown): number | undefined => {
        if (v == null || v === '') return undefined
        const n = Number(v)
        return Number.isFinite(n) ? n : undefined
      }
      return {
        minTickSize: toNumber(payload.minimum_tick_size, 0.001),
        minOrderSize: optNum(payload.minimum_order_size),
        takerBaseFeeBps: optNum(payload.taker_base_fee),
        makerBaseFeeBps: optNum(payload.maker_base_fee),
        secondsDelay: optNum(payload.seconds_delay),
        negRisk: typeof payload.neg_risk === 'boolean' ? payload.neg_risk : undefined,
        rewardsMaxSpread: optNum(rewards?.max_spread),
        rewardsMinSize: optNum(rewards?.min_size),
      }
    } catch {
      return null // fall back to 0.001 default
    }
  }

  async getOrderBook(tokenId: string): Promise<OrderBook> {
    try {
      await this.clobLimiter.wait()
      const url = buildUrl(API_ENDPOINTS.CLOB_API, '/book', { token_id: tokenId })
      const payload = await this.requestClobJson<Record<string, unknown>>(url)

      const rawBids = normalizeArray<Record<string, unknown>>(payload, 'bids').map((level) => ({
        price: toNumber(level.price),
        size: toNumber(level.size),
      }))
      const rawAsks = normalizeArray<Record<string, unknown>>(payload, 'asks').map((level) => ({
        price: toNumber(level.price),
        size: toNumber(level.size),
      }))

      const bids = rawBids.sort((a, b) => b.price - a.price).filter(l => l.size > 0)
      const asks = rawAsks.sort((a, b) => a.price - b.price).filter(l => l.size > 0)

      return {
        tokenId,
        bids,
        asks,
        timestamp: toMsTimestamp(payload.timestamp),
        conditionId: typeof payload.market === 'string' ? payload.market : undefined,
      }
    } catch (err) {
      // Honest failure: an empty book (no fabricated bids/asks). Consumers already
      // treat an empty book as "no liquidity / no data", so nothing invents depth.
      const msg = err instanceof Error ? err.message : String(err)
      if (!msg.includes('(404)')) {
        console.warn('[Polymarket API] getOrderBook failed:', msg)
      }
      return { tokenId, bids: [], asks: [], timestamp: Date.now() }
    }
  }

  async getProfile(address: string): Promise<UserProfile | null> {
    const cacheKey = `profile:${address}`
    const cached = cache.get<UserProfile>(cacheKey)
    if (cached) return cached

    try {
      const url = buildUrl(API_ENDPOINTS.GAMMA_API, '/public-profile', { address })
      const response = await fetch(url, { headers: { Accept: 'application/json' } })
      if (!response.ok) return null
      const data = await response.json() as Record<string, unknown>
      if (!data || typeof data !== 'object') return null

      let createdAt = 0
      if (typeof data.createdAt === 'string') {
        const parsed = new Date(data.createdAt).getTime()
        if (Number.isFinite(parsed) && parsed > 0) createdAt = parsed
      }

      const result: UserProfile = {
        address,
        username: (data.pseudonym || data.name) as string | undefined,
        displayName: (data.name || data.pseudonym) as string | undefined,
        profileImage: data.profileImage as string | undefined,
        bio: data.bio as string | undefined,
        createdAt,
        // Not exposed by the official /public-profile endpoint
        positionsValue: 0,
        volume: 0,
        pnl: 0,
        predictions: 0,
      }
      cache.set(cacheKey, result, 10 * 60 * 1000) // 10 min cache
      return result
    } catch {
      return null
    }
  }

  async getTradesForMarket(conditionId: string, limit = 500): Promise<UserTrade[]> {
    return this.getTrades({ market: conditionId, limit })
  }

  async getPriceHistory(params: {
    tokenId: string
    startTime?: number
    endTime?: number
    interval?: '1h' | '6h' | '1d' | '1w' | '1m' | 'max'
    fidelity?: number
    limit?: number
  }): Promise<CLOBPrice[]> {
    await this.clobLimiter.wait()
    // NOTE: The CLOB API uses 'market' (not 'token_id') for price history.
    // Time range: use interval (relative) OR startTs/endTs (absolute) — not both.
    // Response format per docs: array of { t: unixSeconds, p: price }
    const urlParams: Record<string, string | number | boolean | undefined> = {
      market: params.tokenId,
      fidelity: params.fidelity ?? 60,
    }
    if (params.startTime || params.endTime) {
      // Absolute range — convert ms → seconds if needed
      if (params.startTime) {
        urlParams.startTs = params.startTime > 1_000_000_000_000
          ? Math.floor(params.startTime / 1000)
          : params.startTime
      }
      if (params.endTime) {
        urlParams.endTs = params.endTime > 1_000_000_000_000
          ? Math.floor(params.endTime / 1000)
          : params.endTime
      }
    } else {
      urlParams.interval = params.interval ?? '1d'
    }
    const url = buildUrl(API_ENDPOINTS.CLOB_API, '/prices-history', urlParams)
    const payload = await this.requestJson<unknown>(url)
    // The API wraps results: { history: [{t, p}, ...] } or a bare array
    const raw = payload && typeof payload === 'object' && 'history' in (payload as object)
      ? (payload as Record<string, unknown>).history
      : payload
    return normalizeArray<Record<string, unknown>>(raw).map((item) => ({
      tokenId: params.tokenId,
      // docs: { t: unixTimestamp (seconds), p: price }
      price: toNumber(item.p ?? item.price),
      timestamp: toMsTimestamp(item.t ?? item.timestamp),
      bid: undefined,
      ask: undefined,
      midpoint: undefined,
    }))
  }

  /**
   * Serialize user-pnl requests behind a promise chain and space successive
   * grants by USER_PNL_MIN_GAP_MS. Concurrent callers queue fairly instead of
   * firing a simultaneous burst that trips Cloudflare's Error 1015.
   */
  private async userPnlThrottle(): Promise<void> {
    const prior = this.userPnlChain
    let release!: () => void
    this.userPnlChain = new Promise<void>((r) => (release = r))
    await prior
    const now = Date.now()
    const wait = this.lastUserPnlAt + this.USER_PNL_MIN_GAP_MS - now
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    this.lastUserPnlAt = Date.now()
    release()
  }

  /**
   * Fetch a wallet's REAL cumulative P&L time-series — the exact profit/loss
   * graph shown on their Polymarket profile. Points are { t: ms, p: usdPnl }
   * sorted oldest→newest. `interval=all` + `fidelity=1d` returns the full daily
   * history. Honest failure: an empty series (never a fabricated curve).
   */
  async getUserPnLSeries(params: {
    user: string
    interval?: 'all' | '1d' | '1w' | '1m' | 'max'
    fidelity?: '1d' | '1h' | number
  }): Promise<PnLPoint[]> {
    if (!isValidWallet(params.user)) {
      throw new Error('Invalid wallet address')
    }

    const interval = params.interval ?? 'all'
    const fidelity = params.fidelity ?? '1d'
    const cacheKey = `user-pnl:${params.user}:${interval}:${fidelity}`
    const cached = cache.get<PnLPoint[]>(cacheKey)
    if (cached) return cached

    // If the user-pnl host recently returned a 1015, don't touch the network:
    // throw so an incremental scan PAUSES (and retries this wallet later)
    // instead of treating it as "no data" and permanently skipping past it.
    if (Date.now() < this.userPnlCooldownUntil) {
      throw new RateLimitError(API_ENDPOINTS.USER_PNL_API)
    }

    try {
      await this.userPnlThrottle()
      // user-pnl-api.polymarket.com was retired; the series now lives on Data API v2.
      const url = buildUrl(API_ENDPOINTS.DATA_API, '/v2/user-pnl', {
        user: params.user,
        interval: interval === 'max' ? 'all' : interval,
        fidelity,
      })
      // Fail fast on 429 (retries=1): the 15s host cooldown in the catch below
      // is this host's backoff, so a single 1015 pauses the whole host at once
      // instead of burning per-request retries during a sustained rate limit.
      const payload = await this.requestJson<unknown>(url, undefined, 1)
      // v2 shape: { data: { points: [{ timestamp, economic_pnl, realized_pnl, unrealized_pnl, ... }] } }
      // v1 shape (kept for compat): [{ t, p }]
      const v2Points = (payload as { data?: { points?: unknown } } | null)?.data?.points
      const rawPoints = Array.isArray(v2Points)
        ? (v2Points as Record<string, unknown>[])
        : normalizeArray<Record<string, unknown>>(payload)
      const points = rawPoints
        .map((item) => {
          // economic_pnl = realized + unrealized + rewards/rebates: the total P&L
          // curve shown on the profile (what v1's `p` represented).
          const total =
            item.economic_pnl ?? item.p ?? item.pnl ??
            (item.realized_pnl !== undefined || item.unrealized_pnl !== undefined
              ? toNumber(item.realized_pnl) + toNumber(item.unrealized_pnl)
              : undefined)
          return {
            t: toMsTimestamp(item.timestamp ?? item.t),
            p: toNumber(total),
          }
        })
        .filter((pt) => pt.t > 0)
        .sort((a, b) => a.t - b.t)
      cache.set(cacheKey, points, CACHE_TTL.MARKET_DATA ?? 5 * 60 * 1000)
      return points
    } catch (err) {
      if (err instanceof RateLimitError) {
        // Cool the entire user-pnl host down and propagate, so a scan pauses
        // rather than skipping this wallet. (trader-detail catches → empty spark.)
        this.userPnlCooldownUntil = Date.now() + this.USER_PNL_COOLDOWN_MS
        console.warn(
          `[Polymarket API] user-pnl rate limited (1015) — cooling down ${this.USER_PNL_COOLDOWN_MS}ms`,
        )
        throw err
      }
      // Honest failure: no fabricated P&L curve. Callers surface an empty state.
      console.warn('[Polymarket API] getUserPnLSeries failed:', err)
      return []
    }
  }

  async getMidpoint(tokenId: string): Promise<number> {
    const book = await this.getOrderBook(tokenId)
    if (!book.bids.length || !book.asks.length) return 0.5
    // bids[0] = best bid (highest), asks[0] = best ask (lowest)
    return (book.bids[0].price + book.asks[0].price) / 2
  }

  async getSpread(tokenId: string): Promise<number> {
    const book = await this.getOrderBook(tokenId)
    if (!book.bids.length || !book.asks.length) return 0
    return Math.max(0, book.asks[0].price - book.bids[0].price)
  }
}

export const polymarketAPI = new PolymarketAPI()
