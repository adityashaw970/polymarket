import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { EspnGame, GamePhase, TeamSide, WinProbSupport } from './espn'

// Partial mock: the league registry and parsing stay real, only the two network
// calls are replaced. Mocking the whole module would also stub LEAGUES, and the
// provider's league-ordering logic is part of what these tests exercise.
vi.mock('./espn', async importOriginal => {
  const actual = await importOriginal<typeof import('./espn')>()
  return { ...actual, fetchScoreboard: vi.fn(), readWinProbability: vi.fn() }
})

const { fetchScoreboard, readWinProbability } = await import('./espn')
const { EVENT_STATE_CONFIG, getEventImpliedProb, getEventProbability, resetEventState } = await import('./provider')

const mockScoreboard = vi.mocked(fetchScoreboard)
const mockWinProb = vi.mocked(readWinProbability)

function team(abbreviation: string, location: string, nickname: string, score: number | null): TeamSide {
  return {
    abbreviation,
    displayName: `${location} ${nickname}`,
    shortDisplayName: nickname,
    location,
    score,
    winner: null,
  }
}

function mkGame(o: { phase?: GamePhase; winProbSupport?: WinProbSupport; homeScore?: number; awayScore?: number }): EspnGame {
  const home = team('PIT', 'Pittsburgh', 'Pirates', o.homeScore ?? 3)
  const away = team('DET', 'Detroit', 'Tigers', o.awayScore ?? 3)
  return {
    provider: 'espn',
    leagueKey: 'mlb',
    leagueLabel: 'MLB',
    winProbSupport: o.winProbSupport ?? 'verified',
    gameId: 'g1',
    name: 'Detroit Tigers at Pittsburgh Pirates',
    shortName: 'DET @ PIT',
    startsAt: '2026-08-20T23:00Z',
    phase: o.phase ?? 'in',
    completed: o.phase === 'post',
    statusDetail: o.phase === 'post' ? 'Final' : o.phase === 'pre' ? 'Scheduled' : 'Bottom 9th',
    period: 9,
    displayClock: '0:00',
    home,
    away,
    fetchedAt: 0,
  }
}

const MARKET = {
  question: 'Tigers vs. Pirates',
  slug: 'mlb-det-pit-2026-08-19',
  outcomeNames: ['Tigers', 'Pirates'],
  outcomeName: 'Pirates',
}

/** Past the score cooldown so the reading is actionable. */
const SETTLED = EVENT_STATE_CONFIG.scoreCooldownMs + 5_000

beforeEach(() => {
  resetEventState()
  mockScoreboard.mockReset()
  mockWinProb.mockReset()
})

/** Serve the same live game to every league probe. */
function serve(game: EspnGame, homeWinProb = 0.594) {
  mockScoreboard.mockResolvedValue([game])
  mockWinProb.mockImplementation(async (_g, now) => ({
    homeWinProb,
    playId: 'p1',
    samples: 73,
    fetchedAt: now,
  }))
}

describe('getEventProbability — side orientation', () => {
  it('returns ESPN\'s number unflipped for the home outcome', async () => {
    serve(mkGame({}), 0.594)
    await getEventProbability(MARKET, 0)
    const r = await getEventProbability(MARKET, SETTLED)

    expect(r).not.toHaveProperty('reason')
    expect(r).toMatchObject({ side: 'home', homeWinProb: 0.594, actionable: true })
    expect((r as { prob: number }).prob).toBeCloseTo(0.594, 6)
  })

  // The single most costly possible bug in this subsystem. If the flip is missing
  // or applied twice, a correctly priced market reads as a large edge in the wrong
  // direction, and it reads that way more strongly the more right the market is.
  it('flips it for the away outcome', async () => {
    serve(mkGame({}), 0.594)
    const away = { ...MARKET, outcomeName: 'Tigers' }
    await getEventProbability(away, 0)
    const r = await getEventProbability(away, SETTLED)

    expect(r).toMatchObject({ side: 'away', homeWinProb: 0.594 })
    expect((r as { prob: number }).prob).toBeCloseTo(0.406, 6)
  })

  it('keeps the two sides summing to one', async () => {
    serve(mkGame({}), 0.37)
    await getEventProbability(MARKET, 0)
    const home = await getEventProbability(MARKET, SETTLED)
    const away = await getEventProbability({ ...MARKET, outcomeName: 'Tigers' }, SETTLED)

    expect((home as { prob: number }).prob + (away as { prob: number }).prob).toBeCloseTo(1, 6)
  })
})

describe('getEventProbability — refusals', () => {
  it('refuses a game that has not started', async () => {
    serve(mkGame({ phase: 'pre' }))
    const r = await getEventProbability(MARKET, SETTLED)
    expect(r).toHaveProperty('reason')
    expect((r as { reason: string }).reason).toContain('has not started')
  })

  // A finished game reports 1.0. Against a market at 0.97 — where the gap is
  // settlement friction, not disagreement — that is a permanent maximum-conviction
  // buy on something with no uncertainty left.
  it('refuses a finished game rather than reading its 100%', async () => {
    serve(mkGame({ phase: 'post' }), 1)
    const r = await getEventProbability(MARKET, SETTLED)
    expect(r).toHaveProperty('reason')
    expect((r as { reason: string }).reason).toContain('is over')
    expect(mockWinProb).not.toHaveBeenCalled()
  })

  it('refuses a league that publishes no win probability', async () => {
    serve(mkGame({ winProbSupport: 'absent' }))
    const r = await getEventProbability(MARKET, SETTLED)
    expect(r).toHaveProperty('reason')
    expect((r as { reason: string }).reason).toContain('no live win probability')
  })

  it('explains an unmatched market instead of returning nothing', async () => {
    mockScoreboard.mockResolvedValue([])
    const r = await getEventProbability({ question: 'Will BTC hit 200k?', outcomeName: 'Yes' }, SETTLED)
    expect(r).toHaveProperty('reason')
    expect((r as { reason: string }).reason.length).toBeGreaterThan(20)
  })

  it('reports when ESPN has a live game but no probability for it', async () => {
    mockScoreboard.mockResolvedValue([mkGame({})])
    mockWinProb.mockResolvedValue(null)
    const r = await getEventProbability(MARKET, SETTLED)
    expect(r).toHaveProperty('reason')
    expect((r as { reason: string }).reason).toContain('no win probability')
  })
})

