/**
 * Sport-specific win probability calculator.
 *
 * Provides independent probability estimates based on game state
 * (score + time remaining) which are compared against ESPN's model
 * AND the market price to identify edges.
 */

import type { EspnGame, WinProbabilityReading } from '../event-state/espn'

// ─── Public types ───────────────────────────────────────────────────────────

export interface SportsProbabilityEstimate {
  sport: string
  ourProb: number
  espnProb: number | null
  marketProb: number | null

  // Edge calculations
  ourVsMarket: number | null
  espnVsMarket: number | null
  ourVsEspn: number | null
  consensusEdge: number | null

  // Model inputs
  scoreDiff: number
  timeRemaining: number
  period: number
  isHome: boolean

  // Confidence
  confidence: number
  modelUsed: string
  reasoning: string
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Clamp a probability to [0.001, 0.999] so we never return an absolute. */
function clamp(p: number): number {
  return Math.min(0.999, Math.max(0.001, p))
}

/** Standard logistic (sigmoid) function. */
function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x))
}

/**
 * Parse an ESPN `displayClock` string (e.g. "12:34", "5:09", "0.0") into
 * total seconds remaining *in the current period*.
 */
function parseClockToSeconds(displayClock: string | undefined | null): number {
  if (!displayClock) return 0
  const parts = displayClock.trim().split(':')
  if (parts.length === 2) {
    return Math.max(0, parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10))
  }
  // Could be a decimal (e.g. "35.4") or a single number
  const n = parseFloat(displayClock)
  return Number.isFinite(n) ? Math.max(0, n) : 0
}

// ─── NFL ────────────────────────────────────────────────────────────────────

const NFL_QUARTER_SECONDS = 15 * 60
const NFL_TOTAL_SECONDS = 4 * NFL_QUARTER_SECONDS // 3600

/**
 * Compute NFL win probability for the team that is *ahead* by `scoreDiff`.
 *
 * @param scoreDiff  Points ahead (positive) or behind (negative) for the side
 *                   being evaluated.
 * @param period     Current quarter (1-4, 5 = OT).
 * @param clockSeconds  Seconds left on the game clock in the current quarter.
 * @param isHome     Whether the side being evaluated is the home team.
 */
export function computeNFLWinProb(
  scoreDiff: number,
  period: number,
  clockSeconds: number,
  isHome: boolean,
): number {
  // Total seconds remaining in regulation
  const quartersLeft = Math.max(0, 4 - period)
  const totalSecondsRemaining = quartersLeft * NFL_QUARTER_SECONDS + clockSeconds
  const timeRemainingFraction = totalSecondsRemaining / NFL_TOTAL_SECONDS

  // Home advantage decays slightly as game progresses (score dominates late)
  const homeAdv = isHome ? 0.03 * (0.4 + 0.6 * timeRemainingFraction) : 0

  // The "spread" the score diff is compared against shrinks as time runs out.
  // Early game: need a bigger lead to be confident. Late game: any lead is big.
  // At full time remaining, a 14-pt lead ≈ 1.0 spread units.
  // At 5 min remaining, a 7-pt lead ≈ 1.5 spread units.
  const adjustedSpread = 14 * Math.sqrt(timeRemainingFraction + 0.02)
  const spreadUnits = scoreDiff / adjustedSpread

  // Time decay factor: the closer to 0, the more decisive the current score.
  // A logistic on spread units gives a smooth S-curve.
  const k = 2.0 + 1.5 * (1 - timeRemainingFraction) // steeper late game
  const baseProb = sigmoid(k * spreadUnits) + homeAdv

  // Overtime: essentially 50/50 + slight home edge
  if (period >= 5) {
    const otProb = 0.5 + (scoreDiff > 0 ? 0.08 : scoreDiff < 0 ? -0.08 : 0) + (isHome ? 0.02 : 0)
    return clamp(otProb)
  }

  return clamp(baseProb)
}

// ─── NBA ────────────────────────────────────────────────────────────────────

const NBA_QUARTER_SECONDS = 12 * 60
const NBA_TOTAL_SECONDS = 4 * NBA_QUARTER_SECONDS // 2880
const NBA_EPSILON = 0.001 // prevent division by zero

/**
 * NBA win probability using a logistic model calibrated against historical
 * data patterns.
 *
 * Key insight: NBA teams average roughly 1 point per minute of game time,
 * so a 10-point lead with 5 minutes left is extremely hard to overcome.
 */
