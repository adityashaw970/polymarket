'use client'

// ============================================================================
// TRACK RECORD PANEL — the evidence behind the conviction number
// ============================================================================
// The signal panel says UNCALIBRATED. This is what makes that banner an argument
// rather than an apology: how many distinct setups have been graded, what they
// earned, and whether a higher score has actually earned more than a lower one.
//
// Two things it is built to keep visible, because both are easy to hide:
//
//   EPISODES, NOT ROWS  The pipeline evaluates every poll, so one setup writes
//                       dozens of near-identical signal rows. The sample size is
//                       the episode count. The row count is shown next to it
//                       precisely so the ratio is legible — 300 rows over 9
//                       episodes means the debounce is holding a position, not
//                       that 300 trades were found.
//   PENDING ≠ FAILED    A signal 30s into a 2-minute horizon has no outcome yet.
//                       Pooling it with "no book history" would make a freshly
//                       started poller look like a broken one.
//
// It polls slowly on purpose. This is a measurement over hours; it moves on the
// scale of episodes, and re-deriving it every second would burn CPU to show the
// same answer.

import { useCallback, useEffect, useState } from 'react'

import type { ScoreBucket, TrackRecord } from '../track-record'
import { MIN_EPISODES_FOR_CONFIDENCE } from '../track-record'
import type { APIResponse } from '../types'

interface TrackRecordResponse {
  trackRecord: TrackRecord
  store: { ready: boolean; path: string; tables: Record<string, number> }
  clearedForLiveOrders: boolean
}

const POLL_MS = 45_000

function cents(n: number | null | undefined, dec = 2): string {
  if (n == null || !Number.isFinite(n)) return '—'
  return `${n > 0 ? '+' : ''}${n.toFixed(dec)}¢`
}

function pct(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—'
  return `${(n * 100).toFixed(0)}%`
}

/**
 * Colour by whether the number is trustworthy, not by whether it is pleasant.
 *
 * An underpowered bucket showing +4¢ is drawn muted, the same as one showing
 * −4¢: with six episodes behind it neither is information, and painting the
 * positive one green is how a run of luck starts looking like an edge.
 */
function edgeTone(b: ScoreBucket): string {
  if (b.meanEdgeCents == null) return 'text-slate-600'
  if (b.underpowered || !b.distinguishableFromZero) return 'text-slate-400'
  return b.meanEdgeCents > 0 ? 'text-emerald-300' : 'text-rose-300'
}

function BucketRow({ b, isTop }: { b: ScoreBucket; isTop: boolean }) {
  const empty = b.episodes === 0
  return (
    <tr className={`border-t border-white/5 ${empty ? 'opacity-40' : ''}`}>
      <td className="py-1 pr-2 font-mono text-slate-300">
        {b.label}
        {isTop && !empty && <span className="ml-1 text-[8px] uppercase tracking-wider text-sky-400">top</span>}
      </td>
      <td className="py-1 pr-2 text-right font-mono text-slate-300">
        {b.resolvedEpisodes}
        {b.episodes !== b.resolvedEpisodes && (
          <span className="text-slate-600">/{b.episodes}</span>
        )}
      </td>
      <td className="py-1 pr-2 text-right font-mono text-slate-600">{b.signals}</td>
      <td className={`py-1 pr-2 text-right font-mono font-bold ${edgeTone(b)}`}>{cents(b.meanEdgeCents)}</td>
      <td className="py-1 pr-2 text-right font-mono text-slate-500">
        {b.stdErrCents == null ? '—' : `±${b.stdErrCents.toFixed(2)}`}
      </td>
      <td className="py-1 text-right font-mono text-slate-400">{pct(b.hitRate)}</td>
    </tr>
  )
}

