// ============================================================================
// EVENT STATE PROVIDER — cached, staleness-aware, and deliberately quiet
// ============================================================================
// Turns "which market am I looking at" into "what does the real world imply this
// outcome is worth", or into a reason why it cannot say.
//
// ── THE HARD PART IS NOT FETCHING, IT IS KNOWING WHEN NOT TO BELIEVE IT ─────
// ESPN's win probability is a model, published on a feed, describing a game
// people are watching on a broadcast. Three clocks, none of them synchronised:
//
//   the broadcast    what traders are reacting to
//   ESPN's feed      seconds to tens of seconds behind the broadcast
//   ESPN's model     recomputed per play, so it steps rather than glides
//
// Right after a scoring play, all three disagree. Traders watching the game move
// the market within seconds; ESPN's API has not published the play yet; so for a
// short window the market is RIGHT and ESPN is BEHIND. A naive divergence term
// reads that as "market is 20¢ too high, sell" at exactly the moment the market
// is most correct — and it does it with maximum conviction, because the gap is
// widest precisely then. That single failure mode would lose money faster than
// every other term on the page combined could make it.
//
// So the term is suppressed for a cooldown after any score change. What survives
// the cooldown is the case worth trading: a gap that persists while the game is
// quiet, which is a market that is genuinely mispriced — thin, unwatched, or
// slow — rather than one that is merely ahead of the feed.
//
// The opposite failure is also guarded. If ESPN's number has not moved in
// minutes on a live game, the feed is stalled, and a stale model against a live
// market is the same error with the signs swapped.
//
// ── WHY A LOCAL STORE RATHER THAN THE SHARED CACHE ──────────────────────────
// Deciding whether a reading is trustworthy needs its HISTORY, not its latest
// value: when the score last changed, when the probability last moved. A TTL
// cache that returns the current value and forgets the previous one cannot
// answer either question, so this keeps short per-game trails.

import {
  EspnGame,
  LEAGUES,
  LeagueDef,
  WinProbabilityReading,
  fetchScoreboard,
  readWinProbability,
} from './espn'
import { MarketDescriptor, MatchFailure, resolveMarketGame } from './map'

