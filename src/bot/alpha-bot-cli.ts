#!/usr/bin/env npx tsx
// ============================================================================
// CLI Runner for the Alpha Bot
// ============================================================================
// Usage:
//   npx tsx src/bot/alpha-bot-cli.ts                     # observe mode
//   PAPER_TRADING=true npx tsx src/bot/alpha-bot-cli.ts  # paper trading
//   npx tsx src/bot/alpha-bot-cli.ts --once              # single scan
//
// The bot runs in OBSERVE mode by default (logs, never trades).
// Set PAPER_TRADING=true to enable paper trading.
// Set LIVE_TRADING=true to place real orders (requires CLOB credentials).

import { startBot, stopBot, runOnce, getStatus, BOT_CONFIG } from './alpha-bot'
import { stopCryptoOracle } from '../external/crypto-oracle'

const args = process.argv.slice(2)
const isOnce = args.includes('--once')

const mode = BOT_CONFIG.liveTrading ? 'LIVE' : BOT_CONFIG.paperTrading ? 'PAPER' : 'OBSERVE'

console.log('═══════════════════════════════════════════════════════════')
console.log('  🤖 ALPHA BOT — Polymarket Trading Engine')
console.log('═══════════════════════════════════════════════════════════')
console.log()
console.log(`  Mode:           ${mode}`)
console.log(`  Bankroll:       $${BOT_CONFIG.bankrollUsd}`)
console.log(`  Scan interval:  ${BOT_CONFIG.scanIntervalMs / 1000}s`)
console.log(`  Max exposure:   $${BOT_CONFIG.maxTotalExposureUsd}`)
console.log(`  Per market max: $${BOT_CONFIG.maxPerMarketUsd}`)
console.log(`  Daily loss cap: $${BOT_CONFIG.dailyLossLimitUsd}`)
console.log(`  Kelly mult:     ${BOT_CONFIG.kellyMultiplier}x (quarter Kelly)`)
console.log(`  Min APY:        ${BOT_CONFIG.minAnnualizedYield}%`)
console.log()

if (mode === 'OBSERVE') {
  console.log('  ⚠️  OBSERVE mode — scanning only, no trades.')
  console.log('  Set PAPER_TRADING=true to enable paper trading.')
}
if (mode === 'LIVE') {
  console.log('  🚨  LIVE mode — REAL ORDERS WILL BE PLACED.')
}
console.log()

// Graceful shutdown
process.on('SIGINT', () => {
  console.log('\n[alpha-bot] Shutting down...')
  stopBot()
  stopCryptoOracle()
  setTimeout(() => process.exit(0), 500)
})

process.on('SIGTERM', () => {
  stopBot()
  stopCryptoOracle()
  process.exit(0)
})

if (isOnce) {
  // Single scan mode
  console.log('[alpha-bot] Running single scan cycle...')
  runOnce()
    .then(cycle => {
      const status = getStatus()
      console.log()
      console.log('═══════════════════════════════════════════════════════════')
      console.log('  CYCLE RESULTS')
      console.log('═══════════════════════════════════════════════════════════')
      console.log(`  Markets scanned:  ${cycle.marketsScanned}`)
      console.log(`  Bond opps:        ${cycle.bondingOpportunities}`)
      console.log(`  Crypto opps:      ${cycle.cryptoOpportunities}`)
      console.log(`  Trades executed:  ${cycle.tradesExecuted}`)
      console.log(`  Trades rejected:  ${cycle.tradesRejected}`)
      console.log(`  Duration:         ${cycle.durationMs}ms`)
      console.log(`  Errors:           ${cycle.errors.length}`)
      console.log()

      if (cycle.trades.length > 0) {
        console.log('  TRADES:')
        for (const t of cycle.trades) {
          console.log(
            `    ${t.side} ${t.shares.toFixed(2)} shares of "${t.market}" ` +
            `@ $${t.price.toFixed(4)} | edge ${t.edgeCents.toFixed(1)}¢ | ${t.strategy}`,
          )
        }
        console.log()
      }

      if (cycle.errors.length > 0) {
        console.log('  ERRORS:')
        for (const e of cycle.errors) {
          console.log(`    ⚠️ ${e}`)
        }
        console.log()
      }

      console.log(`  Positions: ${status.positions.length}`)
      console.log(`  Total P&L: $${status.totalPnlUsd.toFixed(4)}`)
      console.log(`  Exposure:  $${status.totalExposureUsd.toFixed(2)}`)
      console.log()

      stopCryptoOracle()
      process.exit(0)
    })
    .catch(err => {
      console.error('[alpha-bot] Scan failed:', err)
      stopCryptoOracle()
      process.exit(1)
    })
} else {
  // Continuous mode
  console.log(`[alpha-bot] Starting continuous loop (every ${BOT_CONFIG.scanIntervalMs / 1000}s)...`)
  console.log('[alpha-bot] Press Ctrl+C to stop.')
  console.log()
  startBot()

  // Keep process alive
  setInterval(() => {
    const status = getStatus()
    if (status.halted) {
      console.error(`[alpha-bot] Bot is HALTED: ${status.haltReason}`)
      console.error('[alpha-bot] Exiting.')
      stopCryptoOracle()
      process.exit(1)
    }
  }, 10_000)
}
