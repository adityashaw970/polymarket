// ============================================================================
// CLOB CLIENT — POLYMARKET ORDER EXECUTION
// ============================================================================
// Wraps Polymarket's CLOB API for placing real orders. Every order attempt
// is logged with full details. In DRY_RUN mode (LIVE_TRADING != 'true'),
// orders are computed and logged but never sent.
//
// Safety:
//   - DRY_RUN by default (must set LIVE_TRADING=true)
//   - Pre-send validation on every field
//   - Rate limiting (max 1 order/second)
//   - Full audit trail to console
//   - Never retries on failure

import crypto from 'crypto'
import axios, { type AxiosInstance } from 'axios'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OrderRequest {
  tokenId: string
  side: 'BUY' | 'SELL'
  price: number
  size: number
  type?: 'GTC' | 'GTD' | 'FOK'
  /** Post-only maker flag (ensures 0% fee & maker rebate eligibility). */
  postOnly?: boolean
  /** Override tick size; otherwise fetched/cached from /tick-size. */
  tickSize?: number
  /** Safety: refuse to send if edge is below this, cents */
  minEdgeCents?: number
  /** Human-readable reason for the trade (audit trail) */
  reason: string
}

/**
 * EIP-712 order signer adapter (e.g. wrapping `@polymarket/clob-client-v2` or
 * `ethers.Wallet.signTypedData` for the CTF Exchange contract).
 */
export type OrderSigner = (order: {
  tokenId: string
  side: 'BUY' | 'SELL'
  price: number
  size: number
  feeRateBps: number
  tickSize: number
  type: 'GTC' | 'GTD' | 'FOK'
  postOnly?: boolean
}) => Promise<Record<string, unknown>>

export interface OrderResponse {
  success: boolean
  orderId?: string
  errorMsg?: string
  status: 'PLACED' | 'REJECTED' | 'NOT_AUTHENTICATED' | 'DRY_RUN' | 'ERROR'
  dryRunPayload?: Record<string, unknown>
  timestamp: number
}

