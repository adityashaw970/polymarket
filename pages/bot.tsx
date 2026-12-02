// ============================================================================
// BOT DASHBOARD — CONTROL CENTER FOR THE ALPHA BOT
// ============================================================================

import { useState, useEffect, useCallback, useRef } from 'react'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface BotTrade {
  id: string
  strategy: string
  market: string
  side: string
  price: number
  shares: number
  notionalUsd: number
  edgeCents: number
  reason: string
  timestamp: number
}

interface BotPosition {
  tokenId: string
  market: string
  side: string
  entryPrice: number
  shares: number
  notionalUsd: number
  entryTime: number
  expectedEdgeCents: number
}

interface BotCycle {
  cycleNumber: number
  startedAt: number
  completedAt: number
  durationMs: number
  marketsScanned: number
  bondingOpportunities: number
  cryptoOpportunities: number
  tradesExecuted: number
  tradesRejected: number
  trades: BotTrade[]
  errors: string[]
}

interface BotStatus {
  running: boolean
  mode: 'OBSERVE' | 'PAPER' | 'LIVE'
  startedAt: number | null
  cyclesCompleted: number
  lastCycle: BotCycle | null
  positions: BotPosition[]
  totalPnlUsd: number
  dailyPnlUsd: number
  totalExposureUsd: number
  halted: boolean
  haltReason: string
  totalWins: number
  totalLosses: number
  config: Record<string, unknown>
}

interface BondOpp {
  title: string
  slug: string
  price: number
  daysToExpiry: number
  annualizedYieldPct: number
  netEdgeCents: number
  riskTier: string
  domain: string
  recommendedSizeUsd: number
  expectedProfitUsd: number
  bondScore: number
}

