// ============================================================================
// ESPN PUBLIC SCOREBOARD — the real-world state layer
// ============================================================================
// This is the only input in the system that knows something the orderbook does
// not. Every other term — flow delta, imbalance trend, whale net, bucket z —
// is a different way of reading the same tape. They can all agree and all be
// wrong, because they are all downstream of the same prices.
//
// The score is upstream of the price. That is the whole reason this file exists.
//
// ── WHAT WAS ACTUALLY VERIFIED (probed live, 2026-08-20) ────────────────────
// Scoreboard  GET /apis/site/v2/sports/{sport}/{league}/scoreboard
//   .events[]                       → {id, date, name, shortName, status, competitions[]}
//   .events[].status.type.state     → 'pre' | 'in' | 'post'
//   .competitions[0].competitors[]  → {homeAway, score (STRING), winner?, team{...}}
//
// Summary     GET /apis/site/v2/sports/{sport}/{league}/summary?event={id}
//   .winprobability[]               → [{homeWinPercentage, tiePercentage, playId}]
//                                     appended per play; LAST entry is current.
//                                     Observed moving 0.594 → 0.542 over two
//                                     minutes on a live MLB game, so it is a
//                                     genuinely live feed and not a pregame table.
//
// ── TWO TRAPS FOUND WHILE PROBING, BOTH GUARDED BELOW ──────────────────────
// 1. `pickcenter` IS NOT A LIVE LINE. It looks like exactly what you want — a
//    DraftKings moneyline right there in the payload — and it is the PREGAME
//    price frozen at open. On a game tied 3-3 in the bottom of the 9th it still
//    read "PIT -154" with `favoriteAtOpen: true` and a -1.5 run line, which is
//    incoherent as a live price. Using it as a live reference would produce a
//    permanent fake divergence that never decays, on every game, all game long.
//    Nothing in this file reads `pickcenter`.
//
// 2. A COMPLETED GAME REPORTS 1.0. A finished NFL game returned
//    `homeWinPercentage: 1`. Fed to the signal against a market sitting at 0.97
//    — where the last 3¢ is settlement friction, not disagreement — that is a
//    permanent maximum-confidence BUY on a market with no uncertainty left.
//    `readWinProbability` refuses any game whose state is not 'in'.
//
// ── LEAGUES WITHOUT WIN PROBABILITY ────────────────────────────────────────
// Soccer (uefa.champions), UFC and tennis returned NO `winprobability` key at
// all on a completed fixture. They are listed here anyway, because the score and
// period are still worth showing, but they are marked `absent` and yield no
// probability rather than a guessed one.

const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports'
const FETCH_TIMEOUT_MS = 4_000

export type GamePhase = 'pre' | 'in' | 'post'

/**
 * Whether this league publishes live win probability.
 *
 * `verified`  probed and confirmed present on a live or completed fixture
 * `expected`  same ESPN play-by-play infrastructure, but every fixture was in
 *             the 'pre' state when probed, so it could not be confirmed
 * `absent`    probed a completed fixture and the key was missing entirely
 */
export type WinProbSupport = 'verified' | 'expected' | 'absent'

export interface LeagueDef {
  /** Short key used in market matching and cache keys. */
  key: string
  /** ESPN URL path segments. */
  sport: string
  league: string
  /** Human label for the UI. */
  label: string
  winProb: WinProbSupport
}

export const LEAGUES: readonly LeagueDef[] = [
  { key: 'mlb', sport: 'baseball', league: 'mlb', label: 'MLB', winProb: 'verified' },
  { key: 'nfl', sport: 'football', league: 'nfl', label: 'NFL', winProb: 'verified' },
  { key: 'nba', sport: 'basketball', league: 'nba', label: 'NBA', winProb: 'expected' },
  { key: 'nhl', sport: 'hockey', league: 'nhl', label: 'NHL', winProb: 'expected' },
  { key: 'wnba', sport: 'basketball', league: 'wnba', label: 'WNBA', winProb: 'expected' },
  { key: 'cfb', sport: 'football', league: 'college-football', label: 'CFB', winProb: 'expected' },
  { key: 'cbb', sport: 'basketball', league: 'mens-college-basketball', label: 'CBB', winProb: 'expected' },
  { key: 'epl', sport: 'soccer', league: 'eng.1', label: 'Premier League', winProb: 'absent' },
  { key: 'ucl', sport: 'soccer', league: 'uefa.champions', label: 'Champions League', winProb: 'absent' },
  { key: 'mls', sport: 'soccer', league: 'usa.1', label: 'MLS', winProb: 'absent' },
  { key: 'ufc', sport: 'mma', league: 'ufc', label: 'UFC', winProb: 'absent' },
] as const

export function findLeague(key: string): LeagueDef | undefined {
  return LEAGUES.find(l => l.key === key)
}

export interface TeamSide {
  abbreviation: string
  displayName: string
  shortDisplayName: string
  location: string
  /** Null when ESPN has not published a score yet (pre-game). */
  score: number | null
  /** Null until the game is decided. */
  winner: boolean | null
}

