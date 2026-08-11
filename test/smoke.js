/**
 * Smoke test — runs every tool against the real candle files.
 * `node test/smoke.js` from the mcp/ directory.
 */

import { instruments, candles, sessionScan, bucketStats, levelTouches, parseTimeframe } from '../src/analysis.js'
import { offsetAt, localParts } from '../src/time.js'
import { getCandles } from '../src/data.js'

let failed = 0
function check(label, cond, detail = '') {
  const ok = !!cond
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`)
}

const t0 = Date.now()

// ── timeframe parsing ────────────────────────────────────────────────────────
check('parseTimeframe M5', parseTimeframe('M5') === 5)
check('parseTimeframe 4h', parseTimeframe('4h') === 240)
check('parseTimeframe D1', parseTimeframe('D1') === 1440)

// ── DST correctness: the whole session feature rests on this ─────────────────
const jan = Math.floor(Date.parse('2024-01-15T12:00:00Z') / 1000)
const jul = Math.floor(Date.parse('2024-07-15T12:00:00Z') / 1000)
check('NY winter offset = -5h', offsetAt('America/New_York', jan) === -5 * 3600,
  `got ${offsetAt('America/New_York', jan) / 3600}h`)
check('NY summer offset = -4h', offsetAt('America/New_York', jul) === -4 * 3600,
  `got ${offsetAt('America/New_York', jul) / 3600}h`)
check('London summer offset = +1h', offsetAt('Europe/London', jul) === 3600)
check('Tokyo has no DST', offsetAt('Asia/Tokyo', jan) === offsetAt('Asia/Tokyo', jul))

// 2024 US DST began 2024-03-10 07:00 UTC. Check the seam itself.
const before = Math.floor(Date.parse('2024-03-10T06:59:00Z') / 1000)
const after  = Math.floor(Date.parse('2024-03-10T07:01:00Z') / 1000)
check('DST transition lands on the right second',
  offsetAt('America/New_York', before) === -5 * 3600 && offsetAt('America/New_York', after) === -4 * 3600)

check('localParts maps 14:30 UTC to 09:30 NY in summer',
  localParts('America/New_York', Math.floor(Date.parse('2024-07-15T13:30:00Z') / 1000)).minuteOfDay === 9 * 60 + 30)

// ── instruments ──────────────────────────────────────────────────────────────
const inst = await instruments()
check('instruments listed', inst.instruments.length >= 14, `${inst.instruments.length} found`)
check('volume flagged unavailable', inst.volumeAvailable === false)

// ── aggregation lands on clock boundaries ────────────────────────────────────
const h1 = await getCandles('EURUSD', 60)
let offGrid = 0
for (let i = 0; i < Math.min(5000, h1.count); i++) if (h1.timestamps[i] % 3600 !== 0) offGrid++
check('H1 bars sit on exact hour boundaries', offGrid === 0, `${offGrid} off-grid`)

let nonMono = 0
for (let i = 1; i < Math.min(5000, h1.count); i++) if (h1.timestamps[i] <= h1.timestamps[i - 1]) nonMono++
check('H1 timestamps strictly increasing', nonMono === 0, `${nonMono} out of order`)

// OHLC invariants must survive aggregation.
let bad = 0
for (let i = 0; i < Math.min(20000, h1.count); i++) {
  const { highs: H, lows: L, opens: O, closes: C } = h1
  if (H[i] < L[i] || O[i] > H[i] || O[i] < L[i] || C[i] > H[i] || C[i] < L[i]) bad++
}
check('aggregated OHLC invariants hold', bad === 0, `${bad} broken bars`)

// ── candles ──────────────────────────────────────────────────────────────────
const c = await candles({ instrument: 'EURUSD', timeframe: 'H1', from: '2024-01-02', to: '2024-01-05', limit: 100 })
check('candles returned', c.candles.length > 0, `${c.candles.length} bars`)
check('candles carry coverage', !!c.coverage?.from)

// ── session scan: the motivating query ───────────────────────────────────────
const ny = await sessionScan({
  instrument: 'SPX500', session: 'nyse', timeframe: 'M5',
  bars: [1], from: '2024-01-01', to: '2024-07-01', includeRows: 3,
})
check('session scan found trading days', ny.tradingDays > 100, `${ny.tradingDays} days`)
check('session scan picked one bar per day', ny.barsMatched <= ny.tradingDays)
check('opening bars are at 09:30 local',
  ny.rows.every(r => r.localTime === '09:30'), ny.rows.map(r => r.localTime).join(','))
check('summary has range stats', ny.summary.rangePips.n > 0)

// Sanity: the NY opening 5-min bar should be livelier than a dead hour bar.
const asia = await sessionScan({
  instrument: 'SPX500', session: { tz: 'America/New_York', open: '02:00', close: '02:30' },
  timeframe: 'M5', bars: [1], from: '2024-01-01', to: '2024-07-01', includeRows: 1,
})
check('NY open moves more than 02:00 NY',
  ny.summary.rangePips.mean > asia.summary.rangePips.mean,
  `open ${ny.summary.rangePips.mean} vs quiet ${asia.summary.rangePips.mean}`)

// Weekday filter must actually filter.
const mondays = await sessionScan({
  instrument: 'EURUSD', session: 'london', timeframe: 'M15',
  bars: [1], from: '2024-01-01', to: '2024-04-01', daysOfWeek: ['Monday'], includeRows: 5,
})
check('day-of-week filter applied', mondays.rows.every(r => r.dayOfWeek === 'Monday'))

// ── bucket stats ─────────────────────────────────────────────────────────────
const bs = await bucketStats({
  instrument: 'EURUSD', timeframe: 'H1', groupBy: 'hour',
  timezone: 'UTC', from: '2024-01-01', to: '2025-01-01',
})
check('24 hourly buckets', bs.buckets.length === 24, `${bs.buckets.length}`)
check('busiest hour identified', bs.busiest?.bucket != null, `hour ${bs.busiest?.bucket}`)

const dow = await bucketStats({ instrument: 'EURUSD', timeframe: 'H1', groupBy: 'dow', from: '2024-01-01', to: '2025-01-01' })
check('weekend barely trades', (dow.buckets.find(b => b.bucket === 'Saturday')?.bars ?? 0) < 200,
  `Saturday bars: ${dow.buckets.find(b => b.bucket === 'Saturday')?.bars ?? 0}`)

// ── level touches ────────────────────────────────────────────────────────────
const lt = await levelTouches({
  instrument: 'EURUSD', price: 1.1000, tolerancePips: 5,
  timeframe: 'M15', from: '2024-01-01', to: '2025-01-01', includeRows: 5,
})
check('level touches found', lt.touches > 0, `${lt.touches} touches`)
check('held pct computed', lt.heldPct != null)

// ── error handling ───────────────────────────────────────────────────────────
let threw = false
try { await candles({ instrument: 'NOTAPAIR' }) } catch { threw = true }
check('unknown instrument rejected', threw)

threw = false
try { await sessionScan({ instrument: 'EURUSD', session: 'atlantis' }) } catch { threw = true }
check('unknown session rejected', threw)

console.log(`\n${failed ? `${failed} FAILED` : 'all passed'} in ${((Date.now() - t0) / 1000).toFixed(1)}s`)
process.exit(failed ? 1 : 0)