export function computeNBAWinProb(
  scoreDiff: number,
  period: number,
  clockSeconds: number,
  isHome: boolean,
): number {
  const quartersLeft = Math.max(0, 4 - period)
  const totalSecondsRemaining = quartersLeft * NBA_QUARTER_SECONDS + clockSeconds
  const timeRemainingFraction = totalSecondsRemaining / NBA_TOTAL_SECONDS

  const homeAdv = isHome ? 0.025 * (0.3 + 0.7 * timeRemainingFraction) : 0

  // k is calibrated so that a 10-point lead at halftime (timeRem ≈ 0.5) → ~78%.
  // sigmoid(k * 10 / sqrt(0.5)) = 0.78  →  k * 10 / 0.707 ≈ 1.236  →  k ≈ 0.0875
  // We also steepen k late-game to reflect "clock kills" dynamics.
  const kBase = 0.0875
  const kLate = 0.15 * (1 - timeRemainingFraction) // extra steepness late
  const k = kBase + kLate

  const x = k * scoreDiff / Math.sqrt(timeRemainingFraction + NBA_EPSILON)
  const baseProb = sigmoid(x) + homeAdv

  // Overtime
  if (period >= 5) {
    const otProb = 0.5 + (scoreDiff > 0 ? 0.06 : scoreDiff < 0 ? -0.06 : 0) + (isHome ? 0.02 : 0)
    return clamp(otProb)
  }

  return clamp(baseProb)
}

// ─── MLB ────────────────────────────────────────────────────────────────────

const MLB_TOTAL_OUTS = 54 // 9 innings × 6 outs per inning (3 per half)

/**
 * MLB win probability based on run differential, inning, outs, and
 * batting position.
 *
 * Baseball is more volatile early (more innings to play) and tightens
 * dramatically in late innings.
 */
export function computeMLBWinProb(
  runDiff: number,
  inning: number,
  outs: number,
  isHome: boolean,
  isTopHalf: boolean,
): number {
  // Outs completed so far in the game (0 – 54 for a 9-inning game)
  // Top of inning N: outs so far = (N-1)*6 + outsInHalf
  // Bottom of inning N: outs so far = (N-1)*6 + 3 + outsInHalf
  const completedHalfInnings = (Math.max(1, inning) - 1) * 2 + (isTopHalf ? 0 : 1)
  const outsCompleted = completedHalfInnings * 3 + Math.min(outs, 3)
  const outsRemaining = Math.max(1, MLB_TOTAL_OUTS - outsCompleted)
  const gameProgress = outsCompleted / MLB_TOTAL_OUTS // 0..1

  // Home team batting last gives a walk-off advantage when the game is close.
  const homeLastBatAdv = isHome && !isTopHalf ? 0.02 * (1 - gameProgress) : 0
  const homeAdv = isHome ? 0.015 + homeLastBatAdv : 0

  // Logistic model: runs matter more as the game progresses.
  // Calibration targets:
  //   +1 run, 9th inning, 2 outs → ~85%
  //   +3 runs, 5th inning       → ~75%
  //   +1 run, 5th inning        → ~62%
  const k = 0.7 + 1.8 * gameProgress // steeper late
  const runsPerOutRemaining = runDiff / Math.sqrt(outsRemaining / 6 + 0.1)
  const baseProb = sigmoid(k * runsPerOutRemaining * 2.2) + homeAdv

  return clamp(baseProb)
}

// ─── Soccer ─────────────────────────────────────────────────────────────────

const SOCCER_TOTAL_MINUTES = 90

/**
 * Soccer (football) win probability.
 *
 * Goals are rare (~2.7 per game on average), so even a 1-goal lead is
 * highly significant, especially late in the match.
 */
export function computeSoccerWinProb(
  goalDiff: number,
  minutesPlayed: number,
  isHome: boolean,
): number {
  const minutesRemaining = Math.max(1, SOCCER_TOTAL_MINUTES - minutesPlayed)
  const timeRemainingFraction = minutesRemaining / SOCCER_TOTAL_MINUTES

  // Home advantage is significant in soccer (~5% baseline)
  const homeAdv = isHome ? 0.05 * (0.3 + 0.7 * timeRemainingFraction) : 0

  // A 1-goal lead at 80' → ~85%.  sigmoid(k * 1 / sqrt(10/90)) = 0.85
  // 0.85 → x ≈ 1.735.  sqrt(10/90) ≈ 0.333.  k ≈ 0.578
  // We add a time-decay boost: k increases as the match winds down.
  const k = 0.55 + 0.6 * (1 - timeRemainingFraction)
  const x = k * goalDiff / Math.sqrt(timeRemainingFraction + 0.01)
  const baseProb = sigmoid(x * 3) + homeAdv

  return clamp(baseProb)
}

// ─── Generic / fallback ─────────────────────────────────────────────────────

