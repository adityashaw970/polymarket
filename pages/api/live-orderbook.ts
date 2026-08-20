import type { NextApiRequest, NextApiResponse } from 'next'
import { polymarketAPI } from '../../polymarket-api'
import { computeOrderBookAnalytics, createOrderBookSnapshot } from '@/orderbook-analytics'
import { processToken, type TokenSignal } from '@/signal-pipeline'
import { getBookRecorder, type RecorderStatus } from '@/book-recorder'
import { getSignalRunner, type RunnerStatus } from '@/signal-runner'
import { TRACK_RECORD_DEFAULTS } from '@/track-record'
import { getEventProbability } from '@/event-state/provider'
import type { EventProbability } from '@/event-state/provider'
import type { MatchFailure } from '@/event-state/map'
import { cache, CacheKeys, CACHE_TTL } from '../../cache'
import { createSuccessResponse, createErrorResponse, pLimit } from '../../utils'
import { APIResponse, GammaEvent, OrderBook, OrderBookAnalytics, CLOBPrice } from '../../types'

// ── Types ─────────────────────────────────────────────────────────────────────

interface LiveTokenData {
  tokenId: string
  outcomeIndex: number
  outcomeName: string
  analytics: OrderBookAnalytics | null
  /**
   * The canonical trade decision: one gated score, its inputs, and the reason it
   * cannot fire when it cannot. Null when the pipeline itself failed — which is
   * different from "no signal" and is rendered differently.
   */
  signal: TokenSignal | null
  /**
   * What the real world says, or why it cannot say it.
   *
   * The only input here that is not derived from the same tape as everything else,
   * which is why it is carried separately rather than folded into the signal: when
   * it is missing, the reason is worth reading, and when it is present but not
   * actionable, the distinction matters more than the number.
   */
  eventState: EventProbability | MatchFailure | null
  /**
   * Trades in this market the API labelled with neither an asset nor an outcome
   * index, so they could not be attributed to a token. Surfaced rather than hidden:
   * a non-zero value means this token's flow view is incomplete.
   */
  unattributedTrades: number
  bookSnapshot: {
    bids: { price: number; size: number }[]
    asks: { price: number; size: number }[]
    bidLevels: number
    askLevels: number
  } | null
  hasLiveBook: boolean
}

export interface LiveMarketData {
  marketId: string
  conditionId: string
  title: string
  question: string
  outcomes: string[]
  active: boolean
  closed: boolean
  volume24hr: number
  volumeAll: number
  liquidity: number
  endDate: string
  tokens: LiveTokenData[]
}