export function TrackRecordPanel({ tokenId, lookbackHours = 24 }: { tokenId?: string; lookbackHours?: number }) {
  const [data, setData] = useState<TrackRecordResponse | null>(null)
  const [status, setStatus] = useState<'loading' | 'live' | 'error'>('loading')
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const qs = new URLSearchParams({ lookbackMs: String(lookbackHours * 3_600_000) })
      if (tokenId) qs.set('tokenId', tokenId)
      const res = await fetch(`/api/signals/track-record?${qs.toString()}`, { signal })
      const json = (await res.json()) as APIResponse<TrackRecordResponse>
      if (signal?.aborted) return
      if (!json.success || !json.data) {
        setStatus('error')
        setError(json.error || 'Failed to build the track record.')
        return
      }
      setData(json.data)
      setStatus('live')
      setError(null)
    } catch (err) {
      if (signal?.aborted) return
      setStatus('error')
      setError(err instanceof Error ? err.message : 'Failed to build the track record.')
    }
  }, [tokenId, lookbackHours])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    const timer = setInterval(() => void load(controller.signal), POLL_MS)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [load])

  if (status === 'loading') {
    return (
      <div className="rounded-lg border border-white/8 bg-black/25 px-2.5 py-2 text-[10px] text-slate-500">
        Measuring the signal against stored history…
      </div>
    )
  }

  // A store that cannot be read is not a signal with no track record, and the two
  // must not look alike: one means "nothing measured yet", the other means the
  // audit trail is broken and order placement is already refusing to run.
  if (status === 'error') {
    return (
      <div className="rounded-lg border border-rose-400/25 bg-rose-500/8 px-2.5 py-2 text-[10px] leading-relaxed text-rose-200/90">
        <span className="font-bold mr-1">NO TRACK RECORD —</span>
        {error}
      </div>
    )
  }

  if (!data) return null

  const tr = data.trackRecord
  const cleared = data.clearedForLiveOrders
  const top = tr.buckets[tr.buckets.length - 1]

  return (
    <div
      className={`rounded-lg border ${
        cleared ? 'border-emerald-400/25 bg-emerald-500/8' : 'border-amber-400/25 bg-amber-400/8'
      } px-2.5 py-2 space-y-1.5`}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-start justify-between gap-2 text-left"
      >
        <div className="min-w-0">
          <div className={`text-[10px] font-bold uppercase tracking-widest ${cleared ? 'text-emerald-300' : 'text-amber-300'}`}>
            {cleared ? 'MEASURED EDGE' : 'NOT YET MEASURED'}
          </div>
          <div className="mt-0.5 text-[10px] leading-relaxed text-slate-300/90">{tr.verdict}</div>
        </div>
        <div className="shrink-0 text-right">
          <div className={`font-mono text-lg font-black leading-none ${cleared ? 'text-emerald-300' : 'text-slate-300'}`}>
            {tr.resolvedEpisodes}
          </div>
          <div className="text-[8px] uppercase tracking-widest text-slate-500">episodes</div>
          <div className="mt-0.5 text-[9px] text-slate-500">{open ? '▲ hide' : '▼ detail'}</div>
        </div>
      </button>

      {open && (
        <div className="space-y-2 border-t border-white/8 pt-2">
          {/* Sample accounting. Shown even when it is unflattering, because the gap
              between rows and episodes IS the finding on a debounced signal. */}
          <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 font-mono text-[10px] text-slate-400">
            <div>
              signal rows <span className="text-slate-300">{tr.signalsConsidered}</span>
            </div>
            <div>
              episodes <span className="text-slate-300">{tr.episodes}</span>
            </div>
            <div>
              scored <span className="text-slate-300">{tr.resolvedEpisodes}</span>
            </div>
            <div>
              tokens <span className="text-slate-300">{tr.tokens}</span>
            </div>
            <div>
              still running <span className="text-sky-300">{tr.pendingEpisodes}</span>
            </div>
            <div>
              no history <span className="text-amber-300">{tr.unmatchedEpisodes}</span>
            </div>
          </div>

          {tr.resolvedEpisodes > 0 && (
            <table className="w-full text-[10px]">
              <thead>
                <tr className="text-[8px] uppercase tracking-wider text-slate-500">
                  <th className="pb-1 text-left font-bold">conviction</th>
                  <th className="pb-1 text-right font-bold">eps</th>
                  <th className="pb-1 text-right font-bold">rows</th>
                  <th className="pb-1 text-right font-bold">mean</th>
                  <th className="pb-1 text-right font-bold">stderr</th>
                  <th className="pb-1 text-right font-bold">hit</th>
                </tr>
              </thead>
              <tbody>
                {tr.buckets.map((b) => (
                  <BucketRow key={b.label} b={b} isTop={b === top} />
                ))}
              </tbody>
            </table>
          )}

          <div className="text-[9px] leading-relaxed text-slate-500">
            Move measured over {Math.round(tr.options.horizonMs / 1000)}s in the signal&apos;s own direction, on{' '}
            <span className="text-slate-400">fair value, not fills</span> — a +1.5¢ move you could not enter at, or
            could not exit without paying 3¢ of spread, is not profit. Realized P&amp;L comes only from the fills
            table. Episodes are graded on the conviction at entry, not the peak they later reached.
            {tr.overall.underpowered && (
              <>
                {' '}
                Below the {MIN_EPISODES_FOR_CONFIDENCE}-episode floor this is an anecdote; a mean is still shown so
                it can be watched, not acted on.
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
