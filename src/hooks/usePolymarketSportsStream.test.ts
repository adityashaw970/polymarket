import { describe, expect, it } from 'vitest'
import {
  blendSeriesWinProb,
  computeLiveEsportsWinProb,
  matchesSportsWsFrame,
  mergeSportsScoreState,
  mr12MapWinProb,
  parsePolymarketScorePayload,
} from './usePolymarketSportsStream'

describe('parsePolymarketScorePayload', () => {
  it('parses Polymarket esports score and period strings cleanly', () => {
    const parsed = parsePolymarketScorePayload({
      slug: 'cs2-fut-ast10-2026-11-29',
      live: true,
      ended: false,
      score: '12-10|0-0|Bo3',
      period: '1/3',
    })
    expect(parsed).not.toBeNull()
    expect(parsed!.roundScore).toEqual([12, 10])
    expect(parsed!.seriesScore).toEqual([0, 0])
    expect(parsed!.bestOf).toBe(3)
    expect(parsed!.currentMapNumber).toBe(1)
  })

  it('computes strong live win probability when leading 12-10 in Map 1', () => {
    const score = parsePolymarketScorePayload({
      slug: 'cs2-fut-ast10-2026-11-29',
      live: true,
      score: '12-10|0-0|Bo3',
      period: '1/3',
    })!
    const mapP = mr12MapWinProb(12, 10)
    const seriesP = computeLiveEsportsWinProb(score)
    expect(mapP).toBeGreaterThan(0.80)
    expect(seriesP!).toBeGreaterThan(0.65)
  })

  it('matches Polymarket sports WS frames without slug via gameId or team names', () => {
    const rawNoSlug = {
      gameId: 1817121,
      leagueAbbreviation: 'cs2',
      homeTeam: 'Imperial',
      awayTeam: 'PVISION',
      score: '7-11|1-1|Bo3',
      period: '2/3',
    }
    expect(matchesSportsWsFrame(rawNoSlug, {
      eventSlug: 'cs2-imp11-pv-2026-11-29',
      gameId: 1817121,
    })).toBe(true)

    expect(matchesSportsWsFrame(rawNoSlug, {
      eventSlug: 'cs2-imp11-pv-2026-11-29',
      teamNames: ['Imperial', 'PVISION'],
    })).toBe(true)
  })

  it('guards live rounds from 000-000 glitches while allowing real map transitions', () => {
    const m2Live = parsePolymarketScorePayload({
      slug: 'cs2-imp11-pv-2026-11-29',
      score: '7-11|1-1|Bo3',
      period: '2/3',
      live: true,
    })!
    const m2Glitch = parsePolymarketScorePayload({
      slug: 'cs2-imp11-pv-2026-11-29',
      score: '000-000|1-1|Bo3',
      period: '2/3',
      live: true,
    })!
    const m3Start = parsePolymarketScorePayload({
      slug: 'cs2-imp11-pv-2026-11-29',
      score: '0-0|1-1|Bo3',
      period: '3/3',
      live: true,
    })!

    expect(mergeSportsScoreState(m2Live, m2Glitch).roundScore).toEqual([7, 11])
    expect(mergeSportsScoreState(m2Live, m3Start).roundScore).toEqual([0, 0])
  })

  it('prevents live sportsbook priors from blowing 6-0 MR12 leads up to 100%', () => {
    const mapP = mr12MapWinProb(6, 0, 0.78)
    expect(mapP).toBeGreaterThan(0.75)
    expect(mapP).toBeLessThan(0.95)
    expect(blendSeriesWinProb(mapP, 0.70)).toBeCloseTo(0.5 * mapP + 0.5 * 0.70, 4)
  })
})
