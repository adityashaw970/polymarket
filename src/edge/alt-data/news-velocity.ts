// ============================================================================
// EDGE SOURCE 4: NEWS VELOCITY SCANNER — be the first to react
// ============================================================================
//
// WHY THIS WORKS:
// Polymarket has markets on everything: politics, crypto, weather, tech, sports.
// When a news event breaks, there's a window of 30 seconds to 5 minutes before
// traders react and move the price. If we detect the news first, we can:
//   - Buy YES on "Will X happen?" if news confirms X happened
//   - Sell/short the opposite side
//
// Example: "Will there be an earthquake >6.0 this week?" — USGS publishes quake
// data in real-time. We poll every 10 seconds and buy YES the instant a 6.0+ hits.
//
// INSTITUTIONAL PARALLEL: Firms like RavenPack, Bloomberg Terminal, and Dataminr
// charge $50k+/year for news velocity feeds. We use free RSS/APIs.
//
// DATA SOURCES:
//   - USGS Earthquake API (real-time, free, no key)
//   - NOAA Weather API (severe weather alerts, free)
//   - RSS feeds from major news sources
//   - CoinDesk/CoinTelegraph RSS (crypto news)
//   - Government data feeds (BLS, Fed, Treasury)
//   - Twitter/X trending topics (via Nitter or similar)

export interface NewsEvent {
  source: string
  headline: string
  category: string
  severity: 'low' | 'medium' | 'high' | 'critical'
  timestamp: number
  url?: string
  keywords: string[]
  relevantMarkets?: string[]  // Polymarket slugs this might affect
}

export interface NewsSignal {
  event: NewsEvent
  matchedMarket: string
  direction: 'buy_yes' | 'buy_no'
  confidence: number
  estimatedEdgeCents: number
}

// ─── USGS Earthquake API ─────────────────────────────────────────────────────
// Free, real-time, updates every 60 seconds. Perfect for earthquake markets.
const USGS_FEED = 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary'

async function fetchJson(url: string, timeoutMs = 10000): Promise<any> {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return r.json()
}

export async function checkEarthquakes(minMagnitude = 5.0): Promise<NewsEvent[]> {
  const events: NewsEvent[] = []
  
  try {
    // Last hour of earthquakes (all magnitudes, then filter)
    const data = await fetchJson(`${USGS_FEED}/all_hour.geojson`)
    
    for (const feature of (data.features ?? [])) {
      const mag = feature.properties?.mag
      const place = feature.properties?.place ?? 'Unknown'
      const time = feature.properties?.time ?? Date.now()
      
      if (mag < minMagnitude) continue
      
      events.push({
        source: 'USGS',
        headline: `M${mag} earthquake: ${place}`,
        category: 'earthquake',
        severity: mag >= 7 ? 'critical' : mag >= 6 ? 'high' : 'medium',
        timestamp: time,
        url: feature.properties?.url,
        keywords: ['earthquake', `magnitude ${mag}`, place.toLowerCase()],
      })
    }
  } catch {}
  
  return events
}

// ─── NOAA Weather Alerts ──────────────────────────────────────────────────────
// For markets like "Will temperature in NYC exceed 100°F?"
const NOAA_API = 'https://api.weather.gov'

export async function checkWeatherAlerts(): Promise<NewsEvent[]> {
  const events: NewsEvent[] = []
  
  try {
    const data = await fetchJson(`${NOAA_API}/alerts/active?status=actual&severity=extreme,severe`)
    
    for (const feature of (data.features ?? []).slice(0, 20)) {
      const props = feature.properties
      events.push({
        source: 'NOAA',
        headline: props.headline || props.event,
        category: 'weather',
        severity: props.severity === 'Extreme' ? 'critical' : 'high',
        timestamp: Date.parse(props.effective || props.sent) || Date.now(),
        keywords: [
          'weather', props.event?.toLowerCase(),
          ...(props.areaDesc?.toLowerCase().split(',').map((s: string) => s.trim()) ?? []),
        ].filter(Boolean),
      })
    }
  } catch {}
  
  return events
}

// ─── RSS News Feed Scanner ───────────────────────────────────────────────────
// Monitor major news RSS feeds for breaking events
const RSS_FEEDS = [
  { url: 'https://rss.nytimes.com/services/xml/rss/nyt/HomePage.xml', source: 'NYTimes', category: 'general' },
  { url: 'https://feeds.bbci.co.uk/news/rss.xml', source: 'BBC', category: 'general' },
  { url: 'https://www.coindesk.com/arc/outboundfeeds/rss/', source: 'CoinDesk', category: 'crypto' },
  { url: 'https://cointelegraph.com/rss', source: 'CoinTelegraph', category: 'crypto' },
  { url: 'https://www.federalreserve.gov/feeds/press_all.xml', source: 'FederalReserve', category: 'economics' },
]

const seenHeadlines = new Set<string>()

