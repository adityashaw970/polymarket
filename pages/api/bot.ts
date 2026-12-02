// ============================================================================
// API ROUTE: /api/bot — CONTROL THE ALPHA BOT
// ============================================================================
// GET  /api/bot               → bot status + recent cycle
// POST /api/bot { action }    → start | stop | halt | resume | run-once
//                                scan-bonds | scan-crypto
//
// This is the single entry-point the dashboard uses to talk to the bot.

import type { NextApiRequest, NextApiResponse } from 'next'

import {
  startBot,
  stopBot,
  haltBot,
  resumeBot,
  runOnce,
  getStatus,
} from '../../src/bot/alpha-bot'
import { scanForBondingOpportunities } from '../../src/engines/time-decay-scanner'
import { evaluateCryptoMarket } from '../../src/external/crypto-oracle'
import axios from 'axios'

// Gamma API returns arrays as JSON strings
function parseJsonArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String)
  if (typeof value === 'string' && value.trim() !== '') {
    const trimmed = value.trim()
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) return parsed.map(String)
      } catch { /* ignore */ }
    }
  }
  return []
}

function toNum(v: unknown, fallback = 0): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string') { const n = Number(v); return Number.isFinite(n) ? n : fallback }
  return fallback
}

export const config = {
  api: {
    // Allow longer execution for scan cycles
    responseLimit: false,
  },
  maxDuration: 30,
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  // ── GET: Return bot status ──────────────────────────────────────────────
  if (req.method === 'GET') {
    const status = getStatus()
    return res.status(200).json({ success: true, ...status })
  }

  // ── POST: Execute an action ─────────────────────────────────────────────
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  const action = String(req.body?.action ?? '').toLowerCase()

  try {
    switch (action) {
      // ── Lifecycle ───────────────────────────────────────────────────────
      case 'start': {
        startBot()
        return res.status(200).json({
          success: true,
          message: 'Bot started',
          status: getStatus(),
        })
      }

      case 'stop': {
        stopBot()
        return res.status(200).json({
          success: true,
          message: 'Bot stopped',
          status: getStatus(),
        })
      }

      case 'halt': {
        const reason = String(req.body?.reason ?? 'Manual halt from dashboard')
        haltBot(reason)
        return res.status(200).json({
          success: true,
          message: `Bot halted: ${reason}`,
          status: getStatus(),
        })
      }

      case 'resume': {
        resumeBot()
        return res.status(200).json({
          success: true,
          message: 'Bot resumed',
          status: getStatus(),
        })
      }

      case 'run-once': {
        const cycle = await runOnce()
        return res.status(200).json({
          success: true,
          message: `Cycle ${cycle.cycleNumber} complete`,
          cycle,
          status: getStatus(),
        })
      }

      // ── Manual scans ──────────────────────────────────────────────────
      case 'scan-bonds': {
        const bonds = await scanForBondingOpportunities({
          minPrice: Number(req.body?.minPrice) || 0.90,
          maxDaysToExpiry: Number(req.body?.maxDays) || 14,
          minAnnualizedYield: Number(req.body?.minApy) || 50,
          minLiquidity: Number(req.body?.minLiq) || 1000,
          bankrollUsd: Number(req.body?.bankroll) || 100,
        })

        return res.status(200).json({
          success: true,
          count: bonds.length,
          opportunities: bonds.slice(0, 20).map(b => ({
            title: b.title,
            slug: b.slug,
            price: round(b.currentPrice, 4),
            daysToExpiry: round(b.daysToExpiry, 1),
            annualizedYieldPct: round(b.annualizedYieldPct, 0),
            netEdgeCents: round(b.netEdgeCents, 2),
            riskTier: b.riskTier,
            domain: b.domain,
            kellyFraction: round(b.kellyFraction, 4),
            recommendedSizeUsd: round(b.recommendedSizeUsd, 2),
            expectedProfitUsd: round(b.expectedProfitUsd, 4),
            bondScore: round(b.bondScore, 1),
          })),
        })
      }

      case 'scan-crypto': {
        const gammaUrl =
          process.env.NEXT_PUBLIC_GAMMA_API || 'https://gamma-api.polymarket.com'

        const resp = await axios
          .get(`${gammaUrl}/markets`, {
            params: { active: true, closed: false, limit: 100, order: 'volumeAll', ascending: false },
            timeout: 10_000,
          })
          .catch(() => ({ data: [] as Record<string, unknown>[] }))

        const markets = Array.isArray(resp.data) ? (resp.data as Record<string, unknown>[]) : []

        const cryptoMarkets = markets.filter(m => {
          const title = String(m.title || m.question || '').toLowerCase()
          return (
            title.includes('bitcoin') ||
            title.includes('btc') ||
            title.includes('ethereum') ||
            title.includes('eth') ||
            title.includes('solana') ||
            title.includes('sol') ||
            title.includes('price of')
          )
        })

        const results = []
        for (const market of cryptoMarkets.slice(0, 20)) {
          const outcomePrices = parseJsonArray(market.outcomePrices).map(s => toNum(s))
          const result = evaluateCryptoMarket({
            title: String(market.title || ''),
            question: String(market.question || ''),
            outcomePrices,
            endDate: String(market.endDate || ''),
          })
          if (result) {
            results.push({
              market: String(market.title || ''),
              slug: String(market.slug || ''),
              asset: result.asset,
              currentPrice: round(result.currentPrice, 2),
              strikePrice: round(result.strikePrice, 0),
              direction: result.direction,
              daysToExpiry: round(result.daysToExpiry, 1),
              computedProb: round(result.computedProbability, 4),
              marketPrice: round(result.marketPrice, 4),
              edgeCents: round(result.edgeCents, 2),
              priceAgeMs: result.priceAgeMs,
            })
          }
        }

        // Sort by absolute edge descending
        results.sort((a, b) => Math.abs(b.edgeCents) - Math.abs(a.edgeCents))

        return res.status(200).json({
          success: true,
          count: results.length,
          cryptoMarketsScanned: cryptoMarkets.length,
          results,
        })
      }

      default:
        return res.status(400).json({
          error: `Unknown action: "${action}". Valid actions: start, stop, halt, resume, run-once, scan-bonds, scan-crypto`,
        })
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`[api/bot] Error on action="${action}":`, msg)
    return res.status(500).json({ success: false, error: msg })
  }
}

function round(v: number, d: number): number {
  const f = 10 ** d
  return Math.round(v * f) / f
}