function computeGenericWinProb(
  scoreDiff: number,
  timeRemainingFraction: number,
  isHome: boolean,
): number {
  const homeAdv = isHome ? 0.03 * timeRemainingFraction : 0
  const k = 0.08 + 0.12 * (1 - timeRemainingFraction)
  const x = k * scoreDiff / Math.sqrt(timeRemainingFraction + 0.01)
  return clamp(sigmoid(x) + homeAdv)
}

// ─── Parsing helpers ────────────────────────────────────────────────────────

/** Map ESPN league keys to our model names. */
const LEAGUE_TO_MODEL: Record<string, string> = {
  nfl: 'nfl',
  nba: 'nba',
  mlb: 'mlb',
  // MLS, EPL, La Liga, Bundesliga, Serie A, Ligue 1, Champions League, etc.
  mls: 'soccer',
  eng_1: 'soccer',
  eng_prem: 'soccer',
  esp_1: 'soccer',
  ger_1: 'soccer',
  ita_1: 'soccer',
  fra_1: 'soccer',
  uefa_champs: 'soccer',
}

function resolveModel(leagueKey: string): string {
  return LEAGUE_TO_MODEL[leagueKey.toLowerCase()] ?? 'generic'
}

/**
 * Determine time-remaining fraction for a game based on its sport, period,
 * and display clock.
 */
function computeTimeRemaining(
  model: string,
  period: number,
  displayClock: string | undefined | null,
): number {
  const clockSec = parseClockToSeconds(displayClock)

  switch (model) {
    case 'nfl': {
      const qLeft = Math.max(0, 4 - period)
      return (qLeft * NFL_QUARTER_SECONDS + clockSec) / NFL_TOTAL_SECONDS
    }
    case 'nba': {
      const qLeft = Math.max(0, 4 - period)
      return (qLeft * NBA_QUARTER_SECONDS + clockSec) / NBA_TOTAL_SECONDS
    }
    case 'mlb': {
      // period = inning; clock is not really used in baseball
      const inningsLeft = Math.max(0, 9 - period)
      return inningsLeft / 9
    }
    case 'soccer': {
      // displayClock in soccer is typically minutes elapsed (e.g. "78'")
      const minutesPlayed = clockSec > 0 ? clockSec : (period - 1) * 45
      return Math.max(0, 1 - minutesPlayed / SOCCER_TOTAL_MINUTES)
    }
    default: {
      // Guess: assume 4-period sport with 15-min periods
      const totalSec = 4 * 15 * 60
      const pLeft = Math.max(0, 4 - period)
      return (pLeft * 15 * 60 + clockSec) / totalSec
    }
  }
}

/**
 * Parse MLB-specific state from the ESPN `statusDetail` string.
 * Examples: "Top 5th - 2 Outs", "Bot 9th - 1 Out", "Mid 7th"
 */
function parseMLBStatus(
  statusDetail: string | undefined | null,
  period: number,
): { inning: number; outs: number; isTopHalf: boolean } {
  const detail = (statusDetail ?? '').toLowerCase()
  const isTop = detail.startsWith('top') || detail.startsWith('mid')
  const isBot = detail.startsWith('bot') || detail.startsWith('bottom')
  const isTopHalf = isTop || !isBot // default to top if ambiguous

  let outs = 0
  const outsMatch = detail.match(/(\d)\s*out/)
  if (outsMatch) outs = parseInt(outsMatch[1], 10)

  return { inning: period || 1, outs, isTopHalf }
}

/**
 * Parse soccer minutes played from displayClock or statusDetail.
 */
