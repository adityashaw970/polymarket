// ============================================================================
// ESPORTS DATA CONNECTOR — REAL-TIME MATCH STATE FROM MULTIPLE SOURCES
// ============================================================================
// Connects to free esports APIs to get live match state (scores, rounds,
// player kills) FASTER than stream watchers can react.
//
// Data flow:
//   1. PandaScore REST API → running matches, round scores, map scores
//   2. HLTV scorebot / community APIs → CS2-specific rapid updates
//   3. Future: CS2 GSI (Game State Integration) for <100ms latency
//
// WHY THIS WORKS:
//   Polymarket esports prices are set by retail watching Twitch streams.
//   Twitch has 10-30 second delay. If a team wins a critical round and
//   goes 12-5, we know win probability is ~99% while Polymarket still
//   shows 94¢ from the 11-5 state. We buy at 94¢, collect $1.00.

import axios from 'axios'
import { EventEmitter } from 'events'
import fs from 'fs'
import path from 'path'
import {
  cs2MapWinProb,
  type Cs2LiveEconomy,
  type Cs2LiveRoundState,
} from '../engines/esports/cs2-model'
import { valorantMapWinProb } from '../engines/esports/valorant-model'
import { computeMobaCausalWinProb, type MobaLiveObjectives } from '../engines/curve-predictor'

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const CONFIG = {
  // --- Source 1: BO3.gg — FREE unlimited Pro CS2 & Valorant live matches + sharp odds ---
  bo3BaseUrl: 'https://api.bo3.gg/api',

  // --- Source 2: Riot LoL Esports — FREE live LoL matches + official streams ---
  lolEsportsUrl: 'https://esports-api.lolesports.com/persisted/gw',
  lolPublicKey: '0TvQnueqKa5mxJntVWt0w4LpLfEkrV1Ta8rQBb9Z',

  // --- Source 3: Twitch Public GQL & Kick — FREE live stream discovery (~2-4s latency) ---
  twitchGqlUrl: 'https://gql.twitch.tv/gql',
  twitchClientId: 'kimne78kx3ncx6brgo4mv6wki5h1ko',

  // --- Source 4: Cito API — CS2 round-level live data (guarded: 500 req/month) ---
  citoApiKey: process.env.CITO_API_KEY || '',
  citoBaseUrl: 'https://api.citoapi.com/api/v1',

  // --- Source 5: OpenDota — Dota 2 live games (free: 50K req/month, NO key) ---
  openDotaUrl: 'https://api.opendota.com/api',

  // --- Source 6: esport.is — Fallback community API ---
  esportIsUrl: 'https://esport.is',

  /** Poll interval for running matches, ms */
  pollIntervalMs: Number(process.env.ESPORTS_POLL_MS) || 5_000,
  /** Minimum edge to consider trading, cents */
  minEdgeCents: Number(process.env.ESPORTS_MIN_EDGE) || 2,
  /** Max staleness before we skip a match, ms */
  maxDataAgeMs: Number(process.env.ESPORTS_MAX_AGE_MS) || 180_000,
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type EsportsGame = 'cs2' | 'dota2' | 'lol' | 'valorant' | 'other'

export interface StreamSource {
  platform: 'twitch' | 'kick' | 'youtube' | 'other'
  channel?: string
  url: string
  embedUrl: string
  playbackUrl?: string
  language: string
  latencyMs: number
  viewers?: number
  title?: string
  label: string
}

export interface LiveMatch {
  /** Unique match ID from data provider */
  matchId: string
  /** Data source identifier */
  source: 'bo3' | 'lolesports' | 'cito' | 'opendota' | 'pandascore' | 'hltv' | 'community' | 'manual'
  /** Human-readable source label */
  sourceLabel?: string
  /** Whether this is a professional/tournament match vs a pub game */
  isPro?: boolean
  /** Game title */
  game: EsportsGame
  /** Tournament name */
  tournament: string
  /** Team A name */
  teamA: string
  /** Team B name */
  teamB: string
  /** Best-of format (1, 3, 5) */
  bestOf: number
  /** Map/game score (series level): [teamA, teamB] */
  mapScore: [number, number]
  /** Current map name (e.g. "Mirage", "Inferno") */
  currentMap: string
  /** Current map number (1-indexed) */
  currentMapNumber: number
  /** Round score on current map (or kills in Dota 2): [teamA, teamB] */
  roundScore: [number, number]
  /** Current round number */
  currentRound: number
  /** Max rounds per half (CS2 MR12 = 12, so 24 total + OT) */
  maxRoundsPerHalf: number
  /** Rounds needed to win (CS2 = 13) */
  roundsToWin: number
  /** Match phase */
  phase: 'warmup' | 'live' | 'paused' | 'finished' | 'unknown'
  /** Which side teamA is on (CS2 specific) */
  teamASide: 'CT' | 'T' | 'unknown'
  /** Timestamp of this data point */
  dataTimestamp: number
  /** Age of this data in ms (how stale) */
  dataAgeMs: number
  /** Computed win probability for teamA (0-1) */
  winProbTeamA: number
  /** Sharp sportsbook implied probability (vig-free) if available */
  sportsbookProbTeamA?: number | null
  /** Dota 2 / LoL gold lead (positive = Radiant/Blue/teamA ahead) */
  goldLead?: number
  /** Dota 2 / LoL elapsed game time in seconds */
  gameTimeSec?: number
  /** Optional MOBA structural objective leads (towers, dragons, barons/roshan, kills). */
  mobaObjectives?: MobaLiveObjectives
  /** Primary stream URL if known (Twitch, Kick, YouTube) */
  streamUrl: string | null
  /** Ranked live streams for this match (fastest first) */
  streams?: StreamSource[]
  /** Optional live economy / buy-tier telemetry for CS2/Valorant DP. */
  economy?: Cs2LiveEconomy
  /** Optional intra-round live state (alive count, bomb planted). */
  liveRound?: Cs2LiveRoundState
  /** Raw data from source for debugging */
  raw?: Record<string, unknown>
}

export interface EsportsEdge {
  match: LiveMatch
  /** Which Polymarket market this maps to */
  polymarketTitle: string
  polymarketSlug: string
  polymarketTokenId: string
  polymarketConditionId: string
  /** Polymarket's current price for the team we think will win */
  marketPrice: number
  /** Our computed probability */
  computedProb: number
  /** Edge in cents */
  edgeCents: number
  /** Which team to bet on */
  betOn: 'teamA' | 'teamB'
  /** Signal reason */
  reason: string
}

// ---------------------------------------------------------------------------
// CS2 Win Probability Model (MR12)
// ---------------------------------------------------------------------------
// Pure math: given round score + map score, compute exact win probability
// using the binomial/Markov model for MR12 format.
//
// Key MR12 facts:
//   - 12 rounds per half, switch sides at half
//   - First to 13 rounds wins
//   - If 12-12, overtime (MR3: 3 rounds per side, first to 16/19/etc.)
//   - CT/T side win rates vary by map (Nuke: 56% CT, Dust2: 51% CT)

/** Historical CT-side win rates per CS2 map (from professional matches). */
const CS2_CT_WIN_RATE: Record<string, number> = {
  'mirage': 0.52,
  'inferno': 0.52,
  'nuke': 0.56,
  'overpass': 0.53,
  'ancient': 0.54,
  'anubis': 0.53,
  'dust2': 0.51,
  'vertigo': 0.53,
  'train': 0.55,
  // Default for unknown maps
  'default': 0.52,
}

/**
 * Compute CS2 map win probability for teamA given current round score.
 *
 * Uses recursive binomial calculation:
 *   P(teamA wins from scoreA:scoreB) =
 *     p_round * P(teamA wins from scoreA+1:scoreB) +
 *     (1-p_round) * P(teamA wins from scoreA:scoreB+1)
 *
 * With side-switch at round 12 and overtime handling.
 */
export function cs2WinProbability(
  scoreA: number,
  scoreB: number,
  teamASide: 'CT' | 'T' | 'unknown',
  mapName: string = 'default',
  /** Optional Elo-based prior adjustment (1.0 = teams are equal) */
  strengthRatio: number = 1.0,
  opts?: {
    economy?: Cs2LiveEconomy | null
    liveRound?: Cs2LiveRoundState | null
  },
): number {
  return cs2MapWinProb(scoreA, scoreB, teamASide, mapName, strengthRatio, opts)
}

/**
 * Compute series (best-of) win probability given map scores.
 *
 * Uses independent map wins assumption with equal single-map probability.
 */
export function seriesWinProbability(
  mapScoreA: number,
  mapScoreB: number,
  bestOf: number,
  /** Win probability for a single undecided map */
  singleMapProb: number = 0.5,
): number {
  const mapsToWin = Math.ceil(bestOf / 2)

  if (mapScoreA >= mapsToWin) return 1.0
  if (mapScoreB >= mapsToWin) return 0.0

  // Remaining maps needed
  const needA = mapsToWin - mapScoreA
  const needB = mapsToWin - mapScoreB
  const totalRemaining = needA + needB - 1

  // Probability that A wins at least needA out of totalRemaining maps
  let prob = 0
  for (let wins = needA; wins <= totalRemaining; wins++) {
    prob += binomialPmf(totalRemaining, wins, singleMapProb)
  }

  return prob
}

function binomialPmf(n: number, k: number, p: number): number {
  return binomialCoeff(n, k) * Math.pow(p, k) * Math.pow(1 - p, n - k)
}

function binomialCoeff(n: number, k: number): number {
  if (k > n) return 0
  if (k === 0 || k === n) return 1
  let result = 1
  for (let i = 0; i < k; i++) {
    result = result * (n - i) / (i + 1)
  }
  return result
}

/** Historical Defense-side win rates per Valorant map (pro VCT data). */
const VALORANT_DEF_WIN_RATE: Record<string, number> = {
  'ascent': 0.54,
  'split': 0.55,
  'bind': 0.52,
  'haven': 0.51,
  'icebox': 0.51,
  'breeze': 0.52,
  'fracture': 0.49,
  'pearl': 0.50,
  'lotus': 0.48,
  'sunset': 0.52,
  'abyss': 0.51,
  'corrode': 0.52,
  'default': 0.52,
}

/**
 * Compute Valorant MR12 map win probability for teamA given current round score.
 *
 * Valorant MR12 rules:
 *   - 12 rounds per half, sides switch at round 12
 *   - First to 13 rounds wins
 *   - At 12-12, overtime alternates Attack/Defense every single round and
 *     requires a 2-round lead (win-by-2). Closed-form steady-state OT probability
 *     from 12-12 (deuce) is p_win2 / (p_win2 + p_lose2) where a pair of
 *     Att+Def rounds has win2 = p_def * p_atk and lose2 = (1 - p_def)*(1 - p_atk).
 */
export function valorantWinProbability(
  scoreA: number,
  scoreB: number,
  teamASide: 'CT' | 'T' | 'unknown' = 'unknown',
  mapName: string = 'default',
  strengthRatio: number = 1.0,
  opts?: {
    economy?: Cs2LiveEconomy | null
    liveRound?: Cs2LiveRoundState | null
  },
): number {
  return valorantMapWinProb(scoreA, scoreB, teamASide, mapName, strengthRatio, opts)
}

/**
 * MOBA (LoL / Dota 2) single-game win probability from live gold lead and elapsed time.
 *
 * Early gold leads (e.g. +2k at 10m) are informative (~63%), whereas +6k at 25m
 * is ~88% and +10k at 30m is ~96%. Uses a time-scaled logistic curve.
 */
export function mobaWinProbability(
  game: 'lol' | 'dota2',
  goldLeadTeamA: number,
  gameTimeSec: number = 1200,
): number {
  const mins = Math.max(5, gameTimeSec / 60)
  // Scale factor: gold swings mean slightly more in LoL (snowball) than Dota 2 (buybacks)
  const baseScale = game === 'lol' ? 3200 : 4200
  const effectiveScale = baseScale * Math.sqrt(Math.max(10, mins) / 25)
  const z = goldLeadTeamA / effectiveScale
  const p = 1 / (1 + Math.exp(-2.2 * z))
  return Math.max(0.01, Math.min(0.99, p))
}

/**
 * Combined: given map score + round score (or gold lead), compute overall match win probability.
 */
export function esportsMatchWinProb(match: LiveMatch): number {
  let currentMapProb: number | null = null

  if (match.game === 'cs2') {
    currentMapProb = cs2WinProbability(
      match.roundScore[0],
      match.roundScore[1],
      match.teamASide,
      match.currentMap,
      1.0,
      { economy: match.economy, liveRound: match.liveRound },
    )
  } else if (match.game === 'valorant') {
    currentMapProb = valorantWinProbability(
      match.roundScore[0],
      match.roundScore[1],
      match.teamASide,
      match.currentMap,
      1.0,
      { economy: match.economy, liveRound: match.liveRound },
    )
  } else if ((match.game === 'lol' || match.game === 'dota2') && (match.goldLead != null || match.mobaObjectives != null)) {
    currentMapProb = match.mobaObjectives
      ? computeMobaCausalWinProb(match.game, {
          ...match.mobaObjectives,
          goldLead: match.goldLead ?? match.mobaObjectives.goldLead,
          gameTimeSec: match.gameTimeSec ?? match.mobaObjectives.gameTimeSec,
        })
      : mobaWinProbability(match.game, match.goldLead ?? 0, match.gameTimeSec ?? 1200)
  }

  if (currentMapProb == null) {
    return seriesWinProbability(match.mapScore[0], match.mapScore[1], match.bestOf)
  }

  if (match.bestOf === 1) {
    return currentMapProb
  }

  // For Bo3/Bo5: probability of winning series =
  //   P(win this map) * P(win series from mapScore+1:mapScore) +
  //   P(lose this map) * P(win series from mapScore:mapScore+1)
  const winThisMap = currentMapProb
  const loseThisMap = 1 - currentMapProb

  const probIfWinMap = seriesWinProbability(match.mapScore[0] + 1, match.mapScore[1], match.bestOf)
  const probIfLoseMap = seriesWinProbability(match.mapScore[0], match.mapScore[1] + 1, match.bestOf)

  return winThisMap * probIfWinMap + loseThisMap * probIfLoseMap
}

// ---------------------------------------------------------------------------
// Multi-Source FREE Data Fetchers & Smart Quota Protection
// ---------------------------------------------------------------------------
// Priority order:
//   1. BO3.gg       — FREE unlimited Pro CS2 & Valorant live matches + sharp odds
//   2. LoL Esports  — FREE unlimited Pro LoL live matches + official streams
//   3. OpenDota     — FREE (50K/mo) live Dota 2 (stale >3m filtered out!)
//   4. Twitch GQL   — FREE unlimited live stream discovery (~2-4s low latency)
//   5. Kick API     — FREE unlimited live stream playback (~2-4s AWS IVS)
//   6. Cito API     — Optional CS2 round-level state (500/mo STRICTLY GUARDED)

// ---------------------------------------------------------------------------
// In-Memory Cache — prevents burning API quota on same data
// ---------------------------------------------------------------------------

interface CacheEntry<T> {
  data: T
  fetchedAt: number
  ttlMs: number
}

const cache = new Map<string, CacheEntry<unknown>>()

function getCached<T>(key: string): T | null {
  const entry = cache.get(key) as CacheEntry<T> | undefined
  if (!entry) return null
  if (Date.now() - entry.fetchedAt > entry.ttlMs) {
    cache.delete(key)
    return null
  }
  return entry.data
}

function setCache<T>(key: string, data: T, ttlMs: number): void {
  cache.set(key, { data, fetchedAt: Date.now(), ttlMs })
}

// Persistent Cito API quota counter (survives Next.js dev hot-reloads)
const CITO_MONTHLY_LIMIT = 500
const CITO_DAILY_BUDGET = 16 // 500 / 30 days
const CITO_CACHE_TTL = 5 * 60_000     // 5 min cache for /cs2/live
const CITO_STATE_CACHE_TTL = 2 * 60_000 // 2 min cache for /state
const BO3_CACHE_TTL = 2_500            // 2.5 sec cache (free unlimited, keeps live odds/maps fresh)
const LOL_CACHE_TTL = 5_000            // 5 sec cache (free unlimited)
const OPENDOTA_CACHE_TTL = 15_000      // 15 sec cache
const TWITCH_CACHE_TTL = 60_000        // 60 sec cache for stream directory

interface CitoQuotaState {
  monthKey: string
  dayKey: string
  monthlyCalls: number
  dailyCalls: number
  lastCallAt: number
}

const QUOTA_FILE = path.join(process.cwd(), '.next', 'cito-quota.json')

function currentKeys() {
  const now = new Date()
  const monthKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`
  const dayKey = `${monthKey}-${String(now.getUTCDate()).padStart(2, '0')}`
  return { monthKey, dayKey }
}

let citoQuota: CitoQuotaState = loadCitoQuota()

function loadCitoQuota(): CitoQuotaState {
  const { monthKey, dayKey } = currentKeys()
  try {
    if (fs.existsSync(QUOTA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(QUOTA_FILE, 'utf8')) as CitoQuotaState
      return {
        monthKey,
        dayKey,
        monthlyCalls: parsed.monthKey === monthKey ? (parsed.monthlyCalls || 0) : 0,
        dailyCalls: parsed.dayKey === dayKey ? (parsed.dailyCalls || 0) : 0,
        lastCallAt: parsed.lastCallAt || 0,
      }
    }
  } catch { /* ignore */ }
  return { monthKey, dayKey, monthlyCalls: 0, dailyCalls: 0, lastCallAt: 0 }
}

function recordCitoCall(): void {
  const { monthKey, dayKey } = currentKeys()
  if (citoQuota.monthKey !== monthKey) citoQuota.monthlyCalls = 0
  if (citoQuota.dayKey !== dayKey) citoQuota.dailyCalls = 0
  citoQuota.monthKey = monthKey
  citoQuota.dayKey = dayKey
  citoQuota.monthlyCalls++
  citoQuota.dailyCalls++
  citoQuota.lastCallAt = Date.now()
  try {
    fs.mkdirSync(path.dirname(QUOTA_FILE), { recursive: true })
    fs.writeFileSync(QUOTA_FILE, JSON.stringify(citoQuota))
  } catch { /* ignore */ }
}

function canCallCito(): boolean {
  if (!CONFIG.citoApiKey) return false
  const { monthKey, dayKey } = currentKeys()
  if (citoQuota.monthKey !== monthKey) citoQuota.monthlyCalls = 0
  if (citoQuota.dayKey !== dayKey) citoQuota.dailyCalls = 0
  return citoQuota.dailyCalls < CITO_DAILY_BUDGET && citoQuota.monthlyCalls < CITO_MONTHLY_LIMIT
}

export function getCitoUsage() {
  const { monthKey, dayKey } = currentKeys()
  const monthly = citoQuota.monthKey === monthKey ? citoQuota.monthlyCalls : 0
  const daily = citoQuota.dayKey === dayKey ? citoQuota.dailyCalls : 0
  return {
    configured: Boolean(CONFIG.citoApiKey),
    calls: daily,
    dailyCalls: daily,
    monthlyCalls: monthly,
    dailyBudget: CITO_DAILY_BUDGET,
    monthlyLimit: CITO_MONTHLY_LIMIT,
    lastCallAt: citoQuota.lastCallAt || null,
  }
}

// ---------------------------------------------------------------------------
// Live Stream Auto-Discovery (Twitch GQL + Kick API — 100% FREE, ~2-4s)
// ---------------------------------------------------------------------------

interface LiveDirectoryStream {
  game: EsportsGame
  channel: string
  displayName: string
  title: string
  viewers: number
  platform: 'twitch' | 'kick'
  playbackUrl?: string
}

/**
 * Fetch live Twitch channels right now across CS2, Dota 2, Valorant, LoL.
 * Cached 60s, completely free (uses Twitch web Client-ID).
 */
export async function fetchLiveTwitchStreams(): Promise<LiveDirectoryStream[]> {
  const cached = getCached<LiveDirectoryStream[]>('twitch_live_dir')
  if (cached) return cached

  const gameMap: Array<{ twitchName: string; game: EsportsGame }> = [
    { twitchName: 'Counter-Strike', game: 'cs2' },
    { twitchName: 'Dota 2', game: 'dota2' },
    { twitchName: 'VALORANT', game: 'valorant' },
    { twitchName: 'League of Legends', game: 'lol' },
  ]

  const all: LiveDirectoryStream[] = []

  await Promise.allSettled(
    gameMap.map(async ({ twitchName, game }) => {
      try {
        const query = `query {
          game(name: "${twitchName}") {
            streams(first: 10) {
              edges {
                node {
                  title
                  viewersCount
                  broadcaster { login displayName }
                }
              }
            }
          }
        }`
        const resp = await axios.post(
          CONFIG.twitchGqlUrl,
          { query },
          {
            headers: {
              'Client-ID': CONFIG.twitchClientId,
              'Content-Type': 'application/json',
            },
            timeout: 6_000,
          },
        )
        const edges = resp.data?.data?.game?.streams?.edges ?? []
        for (const ed of edges) {
          const n = ed?.node
          if (!n?.broadcaster?.login) continue
          all.push({
            game,
            channel: String(n.broadcaster.login).toLowerCase(),
            displayName: String(n.broadcaster.displayName || n.broadcaster.login),
            title: String(n.title || ''),
            viewers: Number(n.viewersCount || 0),
            platform: 'twitch',
          })
        }
      } catch {
        // Skip failed game lookup
      }
    }),
  )

  setCache('twitch_live_dir', all, TWITCH_CACHE_TTL)
  return all
}

/**
 * Check if a Kick channel is live (Kick uses AWS IVS ~2-4s latency, zero pre-roll ads).
 */
async function fetchKickChannel(channel: string): Promise<LiveDirectoryStream | null> {
  const cacheKey = `kick_${channel}`
  const cached = getCached<LiveDirectoryStream | null>(cacheKey)
  if (cached !== null) return cached

  try {
    const resp = await axios.get(`https://kick.com/api/v2/channels/${encodeURIComponent(channel)}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      timeout: 5_000,
    })
    const ls = resp.data?.livestream
    if (!ls || !ls.is_live) return null
    const item: LiveDirectoryStream = {
      game: 'cs2',
      channel: channel.toLowerCase(),
      displayName: channel,
      title: String(ls.session_title || ''),
      viewers: Number(ls.viewer_count || 0),
      platform: 'kick',
      playbackUrl: resp.data?.playback_url ? String(resp.data.playback_url) : undefined,
    }
    setCache(cacheKey, item, TWITCH_CACHE_TTL)
    return item
  } catch {
    return null
  }
}