interface CryptoResult {
  market: string
  asset: string
  currentPrice: number
  strikePrice: number
  direction: string
  daysToExpiry: number
  computedProb: number
  marketPrice: number
  edgeCents: number
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fmt$(v: number, decimals = 2): string {
  return `$${v.toFixed(decimals)}`
}

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(1)}%`
}

function fmtAge(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s ago`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`
  return `${Math.round(ms / 3_600_000)}h ago`
}

const MODE_COLORS: Record<string, string> = {
  OBSERVE: '#6366f1',
  PAPER: '#f59e0b',
  LIVE: '#ef4444',
}

const RISK_COLORS: Record<string, string> = {
  LOW: '#10b981',
  MEDIUM: '#f59e0b',
  HIGH: '#ef4444',
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

function StatusCard({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <div style={{
      background: '#111827',
      borderRadius: 10,
      padding: '14px 18px',
      minWidth: 120,
      border: '1px solid #1f2937',
    }}>
      <div style={{ fontSize: '0.7rem', color: '#6b7280', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 4 }}>
        {label}
      </div>
      <div style={{ fontSize: '1.3rem', fontWeight: 700, color: color ?? '#f9fafb' }}>
        {value}
      </div>
    </div>
  )
}

function ActionButton({
  label,
  onClick,
  disabled,
  color = '#10b981',
  icon,
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  color?: string
  icon?: string
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      style={{
        padding: '8px 18px',
        borderRadius: 8,
        border: 'none',
        background: disabled ? '#374151' : color,
        color: '#fff',
        fontWeight: 700,
        fontSize: '0.85rem',
        cursor: disabled ? 'not-allowed' : 'pointer',
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        transition: 'opacity 0.15s',
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {icon && <span>{icon}</span>}
      {label}
    </button>
  )
}

function SectionHeader({ title, icon }: { title: string; icon: string }) {
  return (
    <h2 style={{
      fontSize: '1.1rem',
      fontWeight: 700,
      color: '#f9fafb',
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      marginBottom: 12,
      marginTop: 24,
    }}>
      <span style={{ fontSize: '1.2rem' }}>{icon}</span> {title}
    </h2>
  )
}

// ---------------------------------------------------------------------------
// Main Dashboard
// ---------------------------------------------------------------------------

export default function BotDashboard() {
  const [status, setStatus] = useState<BotStatus | null>(null)
  const [bonds, setBonds] = useState<BondOpp[] | null>(null)
  const [crypto, setCrypto] = useState<CryptoResult[] | null>(null)
  const [loading, setLoading] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const refreshTimer = useRef<ReturnType<typeof setInterval> | null>(null)

  // ── Fetch status ────────────────────────────────────────────────────────
  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/bot')
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      if (data.success) {
        setStatus(data as BotStatus)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  // ── Post action ─────────────────────────────────────────────────────────
  const postAction = useCallback(async (action: string, body: Record<string, unknown> = {}) => {
    setLoading(action)
    setError(null)
    try {
      const res = await fetch('/api/bot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...body }),
      })
      const data = await res.json()
      if (data.status) setStatus(data.status)
      if (data.opportunities) setBonds(data.opportunities)
      if (data.results) setCrypto(data.results)
      if (!data.success && data.error) setError(data.error)
      return data
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading('')
    }
  }, [])

  // ── Init + auto refresh ─────────────────────────────────────────────────
  useEffect(() => {
    fetchStatus()
  }, [fetchStatus])

  useEffect(() => {
    if (autoRefresh) {
      refreshTimer.current = setInterval(fetchStatus, 5_000)
    }
    return () => {
      if (refreshTimer.current) clearInterval(refreshTimer.current)
    }
  }, [autoRefresh, fetchStatus])

  const now = Date.now()

  return (
    <div style={{
      minHeight: '100vh',
      background: 'linear-gradient(180deg, #030712 0%, #0f172a 100%)',
      color: '#f9fafb',
      fontFamily: "'Inter', -apple-system, sans-serif",
    }}>
      {/* ── Header ───────────────────────────────────────────────────────── */}
      <div style={{
        padding: '20px 32px',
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
              🤖 Alpha Bot Control
            </h1>
            <p style={{ margin: '4px 0 0', color: '#6b7280', fontSize: '0.8rem' }}>
              Time-Decay Bonding · Crypto Oracle · Automated Execution
            </p>
          </div>

          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <ActionButton
              label={status?.running ? 'Stop' : 'Start'}
              icon={status?.running ? '⏹' : '▶️'}
              color={status?.running ? '#ef4444' : '#10b981'}
              onClick={() => postAction(status?.running ? 'stop' : 'start')}
              disabled={loading !== ''}
            />
            <ActionButton
              label="Run Once"
              icon="🔄"
              color="#6366f1"
              onClick={() => postAction('run-once')}
              disabled={loading !== ''}
            />
            <ActionButton
              label="Scan Bonds"
              icon="⏳"
              color="#f59e0b"
              onClick={() => postAction('scan-bonds')}
              disabled={loading !== ''}
            />
            <ActionButton
              label="Scan Crypto"
              icon="₿"
              color="#8b5cf6"
              onClick={() => postAction('scan-crypto')}
              disabled={loading !== ''}
            />
            <label style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              fontSize: '0.8rem',
              color: autoRefresh ? '#10b981' : '#6b7280',
              cursor: 'pointer',
              marginLeft: 8,
            }}>
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={e => setAutoRefresh(e.target.checked)}
                style={{ accentColor: '#10b981' }}
              />
              Auto (5s)
            </label>
          </div>
        </div>
      </div>

      {/* ── Content ──────────────────────────────────────────────────────── */}
      <div style={{ maxWidth: 1100, margin: '0 auto', padding: '24px 16px' }}>

        {/* Error banner */}
        {error && (
          <div style={{
            padding: 12,
            borderRadius: 8,
            marginBottom: 16,
            background: '#451a03',
            border: '1px solid #92400e',
            color: '#fbbf24',
            fontSize: '0.85rem',
          }}>
            ⚠️ {error}
          </div>
        )}

        {/* Loading indicator */}
        {loading && (
          <div style={{
            padding: 12,
            borderRadius: 8,
            marginBottom: 16,
            background: '#1e1b4b',
            border: '1px solid #4338ca',
            color: '#a5b4fc',
            fontSize: '0.85rem',
          }}>
            ⏳ Running: {loading}...
          </div>
        )}

        {/* ── Status Cards ───────────────────────────────────────────────── */}
        {status && (
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <StatusCard
              label="Status"
              value={status.halted ? '🛑 HALTED' : status.running ? '🟢 RUNNING' : '⏸ STOPPED'}
              color={status.halted ? '#ef4444' : status.running ? '#10b981' : '#6b7280'}
            />
            <StatusCard
              label="Mode"
              value={status.mode}
              color={MODE_COLORS[status.mode]}
            />
            <StatusCard
              label="Total P&L"
              value={fmt$(status.totalPnlUsd)}
              color={status.totalPnlUsd >= 0 ? '#10b981' : '#ef4444'}
            />
            <StatusCard
              label="Daily P&L"
              value={fmt$(status.dailyPnlUsd)}
              color={status.dailyPnlUsd >= 0 ? '#10b981' : '#ef4444'}
            />
            <StatusCard
              label="Exposure"
              value={fmt$(status.totalExposureUsd)}
            />
            <StatusCard
              label="Positions"
              value={String(status.positions?.length ?? 0)}
            />
            <StatusCard
              label="Cycles"
              value={String(status.cyclesCompleted)}
            />
            <StatusCard
              label="W / L"
              value={`${status.totalWins} / ${status.totalLosses}`}
              color="#d1d5db"
            />
          </div>
        )}

        {/* Halt reason */}
        {status?.halted && status.haltReason && (
          <div style={{
            padding: 12,
            borderRadius: 8,
            marginTop: 12,
            background: '#7f1d1d',
            border: '1px solid #dc2626',
            color: '#fca5a5',
            fontSize: '0.85rem',
          }}>
            🛑 Halt reason: {status.haltReason}
            <button
              onClick={() => postAction('resume')}
              style={{
                marginLeft: 12,
                padding: '4px 12px',
                borderRadius: 6,
                border: 'none',
                background: '#10b981',
                color: '#fff',
                fontWeight: 700,
                fontSize: '0.8rem',
                cursor: 'pointer',
              }}
            >
              Resume
            </button>
          </div>
        )}

        {/* ── Last Cycle ─────────────────────────────────────────────────── */}
        {status?.lastCycle && (
          <>
            <SectionHeader title="Last Cycle" icon="🔄" />
            <div style={{
              background: '#111827',
              borderRadius: 10,
              padding: 16,
              border: '1px solid #1f2937',
            }}>
              <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', fontSize: '0.85rem', color: '#d1d5db' }}>
                <span>Cycle #{status.lastCycle.cycleNumber}</span>
                <span>{fmtAge(now - status.lastCycle.completedAt)}</span>
                <span>{status.lastCycle.durationMs}ms duration</span>
                <span>📊 {status.lastCycle.marketsScanned} scanned</span>
                <span>⏳ {status.lastCycle.bondingOpportunities} bonds</span>
                <span>₿ {status.lastCycle.cryptoOpportunities} crypto</span>
                <span style={{ color: '#10b981' }}>✅ {status.lastCycle.tradesExecuted} traded</span>
                <span style={{ color: '#ef4444' }}>❌ {status.lastCycle.tradesRejected} rejected</span>
              </div>

              {status.lastCycle.errors.length > 0 && (
                <div style={{ marginTop: 10, fontSize: '0.8rem', color: '#fbbf24' }}>
                  {status.lastCycle.errors.map((e, i) => (
                    <div key={i}>⚠️ {e}</div>
                  ))}
                </div>
              )}

              {status.lastCycle.trades.length > 0 && (
                <div style={{ marginTop: 12 }}>
                  <div style={{ fontSize: '0.75rem', color: '#6b7280', marginBottom: 6, fontWeight: 600, textTransform: 'uppercase' }}>
                    Trades This Cycle
                  </div>
                  {status.lastCycle.trades.map((t, i) => (
                    <div key={i} style={{
                      display: 'flex',
                      gap: 10,
                      padding: '6px 0',
                      fontSize: '0.8rem',
                      borderBottom: '1px solid #1f2937',
                      color: '#d1d5db',
                      alignItems: 'center',
                    }}>
                      <span style={{
                        padding: '2px 8px',
                        borderRadius: 4,
                        fontWeight: 700,
                        fontSize: '0.75rem',
                        color: '#fff',
                        background: t.side === 'BUY' ? '#10b981' : '#ef4444',
                      }}>
                        {t.side}
                      </span>
                      <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {t.market}
                      </span>
                      <span style={{ minWidth: 60, textAlign: 'right' }}>
                        {t.shares.toFixed(1)} sh
                      </span>
                      <span style={{ minWidth: 60, textAlign: 'right' }}>
                        @{t.price.toFixed(4)}
                      </span>
                      <span style={{
                        minWidth: 60,
                        textAlign: 'right',
                        color: t.edgeCents > 0 ? '#10b981' : '#6b7280',
                      }}>
                        +{t.edgeCents.toFixed(1)}¢
                      </span>
                      <span style={{
                        padding: '2px 6px',
                        borderRadius: 3,
                        fontSize: '0.7rem',
                        background: '#1f2937',
                        color: '#9ca3af',
                      }}>
                        {t.strategy}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        {/* ── Positions ──────────────────────────────────────────────────── */}
        {status && status.positions.length > 0 && (
          <>
            <SectionHeader title={`Open Positions (${status.positions.length})`} icon="📂" />
            <div style={{
              background: '#111827',
              borderRadius: 10,
              padding: 16,
              border: '1px solid #1f2937',
              overflowX: 'auto',
            }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                <thead>
                  <tr style={{ borderBottom: '2px solid #1f2937', color: '#6b7280', textTransform: 'uppercase', fontSize: '0.7rem' }}>
                    <th style={{ padding: '6px 8px', textAlign: 'left' }}>Market</th>
                    <th style={{ padding: '6px 8px', textAlign: 'center' }}>Side</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>Entry</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>Shares</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>Notional</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>Edge</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>Age</th>
                  </tr>
                </thead>
                <tbody>
                  {status.positions.map((p, i) => (
                    <tr key={i} style={{ borderBottom: '1px solid #1f2937', color: '#d1d5db' }}>
                      <td style={{ padding: '8px', maxWidth: 300, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {p.market}
                      </td>
                      <td style={{ padding: '8px', textAlign: 'center' }}>
                        <span style={{
                          padding: '2px 8px',
                          borderRadius: 4,
                          fontWeight: 700,
                          fontSize: '0.75rem',
                          color: '#fff',
                          background: p.side === 'BUY' ? '#10b981' : '#ef4444',
                        }}>
                          {p.side}
                        </span>
                      </td>
                      <td style={{ padding: '8px', textAlign: 'right' }}>{(p.entryPrice * 100).toFixed(1)}¢</td>
                      <td style={{ padding: '8px', textAlign: 'right' }}>{p.shares.toFixed(1)}</td>
                      <td style={{ padding: '8px', textAlign: 'right' }}>{fmt$(p.notionalUsd)}</td>
                      <td style={{ padding: '8px', textAlign: 'right', color: '#10b981' }}>
                        +{p.expectedEdgeCents.toFixed(1)}¢
                      </td>
                      <td style={{ padding: '8px', textAlign: 'right', color: '#6b7280' }}>
                        {fmtAge(now - p.entryTime)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        {/* ── Bonding Opportunities ──────────────────────────────────────── */}
        {bonds && bonds.length > 0 && (
          <>
            <SectionHeader title={`Bonding Opportunities (${bonds.length})`} icon="⏳" />
            <div style={{
              background: '#111827',
              borderRadius: 10,
              padding: 16,
              border: '1px solid #1f2937',
              overflowX: 'auto',
            }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                <thead>
                  <tr style={{ borderBottom: '2px solid #1f2937', color: '#6b7280', textTransform: 'uppercase', fontSize: '0.7rem' }}>
                    <th style={{ padding: '6px 8px', textAlign: 'left' }}>Market</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>Price</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>APY</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>Edge</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>Days</th>
                    <th style={{ padding: '6px 8px', textAlign: 'center' }}>Risk</th>
                    <th style={{ padding: '6px 8px', textAlign: 'center' }}>Domain</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>Size</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>Profit</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>Score</th>
                  </tr>
                </thead>
                <tbody>
                  {bonds.map((b, i) => (
                    <tr
                      key={i}
                      style={{
                        borderBottom: '1px solid #1f2937',
                        color: '#d1d5db',
                        background: i === 0 ? 'rgba(16,185,129,0.05)' : undefined,
                      }}
                    >
                      <td style={{ padding: '8px', maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {b.title}
                      </td>
                      <td style={{ padding: '8px', textAlign: 'right', fontWeight: 600 }}>
                        {(b.price * 100).toFixed(1)}¢
                      </td>
                      <td style={{ padding: '8px', textAlign: 'right', color: '#10b981', fontWeight: 700 }}>
                        {b.annualizedYieldPct.toFixed(0)}%
                      </td>
                      <td style={{ padding: '8px', textAlign: 'right', color: '#10b981' }}>
                        +{b.netEdgeCents.toFixed(1)}¢
                      </td>
                      <td style={{ padding: '8px', textAlign: 'right' }}>
                        {b.daysToExpiry.toFixed(1)}d
                      </td>
                      <td style={{ padding: '8px', textAlign: 'center' }}>
                        <span style={{
                          padding: '2px 8px',
                          borderRadius: 4,
                          fontWeight: 700,
                          fontSize: '0.7rem',
                          color: '#fff',
                          background: RISK_COLORS[b.riskTier] ?? '#6b7280',
                        }}>
                          {b.riskTier}
                        </span>
                      </td>
                      <td style={{ padding: '8px', textAlign: 'center', color: '#9ca3af' }}>
                        {b.domain}
                      </td>
                      <td style={{ padding: '8px', textAlign: 'right' }}>
                        {fmt$(b.recommendedSizeUsd)}
                      </td>
                      <td style={{ padding: '8px', textAlign: 'right', color: '#10b981' }}>
                        {fmt$(b.expectedProfitUsd, 4)}
                      </td>
                      <td style={{ padding: '8px', textAlign: 'right', color: '#6b7280' }}>
                        {b.bondScore.toFixed(1)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        {/* ── Crypto Oracle Results ──────────────────────────────────────── */}
        {crypto && crypto.length > 0 && (
          <>
            <SectionHeader title={`Crypto Oracle Results (${crypto.length})`} icon="₿" />
            <div style={{
              background: '#111827',
              borderRadius: 10,
              padding: 16,
              border: '1px solid #1f2937',
              overflowX: 'auto',
            }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                <thead>
                  <tr style={{ borderBottom: '2px solid #1f2937', color: '#6b7280', textTransform: 'uppercase', fontSize: '0.7rem' }}>
                    <th style={{ padding: '6px 8px', textAlign: 'left' }}>Market</th>
                    <th style={{ padding: '6px 8px', textAlign: 'center' }}>Asset</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>Spot</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>Strike</th>
                    <th style={{ padding: '6px 8px', textAlign: 'center' }}>Dir</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>Days</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>Computed</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>Market</th>
                    <th style={{ padding: '6px 8px', textAlign: 'right' }}>Edge</th>
                  </tr>
                </thead>
                <tbody>
                  {crypto.map((c, i) => (
                    <tr
                      key={i}
                      style={{
                        borderBottom: '1px solid #1f2937',
                        color: '#d1d5db',
                        background: Math.abs(c.edgeCents) > 3 ? 'rgba(99,102,241,0.05)' : undefined,
                      }}
                    >
                      <td style={{ padding: '8px', maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {c.market}
                      </td>
                      <td style={{ padding: '8px', textAlign: 'center', fontWeight: 700 }}>
                        {c.asset}
                      </td>
                      <td style={{ padding: '8px', textAlign: 'right' }}>
                        ${c.currentPrice.toLocaleString()}
                      </td>
                      <td style={{ padding: '8px', textAlign: 'right' }}>
                        ${c.strikePrice.toLocaleString()}
                      </td>
                      <td style={{ padding: '8px', textAlign: 'center' }}>
                        {c.direction === 'above' ? '📈' : '📉'} {c.direction}
                      </td>
                      <td style={{ padding: '8px', textAlign: 'right' }}>
                        {c.daysToExpiry.toFixed(1)}d
                      </td>
                      <td style={{ padding: '8px', textAlign: 'right', fontWeight: 600 }}>
                        {fmtPct(c.computedProb)}
                      </td>
                      <td style={{ padding: '8px', textAlign: 'right' }}>
                        {fmtPct(c.marketPrice)}
                      </td>
                      <td style={{
                        padding: '8px',
                        textAlign: 'right',
                        fontWeight: 700,
                        color: c.edgeCents > 2 ? '#10b981' : c.edgeCents < -2 ? '#ef4444' : '#6b7280',
                      }}>
                        {c.edgeCents > 0 ? '+' : ''}{c.edgeCents.toFixed(1)}¢
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        {/* ── Empty state ────────────────────────────────────────────────── */}
        {!status && !loading && (
          <div style={{ textAlign: 'center', padding: 60, color: '#6b7280' }}>
            <div style={{ fontSize: '3rem', marginBottom: 16 }}>🤖</div>
            <p>Loading bot status...</p>
          </div>
        )}

        {/* ── Footer ─────────────────────────────────────────────────────── */}
        <div style={{
          marginTop: 40,
          padding: '16px 0',
          borderTop: '1px solid #1f2937',
          textAlign: 'center',
          color: '#4b5563',
          fontSize: '0.75rem',
        }}>
          Alpha Bot · Time-Decay + Crypto Oracle + Kelly Sizing · {status?.mode ?? 'OBSERVE'} Mode
        </div>
      </div>
    </div>
  )
}
