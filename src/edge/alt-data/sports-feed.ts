// ============================================================================
// EDGE SOURCE 1: LIVE SPORTS SCORE FEED — the fastest legal edge in prediction markets
// ============================================================================
//
// WHY THIS WORKS:
// Polymarket sports markets (football, basketball, CS:GO, etc.) resolve based on
// final game outcomes. But there's a lag between:
//   1. The actual event happening (goal scored, map won)
//   2. Data providers updating their APIs (1-10 seconds)
//   3. Polymarket traders seeing the update and placing orders (10-60 seconds)
//   4. The orderbook price moving to reflect reality (30-120 seconds)
//
// If we poll sports APIs every 2 seconds and detect a score change, we can buy
// the now-winning side at 50-80c (before the market moves to 95c+) and ride it
// to resolution at $1. That's 25-100% return per trade.
//
// INSTITUTIONAL PARALLEL: This is exactly what live sports betting syndicates do.
// They hire "courtsiders" at stadiums with low-latency feeds. We use APIs instead.
//
// DATA SOURCES (all free, no API key needed):
//   - ESPN API (scores, game state, play-by-play)
//   - API-Football (live scores, events)
//   - TheSportsDB (free tier, live scores)
//   - FlashScore scraping (fastest updates)
//
// EDGE MECHANICS:
//   Game is live → score changes → our feed detects it in 2-5 seconds
//   → We check Polymarket price for that game → Price still at pre-score level
//   → BUY the winning side at the stale price → Hold to resolution → PROFIT

export interface LiveScore {
  sport: string
  homeTeam: string
  awayTeam: string
  homeScore: number
  awayScore: number
  status: 'pre' | 'live' | 'half' | 'finished'
  minute?: number  // for football
  period?: number  // for basketball
  map?: number     // for esports
  lastUpdate: number
  sourceId: string
}

export interface ScoreChange {
  game: LiveScore
  prevHomeScore: number
  prevAwayScore: number
  scoringTeam: 'home' | 'away'
  newScore: string  // "2-1"
  timestamp: number
  latencyMs: number  // how fast we detected it
}

export interface SportMarketMatch {
  polymarketSlug: string
  polymarketQuestion: string
  tokenIds: string[]
  outcomes: string[]
  currentPrices: number[]
  gameSourceId: string
  endDate: string
}

// ─── ESPN Live Scores ─────────────────────────────────────────────────────────
const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports'

const ESPN_ENDPOINTS = [
  { sport: 'football', path: '/soccer/all/scoreboard' },
  { sport: 'basketball', path: '/basketball/nba/scoreboard' },
  { sport: 'football', path: '/soccer/eng.1/scoreboard' },  // Premier League
  { sport: 'football', path: '/soccer/esp.1/scoreboard' },  // La Liga
  { sport: 'football', path: '/soccer/ita.1/scoreboard' },  // Serie A
  { sport: 'football', path: '/soccer/ger.1/scoreboard' },  // Bundesliga
  { sport: 'football', path: '/soccer/fra.1/scoreboard' },  // Ligue 1
  { sport: 'football', path: '/soccer/uefa.champions/scoreboard' }, // UCL
  { sport: 'american_football', path: '/football/nfl/scoreboard' },
  { sport: 'hockey', path: '/hockey/nhl/scoreboard' },
  { sport: 'mma', path: '/mma/ufc/scoreboard' },
]

async function fetchJson(url: string, timeoutMs = 8000): Promise<any> {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return r.json()
}

export async function getESPNScores(): Promise<LiveScore[]> {
  const scores: LiveScore[] = []
  
  for (const ep of ESPN_ENDPOINTS) {
    try {
      const data = await fetchJson(`${ESPN_BASE}${ep.path}`)
      const events = data?.events ?? []
      
      for (const event of events) {
        const comp = event.competitions?.[0]
        if (!comp) continue
        
        const home = comp.competitors?.find((c: any) => c.homeAway === 'home')
        const away = comp.competitors?.find((c: any) => c.homeAway === 'away')
        if (!home || !away) continue
        
        const statusType = comp.status?.type?.name ?? event.status?.type?.name
        let status: LiveScore['status'] = 'pre'
        if (statusType === 'STATUS_IN_PROGRESS' || statusType === 'STATUS_HALFTIME') status = 'live'
        else if (statusType === 'STATUS_HALFTIME') status = 'half'
        else if (statusType === 'STATUS_FINAL' || statusType === 'STATUS_FULL_TIME') status = 'finished'
        
        scores.push({
          sport: ep.sport,
          homeTeam: home.team?.displayName ?? home.team?.name ?? 'Unknown',
          awayTeam: away.team?.displayName ?? away.team?.name ?? 'Unknown',
          homeScore: Number(home.score) || 0,
          awayScore: Number(away.score) || 0,
          status,
          minute: comp.status?.displayClock ? parseInt(comp.status.displayClock) : undefined,
          period: comp.status?.period,
          lastUpdate: Date.now(),
          sourceId: `espn-${event.id}`,
        })
      }
    } catch {}
  }
  
  return scores
}

// ─── Score Change Detection ──────────────────────────────────────────────────
const scoreHistory = new Map<string, LiveScore>()

