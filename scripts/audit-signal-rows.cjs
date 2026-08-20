// Independent read of `data/signals.db` — a separate process, readOnly, so nothing
// here can be answered by the code that wrote the rows. The runner reports its own
// cadence; this checks the tape it left behind.
//
//   node scripts/audit-signal-rows.cjs [sinceMsOrIso]
//
// The cut matters. Rows written before the signal runner existed were sampled at
// route latency, so their flat 0/5 progress is an artefact of the cadence rather than
// a finding about any market, and mixing them into these totals hides the change.
// Defaults to the last hour.
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync('data/signals.db', { readOnly: true })

const arg = process.argv[2]
const CUT = arg == null
  ? Date.now() - 3_600_000
  : /^\d+$/.test(arg) ? Number(arg) : Date.parse(arg)
if (!Number.isFinite(CUT)) {
  console.error(`unparseable cut: ${arg}`)
  process.exit(1)
}
console.log('cut:', new Date(CUT).toISOString())

const cols = db.prepare('PRAGMA table_info(signals)').all().map((c) => c.name)
const G = cols.includes('gates_json') ? 'gates_json' : 'gatesJson'
const rows = db.prepare(`SELECT * FROM signals WHERE ts > ? ORDER BY ts`).all(CUT)

console.log('new signal rows:', rows.length)
if (rows.length === 0) process.exit(0)

const bump = (o, k) => { o[k] = (o[k] || 0) + 1 }
const prog = {}, kept = {}, dirs = {}, blocked = {}, by = {}
let best = 0, denom = null
const scores = []
const perToken = new Map()
let stalenessFails = 0, maxBookAge = 0, maxFeedAge = 0

for (const r of rows) {
  const g = JSON.parse(r[G])
  bump(prog, g.hysteresis.progress)
  // Bucketed by prefix, not by exact string: `score:24.7->43.1` is unique per row, so
  // counting raw values produced 300 keys of 1 and buried the reasons that repeat.
  bump(kept, (g.kept ?? '(none)').split(':')[0])
  bump(dirs, r.direction)
  bump(blocked, g.blockedBy ?? '(nothing blocking)')
  bump(by, g.by ?? '(none)')
  const [n, d] = g.hysteresis.progress.split('/').map(Number)
  if (n > best) best = n
  denom = d
  scores.push(r.score)
  const t = perToken.get(r.token_id ?? r.tokenId) ?? []
  t.push(r.ts)
  perToken.set(r.token_id ?? r.tokenId, t)

  const s = (g.gates ?? []).find((x) => x.g === 'staleness')
  if (s && !s.p) stalenessFails++
  maxBookAge = Math.max(maxBookAge, g.bookAgeMs ?? 0)
  maxFeedAge = Math.max(maxFeedAge, g.feedAgeMs ?? 0)
}

console.log('written by:      ', JSON.stringify(by))
console.log('progress reached:', JSON.stringify(prog), '-> best', `${best}/${denom}`)
console.log('kept reasons:    ', JSON.stringify(kept))
console.log('directions:      ', JSON.stringify(dirs))
console.log('blockedBy:       ', JSON.stringify(blocked))
console.log('acted rows:      ', rows.filter((r) => r.acted).length)

// Staleness. `kept: gate:*` counts how often the BLOCKING gate changed, which is the
// symptom that exposed the runner feeding per-token silence to a polled-book limit:
// the gate tripped whenever a market went quiet and cleared on the next tick.
console.log('\nstaleness blocks:', `${stalenessFails}/${rows.length}`)
console.log('blocking-gate changes:', kept.gate ?? 0)
console.log('max bookAgeMs:', maxBookAge, '(silence on ONE token — a calm market)')
console.log('max feedAgeMs:', maxFeedAge, '(silence on the SOCKET — what the gate reads)')

scores.sort((a, b) => a - b)
const q = (p) => scores[Math.min(scores.length - 1, Math.floor(p * scores.length))]
console.log(
  '\nscore distribution: min', scores[0].toFixed(1),
  ' p50', q(0.5).toFixed(1),
  ' p90', q(0.9).toFixed(1),
  ' p99', q(0.99).toFixed(1),
  ' max', scores[scores.length - 1].toFixed(1),
)
console.log('rows at or above enterScore 70:', scores.filter((s) => s >= 70).length)

// Rule 4: no row gap may exceed episodeGapMs, or the grader splits one live episode
// into two and the track record silently loses the join. The MAX is not the number to
// read — a process restart or a lease lapsing shows up here as a gap of however long
// the server was down, and neither is a keepalive failure. p99 is what the keepalive
// is responsible for.
const gaps = []
for (const [, ts] of perToken) {
  for (let i = 1; i < ts.length; i++) gaps.push(ts[i] - ts[i - 1])
}
gaps.sort((a, b) => a - b)
const gq = (p) => gaps.length === 0 ? 0 : gaps[Math.min(gaps.length - 1, Math.floor(p * gaps.length))]
console.log(
  '\ninter-row gap: p50', (gq(0.5) / 1000).toFixed(1) + 's',
  ' p99', (gq(0.99) / 1000).toFixed(1) + 's  <- the keepalive is responsible for this one',
  ' max', (gq(1) / 1000).toFixed(1) + 's  <- includes restarts and lease lapses',
)
console.log('tokens with rows:', perToken.size)
