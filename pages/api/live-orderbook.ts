import type { NextApiRequest, NextApiResponse } from 'next'
import { polymarketAPI, type ClobMarketMetadata } from '../../polymarket-api'
import { computeOrderBookAnalytics, createOrderBookSnapshot } from '@/orderbook-analytics'
import { processToken, type TokenSignal } from '@/signal-pipeline'
import { getBookRecorder, type RecorderStatus } from '@/book-recorder'
import { getSignalRunner, type RunnerStatus } from '@/signal-runner'
import { TRACK_RECORD_DEFAULTS } from '@/track-record'
import { getEventProbability } from '@/event-state/provider'
import type { EventProbability } from '@/event-state/provider'
import type { MatchFailure } from '@/event-state/map'
import { cache } from '../../cache'
import { createSuccessResponse, createErrorResponse, pLimit } from '../../utils'
import { APIResponse, GammaEvent, OrderBook, OrderBookAnalytics, OrderBookSnapshot, UserTrade } from '../../types'
import { computeEdgeSignal, type BookSnapshotLike, type EdgeDetectorResult } from '@/engines/edge-detector'
import { resolveMarketFriction, type FeeSource } from '@/engines/fees'
import {
  computeEventIntel,
  rankEventOpportunities,
  type EventIntelSummary,
  type RankedEventOpportunity,
} from '@/engines/esports-quant'
import {
  findMatchingEsportsMatch,
  isEsportsTitle,
  resolveEsportsOutcomeProb,
  type LiveMatch,
} from '@/external/esports-connector'
import { getSnapshotSeries, getTrades, recordLeaderTick } from '@/store/db'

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
  recentTrades: {
    price: number
    size: number
    side: 'BUY' | 'SELL'
    timestamp: number
    proxyWallet?: string
    traderName?: string
    userUsername?: string
    hashId?: string
  }[]
  hasLiveBook: boolean
  /**
   * 8-factor microstructure edge signal from the edge detector engine.
   * Null when the edge detector couldn't run (e.g. no book available).
   */
  edge: EdgeDetectorResult | null
}