export async function scanRSSFeeds(): Promise<NewsEvent[]> {
  const events: NewsEvent[] = []
  
  for (const feed of RSS_FEEDS) {
    try {
      const r = await fetch(feed.url, { signal: AbortSignal.timeout(8000) })
      const text = await r.text()
      
      // Simple XML parsing for RSS items
      const items = text.match(/<item>[\s\S]*?<\/item>/g) ?? []
      
      for (const item of items.slice(0, 10)) {
        const title = item.match(/<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?<\/title>/)?.[1] ?? ''
        const pubDate = item.match(/<pubDate>(.*?)<\/pubDate>/)?.[1]
        const link = item.match(/<link>(.*?)<\/link>/)?.[1]
        
        if (!title || seenHeadlines.has(title)) continue
        
        const pubTime = pubDate ? Date.parse(pubDate) : Date.now()
        const ageMs = Date.now() - pubTime
        
        // Only care about news from last 30 minutes
        if (ageMs > 30 * 60 * 1000) continue
        
        seenHeadlines.add(title)
        
        // Extract keywords from title
        const keywords = title.toLowerCase()
          .split(/[\s,\-:]+/)
          .filter(w => w.length > 3)
        
        // Determine severity based on language
        let severity: NewsEvent['severity'] = 'low'
        const lowerTitle = title.toLowerCase()
        if (/breaking|urgent|just in|alert/i.test(lowerTitle)) severity = 'high'
        if (/crash|collapse|war|attack|dead|killed|crisis/i.test(lowerTitle)) severity = 'critical'
        if (/rise|fall|surge|plunge|soar|dump/i.test(lowerTitle)) severity = 'medium'
        
        events.push({
          source: feed.source,
          headline: title,
          category: feed.category,
          severity,
          timestamp: pubTime,
          url: link,
          keywords,
        })
      }
    } catch {}
  }
  
  // GC old headlines (keep last 1000)
  if (seenHeadlines.size > 1000) {
    const arr = [...seenHeadlines]
    for (let i = 0; i < arr.length - 500; i++) seenHeadlines.delete(arr[i])
  }
  
  return events
}

// ─── Crypto-specific data feeds ──────────────────────────────────────────────
// CoinGecko API for rapid price move detection across many tokens
export async function checkCryptoMomentum(): Promise<NewsEvent[]> {
  const events: NewsEvent[] = []
  
  try {
    // Check for coins with large 1h price changes
    const data = await fetchJson(
      'https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=20&page=1&price_change_percentage=1h'
    )
    
    for (const coin of (data ?? [])) {
      const change1h = coin.price_change_percentage_1h_in_currency
      if (change1h == null || Math.abs(change1h) < 3) continue // 3% move in 1h is significant
      
      events.push({
        source: 'CoinGecko',
        headline: `${coin.symbol.toUpperCase()} ${change1h > 0 ? '📈 +' : '📉 '}${change1h.toFixed(1)}% in 1 hour ($${coin.current_price})`,
        category: 'crypto',
        severity: Math.abs(change1h) > 10 ? 'critical' : Math.abs(change1h) > 5 ? 'high' : 'medium',
        timestamp: Date.now(),
        keywords: [coin.symbol, coin.id, change1h > 0 ? 'pump' : 'dump', 'crypto'],
      })
    }
  } catch {}
  
  return events
}

// ─── Federal Reserve & Economic Data ─────────────────────────────────────────
// For markets on interest rates, inflation, employment
export async function checkFedSchedule(): Promise<NewsEvent[]> {
  const events: NewsEvent[] = []
  
  try {
    // FRED API for economic data releases
    // Check if any major release is happening today
    const today = new Date().toISOString().slice(0, 10)
    const data = await fetchJson(
      `https://api.stlouisfed.org/fred/releases/dates?api_key=${process.env.FRED_API_KEY || 'demo'}&realtime_start=${today}&realtime_end=${today}&file_type=json`
    ).catch(() => null)
    
    if (data?.release_dates) {
      for (const release of data.release_dates) {
        events.push({
          source: 'FRED',
          headline: `Economic data release: ${release.release_name}`,
          category: 'economics',
          severity: 'medium',
          timestamp: Date.parse(release.date) || Date.now(),
          keywords: ['economics', 'data', 'federal', release.release_name?.toLowerCase()].filter(Boolean),
        })
      }
    }
  } catch {}
  
  return events
}

// ─── Match news events to Polymarket markets ─────────────────────────────────
export function matchNewsToMarkets(
  events: NewsEvent[],
  markets: Array<{ question: string; slug: string; outcomes: string[]; outcomePrices: string[] }>
): NewsSignal[] {
  const signals: NewsSignal[] = []
  
  for (const event of events) {
    if (event.severity === 'low') continue // Only trade on significant news
    
    for (const market of markets) {
      const qLower = market.question.toLowerCase()
      
      // Check keyword overlap
      const matchedKeywords = event.keywords.filter(kw => kw.length > 3 && qLower.includes(kw))
      if (matchedKeywords.length < 2) continue // Need at least 2 keyword matches
      
      const confidence = Math.min(0.9, matchedKeywords.length * 0.2)
      
      // Determine direction based on news sentiment
      let direction: NewsSignal['direction'] = 'buy_yes'
      
      // Earthquake → "Will there be an earthquake?" → buy YES
      if (event.category === 'earthquake' && qLower.includes('earthquake')) {
        direction = 'buy_yes'
      }
      // Crypto dump → "Will BTC be above $X?" → buy NO
      else if (event.category === 'crypto' && event.headline.includes('📉') && qLower.includes('above')) {
        direction = 'buy_no'
      }
      // Crypto pump → "Will BTC be above $X?" → buy YES
      else if (event.category === 'crypto' && event.headline.includes('📈') && qLower.includes('above')) {
        direction = 'buy_yes'
      }
      
      const prices = typeof market.outcomePrices === 'string' ? JSON.parse(market.outcomePrices) : market.outcomePrices
      const currentPrice = Number(prices[direction === 'buy_yes' ? 0 : 1])
      const estimatedEdge = (1 - currentPrice) * confidence * 100 // rough estimate
      
      if (estimatedEdge > 3) { // Need at least 3c of estimated edge
        signals.push({
          event,
          matchedMarket: market.question,
          direction,
          confidence,
          estimatedEdgeCents: +estimatedEdge.toFixed(1),
        })
      }
    }
  }
  
  return signals.sort((a, b) => b.estimatedEdgeCents - a.estimatedEdgeCents)
}
