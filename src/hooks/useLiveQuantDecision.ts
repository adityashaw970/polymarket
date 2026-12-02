'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import type { LiveMarketData, LiveOrderbookResponse } from '../../pages/api/live-orderbook'
import type { LiveMatchTelemetry } from '../components/EsportsStreamPlayer'
import { computeEdgeSignal, type EdgeDetectorResult } from '../engines/edge-detector'
import {
  analyzeEsportsAdversarialTraps,
  computeEventIntel,
  rankEventOpportunities,
  type EsportsTrapSignal,
  type EventIntelSummary,
} from '../engines/esports-quant'
import {
  computeDistanceWeightedPressure,
  computeEventReactionWindow,
  mergeComplementBook,
  type EventReactionWindow,
} from '../engines/quant-alpha'
import { resolveMarketFriction, type MarketCategoryHint } from '../engines/fees'
import { MarkoutTracker, type MarkoutSummary } from '../engines/markouts'
import { FeedLagTracker, type FeedLagStats } from '../engines/feed-lag'
import { detectMarketRegime } from '../engines/regime'
import { TruthKalmanFilter, type TruthEstimate } from '../engines/truth-engine'
import { computeRobustImbalanceSnapshot } from '../engines/robust-imbalance'
import { FactorAttributionTracker, type PriceDriversReport } from '../engines/factor-attribution'
import { WalletSkillTracker, type WalletSkillReport } from '../engines/wallet-skill'
import { computeBehaviouralBiases, type BehaviouralBiasReport } from '../engines/behavioural-biases'
import { evaluateNegRiskConsistency, type NegRiskConsistencyReport } from '../engines/cross-venue-negrisk'
import { computeMakerQuotes, type MakerQuotePlan } from '../engines/market-maker'
import { parseEsportsMarketKind, resolveOutcomeSide } from '../engines/esports/market-kind'
import type { OrderBook, UserTrade } from '../types'
import type { LiveTokenStreamState } from './usePolymarketLiveStream'
import {
  blendSeriesWinProb,
  computeLiveEsportsWinProb,
  mr12MapWinProb,
  type LiveSportsScoreState,
} from './usePolymarketSportsStream'

export interface SessionLeadVerification {
  hits: number
  total: number
  hitRatePct: number | null
  lastVerdict: 'HIT' | 'MISS' | null
}

function teamTokensAlign(outcomeName: string, teamName: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
  const o = norm(outcomeName)
  const t = norm(teamName)
  if (!o || !t) return false
  return o === t || (o.length >= 3 && t.includes(o)) || (t.length >= 3 && o.includes(t))
}

function toOrderBookFromWs(ws: LiveTokenStreamState): OrderBook {
  return {
    tokenId: ws.tokenId,
    bids: ws.bids.slice(0, 25),
    asks: ws.asks.slice(0, 25),
    timestamp: ws.updatedAt,
  }
}

function toOrderBookFromSnap(
  tokenId: string,
  snap: { bids: { price: number; size: number }[]; asks: { price: number; size: number }[] } | null,
  ts: number,
): OrderBook | null {
  if (!snap || (snap.bids.length === 0 && snap.asks.length === 0)) return null
  return { tokenId, bids: snap.bids, asks: snap.asks, timestamp: ts }
}

function mergeLiveTrades(
  tokenId: string,
  httpTrades: Array<{
    price: number
    size: number
    side: 'BUY' | 'SELL'
    timestamp: number
    proxyWallet?: string
    traderName?: string
    userUsername?: string
    hashId?: string
  }>,
  wsTrades: LiveTokenStreamState['recentTrades'] | undefined,
): UserTrade[] {
  const byKey = new Map<string, UserTrade>()
  const push = (t: {
    price: number
    size: number
    side: 'BUY' | 'SELL'
    timestamp: number
    proxyWallet?: string
    traderName?: string
    userUsername?: string
    hashId?: string
  }) => {
    if (!Number.isFinite(t.price) || !Number.isFinite(t.size) || t.price <= 0 || t.size <= 0) return
    const key = `${t.timestamp}-${t.side}-${t.price.toFixed(4)}-${t.size.toFixed(2)}`
    const existing = byKey.get(key)
    if (existing && existing.proxyWallet && !t.proxyWallet) return
    byKey.set(key, {
      proxyWallet: t.proxyWallet ?? existing?.proxyWallet ?? '',
      traderName: t.traderName ?? existing?.traderName,
      userUsername: t.userUsername ?? existing?.userUsername,
      conditionId: '',
      marketId: '',
      marketTitle: '',
      outcome: '',
      side: t.side,
      sharesTraded: t.size,
      pricePerShare: t.price,
      totalCost: t.price * t.size,
      timestamp: t.timestamp,
      hashId: t.hashId ?? existing?.hashId ?? key,
      asset: tokenId,
    })
  }
  for (const t of httpTrades) push(t)
  if (wsTrades) for (const t of wsTrades) push(t)
  return Array.from(byKey.values()).sort((a, b) => a.timestamp - b.timestamp)
}

/**
 * Pure helper to resolve live exogenous probability for any market outcome from
 * real-time esports / sports feeds.
 */