export interface LiveOrderbookResponse {
  eventSlug: string
  eventTitle: string
  eventDescription: string
  active: boolean
  closed: boolean
  computedAt: string
  resolvedVia: string
  markets: LiveMarketData[]
  summary: {
    totalMarkets: number
    activeMarkets: number
    totalTokensAnalyzed: number
    hasLiveData: boolean
    /**
     * MEAN ACROSS EVERY TOKEN IN THE EVENT — not a value for any one market.
     *
     * These were previously named `overall*` and rendered with the same labels as
     * the per-token cards, which is why the page showed "Composite Imbalance 54"
     * and "Composite Imbalance 45" side by side and looked self-contradicting. The
     * numbers were never in conflict; the labels hid a change of scope. The prefix
     * now carries the scope so a label cannot lose it.
     */
    eventAvgBidAskImbalance: number | null
    eventAvgWhaleActivity: number | null
    eventAvgVolatilityForecast: number | null
    /** Tokens whose signal currently clears every risk gate. */
    tokensClearingGates: number
  }
  /**
   * Whether the snapshot series is actually being recorded, and at what cadence.
   *
   * Here rather than in a separate endpoint because the failure it reports is the
   * one that made every signal on this page unfalsifiable: a 20.9s median snapshot
   * gap against a 20s pairing tolerance meant nothing could ever be scored, and it
   * stayed invisible for exactly as long as nothing measured it. `overall.scoreable
   * Tokens` is the answer to "can any of this be graded later".
   *
   * Never served from cache — the recorder's own clock is the point.
   */
  recording: RecorderStatus
  /**
   * Whether the state machine is being fed, and fast enough to arm.
   *
   * The companion to `recording`, and needed for the same reason: a dense snapshot
   * series with nothing evaluating against it produces a page full of scores and a
   * signal that can never fire. `overall.breakRate` is the number — it was ~0.6 on
   * the request path, meaning three in five observations reset the streak, and 512
   * consecutive stored signals never got past 0/5.
   *
   * Never served from cache, for the same reason as `recording`.
   */
  evaluation: RunnerStatus
  tip: string
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Parse a Polymarket URL to extract the event slug */
function extractSlugFromUrl(input: string): string | null {
  try {
    // Handle full URLs like https://polymarket.com/event/slug-here or /event/slug-here
    const urlPattern = /polymarket\.com\/event\/([a-z0-9-]+)/i
    const match = input.match(urlPattern)
    if (match?.[1]) return match[1]

    // Handle relative paths like /event/slug
    const pathPattern = /^\/event\/([a-z0-9-]+)/i
    const pathMatch = input.match(pathPattern)
    if (pathMatch?.[1]) return pathMatch[1]

    // Handle raw URL parsing
    const url = new URL(input.startsWith('http') ? input : `https://${input}`)
    const segments = url.pathname.split('/').filter(Boolean)
    const eventIdx = segments.indexOf('event')
    if (eventIdx >= 0 && segments[eventIdx + 1]) {
      return segments[eventIdx + 1]
    }
  } catch {
    // Not a valid URL, skip
  }
  return null
}

/** Score events by keyword relevance */
function scoreEvent(event: GammaEvent, kw: string): number {
  const k = kw.toLowerCase()
  const slug = event.slug.toLowerCase()
  const title = event.title.toLowerCase()
  const desc = (event.description ?? '').toLowerCase().slice(0, 300)

  let score = 0
  if (slug === k || slug === k.replace(/\s+/g, '-')) score += 120
  if (title.startsWith(k)) score += 90
  if (slug.includes(k.replace(/\s+/g, '-')) || slug.includes(k)) score += 70
  if (title.includes(k)) score += 55

  const words = k.split(/\s+/).filter(w => w.length > 2)
  for (const word of words) {
    if (slug.includes(word)) score += 18
    if (title.includes(word)) score += 14
    if (desc.includes(word)) score += 6
  }
  if (words.length > 1 && words.every(w => title.includes(w))) score += 30

  // Boost active events
  if (event.active && !event.closed) score += 20

  return score
}

/** Try to fetch an orderbook — returns null if the market is closed/unavailable */
async function tryFetchBook(tokenId: string): Promise<OrderBook | null> {
  try {
    const book = await polymarketAPI.getOrderBook(tokenId)
    if ((book.bids?.length ?? 0) > 0 || (book.asks?.length ?? 0) > 0) {
      return book
    }
    return null
  } catch {
    return null
  }
}



/**
 * How stale our copy of the book is, in ms.
 *
 * This is time since WE FETCHED IT, deliberately — not the venue's `timestamp`
 * field. Those are different quantities and confusing them breaks the gate in both
 * directions. `/book` returns the time the book LAST CHANGED: on a quiet market
 * that reads 81s old while the copy in hand is perfectly current, which would veto
 * every calm market as a "stale feed". And an unchanged book makes our copy MORE
 * likely to still be accurate, not less.
 *
 * What the staleness gate protects against is acting on a book that may have moved
 * since we looked, and only elapsed time since the fetch measures that.
 */
function copyAgeMs(receivedAt: number): number {
  return Math.max(0, Date.now() - receivedAt)
}

/**
 * How long the venue says the book has gone unchanged, ms — or null when the venue
 * omitted a usable timestamp. Not staleness: this is a quiescence reading, useful
 * for telling a dead market from a calm one. Kept separate so it can never be
 * mistaken for the age of our copy again.
 */
function bookQuiescenceMs(book: OrderBook, receivedAt: number): number | null {
  const venue = book.timestamp
  if (!Number.isFinite(venue) || venue <= 0) return null
  const age = receivedAt - venue
  // A clock skewed into the future, or an implausibly old stamp, means the venue
  // clock is unusable here — say so rather than reporting a fabricated number.
  if (age < -5_000 || age > 24 * 60 * 60 * 1_000) return null
  return Math.max(0, age)
}

/**
 * Recording health, measured against the tolerance the track record will use.
 *
 * The tolerance is not a free parameter here. Pairing a signal to its outcome fails
 * on the snapshot gap it happens to land in, so "is the cadence good enough" only
 * has an answer relative to the tolerance that will judge it — and asking it any
 * other way is how a 20.9s median passed for fine against a 20s tolerance.
 */
function recordingStatus(): RecorderStatus {
  return getBookRecorder().status(TRACK_RECORD_DEFAULTS.toleranceMs)
}

/**
 * Begin recording AND evaluating the given tokens.
 *
 * The two always start together, and the pairing is deliberate: recording without
 * evaluation gives a series nothing reads, and evaluation without recording scores
 * books it can never grade against. Both are cheap and idempotent, so this is safe
 * on the cached path as well as the cold one.
 */
function startWatching(tokenIds: string[]): void {
  getBookRecorder().renew(tokenIds)
  getSignalRunner().start()
}

/** Analyze a single token — wraps everything in try/catch to never throw. */
async function analyzeToken(
  tokenId: string,
  outcomeIndex: number,
  outcomeName: string,
  conditionId: string,
  /** Market text used to locate a real-world fixture for this outcome. */
  marketContext: { question: string; slug?: string; outcomeNames?: string[] }
): Promise<LiveTokenData> {
  const defaultResult: LiveTokenData = {
    tokenId,
    outcomeIndex,
    outcomeName,
    analytics: null,
    signal: null,
    eventState: null,
    unattributedTrades: 0,
    bookSnapshot: null,
    hasLiveBook: false,
  }

  try {
    // ── Check caches first ─────────────────────────────────────────────────────
    const tradesCacheKey = `trades-mkt:${conditionId}`
    const priceCacheKey  = `prices-1d:${tokenId}`
    const snapshotKey    = `ob-snapshot:${tokenId}`

    const cachedTrades   = cache.get<Awaited<ReturnType<typeof polymarketAPI.getTrades>>>(tradesCacheKey)
    const cachedPrices   = cache.get<CLOBPrice[]>(priceCacheKey)

    // ✅ Short timeout race: return [] if prices-history is too slow (volatility falls back to 0)
    const PRICE_TIMEOUT_MS = 3_000
    const priceHistoryPromise = cachedPrices
      ? Promise.resolve(cachedPrices)
      : Promise.race([
          polymarketAPI.getPriceHistory({ tokenId, interval: '1h', fidelity: 10 }),
          new Promise<CLOBPrice[]>(resolve => setTimeout(() => resolve([]), PRICE_TIMEOUT_MS))
        ])

    // ✅ Use allSettled so a timeout on trades/prices doesn't kill the whole token
    const [bookResult, tradesResult, priceResult, clobMarketResult] = await Promise.allSettled([
      tryFetchBook(tokenId),
      cachedTrades ? Promise.resolve(cachedTrades) : polymarketAPI.getTrades({ market: conditionId, limit: 100 }),
      priceHistoryPromise,
      polymarketAPI.getClobMarket(conditionId),
    ])

    const book         = bookResult.status   === 'fulfilled' ? bookResult.value   : null
    const receivedAt   = Date.now()
    const trades       = tradesResult.status === 'fulfilled' ? tradesResult.value : []
    const priceHistory = priceResult.status  === 'fulfilled' ? priceResult.value  : []
    const clobMarket   = clobMarketResult.status === 'fulfilled' ? clobMarketResult.value : null
    const minTickSize  = clobMarket?.minTickSize ?? 0.001

    // Cache whatever succeeded
    if (tradesResult.status === 'fulfilled' && !cachedTrades) {
      cache.set(tradesCacheKey, trades, 30_000)
    }
    if (priceResult.status === 'fulfilled' && !cachedPrices) {
      cache.set(priceCacheKey, priceHistory, 30_000)
    }

    if (!book) {
      return defaultResult
    }

    // Attribute each trade to exactly one token, or to none.
    //
    // This used to end in `return true`, which put any trade the API did not label
    // into EVERY token's list — so one trade became two, its size was counted twice
    // in the whale z-score, and the YES+NO whale panel showed it as two separate
    // orders. An unattributable trade is now dropped from the per-token view rather
    // than smeared across all of them; `unattributedTrades` reports how many, so a
    // silent gap can never masquerade as a quiet market.
    let unattributedTrades = 0
    const tokenTrades = trades.filter(t => {
      if (t.asset) return t.asset === tokenId
      if (t.outcomeIndex !== undefined) return t.outcomeIndex === outcomeIndex
      unattributedTrades++
      return false
    })

    const previousSnapshot = cache.get<ReturnType<typeof createOrderBookSnapshot>>(snapshotKey)
    const analytics = computeOrderBookAnalytics(book, tokenTrades, priceHistory, previousSnapshot, minTickSize)
    cache.set(snapshotKey, createOrderBookSnapshot(book), 600_000)

    // The one input that is not downstream of this same tape. Fetched before the
    // signal so its probability can feed the divergence term, and kept in full so
    // the panel can show the score and the reason rather than a bare number.
    // Never allowed to fail the token: no fixture is the common case, not an error.
    let eventState: EventProbability | MatchFailure | null = null
    try {
      eventState = await getEventProbability({
        question: marketContext.question,
        slug: marketContext.slug,
        outcomeNames: marketContext.outcomeNames,
        outcomeName,
      })
    } catch (err) {
      console.error(`[analyzeToken] event state failed for ${tokenId}:`, err)
    }

    // Only an actionable reading is handed to the engine. A suppressed one leaves
    // eventDivergence reading "no data", which is the honest rendering of "there is
    // a number and it should not be traded on".
    const eventImpliedProb =
      eventState && 'prob' in eventState && eventState.actionable ? eventState.prob : null

    // Hand it to the runner too, which evaluates at 1s and has no way to find a
    // fixture on its own — locating one needs the market's question and slug, which
    // only this path carries. `null` is pushed as readily as a number: it means the
    // divergence term stays unavailable, which is a fact worth keeping fresh.
    getSignalRunner().setContext(tokenId, eventImpliedProb)

    // Persist, then score, then gate. This is also where the trade list gets
    // deduped, so the signal never sees the same match twice under two names.
    // Never allowed to break the dashboard: a storage or signal failure downgrades
    // the response to analytics-only rather than failing the token.
    let signal: TokenSignal | null = null
    try {
      signal = processToken(book, tokenTrades, {
        bookAgeMs: copyAgeMs(receivedAt),
        bookQuiescenceMs: bookQuiescenceMs(book, receivedAt),
        eventImpliedProb,
      })
    } catch (err) {
      console.error(`[analyzeToken] signal pipeline failed for ${tokenId}:`, err)
    }

    return {
      tokenId,
      outcomeIndex,
      outcomeName,
      analytics,
      signal,
      eventState,
      unattributedTrades,
      bookSnapshot: {
        bids: book.bids.slice(0, 20),
        asks: book.asks.slice(0, 20),
        bidLevels: book.bids.length,
        askLevels: book.asks.length,
      },
      hasLiveBook: true,
    }
  } catch (err) {
    console.error(`[analyzeToken] Error analyzing token ${tokenId}:`, err)
    return defaultResult
  }
}

// ── Resolve slug ──────────────────────────────────────────────────────────────

async function resolveToSlug(
  qParam: string | undefined,
  slugParam: string | undefined,
  urlParam: string | undefined
): Promise<{ slug: string; resolvedVia: string } | { error: string }> {
  // Mode 1: Raw slug
  if (slugParam) {
    return { slug: slugParam, resolvedVia: `slug:${slugParam}` }
  }

  // Mode 2: Full URL (parse slug out of it)
  if (urlParam) {
    const extracted = extractSlugFromUrl(urlParam)
    if (extracted) return { slug: extracted, resolvedVia: `url:${extracted}` }
    // Maybe urlParam is itself a bare slug (no slashes, no dots)
    if (/^[a-z0-9-]+$/.test(urlParam)) {
      return { slug: urlParam, resolvedVia: `slug:${urlParam}` }
    }
    return { error: `Could not extract an event slug from URL: "${urlParam}". Expected format: https://polymarket.com/event/event-slug` }
  }

  // Mode 3: Keyword search
  if (qParam) {
    const kw = qParam.trim()

    const [activeResult, closedResult] = await Promise.allSettled([
      polymarketAPI.getEvents({ limit: 200, active: true, closed: false, orderBy: 'volumeAll', ascending: false }),
      polymarketAPI.getEvents({ limit: 100, closed: true, orderBy: 'volumeAll', ascending: false }),
    ])

    const allEvents: GammaEvent[] = []
    if (activeResult.status === 'fulfilled') allEvents.push(...activeResult.value.events)
    if (closedResult.status === 'fulfilled') allEvents.push(...closedResult.value.events)

    const scored = allEvents
      .map(e => ({ event: e, score: scoreEvent(e, kw) }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score)

    if (scored.length === 0) {
      if (allEvents.length > 0) {
        return { slug: allEvents[0].slug, resolvedVia: `search:${allEvents[0].slug}` }
      }
      return { error: `No events matched "${kw}". Try a different keyword, or pass ?slug= / ?url= directly.` }
    }

    const best = scored[0].event
    return { slug: best.slug, resolvedVia: `search:${best.slug}` }
  }

  return { error: 'Provide a query: ?q=<keyword>, ?slug=<event-slug>, or ?url=<polymarket-url>.' }
}

// ── Handler ───────────────────────────────────────────────────────────────────

/**
 * GET /api/live-orderbook
 *
 * Unified real-time orderbook analytics for ANY Polymarket event.
 * Accepts events by search keyword, slug, or full Polymarket URL.
 *
 * Query params:
 *   ?q=<keyword>          — e.g. "bitcoin", "US election", "NBA finals"
 *   ?slug=<event-slug>    — e.g. "will-bitcoin-hit-150k"
 *   ?url=<full-url>       — e.g. "https://polymarket.com/event/will-trump-win-2024"
 *   ?markets=<n>          — max markets to analyze (default 3, max 6)
 *
 * Returns 15+ analytics per active token:
 *   bid/ask imbalance, market depth, order flow, cancellations,
 *   new orders per second, execution speed, hidden liquidity,
 *   whale activity, spoofing patterns, market maker behavior,
 *   support/resistance, next tick probability, slippage, liquidity, volatility
 */
export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<APIResponse<LiveOrderbookResponse>>
) {
  if (req.method !== 'GET') {
    return res.status(405).json(createErrorResponse('Method not allowed'))
  }

  // CORS + caching headers — allow stale-while-revalidate to serve cached
  // responses instantly while a fresh fetch runs in the background
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Cache-Control', 'public, s-maxage=1, stale-while-revalidate=5')

  const maxMarkets = Math.min(50, Math.max(1, Number.parseInt((req.query.markets as string) || '50', 10)))

  // Resolve to an event slug
  const resolved = await resolveToSlug(
    req.query.q as string | undefined,
    req.query.slug as string | undefined,
    req.query.url as string | undefined
  )

  if ('error' in resolved) {
    return res.status(400).json(createErrorResponse(resolved.error))
  }

  const { slug, resolvedVia } = resolved

  // Check cache (short TTL for real-time feel)
  const cacheKey = `live-ob:${slug}:m${maxMarkets}`
  const cached = cache.get<LiveOrderbookResponse>(cacheKey)
  if (cached) {
    // Renew here too. Leases outlive this 1s cache many times over, so the renewal
    // is nearly always a no-op — but a dashboard whose every poll hit cache would
    // otherwise let recording lapse on the one market being watched.
    startWatching(cached.markets.flatMap((m) => m.tokens.map((t) => t.tokenId)))
    // Overwritten rather than served stale: these fields report whether recording
    // and evaluation are happening right now, and a cached copy of that claim is the
    // same class of fiction as the 1s refresh ring it replaces.
    return res.status(200).json(createSuccessResponse({
      ...cached,
      recording: recordingStatus(),
      evaluation: getSignalRunner().status(),
    }))
  }

  try {
    // Resolve event
    const event = await polymarketAPI.getEvent(slug)
    if (!event) {
      return res.status(404).json(
        createErrorResponse(
          `Event "${slug}" not found. Use /api/search?q=<keyword> to find valid event slugs.`
        )
      )
    }

    const markets = (event.groupedMarkets ?? []).slice(0, maxMarkets)
    if (markets.length === 0) {
      return res.status(404).json(
        createErrorResponse(`Event "${event.title}" has no tradeable markets.`)
      )
    }

    // Build flat task list: each task = one token analysis
    type TokenTask = { market: typeof markets[0]; tokenId: string; idx: number }
    const tokenTasks: TokenTask[] = []
    for (const market of markets) {
      const tokenIds = (market.clobTokenIds ?? []).slice(0, 4)
      tokenIds.forEach((tokenId, idx) => tokenTasks.push({ market, tokenId, idx }))
    }

    // Start recording and evaluating BEFORE the analysis, not after. The per-token
    // work below is what took 3–52s and made poll-driven snapshots useless; both the
    // recorder and the runner run on their own clocks, so every second spent here is
    // a second they are already storing rows and building a streak for.
    startWatching(tokenTasks.map((t) => t.tokenId))

    // Run with max 5 concurrent CLOB requests across all tokens
    const tokenResults = await pLimit(
      tokenTasks.map(({ market, tokenId, idx }) => () =>
        analyzeToken(
          tokenId,
          idx,
          market.outcomes?.[idx] ?? `Outcome ${idx}`,
          market.conditionId || market.id,
          // The event slug is what carries the league and both team abbreviations
          // ("mlb-det-pit-2026-08-19"), so it is the strongest fixture hint available.
          { question: market.question, slug: event.slug, outcomeNames: market.outcomes ?? [] }
        )
      ),
      5 // max 5 concurrent CLOB requests
    )

    // Reassemble into per-market structure, wrapping each in try/catch for safety
    const marketResults: LiveMarketData[] = markets.map((market) => {
      try {
        const tokens = tokenResults.filter((_, i) =>
          tokenTasks[i].market.id === market.id
        )
        return {
          marketId: market.id,
          conditionId: market.conditionId,
          title: market.title,
          question: market.question,
          outcomes: market.outcomes ?? [],
          active: market.active,
          closed: market.closed,
          volume24hr: market.volume24hr ?? 0,
          volumeAll: market.volumeAll ?? 0,
          liquidity: market.liquidity ?? 0,
          endDate: market.endDate,
          tokens,
        }
      } catch (err) {
        console.warn(`[live-orderbook] market ${market.id} failed:`, err)
        return {
          marketId: market.id,
          conditionId: market.conditionId,
          title: market.title,
          question: market.question,
          outcomes: market.outcomes ?? [],
          active: market.active,
          closed: market.closed,
          volume24hr: 0,
          volumeAll: 0,
          liquidity: 0,
          endDate: market.endDate,
          tokens: [],
        }
      }
    })

    // ── Build summary ──────────────────────────────────────────────────────
    const allTokens = marketResults.flatMap(m => m.tokens)
    const liveTokens = allTokens.filter(t => t.hasLiveBook && t.analytics)
    const totalTokensAnalyzed = liveTokens.length
    const hasLiveData = totalTokensAnalyzed > 0

    const avgOf = (fn: (a: OrderBookAnalytics) => number): number | null => {
      if (liveTokens.length === 0) return null
      return liveTokens.reduce((s, t) => s + fn(t.analytics!), 0) / liveTokens.length
    }

    const activeMarkets = marketResults.filter(m => m.active && !m.closed).length

    const response: LiveOrderbookResponse = {
      eventSlug: event.slug,
      eventTitle: event.title,
      eventDescription: event.description ?? '',
      active: event.active,
      closed: event.closed,
      computedAt: new Date().toISOString(),
      resolvedVia,
      markets: marketResults,
      summary: {
        totalMarkets: markets.length,
        activeMarkets,
        totalTokensAnalyzed,
        hasLiveData,
        eventAvgBidAskImbalance: avgOf(a => a.bidAskImbalance),
        eventAvgWhaleActivity: avgOf(a => a.whaleActivity),
        eventAvgVolatilityForecast: avgOf(a => a.volatilityForecast),
        tokensClearingGates: allTokens.filter(t => t.signal?.gates.pass).length,
      },
      recording: recordingStatus(),
      evaluation: getSignalRunner().status(),
      tip: hasLiveData
        ? `Live data for ${totalTokensAnalyzed} token(s). Each market's tokens[] has full analytics.`
        : `Event found but all ${markets.length} market(s) are closed — no live CLOB orderbooks available.`,
    }

    // Cache for 1 second — prevents CLOB API hammering during rapid UI polls
    cache.set(cacheKey, response, 1_000)

    return res.status(200).json(createSuccessResponse(response))
  } catch (error) {
    console.error(`[live-orderbook/${slug}] Error:`, error)
    return res.status(500).json(
      createErrorResponse(error instanceof Error ? error.message : 'Internal server error')
    )
  }
}