/**
 * Check if an official YouTube esports channel is live (`youtube.com/@handle/live`).
 * Resolves exact `videoId` so it can embed in `youtube-nocookie.com/embed/...` (60s cached).
 */
async function fetchLiveYouTubeHandle(handle: string, labelPrefix: string): Promise<StreamSource | null> {
  const cacheKey = `yt_live_${handle}`
  const cached = getCached<StreamSource | null>(cacheKey)
  if (cached !== null) return cached

  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 3_500)
    const resp = await fetch(`https://www.youtube.com/@${encodeURIComponent(handle)}/live`, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' },
    })
    clearTimeout(timer)
    if (!resp.ok) {
      setCache(cacheKey, null, TWITCH_CACHE_TTL)
      return null
    }
    const html = await resp.text()
    const isLive = html.includes('"isLive":true')
    const vid = html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([^"]+)">/)?.[1]
    if (!isLive || !vid) {
      setCache(cacheKey, null, TWITCH_CACHE_TTL)
      return null
    }
    const source: StreamSource = {
      platform: 'youtube',
      url: `https://www.youtube.com/watch?v=${vid}`,
      embedUrl: `https://www.youtube-nocookie.com/embed/${vid}?autoplay=1&mute=1&rel=0`,
      language: 'en',
      latencyMs: 2800,
      label: `${labelPrefix} (YouTube Live · No Twitch Ads)`,
    }
    setCache(cacheKey, source, TWITCH_CACHE_TTL)
    return source
  } catch {
    return null
  }
}

