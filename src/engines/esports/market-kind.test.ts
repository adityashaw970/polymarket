import { describe, expect, it } from 'vitest'
import {
  assessMarketLifecycle,
  extractOutcomeLine,
  parseEsportsMarketKind,
  resolveOutcomeSide,
  type MarketKindInput,
} from './market-kind'

describe('parseEsportsMarketKind — 30+ real Polymarket esports titles', () => {
  const cases: Array<{
    label: string
    input: MarketKindInput
    expectedK: string
    assert?: (kind: ReturnType<typeof parseEsportsMarketKind>['kind']) => void
  }> = [
    // ── Match Winners ──
    {
      label: 'CS2 BO3 Match Winner',
      input: {
        marketTitle: 'Counter-Strike: Team Falcons vs 100 Thieves (BO3) - PGL Major Singapore Stage 3',
        question: 'Counter-Strike: Team Falcons vs 100 Thieves (BO3)',
      },
      expectedK: 'MATCH_WINNER',
    },
    {
      label: 'Valorant Match Winner with groupItemTitle',
      input: {
        marketTitle: 'VALORANT: Sentinels vs Fnatic (BO3)',
        groupItemTitle: 'Match Winner',
        sportsMarketType: 'moneyline',
      },
      expectedK: 'MATCH_WINNER',
    },
    {
      label: 'LoL BO5 Match Winner',
      input: {
        marketTitle: 'League of Legends: T1 vs Gen.G (BO5) - LCK Finals',
        question: 'T1 vs Gen.G',
      },
      expectedK: 'MATCH_WINNER',
    },
    {
      label: 'Dota 2 Match Winner',
      input: {
        marketTitle: 'Dota 2: Team Liquid vs Gaimin Gladiators (BO3)',
        question: 'Match Winner: Team Liquid vs Gaimin Gladiators',
      },
      expectedK: 'MATCH_WINNER',
    },

    // ── Map Winners ──
    {
      label: 'Map 1 Winner',
      input: { marketTitle: 'Counter-Strike: Team Falcons vs 100 Thieves - Map 1 Winner' },
      expectedK: 'MAP_WINNER',
      assert: (k) => expect(k).toEqual({ k: 'MAP_WINNER', map: 1 }),
    },
    {
      label: 'Map 2 Winner',
      input: { marketTitle: 'Map 2 Winner: Vitality vs FaZe', sportsMarketType: 'map_winner' },
      expectedK: 'MAP_WINNER',
      assert: (k) => expect(k).toEqual({ k: 'MAP_WINNER', map: 2 }),
    },
    {
      label: 'Map 3 Winner (short title)',
      input: { marketTitle: 'Team Falcons vs 100 Thieves - Map 3', groupItemTitle: 'Map 3' },
      expectedK: 'MAP_WINNER',
      assert: (k) => expect(k).toEqual({ k: 'MAP_WINNER', map: 3 }),
    },
    {
      label: 'LoL Game 4 Winner',
      input: { marketTitle: 'T1 vs Gen.G - Game 4 Winner' },
      expectedK: 'MAP_WINNER',
      assert: (k) => expect(k).toEqual({ k: 'MAP_WINNER', map: 4 }),
    },
    {
      label: '2nd Map Winner ordinal',
      input: { marketTitle: '2nd Map Winner: NAVI vs G2' },
      expectedK: 'MAP_WINNER',
      assert: (k) => expect(k).toEqual({ k: 'MAP_WINNER', map: 2 }),
    },

    // ── Round Handicaps (THE SCREENSHOT-3 BUG REGRESSION CASES) ──
    {
      label: 'Screenshot 3: Map 1 Rounds Handicap (-6.5)',
      input: {
        marketTitle: 'Map 1 Rounds Handicap: Team Falcons (-6.5) vs 100 Thieves (+6.5)',
        question: 'Map 1 Rounds Handicap: Team Falcons (-6.5) vs 100 Thieves (+6.5)',
        sportsMarketType: 'spreads', // Generic Gamma type MUST NOT hijack this into SERIES_HANDICAP!
      },
      expectedK: 'ROUND_HANDICAP',
      assert: (k) => {
        expect(k.k).toBe('ROUND_HANDICAP')
        if (k.k === 'ROUND_HANDICAP') {
          expect(k.map).toBe(1)
          expect(k.line).toBe(-6.5)
          expect(k.team).toBe('Team Falcons')
        }
      },
    },
    {
      label: 'Screenshot 3: Map 2 Rounds Handicap (-3.5)',
      input: { marketTitle: 'Map 2 Rounds Handicap: 100 Thieves (-3.5) vs Team Falcons (+3.5)' },
      expectedK: 'ROUND_HANDICAP',
      assert: (k) => {
        if (k.k === 'ROUND_HANDICAP') {
          expect(k.map).toBe(2)
          expect(k.line).toBe(-3.5)
          expect(k.team).toBe('100 Thieves')
        }
      },
    },
    {
      label: 'Screenshot 3: Map 2 Rounds Handicap (-9.5)',
      input: { marketTitle: 'Map 2 Rounds Handicap: 100 Thieves (-9.5) vs Team Falcons (+9.5)' },
      expectedK: 'ROUND_HANDICAP',
      assert: (k) => {
        if (k.k === 'ROUND_HANDICAP') {
          expect(k.map).toBe(2)
          expect(k.line).toBe(-9.5)
        }
      },
    },
    {
      label: 'Screenshot 3: Map 3 Rounds Handicap (-3.5)',
      input: { marketTitle: 'Map 3 Rounds Handicap: Team Falcons (-3.5) vs 100 Thieves (+3.5)' },
      expectedK: 'ROUND_HANDICAP',
      assert: (k) => {
        if (k.k === 'ROUND_HANDICAP') {
          expect(k.map).toBe(3)
          expect(k.line).toBe(-3.5)
        }
      },
    },
    {
      label: 'Map 1 Round Spread without word "handicap"',
      input: { marketTitle: 'Map 1 Round Spread: Vitality (-2.5) vs MOUZ (+2.5)' },
      expectedK: 'ROUND_HANDICAP',
      assert: (k) => {
        if (k.k === 'ROUND_HANDICAP') {
          expect(k.map).toBe(1)
          expect(k.line).toBe(-2.5)
        }
      },
    },
    {
      label: 'Map-scoped handicap without word "rounds" (still NOT series handicap!)',
      input: { marketTitle: 'Map 2 Handicap: Spirit (-4.5) vs Aurora (+4.5)' },
      expectedK: 'ROUND_HANDICAP',
      assert: (k) => {
        if (k.k === 'ROUND_HANDICAP') {
          expect(k.map).toBe(2)
          expect(k.line).toBe(-4.5)
        }
      },
    },
    {
      label: 'Match Total Rounds Handicap (-5.5)',
      input: { marketTitle: 'Match Rounds Handicap: NAVI (-5.5) vs FaZe (+5.5)' },
      expectedK: 'ROUND_HANDICAP',
      assert: (k) => {
        if (k.k === 'ROUND_HANDICAP') {
          expect(k.map).toBeNull()
          expect(k.line).toBe(-5.5)
        }
      },
    },

    // ── Series Handicaps (±1.5 / ±2.5 Maps) ──
    {
      label: 'Series Map Handicap (-1.5)',
      input: { marketTitle: 'Map Handicap: Team Falcons (-1.5) vs 100 Thieves (+1.5)' },
      expectedK: 'SERIES_HANDICAP',
      assert: (k) => {
        if (k.k === 'SERIES_HANDICAP') {
          expect(k.line).toBe(-1.5)
          expect(k.team).toBe('Team Falcons')
        }
      },
    },
    {
      label: 'Series Handicap (+1.5) with structured type',
      input: {
        marketTitle: 'Series Handicap: Underdog (+1.5)',
        sportsMarketType: 'series_handicap',
        line: 1.5,
      },
      expectedK: 'SERIES_HANDICAP',
      assert: (k) => {
        if (k.k === 'SERIES_HANDICAP') expect(k.line).toBe(1.5)
      },
    },
    {
      label: 'Bo5 Map Handicap (-2.5)',
      input: { marketTitle: 'Maps Handicap: T1 (-2.5) vs BLG (+2.5)' },
      expectedK: 'SERIES_HANDICAP',
      assert: (k) => {
        if (k.k === 'SERIES_HANDICAP') expect(k.line).toBe(-2.5)
      },
    },
    {
      label: '2-0 Sweep wording',
      input: { marketTitle: 'Will Vitality win 2-0 vs FaZe?' },
      expectedK: 'SERIES_HANDICAP',
      assert: (k) => {
        if (k.k === 'SERIES_HANDICAP') expect(k.line).toBe(-1.5)
      },
    },

    // ── Total Maps O/U ──
    {
      label: 'Bo3 Total Maps Over/Under 2.5',
      input: { marketTitle: 'Total Maps Over/Under 2.5', question: 'Over 2.5 Maps' },
      expectedK: 'TOTAL_MAPS',
      assert: (k) => expect(k).toEqual({ k: 'TOTAL_MAPS', line: 2.5 }),
    },
    {
      label: 'Bo3 Maps O/U 2.5 with Over/Under outcomes',
      input: {
        marketTitle: 'Counter-Strike: Falcons vs 100 Thieves - O/U 2.5 Maps',
        outcomes: ['Over 2.5', 'Under 2.5'],
      },
      expectedK: 'TOTAL_MAPS',
      assert: (k) => expect(k).toEqual({ k: 'TOTAL_MAPS', line: 2.5 }),
    },
    {
      label: 'Bo5 Total Games O/U 3.5',
      input: { marketTitle: 'Total Games O/U 3.5: T1 vs Gen.G' },
      expectedK: 'TOTAL_MAPS',
      assert: (k) => expect(k).toEqual({ k: 'TOTAL_MAPS', line: 3.5 }),
    },
    {
      label: 'Bo5 Total Maps 4.5 structured',
      input: { marketTitle: 'Total Maps', sportsMarketType: 'total_maps', line: 4.5 },
      expectedK: 'TOTAL_MAPS',
      assert: (k) => expect(k).toEqual({ k: 'TOTAL_MAPS', line: 4.5 }),
    },

    // ── Total Rounds ──
    {
      label: 'Map 1 Total Rounds O/U 21.5',
      input: { marketTitle: 'Map 1 Total Rounds O/U 21.5' },
      expectedK: 'TOTAL_ROUNDS',
      assert: (k) => expect(k).toEqual({ k: 'TOTAL_ROUNDS', map: 1, line: 21.5 }),
    },
    {
      label: 'Map 3 Over/Under 20.5 Rounds',
      input: { marketTitle: 'Map 3 Over/Under 20.5 Rounds: Falcons vs 100T' },
      expectedK: 'TOTAL_ROUNDS',
      assert: (k) => expect(k).toEqual({ k: 'TOTAL_ROUNDS', map: 3, line: 20.5 }),
    },
    {
      label: 'Map 2 O/U 21.5 without word "rounds"',
      input: { marketTitle: 'Map 2 O/U 21.5', outcomes: ['Over', 'Under'] },
      expectedK: 'TOTAL_ROUNDS',
      assert: (k) => expect(k).toEqual({ k: 'TOTAL_ROUNDS', map: 2, line: 21.5 }),
    },

    // ── Kills / Objectives / Pistol / OT / Other ──
    {
      label: 'LoL Game 1 Kill Handicap (-4.5)',
      input: { marketTitle: 'Game 1 Kill Handicap: T1 (-4.5) vs Gen.G (+4.5)' },
      expectedK: 'KILL_HANDICAP',
      assert: (k) => {
        if (k.k === 'KILL_HANDICAP') {
          expect(k.map).toBe(1)
          expect(k.line).toBe(-4.5)
        }
      },
    },
    {
      label: 'Dota 2 Map 2 Total Kills O/U 48.5',
      input: { marketTitle: 'Map 2 Total Kills O/U 48.5' },
      expectedK: 'TOTAL_KILLS',
      assert: (k) => expect(k).toEqual({ k: 'TOTAL_KILLS', map: 2, line: 48.5 }),
    },
    {
      label: 'CS2 Map 1 2nd Half Pistol Round Winner',
      input: { marketTitle: 'Map 1 2nd Half Pistol Round Winner' },
      expectedK: 'PISTOL',
      assert: (k) => expect(k).toEqual({ k: 'PISTOL', map: 1, half: 2 }),
    },
    {
      label: 'LoL Game 2 First Blood',
      input: { marketTitle: 'Game 2 First Blood: T1 vs Gen.G' },
      expectedK: 'FIRST_BLOOD',
      assert: (k) => expect(k).toEqual({ k: 'FIRST_BLOOD', map: 2 }),
    },
    {
      label: 'Dota 2 Map 1 First Roshan',
      input: { marketTitle: 'Map 1 First Roshan: Liquid vs Spirit' },
      expectedK: 'FIRST_BLOOD',
      assert: (k) => expect(k).toEqual({ k: 'FIRST_BLOOD', map: 1 }),
    },
    {
      label: 'CS2 Map 3 Overtime',
      input: { marketTitle: 'Will Map 3 go to Overtime?' },
      expectedK: 'OVERTIME',
      assert: (k) => expect(k).toEqual({ k: 'OVERTIME', map: 3 }),
    },
    {
      label: 'Unknown prop safely falls back to OTHER',
      input: { marketTitle: 'Will there be a knife kill in the match?' },
      expectedK: 'OTHER',
    },
    {
      label: 'Exact Score prop safely falls back to OTHER',
      input: { marketTitle: 'Exact Score: Team Falcons vs 100 Thieves' },
      expectedK: 'OTHER',
    },
  ]

  for (const tc of cases) {
    it(tc.label, () => {
      const parsed = parseEsportsMarketKind(tc.input)
      expect(parsed.kind.k).toBe(tc.expectedK)
      tc.assert?.(parsed.kind)
    })
  }
})

