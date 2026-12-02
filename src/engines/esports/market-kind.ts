// ============================================================================
// TYPED ESPORTS MARKET PARSER & LIFECYCLE CLASSIFIER
// ============================================================================
// Replaces fragile ad-hoc regexes (where `/handicap/` matched "Map 1 Rounds
// Handicap" and applied a 2-0 series-sweep probability!) with a deterministic,
// precedence-ordered parser that inspects structured Gamma API fields first
// and falls back to strictly anchored title/question patterns.
//
// Design rule: unknown market kinds return `{ k: 'OTHER' }` and MUST NEVER
// receive a structural fair probability from the series tree.
// ============================================================================

export type MarketKind =
  | { k: 'MATCH_WINNER' }
  | { k: 'MAP_WINNER'; map: number }
  | { k: 'SERIES_HANDICAP'; team: string | null; line: number }
  | { k: 'TOTAL_MAPS'; line: number }
  | { k: 'ROUND_HANDICAP'; map: number | null; team: string | null; line: number }
  | { k: 'TOTAL_ROUNDS'; map: number | null; line: number }
  | { k: 'KILL_HANDICAP'; map: number | null; team: string | null; line: number }
  | { k: 'TOTAL_KILLS'; map: number | null; line: number }
  | { k: 'PISTOL'; map: number | null; half: 1 | 2 | null }
  | { k: 'FIRST_BLOOD'; map: number | null }
  | { k: 'OVERTIME'; map: number | null }
  | { k: 'OTHER' }

export type MarketKindTag = MarketKind['k']

export type ParseConfidence = 'STRUCTURED' | 'REGEX' | 'FALLBACK'

export interface ParsedMarketKind {
  kind: MarketKind
  confidence: ParseConfidence
  /** Human-readable label for UI badges, e.g. "MAP 3", "MAP 1 ROUNDS", "SERIES -1.5". */
  badge: string
  /** Diagnostic note recording which metadata field or pattern classified this market. */
  source: string
}

export interface MarketKindInput {
  marketTitle?: string | null
  question?: string | null
  groupItemTitle?: string | null
  sportsMarketType?: string | null
  line?: number | null
  outcomes?: string[] | null
}

export type OutcomeSide = 'TEAM_A' | 'TEAM_B' | 'OVER' | 'UNDER' | 'YES' | 'NO' | 'UNKNOWN'

export type MarketLifecycleState = 'ACTIVE' | 'SETTLING' | 'RESOLVED' | 'ILLIQUID'

export interface LifecycleAssessment {
  state: MarketLifecycleState
  reason: string | null
}

// ---------------------------------------------------------------------------
// Text Normalization Helpers
// ---------------------------------------------------------------------------

function clean(s?: string | null): string {
  return (s ?? '').replace(/\s+/g, ' ').trim()
}

function normalizeTeamKey(s?: string | null): string {
  return (s ?? '')
    .toLowerCase()
    // Strip trailing handicap numbers like "(-1.5)", "(+6.5)", "-1.5"
    .replace(/\([+-]?\d+(?:\.\d+)?\)/g, '')
    .replace(/\b[+-]\d+(?:\.\d+)?\b/g, '')
    // Strip common esports prefixes/suffixes
    .replace(/\b(team|esports|gaming|club|gg)\b/g, '')
    .replace(/[^a-z0-9]/g, '')
}