export interface EspnGame {
  provider: 'espn'
  leagueKey: string
  leagueLabel: string
  winProbSupport: WinProbSupport
  gameId: string
  /** "Miami Heat at Toronto Raptors" */
  name: string
  /** "MIA @ TOR" */
  shortName: string
  startsAt: string
  phase: GamePhase
  completed: boolean
  /** "Bottom 9th", "End of 3rd Quarter", "Final" */
  statusDetail: string
  period: number
  displayClock: string
  home: TeamSide
  away: TeamSide
  fetchedAt: number
}

export interface WinProbabilityReading {
  /** ESPN's model probability that the HOME side wins, 0..1. */
  homeWinProb: number
  /** Identifies the play this reading was attached to; used to detect movement. */
  playId: string | null
  /** How many readings the game has accumulated — a crude confidence proxy. */
  samples: number
  fetchedAt: number
}

// ── Safe extraction from untyped JSON ─────────────────────────────────────────
// ESPN's payload is large, undeclared and varies by sport. Every read goes
// through these so a missing branch yields a null we handle rather than a throw
// halfway through building a game.

type Json = Record<string, unknown>

function obj(v: unknown): Json | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : null
}

function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  // Scores arrive as strings ("3"), which is why this coerces rather than rejects.
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return null
}

function bool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null
}

async function getJson(url: string): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    })
    if (!res.ok) throw new Error(`ESPN ${res.status} for ${url}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

function parsePhase(state: string): GamePhase {
  return state === 'in' || state === 'post' ? state : 'pre'
}

function parseTeam(competitor: Json): TeamSide {
  const team = obj(competitor.team) ?? {}
  return {
    abbreviation: str(team.abbreviation),
    displayName: str(team.displayName),
    shortDisplayName: str(team.shortDisplayName),
    location: str(team.location),
    score: num(competitor.score),
    winner: bool(competitor.winner),
  }
}

function parseGame(raw: unknown, league: LeagueDef, fetchedAt: number): EspnGame | null {
  const e = obj(raw)
  if (!e) return null

  const gameId = str(e.id)
  if (!gameId) return null

  const competition = obj(arr(e.competitions)[0])
  const competitors = arr(competition?.competitors).map(obj).filter((c): c is Json => c !== null)

  const home = competitors.find(c => str(c.homeAway) === 'home')
  const away = competitors.find(c => str(c.homeAway) === 'away')
  // A fixture without an identified home and away side cannot be mapped onto a
  // market outcome, and a coin-flip guess about which side is which would invert
  // the probability. Drop it.
  if (!home || !away) return null

  const status = obj(competition?.status) ?? obj(e.status) ?? {}
  const type = obj(status.type) ?? {}

  return {
    provider: 'espn',
    leagueKey: league.key,
    leagueLabel: league.label,
    winProbSupport: league.winProb,
    gameId,
    name: str(e.name),
    shortName: str(e.shortName),
    startsAt: str(e.date),
    phase: parsePhase(str(type.state)),
    completed: bool(type.completed) ?? false,
    statusDetail: str(type.detail) || str(type.shortDetail) || str(type.description),
    period: num(status.period) ?? 0,
    displayClock: str(status.displayClock),
    home: parseTeam(home),
    away: parseTeam(away),
    fetchedAt,
  }
}

/**
 * Every fixture on a league's current scoreboard.
 *
 * ESPN decides the window: MLB returns today, NFL returns the current week.
 * Both are what we want — the games a market could plausibly be about.
 */
export async function fetchScoreboard(league: LeagueDef, now: number): Promise<EspnGame[]> {
  const json = obj(await getJson(`${ESPN_BASE}/${league.sport}/${league.league}/scoreboard`))
  if (!json) return []
  return arr(json.events)
    .map(raw => parseGame(raw, league, now))
    .filter((g): g is EspnGame => g !== null)
}

/**
 * Current win probability for a game, or null.
 *
 * Refuses anything that is not in progress. See trap 2 in the header: a finished
 * game reports 1.0, and 1.0 against a market at 0.97 is a maximum-conviction buy
 * signal on a market that has already stopped being uncertain.
 */
export async function readWinProbability(
  game: EspnGame,
  now: number
): Promise<WinProbabilityReading | null> {
  if (game.phase !== 'in') return null
  if (game.winProbSupport === 'absent') return null

  const league = findLeague(game.leagueKey)
  if (!league) return null

  const json = obj(
    await getJson(`${ESPN_BASE}/${league.sport}/${league.league}/summary?event=${encodeURIComponent(game.gameId)}`)
  )
  if (!json) return null

  const series = arr(json.winprobability)
  if (series.length === 0) return null

  // Appended per play, so the tail is current. Walk backwards rather than taking
  // series[length-1] blindly, because a trailing entry with a null percentage
  // would otherwise discard a perfectly good reading one slot earlier.
  for (let i = series.length - 1; i >= 0; i--) {
    const entry = obj(series[i])
    if (!entry) continue
    const p = num(entry.homeWinPercentage)
    if (p == null || p < 0 || p > 1) continue
    return {
      homeWinProb: p,
      playId: str(entry.playId) || null,
      samples: series.length,
      fetchedAt: now,
    }
  }

  return null
}
