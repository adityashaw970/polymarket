import { describe, expect, it } from 'vitest'
import {
  valorantWinProbability,
  mobaWinProbability,
  esportsMatchWinProb,
  type LiveMatch,
} from './esports-connector'

describe('valorantWinProbability', () => {
  it('returns 1 or 0 on finished regulation/OT scores', () => {
    expect(valorantWinProbability(13, 5)).toBe(1)
    expect(valorantWinProbability(5, 13)).toBe(0)
    expect(valorantWinProbability(14, 12)).toBe(1)
    expect(valorantWinProbability(12, 14)).toBe(0)
  })

  it('reflects strong round leads instead of returning 50%', () => {
    const pLead = valorantWinProbability(11, 4, 'CT', 'Ascent')
    const pTrail = valorantWinProbability(4, 11, 'T', 'Ascent')
    expect(pLead).toBeGreaterThan(0.92)
    expect(pTrail).toBeLessThan(0.08)
  })

  it('prices win-by-2 OT at 12-12 near 0.5 and 13-12 > 0.7', () => {
    const deuce = valorantWinProbability(12, 12, 'CT', 'Haven')
    const adv = valorantWinProbability(13, 12, 'CT', 'Haven')
    expect(deuce).toBeGreaterThan(0.45)
    expect(deuce).toBeLessThan(0.55)
    expect(adv).toBeGreaterThan(0.70)
  })
})

describe('mobaWinProbability', () => {
  it('increases monotonically with gold lead', () => {
    const even = mobaWinProbability('lol', 0, 1200)
    const ahead = mobaWinProbability('lol', 5000, 1200)
    const stomp = mobaWinProbability('lol', 10000, 1500)
    expect(even).toBeCloseTo(0.5, 2)
    expect(ahead).toBeGreaterThan(0.8)
    expect(stomp).toBeGreaterThan(ahead)
  })
})

describe('esportsMatchWinProb', () => {
  it('uses Valorant MR12 round score inside Bo3 series probability', () => {
    const baseMatch: LiveMatch = {
      matchId: 'val-1',
      source: 'bo3',
      game: 'valorant',
      tournament: 'VCT',
      teamA: 'MF TEAM',
      teamB: 'Young',
      bestOf: 3,
      mapScore: [1, 1], // tied 1-1 in Map 3
      currentMap: 'Ascent',
      currentMapNumber: 3,
      roundScore: [11, 5],
      currentRound: 17,
      maxRoundsPerHalf: 12,
      roundsToWin: 13,
      phase: 'live',
      teamASide: 'CT',
      dataTimestamp: Date.now(),
      dataAgeMs: 500,
      winProbTeamA: 0.5,
      streamUrl: null,
    }
    const prob = esportsMatchWinProb(baseMatch)
    expect(prob).toBeGreaterThan(0.90)
  })
})