function extractMapNumber(text: string): number | null {
  const m =
    text.match(/\b(?:map|game)\s*#?\s*(\d+)\b/i) ??
    text.match(/\b(\d+)(?:st|nd|rd|th)\s+(?:map|game)\b/i)
  if (!m) return null
  const n = Number(m[1])
  return Number.isInteger(n) && n >= 1 && n <= 7 ? n : null
}

/**
 * Extract signed spread/handicap line like `(-6.5)`, `(+1.5)`, `-1.5`, `+3.5`.
 * Prefers parenthesized numbers first, then explicit +/- signed numbers.
 */
function extractSignedLine(text: string, fallbackLine?: number | null): number | null {
  // Match parenthesized signed number: (-6.5) or (+3.5)
  const paren = text.match(/\(([+-]\d+(?:\.\d+)?)\)/)
  if (paren) {
    const v = Number(paren[1])
    if (Number.isFinite(v)) return v
  }
  // Match standalone signed number (not preceded by a word char, not part of Bo3/2-0)
  const signed = text.match(/(?:^|[\s:(])([+-]\d+(?:\.\d+)?)(?=$|[\s),:])/)
  if (signed) {
    const v = Number(signed[1])
    if (Number.isFinite(v)) return v
  }
  if (fallbackLine != null && Number.isFinite(fallbackLine)) {
    return fallbackLine
  }
  return null
}

/** Extract an Over/Under numeric threshold like `2.5`, `21.5`, `26.5`. */
function extractTotalLine(text: string, fallbackLine?: number | null): number | null {
  const afterOu = text.match(/\b(?:o\/u|over\s*\/?\s*under|total\s+\w+\s*|over|under)\s*:?\s*(\d+(?:\.\d+)?)\b/i)
  if (afterOu) {
    const v = Number(afterOu[1])
    if (Number.isFinite(v)) return v
  }
  const beforeUnit = text.match(/\b(\d+\.\d+)\s*(?:maps?|games?|rounds?|kills?)\b/i)
  if (beforeUnit) {
    const v = Number(beforeUnit[1])
    if (Number.isFinite(v)) return v
  }
  const anyHalf = text.match(/\b(\d+\.5)\b/)
  if (anyHalf) {
    const v = Number(anyHalf[1])
    if (Number.isFinite(v)) return v
  }
  if (fallbackLine != null && Number.isFinite(fallbackLine)) {
    return Math.abs(fallbackLine)
  }
  return null
}

/** Extract the team explicitly tied to a handicap line, e.g. "Team Falcons (-6.5)" -> "Team Falcons". */
function extractHandicapTeam(text: string): string | null {
  // e.g. "Map 1 Rounds Handicap: Team Falcons (-6.5) vs 100 Thieves (+6.5)"
  const afterColon = text.includes(':') ? text.slice(text.indexOf(':') + 1) : text
  const m = afterColon.match(/([A-Za-z0-9][A-Za-z0-9 .'-]{1,40}?)\s*\([+-]\d+(?:\.\d+)?\)/)
  if (m) return m[1].trim()
  const m2 = afterColon.match(/([A-Za-z0-9][A-Za-z0-9 .'-]{1,40}?)\s+[+-]\d+(?:\.\d+)?\b/)
  if (m2) return m2[1].trim()
  return null
}

/** Format a compact UI badge for any parsed MarketKind. */
export function formatMarketKindBadge(kind: MarketKind): string {
  switch (kind.k) {
    case 'MATCH_WINNER':
      return 'MATCH'
    case 'MAP_WINNER':
      return `MAP ${kind.map}`
    case 'SERIES_HANDICAP':
      return `SERIES ${kind.line > 0 ? '+' : ''}${kind.line}`
    case 'TOTAL_MAPS':
      return `O/U ${kind.line} MAPS`
    case 'ROUND_HANDICAP':
      return `${kind.map != null ? `M${kind.map} ` : ''}ROUNDS ${kind.line > 0 ? '+' : ''}${kind.line}`
    case 'TOTAL_ROUNDS':
      return `${kind.map != null ? `M${kind.map} ` : ''}O/U ${kind.line} RDS`
    case 'KILL_HANDICAP':
      return `${kind.map != null ? `M${kind.map} ` : ''}KILLS ${kind.line > 0 ? '+' : ''}${kind.line}`
    case 'TOTAL_KILLS':
      return `${kind.map != null ? `M${kind.map} ` : ''}O/U ${kind.line} KILLS`
    case 'PISTOL':
      return `${kind.map != null ? `M${kind.map} ` : ''}PISTOL${kind.half ? ` H${kind.half}` : ''}`
    case 'FIRST_BLOOD':
      return `${kind.map != null ? `M${kind.map} ` : ''}1ST OBJ`
    case 'OVERTIME':
      return `${kind.map != null ? `M${kind.map} ` : ''}OT`
    case 'OTHER':
      return 'OTHER'
  }
}

// ---------------------------------------------------------------------------
// Primary Typed Parser
// ---------------------------------------------------------------------------

/**
 * Deterministically classify a Polymarket esports market into a strict `MarketKind`.
 *
 * Precedence:
 *   1. Structured Gamma `sportsMarketType` (cross-checked against title/groupItemTitle
 *      so generic types like `spreads` or `totals` still separate rounds vs maps vs kills).
 *   2. Specific sub-market patterns (first blood, pistol, overtime, round handicap,
 *      total rounds, kill handicap, total kills) BEFORE series-level patterns.
 *   3. Series-level patterns (total maps, series handicap, map winner, match winner).
 *   4. Fallback `{ k: 'OTHER' }` — never receives a structural fair value.
 */
export function parseEsportsMarketKind(input: MarketKindInput): ParsedMarketKind {
  const title = clean(input.marketTitle)
  const question = clean(input.question)
  const groupItem = clean(input.groupItemTitle)
  const sportsType = clean(input.sportsMarketType).toLowerCase()
  const outcomesText = (input.outcomes ?? []).join(' ')

  // Prefer the most specific descriptor for sub-market inspection, while keeping combined context
  const primaryText = [groupItem, title, question].filter(Boolean).join(' | ')
  const lower = primaryText.toLowerCase()
  const mapNum = extractMapNumber(groupItem) ?? extractMapNumber(title) ?? extractMapNumber(question)

  const hasRoundsWord = /\brounds?\b/i.test(lower)
  const hasKillsWord = /\bkills?\b/i.test(lower)
  const hasMapsWord = /\b(?:maps?|games?)\b/i.test(lower)
  const hasHandicapWord = /\b(?:handicap|spread)\b/i.test(lower) || /\([+-]\d+(?:\.\d+)?\)/.test(primaryText)
  const hasTotalWord = /\b(?:o\/u|over\s*\/?\s*under|total)\b/i.test(lower) ||
    (/\bover\b/i.test(outcomesText) && /\bunder\b/i.test(outcomesText))

  const wrap = (kind: MarketKind, confidence: ParseConfidence, source: string): ParsedMarketKind => ({
    kind,
    confidence,
    badge: formatMarketKindBadge(kind),
    source,
  })

  // ── Tier 1: Structured Gamma sportsMarketType (with unit cross-check) ────
  if (sportsType) {
    if (/first[_\s-]?(?:blood|kill|tower|turret|dragon|baron|roshan|inhibitor)/.test(sportsType)) {
      return wrap({ k: 'FIRST_BLOOD', map: mapNum }, 'STRUCTURED', `sportsMarketType:${sportsType}`)
    }
    if (/pistol/.test(sportsType)) {
      const half = /\b(?:2nd|second)\b/i.test(lower) ? 2 : /\b(?:1st|first)\b/i.test(lower) ? 1 : null
      return wrap({ k: 'PISTOL', map: mapNum, half }, 'STRUCTURED', `sportsMarketType:${sportsType}`)
    }
    if (/overtime|\bot\b/.test(sportsType)) {
      return wrap({ k: 'OVERTIME', map: mapNum }, 'STRUCTURED', `sportsMarketType:${sportsType}`)
    }
    if (/round[s]?[_\s-]?(?:handicap|spread)/.test(sportsType)) {
      const line = extractSignedLine(primaryText, input.line)
      if (line != null) {
        return wrap(
          { k: 'ROUND_HANDICAP', map: mapNum, team: extractHandicapTeam(primaryText), line },
          'STRUCTURED',
          `sportsMarketType:${sportsType}`,
        )
      }
    }
    if (/total[_\s-]?rounds|round[s]?[_\s-]?total/.test(sportsType)) {
      const line = extractTotalLine(primaryText, input.line)
      if (line != null) {
        return wrap({ k: 'TOTAL_ROUNDS', map: mapNum, line }, 'STRUCTURED', `sportsMarketType:${sportsType}`)
      }
    }
    if (/kill[s]?[_\s-]?(?:handicap|spread)/.test(sportsType)) {
      const line = extractSignedLine(primaryText, input.line)
      if (line != null) {
        return wrap(
          { k: 'KILL_HANDICAP', map: mapNum, team: extractHandicapTeam(primaryText), line },
          'STRUCTURED',
          `sportsMarketType:${sportsType}`,
        )
      }
    }
    if (/total[_\s-]?kills|kill[s]?[_\s-]?total/.test(sportsType)) {
      const line = extractTotalLine(primaryText, input.line)
      if (line != null) {
        return wrap({ k: 'TOTAL_KILLS', map: mapNum, line }, 'STRUCTURED', `sportsMarketType:${sportsType}`)
      }
    }
    if (/(?:series|map|match)[_\s-]?(?:handicap|spread)/.test(sportsType) && !hasRoundsWord && !hasKillsWord && mapNum == null) {
      const line = extractSignedLine(primaryText, input.line)
      if (line != null && (Math.abs(line) === 1.5 || Math.abs(line) === 2.5)) {
        return wrap(
          { k: 'SERIES_HANDICAP', team: extractHandicapTeam(primaryText), line },
          'STRUCTURED',
          `sportsMarketType:${sportsType}`,
        )
      }
    }
    if (/total[_\s-]?(?:maps|games)/.test(sportsType) && !hasRoundsWord && !hasKillsWord) {
      const line = extractTotalLine(primaryText, input.line)
      if (line != null && line <= 5.5) {
        return wrap({ k: 'TOTAL_MAPS', line }, 'STRUCTURED', `sportsMarketType:${sportsType}`)
      }
    }
    if (/(?:map|game)[_\s-]?winner/.test(sportsType) && mapNum != null && !hasRoundsWord && !hasKillsWord && !hasHandicapWord && !hasTotalWord) {
      return wrap({ k: 'MAP_WINNER', map: mapNum }, 'STRUCTURED', `sportsMarketType:${sportsType}`)
    }
    if (/(?:moneyline|match[_\s-]?winner|winner)/.test(sportsType) && mapNum == null && !hasRoundsWord && !hasKillsWord && !hasHandicapWord && !hasTotalWord) {
      return wrap({ k: 'MATCH_WINNER' }, 'STRUCTURED', `sportsMarketType:${sportsType}`)
    }
  }

  // ── Tier 2: Specific sub-market patterns (checked BEFORE series patterns) ─

  // 2a. First objective / first blood / first kill / first tower / first dragon / first baron / roshan
  if (/\b(?:first\s+(?:blood|kill|tower|turret|dragon|drake|baron|roshan|inhibitor|to\s+\d+)|1st\s+(?:blood|kill|tower|dragon))\b/i.test(lower)) {
    return wrap({ k: 'FIRST_BLOOD', map: mapNum }, 'REGEX', 'pattern:first_objective')
  }

  // 2b. Pistol round markets
  if (/\bpistol(?:\s+round)?\b/i.test(lower)) {
    const half = /\b(?:2nd|second|round\s*13)\b/i.test(lower)
      ? 2
      : /\b(?:1st|first|round\s*1)\b/i.test(lower)
        ? 1
        : null
    return wrap({ k: 'PISTOL', map: mapNum, half }, 'REGEX', 'pattern:pistol')
  }

  // 2c. Overtime markets
  if (/\b(?:overtime|go\s+to\s+ot|will\s+.*\bot\b)\b/i.test(lower)) {
    return wrap({ k: 'OVERTIME', map: mapNum }, 'REGEX', 'pattern:overtime')
  }

  // 2d. Round Handicap (MUST run before series handicap!)
  // Matches: "Map 1 Rounds Handicap: Team Falcons (-6.5) vs 100 Thieves (+6.5)",
  //          "Map 2 Round Spread (-3.5)", "Match Rounds Handicap (-5.5)",
  //          or any map-scoped handicap with a line (e.g. "Map 1 Handicap (-4.5)").
  if (hasRoundsWord && hasHandicapWord) {
    const line = extractSignedLine(primaryText, input.line)
    if (line != null) {
      return wrap(
        { k: 'ROUND_HANDICAP', map: mapNum, team: extractHandicapTeam(primaryText), line },
        'REGEX',
        'pattern:round_handicap',
      )
    }
  }

  // 2e. Total Rounds (O/U rounds)
  if (hasRoundsWord && hasTotalWord) {
    const line = extractTotalLine(primaryText, input.line)
    if (line != null) {
      return wrap({ k: 'TOTAL_ROUNDS', map: mapNum, line }, 'REGEX', 'pattern:total_rounds')
    }
  }

  // 2f. Kill Handicap (LoL / Dota / CS2 kills)
  if (hasKillsWord && hasHandicapWord) {
    const line = extractSignedLine(primaryText, input.line)
    if (line != null) {
      return wrap(
        { k: 'KILL_HANDICAP', map: mapNum, team: extractHandicapTeam(primaryText), line },
        'REGEX',
        'pattern:kill_handicap',
      )
    }
  }

  // 2g. Total Kills (O/U kills)
  if (hasKillsWord && hasTotalWord) {
    const line = extractTotalLine(primaryText, input.line)
    if (line != null) {
      return wrap({ k: 'TOTAL_KILLS', map: mapNum, line }, 'REGEX', 'pattern:total_kills')
    }
  }

  // 2h. Map-scoped handicap without the word "rounds" or "kills" (e.g. "Map 2 Handicap: Vitality (-3.5)")
  // A handicap on a single specific Map N can NEVER be a series handicap (-1.5 maps)!
  if (mapNum != null && hasHandicapWord && !hasKillsWord) {
    const line = extractSignedLine(primaryText, input.line)
    if (line != null) {
      return wrap(
        { k: 'ROUND_HANDICAP', map: mapNum, team: extractHandicapTeam(primaryText), line },
        'REGEX',
        'pattern:map_scoped_handicap',
      )
    }
  }

  // 2i. Map-scoped total without explicit unit (e.g. "Map 1 O/U 21.5" -> rounds if >= 10)
  if (mapNum != null && hasTotalWord && !hasKillsWord) {
    const line = extractTotalLine(primaryText, input.line)
    if (line != null && line >= 10) {
      return wrap({ k: 'TOTAL_ROUNDS', map: mapNum, line }, 'REGEX', 'pattern:map_scoped_total_rounds')
    }
  }

  // ── Tier 3: Series-level & Map-winner markets ─────────────────────────────

  // 3a. Total Maps O/U (e.g., "Total Maps Over/Under 2.5", "O/U 2.5 Maps", "Games Total O/U 3.5")
  // Strictly requires no rounds/kills words and a valid series total line (1.5..5.5).
  if (!hasRoundsWord && !hasKillsWord && hasTotalWord && (hasMapsWord || /\b(?:2\.5|3\.5|4\.5)\b/.test(lower))) {
    const line = extractTotalLine(primaryText, input.line)
    if (line != null && line >= 1.5 && line <= 5.5 && mapNum == null) {
      return wrap({ k: 'TOTAL_MAPS', line }, 'REGEX', 'pattern:total_maps')
    }
  }

  // 3b. Series Handicap (strictly map-level: ±1.5 in Bo3/Bo5, ±2.5 in Bo5, or explicit 2-0 / 3-0 sweep)
  // NEVER matches if rounds, kills, or a specific Map N are mentioned.
  if (!hasRoundsWord && !hasKillsWord && mapNum == null) {
    const sweepMatch = lower.match(/\b(2[-:]0|3[-:]0|sweep)\b/)
    if (sweepMatch) {
      const line = sweepMatch[1].startsWith('3') ? -2.5 : -1.5
      return wrap(
        { k: 'SERIES_HANDICAP', team: extractHandicapTeam(primaryText), line },
        'REGEX',
        'pattern:series_sweep',
      )
    }

    if (hasHandicapWord) {
      const line = extractSignedLine(primaryText, input.line)
      if (line != null && (Math.abs(line) === 1.5 || Math.abs(line) === 2.5)) {
        return wrap(
          { k: 'SERIES_HANDICAP', team: extractHandicapTeam(primaryText), line },
          'REGEX',
          'pattern:series_handicap',
        )
      }
    }
  }

  // 3c. Single Map Winner (e.g., "Map 1 Winner", "Counter-Strike: X vs Y - Map 3", "Game 2 Winner")
  if (mapNum != null && !hasRoundsWord && !hasKillsWord && !hasHandicapWord && !hasTotalWord) {
    return wrap({ k: 'MAP_WINNER', map: mapNum }, 'REGEX', 'pattern:map_winner')
  }

  // 3d. Match Winner / Moneyline
  // Only classify as MATCH_WINNER if free of prop/sub-market terms and either mentions match/series/bo3/bo5/vs/winner
  const hasOtherPropTerms =
    /\b(?:both\s+teams|exact\s+score|correct\s+score|mvp|ace|knife|odd\s*\/?\s*even|duration|time|minutes?|baron|dragon|tower|inhibitor|roshan|pentakill|quadrakill)\b/i.test(lower)

  if (
    mapNum == null &&
    !hasRoundsWord &&
    !hasKillsWord &&
    !hasHandicapWord &&
    !hasTotalWord &&
    !hasOtherPropTerms &&
    (/\b(?:match\s+winner|series\s+winner|moneyline|bo[357]|vs\.?)\b/i.test(lower) ||
      (groupItem !== '' && /^(?:match\s+winner|winner|moneyline)$/i.test(groupItem)))
  ) {
    return wrap({ k: 'MATCH_WINNER' }, 'REGEX', 'pattern:match_winner')
  }

  // ── Tier 4: Safe fallback ─────────────────────────────────────────────────
  return wrap({ k: 'OTHER' }, 'FALLBACK', 'unclassified')
}

// ---------------------------------------------------------------------------
// Outcome Side Resolution (Handles Team Names, Handicaps, Over/Under, Yes/No)
// ---------------------------------------------------------------------------

/**
 * Determine which side of a binary esports market a given outcome token represents.
 */
export function resolveOutcomeSide(params: {
  outcomeName: string
  teamAName?: string | null
  teamBName?: string | null
}): OutcomeSide {
  const raw = clean(params.outcomeName)
  const lower = raw.toLowerCase()

  if (/^over\b/i.test(lower)) return 'OVER'
  if (/^under\b/i.test(lower)) return 'UNDER'
  if (/^yes$/i.test(lower)) return 'YES'
  if (/^no$/i.test(lower)) return 'NO'

  const outKey = normalizeTeamKey(raw)
  const keyA = normalizeTeamKey(params.teamAName)
  const keyB = normalizeTeamKey(params.teamBName)

  if (outKey && keyA && (outKey === keyA || outKey.includes(keyA) || keyA.includes(outKey))) {
    // Disambiguate if both somehow match by checking exact/longer match
    if (keyB && (outKey === keyB || outKey.includes(keyB) || keyB.includes(outKey))) {
      return Math.abs(outKey.length - keyA.length) <= Math.abs(outKey.length - keyB.length)
        ? 'TEAM_A'
        : 'TEAM_B'
    }
    return 'TEAM_A'
  }
  if (outKey && keyB && (outKey === keyB || outKey.includes(keyB) || keyB.includes(outKey))) {
    return 'TEAM_B'
  }

  return 'UNKNOWN'
}

/**
 * Extract the explicit handicap line attached to an outcome label if present,
 * e.g. "Team Falcons (-1.5)" -> -1.5, "100 Thieves (+1.5)" -> +1.5.
 */
export function extractOutcomeLine(outcomeName: string): number | null {
  return extractSignedLine(outcomeName, null)
}

// ---------------------------------------------------------------------------
// Lifecycle & Settling Filter (§7.2 #2)
// ---------------------------------------------------------------------------

const SETTLED_UMA_STATES = new Set(['proposed', 'resolved', 'disputed', 'settled', 'finalized'])

export function assessMarketLifecycle(params: {
  kind: MarketKind
  active?: boolean
  closed?: boolean
  umaResolutionStatus?: string | null
  bestBid: number
  bestAsk: number
  midpoint: number
  activeMapNumber?: number | null
  mapScore?: [number, number] | null
  bestOf?: number | null
}): LifecycleAssessment {
  const {
    kind,
    active = true,
    closed = false,
    umaResolutionStatus,
    bestBid,
    bestAsk,
    midpoint,
    activeMapNumber,
    mapScore,
    bestOf = 3,
  } = params

  if (closed || !active) {
    return { state: 'RESOLVED', reason: 'Market closed or inactive' }
  }

  const uma = (umaResolutionStatus ?? '').toLowerCase().trim()
  if (uma && SETTLED_UMA_STATES.has(uma)) {
    return { state: 'SETTLING', reason: `UMA oracle status: ${uma}` }
  }

  // Book pinned at terminal 0/1 resolution boundary
  if (bestBid >= 0.985 || bestAsk <= 0.015 || midpoint >= 0.988 || midpoint <= 0.012) {
    return {
      state: 'SETTLING',
      reason: `Book pinned at terminal boundary (${(midpoint * 100).toFixed(1)}¢)`,
    }
  }

  // Map-specific market whose map has already finished
  const targetMap = 'map' in kind ? kind.map : null
  const mA = mapScore?.[0] ?? 0
  const mB = mapScore?.[1] ?? 0
  const completedMaps = mA + mB
  if (targetMap != null) {
    if (activeMapNumber != null && targetMap < activeMapNumber) {
      return {
        state: 'SETTLING',
        reason: `Map ${targetMap} already finished (live on Map ${activeMapNumber})`,
      }
    }
    if (activeMapNumber == null && completedMaps >= targetMap && completedMaps > 0) {
      return {
        state: 'SETTLING',
        reason: `Map ${targetMap} already completed (series ${mA}-${mB})`,
      }
    }
  }

  // Series-level markets already mathematically decided by map score
  const mapsToWin = Math.ceil((bestOf ?? 3) / 2)
  if (mA >= mapsToWin || mB >= mapsToWin) {
    return { state: 'SETTLING', reason: `Series finished (${mA}-${mB})` }
  }

  if (kind.k === 'TOTAL_MAPS') {
    // e.g. O/U 2.5 maps at 1-1 -> Map 3 is guaranteed/live, Over 2.5 has already hit
    if (completedMaps + 1 > kind.line && mA > 0 && mB > 0) {
      // Total maps played will be at least completedMaps + 1 (since neither team has won yet)
      if (completedMaps + 1 > kind.line) {
        return {
          state: 'SETTLING',
          reason: `Total Maps O/U ${kind.line} already decided at ${mA}-${mB}`,
        }
      }
    }
  }

  if (kind.k === 'SERIES_HANDICAP') {
    const absLine = Math.abs(kind.line)
    // In a Bo3 (mapsToWin = 2), -1.5 requires 2-0 sweep; if both teams have >= 1 map (1-1), -1.5 is dead / +1.5 has won.
    // In general: a team can cover -L iff maxPossibleMargin = mapsToWin - opponentMaps > L.
    // If NEITHER team can win by > absLine (i.e. both mA and mB satisfy mapsToWin - m <= absLine), the market is decided!
    const aCanCoverMinus = mapsToWin - mB > absLine
    const bCanCoverMinus = mapsToWin - mA > absLine
    if (!aCanCoverMinus && !bCanCoverMinus) {
      return {
        state: 'SETTLING',
        reason: `Series handicap ${kind.line > 0 ? '+' : ''}${kind.line} already decided at ${mA}-${mB}`,
      }
    }
  }

  // Illiquid / empty / one-sided book
  const spread = bestAsk - bestBid
  if (bestBid <= 0 || bestAsk >= 1 || spread > 0.25) {
    return {
      state: 'ILLIQUID',
      reason: spread > 0.25 ? `Spread too wide (${(spread * 100).toFixed(1)}¢)` : 'One-sided or empty book',
    }
  }

  return { state: 'ACTIVE', reason: null }
}
