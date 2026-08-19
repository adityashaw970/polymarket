// ============================================================================
// MARKET → GAME MAPPING
// ============================================================================
// Connecting a Polymarket market to an ESPN fixture, and a specific outcome to a
// specific side of that fixture.
//
// This file's bias is heavily toward refusing. A missing mapping costs one term
// out of five and is visible as "no data" in the panel. A WRONG mapping — home
// and away transposed — feeds an inverted probability into a signal that places
// real orders, and it does so silently and confidently: a market correctly priced
// at 0.40 compared against the opponent's 0.60 reads as a 20¢ edge that gets
// louder the more right the market is. There is no amount of matching coverage
// worth that, so every ambiguous case returns a reason instead of a guess.
//
// Two rules do most of the work:
//
//   BOTH SIDES REQUIRED to identify a game. "Will the Lakers win the title?"
//   mentions exactly one team and is not a single-game market. Requiring both
//   also makes a stray single false positive harmless.
//
//   DISCRIMINATING IDENTIFIERS ONLY to pick a side. "New York" matches both
//   teams in a Yankees/Mets game, so it resolves nothing. Any identifier that
//   matches both sides is discarded before the side is decided rather than
//   being allowed to break the tie by ordering.

import type { EspnGame, TeamSide } from './espn'

export interface MarketGameMatch {
  game: EspnGame
  /** Which side of the fixture the requested outcome refers to. */
  side: 'home' | 'away'
  /** The identifiers that made this unambiguous, kept for audit and display. */
  matchedOn: string[]
}

export interface MatchFailure {
  /** Plain-language explanation, surfaced in the UI instead of a silent absence. */
  reason: string
}

export function isMatch(r: MarketGameMatch | MatchFailure): r is MarketGameMatch {
  return 'game' in r
}

export interface MarketDescriptor {
  question: string
  slug?: string
  /** Every outcome in the market, used to identify the fixture. */
  outcomeNames?: string[]
  /** The single outcome whose probability is being requested. */
  outcomeName: string
}

/**
 * Lowercase, de-accent, and reduce every separator to a single space.
 *
 * Slugs ("mlb-det-pit-2026-08-19") and questions ("Tigers vs. Pirates") have to
 * end up in the same shape so one matcher can read both.
 */
function normalize(text: string): string {
  return ` ${text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()} `
}

/** Whole-token containment, so "tor" does not match inside "toronto". */
function containsToken(haystack: string, needle: string): boolean {
  const n = normalize(needle)
  if (n.trim().length < 2) return false
  return haystack.includes(n)
}

/**
 * Every name a side might be written under.
 *
 * Ordered strongest first. A nickname ("Raptors") is unique within a league; a
 * location ("Toronto") is not, and several cities host two teams in the same
 * sport, which is exactly the collision the discrimination step exists to catch.
 */
function identifiers(team: TeamSide): string[] {
  return [team.shortDisplayName, team.displayName, team.abbreviation, team.location]
    .map(s => s.trim())
    .filter(s => s.length >= 2)
}

function matchingIdentifiers(text: string, team: TeamSide): string[] {
  return identifiers(team).filter(id => containsToken(text, id))
}

/**
 * Find the fixture a market is about.
 *
 * Requires both sides to appear in the market's own text. When more than one
 * fixture qualifies — a doubleheader, or the same pairing twice in a week —
 * prefer the one in progress, then the earlier start, so the choice is
 * deterministic rather than dependent on ESPN's array order.
 */
export function identifyGame(games: readonly EspnGame[], market: MarketDescriptor): EspnGame | null {
  const haystack = normalize(
    [market.question, market.slug ?? '', ...(market.outcomeNames ?? [])].join(' ')
  )

  const candidates = games.filter(
    g => matchingIdentifiers(haystack, g.home).length > 0 && matchingIdentifiers(haystack, g.away).length > 0
  )

  if (candidates.length === 0) return null
  if (candidates.length === 1) return candidates[0]

  return [...candidates].sort((a, b) => {
    const aLive = a.phase === 'in' ? 0 : 1
    const bLive = b.phase === 'in' ? 0 : 1
    if (aLive !== bLive) return aLive - bLive
    return Date.parse(a.startsAt) - Date.parse(b.startsAt)
  })[0]
}

/**
 * Decide which side of a fixture an outcome names.
 *
 * Identifiers matching both sides are dropped first. What remains has to point
 * at exactly one side; anything else — both, neither, or a non-team outcome like
 * "Yes" or "Over 8.5" — returns a reason.
 */
export function resolveSide(game: EspnGame, outcomeName: string): { side: 'home' | 'away'; matchedOn: string[] } | MatchFailure {
  const outcome = normalize(outcomeName)

  const homeHits = matchingIdentifiers(outcome, game.home)
  const awayHits = matchingIdentifiers(outcome, game.away)

  // An identifier shared by both sides ("New York") carries no information about
  // which one is meant, so it is removed rather than allowed to decide.
  const shared = new Set(
    homeHits.filter(h => awayHits.some(a => normalize(a) === normalize(h))).map(h => normalize(h))
  )
  const homeOnly = homeHits.filter(h => !shared.has(normalize(h)))
  const awayOnly = awayHits.filter(a => !shared.has(normalize(a)))

  if (homeOnly.length > 0 && awayOnly.length === 0) return { side: 'home', matchedOn: homeOnly }
  if (awayOnly.length > 0 && homeOnly.length === 0) return { side: 'away', matchedOn: awayOnly }

  if (homeOnly.length > 0 && awayOnly.length > 0) {
    return {
      reason:
        `Outcome "${outcomeName}" names both sides of ${game.shortName}, so which one it pays on ` +
        `is ambiguous. Refusing rather than picking one.`,
    }
  }

  if (shared.size > 0) {
    return {
      reason:
        `Outcome "${outcomeName}" matches ${game.shortName} only through a name both teams share ` +
        `(${[...shared].join(', ').trim()}). That cannot distinguish the sides.`,
    }
  }

  return {
    reason:
      `Outcome "${outcomeName}" does not name either side of ${game.shortName}. Yes/No and ` +
      `over-under markets have no side to read a win probability against.`,
  }
}

/** Identify the fixture and the side in one step. */
export function resolveMarketGame(
  games: readonly EspnGame[],
  market: MarketDescriptor
): MarketGameMatch | MatchFailure {
  const game = identifyGame(games, market)
  if (!game) {
    return {
      reason:
        `No fixture on today's scoreboards names both teams in "${market.question}". Either this is ` +
        `not a single-game market, or its league is not covered.`,
    }
  }

  const side = resolveSide(game, market.outcomeName)
  if ('reason' in side) return side

  return { game, side: side.side, matchedOn: side.matchedOn }
}