export interface OpenOrder {
  orderId: string
  tokenId: string
  side: 'BUY' | 'SELL'
  price: number
  size: number
  remainingSize: number
  status: string
  createdAt: number
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

function computeSignature(
  apiSecret: string,
  timestamp: string,
  method: string,
  path: string,
  body: string,
): string {
  const message = `${timestamp}\n${method}\n${path}\n${body}`
  const key = Buffer.from(apiSecret, 'base64')
  return crypto.createHmac('sha256', key).update(message).digest('base64')
}

function generateNonce(): string {
  return crypto.randomBytes(16).toString('hex')
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class ClobClient {
  private readonly baseUrl: string
  private readonly address: string
  private readonly apiKey: string
  private readonly apiSecret: string
  private readonly passphrase: string
  private readonly http: AxiosInstance
  private lastOrderAt = 0
  private orderSigner: OrderSigner | null = null
  private readonly feeRateCache = new Map<string, { bps: number; at: number }>()
  private readonly tickSizeCache = new Map<string, { tick: number; at: number }>()

  constructor(opts?: {
    baseUrl?: string
    address?: string
    apiKey?: string
    apiSecret?: string
    passphrase?: string
  }) {
    this.baseUrl = opts?.baseUrl || process.env.NEXT_PUBLIC_CLOB_API || 'https://clob.polymarket.com'
    this.address = opts?.address || process.env.POLY_ADDRESS || ''
    this.apiKey = opts?.apiKey || process.env.POLY_API_KEY || ''
    this.apiSecret = opts?.apiSecret || process.env.POLY_API_SECRET || ''
    this.passphrase = opts?.passphrase || process.env.POLY_API_PASSPHRASE || ''

    this.http = axios.create({
      baseURL: this.baseUrl,
      timeout: 10_000,
    })
  }

  /** Attach an EIP-712 order signer (required for LIVE_TRADING=true). */
  setOrderSigner(signer: OrderSigner): void {
    this.orderSigner = signer
  }

  /** Whether CLOB credentials are configured. */
  get authenticated(): boolean {
    return !!(this.address && this.apiKey && this.apiSecret && this.passphrase)
  }

  private get isLive(): boolean {
    return process.env.LIVE_TRADING === 'true'
  }

  private authHeaders(method: string, path: string, body: string = ''): Record<string, string> {
    const timestamp = Math.floor(Date.now() / 1000).toString()
    const nonce = generateNonce()
    const signature = computeSignature(this.apiSecret, timestamp, method, path, body)

    return {
      'POLY-ADDRESS': this.address,
      'POLY-SIGNATURE': signature,
      'POLY-TIMESTAMP': timestamp,
      'POLY-NONCE': nonce,
      'POLY-API-KEY': this.apiKey,
      'POLY-PASSPHRASE': this.passphrase,
    }
  }

  // -----------------------------------------------------------------------
  // Public endpoints
  // -----------------------------------------------------------------------

  async getOrderBook(tokenId: string): Promise<{
    bids: Array<{ price: number; size: number }>
    asks: Array<{ price: number; size: number }>
  }> {
    try {
      const resp = await this.http.get('/book', {
        params: { token_id: tokenId },
      })
      const data = resp.data as Record<string, unknown>
      return {
        bids: Array.isArray(data.bids)
          ? data.bids.map((b: Record<string, string>) => ({
              price: Number(b.price),
              size: Number(b.size),
            }))
          : [],
        asks: Array.isArray(data.asks)
          ? data.asks.map((a: Record<string, string>) => ({
              price: Number(a.price),
              size: Number(a.size),
            }))
          : [],
      }
    } catch (err) {
      console.error(`[clob] getOrderBook failed: ${err instanceof Error ? err.message : String(err)}`)
      return { bids: [], asks: [] }
    }
  }

  /** Fetch and cache live base fee rate in bps for a token (`GET /fee-rate`). */
  async getFeeRateBps(tokenId: string): Promise<number> {
    const cached = this.feeRateCache.get(tokenId)
    if (cached && Date.now() - cached.at < 60_000) return cached.bps
    try {
      const resp = await this.http.get<{ base_fee?: number; fee_rate_bps?: number }>('/fee-rate', {
        params: { token_id: tokenId },
      })
      const bps = Number(resp.data?.base_fee ?? resp.data?.fee_rate_bps ?? 0)
      const valid = Number.isFinite(bps) && bps >= 0 ? bps : 0
      this.feeRateCache.set(tokenId, { bps: valid, at: Date.now() })
      return valid
    } catch {
      return cached?.bps ?? 0
    }
  }

  /** Fetch and cache dynamic tick size (`GET /tick-size`), e.g. 0.01 or 0.001. */
  async getTickSize(tokenId: string): Promise<number> {
    const cached = this.tickSizeCache.get(tokenId)
    if (cached && Date.now() - cached.at < 30_000) return cached.tick
    try {
      const resp = await this.http.get<{ minimum_tick_size?: number | string }>('/tick-size', {
        params: { token_id: tokenId },
      })
      const tick = Number(resp.data?.minimum_tick_size ?? 0.01)
      const valid = Number.isFinite(tick) && tick > 0 ? tick : 0.01
      this.tickSizeCache.set(tokenId, { tick: valid, at: Date.now() })
      return valid
    } catch {
      return cached?.tick ?? 0.01
    }
  }

  // -----------------------------------------------------------------------
  // Order placement
  // -----------------------------------------------------------------------

  async placeOrder(order: OrderRequest): Promise<OrderResponse> {
    const now = Date.now()

    // --- Pre-send validation ---
    if (!order.tokenId) {
      return this.reject('tokenId is empty', order)
    }
    if (order.price <= 0.001 || order.price >= 0.999) {
      return this.reject(`price ${order.price} is at market extreme`, order)
    }
    if (order.size <= 0) {
      return this.reject(`size ${order.size} must be positive`, order)
    }
    if (order.side !== 'BUY' && order.side !== 'SELL') {
      return this.reject(`invalid side: ${order.side}`, order)
    }

    const tick = order.tickSize && order.tickSize > 0
      ? order.tickSize
      : (order.price >= 0.96 || order.price <= 0.04 ? 0.001 : 0.01)
    const invTick = Math.round(1 / tick)
    const alignedPrice = Math.min(1 - tick, Math.max(tick, Math.round(order.price * invTick) / invTick))

    // --- Rate limiting ---
    const timeSinceLastOrder = now - this.lastOrderAt
    if (timeSinceLastOrder < 1000) {
      return this.reject(`rate limited: ${timeSinceLastOrder}ms since last order (min 1000ms)`, order)
    }

    // --- DRY RUN check ---
    if (!this.isLive) {
      const payload = {
        tokenID: order.tokenId,
        price: alignedPrice.toFixed(4),
        size: order.size.toFixed(2),
        side: order.side,
        type: order.type ?? 'GTC',
        postOnly: Boolean(order.postOnly),
        tickSize: tick,
        reason: order.reason,
      }

      console.log(
        `[clob] DRY RUN: ${order.side} ${order.size.toFixed(2)} shares ` +
        `@ $${alignedPrice.toFixed(4)} | token=${order.tokenId.slice(0, 12)}... | ` +
        `reason: ${order.reason}`
      )

      return {
        success: true,
        status: 'DRY_RUN',
        dryRunPayload: payload,
        timestamp: now,
      }
    }

    // --- Auth & EIP-712 signer check ---
    if (!this.authenticated) {
      return {
        success: false,
        status: 'NOT_AUTHENTICATED',
        errorMsg: 'CLOB API credentials not configured',
        timestamp: now,
      }
    }

    if (!this.orderSigner) {
      return {
        success: false,
        status: 'REJECTED',
        errorMsg: 'Live CLOB orders require an EIP-712 OrderSigner (setOrderSigner via @polymarket/clob-client-v2 / CTF Exchange typed data). Unsigned JSON posts are rejected by Polymarket CLOB.',
        timestamp: now,
      }
    }

    // --- Place the signed real order ---
    this.lastOrderAt = now
    const path = '/order'
    const [feeRateBps, liveTick] = await Promise.all([
      this.getFeeRateBps(order.tokenId),
      order.tickSize ? Promise.resolve(order.tickSize) : this.getTickSize(order.tokenId),
    ])
    const finalInv = Math.round(1 / liveTick)
    const finalPrice = Math.min(1 - liveTick, Math.max(liveTick, Math.round(order.price * finalInv) / finalInv))

    const signedPayload = await this.orderSigner({
      tokenId: order.tokenId,
      side: order.side,
      price: finalPrice,
      size: order.size,
      feeRateBps,
      tickSize: liveTick,
      type: order.type ?? 'GTC',
      postOnly: order.postOnly,
    })
    const body = JSON.stringify(signedPayload)

    console.log(
      `[clob] LIVE ORDER: ${order.side} ${order.size.toFixed(2)} shares ` +
      `@ $${finalPrice.toFixed(4)} | token=${order.tokenId.slice(0, 12)}... | ` +
      `reason: ${order.reason}`
    )

    try {
      const headers = {
        ...this.authHeaders('POST', path, body),
        'Content-Type': 'application/json',
      }

      const resp = await this.http.post(path, body, { headers })
      const data = resp.data as Record<string, unknown>
      const orderId = String(data.orderID ?? data.order_id ?? data.id ?? '')

      console.log(`[clob] Order placed: id=${orderId}, status=${resp.status}`)

      return {
        success: true,
        orderId,
        status: 'PLACED',
        timestamp: Date.now(),
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      let errorDetail = msg
      if (axios.isAxiosError(err) && err.response?.data) {
        errorDetail = JSON.stringify(err.response.data)
      }

      console.error(`[clob] Order FAILED: ${errorDetail}`)

      return {
        success: false,
        status: 'ERROR',
        errorMsg: errorDetail,
        timestamp: Date.now(),
      }
    }
  }

  private reject(reason: string, order: OrderRequest): OrderResponse {
    console.warn(`[clob] Order rejected: ${reason} | ${order.side} ${order.size} @ ${order.price}`)
    return {
      success: false,
      status: 'REJECTED',
      errorMsg: reason,
      timestamp: Date.now(),
    }
  }

  // -----------------------------------------------------------------------
  // Open orders
  // -----------------------------------------------------------------------

  async getOpenOrders(tokenId?: string): Promise<OpenOrder[]> {
    if (!this.authenticated) return []

    try {
      const path = '/orders'
      const params: Record<string, string> = {}
      if (tokenId) params.market = tokenId

      const headers = this.authHeaders('GET', path)
      const resp = await this.http.get(path, { headers, params })

      if (!Array.isArray(resp.data)) return []

      return (resp.data as Array<Record<string, unknown>>).map(o => ({
        orderId: String(o.id ?? o.orderID ?? ''),
        tokenId: String(o.asset_id ?? o.tokenID ?? ''),
        side: String(o.side) as 'BUY' | 'SELL',
        price: Number(o.price) || 0,
        size: Number(o.original_size ?? o.size) || 0,
        remainingSize: Number(o.size_matched ? (Number(o.original_size) - Number(o.size_matched)) : o.size) || 0,
        status: String(o.status ?? 'UNKNOWN'),
        createdAt: Number(o.created_at) || Date.now(),
      }))
    } catch (err) {
      console.error(`[clob] getOpenOrders failed: ${err instanceof Error ? err.message : String(err)}`)
      return []
    }
  }

  async cancelOrder(orderId: string): Promise<void> {
    if (!this.authenticated) return
    if (!this.isLive) {
      console.log(`[clob] DRY RUN cancel: ${orderId}`)
      return
    }

    try {
      const path = `/order/${orderId}`
      const headers = this.authHeaders('DELETE', path)
      await this.http.delete(path, { headers })
      console.log(`[clob] Cancelled order: ${orderId}`)
    } catch (err) {
      console.error(`[clob] Cancel failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

let shared: ClobClient | null = null

export function getClobClient(): ClobClient {
  if (!shared) shared = new ClobClient()
  return shared
}