describe('resolveOutcomeSide & extractOutcomeLine', () => {
  it('resolves team outcomes even with handicap lines and "Team" prefix', () => {
    expect(
      resolveOutcomeSide({ outcomeName: 'Team Falcons (-1.5)', teamAName: 'Falcons', teamBName: '100 Thieves' }),
    ).toBe('TEAM_A')
    expect(
      resolveOutcomeSide({ outcomeName: '100 Thieves (+6.5)', teamAName: 'Team Falcons', teamBName: '100 Thieves' }),
    ).toBe('TEAM_B')
    expect(extractOutcomeLine('Team Falcons (-6.5)')).toBe(-6.5)
    expect(extractOutcomeLine('100 Thieves (+6.5)')).toBe(6.5)
  })

  it('resolves Over/Under and Yes/No tokens cleanly', () => {
    expect(resolveOutcomeSide({ outcomeName: 'Over 2.5' })).toBe('OVER')
    expect(resolveOutcomeSide({ outcomeName: 'Under 2.5' })).toBe('UNDER')
    expect(resolveOutcomeSide({ outcomeName: 'Yes' })).toBe('YES')
    expect(resolveOutcomeSide({ outcomeName: 'No' })).toBe('NO')
  })
})

describe('assessMarketLifecycle', () => {
  it('marks finished maps as SETTLING when live on Map 3', () => {
    const res = assessMarketLifecycle({
      kind: { k: 'ROUND_HANDICAP', map: 1, team: 'Team Falcons', line: -6.5 },
      bestBid: 0.999,
      bestAsk: 1.0,
      midpoint: 0.9995,
      activeMapNumber: 3,
      mapScore: [1, 1],
      bestOf: 3,
    })
    expect(res.state).toBe('SETTLING')
  })

  it('marks Map 2 as SETTLING even if book has not pinned to 99.9c yet', () => {
    const res = assessMarketLifecycle({
      kind: { k: 'MAP_WINNER', map: 2 },
      bestBid: 0.92,
      bestAsk: 0.95,
      midpoint: 0.935,
      activeMapNumber: 3,
      mapScore: [1, 1],
      bestOf: 3,
    })
    expect(res.state).toBe('SETTLING')
    expect(res.reason).toContain('Map 2 already finished')
  })

  it('marks Bo3 O/U 2.5 Maps and ±1.5 Series Handicap as SETTLING at 1-1', () => {
    const total = assessMarketLifecycle({
      kind: { k: 'TOTAL_MAPS', line: 2.5 },
      bestBid: 0.96,
      bestAsk: 0.98,
      midpoint: 0.97,
      activeMapNumber: 3,
      mapScore: [1, 1],
      bestOf: 3,
    })
    expect(total.state).toBe('SETTLING')

    const hcp = assessMarketLifecycle({
      kind: { k: 'SERIES_HANDICAP', team: 'Team Falcons', line: -1.5 },
      bestBid: 0.03,
      bestAsk: 0.05,
      midpoint: 0.04,
      activeMapNumber: 3,
      mapScore: [1, 1],
      bestOf: 3,
    })
    expect(hcp.state).toBe('SETTLING')
  })

  it('marks UMA proposed/resolved markets as SETTLING', () => {
    const res = assessMarketLifecycle({
      kind: { k: 'MATCH_WINNER' },
      umaResolutionStatus: 'proposed',
      bestBid: 0.95,
      bestAsk: 0.97,
      midpoint: 0.96,
    })
    expect(res.state).toBe('SETTLING')
    expect(res.reason).toContain('UMA')
  })

  it('keeps active Map 3 round handicap ACTIVE when book is healthy', () => {
    const res = assessMarketLifecycle({
      kind: { k: 'ROUND_HANDICAP', map: 3, team: 'Team Falcons', line: -3.5 },
      bestBid: 0.28,
      bestAsk: 0.30,
      midpoint: 0.29,
      activeMapNumber: 3,
      mapScore: [1, 1],
      bestOf: 3,
    })
    expect(res.state).toBe('ACTIVE')
  })
})
