import { describe, expect, it } from 'vitest'
import { pickWinningScoreCandidate, type ScoreCandidate } from '../pages/api/live-score'

describe('pickWinningScoreCandidate', () => {
  it('prefers real round scores over map-only free tier even when latency is slightly higher', () => {
    const pandaMapOnly: ScoreCandidate = {
      source: 'pandascore',
      score: '0-0|1-1|Bo3',
      period: '3/3',
      elapsed: null,
      homeTeam: 'Imperial',
      awayTeam: 'PVISION',
      live: true,
      ended: false,
      gameId: 1817121,
      latencyMs: 320,
      hasRoundScore: false,
      mapTotal: 2,
      roundTotal: 0,
    }
    const gammaWithRounds: ScoreCandidate = {
      source: 'gamma-fast',
      score: '11-11|1-1|Bo3',
      period: '3/3',
      elapsed: null,
      homeTeam: null,
      awayTeam: null,
      live: true,
      ended: false,
      gameId: 1817121,
      latencyMs: 490,
      hasRoundScore: true,
      mapTotal: 2,
      roundTotal: 22,
    }

    expect(pickWinningScoreCandidate([pandaMapOnly, gammaWithRounds])?.source).toBe('gamma-fast')
  })

  it('breaks equal map/round ties by fastest response latency', () => {
    const slow: ScoreCandidate = {
      source: 'gamma-fast',
      score: '12-11|1-1|Bo3',
      period: '3/3',
      elapsed: null,
      homeTeam: null,
      awayTeam: null,
      live: true,
      ended: false,
      gameId: 1817121,
      latencyMs: 520,
      hasRoundScore: true,
      mapTotal: 2,
      roundTotal: 23,
    }
    const fast: ScoreCandidate = {
      ...slow,
      source: 'pandascore',
      latencyMs: 180,
    }

    expect(pickWinningScoreCandidate([slow, fast])?.source).toBe('pandascore')
  })
})
