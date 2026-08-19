import { describe, expect, it } from 'vitest'

import { holderLabel, shortWallet, traderLabel, walletLabel } from './types'

const W = '0x1234567890abcdef1234567890abcdef12345678'

// ============================================================================
// THE INVARIANT: one wallet, one label, on every surface
// ============================================================================
// Polymarket returns two human-looking labels per wallet — a chosen `name` and a
// generated `pseudonym` — and they differ on essentially every row. Five separate
// expressions across the API layer used to pick between them with five slightly
// different fallback chains, which is how a single deduped trade came to render
// under two different trader names.
//
// These tests are not about formatting. They exist to fail if a second rule is
// ever reintroduced, because the failure mode it produces is silent: nothing
// crashes, the page just quietly implies two traders where there is one.

describe('walletLabel', () => {
  it('prefers the name the trader chose', () => {
    expect(walletLabel({ wallet: W, chosenName: 'Ryan Nijboer', pseudonym: 'Chilly-Jewelry' })).toBe('Ryan Nijboer')
  })

  it('falls back to the pseudonym when no name was chosen', () => {
    expect(walletLabel({ wallet: W, pseudonym: 'Chilly-Jewelry' })).toBe('Chilly-Jewelry')
  })

  // Polymarket substitutes the address for the name when a trader never set one.
  // That is not a name; preferring it over a real pseudonym is how the same wallet
  // showed as "Chilly-Jewelry" in one panel and "0x1234…-1699" in another.
  it('rejects an address masquerading as a name', () => {
    expect(walletLabel({ wallet: W, chosenName: W, pseudonym: 'Chilly-Jewelry' })).toBe('Chilly-Jewelry')
    expect(walletLabel({ wallet: W, chosenName: `${W}-1699887766`, pseudonym: 'Chilly-Jewelry' })).toBe('Chilly-Jewelry')
  })

  it('still uses an address-name over nothing at all', () => {
    // Worse than a pseudonym, better than dropping the only label there is.
    expect(walletLabel({ wallet: W, chosenName: `${W}-1699887766` })).toBe(`${W}-1699887766`)
  })

  it('treats whitespace-only labels as absent', () => {
    expect(walletLabel({ wallet: W, chosenName: '   ', pseudonym: '  ' })).toBe(shortWallet(W))
  })

  it('falls back to the truncated wallet, never to an empty string', () => {
    expect(walletLabel({ wallet: W })).toBe('0x1234…5678')
    expect(walletLabel({ wallet: W, chosenName: null, pseudonym: null })).toBe('0x1234…5678')
  })

  it('survives a missing wallet without returning empty', () => {
    expect(walletLabel({ wallet: '' })).toBe('unknown')
  })

  it('is a pure function of the wallet and its two labels', () => {
    const a = walletLabel({ wallet: W, chosenName: 'Ryan Nijboer', pseudonym: 'Chilly-Jewelry' })
    const b = walletLabel({ wallet: W, chosenName: 'Ryan Nijboer', pseudonym: 'Chilly-Jewelry' })
    expect(a).toBe(b)
  })
})

// The adapters are the whole point: every call site classifies its own fields into
// chosen-vs-pseudonym once, here, instead of writing another `a || b || c` chain
// that looks right locally and disagrees with the next panel over.
describe('adapters agree with each other', () => {
  it('a trade row and a holder row for one wallet produce the same label', () => {
    const trade = { proxyWallet: W, traderName: 'Ryan Nijboer', userUsername: 'Chilly-Jewelry' }
    const holder = { proxyWallet: W, name: 'Ryan Nijboer', pseudonym: 'Chilly-Jewelry' }
    expect(traderLabel(trade)).toBe(holderLabel(holder))
  })

  // The exact reported bug: the tape only carried the pseudonym, the holders
  // endpoint carried the chosen name, and the two panels sat on the same page.
  // They must not diverge into two people — one is simply better informed.
  it('a pseudonym-only row and a name-bearing row are both stable, not swapped', () => {
    const tapeOnly = traderLabel({ proxyWallet: W, userUsername: 'Chilly-Jewelry' })
    const enriched = holderLabel({ proxyWallet: W, name: 'Ryan Nijboer', pseudonym: 'Chilly-Jewelry' })
    expect(tapeOnly).toBe('Chilly-Jewelry')
    expect(enriched).toBe('Ryan Nijboer')
    // Neither is the wallet, and neither is empty — the UI decides which surface it
    // trusts, but each one is internally consistent across renders.
    expect(tapeOnly).not.toBe('')
    expect(enriched).not.toBe('')
  })

  it('holderLabel accepts either wallet field name', () => {
    expect(holderLabel({ wallet: W, pseudonym: 'Chilly-Jewelry' })).toBe('Chilly-Jewelry')
    expect(holderLabel({ proxyWallet: W, pseudonym: 'Chilly-Jewelry' })).toBe('Chilly-Jewelry')
  })

  it('an unnamed wallet gets the same fallback from both adapters', () => {
    expect(traderLabel({ proxyWallet: W })).toBe(holderLabel({ proxyWallet: W }))
    expect(traderLabel({ proxyWallet: W })).toBe(shortWallet(W))
  })
})