function buildMatchTokens(teamA: string, teamB: string, tournament: string): string[] {
  const stop = new Set(['team', 'esports', 'gaming', 'club', 'stage', 'round', 'playoffs', 'major', 'bo3', 'bo5', 'winner', 'map'])
  const raw = `${teamA} ${teamB} ${tournament}`
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 2 && !stop.has(w))
  return Array.from(new Set(raw))
}

/**
 * Build live embed URLs for a match or Polymarket event title.
 * Combines live Twitch directory matching + Kick channels + curated fallbacks,
 * sorted fastest latency first (Twitch/Kick ~2-4s > YouTube ~2-5s+).
 */
export async function findLiveStreamsForMatch(
  teamA: string,
  teamB: string,
  game: EsportsGame,
  tournament: string,
  existingStreamUrl?: string | null,
  hostname = 'localhost',
): Promise<StreamSource[]> {
  const streams: StreamSource[] = []

  if (existingStreamUrl) {
    const parsed = parseStreamUrl(existingStreamUrl, hostname)
    if (parsed) streams.push(parsed)
  }

  const twitchDir = await fetchLiveTwitchStreams()
  const tokensA = buildMatchTokens(teamA, '', '')
  const tokensB = buildMatchTokens('', teamB, '')
  const tourneyLower = tournament.toLowerCase()

  // Score each live Twitch stream by how strongly its title matches teamA / teamB / tournament
  const scored = twitchDir
    .filter(s => game === 'other' || s.game === game)
    .map(s => {
      const t = s.title.toLowerCase()
      let score = 0
      const hitA = tokensA.some(tok => t.includes(tok))
      const hitB = tokensB.some(tok => t.includes(tok))
      if (hitA && hitB) score += 100
      else if (hitA || hitB) score += 35
      if (tourneyLower && tourneyLower.split(/\s+/).some(w => w.length >= 3 && t.includes(w))) score += 20
      // Official tournament broadcaster bonus
      if (['pgl', 'pgl_cs2', 'esl_cs', 'esl_csgo', 'blastpremier', 'blasttv', 'valorant', 'dota2ti', 'riotgames'].includes(s.channel)) {
        score += 15
      }
      return { s, score }
    })
    .filter(x => x.score >= 30)
    .sort((a, b) => b.score - a.score || b.s.viewers - a.s.viewers)

  for (const { s } of scored.slice(0, 4)) {
    const url = `https://twitch.tv/${s.channel}`
    if (streams.some(x => x.url.toLowerCase() === url)) continue
    streams.push({
      platform: 'twitch',
      channel: s.channel,
      url,
      embedUrl: `https://player.twitch.tv/?channel=${s.channel}&parent=${hostname}&muted=true`,
      language: 'en',
      latencyMs: 2500,
      viewers: s.viewers,
      title: s.title,
      label: `${s.displayName} (Twitch ~2-4s · ${s.viewers.toLocaleString()} viewers)`,
    })
  }

  // Check ad-free Kick & YouTube official tournament channels in parallel (60s cached)
  const combinedHint = `${tourneyLower} ${teamA} ${teamB}`.toLowerCase()
  const kickCandidates: Array<{ ch: string; label: string; kws: string[] }> = [
    { ch: 'pgl', label: 'PGL', kws: ['pgl', 'major', 'singapore', 'wallachia'] },
    { ch: 'esl_cs', label: 'ESL CS', kws: ['esl', 'iem', 'katowice', 'cologne'] },
    { ch: 'blast', label: 'BLAST', kws: ['blast'] },
    { ch: 'valorant', label: 'VALORANT', kws: ['vct', 'valorant', 'kickoff', 'masters'] },
  ]
  const ytCandidates: Array<{ handle: string; label: string; kws: string[] }> = [
    { handle: 'PGL', label: 'PGL', kws: ['pgl', 'major', 'singapore', 'wallachia'] },
    { handle: 'ESLCS', label: 'ESL CS', kws: ['esl', 'iem', 'katowice', 'cologne'] },
    { handle: 'BLASTPremier', label: 'BLAST', kws: ['blast'] },
    { handle: 'valorant', label: 'VALORANT', kws: ['vct', 'valorant', 'kickoff', 'masters'] },
    { handle: 'lolesports', label: 'LoL Esports', kws: ['lck', 'lec', 'lcs', 'lpl', 'worlds', 'msi'] },
  ]

  const matchedKick = kickCandidates.filter(c => c.kws.some(k => combinedHint.includes(k)))
  const matchedYt = ytCandidates.filter(c => c.kws.some(k => combinedHint.includes(k)))

  await Promise.all([
    ...matchedKick.map(async (c) => {
      const k = await fetchKickChannel(c.ch)
      if (!k) return
      const url = `https://kick.com/${k.channel}`
      if (streams.some(x => x.url.toLowerCase() === url)) return
      streams.push({
        platform: 'kick',
        channel: k.channel,
        url,
        embedUrl: `https://player.kick.com/${k.channel}`,
        playbackUrl: k.playbackUrl,
        language: 'en',
        latencyMs: 2200,
        viewers: k.viewers,
        title: k.title,
        label: `${c.label} (Kick Ad-Free · ${k.viewers.toLocaleString()} viewers)`,
      })
    }),
    ...matchedYt.map(async (c) => {
      const yt = await fetchLiveYouTubeHandle(c.handle, c.label)
      if (!yt) return
      if (streams.some(x => x.url.toLowerCase() === yt.url.toLowerCase())) return
      streams.push(yt)
    }),
  ])

  // Fallback curated channels if Twitch GQL found no direct title match
  if (streams.length === 0) {
    const fallbacks = findStreamsForMatch(teamA, teamB, game, tournament, existingStreamUrl, hostname)
    streams.push(...fallbacks)
  } else {
    // Also include direct YouTube live search option at bottom
    const searchQuery = encodeURIComponent(`${teamA} ${teamB} ${game} live`.trim())
    streams.push({
      platform: 'youtube',
      url: `https://www.youtube.com/results?search_query=${searchQuery}&sp=EgJAAQ%253D%253D`,
      embedUrl: '',
      language: 'en',
      latencyMs: 5000,
      label: `YouTube Live Search (~2-5s Ultra-Low)`,
    })
  }

  // Prioritize ad-free Kick -> YouTube embed -> Twitch -> search links
  const platformRank = (s: StreamSource) =>
    s.platform === 'kick' ? 0
      : s.platform === 'youtube' && s.embedUrl ? 1
      : s.platform === 'twitch' ? 2
      : 3
  streams.sort((a, b) => platformRank(a) - platformRank(b) || a.latencyMs - b.latencyMs || (b.viewers ?? 0) - (a.viewers ?? 0))
  return streams
}

