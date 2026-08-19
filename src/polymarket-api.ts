import crypto from 'crypto'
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

type RawLeaderboardRow = {
  rank?: string | number
  proxyWallet: string
  userName?: string
  vol?: number
  pnl?: number
  profileImage?: string
  xUsername?: string
  verifiedBadge?: boolean
  // Fields the Data API /v1/leaderboard actually returns but were previously ignored:
  traded?: number          // number of distinct markets traded
  markets_traded?: number  // alias for traded
  predictions?: number     // number of predictions placed
  lastTradeTimestamp?: number | string
  joinTimestamp?: number | string
  joinDate?: string        // ISO date when the wallet first traded
  largestPosition?: number
}

type RawMarket = Partial<GammaMarket> & {
  market_slug?: string
  question?: string
  volume?: number
  volume24hr?: number
  liquidity?: number
  closingTime?: string
  createdAt?: string
  updatedAt?: string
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
  proxyWallet: string
  asset?: string
  conditionId: string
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
}

type RawTrade = {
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
}

type RawActivity = RawTrade & {
  type?: UserActivity['type']
  usdcSize?: number
  transactionHash?: string
  name?: string
}

type RawHolderBucket = {
  token?: string
  holders?: Array<{
    proxyWallet: string
    pseudonym?: string
    name?: string
    profileImage?: string
    profileImageOptimized?: string
    displayUsernamePublic?: boolean
    outcomeIndex?: number
    amount?: number
    asset?: string
    bio?: string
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
  // Extract predictions count from whichever field the API provides
  const predictionsCount = toNumber(row.traded) || toNumber(row.markets_traded) || toNumber(row.predictions) || 0

  // Compute joinedAt from joinTimestamp or joinDate
  let joinedAt = 0
  if (row.joinTimestamp) {
    joinedAt = toMsTimestamp(row.joinTimestamp)
  } else if (row.joinDate && typeof row.joinDate === 'string') {
    const parsed = new Date(row.joinDate).getTime()
    if (Number.isFinite(parsed) && parsed > 0) joinedAt = parsed
  }
  const joinedDaysAgo = joinedAt > 0
    ? Math.max(0, Math.floor((Date.now() - joinedAt) / (24 * 60 * 60 * 1000)))
    : 0

  return {
    proxyWallet: row.proxyWallet,
    userUsername: row.userName,
    userDisplayName: row.userName,
    profileImage: row.profileImage,
    xUsername: row.xUsername,
    verifiedBadge: row.verifiedBadge,
    rank: toNumber(row.rank),
    pnl: toNumber(row.pnl),
    volume: toNumber(row.vol),
    predictionsCount,
    largestTrade: toNumber(row.largestPosition),
    joinedAt,
    joinedDaysAgo,
  }
}

function normalizeTrade(row: RawTrade): UserTrade {
  const size = toNumber(row.size)
  const price = toNumber(row.price)

  return {
    proxyWallet: row.proxyWallet || '',
    userUsername: row.pseudonym,
    conditionId: row.conditionId || '',
    marketId: row.conditionId || '',
    marketTitle: row.title || row.slug || 'Unknown market',
    outcome: row.outcome || 'Unknown',
    side: row.side || 'BUY',
    sharesTraded: size,
    pricePerShare: price,
    totalCost: size * price,
    timestamp: toMsTimestamp(row.timestamp),
    hashId: row.transactionHash || '',
    asset: row.asset || '',
    outcomeIndex: row.outcomeIndex,
    // Carry the chosen name too. Picking only one of the two labels here is what
    // made the same wallet appear under two names in different panels.
    traderName: row.name || undefined,
  }
}

function normalizePosition(row: RawPosition): UserPosition {
  return {
    proxyWallet: row.proxyWallet,
    userUsername: undefined,
    userDisplayName: undefined,
    conditionId: row.conditionId,
    marketId: row.conditionId,
    marketTitle: row.title || row.slug || 'Unknown market',
    outcome: row.outcome || 'Unknown',
    size: toNumber(row.size),
    avgPrice: toNumber(row.avgPrice),
    price: toNumber(row.curPrice ?? row.avgPrice),
    cashPnl: toNumber(row.cashPnl),
    percentPnl: toNumber(row.percentPnl),
    initialValue: toNumber(row.initialValue),
    currentValue: toNumber(row.currentValue),
    redeemable: Boolean(row.redeemable),
    mergeable: Boolean(row.mergeable),
    resolveTime: row.endDate || '',
    asset: row.asset || '',
  }
}

function normalizeActivity(row: RawActivity): UserActivity {
  return {
    proxyWallet: row.proxyWallet || '',
    userUsername: row.pseudonym,
    timestamp: toMsTimestamp(row.timestamp),
    type: row.type || 'TRADE',
    conditionId: row.conditionId || '',
    marketTitle: row.title || row.slug || 'Unknown market',
    outcome: row.outcome || 'Unknown',
    side: row.side,
    tokensChanged: toNumber(row.size),
    cashChanged: toNumber(row.usdcSize ?? row.price),
    hashId: row.transactionHash || '',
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

  private async requestJson<T>(url: string, init?: RequestInit, retries = 3): Promise<T> {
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

  /**
   * Look up an event by its slug.
   * Returns null if the slug is not found — callers must handle null.
   *
   * NOTE: The Gamma API does NOT support /events/{slug} path lookups (returns 422).
   * The ONLY supported lookup is GET /events?slug=<slug>.
   */
  async getEvent(idOrSlug: string): Promise<GammaEvent | null> {
    const bySlug = await this.getEvents({ slug: idOrSlug, limit: 1 })
    if (bySlug.events[0]) return bySlug.events[0]
    // Not found — return null (never a fabricated stand-in event).
    return null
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
      await this.dataLimiter.wait()

      const url = buildUrl(API_ENDPOINTS.DATA_API, '/positions', {
        user: params.user,
        limit: params.limit,
        offset: params.offset,
        conditionId: params.conditionId,
        market: params.market,
        sortBy: params.sortBy,
        sortDirection: params.sortDirection,
      })

      const payload = await this.requestJson<unknown>(url)
      const result = normalizeArray<RawPosition>(payload).map(normalizePosition)
      cache.set(cacheKey, result, CACHE_TTL.POSITIONS ?? 2 * 60 * 1000)
      return result
    } catch (err) {
      // Honest failure: return no positions rather than fabricated ones.
      console.warn('[Polymarket API] getPositions failed:', err)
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
      await this.dataLimiter.wait()

      const url = buildUrl(API_ENDPOINTS.DATA_API, '/trades', {
        user: params.user,
        limit: params.limit,
        offset: params.offset,
        market: params.market || params.conditionId,
        side: params.side,
        sortBy: params.sortBy,
        sortDirection: params.sortDirection,
        start: params.start,
        end: params.end,
      })

      const payload = await this.requestJson<unknown>(url)
      const result = normalizeArray<RawTrade>(payload).map(normalizeTrade)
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

    const cacheKey = `activity:${params.user}:${params.limit ?? 'all'}:${params.offset ?? 0}:${params.type ?? ''}:${params.conditionId ?? ''}:${params.market ?? ''}:${params.startTime ?? ''}:${params.endTime ?? ''}:${params.sortBy ?? ''}:${params.sortDirection ?? ''}:${params.side ?? ''}`
    const cached = cache.get<UserActivity[]>(cacheKey)
    if (cached) return cached

    try {
      await this.dataLimiter.wait()

      const url = buildUrl(API_ENDPOINTS.DATA_API, '/activity', {
        user: params.user,
        limit: params.limit,
        offset: params.offset,
        type: params.type,
        conditionId: params.conditionId,
        market: params.market,
        start: params.startTime,
        end: params.endTime,
        sortBy: params.sortBy,
        sortDirection: params.sortDirection,
        side: params.side,
      })

      const payload = await this.requestJson<unknown>(url)
      const result = normalizeArray<RawActivity>(payload).map(normalizeActivity)
      cache.set(cacheKey, result, CACHE_TTL.TRADER_ACTIVITY ?? 3 * 60 * 1000)
      return result
    } catch {
      return []
    }
  }

  async getTradedCount(user: string): Promise<number> {
    if (!isValidWallet(user)) {
      throw new Error('Invalid wallet address')
    }
    const cacheKey = `tradedCount:${user}`
    const cached = cache.get<number>(cacheKey)
    if (cached !== null && cached !== undefined) return cached

    try {
      await this.dataLimiter.wait()
      const url = buildUrl(API_ENDPOINTS.DATA_API, '/traded', { user })
      const payload = await this.requestJson<{ traded?: number }>(url)
      const result = toNumber(payload?.traded)
      cache.set(cacheKey, result, CACHE_TTL.TRADER_ACTIVITY ?? 3 * 60 * 1000)
      return result
    } catch {
      return 0
    }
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
      await this.dataLimiter.wait()

      const timePeriod = normalizeLeaderboardTimePeriod(params?.timePeriod)
      const orderBy = params?.orderBy ? String(params.orderBy).toUpperCase() : 'PNL'
      const limit = Math.min(Math.max(params?.limit ?? 25, 1), 50)
      const offset = Math.min(Math.max(params?.offset ?? 0, 0), 1000)

      const url = buildUrl(API_ENDPOINTS.DATA_API, '/v1/leaderboard', {
        limit,
        offset,
        timePeriod,
        orderBy,
        category: params?.category,
        user: params?.user,
        userName: params?.userName,
      })

      const payload = await this.requestJson<unknown>(url)
      const rows = normalizeArray<RawLeaderboardRow>(payload).map(normalizeLeaderboardRow)
      return rows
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
      await this.dataLimiter.wait()

      const url = buildUrl(API_ENDPOINTS.DATA_API, '/holders', {
        market: params.marketId,
        conditionId: params.conditionId,
        limit: params.limit,
        offset: params.offset,
        sortBy: params.sortBy,
        sortDirection: params.sortDirection,
      })

      const payload = await this.requestJson<unknown>(url)
      const buckets = normalizeArray<RawHolderBucket>(payload)
      const holders = buckets.flatMap((bucket) =>
        (bucket.holders || []).map((holder) => ({
          proxyWallet: holder.proxyWallet,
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
      )

      return holders
    } catch {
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

  async getClobMarket(conditionId: string): Promise<{ minTickSize: number } | null> {
    try {
      await this.clobLimiter.wait()
      const url = buildUrl(API_ENDPOINTS.CLOB_API, `/markets/${conditionId}`)
      const payload = await this.requestClobJson<Record<string, unknown>>(url)
      return { minTickSize: toNumber(payload.minimum_tick_size, 0.001) }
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
      console.warn('[Polymarket API] getOrderBook failed:', err)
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
      const url = buildUrl(API_ENDPOINTS.USER_PNL_API, '/user-pnl', {
        user_address: params.user,
        interval,
        fidelity,
      })
      // Fail fast on 429 (retries=1): the 15s host cooldown in the catch below
      // is this host's backoff, so a single 1015 pauses the whole host at once
      // instead of burning per-request retries during a sustained rate limit.
      const payload = await this.requestJson<unknown>(url, undefined, 1)
      // Response shape: [{ t: unixSeconds, p: cumulativePnlUsd }, ...]
      const points = normalizeArray<Record<string, unknown>>(payload)
        .map((item) => ({
          t: toMsTimestamp(item.t ?? item.timestamp),
          p: toNumber(item.p ?? item.pnl),
        }))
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