function parseSoccerMinutes(
  displayClock: string | undefined | null,
  period: number,
): number {
  if (displayClock) {
    // Could be "78'" or "78" or "45:00" etc.
    const cleaned = displayClock.replace(/'/g, '').trim()
    const mins = parseInt(cleaned, 10)
    if (Number.isFinite(mins) && mins > 0) return mins
  }
  // Fallback from period
  if (period === 1) return 22 // mid first half
  if (period === 2) return 67 // mid second half
  return 45
}

// ─── Main entry point ───────────────────────────────────────────────────────

/**
 * Estimate win probability for a given side of an ESPN game, and compare
 * against ESPN's model and the market price.
 */
export function estimateSportsProbability(
  game: EspnGame,
  espnProb: WinProbabilityReading | null,
  marketProb: number | null,
  forSide: 'home' | 'away',
): SportsProbabilityEstimate {
  const model = resolveModel(game.leagueKey)
  const isHome = forSide === 'home'
  const us = isHome ? game.home : game.away
  const them = isHome ? game.away : game.home

  const ourScore = us.score ?? 0
  const theirScore = them.score ?? 0
  const scoreDiff = ourScore - theirScore

  const period = game.period ?? 1
  const timeRemaining = computeTimeRemaining(model, period, game.displayClock)

  let ourProb: number
  let confidence: number
  let reasoning: string

  switch (model) {
    case 'nfl': {
      const clockSec = parseClockToSeconds(game.displayClock)
      ourProb = computeNFLWinProb(scoreDiff, period, clockSec, isHome)
      confidence = 0.7 + 0.2 * (1 - timeRemaining) // more confident late
      reasoning =
        `NFL model: ${scoreDiff > 0 ? '+' : ''}${scoreDiff} pts, ` +
        `Q${period} ${game.displayClock ?? '?'}, ` +
        `${isHome ? 'home' : 'away'}. ` +
        `${timeRemaining < 0.15 ? 'Late-game — score highly decisive.' : ''}`
      break
    }
    case 'nba': {
      const clockSec = parseClockToSeconds(game.displayClock)
      ourProb = computeNBAWinProb(scoreDiff, period, clockSec, isHome)
      confidence = 0.65 + 0.25 * (1 - timeRemaining)
      reasoning =
        `NBA model: ${scoreDiff > 0 ? '+' : ''}${scoreDiff} pts, ` +
        `Q${period} ${game.displayClock ?? '?'}, ` +
        `${isHome ? 'home' : 'away'}. ` +
        `~1 pt/min scoring rate → ${Math.abs(scoreDiff)} pts ≈ ${Math.abs(scoreDiff)} min needed.`
      break
    }
    case 'mlb': {
      const { inning, outs, isTopHalf } = parseMLBStatus(game.statusDetail, period)
      ourProb = computeMLBWinProb(scoreDiff, inning, outs, isHome, isTopHalf)
      confidence = 0.6 + 0.25 * (inning / 9)
      reasoning =
        `MLB model: ${scoreDiff > 0 ? '+' : ''}${scoreDiff} runs, ` +
        `${isTopHalf ? 'Top' : 'Bot'} ${inning}, ${outs} out(s), ` +
        `${isHome ? 'home' : 'away'}. ` +
        `${isHome && !isTopHalf ? 'Home batting — walk-off possible.' : ''}`
      break
    }
    case 'soccer': {
      const minutesPlayed = parseSoccerMinutes(game.displayClock, period)
      ourProb = computeSoccerWinProb(scoreDiff, minutesPlayed, isHome)
      confidence = 0.6 + 0.25 * (minutesPlayed / SOCCER_TOTAL_MINUTES)
      reasoning =
        `Soccer model: ${scoreDiff > 0 ? '+' : ''}${scoreDiff} goals, ` +
        `${minutesPlayed}', ${isHome ? 'home' : 'away'}. ` +
        `${Math.abs(scoreDiff) >= 2 ? 'Multi-goal lead is very decisive.' : ''}`
      break
    }
    default: {
      ourProb = computeGenericWinProb(scoreDiff, timeRemaining, isHome)
      confidence = 0.35 + 0.15 * (1 - timeRemaining)
      reasoning =
        `Generic model (${game.leagueKey}): ${scoreDiff > 0 ? '+' : ''}${scoreDiff}, ` +
        `period ${period}, ${isHome ? 'home' : 'away'}. Low confidence — no sport-specific model.`
    }
  }

  // ESPN probability is expressed as HOME win prob, so flip for away
  let espnProbForSide: number | null = null
  if (espnProb) {
    espnProbForSide = isHome ? espnProb.homeWinProb : 1 - espnProb.homeWinProb
  }

  // Edge calculations
  const ourVsMarket = marketProb != null ? ourProb - marketProb : null
  const espnVsMarket =
    espnProbForSide != null && marketProb != null
      ? espnProbForSide - marketProb
      : null
  const ourVsEspn = espnProbForSide != null ? ourProb - espnProbForSide : null

  // Consensus edge: average of our-vs-market and espn-vs-market when both
  // agree on the direction (both positive or both negative).
  let consensusEdge: number | null = null
  if (ourVsMarket != null && espnVsMarket != null) {
    if (
      (ourVsMarket > 0 && espnVsMarket > 0) ||
      (ourVsMarket < 0 && espnVsMarket < 0)
    ) {
      consensusEdge = (ourVsMarket + espnVsMarket) / 2
    }
  }

  return {
    sport: model,
    ourProb,
    espnProb: espnProbForSide,
    marketProb: marketProb ?? null,
    ourVsMarket,
    espnVsMarket,
    ourVsEspn,
    consensusEdge,
    scoreDiff,
    timeRemaining,
    period,
    isHome,
    confidence,
    modelUsed: model === 'generic' ? `generic (${game.leagueKey})` : model,
    reasoning,
  }
}