/**
 * Synchronous fallback stream builder (known tournament channels).
 */
export function findStreamsForMatch(
  teamA: string,
  teamB: string,
  game: EsportsGame,
  tournament: string,
  existingStreamUrl?: string | null,
  hostname = 'localhost',
): StreamSource[] {
  const streams: StreamSource[] = []

  if (existingStreamUrl) {
    const parsed = parseStreamUrl(existingStreamUrl, hostname)
    if (parsed) streams.push(parsed)
  }

  const tourneyLower = tournament.toLowerCase()
  const gameLower = game.toLowerCase()

  const cs2Channels: Array<{ channel: string; label: string; keywords: string[] }> = [
    { channel: 'pgl', label: 'PGL Main', keywords: ['pgl', 'major', 'singapore'] },
    { channel: 'pgl_cs2', label: 'PGL Stream B', keywords: ['pgl', 'major', 'singapore'] },
    { channel: 'esl_cs', label: 'ESL CS2', keywords: ['esl', 'iem', 'katowice', 'cologne'] },
    { channel: 'blastpremier', label: 'BLAST Premier', keywords: ['blast'] },
    { channel: 'cctseries', label: 'CCT', keywords: ['cct'] },
  ]
  const dota2Channels: Array<{ channel: string; label: string; keywords: string[] }> = [
    { channel: 'blastdota', label: 'BLAST Slam Dota', keywords: ['blast', 'slam'] },
    { channel: 'pgl_dota2', label: 'PGL Dota 2', keywords: ['pgl', 'wallachia'] },
    { channel: 'dota2ti', label: 'The International', keywords: ['international', 'ti '] },
    { channel: 'esl_dota2', label: 'ESL Dota 2', keywords: ['esl', 'dreamleague'] },
  ]
  const valChannels: Array<{ channel: string; label: string; keywords: string[] }> = [
    { channel: 'valorant', label: 'VALORANT Official', keywords: ['vct', 'champions', 'kickoff'] },
  ]
  const lolChannels: Array<{ channel: string; label: string; keywords: string[] }> = [
    { channel: 'riotgames', label: 'LoL Esports', keywords: ['worlds', 'lec', 'lcs', 'lck', 'lpl', 'msi'] },
  ]

  const channelList =
    gameLower === 'cs2' ? cs2Channels
    : gameLower === 'dota2' ? dota2Channels
    : gameLower === 'valorant' ? valChannels
    : gameLower === 'lol' ? lolChannels
    : []

  for (const ch of channelList) {
    if (ch.keywords.some(kw => tourneyLower.includes(kw))) {
      if (!streams.some(s => s.platform === 'twitch' && s.url.includes(ch.channel))) {
        streams.push({
          platform: 'twitch',
          channel: ch.channel,
          url: `https://twitch.tv/${ch.channel}`,
          embedUrl: `https://player.twitch.tv/?channel=${ch.channel}&parent=${hostname}&muted=true`,
          language: 'en',
          latencyMs: 3000,
          label: `${ch.label} (Twitch ~2-4s)`,
        })
      }
    }
  }

  const searchQuery = encodeURIComponent(`${teamA} ${teamB} ${game} live`.trim())
  streams.push({
    platform: 'youtube',
    url: `https://www.youtube.com/results?search_query=${searchQuery}&sp=EgJAAQ%253D%253D`,
    embedUrl: '',
    language: 'en',
    latencyMs: 5000,
    label: `YouTube Live Search (~2-5s)`,
  })

  streams.sort((a, b) => a.latencyMs - b.latencyMs)
  return streams
}

function parseStreamUrl(url: string, hostname: string): StreamSource | null {
  const twitchMatch = url.match(/twitch\.tv\/(\w+)/i)
  if (twitchMatch) {
    return {
      platform: 'twitch',
      channel: twitchMatch[1],
      url,
      embedUrl: `https://player.twitch.tv/?channel=${twitchMatch[1]}&parent=${hostname}&muted=true`,
      language: 'en',
      latencyMs: 2500,
      label: `${twitchMatch[1]} (Twitch ~2-4s)`,
    }
  }

  const ytMatch = url.match(/(?:youtube\.com\/(?:watch\?v=|live\/)|youtu\.be\/)([\w-]+)/)
  if (ytMatch) {
    return {
      platform: 'youtube',
      url,
      embedUrl: `https://www.youtube.com/embed/${ytMatch[1]}?autoplay=1&mute=1`,
      language: 'en',
      latencyMs: 4000,
      label: `YouTube Live (~2-10s)`,
    }
  }

  const kickMatch = url.match(/kick\.com\/(\w+)/i)
  if (kickMatch) {
    return {
      platform: 'kick',
      channel: kickMatch[1],
      url,
      embedUrl: `https://player.kick.com/${kickMatch[1]}`,
      language: 'en',
      latencyMs: 2500,
      label: `${kickMatch[1]} (Kick ~2-4s)`,
    }
  }

  return null
}

function mapGameSlug(slug: string): EsportsGame {
  const s = slug.toLowerCase().replace(/[\s_-]/g, '')
  if (['cs2', 'csgo', 'counterstrike', 'counterstrike2'].includes(s)) return 'cs2'
  if (['dota2', 'dota'].includes(s)) return 'dota2'
  if (['leagueoflegends', 'lol'].includes(s)) return 'lol'
  if (s === 'valorant') return 'valorant'
  return 'other'
}

export interface FetchMatchesOptions {
  forceRefresh?: boolean
  /** Include non-pro Dota 2 high-MMR pub matches (default false — only real pro/tournament games) */
  includePubs?: boolean
  /** Explicitly spend Cito quota (default false — never burned on routine polling) */
  useCito?: boolean
  /** Hostname for Twitch iframe parent parameter */
  hostname?: string
}

/**
 * Fetch ALL running matches from free zero-quota sources (BO3.gg, LoL Esports, OpenDota Pro),
 * deduplicated and enriched with live Twitch/Kick streams.
 *
 * Cito API (500 req/month) is ONLY called when `useCito: true`!
 */
export async function fetchRunningMatches(opts: FetchMatchesOptions | boolean = false): Promise<LiveMatch[]> {
  const options: FetchMatchesOptions =
    typeof opts === 'boolean' ? { forceRefresh: opts } : opts

  const includePubs = Boolean(options.includePubs)
  const useCito = Boolean(options.useCito)
  const hostname = options.hostname || 'localhost'
  const cacheKey = `all_matches_pubs=${includePubs ? 1 : 0}`

  if (!options.forceRefresh && !useCito) {
    const cached = getCached<LiveMatch[]>(cacheKey)
    if (cached) {
      return cached
    }
  }

  const fetchers: Array<Promise<LiveMatch[]>> = [
    fetchFromBo3Gg(),
    fetchFromLolEsports(),
    fetchFromOpenDota(includePubs),
  ]

  if (useCito) {
    fetchers.push(fetchFromCitoApi())
  }

  const results = await Promise.allSettled(fetchers)

  const all: LiveMatch[] = []
  for (const r of results) {
    if (r.status === 'fulfilled') all.push(...r.value)
  }

  // Prefer higher-priority pro sources first when deduplicating
  const priority: Record<string, number> = { cito: 1, bo3: 2, lolesports: 3, opendota: 4 }
  all.sort((a, b) => (priority[a.source] ?? 9) - (priority[b.source] ?? 9))

  const seen = new Set<string>()
  const deduped: LiveMatch[] = []
  for (const m of all) {
    const key = [m.game, ...[m.teamA, m.teamB].sort()].join('|').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(m)
  }

  // Enrich pro matches with live Twitch/Kick streams (uses 60s cached directory -> 0 quota cost)
  await Promise.all(
    deduped.map(async m => {
      const streams = await findLiveStreamsForMatch(
        m.teamA,
        m.teamB,
        m.game,
        m.tournament,
        m.streamUrl,
        hostname,
      )
      m.streams = streams
      if (!m.streamUrl && streams.length > 0 && streams[0].url) {
        m.streamUrl = streams[0].url
      }
    }),
  )

  console.log(`[esports] Fetched ${deduped.length} live matches (${deduped.filter(m => m.isPro !== false).length} pro)`)
  setCache(cacheKey, deduped, 2_500)

  return deduped
}

// ---------------------------------------------------------------------------
// Source 1: BO3.gg — FREE Unlimited Pro CS2 & Valorant Live + Sharp Odds
// ---------------------------------------------------------------------------

interface Bo3V2Match {
  id: number
  slug: string
  status: string
  parsed_status?: string
  bo_type?: number
  discipline_id: number
  start_date?: string
  team1_id?: number
  team2_id?: number
  team1?: { name?: string; slug?: string }
  team2?: { name?: string; slug?: string }
  team1_score?: number | null
  team2_score?: number | null
  bet_updates?: {
    team_1?: { name?: string; coeff?: number; team_id?: number; active?: boolean }
    team_2?: { name?: string; coeff?: number; team_id?: number; active?: boolean }
  }
  ai_predictions?: {
    prediction_team1_score?: number
    prediction_team2_score?: number
  }
  games?: Array<{
    number?: number
    status?: string
    map_name?: string
    winner_team_id?: number | null
  }>
  vlr_games?: Array<{
    game_number?: number
    status?: string
    vlr_map?: { name?: string; maps?: { name?: string } }
  }>
  tournament_id?: number
}

interface Bo3V2Response {
  data?: Bo3V2Match[]
  included?: {
    teams?: Record<string, { name?: string; slug?: string }>
    tournaments?: Record<string, { name?: string; slug?: string }>
  }
}