export function resolveLiveExogenousForToken(params: {
  market: LiveMarketData
  outcomeIndex: number
  eventTitle: string
  matchedMatch: LiveMatchTelemetry | null
  serverEsportsMatch: LiveOrderbookResponse['esportsMatch'] | null | undefined
  liveSportsScore: LiveSportsScoreState | null
}): {
  exogenousProb: number | null
  seriesProbTeamA: number | null
  currentMapProbTeamA: number | null
  activeMapNumber: number | null
  teamAName: string | null
  mapScore: [number, number] | null
  roundScore: [number, number] | null
  game: string | null
  currentMap: string | null
  teamASide: 'CT' | 'T' | 'unknown'
} {
  const { market, outcomeIndex, eventTitle, matchedMatch, serverEsportsMatch, liveSportsScore } = params
  const tok = market.tokens[outcomeIndex]
  const qLower = (market.question || market.title || '').toLowerCase()
  const isPropMarket = /\b(o\/u|over\/under|total|handicap|spread|kill|both teams)\b|[+-]\d+\.5/i.test(qLower)

  const game = matchedMatch?.game ?? serverEsportsMatch?.game ?? null
  const teamAName = matchedMatch?.teamA ?? serverEsportsMatch?.teamA ?? null
  const teamBName = matchedMatch?.teamB ?? serverEsportsMatch?.teamB ?? null
  const bestOf = liveSportsScore?.bestOf ?? matchedMatch?.bestOf ?? serverEsportsMatch?.bestOf ?? 3
  const baseMapScore: [number, number] = matchedMatch?.mapScore ?? serverEsportsMatch?.mapScore ?? [0, 0]
  const baseRoundScore: [number, number] = matchedMatch?.roundScore ?? serverEsportsMatch?.roundScore ?? [0, 0]
  const currentMap = matchedMatch?.currentMap ?? serverEsportsMatch?.currentMap ?? null
  const teamASide = serverEsportsMatch?.teamASide ?? 'unknown'

  let mapScore = baseMapScore
  let roundScore = baseRoundScore
  if (liveSportsScore) {
    const alignedWithA = teamAName && market.tokens[0]
      ? teamTokensAlign(market.tokens[0].outcomeName, teamAName)
      : true
    if (liveSportsScore.seriesScore) {
      const wsMap: [number, number] = alignedWithA
        ? liveSportsScore.seriesScore
        : [liveSportsScore.seriesScore[1], liveSportsScore.seriesScore[0]]
      if (wsMap[0] + wsMap[1] >= mapScore[0] + mapScore[1]) mapScore = wsMap
    }
    if (liveSportsScore.roundScore) {
      const wsRound: [number, number] = alignedWithA
        ? liveSportsScore.roundScore
        : [liveSportsScore.roundScore[1], liveSportsScore.roundScore[0]]
      if (wsRound[0] + wsRound[1] >= roundScore[0] + roundScore[1] && wsRound[0] + wsRound[1] > 0) {
        roundScore = wsRound
      }
    }
  }

  const activeMapNumber = mapScore[0] + mapScore[1] + 1
  const hasRounds = roundScore[0] > 0 || roundScore[1] > 0
  const isMoba = game === 'dota2' || game === 'lol'

  let currentMapProbTeamA: number | null = null
  if (hasRounds && !isMoba) {
    currentMapProbTeamA = mr12MapWinProb(roundScore[0], roundScore[1], 0.50)
  }

  let seriesProbTeamA: number | null = matchedMatch?.winProbTeamA ?? serverEsportsMatch?.winProbTeamA ?? null
  if (liveSportsScore && (hasRounds || liveSportsScore.seriesScore)) {
    const isMobaWithGold = isMoba && matchedMatch?.goldLead != null
    if (!isMobaWithGold) {
      const markov = computeLiveEsportsWinProb(
        {
          ...liveSportsScore,
          roundScore,
          seriesScore: mapScore,
          bestOf,
        },
        0.50,
        game ?? (eventTitle.toLowerCase().includes('valorant') ? 'valorant' : 'cs2'),
      )
      if (markov != null) {
        seriesProbTeamA = blendSeriesWinProb(markov, matchedMatch?.sportsbookProbTeamA ?? serverEsportsMatch?.sportsbookProbTeamA ?? null)
      }
    }
  }

  let exogenousProb: number | null = null
  if (!isPropMarket && tok) {
    const mapMatch = qLower.match(/\bmap\s*(\d+)\s*winner\b/i)
    const reqMap = mapMatch ? Number(mapMatch[1]) : null
    let baseProbA: number | null = null
    if (reqMap != null) {
      if (reqMap === activeMapNumber && currentMapProbTeamA != null) {
        baseProbA = currentMapProbTeamA
      }
    } else if (seriesProbTeamA != null) {
      baseProbA = seriesProbTeamA
    }

    if (baseProbA != null) {
      let aligned = baseProbA
      if (teamBName && teamTokensAlign(tok.outcomeName, teamBName) && !(teamAName && teamTokensAlign(tok.outcomeName, teamAName))) {
        aligned = 1 - baseProbA
      } else if (teamAName && market.tokens.length >= 2 && teamTokensAlign(market.tokens[1].outcomeName, teamAName) && !teamTokensAlign(tok.outcomeName, teamAName)) {
        aligned = 1 - baseProbA
      }
      exogenousProb = Math.max(0.01, Math.min(0.99, aligned))
    }
  }

  if (exogenousProb == null && tok?.eventState && 'prob' in tok.eventState && tok.eventState.actionable) {
    exogenousProb = tok.eventState.prob
  }

  return {
    exogenousProb,
    seriesProbTeamA,
    currentMapProbTeamA,
    activeMapNumber,
    teamAName,
    mapScore,
    roundScore,
    game,
    currentMap,
    teamASide,
  }
}