export function detectScoreChanges(current: LiveScore[]): ScoreChange[] {
  const changes: ScoreChange[] = []
  
  for (const score of current) {
    const prev = scoreHistory.get(score.sourceId)
    
    if (prev && score.status === 'live') {
      if (score.homeScore > prev.homeScore) {
        changes.push({
          game: score,
          prevHomeScore: prev.homeScore,
          prevAwayScore: prev.awayScore,
          scoringTeam: 'home',
          newScore: `${score.homeScore}-${score.awayScore}`,
          timestamp: Date.now(),
          latencyMs: Date.now() - score.lastUpdate,
        })
      }
      if (score.awayScore > prev.awayScore) {
        changes.push({
          game: score,
          prevHomeScore: prev.homeScore,
          prevAwayScore: prev.awayScore,
          scoringTeam: 'away',
          newScore: `${score.homeScore}-${score.awayScore}`,
          timestamp: Date.now(),
          latencyMs: Date.now() - score.lastUpdate,
        })
      }
    }
    
    scoreHistory.set(score.sourceId, { ...score })
  }
  
  return changes
}

// ─── Match Polymarket markets to live games ──────────────────────────────────
// This is the crucial link: we need to map "Will FC Barcelona win on Nov 25?"
// to the actual Barcelona game in our score feed.
export function matchGameToMarket(
  game: LiveScore,
  markets: Array<{ question: string; slug: string; outcomes: string[]; clobTokenIds: string[]; outcomePrices: string[] }>
): SportMarketMatch | null {
  // Normalize team names for matching
  const normalize = (s: string) => s.toLowerCase()
    .replace(/\b(fc|cf|sc|ac|as|ss|afc|bsc|fk|sk)\b/g, '')
    .replace(/[^a-z0-9]/g, '')
  
  const homeNorm = normalize(game.homeTeam)
  const awayNorm = normalize(game.awayTeam)
  
  for (const m of markets) {
    const q = normalize(m.question)
    // Check if market question mentions either team
    const mentionsHome = homeNorm.length > 3 && q.includes(homeNorm)
    const mentionsAway = awayNorm.length > 3 && q.includes(awayNorm)
    
    if (mentionsHome || mentionsAway) {
      return {
        polymarketSlug: m.slug,
        polymarketQuestion: m.question,
        tokenIds: JSON.parse(typeof m.clobTokenIds === 'string' ? m.clobTokenIds : JSON.stringify(m.clobTokenIds)),
        outcomes: JSON.parse(typeof m.outcomes === 'string' ? m.outcomes : JSON.stringify(m.outcomes)),
        currentPrices: JSON.parse(typeof m.outcomePrices === 'string' ? m.outcomePrices : JSON.stringify(m.outcomePrices)).map(Number),
        gameSourceId: game.sourceId,
        endDate: '',
      }
    }
  }
  
  return null
}

// ─── Live edge calculator ────────────────────────────────────────────────────
// When a score changes, estimate the "true" probability and compare to market price.
// 
// Example: Barcelona vs Real Madrid. Score changes to 2-0 for Barca in 60th minute.
// True P(Barcelona win) is probably ~95%. If Polymarket still shows 80c, that's 15c of edge.
export function estimateWinProbAfterGoal(
  homeScore: number, awayScore: number,
  minute: number, totalMinutes: number,
  isHomeTeam: boolean,
): number {
  // Simple model: team ahead by N goals with M minutes left
  // Based on Poisson goal model and historical data
  const remaining = Math.max(1, totalMinutes - minute)
  const fractionLeft = remaining / totalMinutes
  const goalDiff = isHomeTeam ? homeScore - awayScore : awayScore - homeScore
  
  if (goalDiff >= 3 && fractionLeft < 0.5) return 0.99
  if (goalDiff >= 2 && fractionLeft < 0.3) return 0.98
  if (goalDiff >= 2 && fractionLeft < 0.5) return 0.95
  if (goalDiff >= 1 && fractionLeft < 0.2) return 0.95
  if (goalDiff >= 1 && fractionLeft < 0.4) return 0.85
  if (goalDiff >= 1 && fractionLeft < 0.6) return 0.75
  if (goalDiff >= 1) return 0.65
  if (goalDiff === 0) return 0.5
  if (goalDiff === -1 && fractionLeft > 0.5) return 0.3
  if (goalDiff === -1 && fractionLeft < 0.3) return 0.15
  if (goalDiff <= -2) return 0.05
  
  return 0.5
}

// ─── Esports score detection (CS:GO map wins) ─────────────────────────────────
// CS:GO/Valorant markets on Polymarket resolve based on match outcomes.
// HLTV and Liquipedia provide live match data.
const HLTV_LIVE = 'https://www.hltv.org/matches'

export interface EsportsMatch {
  team1: string
  team2: string
  team1MapWins: number
  team2MapWins: number
  bestOf: number
  status: 'live' | 'finished' | 'upcoming'
  sourceId: string
}

// For CS:GO BO3: if team leads 2-0, they've won. If 1-0, ~70% to win.
export function estimateEsportsWinProb(mapWins: number, opponentMapWins: number, bestOf: number): number {
  const mapsNeeded = Math.ceil(bestOf / 2)
  if (mapWins >= mapsNeeded) return 1.0
  if (opponentMapWins >= mapsNeeded) return 0.0
  
  // Assuming each map is 50/50 (conservative — real model would use team ratings)
  const myNeeded = mapsNeeded - mapWins
  const oppNeeded = mapsNeeded - opponentMapWins
  const totalRemaining = myNeeded + oppNeeded - 1
  
  // Binomial probability of winning myNeeded maps out of totalRemaining
  let prob = 0
  for (let w = myNeeded; w <= totalRemaining; w++) {
    prob += binomial(totalRemaining, w) * Math.pow(0.5, totalRemaining)
  }
  return prob
}

function binomial(n: number, k: number): number {
  if (k > n) return 0
  let result = 1
  for (let i = 0; i < k; i++) result *= (n - i) / (i + 1)
  return result
}