function envNum(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

export const EVENT_STATE_CONFIG = {
  /**
   * Scoreboard reuse window — and therefore the worst-case lag on noticing a score.
   *
   * This is not just a cost knob. The cooldown below can only start once the score
   * change is SEEN, so this TTL is an unguarded window: for up to this long after a
   * real play, the score still reads stale, nothing suppresses the term, and a win
   * probability that has not caught up yet gets compared against a market that
   * already moved on the broadcast. Kept short deliberately. One request per league
   * per window, shared across every market and token, so short is affordable.
   */
  scoreboardTtlMs: envNum('EVENT_SCOREBOARD_TTL_MS', 5_000),
  /** Win probability reuse window. ESPN steps per play, not per second. */
  winProbTtlMs: envNum('EVENT_WINPROB_TTL_MS', 8_000),
  /**
   * How long after a score change the term stays suppressed.
   *
   * Covers the window where the broadcast, the feed and the model disagree. Long
   * enough that ESPN has published the play; short enough that a quiet stretch
   * of a close game is still usable.
   */
  scoreCooldownMs: envNum('EVENT_SCORE_COOLDOWN_MS', 45_000),
  /** A live game whose probability has not moved in this long is a stalled feed. */
  probStallMs: envNum('EVENT_PROB_STALL_MS', 300_000),
  /** Trails longer than this are dropped; only recency matters here. */
  trailMs: envNum('EVENT_TRAIL_MS', 900_000),
}

export interface EventProbability {
  /** Implied probability for the REQUESTED outcome, 0..1. */
  prob: number
  source: 'espn-winprob'
  game: EspnGame
  side: 'home' | 'away'
  /** ESPN's raw number, always for the home side, before the side flip. */
  homeWinProb: number
  /** Identifiers that resolved the outcome to this side. */
  matchedOn: string[]
  /** ms the probability has been observed unchanged. */
  probStableForMs: number
  /** ms the current score has been observed. Not the same as time since a change. */
  scoreHeldMs: number
  /**
   * ms since a score change we actually witnessed, or null if we never saw one.
   *
   * Null on a cold start is the honest answer: the score may have changed one
   * second before the first poll, and nothing in the payload says when.
   */
  sinceScoreChangeMs: number | null
  /**
   * Whether this is safe to feed the signal.
   *
   * False does not mean the number is wrong — it means the gap between it and the
   * market cannot be distinguished from a feed-synchronisation artefact.
   */
  actionable: boolean
  /** Why it is or is not actionable, in plain language, for the panel. */
  note: string
}

// ── Caches and trails ─────────────────────────────────────────────────────────

interface ScoreboardEntry {
  games: EspnGame[]
  at: number
}

interface ProbEntry {
  reading: WinProbabilityReading
  at: number
}

/** When a value was first seen at its current level, and whether it ever moved. */
interface Trail<T> {
  value: T
  since: number
  updatedAt: number
  /**
   * How many times the value actually changed while we were watching.
   *
   * Zero means the first sighting is also the current one, and "held for 10s" must
   * not be reported as "changed 10s ago" — we know how long we have been looking,
   * not when it last moved. Conflating those two is how a cold start would invent
   * a scoring play that never happened.
   */
  changes: number
}

const scoreboards = new Map<string, ScoreboardEntry>()
const probCache = new Map<string, ProbEntry>()
const probTrails = new Map<string, Trail<number>>()
const scoreTrails = new Map<string, Trail<string>>()

/** Test hook. Module state would otherwise leak between cases. */
export function resetEventState(): void {
  scoreboards.clear()
  probCache.clear()
  probTrails.clear()
  scoreTrails.clear()
}

function trackTrail<T>(store: Map<string, Trail<T>>, key: string, value: T, now: number): Trail<T> {
  const prev = store.get(key)
  if (prev && prev.value === value) {
    const held = { value, since: prev.since, updatedAt: now, changes: prev.changes }
    store.set(key, held)
    return held
  }
  // A first sighting is not a change. Only a value replacing a different known
  // value counts, which is what lets the caller tell "never moved" from "moved".
  const fresh = { value, since: now, updatedAt: now, changes: prev ? prev.changes + 1 : 0 }
  store.set(key, fresh)
  return fresh
}

function pruneTrails(now: number): void {
  const cutoff = now - EVENT_STATE_CONFIG.trailMs
  for (const [k, v] of probTrails) if (v.updatedAt < cutoff) probTrails.delete(k)
  for (const [k, v] of scoreTrails) if (v.updatedAt < cutoff) scoreTrails.delete(k)
}

// ── League selection ──────────────────────────────────────────────────────────

/**
 * Leagues worth probing for this market, most likely first.
 *
 * Polymarket slugs usually carry the league ("mlb-det-pit-..."), which turns a
 * sweep of every scoreboard into a single request. When there is no hint the
 * order falls back to the registry, and the 15s scoreboard cache keeps a full
 * sweep from costing anything on subsequent polls.
 */
function orderedLeagues(market: MarketDescriptor): LeagueDef[] {
  const text = `${market.question} ${market.slug ?? ''}`.toLowerCase()
  const hinted: LeagueDef[] = []
  const rest: LeagueDef[] = []

  for (const league of LEAGUES) {
    const keyHit = new RegExp(`\\b${league.key}\\b`).test(text)
    const labelHit = league.label.length > 4 && text.includes(league.label.toLowerCase())
    if (keyHit || labelHit) hinted.push(league)
    else rest.push(league)
  }

  return [...hinted, ...rest]
}

async function getScoreboard(league: LeagueDef, now: number): Promise<EspnGame[]> {
  const cached = scoreboards.get(league.key)
  if (cached && now - cached.at < EVENT_STATE_CONFIG.scoreboardTtlMs) return cached.games

  try {
    const games = await fetchScoreboard(league, now)
    scoreboards.set(league.key, { games, at: now })
    return games
  } catch {
    // A league that fails to load must not take down the others. Serving a stale
    // scoreboard is fine here: it is only used to IDENTIFY the fixture, and the
    // probability itself is fetched separately and freshness-checked.
    if (cached) return cached.games
    scoreboards.set(league.key, { games: [], at: now })
    return []
  }
}

async function getWinProbability(game: EspnGame, now: number): Promise<WinProbabilityReading | null> {
  const cached = probCache.get(game.gameId)
  if (cached && now - cached.at < EVENT_STATE_CONFIG.winProbTtlMs) return cached.reading

  try {
    const reading = await readWinProbability(game, now)
    if (reading) probCache.set(game.gameId, { reading, at: now })
    return reading
  } catch {
    return null
  }
}

// ── Public entry point ────────────────────────────────────────────────────────

/**
 * What the real world implies this outcome is worth, or why it cannot be said.
 *
 * Never throws. Every failure path returns a reason, because a term that vanishes
 * without explanation is indistinguishable from a term that is quietly broken —
 * and that ambiguity is what let permanently-zero widgets sit on the old
 * dashboard for as long as they did.
 */
export async function getEventProbability(
  market: MarketDescriptor,
  now: number = Date.now()
): Promise<EventProbability | MatchFailure> {
  pruneTrails(now)

  let lastReason = 'No league scoreboard produced a fixture for this market.'

  for (const league of orderedLeagues(market)) {
    const games = await getScoreboard(league, now)
    if (games.length === 0) continue

    const match = resolveMarketGame(games, market)
    if ('reason' in match) {
      lastReason = match.reason
      continue
    }

    const { game, side, matchedOn } = match

    // Track the score even when no probability is available, so the cooldown is
    // already warm the moment a game becomes usable.
    const scoreKey = `${game.home.score ?? '-'}:${game.away.score ?? '-'}`
    const scoreTrail = trackTrail(scoreTrails, game.gameId, scoreKey, now)
    const scoreHeldMs = now - scoreTrail.since
    const sinceScoreChangeMs = scoreTrail.changes > 0 ? scoreHeldMs : null

    if (game.phase === 'pre') {
      return {
        reason:
          `${game.shortName} has not started (${game.statusDetail || 'scheduled'}). A pregame model tells ` +
          `the market nothing it does not already know, so there is no divergence to trade.`,
      }
    }
    if (game.phase === 'post') {
      return {
        reason:
          `${game.shortName} is over (${game.statusDetail || 'final'}). ESPN reports a settled game as ` +
          `100%, and the remaining cents in the market are settlement friction, not disagreement.`,
      }
    }
    if (game.winProbSupport === 'absent') {
      return {
        reason:
          `${game.leagueLabel} publishes no live win probability — ${game.shortName} is at ` +
          `${game.statusDetail}, ${game.away.abbreviation} ${game.away.score ?? '?'} ` +
          `${game.home.abbreviation} ${game.home.score ?? '?'}, but there is no model number to compare.`,
      }
    }

    const reading = await getWinProbability(game, now)
    if (!reading) {
      return {
        reason:
          `${game.shortName} is live at ${game.statusDetail} but ESPN returned no win probability for it.`,
      }
    }

    const probTrail = trackTrail(probTrails, game.gameId, reading.homeWinProb, now)
    const probStableForMs = now - probTrail.since
    const prob = side === 'home' ? reading.homeWinProb : 1 - reading.homeWinProb

    const scoreboard =
      `${game.away.abbreviation} ${game.away.score ?? '?'} · ${game.home.abbreviation} ${game.home.score ?? '?'}`

    const base = {
      prob,
      source: 'espn-winprob' as const,
      game,
      side,
      homeWinProb: reading.homeWinProb,
      matchedOn,
      probStableForMs,
      scoreHeldMs,
      sinceScoreChangeMs,
    }

    // ── The two suppression rules ──────────────────────────────────────────
    // Both are keyed off how long the CURRENT score has been observed, not off a
    // witnessed change, because a cold start cannot rule out a change one second
    // before the first poll. Only the wording differs, and it has to: claiming a
    // scoring play we never saw would be the same class of invention as the
    // permanently-zero widgets this rebuild removed.
    if (scoreHeldMs < EVENT_STATE_CONFIG.scoreCooldownMs) {
      const cooldownSec = Math.round(EVENT_STATE_CONFIG.scoreCooldownMs / 1000)
      return {
        ...base,
        actionable: false,
        note:
          sinceScoreChangeMs != null
            ? `Score changed ${Math.round(sinceScoreChangeMs / 1000)}s ago (${scoreboard}). The broadcast, ` +
              `ESPN's feed and its model digest a scoring play at different speeds, so any gap right now is a ` +
              `synchronisation artefact — and it is widest exactly when the market is most correct. Held ` +
              `back until ${cooldownSec}s after the change.`
            : `Only ${Math.round(scoreHeldMs / 1000)}s of observation on this game so far (${scoreboard}). ` +
              `No score change has been seen, but nothing in the feed says when the last one was, so a ` +
              `recent one cannot be ruled out. Held back until ${cooldownSec}s of a steady score.`,
      }
    }

    if (probStableForMs > EVENT_STATE_CONFIG.probStallMs) {
      return {
        ...base,
        actionable: false,
        note:
          `ESPN's number has not moved across ${Math.round(probStableForMs / 60_000)} minutes of watching a ` +
          `game that is still live (${game.statusDetail}, ${scoreboard}). Treating that as a stalled feed ` +
          `rather than a stable read — a frozen model against a moving market is the same error inverted.`,
      }
    }

    return {
      ...base,
      actionable: true,
      note:
        `${game.statusDetail}, ${scoreboard}. ESPN's model gives ` +
        `${game.home.abbreviation} ${(reading.homeWinProb * 100).toFixed(1)}%, so this outcome ` +
        `(${side}) implies ${(prob * 100).toFixed(1)}%. Score steady for ` +
        `${Math.round(scoreHeldMs / 1000)}s${sinceScoreChangeMs == null ? ' of observation' : ' since the last change'}, ` +
        `model unchanged for ${Math.round(probStableForMs / 1000)}s.`,
    }
  }

  return { reason: lastReason }
}

/**
 * The number the flow engine wants, and nothing else.
 *
 * Returns null for every non-actionable case, which leaves `eventDivergence`
 * reading "no data" rather than contributing a number nobody should act on.
 */
export async function getEventImpliedProb(
  market: MarketDescriptor,
  now: number = Date.now()
): Promise<number | null> {
  const result = await getEventProbability(market, now)
  if ('reason' in result) return null
  return result.actionable ? result.prob : null
}