export interface LiveRobustStats {
  robustImbalance: number
  microMinusMidCents: number
  trust: number
  trusted: boolean
  ofiZScore: number
  rewardFarmShare: number
  makerPullSide: 'BID' | 'ASK' | 'NONE'
}

interface ComputedQuantSnapshot {
  liveEdge: EdgeDetectorResult | null
  reactionWindow: EventReactionWindow | null
  esportsTraps: EsportsTrapSignal[]
  liveEventMatrix: LiveOrderbookResponse['eventMatrix']
  liveEventIntel: EventIntelSummary | null
  markoutSummary: MarkoutSummary | null
  feedLag: FeedLagStats | null
  truthEstimate: TruthEstimate | null
  robustStats: LiveRobustStats | null
  priceDrivers: PriceDriversReport | null
  walletSkill: WalletSkillReport | null
  walletSkillByToken: Record<string, WalletSkillReport>
  behaviouralBias: BehaviouralBiasReport | null
  negRiskReport: NegRiskConsistencyReport | null
  makerPlan: MakerQuotePlan | null
}

export function useLiveQuantDecision(params: {
  data: LiveOrderbookResponse | null
  currentMarket: LiveMarketData | undefined
  selectedTokenIdx: number
  wsBooks: Record<string, LiveTokenStreamState>
  matchedMatch: LiveMatchTelemetry | null
  liveSportsScore: LiveSportsScoreState | null
  bankrollUsd: number
  maxTradeUsd: number
}): ComputedQuantSnapshot & {
  sessionVerification: SessionLeadVerification
  exogenousInfo: ReturnType<typeof resolveLiveExogenousForToken> | null
} {
  const {
    data,
    currentMarket,
    selectedTokenIdx,
    wsBooks,
    matchedMatch,
    liveSportsScore,
    bankrollUsd,
    maxTradeUsd,
  } = params

  const bookTrailRef = useRef<Map<string, OrderBook[]>>(new Map())
  const markoutTrackersRef = useRef<Map<string, MarkoutTracker>>(new Map())
  const truthFiltersRef = useRef<Map<string, TruthKalmanFilter>>(new Map())
  const attributionTrackersRef = useRef<Map<string, FactorAttributionTracker>>(new Map())
  const walletSkillTrackersRef = useRef<Map<string, WalletSkillTracker>>(new Map())
  const feedLagTrackerRef = useRef<FeedLagTracker>(new FeedLagTracker())
  const lastScoreSignatureRef = useRef<string | null>(null)
  const lastEventSlugRef = useRef<string | null>(null)
  const pendingCallsRef = useRef<Array<{ tokenId: string; ts: number; dir: 1 | -1; midAtCall: number }>>([])
  const statsRef = useRef<{ hits: number; total: number; lastVerdict: 'HIT' | 'MISS' | null }>({
    hits: 0,
    total: 0,
    lastVerdict: null,
  })

  const [snapshot, setSnapshot] = useState<ComputedQuantSnapshot>({
    liveEdge: null,
    reactionWindow: null,
    esportsTraps: [],
    liveEventMatrix: undefined,
    liveEventIntel: null,
    markoutSummary: null,
    feedLag: null,
    truthEstimate: null,
    robustStats: null,
    priceDrivers: null,
    walletSkill: null,
    walletSkillByToken: {},
    behaviouralBias: null,
    negRiskReport: null,
    makerPlan: null,
  })
  const [sessionVerification, setSessionVerification] = useState<SessionLeadVerification>({
    hits: 0,
    total: 0,
    hitRatePct: null,
    lastVerdict: null,
  })

  const exogenousInfo = useMemo(() => {
    if (!currentMarket || !data) return null
    return resolveLiveExogenousForToken({
      market: currentMarket,
      outcomeIndex: selectedTokenIdx,
      eventTitle: data.eventTitle,
      matchedMatch,
      serverEsportsMatch: data.esportsMatch,
      liveSportsScore,
    })
  }, [currentMarket, data, selectedTokenIdx, matchedMatch, liveSportsScore])

  useEffect(() => {
    if (!currentMarket || !data) return
    const now = Date.now()
    if (lastEventSlugRef.current !== data.eventSlug) {
      lastEventSlugRef.current = data.eventSlug
      feedLagTrackerRef.current.reset()
      truthFiltersRef.current.clear()
      attributionTrackersRef.current.clear()
      walletSkillTrackersRef.current.clear()
      lastScoreSignatureRef.current = null
    }

    const activeMarketEdges = new Map<string, EdgeDetectorResult>()
    const markoutSummaries = new Map<string, MarkoutSummary>()
    const truthEstimates = new Map<string, TruthEstimate>()
    const priceDriversMap = new Map<string, PriceDriversReport>()
    const walletSkillByToken: Record<string, WalletSkillReport> = {}
    const categoryHint: MarketCategoryHint =
      matchedMatch || data.esportsMatch
        ? 'ESPORTS'
        : liveSportsScore
          ? 'SPORTS'
          : 'GENERAL'

    // Update feed-to-book empirical lag BEFORE Truth Engine fusion so current tick sees latest lag
    const selectedTokPre = currentMarket.tokens[selectedTokenIdx]
    const selectedWsPre = selectedTokPre ? wsBooks[selectedTokPre.tokenId] : undefined
    const selectedMidPre = selectedWsPre?.midpoint ?? selectedTokPre?.analytics?.midpoint
    if (selectedMidPre != null && Number.isFinite(selectedMidPre) && selectedMidPre > 0 && selectedMidPre < 1) {
      feedLagTrackerRef.current.recordMidUpdate(now, selectedMidPre)
    }
    const scoreSig = [
      exogenousInfo?.roundScore ? `${exogenousInfo.roundScore[0]}-${exogenousInfo.roundScore[1]}` : '',
      exogenousInfo?.mapScore ? `${exogenousInfo.mapScore[0]}:${exogenousInfo.mapScore[1]}` : '',
      liveSportsScore?.scoreRaw ?? '',
    ]
      .filter(Boolean)
      .join('|')
    if (scoreSig) {
      if (lastScoreSignatureRef.current !== null && lastScoreSignatureRef.current !== scoreSig) {
        feedLagTrackerRef.current.recordFeedEvent(now, scoreSig)
      }
      lastScoreSignatureRef.current = scoreSig
    }
    const feedLag = feedLagTrackerRef.current.snapshot()

    const parsedMarketKind = parseEsportsMarketKind({
      marketTitle: currentMarket.title,
      question: currentMarket.question,
      groupItemTitle: currentMarket.groupItemTitle,
      sportsMarketType: currentMarket.sportsMarketType,
      line: currentMarket.line,
      outcomes: currentMarket.outcomes,
    }).kind
    const sbTeamA = matchedMatch?.sportsbookProbTeamA ?? data.esportsMatch?.sportsbookProbTeamA ?? null
    const teamAForRef = matchedMatch?.teamA ?? data.esportsMatch?.teamA
    const teamBForRef = matchedMatch?.teamB ?? data.esportsMatch?.teamB
    const sessionStats = statsRef.current

    currentMarket.tokens.forEach((tok, idx) => {
      const ws = wsBooks[tok.tokenId]
      const book = ws && (ws.bids.length > 0 || ws.asks.length > 0)
        ? toOrderBookFromWs(ws)
        : toOrderBookFromSnap(tok.tokenId, tok.bookSnapshot, now)
      if (!book || (book.bids.length === 0 && book.asks.length === 0)) {
        if (tok.edge) activeMarketEdges.set(tok.tokenId, tok.edge)
        return
      }

      const siblingTok = currentMarket.tokens.length === 2 ? currentMarket.tokens[idx === 0 ? 1 : 0] : undefined
      const siblingWs = siblingTok ? wsBooks[siblingTok.tokenId] : undefined
      const siblingBook = siblingWs && (siblingWs.bids.length > 0 || siblingWs.asks.length > 0)
        ? toOrderBookFromWs(siblingWs)
        : siblingTok
          ? toOrderBookFromSnap(siblingTok.tokenId, siblingTok.bookSnapshot, now)
          : null

      const trail = bookTrailRef.current.get(tok.tokenId) ?? []
      const lastInTrail = trail[trail.length - 1]
      if (!lastInTrail || book.timestamp - lastInTrail.timestamp >= 250) {
        bookTrailRef.current.set(tok.tokenId, [...trail, book].slice(-16))
      }

      const mergedTrades = mergeLiveTrades(tok.tokenId, tok.recentTrades, ws?.recentTrades)
      let mkTracker = markoutTrackersRef.current.get(tok.tokenId)
      if (!mkTracker) {
        mkTracker = new MarkoutTracker()
        markoutTrackersRef.current.set(tok.tokenId, mkTracker)
      }
      const mergedBook = mergeComplementBook(book, siblingBook)
      const bestBidBook = mergedBook.syntheticBestBid > 0 ? mergedBook.syntheticBestBid : (book.bids[0]?.price ?? 0)
      const bestAskBook = mergedBook.syntheticBestAsk < 1 ? mergedBook.syntheticBestAsk : (book.asks[0]?.price ?? 1)
      const spreadBook = Math.max(0, bestAskBook - bestBidBook)
      const midBook = bestBidBook > 0 && bestAskBook < 1 ? (bestBidBook + bestAskBook) * 0.5 : (ws?.midpoint ?? tok.analytics?.midpoint ?? 0.5)
      const microBook =
        ws?.microprice ??
        computeDistanceWeightedPressure(mergedBook.bids, mergedBook.asks, midBook, spreadBook).microprice

      mkTracker.recordMid(now, midBook)
      mkTracker.recordTrades(
        mergedTrades.map((t) => ({
          ts: t.timestamp,
          price: t.pricePerShare,
          size: t.sharesTraded,
          side: t.side,
        })),
      )
      const markoutSummary = mkTracker.snapshot()
      markoutSummaries.set(tok.tokenId, markoutSummary)

      const exo = resolveLiveExogenousForToken({
        market: currentMarket,
        outcomeIndex: idx,
        eventTitle: data.eventTitle,
        matchedMatch,
        serverEsportsMatch: data.esportsMatch,
        liveSportsScore,
      }).exogenousProb

      const friction = resolveMarketFriction({
        wsFeeRateBps: ws?.feeRateBps,
        clobTakerBaseFeeBps: currentMarket.feeRateBps,
        wsTickSize: ws?.tickSize,
        clobTickSize: currentMarket.minTickSize,
        clobMinOrderShares: currentMarket.minOrderShares,
        clobSecondsDelay: currentMarket.secondsDelay,
        rewardsMaxSpread: currentMarket.rewardsMaxSpread,
        rewardsMinSize: currentMarket.rewardsMinSize,
        negRisk: currentMarket.negRisk,
        categoryHint,
      })

      const lastTradePrice =
        ws?.lastTradePrice ??
        (mergedTrades.length > 0 ? mergedTrades[mergedTrades.length - 1].pricePerShare : null)

      const regime = detectMarketRegime({
        active: currentMarket.active,
        closed: currentMarket.closed,
        umaResolutionStatus: currentMarket.umaResolutionStatus,
        bestBid: bestBidBook,
        bestAsk: bestAskBook,
        midpoint: midBook,
        isLiveEvent: Boolean(matchedMatch || data.esportsMatch || liveSportsScore?.live || data.liveEventScore?.live),
        msSinceFeedEvent:
          liveSportsScore?.lastScoreChangeAt != null
            ? Math.max(0, now - liveSportsScore.lastScoreChangeAt)
            : null,
        cancelSkew: ws?.cancelSkew ?? 0,
        secondsDelay: friction.secondsDelay,
      })

      let refOddsProb: number | null = null
      if (sbTeamA != null && Number.isFinite(sbTeamA) && parsedMarketKind.k === 'MATCH_WINNER') {
        const side = resolveOutcomeSide({
          outcomeName: tok.outcomeName,
          teamAName: teamAForRef,
          teamBName: teamBForRef,
        })
        if (side === 'TEAM_A') refOddsProb = sbTeamA
        else if (side === 'TEAM_B') refOddsProb = 1 - sbTeamA
      }

      const recent60s = mergedTrades.filter((t) => now - t.timestamp <= 60_000)
      let tradeVwapProb: number | null = null
      if (recent60s.length >= 2) {
        const totShares = recent60s.reduce((s, t) => s + t.sharesTraded, 0)
        if (totShares > 0) {
          tradeVwapProb = recent60s.reduce((s, t) => s + t.pricePerShare * t.sharesTraded, 0) / totShares
        }
      }

      let truthFilter = truthFiltersRef.current.get(tok.tokenId)
      if (!truthFilter) {
        truthFilter = new TruthKalmanFilter()
        truthFiltersRef.current.set(tok.tokenId, truthFilter)
      }
      const spoofPenalty = Math.max(ws?.bidSpoofScore ?? 0, ws?.askSpoofScore ?? 0) * 0.6
      const bookTrust =
        ws?.robustTrust != null
          ? Math.max(0.15, ws.robustTrust * (1 - spoofPenalty * 0.5))
          : Math.max(0.15, 1 - spoofPenalty)
      const truthEstimate = truthFilter.update({
        now,
        microprice: microBook,
        spread: spreadBook,
        bookTrust,
        gameModelProb: exo,
        refOddsProb,
        tradeVwapProb,
        feedLag,
        modelReliability: sessionStats.total >= 10 ? sessionStats.hits / sessionStats.total : null,
        reliabilitySamples: sessionStats.total,
        regime,
      })
      truthEstimates.set(tok.tokenId, truthEstimate)

      const res = computeEdgeSignal({
        book,
        trades: mergedTrades,
        previousBooks: trail,
        bookBeforeLastTrade: lastInTrail ?? null,
        complementBook: siblingBook,
        exogenousProb: exo,
        friction,
        lastTradePrice,
        markoutSummary,
        truthEstimate,
        now,
        config: { bankrollUsd, maxTradeUsd },
      })
      activeMarketEdges.set(tok.tokenId, res)

      let walletTracker = walletSkillTrackersRef.current.get(tok.tokenId)
      if (!walletTracker) {
        walletTracker = new WalletSkillTracker()
        walletSkillTrackersRef.current.set(tok.tokenId, walletTracker)
      }
      walletTracker.recordMid(now, midBook)
      const walletReport = walletTracker.analyze({
        trades: mergedTrades.map((t) => ({
          proxyWallet: t.proxyWallet || undefined,
          traderName: t.traderName,
          userUsername: t.userUsername,
          side: t.side,
          price: t.pricePerShare,
          size: t.sharesTraded,
          timestamp: t.timestamp,
          hashId: t.hashId,
        })),
        currentMid: midBook,
        regime: regime.regime,
        category: categoryHint,
        now,
      })
      walletSkillByToken[tok.tokenId] = walletReport

      let attrTracker = attributionTrackersRef.current.get(tok.tokenId)
      if (!attrTracker) {
        attrTracker = new FactorAttributionTracker()
        attributionTrackersRef.current.set(tok.tokenId, attrTracker)
      }
      const fallbackSmartFlow =
        res.whaleTotalUsd > 0 ? Math.max(-3, Math.min(3, res.whaleNetUsd / 2000)) : null
      const smartFlowScore =
        walletReport.uniqueWallets > 0 ? walletReport.effectiveSmartFlowScore : fallbackSmartFlow
      const structGapCents = siblingBook ? mergedBook.parityResidualCents : null
      const driversReport = attrTracker.update({
        ts: now,
        midpoint: midBook,
        gameModelProb: exo,
        refOddsProb,
        ofiZ: ws?.ofiZScore ?? null,
        microMinusMidCents: ws?.microMinusMidCents ?? null,
        cancelSkew: ws?.cancelSkew ?? null,
        smartFlowScore,
        structGapCents,
      })
      priceDriversMap.set(tok.tokenId, driversReport)
    })

    const selectedToken = currentMarket.tokens[selectedTokenIdx]
    const liveEdge = selectedToken ? (activeMarketEdges.get(selectedToken.tokenId) ?? selectedToken.edge ?? null) : null
    const selectedWs = selectedToken ? wsBooks[selectedToken.tokenId] : undefined
    const selectedMarkoutSummary = selectedToken ? (markoutSummaries.get(selectedToken.tokenId) ?? null) : null
    const selectedTruthEstimate = selectedToken ? (truthEstimates.get(selectedToken.tokenId) ?? null) : null
    const selectedPriceDrivers = selectedToken ? (priceDriversMap.get(selectedToken.tokenId) ?? null) : null
    const selectedWalletSkill = selectedToken ? (walletSkillByToken[selectedToken.tokenId] ?? null) : null

    let selectedRobustStats: LiveRobustStats | null = null
    if (selectedWs) {
      selectedRobustStats = {
        robustImbalance: selectedWs.robustImbalance,
        microMinusMidCents: selectedWs.microMinusMidCents,
        trust: selectedWs.robustTrust,
        trusted: selectedWs.robustTrust >= 0.5,
        ofiZScore: selectedWs.ofiZScore,
        rewardFarmShare: selectedWs.rewardFarmShare,
        makerPullSide: selectedWs.makerPullSide,
      }
    } else if (selectedToken?.bookSnapshot) {
      const snapReading = computeRobustImbalanceSnapshot({
        now,
        bids: selectedToken.bookSnapshot.bids,
        asks: selectedToken.bookSnapshot.asks,
        midpoint: selectedToken.analytics?.midpoint ?? null,
        spread: selectedToken.analytics?.spread ?? null,
      })
      selectedRobustStats = {
        robustImbalance: snapReading.robustImbalance,
        microMinusMidCents: snapReading.microMinusMidCents,
        trust: snapReading.trust,
        trusted: snapReading.trusted,
        ofiZScore: snapReading.ofiZScore,
        rewardFarmShare: snapReading.rewardFarmShare,
        makerPullSide: snapReading.makerPullSide,
      }
    }

    const selectedFriction = resolveMarketFriction({
      wsFeeRateBps: selectedWs?.feeRateBps,
      clobTakerBaseFeeBps: currentMarket.feeRateBps,
      wsTickSize: selectedWs?.tickSize,
      clobTickSize: currentMarket.minTickSize,
      clobMinOrderShares: currentMarket.minOrderShares,
      clobSecondsDelay: currentMarket.secondsDelay,
      rewardsMaxSpread: currentMarket.rewardsMaxSpread,
      rewardsMinSize: currentMarket.rewardsMinSize,
      negRisk: currentMarket.negRisk,
      categoryHint,
    })

    let reactionWindow: EventReactionWindow | null = null
    if (selectedToken && liveEdge) {
      const bestBid = selectedWs?.bestBid ?? selectedToken.analytics?.bestBid ?? 0
      const bestAsk = selectedWs?.bestAsk ?? selectedToken.analytics?.bestAsk ?? 1
      const fillableAskUsd = (selectedWs?.asks ?? selectedToken.bookSnapshot?.asks ?? [])
        .filter((l) => Math.abs(l.price - bestAsk) <= 0.02)
        .reduce((s, l) => s + l.price * l.size, 0)
      const fillableBidUsd = (selectedWs?.bids ?? selectedToken.bookSnapshot?.bids ?? [])
        .filter((l) => Math.abs(l.price - bestBid) <= 0.02)
        .reduce((s, l) => s + l.price * l.size, 0)

      reactionWindow = computeEventReactionWindow({
        now,
        lastEventChangeAt: liveSportsScore?.lastScoreChangeAt ?? null,
        lastBookMoveAt: selectedWs?.lastBookMoveAt ?? null,
        exogenousProb: selectedTruthEstimate ? selectedTruthEstimate.fair : (exogenousInfo?.exogenousProb ?? null),
        bestBid,
        bestAsk,
        fillableBidUsd,
        fillableAskUsd,
        cancelSkew: selectedWs?.cancelSkew ?? 0,
        secondsDelay: selectedFriction.secondsDelay,
        feedLag,
      })
    }

    let esportsTraps: EsportsTrapSignal[] = []
    if (selectedToken && exogenousInfo) {
      const bestBid = selectedWs?.bestBid ?? selectedToken.analytics?.bestBid ?? 0
      const bestAsk = selectedWs?.bestAsk ?? selectedToken.analytics?.bestAsk ?? 1
      if (bestBid > 0 || bestAsk < 1) {
        const askDepthUsd = (selectedWs?.asks ?? selectedToken.bookSnapshot?.asks ?? [])
          .filter((l) => Math.abs(l.price - bestAsk) <= 0.02)
          .reduce((s, l) => s + l.price * l.size, 0)
        const bidDepthUsd = (selectedWs?.bids ?? selectedToken.bookSnapshot?.bids ?? [])
          .filter((l) => Math.abs(l.price - bestBid) <= 0.02)
          .reduce((s, l) => s + l.price * l.size, 0)
        const mid = selectedWs?.midpoint ?? selectedToken.analytics?.midpoint ?? 0.5
        esportsTraps = analyzeEsportsAdversarialTraps({
          game: exogenousInfo.game ?? undefined,
          mapName: exogenousInfo.currentMap ?? undefined,
          roundScore: exogenousInfo.roundScore,
          mapScore: exogenousInfo.mapScore,
          teamAStartsStrongSide:
            exogenousInfo.teamASide === 'CT' ? true : exogenousInfo.teamASide === 'T' ? false : null,
          marketMidProb: mid,
          bestBid,
          bestAsk,
          exogenousProb: exogenousInfo.exogenousProb,
          fillableAskUsd: askDepthUsd,
          fillableBidUsd: bidDepthUsd,
          cancelSkew: selectedWs?.cancelSkew ?? 0,
          secondsDelay: selectedFriction.secondsDelay,
        })
      }
    }

    const candidates = data.markets
      .flatMap((m) =>
        m.tokens
          .map((t) => {
            const ws = wsBooks[t.tokenId]
            const edge = activeMarketEdges.get(t.tokenId) ?? t.edge
            if (!edge) return null
            const bestBid = ws?.bestBid ?? t.analytics?.bestBid ?? 0
            const bestAsk = ws?.bestAsk ?? t.analytics?.bestAsk ?? 1
            const midpoint = ws?.midpoint ?? t.analytics?.midpoint ?? 0.5
            const tokenFriction = resolveMarketFriction({
              wsFeeRateBps: ws?.feeRateBps,
              clobTakerBaseFeeBps: m.feeRateBps,
              wsTickSize: ws?.tickSize,
              clobTickSize: m.minTickSize,
              clobMinOrderShares: m.minOrderShares,
              clobSecondsDelay: m.secondsDelay,
              categoryHint,
            })
            const realBidDepthUsd = ws
              ? ws.bids.slice(0, 10).reduce((s, l) => s + (l.price * l.size >= 25 ? l.price * l.size : 0), 0)
              : (t.analytics?.realBidDepthUsd ?? 0)
            const realAskDepthUsd = ws
              ? ws.asks.slice(0, 10).reduce((s, l) => s + (l.price * l.size >= 25 ? l.price * l.size : 0), 0)
              : (t.analytics?.realAskDepthUsd ?? 0)

            return {
              candidate: {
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
                feeRateBps: tokenFriction.takerFeeRateBps,
                secondsDelay: tokenFriction.secondsDelay,
                outcomeName: t.outcomeName,
                tokenId: t.tokenId,
                bestBid,
                bestAsk,
                midpoint,
                execution: edge.execution,
                conviction: edge.conviction,
                vpin: edge.vpin,
              },
              intel: m.active && !m.closed
                ? {
                    marketId: m.marketId,
                    marketTitle: m.title || m.question,
                    outcomeIndex: t.outcomeIndex,
                    outcomeName: t.outcomeName,
                    bestBid,
                    bestAsk,
                    realBidDepthUsd,
                    realAskDepthUsd,
                    weightedImbalance: edge.quantLead.weightedImbalance,
                    ofiScore: edge.terms.find((x) => x.name === 'bookPressureGradient')?.value ?? 0,
                    bidSpoofScore: edge.bidSpoofScore,
                    askSpoofScore: edge.askSpoofScore,
                    whaleNetUsd: edge.whaleNetUsd,
                    whaleTotalUsd: edge.whaleTotalUsd,
                    clusterCount: edge.metaOrders.length,
                    outlierCount: edge.whaleCount,
                    vpin: edge.vpin,
                  }
                : null,
            }
          })
          .filter((x): x is NonNullable<typeof x> => x !== null),
      )

    const liveEventMatrix = rankEventOpportunities({
      candidates: candidates.map((c) => c.candidate),
      matchSeriesProbTeamA: exogenousInfo?.seriesProbTeamA ?? data.esportsMatch?.winProbTeamA ?? null,
      currentMapProbTeamA: exogenousInfo?.currentMapProbTeamA ?? null,
      activeMapNumber: exogenousInfo?.activeMapNumber ?? data.esportsMatch?.currentMapNumber ?? null,
      teamAName: exogenousInfo?.teamAName ?? data.esportsMatch?.teamA,
      teamBName: matchedMatch?.teamB ?? data.esportsMatch?.teamB,
      mapScore: exogenousInfo?.mapScore ?? data.esportsMatch?.mapScore ?? null,
      bestOf: matchedMatch?.bestOf ?? data.esportsMatch?.bestOf ?? 3,
      bankrollUsd,
      maxTradeUsd,
    })

    const liveEventIntel = computeEventIntel(
      candidates.map((c) => c.intel).filter((x): x is NonNullable<typeof x> => x !== null),
    )

    let behaviouralBias: BehaviouralBiasReport | null = null
    let makerPlan: MakerQuotePlan | null = null
    if (selectedToken) {
      const selBid = selectedWs?.bestBid ?? selectedToken.analytics?.bestBid ?? 0
      const selAsk = selectedWs?.bestAsk ?? selectedToken.analytics?.bestAsk ?? 1
      const selMid =
        selBid > 0 && selAsk < 1
          ? (selBid + selAsk) * 0.5
          : (selectedWs?.midpoint ?? selectedToken.analytics?.midpoint ?? 0.5)
      const bidTouchUsd = Math.max(
        25,
        (selectedWs?.bids[0]?.price ?? selBid) * (selectedWs?.bids[0]?.size ?? 100),
      )
      const askTouchUsd = Math.max(
        25,
        (selectedWs?.asks[0]?.price ?? selAsk) * (selectedWs?.asks[0]?.size ?? 100),
      )

      const moveCents = selectedPriceDrivers?.totalMoveCents ?? null
      const modelDriverCents =
        selectedPriceDrivers?.drivers.find((d) => d.id === 'gameModel')?.contributionCents ?? null
      const sharpAligned = Boolean(
        selectedWalletSkill &&
          moveCents != null &&
          Math.abs(selectedWalletSkill.skillWeightedNetUsd) >= 250 &&
          Math.sign(selectedWalletSkill.skillWeightedNetUsd) === Math.sign(moveCents),
      )

      behaviouralBias = computeBehaviouralBiases({
        midpoint: selMid,
        bestBid: selBid > 0 ? selBid : null,
        bestAsk: selAsk < 1 ? selAsk : null,
        ofiZ: selectedWs?.ofiZScore ?? null,
        midMoveCents: moveCents,
        modelMoveCents: modelDriverCents,
        category: categoryHint,
        sharpWalletFlowAligned: sharpAligned,
        privateInfoWarning: selectedPriceDrivers?.privateInfoWarning ?? false,
      })

      if (selBid > 0 && selAsk < 1 && selAsk > selBid) {
        makerPlan = computeMakerQuotes({
          tokenId: selectedToken.tokenId,
          fairValue: selectedTruthEstimate?.fair ?? selMid,
          bestBid: selBid,
          bestAsk: selAsk,
          tickSize: selectedFriction.tickSize,
          rewardMaxSpread: selectedFriction.rewardsMaxSpread,
          truthEstimate: selectedTruthEstimate,
          markoutSummary: selectedMarkoutSummary,
          queueAheadBidUsd: bidTouchUsd,
          queueAheadAskUsd: askTouchUsd,
          externalProb: exogenousInfo?.exogenousProb ?? null,
        })
      }
    }

    const negRiskMarkets = data.markets.filter((m) => m.negRisk && m.tokens.length > 0)
    const negRiskReport: NegRiskConsistencyReport | null =
      data.markets.length >= 3 && negRiskMarkets.length >= 3
        ? evaluateNegRiskConsistency({
            negRiskEnabled: true,
            legs: negRiskMarkets.map((m) => {
              const t0 = m.tokens[0]
              const ws0 = wsBooks[t0.tokenId]
              const bestBid = ws0?.bestBid ?? t0.analytics?.bestBid ?? 0
              const bestAsk = ws0?.bestAsk ?? t0.analytics?.bestAsk ?? 1
              return {
                marketId: m.marketId,
                label: m.groupItemTitle || m.title || m.question,
                bestBid,
                bestAsk,
                bidSize: ws0?.bids[0]?.size ?? 100,
                askSize: ws0?.asks[0]?.size ?? 100,
                feeRate: (m.feeRateBps ?? 0) / 10_000,
                closed: m.closed || !m.active,
              }
            }),
          })
        : null

    setSnapshot({
      liveEdge,
      reactionWindow,
      esportsTraps,
      liveEventMatrix,
      liveEventIntel,
      markoutSummary: selectedMarkoutSummary,
      feedLag,
      truthEstimate: selectedTruthEstimate,
      robustStats: selectedRobustStats,
      priceDrivers: selectedPriceDrivers,
      walletSkill: selectedWalletSkill,
      walletSkillByToken,
      behaviouralBias,
      negRiskReport,
      makerPlan,
    })

    // In-session lead-lag verifier
    if (selectedToken && liveEdge) {
      const mid = selectedWs?.midpoint ?? selectedToken.analytics?.midpoint
      if (mid != null && Number.isFinite(mid) && mid > 0 && mid < 1) {
        const leadDelta = (liveEdge.quantLead.leadProb - mid) * 100
        const lastRecorded = pendingCallsRef.current[pendingCallsRef.current.length - 1]
        if (Math.abs(leadDelta) >= 1.2 && (!lastRecorded || now - lastRecorded.ts >= 10_000 || lastRecorded.tokenId !== selectedToken.tokenId)) {
          pendingCallsRef.current.push({
            tokenId: selectedToken.tokenId,
            ts: now,
            dir: leadDelta > 0 ? 1 : -1,
            midAtCall: mid,
          })
          if (pendingCallsRef.current.length > 40) pendingCallsRef.current.shift()
        }

        let updated = false
        const remaining: typeof pendingCallsRef.current = []
        for (const c of pendingCallsRef.current) {
          if (c.tokenId !== selectedToken.tokenId) {
            remaining.push(c)
            continue
          }
          const age = now - c.ts
          if (age < 10_000) {
            remaining.push(c)
            continue
          }
          const moveCents = (mid - c.midAtCall) * 100
          if (Math.abs(moveCents) >= 0.4 || age >= 25_000) {
            const hit = c.dir * moveCents > 0.2
            statsRef.current.total += 1
            if (hit) statsRef.current.hits += 1
            statsRef.current.lastVerdict = hit ? 'HIT' : 'MISS'
            updated = true
          } else {
            remaining.push(c)
          }
        }
        pendingCallsRef.current = remaining
        if (updated) {
          const { hits, total, lastVerdict } = statsRef.current
          setSessionVerification({
            hits,
            total,
            hitRatePct: total > 0 ? (hits / total) * 100 : null,
            lastVerdict,
          })
        }
      }
    }
  }, [currentMarket, data, selectedTokenIdx, wsBooks, matchedMatch, liveSportsScore, bankrollUsd, maxTradeUsd, exogenousInfo])

  return {
    ...snapshot,
    sessionVerification,
    exogenousInfo,
  }
}
