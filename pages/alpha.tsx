import { useState, useEffect, useCallback, useRef } from 'react'

interface ProbabilityTerm {
  name: string
  value: number
  precision: number
  available: boolean
  detail: string
}

interface Strategy {
  name: string
  viable: boolean
  direction: string
  grossEdgeCents: number
  netEdgeCents: number
  confidence: number
  recommendedSizeUsd: number
  reason: string
}

interface ProbabilityInfo {
  estimated: number
  market: number
  edgeCents: number
  confidence: number
  kellyFraction: number
  direction: string
  termsAvailable: number
  terms: ProbabilityTerm[]
}

interface Decision {
  tokenId: string
  title: string
  slug: string
  action: string
  sizeUsd: number
  limitPrice: number
  expectedProfitUsd: number
  reason: string
  rankScore: number
  fairValue: number
  spread: number
  roundTripCostCents: number | null
  probability: ProbabilityInfo | null
  strategies: Strategy[]
}

interface ScanResponse {
  scannedAt: string
  elapsedMs: number
  marketsScanned: number
  viableOpportunities: number
  holdCount: number
  bankrollUsd: number
  decisions: Decision[]
  error?: string
}

const STRATEGY_LABELS: Record<string, { label: string; icon: string; color: string }> = {
  complete_set_arb: { label: 'Complete-Set Arb', icon: '🔒', color: '#10b981' },
  multi_outcome_arb: { label: 'Multi-Outcome Arb', icon: '🔗', color: '#06b6d4' },
  probability_edge: { label: 'Probability Edge', icon: '🎯', color: '#8b5cf6' },
  smart_money_follow: { label: 'Smart Money', icon: '🐋', color: '#f59e0b' },
  time_decay: { label: 'Time Decay', icon: '⏳', color: '#ec4899' },
  spread_capture: { label: 'Spread Capture', icon: '↔️', color: '#14b8a6' },
  flow_momentum: { label: 'Flow Momentum', icon: '🌊', color: '#6366f1' },
}

function ActionBadge({ action }: { action: string }) {
  const colors: Record<string, string> = {
    BUY: '#10b981',
    SELL: '#ef4444',
    HOLD: '#6b7280',
  }
  return (
    <span style={{
      display: 'inline-block',
      padding: '2px 10px',
      borderRadius: '4px',
      fontWeight: 700,
      fontSize: '0.85rem',
      color: '#fff',
      background: colors[action] ?? '#6b7280',
      letterSpacing: '0.05em',
    }}>
      {action}
    </span>
  )
}

function ConfidenceBar({ value, label }: { value: number; label?: string }) {
  const pct = Math.round(value * 100)
  const hue = value > 0.6 ? 140 : value > 0.3 ? 50 : 0
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.8rem' }}>
      {label && <span style={{ color: '#9ca3af', minWidth: 70 }}>{label}</span>}
      <div style={{ flex: 1, height: 6, background: '#1f2937', borderRadius: 3, overflow: 'hidden' }}>
        <div style={{
          width: `${pct}%`,
          height: '100%',
          background: `hsl(${hue}, 70%, 50%)`,
          borderRadius: 3,
          transition: 'width 0.5s ease',
        }} />
      </div>
      <span style={{ minWidth: 36, textAlign: 'right', color: '#d1d5db', fontWeight: 600 }}>{pct}%</span>
    </div>
  )
}

