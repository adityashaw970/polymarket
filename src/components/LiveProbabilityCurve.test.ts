import { describe, expect, it } from 'vitest'
import {
  buildSmoothSvgPath,
  buildWhaleChartMarkers,
  findNearestPoint,
  formatDurationSpan,
  formatExactMsTime,
  sliceSeriesToWindow,
} from './LiveProbabilityCurve'

describe('buildSmoothSvgPath', () => {
  it('handles empty, single, and two-point series cleanly', () => {
    expect(buildSmoothSvgPath([], 0, 100)).toBe('')
    expect(buildSmoothSvgPath([{ x: 10, y: 50 }], 0, 100)).toBe('M 10.00 50.00')
    expect(buildSmoothSvgPath([{ x: 10, y: 50 }, { x: 20, y: 60 }], 0, 100)).toBe('M 10.00 50.00 L 20.00 60.00')
  })

  it('produces cubic Bezier segments clamped strictly within [yMin, yMax]', () => {
    const pts = [
      { x: 0, y: 100 },
      { x: 50, y: 100 },
      { x: 100, y: 0 },
      { x: 150, y: 0 },
    ]
    const path = buildSmoothSvgPath(pts, 0, 100)
    expect(path).toContain(' C ')
    // Extract all numeric coordinates and verify none overshoot [0, 100] on Y
    const nums = [...path.matchAll(/[-+]?\d+\.\d+/g)].map(m => Number(m[0]))
    // Every second number is a Y coordinate (M x y, C x1 y1, x2 y2, x y)
    for (let i = 1; i < nums.length; i += 2) {
      expect(nums[i]).toBeGreaterThanOrEqual(0)
      expect(nums[i]).toBeLessThanOrEqual(100)
    }
  })

  it('collapses bunched right-edge points within minDx to prevent vertical spikes', () => {
    const pts = [
      { x: 0, y: 50 },
      { x: 100, y: 50 },
      { x: 100.2, y: 10 },
      { x: 100.4, y: 90 },
      { x: 100.6, y: 40 },
    ]
    const path = buildSmoothSvgPath(pts, 0, 100, 2.0)
    // Should collapse the intermediate bunched spike points and end at y=40
    expect(path).not.toContain('10.00')
    expect(path).not.toContain('90.00')
    expect(path).toContain('40.00')
  })
})

describe('LiveProbabilityCurve ms-timestamp, zoom, and whale marker helpers', () => {
  it('formats exact millisecond timestamps and zoomed spans accurately', () => {
    const d = new Date(2026, 11, 1, 18, 19, 4, 287)
    const formatted = formatExactMsTime(d.getTime())
    expect(formatted).toBe('18:19:04.287')

    expect(formatDurationSpan(450)).toBe('450ms')
    expect(formatDurationSpan(3420)).toBe('3.42s')
    expect(formatDurationSpan(125_000)).toBe('2m 5s')
  })

  it('slices series to zoomed window while retaining boundary anchor points', () => {
    const pts = [
      { t: 1000, imb: -0.2 },
      { t: 2000, imb: 0.1 },
      { t: 3000, imb: 0.4 },
      { t: 4000, imb: 0.6 },
      { t: 5000, imb: 0.3 },
    ]
    const sliced = sliceSeriesToWindow(pts, 2500, 3500)
    expect(sliced.map(p => p.t)).toEqual([2000, 3000, 4000])
  })

  it('finds exact nearest ms sample with binary search', () => {
    const pts = [
      { t: 10_000, imb: -0.1 },
      { t: 10_400, imb: 0.25 },
      { t: 10_900, imb: 0.55 },
    ]
    expect(findNearestPoint(pts, 10_350)?.t).toBe(10_400)
    expect(findNearestPoint(pts, 10_800)?.t).toBe(10_900)
  })

  it('merges and deduplicates buy/sell whale orders across outcomes with normalized ms timestamps', () => {
    const tokens = [
      {
        tokenId: 'tok-a',
        outcomeName: 'Team A',
        analytics: {
          whaleOrders: [
            { side: 'BUY' as const, price: 0.87, size: 2000, timestamp: 1_796_115_750, modifiedZ: 5.2, sizeVsMedian: 8 },
          ],
        },
        recentTrades: [],
        bookSnapshot: null,
        hasLiveBook: true,
        edge: null,
        signal: null,
        eventState: null,
        unattributedTrades: 0,
      },
      {
        tokenId: 'tok-b',
        outcomeName: 'Team B',
        analytics: {
          whaleOrders: [
            { side: 'SELL' as const, price: 0.14, size: 3000, timestamp: 1_796_115_755_412, modifiedZ: 4.1, sizeVsMedian: 6 },
          ],
        },
        recentTrades: [],
        bookSnapshot: null,
        hasLiveBook: true,
        edge: null,
        signal: null,
        eventState: null,
        unattributedTrades: 0,
      },
    ] as never

    const markers = buildWhaleChartMarkers(tokens)
    expect(markers).toHaveLength(2)
    expect(markers[0].outcomeName).toBe('Team A')
    expect(markers[0].side).toBe('BUY')
    expect(markers[0].price).toBe(0.87)
    expect(markers[0].ts).toBe(1_796_115_750_000)
    expect(markers[1].outcomeName).toBe('Team B')
    expect(markers[1].side).toBe('SELL')
    expect(markers[1].price).toBe(0.14)
    expect(markers[1].ts).toBe(1_796_115_755_412)
  })
})
