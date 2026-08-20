// ============================================================================
// SNAPSHOT DENSITY — is the store actually recording at the claimed cadence?
// ============================================================================
// The signal design assumes a snapshot every 1-5s. The track record cannot score
// a single episode if the real gap exceeds its tolerance: with a 120s horizon and
// a 20s tolerance, a 52s gap means the nearest snapshot to "entry + 120s" can be
// 26s away, which is refused — so every episode reports "no dense enough book
// history" forever and the signal never gets validated.
//
// That failure is invisible from the dashboard, which shows a 1s refresh ring
// regardless. This prints the truth per token.
//
//   node scripts/snapshot-density.mjs
//
// Read the p50 gap column. If it is above the track record's tolerance
// (TRACK_RECORD_DEFAULTS.toleranceMs / 1000 = 20s), nothing can resolve and the
// cause is upstream latency, not the signal.

import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'

const DB_PATH =
  process.env.SIGNAL_DB_PATH || path.join(process.env.SIGNAL_DB_DIR || 'data', 'signals.db')

const TOLERANCE_S = 20

let db
try {
  db = new DatabaseSync(DB_PATH, { readOnly: true })
} catch (err) {
  console.error(`Cannot open ${DB_PATH}: ${err.message}`)
  process.exit(1)
}

const tokens = db.prepare(`
  SELECT token_id, COUNT(*) n, MIN(ts) lo, MAX(ts) hi
  FROM snapshots GROUP BY token_id HAVING n >= 2 ORDER BY n DESC
`).all()

if (tokens.length === 0) {
  console.log('No token has 2+ snapshots. Nothing can be measured yet.')
  process.exit(0)
}

const gapStmt = db.prepare(`SELECT ts FROM snapshots WHERE token_id = ? ORDER BY ts`)

console.log(`store: ${DB_PATH}`)
console.log(`refusing gaps over ${TOLERANCE_S}s (track record tolerance)\n`)
console.log('token          rows   span    p50 gap   p90 gap   scoreable')
console.log('─'.repeat(66))

let scoreableTokens = 0
const allGaps = []

for (const t of tokens) {
  const ts = gapStmt.all(t.token_id).map((r) => r.ts)
  const gaps = []
  for (let i = 1; i < ts.length; i++) gaps.push((ts[i] - ts[i - 1]) / 1000)
  gaps.sort((a, b) => a - b)
  allGaps.push(...gaps)

  const p = (q) => gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * q))]
  const p50 = p(0.5)
  const p90 = p(0.9)
  const ok = p50 <= TOLERANCE_S
  if (ok) scoreableTokens++

  console.log(
    `${String(t.token_id).slice(0, 12).padEnd(14)}` +
    `${String(t.n).padStart(5)}` +
    `${((t.hi - t.lo) / 1000).toFixed(0).padStart(7)}s` +
    `${p50.toFixed(1).padStart(10)}s` +
    `${p90.toFixed(1).padStart(10)}s` +
    `${(ok ? '  yes' : '  NO').padStart(11)}`
  )
}

allGaps.sort((a, b) => a - b)
const median = allGaps[Math.floor(allGaps.length / 2)]

console.log('─'.repeat(66))
console.log(`${scoreableTokens}/${tokens.length} tokens dense enough to score. Median gap across all: ${median.toFixed(1)}s.`)
if (median > TOLERANCE_S) {
  console.log(
    `\nThe cadence is ${(median / 5).toFixed(0)}x slower than the 5s heartbeat the pipeline asks for.\n` +
    `This is REST round-trip latency, not the store: the pipeline only writes when a\n` +
    `request completes, so the snapshot gap equals the route's response time. The fix\n` +
    `is the CLOB WebSocket, not a shorter setInterval — the interval already fires\n` +
    `every second and the requests simply queue behind each other.`
  )
}