function ProbabilityPanel({ prob }: { prob: ProbabilityInfo }) {
  return (
    <div style={{
      background: '#111827',
      borderRadius: 8,
      padding: 12,
      marginTop: 8,
      border: '1px solid #1f2937',
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
        <div>
          <span style={{ color: '#9ca3af', fontSize: '0.75rem' }}>Estimated P</span>
          <div style={{ fontSize: '1.4rem', fontWeight: 700, color: '#f9fafb' }}>
            {(prob.estimated * 100).toFixed(1)}%
          </div>
        </div>
        <div style={{ textAlign: 'center' }}>
          <span style={{ color: '#9ca3af', fontSize: '0.75rem' }}>Market</span>
          <div style={{ fontSize: '1.4rem', fontWeight: 700, color: '#6b7280' }}>
            {(prob.market * 100).toFixed(1)}%
          </div>
        </div>
        <div style={{ textAlign: 'right' }}>
          <span style={{ color: '#9ca3af', fontSize: '0.75rem' }}>Edge</span>
          <div style={{
            fontSize: '1.4rem',
            fontWeight: 700,
            color: prob.edgeCents > 0 ? '#10b981' : prob.edgeCents < 0 ? '#ef4444' : '#6b7280',
          }}>
            {prob.edgeCents > 0 ? '+' : ''}{prob.edgeCents.toFixed(1)}¢
          </div>
        </div>
      </div>
      <ConfidenceBar value={prob.confidence} label="Confidence" />
      <div style={{ marginTop: 8, fontSize: '0.75rem', color: '#9ca3af' }}>
        Kelly: {(prob.kellyFraction * 100).toFixed(1)}% · {prob.termsAvailable} terms active
      </div>
      <div style={{ marginTop: 8 }}>
        {prob.terms.map((term, i) => (
          <div key={i} style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '3px 0',
            fontSize: '0.75rem',
            color: term.available ? '#d1d5db' : '#4b5563',
            borderBottom: i < prob.terms.length - 1 ? '1px solid #1f2937' : 'none',
          }}>
            <span style={{
              width: 6, height: 6, borderRadius: '50%',
              background: term.available ? '#10b981' : '#374151',
              flexShrink: 0,
            }} />
            <span style={{ minWidth: 110, fontWeight: 600 }}>{term.name}</span>
            <span style={{ minWidth: 50 }}>{(term.value * 100).toFixed(1)}%</span>
            <span style={{ flex: 1, color: '#6b7280', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {term.detail}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

function StrategyRow({ s }: { s: Strategy }) {
  const meta = STRATEGY_LABELS[s.name] ?? { label: s.name, icon: '📊', color: '#6b7280' }
  return (
    <div style={{
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      padding: '6px 0',
      fontSize: '0.8rem',
      opacity: s.viable ? 1 : 0.5,
      borderBottom: '1px solid #1f2937',
    }}>
      <span style={{ fontSize: '1rem' }}>{meta.icon}</span>
      <span style={{
        minWidth: 130,
        fontWeight: 600,
        color: s.viable ? meta.color : '#6b7280',
      }}>
        {meta.label}
      </span>
      <ActionBadge action={s.direction} />
      <span style={{ minWidth: 60, textAlign: 'right', color: s.netEdgeCents > 0 ? '#10b981' : '#6b7280' }}>
        {s.netEdgeCents > 0 ? '+' : ''}{s.netEdgeCents.toFixed(1)}¢
      </span>
      <span style={{ flex: 1, color: '#6b7280', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {s.reason}
      </span>
    </div>
  )
}

function DecisionCard({ d, expanded, onToggle }: { d: Decision; expanded: boolean; onToggle: () => void }) {
  const viable = d.action !== 'HOLD'
  return (
    <div
      style={{
        background: viable
          ? 'linear-gradient(135deg, #064e3b 0%, #111827 60%)'
          : '#111827',
        borderRadius: 12,
        border: viable ? '1px solid #10b981' : '1px solid #1f2937',
        padding: 16,
        marginBottom: 12,
        cursor: 'pointer',
        transition: 'transform 0.15s ease, box-shadow 0.15s ease',
      }}
      onClick={onToggle}
      onMouseEnter={e => { (e.currentTarget as HTMLElement).style.transform = 'translateY(-1px)'; (e.currentTarget as HTMLElement).style.boxShadow = '0 4px 20px rgba(0,0,0,0.3)' }}
      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.transform = ''; (e.currentTarget as HTMLElement).style.boxShadow = '' }}
    >
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 }}>
          <ActionBadge action={d.action} />
          <span style={{
            color: '#f9fafb', fontSize: '0.9rem', fontWeight: 600,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>
            {d.title || d.tokenId.slice(0, 12) + '…'}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 16, alignItems: 'center' }}>
          {d.expectedProfitUsd > 0 && (
            <span style={{ color: '#10b981', fontWeight: 700, fontSize: '1rem' }}>
              +${d.expectedProfitUsd.toFixed(2)}
            </span>
          )}
          {d.sizeUsd > 0 && (
            <span style={{ color: '#9ca3af', fontSize: '0.85rem' }}>
              ${d.sizeUsd.toFixed(0)} size
            </span>
          )}
          <span style={{ color: '#6b7280', fontSize: '0.75rem' }}>
            score: {d.rankScore.toFixed(1)}
          </span>
        </div>
      </div>

      {/* Quick stats row */}
      <div style={{ display: 'flex', gap: 16, marginTop: 8, fontSize: '0.8rem', color: '#9ca3af' }}>
        <span>FV: {(d.fairValue * 100).toFixed(1)}%</span>
        <span>Spread: {(d.spread * 100).toFixed(1)}¢</span>
        <span>RT Cost: {d.roundTripCostCents != null ? `${d.roundTripCostCents.toFixed(1)}¢` : 'N/A'}</span>
        {d.probability && <span>Edge: {d.probability.edgeCents > 0 ? '+' : ''}{d.probability.edgeCents.toFixed(1)}¢</span>}
      </div>

      {/* Reason */}
      <div style={{ marginTop: 8, fontSize: '0.8rem', color: '#d1d5db', lineHeight: 1.4 }}>
        {d.reason}
      </div>

      {/* Expanded view */}
      {expanded && (
        <div style={{ marginTop: 12 }}>
          {/* Probability model */}
          {d.probability && <ProbabilityPanel prob={d.probability} />}

          {/* All strategies */}
          <div style={{ marginTop: 12, padding: 12, background: '#0a0f1a', borderRadius: 8, border: '1px solid #1f2937' }}>
            <div style={{ fontSize: '0.75rem', color: '#6b7280', marginBottom: 6, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.1em' }}>
              All Strategies Evaluated
            </div>
            {d.strategies.map((s, i) => (
              <StrategyRow key={i} s={s} />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

export default function AlphaDashboard() {
  const [data, setData] = useState<ScanResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [expandedIdx, setExpandedIdx] = useState<number | null>(null)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [bankroll, setBankroll] = useState(100)
  const [limit, setLimit] = useState(50)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const scan = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(`/api/alpha-scan?limit=${limit}&bankroll=${bankroll}`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json: ScanResponse = await res.json()
      setData(json)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [limit, bankroll])

  useEffect(() => {
    if (autoRefresh) {
      scan()
      timerRef.current = setInterval(scan, 30_000)
    }
    return () => { if (timerRef.current) clearInterval(timerRef.current) }
  }, [autoRefresh, scan])

  return (
    <div style={{
      minHeight: '100vh',
      background: 'linear-gradient(180deg, #030712 0%, #0f172a 100%)',
      color: '#f9fafb',
      fontFamily: "'Inter', -apple-system, sans-serif",
    }}>
      {/* Header */}
      <div style={{
        padding: '24px 32px',
        borderBottom: '1px solid #1f2937',
        background: 'rgba(3,7,18,0.8)',
        backdropFilter: 'blur(12px)',
        position: 'sticky',
        top: 0,
        zIndex: 10,
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <h1 style={{
              margin: 0,
              fontSize: '1.5rem',
              fontWeight: 800,
              background: 'linear-gradient(135deg, #10b981, #6366f1)',
              WebkitBackgroundClip: 'text',
              WebkitTextFillColor: 'transparent',
            }}>
              ⚡ Alpha Engine
            </h1>
            <p style={{ margin: '4px 0 0', color: '#6b7280', fontSize: '0.8rem' }}>
              Real-time multi-strategy decision maker · Pure math, zero guessing
            </p>
          </div>

          <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
            <label style={{ fontSize: '0.8rem', color: '#9ca3af', display: 'flex', alignItems: 'center', gap: 4 }}>
              Bankroll $
              <input
                type="number"
                value={bankroll}
                onChange={e => setBankroll(Number(e.target.value) || 100)}
                style={{
                  width: 70, padding: '4px 8px', borderRadius: 6,
                  border: '1px solid #374151', background: '#111827', color: '#f9fafb',
                  fontSize: '0.8rem',
                }}
              />
            </label>
            <label style={{ fontSize: '0.8rem', color: '#9ca3af', display: 'flex', alignItems: 'center', gap: 4 }}>
              Markets
              <input
                type="number"
                value={limit}
                onChange={e => setLimit(Math.max(1, Math.min(50, Number(e.target.value) || 10)))}
                style={{
                  width: 50, padding: '4px 8px', borderRadius: 6,
                  border: '1px solid #374151', background: '#111827', color: '#f9fafb',
                  fontSize: '0.8rem',
                }}
              />
            </label>
            <button
              onClick={scan}
              disabled={loading}
              style={{
                padding: '8px 20px', borderRadius: 8, border: 'none',
                background: loading ? '#374151' : 'linear-gradient(135deg, #10b981, #059669)',
                color: '#fff', fontWeight: 700, fontSize: '0.85rem',
                cursor: loading ? 'wait' : 'pointer',
              }}
            >
              {loading ? '⏳ Scanning…' : '🔍 Scan Now'}
            </button>
            <label style={{
              display: 'flex', alignItems: 'center', gap: 6,
              fontSize: '0.8rem', color: autoRefresh ? '#10b981' : '#6b7280',
              cursor: 'pointer',
            }}>
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={e => setAutoRefresh(e.target.checked)}
                style={{ accentColor: '#10b981' }}
              />
              Auto (30s)
            </label>
          </div>
        </div>

        {/* Stats bar */}
        {data && (
          <div style={{ display: 'flex', gap: 24, marginTop: 12, fontSize: '0.8rem' }}>
            <span style={{ color: '#9ca3af' }}>
              Scanned <strong style={{ color: '#f9fafb' }}>{data.marketsScanned}</strong> markets
            </span>
            <span style={{ color: data.viableOpportunities > 0 ? '#10b981' : '#6b7280' }}>
              <strong>{data.viableOpportunities}</strong> viable opportunities
            </span>
            <span style={{ color: '#6b7280' }}>
              {data.holdCount} holds
            </span>
            <span style={{ color: '#6b7280' }}>
              {data.elapsedMs}ms scan time
            </span>
            <span style={{ color: '#6b7280' }}>
              Bankroll: ${data.bankrollUsd}
            </span>
          </div>
        )}
      </div>

      {/* Content */}
      <div style={{ maxWidth: 900, margin: '0 auto', padding: '24px 16px' }}>
        {error && (
          <div style={{
            padding: 16, borderRadius: 8, marginBottom: 16,
            background: '#451a03', border: '1px solid #92400e', color: '#fbbf24',
          }}>
            Error: {error}
          </div>
        )}

        {data?.error && (
          <div style={{
            padding: 16, borderRadius: 8, marginBottom: 16,
            background: '#1e1b4b', border: '1px solid #4338ca', color: '#a5b4fc',
          }}>
            ⚠️ {data.error}
          </div>
        )}

        {!data && !loading && (
          <div style={{
            textAlign: 'center', padding: 60, color: '#6b7280',
          }}>
            <div style={{ fontSize: '3rem', marginBottom: 16 }}>⚡</div>
            <p>Click <strong>Scan Now</strong> to analyze all active Polymarket events</p>
            <p style={{ fontSize: '0.8rem', marginTop: 8 }}>
              The engine evaluates 7 strategies per market: arbitrage, probability edge,
              time decay, spread capture, smart money following, and flow momentum.
            </p>
          </div>
        )}

        {data?.decisions.map((d, i) => (
          <DecisionCard
            key={d.tokenId + i}
            d={d}
            expanded={expandedIdx === i}
            onToggle={() => setExpandedIdx(expandedIdx === i ? null : i)}
          />
        ))}

        {data && data.decisions.length === 0 && (
          <div style={{ textAlign: 'center', padding: 40, color: '#6b7280' }}>
            No markets matched the scan criteria.
          </div>
        )}
      </div>
    </div>
  )
}