async function fetchFromBo3Gg(): Promise<LiveMatch[]> {
  const cached = getCached<LiveMatch[]>('bo3_matches')
  if (cached) return cached

  const disciplines: Array<{ id: number; game: EsportsGame }> = [
    { id: 1, game: 'cs2' },
    { id: 2, game: 'valorant' },
  ]

  const liveMatches: LiveMatch[] = []
  const now = Date.now()

  await Promise.allSettled(
    disciplines.map(async ({ id, game }) => {
      try {
        const resp = await axios.get<Bo3V2Response>(
          `${CONFIG.bo3BaseUrl}/v2/matches/live`,
          {
            params: {
              'filter[discipline_id][eq]': id,
              with: 'teams,games,tournaments,bet_updates',
            },
            headers: { 'User-Agent': 'Mozilla/5.0' },
            timeout: 8_000,
          },
        )
        const list = resp.data?.data ?? []
        const teamsMap = resp.data?.included?.teams ?? {}
        const tourneysMap = resp.data?.included?.tournaments ?? {}

        for (const m of list) {
          const team1Obj = m.team1 ?? (m.team1_id ? teamsMap[String(m.team1_id)] : undefined)
          const team2Obj = m.team2 ?? (m.team2_id ? teamsMap[String(m.team2_id)] : undefined)
          const teamA = m.bet_updates?.team_1?.name || team1Obj?.name || 'Team 1'
          const teamB = m.bet_updates?.team_2?.name || team2Obj?.name || 'Team 2'

          // Resolve tournament name from included map or slug
          let tournament = ''
          if (m.tournament_id && tourneysMap[String(m.tournament_id)]?.name) {
            tournament = tourneysMap[String(m.tournament_id)].name || ''
          } else {
            const firstTourney = Object.values(tourneysMap)[0]
            if (firstTourney?.name) tournament = firstTourney.name
          }

          // Current map
          let currentMap = 'unknown'
          let currentMapNumber = 1
          if (game === 'cs2' && Array.isArray(m.games)) {
            const cur = m.games.find(g => g.status === 'current') ?? m.games.find(g => g.map_name)
            if (cur) {
              currentMap = (cur.map_name || 'unknown').replace(/^de_/, '')
              currentMapNumber = cur.number || 1
            }
          } else if (game === 'valorant' && Array.isArray(m.vlr_games)) {
            const cur = m.vlr_games.find(g => g.status === 'current') ?? m.vlr_games[0]
            if (cur) {
              currentMap = cur.vlr_map?.maps?.name || cur.vlr_map?.name || 'unknown'
              currentMapNumber = cur.game_number || 1
            }
          }

          const mapScoreA = Number(m.team1_score ?? 0)
          const mapScoreB = Number(m.team2_score ?? 0)

          // Vig-free sportsbook implied probability from live Thunderpick odds
          let sportsbookProbTeamA: number | null = null
          const c1 = m.bet_updates?.team_1?.coeff
          const c2 = m.bet_updates?.team_2?.coeff
          if (c1 && c2 && c1 > 1 && c2 > 1) {
            const imp1 = 1 / c1
            const imp2 = 1 / c2
            sportsbookProbTeamA = imp1 / (imp1 + imp2)
          }

          // Pull map game details for CS2 & Valorant to get current round scores and side when available
          let roundScore: [number, number] = [0, 0]
          let teamASide: 'CT' | 'T' | 'unknown' = 'unknown'
          if (game === 'cs2' || game === 'valorant') {
            try {
              const gResp = await axios.get(
                `${CONFIG.bo3BaseUrl}/v1/games`,
                {
                  params: { 'filter[games.match_id][eq]': m.id },
                  headers: { 'User-Agent': 'Mozilla/5.0' },
                  timeout: 4_000,
                },
              )
              const gameRows = (gResp.data?.results ?? []) as Array<{
                number?: number
                winner_clan_score?: number | null
                loser_clan_score?: number | null
                winner_clan_name?: string | null
                team1_score?: number | null
                team2_score?: number | null
                team1_side?: string | null
                team2_side?: string | null
                map_name?: string | null
              }>
              const activeRow = gameRows.find(r => r.number === currentMapNumber) ?? gameRows[gameRows.length - 1]
              if (activeRow) {
                if (activeRow.team1_score != null && activeRow.team2_score != null) {
                  roundScore = [activeRow.team1_score, activeRow.team2_score]
                } else if (activeRow.winner_clan_score != null && activeRow.loser_clan_score != null) {
                  const winIsA = teamNameMatch(teamA, activeRow.winner_clan_name || '')
                  roundScore = winIsA
                    ? [activeRow.winner_clan_score, activeRow.loser_clan_score]
                    : [activeRow.loser_clan_score, activeRow.winner_clan_score]
                }
                const s1 = String(activeRow.team1_side ?? '').toLowerCase()
                if (s1 === 'ct' || s1 === 'def' || s1 === 'defense' || s1 === 'defender') teamASide = 'CT'
                else if (s1 === 't' || s1 === 'atk' || s1 === 'attack' || s1 === 'attacker') teamASide = 'T'
              }
            } catch { /* optional */ }
          }

          const match: LiveMatch = {
            matchId: `bo3_${m.id}`,
            source: 'bo3',
            sourceLabel: 'BO3.gg (Free)',
            isPro: true,
            game,
            tournament: tournament || `${game.toUpperCase()} Pro`,
            teamA,
            teamB,
            bestOf: m.bo_type || 3,
            mapScore: [mapScoreA, mapScoreB],
            currentMap,
            currentMapNumber,
            roundScore,
            currentRound: roundScore[0] + roundScore[1],
            maxRoundsPerHalf: game === 'cs2' || game === 'valorant' ? 12 : 0,
            roundsToWin: game === 'cs2' || game === 'valorant' ? 13 : 0,
            phase: m.status === 'current' ? 'live' : 'unknown',
            teamASide,
            dataTimestamp: now,
            dataAgeMs: 0,
            winProbTeamA: 0.5,
            sportsbookProbTeamA,
            streamUrl: null,
          }

          // Use series + round model blended with live sharp sportsbook odds when rounds = 0-0
          const modelProb = esportsMatchWinProb(match)
          match.winProbTeamA =
            roundScore[0] === 0 && roundScore[1] === 0 && sportsbookProbTeamA != null
              ? sportsbookProbTeamA
              : sportsbookProbTeamA != null
                ? 0.65 * modelProb + 0.35 * sportsbookProbTeamA
                : modelProb

          liveMatches.push(match)
        }
      } catch (err) {
        console.error(`[esports][bo3] discipline=${id}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }),
  )

  setCache('bo3_matches', liveMatches, BO3_CACHE_TTL)
  return liveMatches
}

// ---------------------------------------------------------------------------
// Source 2: Riot LoL Esports — FREE Unlimited Official Gateway
// ---------------------------------------------------------------------------

async function fetchFromLolEsports(): Promise<LiveMatch[]> {
  const cached = getCached<LiveMatch[]>('lol_matches')
  if (cached) return cached

  try {
    const resp = await axios.get(`${CONFIG.lolEsportsUrl}/getLive`, {
      params: { hl: 'en-US' },
      headers: { 'x-api-key': CONFIG.lolPublicKey },
      timeout: 7_000,
    })
    const events = resp.data?.data?.schedule?.events ?? []
    const now = Date.now()
    const matches: LiveMatch[] = []

    for (const ev of events) {
      const teams = ev?.match?.teams
      if (!Array.isArray(teams) || teams.length < 2) continue
      const teamA = String(teams[0]?.name || 'Team A')
      const teamB = String(teams[1]?.name || 'Team B')
      const scoreA = Number(teams[0]?.result?.gameWins ?? 0)
      const scoreB = Number(teams[1]?.result?.gameWins ?? 0)
      const bestOf = Number(ev?.match?.strategy?.count ?? 3)

      let streamUrl: string | null = null
      const twitchStream = (ev.streams || []).find((s: { provider?: string; parameter?: string }) => s.provider === 'twitch' && s.parameter)
      const ytStream = (ev.streams || []).find((s: { provider?: string; parameter?: string }) => s.provider === 'youtube' && s.parameter)
      if (twitchStream) streamUrl = `https://twitch.tv/${twitchStream.parameter}`
      else if (ytStream) streamUrl = `https://youtube.com/watch?v=${ytStream.parameter}`

      const gamesList = Array.isArray(ev?.match?.games)
        ? (ev.match.games as Array<{ id?: string; state?: string; number?: number }>)
        : []
      const activeGame = gamesList.find(g => g.state === 'inProgress') ?? gamesList[scoreA + scoreB]
      let goldLead: number | undefined
      let gameTimeSec: number | undefined
      let mobaObjectives: MobaLiveObjectives | undefined
      if (activeGame?.id) {
        try {
          const wResp = await axios.get(`https://feed.lolesports.com/livestats/v1/window/${activeGame.id}`, {
            timeout: 2_500,
          })
          const frames = wResp.data?.frames as Array<{
            rfc460Timestamp?: string
            blueTeam?: {
              totalGold?: number
              totalKills?: number
              towers?: number
              barons?: number
              inhibitors?: number
              dragons?: unknown[]
            }
            redTeam?: {
              totalGold?: number
              totalKills?: number
              towers?: number
              barons?: number
              inhibitors?: number
              dragons?: unknown[]
            }
          }> | undefined
          const lastFrame = frames && frames.length > 0 ? frames[frames.length - 1] : null
          const bt = lastFrame?.blueTeam
          const rt = lastFrame?.redTeam
          const blueGold = bt?.totalGold
          const redGold = rt?.totalGold
          if (typeof blueGold === 'number' && typeof redGold === 'number') {
            goldLead = blueGold - redGold
            const firstTs = frames?.[0]?.rfc460Timestamp ? Date.parse(frames[0].rfc460Timestamp) : 0
            const lastTs = lastFrame?.rfc460Timestamp ? Date.parse(lastFrame.rfc460Timestamp) : 0
            if (firstTs > 0 && lastTs > firstTs) {
              gameTimeSec = Math.round((lastTs - firstTs) / 1000)
            }
            const towersDiff =
              typeof bt?.towers === 'number' && typeof rt?.towers === 'number'
                ? bt.towers - rt.towers
                : undefined
            const dragonsDiff =
              Array.isArray(bt?.dragons) && Array.isArray(rt?.dragons)
                ? bt.dragons.length - rt.dragons.length
                : undefined
            const baronsDiff =
              typeof bt?.barons === 'number' && typeof rt?.barons === 'number'
                ? bt.barons - rt.barons
                : undefined
            const killsDiff =
              typeof bt?.totalKills === 'number' && typeof rt?.totalKills === 'number'
                ? bt.totalKills - rt.totalKills
                : undefined
            mobaObjectives = {
              goldLead,
              gameTimeSec,
              towersDiff,
              dragonsDiff,
              baronsDiff,
              killsDiff,
            }
          }
        } catch { /* live stats optional */ }
      }

      const match: LiveMatch = {
        matchId: `lol_${ev.id || `${teamA}_${teamB}`}`,
        source: 'lolesports',
        sourceLabel: 'LoL Esports (Free)',
        isPro: true,
        game: 'lol',
        tournament: String(ev?.league?.name || 'LoL Esports'),
        teamA,
        teamB,
        bestOf,
        mapScore: [scoreA, scoreB],
        currentMap: 'Summoner\'s Rift',
        currentMapNumber: scoreA + scoreB + 1,
        roundScore: [0, 0],
        currentRound: 0,
        maxRoundsPerHalf: 0,
        roundsToWin: 0,
        phase: 'live',
        teamASide: 'unknown',
        dataTimestamp: now,
        dataAgeMs: 0,
        winProbTeamA: 0.5,
        goldLead,
        gameTimeSec,
        mobaObjectives,
        streamUrl,
      }
      match.winProbTeamA = esportsMatchWinProb(match)
      matches.push(match)
    }

    setCache('lol_matches', matches, LOL_CACHE_TTL)
    return matches
  } catch {
    return []
  }
}

// ---------------------------------------------------------------------------
// Source 3: Cito API — CS2 deep live data (STRICTLY QUOTA GUARDED)
// ---------------------------------------------------------------------------

interface CitoLiveMatch {
  id: string
  status: string
  tournament?: { name: string }
  teams: Array<{
    name: string
    score?: number
    roundScore?: number
    side?: string
  }>
  format?: { type: string; bestOf: number }
  currentMap?: {
    name: string
    number: number
    roundScore?: [number, number]
  }
  streams?: Array<{ url: string; language?: string }>
  updatedAt?: string
}

async function fetchFromCitoApi(): Promise<LiveMatch[]> {
  if (!CONFIG.citoApiKey) return []

  const cached = getCached<LiveMatch[]>('cito_matches')
  if (cached) return cached

  if (!canCallCito()) {
    console.log(`[esports][cito] Daily/monthly budget reached (${citoQuota.dailyCalls}/${CITO_DAILY_BUDGET} today, ${citoQuota.monthlyCalls}/${CITO_MONTHLY_LIMIT} mo)`)
    return []
  }

  try {
    recordCitoCall()
    console.log(`[esports][cito] API call #${citoQuota.dailyCalls}/${CITO_DAILY_BUDGET} today (${citoQuota.monthlyCalls}/${CITO_MONTHLY_LIMIT} mo)`)

    const resp = await axios.get<CitoLiveMatch[] | { data: CitoLiveMatch[] }>(
      `${CONFIG.citoBaseUrl}/cs2/live`,
      {
        headers: { 'x-api-key': CONFIG.citoApiKey },
        timeout: 8_000,
      },
    )

    const rawData = resp.data
    const matches: CitoLiveMatch[] = Array.isArray(rawData)
      ? rawData
      : (rawData as { data: CitoLiveMatch[] })?.data ?? []

    const now = Date.now()
    const liveMatches: LiveMatch[] = []

    for (const m of matches) {
      if (!m.teams || m.teams.length < 2) continue

      const teamA = m.teams[0]?.name ?? 'Team A'
      const teamB = m.teams[1]?.name ?? 'Team B'
      const mapScoreA = m.teams[0]?.score ?? 0
      const mapScoreB = m.teams[1]?.score ?? 0

      const roundScoreA = m.currentMap?.roundScore?.[0] ?? m.teams[0]?.roundScore ?? 0
      const roundScoreB = m.currentMap?.roundScore?.[1] ?? m.teams[1]?.roundScore ?? 0

      const sideStr = m.teams[0]?.side?.toLowerCase()
      const teamASide: 'CT' | 'T' | 'unknown' =
        sideStr === 'ct' ? 'CT' : sideStr === 't' ? 'T' : 'unknown'

      const streamUrl = m.streams?.find(s => s.language === 'en')?.url ??
                        m.streams?.[0]?.url ?? null

      const match: LiveMatch = {
        matchId: `cito_${m.id}`,
        source: 'cito',
        sourceLabel: 'Cito CS2 (5m cache)',
        isPro: true,
        game: 'cs2',
        tournament: m.tournament?.name ?? '',
        teamA,
        teamB,
        bestOf: m.format?.bestOf ?? 1,
        mapScore: [mapScoreA, mapScoreB],
        currentMap: m.currentMap?.name ?? 'unknown',
        currentMapNumber: m.currentMap?.number ?? 1,
        roundScore: [roundScoreA, roundScoreB],
        currentRound: roundScoreA + roundScoreB + 1,
        maxRoundsPerHalf: 12,
        roundsToWin: 13,
        phase: m.status === 'live' || m.status === 'running' ? 'live' : 'unknown',
        teamASide,
        dataTimestamp: now,
        dataAgeMs: 0,
        winProbTeamA: 0.5,
        streamUrl,
      }

      match.winProbTeamA = esportsMatchWinProb(match)
      liveMatches.push(match)
    }

    setCache('cito_matches', liveMatches, CITO_CACHE_TTL)
    return liveMatches
  } catch (err) {
    console.error(`[esports][cito] ${err instanceof Error ? err.message : String(err)}`)
    return []
  }
}

/**
 * Fetch detailed round-level state for a Cito match (CACHED 2m + budget guarded).
 */
export async function fetchLiveRoundScore(matchId: string, allowCito = false): Promise<{
  roundScoreA: number
  roundScoreB: number
  currentRound: number
  teamASide: 'CT' | 'T' | 'unknown'
} | null> {
  if (!allowCito || !matchId.startsWith('cito_')) return null

  const cacheKey = `cito_state_${matchId}`
  const cached = getCached<{
    roundScoreA: number
    roundScoreB: number
    currentRound: number
    teamASide: 'CT' | 'T' | 'unknown'
  }>(cacheKey)
  if (cached) return cached

  if (!canCallCito()) return null

  const citoId = matchId.replace('cito_', '')

  try {
    recordCitoCall()
    const resp = await axios.get(
      `${CONFIG.citoBaseUrl}/cs2/live/${citoId}/state`,
      {
        headers: { 'x-api-key': CONFIG.citoApiKey },
        timeout: 5_000,
      },
    )

    const data = resp.data as Record<string, unknown>
    const teams = data.teams as Array<{ roundScore?: number; side?: string }> | undefined
    if (!teams || teams.length < 2) return null

    const roundScoreA = Number(teams[0]?.roundScore ?? 0)
    const roundScoreB = Number(teams[1]?.roundScore ?? 0)
    const sideStr = String(teams[0]?.side ?? '').toLowerCase()
    const side: 'CT' | 'T' | 'unknown' =
      sideStr === 'ct' ? 'CT' : sideStr === 't' ? 'T' : 'unknown'

    const res = {
      roundScoreA,
      roundScoreB,
      currentRound: roundScoreA + roundScoreB + 1,
      teamASide: side,
    }
    setCache(cacheKey, res, CITO_STATE_CACHE_TTL)
    return res
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Source 4: OpenDota — Dota 2 live games (Filters out finished/stale games!)
// ---------------------------------------------------------------------------

interface OpenDotaLiveGame {
  match_id: number
  server_steam_id: string
  lobby_type: number
  game_mode: number
  game_time: number
  average_mmr: number
  last_update_time?: number
  deactivate_time?: number
  team_name_radiant?: string
  team_name_dire?: string
  radiant_score: number
  dire_score: number
  radiant_lead?: number
  building_state?: number
  sort_score?: number
  spectators?: number
  league_id?: number
  league_name?: string
  radiant_team?: { team_name: string; team_id: number }
  dire_team?: { team_name: string; team_id: number }
}

async function fetchFromOpenDota(includePubs = false): Promise<LiveMatch[]> {
  const cacheKey = `opendota_matches_${includePubs ? 'all' : 'pro'}`
  const cached = getCached<LiveMatch[]>(cacheKey)
  if (cached) return cached

  try {
    const resp = await axios.get<OpenDotaLiveGame[]>(
      `${CONFIG.openDotaUrl}/live`,
      { timeout: 8_000 },
    )

    if (!Array.isArray(resp.data)) return []
    const nowMs = Date.now()
    const nowSec = Math.floor(nowMs / 1000)

    const liveMatches: LiveMatch[] = resp.data
      .filter(g => {
        // Reject finished / stale matches (> 180s since last update, or past deactivate_time)
        const lastUpdate = g.last_update_time ?? 0
        if (lastUpdate > 0 && nowSec - lastUpdate > 180) return false
        if (g.deactivate_time && g.deactivate_time > 0 && g.deactivate_time < nowSec - 60) return false

        const isPro = Boolean(
          (g.league_id && g.league_id > 0) ||
          g.radiant_team?.team_name ||
          g.dire_team?.team_name ||
          (g.team_name_radiant && g.team_name_dire)
        )
        if (!includePubs) return isPro
        return isPro || g.average_mmr >= 7000
      })
      .slice(0, 20)
      .map((g): LiveMatch => {
        const isPro = Boolean((g.league_id && g.league_id > 0) || g.radiant_team?.team_name || g.team_name_radiant)
        const teamA = g.radiant_team?.team_name || g.team_name_radiant || `Radiant (${Math.round(g.average_mmr)} MMR)`
        const teamB = g.dire_team?.team_name || g.team_name_dire || `Dire (${Math.round(g.average_mmr)} MMR)`

        const totalKills = g.radiant_score + g.dire_score
        const gameMinutes = Math.max(1, g.game_time / 60)
        const goldLead = g.radiant_lead ?? 0
        const killDiff = g.radiant_score - g.dire_score

        const goldFactor = goldLead / (5000 + gameMinutes * 200)
        const killFactor = killDiff / (5 + gameMinutes * 0.3)
        const logit = goldFactor * 0.6 + killFactor * 0.4
        const winProb = 1 / (1 + Math.exp(-logit * 1.5))

        const ageMs = g.last_update_time ? Math.max(0, (nowSec - g.last_update_time) * 1000) : 0

        return {
          matchId: `od_${g.match_id}`,
          source: 'opendota',
          sourceLabel: isPro ? 'OpenDota Pro' : 'OpenDota High-MMR',
          isPro,
          game: 'dota2',
          tournament: g.league_name || (isPro ? 'Dota 2 Pro Match' : `High-MMR Pub (${Math.round(g.average_mmr)} MMR)`),
          teamA,
          teamB,
          bestOf: 1,
          mapScore: [0, 0],
          currentMap: `${Math.floor(gameMinutes)}m`,
          currentMapNumber: 1,
          roundScore: [g.radiant_score, g.dire_score],
          currentRound: totalKills,
          maxRoundsPerHalf: 0,
          roundsToWin: 0,
          phase: 'live',
          teamASide: 'unknown',
          dataTimestamp: nowMs,
          dataAgeMs: ageMs,
          winProbTeamA: Math.max(0.01, Math.min(0.99, winProb)),
          goldLead,
          gameTimeSec: g.game_time,
          streamUrl: null,
        }
      })

    setCache(cacheKey, liveMatches, OPENDOTA_CACHE_TTL)
    return liveMatches
  } catch (err) {
    console.error(`[esports][opendota] ${err instanceof Error ? err.message : String(err)}`)
    return []
  }
}

// ---------------------------------------------------------------------------
// Polymarket Esports Market Matcher
// ---------------------------------------------------------------------------

/**
 * Check whether a market title/question belongs to esports (word-boundary safe).
 * Avoids false positives like "Riemann" matching "iem" or "hollow" matching "lol".
 */
export function isEsportsTitle(raw: string): boolean {
  const t = raw.toLowerCase()
  if (
    t.includes('counter-strike') ||
    /\bcs2\b|\bcsgo\b|\bcs:/i.test(t) ||
    /\bdota\s*2?\b/i.test(t) ||
    t.includes('league of legends') ||
    /\blol\b/i.test(t) ||
    t.includes('valorant') ||
    /\b(pgl|esl|blast|iem|vct)\b/i.test(t)
  ) {
    return true
  }
  return /\bvs\.?\b/i.test(t) && /\b(map\s*\d+|winner|bo[135])\b/i.test(t)
}

/**
 * Parse a Polymarket market title/question to extract esports match info.
 */
export function parseEsportsMarket(title: string, question?: string): {
  game: EsportsGame
  teamA: string
  teamB: string
  isMapWinner: boolean
  mapNumber: number | null
  isHandicapOrSideProp: boolean
} | null {
  const sourceTitle = title.trim() || (question ?? '').trim()
  const text = `${title} ${question ?? ''}`.toLowerCase()

  if (!isEsportsTitle(text)) return null

  let game: EsportsGame = 'other'
  if (text.includes('counter-strike') || /\bcs2\b|\bcsgo\b|\bcs:/i.test(text)) {
    game = 'cs2'
  } else if (/\bdota\s*2?\b/i.test(text)) {
    game = 'dota2'
  } else if (text.includes('league of legends') || /\blol\b/i.test(text)) {
    game = 'lol'
  } else if (text.includes('valorant') || /\bvct\b/i.test(text)) {
    game = 'valorant'
  } else {
    game = 'cs2'
  }

  // Flag handicaps / totals so straight winner probabilities aren't misapplied to them
  const isHandicapOrSideProp = /\b(handicap|total|over|under|kills)\b|[+-]\d+\.5/i.test(sourceTitle)

  // Extract team names from "X vs Y" or "X vs. Y"
  const vsMatch = sourceTitle.match(/(.+?)\s+vs\.?\s+(.+?)(?:\s*[-–—]\s*|\s*$)/i)
  if (!vsMatch) return null

  let teamA = vsMatch[1].trim()
  let teamB = vsMatch[2].trim()

  teamA = teamA.replace(/^(?:counter-?strike|cs2|dota\s*2?|valorant|league of legends|lol|map\s*\d*\s*handicap|map\s*handicap)\s*:\s*/i, '').trim()
  teamA = teamA.replace(/^(?:esl|pgl|blast|iem|vct)\s+[\w\s]+:\s*/i, '').trim()
  teamA = teamA.replace(/^will\s+/i, '').replace(/\s+win$/i, '').trim()
  teamA = teamA.replace(/\([^)]*\)/g, '').trim()

  const mapMatch = sourceTitle.match(/map\s*(\d+)/i)
  const isMapWinner = /map\s*\d+\s*winner|map\s*winner/i.test(sourceTitle)
  const mapNumber = mapMatch ? Number(mapMatch[1]) : null

  teamB = teamB.replace(/\s+in\s+the\s+.*/i, '').replace(/\?$/, '').trim()
  teamB = teamB.replace(/\s*[-–—]\s*(map\s*\d+\s*)?(series\s*)?(winner|loser).*$/i, '').trim()
  teamB = teamB.replace(/\([^)]*\)/g, '').trim()

  if (!teamA || !teamB) return null

  return { game, teamA, teamB, isMapWinner, mapNumber, isHandicapOrSideProp }
}

const TEAM_ALIASES: Record<string, string[]> = {
  '1win': ['theone', 'the1'],
  'theone': ['1win'],
  'eternalfire': ['ef', 'ef1'],
  'ef': ['eternalfire'],
  'lynnvision': ['lvg'],
  'lvg': ['lynnvision'],
  'parivision': ['pvision', 'pv'],
  'pvision': ['parivision', 'pv'],
  'natusvincere': ['navi'],
  'navi': ['natusvincere'],
  'imperial': ['imp', 'imperialesports'],
  'astralis': ['ast'],
  'fut': ['futesports'],
}

/**
 * Fuzzy match a Polymarket team name to a live match team name.
 */
export function teamNameMatch(marketName: string, liveName: string): boolean {
  const normalize = (s: string) =>
    s.toLowerCase()
     .replace(/[^a-z0-9]/g, '')
     .replace(/^team/, '')
     .replace(/esports?$/, '')
     .replace(/gaming$/, '')
     .trim()

  const a = normalize(marketName)
  const b = normalize(liveName)
  if (!a || !b) return false

  if (a === b) return true
  if (a.includes(b) || b.includes(a)) return true
  if (a.length >= 3 && b.startsWith(a)) return true
  if (b.length >= 3 && a.startsWith(b)) return true
  if (TEAM_ALIASES[a]?.includes(b) || TEAM_ALIASES[b]?.includes(a)) return true

  return false
}

// ---------------------------------------------------------------------------
// Scanner: Match live data against Polymarket markets
// ---------------------------------------------------------------------------

export async function scanEsportsOpportunities(
  polymarkets: Array<{
    title: string
    question: string
    slug: string
    conditionId: string
    clobTokenIds: string[]
    outcomePrices: number[]
  }>,
  options: {
    preloadedMatches?: LiveMatch[]
    useCito?: boolean
  } = {},
): Promise<EsportsEdge[]> {
  const edges: EsportsEdge[] = []

  // 1. Reuse preloaded matches if caller already fetched them (avoids duplicate calls!)
  const liveMatches = options.preloadedMatches ?? await fetchRunningMatches({ useCito: options.useCito })
  if (liveMatches.length === 0) return edges

  console.log(`[esports] ${liveMatches.length} live matches, checking against ${polymarkets.length} markets`)

  // 2. For each Polymarket esports market, find a matching live match
  for (const market of polymarkets) {
    const parsed = parseEsportsMarket(market.title, market.question)
    if (!parsed || parsed.isHandicapOrSideProp) continue

    for (const match of liveMatches) {
      if (match.game !== parsed.game) continue

      const aMatchesA = teamNameMatch(parsed.teamA, match.teamA)
      const bMatchesB = teamNameMatch(parsed.teamB, match.teamB)
      const aMatchesB = teamNameMatch(parsed.teamA, match.teamB)
      const bMatchesA = teamNameMatch(parsed.teamB, match.teamA)

      let swapped = false
      if (aMatchesA && bMatchesB) {
        swapped = false
      } else if (aMatchesB && bMatchesA) {
        swapped = true
      } else {
        continue
      }

      // Only spend a Cito state call when explicitly requested via useCito
      if (options.useCito) {
        const liveScores = await fetchLiveRoundScore(match.matchId, true)
        if (liveScores) {
          match.roundScore = swapped
            ? [liveScores.roundScoreB, liveScores.roundScoreA]
            : [liveScores.roundScoreA, liveScores.roundScoreB]
          match.currentRound = liveScores.currentRound
          match.teamASide = swapped
            ? (liveScores.teamASide === 'CT' ? 'T' : liveScores.teamASide === 'T' ? 'CT' : 'unknown')
            : liveScores.teamASide
          match.winProbTeamA = esportsMatchWinProb(match)
        }
      }

      // Require an actual informational signal: live map/round/gold lead OR sharp sportsbook odds.
      // Never compare a blind 0-0 50/50 coin-flip prior against real market odds.
      const hasLiveScore =
        match.mapScore[0] !== match.mapScore[1] ||
        match.roundScore[0] !== match.roundScore[1] ||
        (match.goldLead != null && Math.abs(match.goldLead) >= 1500)
      const hasSharpOdds = match.sportsbookProbTeamA != null
      if (!hasLiveScore && !hasSharpOdds) {
        continue
      }

      // Compare to Polymarket price
      const marketPriceTeamA = market.outcomePrices?.[0] ?? 0.5
      if (marketPriceTeamA <= 0.01 || marketPriceTeamA >= 0.99) continue

      // For Map X Winner markets, NEVER compare BO3 series odds against a single map;
      // require actual live round/gold telemetry for that exact map.
      let baseProb = match.winProbTeamA
      if (parsed.isMapWinner) {
        const sameMap = parsed.mapNumber == null || parsed.mapNumber === match.currentMapNumber
        if (!sameMap) continue

        if (match.game === 'cs2' && (match.roundScore[0] > 0 || match.roundScore[1] > 0)) {
          baseProb = cs2WinProbability(match.roundScore[0], match.roundScore[1], match.teamASide, match.currentMap)
        } else if (match.game === 'valorant' && (match.roundScore[0] > 0 || match.roundScore[1] > 0)) {
          baseProb = valorantWinProbability(match.roundScore[0], match.roundScore[1], match.teamASide, match.currentMap)
        } else if ((match.game === 'lol' || match.game === 'dota2') && match.goldLead != null) {
          baseProb = mobaWinProbability(match.game, match.goldLead, match.gameTimeSec ?? 1200)
        } else {
          continue
        }
      } else if (match.sportsbookProbTeamA != null && !hasLiveScore) {
        baseProb = match.sportsbookProbTeamA
      } else if (match.sportsbookProbTeamA != null) {
        // Blend sharp sportsbook prior with our live Markov/gold model
        baseProb = 0.65 * baseProb + 0.35 * match.sportsbookProbTeamA
      }

      const computedProbForMarketTeamA = swapped ? (1 - baseProb) : baseProb
      const edgeCentsYes = (computedProbForMarketTeamA - marketPriceTeamA) * 100

      if (Math.abs(edgeCentsYes) >= CONFIG.minEdgeCents) {
        const betOnTeamA = edgeCentsYes > 0
        edges.push({
          match,
          polymarketTitle: market.title || market.question,
          polymarketSlug: market.slug,
          polymarketTokenId: market.clobTokenIds?.[betOnTeamA ? 0 : 1] ?? '',
          polymarketConditionId: market.conditionId,
          marketPrice: betOnTeamA ? marketPriceTeamA : (1 - marketPriceTeamA),
          computedProb: betOnTeamA ? computedProbForMarketTeamA : (1 - computedProbForMarketTeamA),
          edgeCents: Math.abs(edgeCentsYes),
          betOn: betOnTeamA ? 'teamA' : 'teamB',
          reason: `${match.game.toUpperCase()} (${match.sourceLabel || match.source}): ${match.teamA} vs ${match.teamB} | ` +
                  `${match.roundScore[0]}-${match.roundScore[1]} on ${match.currentMap} | ` +
                  `Maps ${match.mapScore[0]}-${match.mapScore[1]} (Bo${match.bestOf}) | ` +
                  `Fair ${(computedProbForMarketTeamA * 100).toFixed(1)}% vs PM ${(marketPriceTeamA * 100).toFixed(1)}% | ` +
                  `Edge: ${Math.abs(edgeCentsYes).toFixed(1)}¢`,
        })
      }

      break
    }
  }

  edges.sort((a, b) => b.edgeCents - a.edgeCents)
  return edges
}

/**
 * Find fastest live video streams & matching live match telemetry for any
 * Polymarket event title or search query. Used by both /esports and /orderbook.
 */
export async function findStreamsForQuery(
  query: string,
  hostname = 'localhost',
): Promise<{
  isEsports: boolean
  matchedMatch: LiveMatch | null
  streams: StreamSource[]
  topLiveStreams: StreamSource[]
}> {
  const parsed = parseEsportsMarket(query)
  const isEsports = isEsportsTitle(query) || Boolean(parsed)

  const [matches, twitchDir] = await Promise.all([
    fetchRunningMatches({ hostname }),
    fetchLiveTwitchStreams(),
  ])

  let matchedMatch: LiveMatch | null = null
  if (parsed) {
    for (const m of matches) {
      if (m.game !== parsed.game && parsed.game !== 'other') continue
      const fwd = teamNameMatch(parsed.teamA, m.teamA) && teamNameMatch(parsed.teamB, m.teamB)
      const rev = teamNameMatch(parsed.teamA, m.teamB) && teamNameMatch(parsed.teamB, m.teamA)
      if (fwd || rev) {
        matchedMatch = m
        break
      }
    }
  }

  let streams: StreamSource[] = []
  if (matchedMatch) {
    streams = matchedMatch.streams ?? await findLiveStreamsForMatch(
      matchedMatch.teamA,
      matchedMatch.teamB,
      matchedMatch.game,
      matchedMatch.tournament,
      matchedMatch.streamUrl,
      hostname,
    )
  } else if (parsed) {
    streams = await findLiveStreamsForMatch(parsed.teamA, parsed.teamB, parsed.game, query, null, hostname)
  } else if (query.trim()) {
    streams = await findLiveStreamsForMatch(query, '', 'other', query, null, hostname)
  }

  const topLiveStreams: StreamSource[] = twitchDir
    .slice()
    .sort((a, b) => b.viewers - a.viewers)
    .slice(0, 12)
    .map(s => ({
      platform: 'twitch' as const,
      channel: s.channel,
      url: `https://twitch.tv/${s.channel}`,
      embedUrl: `https://player.twitch.tv/?channel=${s.channel}&parent=${hostname}&muted=true`,
      language: 'en',
      latencyMs: 2500,
      viewers: s.viewers,
      title: s.title,
      label: `[${s.game.toUpperCase()}] ${s.displayName} (${s.viewers.toLocaleString()} viewers)`,
    }))

  return { isEsports, matchedMatch, streams, topLiveStreams }
}

/**
 * Fast cached live match lookup for `/api/live-orderbook` (skips Twitch directory scraping).
 * Returns null if the event is not esports or no live match currently matches both teams.
 */
export async function findMatchingEsportsMatch(
  eventTitle: string,
  eventSlug?: string,
): Promise<LiveMatch | null> {
  const probe = `${eventTitle} ${eventSlug ?? ''}`.trim()
  if (!isEsportsTitle(probe)) return null
  const parsed = parseEsportsMarket(eventTitle) ?? parseEsportsMarket(eventSlug ?? '')
  const matches = await fetchRunningMatches({ includePubs: false, useCito: false })
  if (matches.length === 0) return null

  if (parsed) {
    for (const m of matches) {
      if (m.game !== parsed.game && parsed.game !== 'other') continue
      const fwd = teamNameMatch(parsed.teamA, m.teamA) && teamNameMatch(parsed.teamB, m.teamB)
      const rev = teamNameMatch(parsed.teamA, m.teamB) && teamNameMatch(parsed.teamB, m.teamA)
      if (fwd || rev) return m
    }
  }

  // Fallback: check if both team names appear in eventTitle/slug
  for (const m of matches) {
    if (teamNameMatch(probe, m.teamA) && teamNameMatch(probe, m.teamB)) return m
  }
  return null
}

/**
 * Compute exogenous live probability for one specific Polymarket market outcome
 * from a matched `LiveMatch`. Returns null for props (O/U, handicaps) which
 * are evaluated structurally by `rankEventOpportunities`.
 */
export function resolveEsportsOutcomeProb(
  match: LiveMatch,
  marketTitle: string,
  marketQuestion: string,
  outcomeName: string,
  outcomeNames: string[],
): {
  prob: number
  currentMapProbTeamA: number | null
  seriesProbTeamA: number
} | null {
  const q = `${marketTitle} ${marketQuestion}`.toLowerCase()
  if (/\b(o\/u|over\/under|total|handicap|spread|kill|both)\b|[+-]\d+\.5/i.test(q)) {
    return null
  }

  let currentMapProbTeamA: number | null = null
  const hasRounds = match.roundScore[0] > 0 || match.roundScore[1] > 0
  if (match.game === 'cs2' && hasRounds) {
    currentMapProbTeamA = cs2WinProbability(match.roundScore[0], match.roundScore[1], match.teamASide, match.currentMap)
  } else if (match.game === 'valorant' && hasRounds) {
    currentMapProbTeamA = valorantWinProbability(match.roundScore[0], match.roundScore[1], match.teamASide, match.currentMap)
  } else if ((match.game === 'lol' || match.game === 'dota2') && match.goldLead != null) {
    currentMapProbTeamA = mobaWinProbability(match.game, match.goldLead, match.gameTimeSec ?? 1200)
  }

  const seriesProbTeamA = match.winProbTeamA
  let baseProbTeamA = seriesProbTeamA

  const mapMatch = q.match(/\bmap\s*(\d+)\s*winner\b/i)
  if (mapMatch) {
    const reqMap = Number(mapMatch[1])
    if (reqMap !== match.currentMapNumber || currentMapProbTeamA == null) {
      return null
    }
    baseProbTeamA = currentMapProbTeamA
  }

  // Align probability to this specific outcome token
  let prob = baseProbTeamA
  if (teamNameMatch(outcomeName, match.teamB) && !teamNameMatch(outcomeName, match.teamA)) {
    prob = 1 - baseProbTeamA
  } else if (!teamNameMatch(outcomeName, match.teamA) && outcomeNames.length >= 2) {
    if (teamNameMatch(outcomeNames[1], match.teamA) && outcomeNames[0] === outcomeName) {
      prob = 1 - baseProbTeamA
    }
  }

  return {
    prob: Math.max(0.01, Math.min(0.99, prob)),
    currentMapProbTeamA,
    seriesProbTeamA,
  }
}

// ---------------------------------------------------------------------------
// Polling loop for continuous scanning
// ---------------------------------------------------------------------------

const emitter = new EventEmitter()
let pollTimer: ReturnType<typeof setInterval> | null = null

export function startEsportsFeed(): void {
  if (pollTimer) return
  console.log(`[esports] Starting live feed (poll every ${CONFIG.pollIntervalMs / 1000}s)`)

  const poll = async () => {
    try {
      const matches = await fetchRunningMatches()
      emitter.emit('update', matches)
    } catch (err) {
      console.error(`[esports] Poll error: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  void poll()
  pollTimer = setInterval(poll, CONFIG.pollIntervalMs)
  pollTimer.unref?.()
}

export function stopEsportsFeed(): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

export function onEsportsUpdate(cb: (matches: LiveMatch[]) => void): void {
  emitter.on('update', cb)
}

export { CONFIG as ESPORTS_CONFIG }