export interface LiveMarketData {
  marketId: string
  conditionId: string
  title: string
  question: string
  groupItemTitle?: string
  sportsMarketType?: string
  umaResolutionStatus?: string
  line?: number
  feeRateBps?: number
  feeSource?: FeeSource
  minTickSize?: number
  minOrderShares?: number
  secondsDelay?: number
  rewardsMaxSpread?: number | null
  rewardsMinSize?: number | null
  negRisk?: boolean
  outcomes: string[]
  outcomePrices?: number[]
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
  liveEventScore?: {
    live: boolean
    ended: boolean
    score: string | null
    period: string | null
    elapsed: string | null
    gameId?: number | null
  }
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
  /** Advanced liquidity-weighted, spoof-filtered event book & whale/cluster intelligence. */
  eventIntel?: EventIntelSummary
  /** Live matched esports telemetry (server-resolved so edge & matrix use real match state). */
  esportsMatch?: {
    matchId: string
    source: string
    game: string
    tournament: string
    teamA: string
    teamB: string
    bestOf: number
    mapScore: [number, number]
    currentMap: string
    currentMapNumber: number
    roundScore: [number, number]
    teamASide: 'CT' | 'T' | 'unknown'
    winProbTeamA: number
    sportsbookProbTeamA?: number | null
    goldLead?: number
    gameTimeSec?: number
    economy?: LiveMatch['economy']
    liveRound?: LiveMatch['liveRound']
    mobaObjectives?: LiveMatch['mobaObjectives']
  } | null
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
  /** Cross-market execution ranking across every active token in this event. */
  eventMatrix?: {
    bestOpportunity: RankedEventOpportunity | null
    ranked: RankedEventOpportunity[]
    settling?: RankedEventOpportunity[]
    suspect?: RankedEventOpportunity[]
    structuralDislocations: Array<{ marketTitle: string; outcomeName: string; edgeCents: number; note: string }>
  }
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

const MAX_BOOK_HISTORY_TOKENS = 400
const MAX_BOOK_HISTORY_PER_TOKEN = 15
const recentBookHistory = new Map<string, OrderBook[]>()

function recordAndGetBookHistory(tokenId: string, book: OrderBook): OrderBook[] {
  let list = recentBookHistory.get(tokenId)
  if (!list) {
    if (recentBookHistory.size >= MAX_BOOK_HISTORY_TOKENS) {
      const oldestKey = recentBookHistory.keys().next().value
      if (oldestKey) recentBookHistory.delete(oldestKey)
    }
    list = []
    recentBookHistory.set(tokenId, list)
  }

  const prev = list.length > 0 ? list[list.length - 1] : null
  const prior = [...list]

  // Only push if book actually moved or timestamp advanced
  const topBid = book.bids[0]?.price ?? 0
  const topBidSz = book.bids[0]?.size ?? 0
  const topAsk = book.asks[0]?.price ?? 0
  const topAskSz = book.asks[0]?.size ?? 0
  const prevBid = prev?.bids[0]?.price ?? 0
  const prevBidSz = prev?.bids[0]?.size ?? 0
  const prevAsk = prev?.asks[0]?.price ?? 0
  const prevAskSz = prev?.asks[0]?.size ?? 0

  const changed =
    !prev ||
    book.timestamp > prev.timestamp ||
    topBid !== prevBid ||
    topBidSz !== prevBidSz ||
    topAsk !== prevAsk ||
    topAskSz !== prevAskSz

  if (changed) {
    // Store a lightweight snapshot copy with normalized monotonic timestamp
    const stamp = prev && book.timestamp <= prev.timestamp ? Date.now() : book.timestamp
    list.push({
      ...book,
      timestamp: stamp,
      bids: book.bids.slice(0, 25),
      asks: book.asks.slice(0, 25),
    })
    if (list.length > MAX_BOOK_HISTORY_PER_TOKEN) {
      list.shift()
    }
  }

  return prior
}

function buildEdgeHistoryInputs(
  tokenId: string,
  l2History: OrderBook[],
  liveTrades: UserTrade[],
): {
  previousBooks: BookSnapshotLike[]
  bookBeforeLastTrade: OrderBook | null
  mergedTrades: UserTrade[]
} {
  // 1. Persisted snapshots from SQLite (written by BookRecorder at ~1Hz)
  const persistedSnaps = getSnapshotSeries(tokenId, 300_000, 60)
  const snapshotLikes: BookSnapshotLike[] = persistedSnaps.map((row): OrderBookSnapshot => ({
    tokenId: row.tokenId,
    timestamp: row.ts,
    totalBidSize: row.mid > 0 ? row.bidUsd10 / row.mid : 0,
    totalAskSize: row.mid > 0 ? row.askUsd10 / row.mid : 0,
    spread: row.spread,
    midpoint: row.mid,
    imbalance: row.imbTop10,
  }))

  const seenTs = new Set(snapshotLikes.map((s) => s.timestamp))
  for (const ob of l2History) {
    if (!seenTs.has(ob.timestamp)) {
      snapshotLikes.push(ob)
      seenTs.add(ob.timestamp)
    }
  }

  // 2. Merge live API trades with persisted SQLite trades (deduped by hashId)
  const storedTrades = getTrades(tokenId, 3_600_000, 400)
  const byKey = new Map<string, UserTrade>()
  for (const t of storedTrades) {
    const key = t.hashId || `${t.ts}-${t.price}-${t.size}-${t.side}`
    byKey.set(key, {
      proxyWallet: t.wallet,
      conditionId: '',
      marketId: '',
      marketTitle: '',
      outcome: '',
      side: t.side === 'SELL' ? 'SELL' : 'BUY',
      sharesTraded: t.size,
      pricePerShare: t.price,
      totalCost: t.price * t.size,
      timestamp: t.ts,
      hashId: t.hashId,
    })
  }
  for (const t of liveTrades) {
    const key = t.hashId || `${t.timestamp}-${t.pricePerShare}-${t.sharesTraded}-${t.side}`
    byKey.set(key, t)
  }
  const mergedTrades = Array.from(byKey.values()).sort((a, b) => a.timestamp - b.timestamp)

  const bookBeforeLastTrade = l2History.length > 0 ? l2History[l2History.length - 1] : null
  return {
    previousBooks: snapshotLikes,
    bookBeforeLastTrade,
    mergedTrades,
  }
}

interface AnalyzedTokenRaw {
  data: LiveTokenData
  book: OrderBook | null
  previousBooks: BookSnapshotLike[]
  bookBeforeLastTrade: OrderBook | null
  mergedTrades: UserTrade[]
  clobMarket: ClobMarketMetadata | null
}

/** Analyze a single token — wraps everything in try/catch to never throw. */
async function analyzeToken(
  tokenId: string,
  outcomeIndex: number,
  outcomeName: string,
  conditionId: string,
  /** Market text used to locate a real-world fixture for this outcome. */
  marketContext: {
    title?: string
    question: string
    slug?: string
    outcomeNames?: string[]
    closed?: boolean
    isEsports?: boolean
    esportsMatch?: LiveMatch | null
  }
): Promise<AnalyzedTokenRaw> {
  const defaultResult: LiveTokenData = {
    tokenId,
    outcomeIndex,
    outcomeName,
    analytics: null,
    signal: null,
    eventState: null,
    unattributedTrades: 0,
    bookSnapshot: null,
    recentTrades: [],
    hasLiveBook: false,
    edge: null,
  }
  const emptyRaw: AnalyzedTokenRaw = {
    data: defaultResult,
    book: null,
    previousBooks: [],
    bookBeforeLastTrade: null,
    mergedTrades: [],
    clobMarket: null,
  }

  try {
    // ── Check caches first ─────────────────────────────────────────────────────
    const tradesCacheKey = `trades-mkt:${conditionId}`
    const clobMktCacheKey = `clob-mkt:${conditionId}`
    const snapshotKey    = `ob-snapshot:${tokenId}`

    const cachedTrades   = cache.get<Awaited<ReturnType<typeof polymarketAPI.getTrades>>>(tradesCacheKey)
    const cachedClobMkt  = cache.get<ClobMarketMetadata>(clobMktCacheKey)

    // ✅ Use allSettled so a timeout on trades/metadata doesn't kill the whole token
    // Skip /book fetch on closed markets (CLOB returns 404 No orderbook exists)
    const [bookResult, tradesResult, clobMarketResult] = await Promise.allSettled([
      marketContext.closed ? Promise.resolve(null) : tryFetchBook(tokenId),
      cachedTrades ? Promise.resolve(cachedTrades) : polymarketAPI.getTrades({ market: conditionId, limit: 150 }),
      marketContext.closed
        ? Promise.resolve(null)
        : cachedClobMkt
          ? Promise.resolve(cachedClobMkt)
          : polymarketAPI.getClobMarket(conditionId),
    ])

    const book         = bookResult.status   === 'fulfilled' ? bookResult.value   : null
    const receivedAt   = Date.now()
    const trades       = tradesResult.status === 'fulfilled' ? tradesResult.value : []
    const clobMarket   = clobMarketResult.status === 'fulfilled' ? clobMarketResult.value : null
    if (clobMarket && !cachedClobMkt) {
      cache.set(clobMktCacheKey, clobMarket, 60_000)
    }
    const minTickSize  = clobMarket?.minTickSize ?? 0.001

    // Short 5s cache on live trades so flow/VPIN/clusters stay fresh
    if (tradesResult.status === 'fulfilled' && !cachedTrades) {
      cache.set(tradesCacheKey, trades, 5_000)
    }

    if (!book) {
      return emptyRaw
    }

    let unattributedTrades = 0
    const tokenTrades = trades.filter(t => {
      if (t.asset) return t.asset === tokenId
      if (t.outcomeIndex !== undefined) return t.outcomeIndex === outcomeIndex
      unattributedTrades++
      return false
    })

    const previousSnapshot = cache.get<ReturnType<typeof createOrderBookSnapshot>>(snapshotKey)
    const analytics = computeOrderBookAnalytics(book, tokenTrades, [], previousSnapshot, minTickSize)
    cache.set(snapshotKey, createOrderBookSnapshot(book), 600_000)

    // Real-world exogenous probability:
    //   1. Esports live match telemetry (BO3.gg / LoL / OpenDota) when event is esports
    //   2. ESPN live scoreboard when event is traditional sports
    let eventState: EventProbability | MatchFailure | null = null
    let esportsImpliedProb: number | null = null
    if (marketContext.isEsports) {
      if (marketContext.esportsMatch) {
        const resolved = resolveEsportsOutcomeProb(
          marketContext.esportsMatch,
          marketContext.title ?? marketContext.question,
          marketContext.question,
          outcomeName,
          marketContext.outcomeNames ?? [],
        )
        if (resolved) {
          esportsImpliedProb = resolved.prob
          const nowMs = Date.now()
          recordLeaderTick({
            tokenId,
            ts: nowMs,
            source: 'live_score',
            label: `${marketContext.esportsMatch.game.toUpperCase()} Live Score DP`,
            prob: resolved.prob,
          })
          // Also record sharp sportsbook odds when available and aligned to this outcome
          const sbA = marketContext.esportsMatch.sportsbookProbTeamA
          if (sbA != null && Number.isFinite(sbA) && sbA > 0.01 && sbA < 0.99) {
            const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
            const oNorm = norm(outcomeName)
            const aNorm = norm(marketContext.esportsMatch.teamA)
            const bNorm = norm(marketContext.esportsMatch.teamB)
            const isTeamA = oNorm === aNorm || (aNorm.length >= 3 && oNorm.includes(aNorm)) || (oNorm.length >= 3 && aNorm.includes(oNorm))
            const isTeamB = oNorm === bNorm || (bNorm.length >= 3 && oNorm.includes(bNorm)) || (oNorm.length >= 3 && bNorm.includes(oNorm))
            const qLow = (marketContext.question || marketContext.title || '').toLowerCase()
            const isMatchWinner = !/\b(map\s*\d+|handicap|spread|total|o\/u|over\/under|kill|round)\b/i.test(qLow)
            if (isMatchWinner && (isTeamA || isTeamB)) {
              recordLeaderTick({
                tokenId,
                ts: nowMs,
                source: 'sharp_odds',
                label: 'Sharp Sportsbook Odds (BO3)',
                prob: isTeamA ? sbA : 1 - sbA,
              })
            }
          }
        }
      }
    } else {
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
    }

    const eventImpliedProb =
      esportsImpliedProb != null
        ? esportsImpliedProb
        : eventState && 'prob' in eventState && eventState.actionable
          ? eventState.prob
          : null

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

    const l2History = recordAndGetBookHistory(tokenId, book)
    const { previousBooks, bookBeforeLastTrade, mergedTrades } = buildEdgeHistoryInputs(
      tokenId,
      l2History,
      tokenTrades,
    )

    const recentTrades = mergedTrades.slice(-120).map(t => ({
      price: t.pricePerShare,
      size: t.sharesTraded,
      side: t.side,
      timestamp: t.timestamp,
      proxyWallet: t.proxyWallet || undefined,
      traderName: t.traderName,
      userUsername: t.userUsername,
      hashId: t.hashId,
    }))

    return {
      data: {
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
        recentTrades,
        hasLiveBook: true,
        edge: null,
      },
      book,
      previousBooks,
      bookBeforeLastTrade,
      mergedTrades,
      clobMarket,
    }
  } catch (err) {
    console.error(`[analyzeToken] Error analyzing token ${tokenId}:`, err)
    return emptyRaw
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

    // Sort active, non-closed, higher-volume markets first so closed Map 1/2
    // markets don't occupy index 0 when the main live series market is open.
    const markets = [...(event.groupedMarkets ?? [])]
      .sort((a, b) => {
        const aOpen = a.active && !a.closed ? 1 : 0
        const bOpen = b.active && !b.closed ? 1 : 0
        if (aOpen !== bOpen) return bOpen - aOpen
        return (b.volume24hr || b.volumeAll || 0) - (a.volume24hr || a.volumeAll || 0)
      })
      .slice(0, maxMarkets)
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

    // Start recording and evaluating ONLY for open/active tokens (not settled closed ones).
    const activeWatchTokens = tokenTasks.filter(t => !t.market.closed).map(t => t.tokenId)
    if (activeWatchTokens.length > 0) {
      startWatching(activeWatchTokens)
    }

    // Resolve live esports telemetry ONCE per event (cached 2.5s) when event is esports
    const eventIsEsports = isEsportsTitle(`${event.title} ${event.slug}`)
    const esportsMatch = eventIsEsports
      ? await findMatchingEsportsMatch(event.title, event.slug).catch(() => null)
      : null

    // Run with max 5 concurrent CLOB requests across all tokens
    const rawTokenResults = await pLimit(
      tokenTasks.map(({ market, tokenId, idx }) => () =>
        analyzeToken(
          tokenId,
          idx,
          market.outcomes?.[idx] ?? `Outcome ${idx}`,
          market.conditionId || market.id,
          {
            title: market.title,
            question: market.question,
            slug: event.slug,
            outcomeNames: market.outcomes ?? [],
            closed: market.closed,
            isEsports: eventIsEsports,
            esportsMatch,
          }
        )
      ),
      5 // max 5 concurrent CLOB requests
    )

    // Reassemble into per-market structure, running the interconnected edge detector
    // with full snapshot history + complementary outcome book for binary markets.
    const marketResults: LiveMarketData[] = markets.map((market) => {
      try {
        const marketRaws = rawTokenResults.filter((_, i) =>
          tokenTasks[i].market.id === market.id
        )
        const clobMeta = marketRaws.find((r) => r.clobMarket != null)?.clobMarket ?? null
        const friction = resolveMarketFriction({
          clobTakerBaseFeeBps: clobMeta?.takerBaseFeeBps,
          clobMakerBaseFeeBps: clobMeta?.makerBaseFeeBps,
          gammaFeeRateBps: market.feeRateBps,
          clobTickSize: clobMeta?.minTickSize,
          gammaTickSize: market.minTickSize,
          clobMinOrderShares: clobMeta?.minOrderSize,
          clobSecondsDelay: clobMeta?.secondsDelay,
          gammaSecondsDelay: market.secondsDelay,
          rewardsMaxSpread: clobMeta?.rewardsMaxSpread,
          rewardsMinSize: clobMeta?.rewardsMinSize,
          negRisk: clobMeta?.negRisk ?? market.negRisk,
          categoryHint: eventIsEsports ? 'ESPORTS' : 'GENERAL',
        })
        const tokens: LiveTokenData[] = marketRaws.map((raw, idx) => {
          if (!raw.book) return raw.data
          // For binary markets, supply sibling book for cross-token correlation
          const siblingBook =
            marketRaws.length === 2 ? marketRaws[idx === 0 ? 1 : 0]?.book ?? null : null
          let edge: EdgeDetectorResult | null = null
          try {
            const esportsExo = esportsMatch
              ? resolveEsportsOutcomeProb(
                  esportsMatch,
                  market.title,
                  market.question,
                  raw.data.outcomeName,
                  market.outcomes ?? [],
                )?.prob ?? null
              : null
            const exoProb =
              esportsExo != null
                ? esportsExo
                : raw.data.eventState && 'prob' in raw.data.eventState && raw.data.eventState.actionable
                  ? raw.data.eventState.prob
                  : null
            const lastTrade =
              raw.mergedTrades.length > 0
                ? raw.mergedTrades[raw.mergedTrades.length - 1].pricePerShare
                : null
            edge = computeEdgeSignal({
              book: raw.book,
              trades: raw.mergedTrades,
              previousBooks: raw.previousBooks,
              bookBeforeLastTrade: raw.bookBeforeLastTrade,
              complementBook: siblingBook,
              exogenousProb: exoProb,
              friction,
              lastTradePrice: lastTrade,
            })
          } catch (err) {
            console.error(`[live-orderbook] edge detector failed for ${raw.data.tokenId}:`, err)
          }
          return { ...raw.data, edge }
        })
        return {
          marketId: market.id,
          conditionId: market.conditionId,
          title: market.title,
          question: market.question,
          groupItemTitle: market.groupItemTitle,
          sportsMarketType: market.sportsMarketType,
          umaResolutionStatus: market.umaResolutionStatus,
          line: market.line,
          feeRateBps: friction.takerFeeRateBps,
          feeSource: friction.feeSource,
          minTickSize: friction.tickSize,
          minOrderShares: friction.minOrderShares,
          secondsDelay: friction.secondsDelay,
          rewardsMaxSpread: friction.rewardsMaxSpread,
          rewardsMinSize: friction.rewardsMinSize,
          negRisk: friction.negRisk,
          outcomes: market.outcomes ?? [],
          outcomePrices: market.outcomePrices ?? [],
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
          groupItemTitle: market.groupItemTitle,
          sportsMarketType: market.sportsMarketType,
          umaResolutionStatus: market.umaResolutionStatus,
          line: market.line,
          feeRateBps: market.feeRateBps,
          secondsDelay: market.secondsDelay,
          negRisk: market.negRisk,
          outcomes: market.outcomes ?? [],
          outcomePrices: market.outcomePrices ?? [],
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

    const eventCandidates = marketResults
      .flatMap((m) =>
        m.tokens
          .filter((t) => t.hasLiveBook && t.analytics && t.edge)
          .map((t) => ({
            marketId: m.marketId,
            marketTitle: m.title || m.question,
            question: m.question || m.title,
            groupItemTitle: m.groupItemTitle,
            sportsMarketType: m.sportsMarketType,
            umaResolutionStatus: m.umaResolutionStatus,
            line: m.line,
            active: m.active,
            closed: m.closed,
            outcomes: m.outcomes,
            feeRateBps: m.feeRateBps,
            secondsDelay: m.secondsDelay,
            outcomeName: t.outcomeName,
            tokenId: t.tokenId,
            bestBid: t.analytics!.bestBid,
            bestAsk: t.analytics!.bestAsk,
            midpoint: t.analytics!.midpoint,
            execution: t.edge!.execution,
            conviction: t.edge!.conviction,
            vpin: t.edge!.vpin,
          })),
      )

    let currentMapProbTeamA: number | null = null
    if (esportsMatch) {
      const mktSample = marketResults.find((m) => m.active && !m.closed)
      const resolvedSample = mktSample
        ? resolveEsportsOutcomeProb(
            esportsMatch,
            `Map ${esportsMatch.currentMapNumber} Winner`,
            `Map ${esportsMatch.currentMapNumber} Winner`,
            esportsMatch.teamA,
            [esportsMatch.teamA, esportsMatch.teamB],
          )
        : null
      currentMapProbTeamA = resolvedSample?.currentMapProbTeamA ?? null
    }

    const eventMatrix = rankEventOpportunities({
      candidates: eventCandidates,
      matchSeriesProbTeamA: esportsMatch?.winProbTeamA ?? null,
      currentMapProbTeamA,
      activeMapNumber: esportsMatch?.currentMapNumber ?? null,
      teamAName: esportsMatch?.teamA,
      teamBName: esportsMatch?.teamB,
      mapScore: esportsMatch?.mapScore ?? null,
      bestOf: esportsMatch?.bestOf ?? 3,
    })

    const eventIntel = computeEventIntel(
      marketResults
        .filter((m) => m.active && !m.closed)
        .flatMap((m) =>
          m.tokens
            .filter((t) => t.hasLiveBook && t.analytics && t.edge)
            .map((t) => ({
              marketId: m.marketId,
              marketTitle: m.title || m.question,
              outcomeIndex: t.outcomeIndex,
              outcomeName: t.outcomeName,
              bestBid: t.analytics!.bestBid,
              bestAsk: t.analytics!.bestAsk,
              realBidDepthUsd: t.analytics!.realBidDepthUsd,
              realAskDepthUsd: t.analytics!.realAskDepthUsd,
              weightedImbalance: t.edge!.quantLead.weightedImbalance,
              ofiScore: t.edge!.terms.find((x) => x.name === 'bookPressureGradient')?.value ?? 0,
              bidSpoofScore: t.edge!.bidSpoofScore,
              askSpoofScore: t.edge!.askSpoofScore,
              whaleNetUsd: t.edge!.whaleNetUsd,
              whaleTotalUsd: t.edge!.whaleTotalUsd,
              clusterCount: t.edge!.metaOrders.length,
              outlierCount: t.edge!.whaleCount,
              vpin: t.edge!.vpin,
            })),
        ),
    )

    const response: LiveOrderbookResponse = {
      eventSlug: event.slug,
      eventTitle: event.title,
      eventDescription: event.description ?? '',
      active: event.active,
      closed: event.closed,
      liveEventScore: {
        live: Boolean(event.live),
        ended: Boolean(event.ended),
        score: event.score ?? null,
        period: event.period ?? null,
        elapsed: event.elapsed ?? null,
        gameId: event.gameId ?? null,
      },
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
      eventIntel,
      esportsMatch: esportsMatch
        ? {
            matchId: esportsMatch.matchId,
            source: esportsMatch.source,
            game: esportsMatch.game,
            tournament: esportsMatch.tournament,
            teamA: esportsMatch.teamA,
            teamB: esportsMatch.teamB,
            bestOf: esportsMatch.bestOf,
            mapScore: esportsMatch.mapScore,
            currentMap: esportsMatch.currentMap,
            currentMapNumber: esportsMatch.currentMapNumber,
            roundScore: esportsMatch.roundScore,
            teamASide: esportsMatch.teamASide,
            winProbTeamA: esportsMatch.winProbTeamA,
            sportsbookProbTeamA: esportsMatch.sportsbookProbTeamA,
            goldLead: esportsMatch.goldLead,
            gameTimeSec: esportsMatch.gameTimeSec,
            economy: esportsMatch.economy,
            liveRound: esportsMatch.liveRound,
            mobaObjectives: esportsMatch.mobaObjectives,
          }
        : null,
      recording: recordingStatus(),
      evaluation: getSignalRunner().status(),
      eventMatrix,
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
