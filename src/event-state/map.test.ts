import { describe, expect, it } from 'vitest'

import type { EspnGame, GamePhase, TeamSide, WinProbSupport } from './espn'
import { identifyGame, resolveMarketGame, resolveSide } from './map'

function team(abbreviation: string, location: string, nickname: string, score: number | null = 0): TeamSide {
  return {
    abbreviation,
    displayName: `${location} ${nickname}`,
    shortDisplayName: nickname,
    location,
    score,
    winner: null,
  }
}

function mkGame(o: {
  id?: string
  home: TeamSide
  away: TeamSide
  phase?: GamePhase
  leagueKey?: string
  winProbSupport?: WinProbSupport
  startsAt?: string
}): EspnGame {
  return {
    provider: 'espn',
    leagueKey: o.leagueKey ?? 'mlb',
    leagueLabel: 'MLB',
    winProbSupport: o.winProbSupport ?? 'verified',
    gameId: o.id ?? '1',
    name: `${o.away.displayName} at ${o.home.displayName}`,
    shortName: `${o.away.abbreviation} @ ${o.home.abbreviation}`,
    startsAt: o.startsAt ?? '2026-08-20T23:00Z',
    phase: o.phase ?? 'in',
    completed: false,
    statusDetail: 'Bottom 9th',
    period: 9,
    displayClock: '0:00',
    home: o.home,
    away: o.away,
    fetchedAt: 1_000_000,
  }
}

const PIT = team('PIT', 'Pittsburgh', 'Pirates', 3)
const DET = team('DET', 'Detroit', 'Tigers', 3)
const DET_AT_PIT = mkGame({ home: PIT, away: DET })

describe('identifyGame', () => {
  it('matches a fixture when both nicknames appear in the question', () => {
    expect(identifyGame([DET_AT_PIT], { question: 'Tigers vs. Pirates', outcomeName: 'Tigers' })).toBe(DET_AT_PIT)
  })

  it('matches through slug abbreviations', () => {
    const found = identifyGame([DET_AT_PIT], {
      question: 'Who wins?',
      slug: 'mlb-det-pit-2026-08-19',
      outcomeName: 'Tigers',
    })
    expect(found).toBe(DET_AT_PIT)
  })

  it('refuses a market that names only one team', () => {
    // A season-long market mentions a team without being about a fixture. Matching
    // it to whatever game that team happens to be playing would attach a live win
    // probability to a championship question.
    const lal = team('LAL', 'Los Angeles', 'Lakers')
    const bos = team('BOS', 'Boston', 'Celtics')
    const games = [mkGame({ home: lal, away: bos, leagueKey: 'nba' })]
    expect(identifyGame(games, { question: 'Will the Lakers win the championship?', outcomeName: 'Yes' })).toBeNull()
  })

  it('does not let an abbreviation match inside a longer word', () => {
    // "TOR" inside "Toronto" would make every Toronto fixture match every other
    // Toronto fixture. Whole-token matching is what prevents it.
    const tor = team('TOR', 'Toronto', 'Raptors')
    const mia = team('MIA', 'Miami', 'Heat')
    const g = mkGame({ home: tor, away: mia, leagueKey: 'nba' })
    // Only "Toronto" is present — no Miami identifier — so this must not match.
    expect(identifyGame([g], { question: 'Toronto weather in October', outcomeName: 'Yes' })).toBeNull()
  })

  it('strips accents so "Atletico" matches "Atlético"', () => {
    const atm = team('ATM', 'Atlético', 'Madrid')
    const bar = team('BAR', 'Barcelona', 'Barcelona')
    const g = mkGame({ home: atm, away: bar, leagueKey: 'ucl', winProbSupport: 'absent' })
    expect(identifyGame([g], { question: 'Atletico Madrid vs Barcelona', outcomeName: 'Barcelona' })).toBe(g)
  })

  it('prefers the in-progress fixture of a doubleheader', () => {
    const early = mkGame({ id: 'early', home: PIT, away: DET, phase: 'post', startsAt: '2026-08-20T17:00Z' })
    const late = mkGame({ id: 'late', home: PIT, away: DET, phase: 'in', startsAt: '2026-08-20T23:00Z' })
    expect(identifyGame([early, late], { question: 'Tigers vs. Pirates', outcomeName: 'Tigers' })).toBe(late)
  })

  it('breaks a same-phase tie by start time, not array order', () => {
    const first = mkGame({ id: 'first', home: PIT, away: DET, phase: 'pre', startsAt: '2026-08-20T17:00Z' })
    const second = mkGame({ id: 'second', home: PIT, away: DET, phase: 'pre', startsAt: '2026-08-20T23:00Z' })
    expect(identifyGame([second, first], { question: 'Tigers vs. Pirates', outcomeName: 'Tigers' })).toBe(first)
  })
})