describe('getEventProbability — suppression', () => {
  it('is not actionable on a cold start, and says why without inventing a play', async () => {
    serve(mkGame({}))
    const r = await getEventProbability(MARKET, 0)

    expect(r).toMatchObject({ actionable: false, sinceScoreChangeMs: null })
    // The distinction that matters: we have not seen a change, so we must not
    // claim one happened.
    expect((r as { note: string }).note).toContain('observation')
    expect((r as { note: string }).note).not.toContain('Score changed')
  })

  it('becomes actionable once the score has held past the cooldown', async () => {
    serve(mkGame({}))
    await getEventProbability(MARKET, 0)
    const r = await getEventProbability(MARKET, SETTLED)
    expect(r).toMatchObject({ actionable: true })
  })

  it('suppresses again after a witnessed score change, and names it', async () => {
    const game = mkGame({ homeScore: 3 })
    serve(game)
    await getEventProbability(MARKET, 0)
    expect(await getEventProbability(MARKET, SETTLED)).toMatchObject({ actionable: true })

    // Home scores. The market has already moved on the broadcast; ESPN has not.
    // Advancing past the scoreboard TTL is what lets the new score be seen at all —
    // until then the cached scoreboard still reports the old one.
    serve(mkGame({ homeScore: 4 }))
    const r = await getEventProbability(MARKET, SETTLED + EVENT_STATE_CONFIG.scoreboardTtlMs + 1_000)

    expect(r).toMatchObject({ actionable: false, sinceScoreChangeMs: 0 })
    expect((r as { note: string }).note).toContain('Score changed')
    expect((r as { note: string }).note).toContain('synchronisation artefact')
  })

  it('recovers after the cooldown following a real change', async () => {
    serve(mkGame({ homeScore: 3 }))
    await getEventProbability(MARKET, 0)

    serve(mkGame({ homeScore: 4 }))
    const changeSeenAt = SETTLED + EVENT_STATE_CONFIG.scoreboardTtlMs + 1_000
    await getEventProbability(MARKET, changeSeenAt)

    const r = await getEventProbability(MARKET, changeSeenAt + SETTLED)
    expect(r).toMatchObject({ actionable: true })
    expect((r as { note: string }).note).toContain('since the last change')
  })

  it('treats a frozen probability on a live game as a stalled feed', async () => {
    serve(mkGame({}), 0.594)
    await getEventProbability(MARKET, 0)
    const r = await getEventProbability(MARKET, EVENT_STATE_CONFIG.probStallMs + 10_000)

    expect(r).toMatchObject({ actionable: false })
    expect((r as { note: string }).note).toContain('stalled feed')
  })

  it('does not call a moving probability stalled', async () => {
    serve(mkGame({}), 0.594)
    await getEventProbability(MARKET, 0)
    serve(mkGame({}), 0.61)
    const r = await getEventProbability(MARKET, EVENT_STATE_CONFIG.probStallMs + 10_000)
    expect(r).toMatchObject({ actionable: true })
  })
})

describe('getEventImpliedProb', () => {
  it('passes an actionable probability through', async () => {
    serve(mkGame({}), 0.594)
    await getEventImpliedProb(MARKET, 0)
    expect(await getEventImpliedProb(MARKET, SETTLED)).toBeCloseTo(0.594, 6)
  })

  // The engine sees null and marks eventDivergence unavailable, which is the
  // correct rendering of "there is a number but it should not be traded".
  it('returns null for a suppressed reading rather than the raw number', async () => {
    serve(mkGame({}), 0.594)
    expect(await getEventImpliedProb(MARKET, 0)).toBeNull()
  })

  it('returns null when nothing matched', async () => {
    mockScoreboard.mockResolvedValue([])
    expect(await getEventImpliedProb({ question: 'Will BTC hit 200k?', outcomeName: 'Yes' }, SETTLED)).toBeNull()
  })
})

describe('caching', () => {
  it('reuses a scoreboard within its TTL', async () => {
    serve(mkGame({}))
    await getEventProbability(MARKET, 0)
    const afterFirst = mockScoreboard.mock.calls.length

    await getEventProbability(MARKET, EVENT_STATE_CONFIG.scoreboardTtlMs - 1)
    expect(mockScoreboard.mock.calls.length).toBe(afterFirst)

    await getEventProbability(MARKET, EVENT_STATE_CONFIG.scoreboardTtlMs + 1)
    expect(mockScoreboard.mock.calls.length).toBeGreaterThan(afterFirst)
  })

  it('survives a league whose scoreboard throws', async () => {
    mockScoreboard.mockRejectedValue(new Error('ESPN 503'))
    const r = await getEventProbability(MARKET, SETTLED)
    // No throw; a reason instead.
    expect(r).toHaveProperty('reason')
  })
})