describe('resolveSide', () => {
  it('resolves the home nickname to home', () => {
    const r = resolveSide(DET_AT_PIT, 'Pirates')
    expect(r).toMatchObject({ side: 'home' })
  })

  // The inversion this whole module exists to prevent: naming the away team must
  // never come back as home, because the provider flips the probability on it and
  // a flipped probability is confidently, permanently backwards.
  it('resolves the away nickname to away', () => {
    const r = resolveSide(DET_AT_PIT, 'Tigers')
    expect(r).toMatchObject({ side: 'away' })
  })

  it('resolves a full display name', () => {
    expect(resolveSide(DET_AT_PIT, 'Detroit Tigers')).toMatchObject({ side: 'away' })
  })

  it('refuses Yes/No outcomes', () => {
    const r = resolveSide(DET_AT_PIT, 'Yes')
    expect(r).toHaveProperty('reason')
    expect((r as { reason: string }).reason).toContain('does not name either side')
  })

  it('refuses over/under outcomes', () => {
    expect(resolveSide(DET_AT_PIT, 'Over 8.5')).toHaveProperty('reason')
  })

  it('refuses a location both teams share', () => {
    // A Yankees/Mets game: "New York" is true of both sides, so it selects neither.
    const nyy = team('NYY', 'New York', 'Yankees')
    const nym = team('NYM', 'New York', 'Mets')
    const subway = mkGame({ home: nyy, away: nym })

    const r = resolveSide(subway, 'New York')
    expect(r).toHaveProperty('reason')
    expect((r as { reason: string }).reason).toContain('both teams share')

    // The nicknames still discriminate, so the fixture is not unusable.
    expect(resolveSide(subway, 'Yankees')).toMatchObject({ side: 'home' })
    expect(resolveSide(subway, 'Mets')).toMatchObject({ side: 'away' })
  })

  it('refuses an outcome that names both sides', () => {
    const r = resolveSide(DET_AT_PIT, 'Tigers or Pirates')
    expect(r).toHaveProperty('reason')
    expect((r as { reason: string }).reason).toContain('names both sides')
  })
})

describe('resolveMarketGame', () => {
  it('returns the fixture and the side together', () => {
    const r = resolveMarketGame([DET_AT_PIT], {
      question: 'Tigers vs. Pirates',
      slug: 'mlb-det-pit-2026-08-19',
      outcomeNames: ['Tigers', 'Pirates'],
      outcomeName: 'Pirates',
    })
    expect(r).toMatchObject({ game: DET_AT_PIT, side: 'home' })
  })

  it('explains itself when no fixture matches', () => {
    const r = resolveMarketGame([], { question: 'Will BTC hit 200k?', outcomeName: 'Yes' })
    expect(r).toHaveProperty('reason')
    expect((r as { reason: string }).reason).toContain('not a single-game market')
  })

  it('propagates the side failure rather than inventing a side', () => {
    const r = resolveMarketGame([DET_AT_PIT], {
      question: 'Tigers vs. Pirates — over 8.5 runs?',
      outcomeNames: ['Over', 'Under'],
      outcomeName: 'Over',
    })
    // The fixture is identifiable; the outcome is not a side of it.
    expect(r).toHaveProperty('reason')
  })
})
