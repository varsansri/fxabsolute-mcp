/**
 * Query primitives over the candle history.
 *
 * Everything here returns plain objects meant to be read by a model: a compact
 * summary first, then a bounded sample of rows. Handing back 40,000 raw candles
 * is worse than useless — it buries the answer.
 */

import { getCandles, rangeIdx, candleAt, pipSize, digits, getManifest } from './data.js'
import { localParts, resolveSession, parseWhen, isoOf, DOW_NAMES } from './time.js'

const TF_ALIASES = {
  m1: 1, '1m': 1, m5: 5, '5m': 5, m3: 3, '3m': 3, m15: 15, '15m': 15,
  m30: 30, '30m': 30, h1: 60, '1h': 60, h2: 120, '2h': 120, h4: 240, '4h': 240,
  d1: 1440, '1d': 1440, daily: 1440, w1: 10080, '1w': 10080, weekly: 10080,
}

export function parseTimeframe(tf) {
  if (typeof tf === 'number') return tf
  const key = String(tf ?? 'M5').toLowerCase().replace(/[\s_-]/g, '')
  if (key in TF_ALIASES) return TF_ALIASES[key]
  const m = /^(\d+)(m|min|h|hour|d|day)?$/.exec(key)
  if (m) {
    const n = +m[1]
    const unit = m[2] || 'm'
    if (unit.startsWith('h')) return n * 60
    if (unit.startsWith('d')) return n * 1440
    return n
  }
  throw new Error(`Unrecognised timeframe "${tf}". Try M1, M5, M15, H1, H4, D1.`)
}

const round = (v, d = 2) => (v == null || !Number.isFinite(v) ? null : +v.toFixed(d))

function describe(values, d = 2) {
  const v = values.filter(Number.isFinite).slice().sort((a, b) => a - b)
  if (!v.length) return { n: 0 }
  const sum = v.reduce((a, b) => a + b, 0)
  const q = p => v[Math.min(v.length - 1, Math.floor(p * (v.length - 1)))]
  return {
    n: v.length,
    mean:   round(sum / v.length, d),
    median: round(q(0.5), d),
    p25:    round(q(0.25), d),
    p75:    round(q(0.75), d),
    min:    round(v[0], d),
    max:    round(v[v.length - 1], d),
  }
}

/** Per-bar metrics, with prices converted into the instrument's pip/point unit. */
function metrics(c, ps, d) {
  const range = (c.high - c.low) / ps
  const body  = Math.abs(c.close - c.open) / ps
  return {
    open:  round(c.open, d),
    high:  round(c.high, d),
    low:   round(c.low, d),
    close: round(c.close, d),
    rangePips: round(range, 1),
    bodyPips:  round(body, 1),
    wickPips:  round(range - body, 1),
    direction: c.close > c.open ? 'up' : c.close < c.open ? 'down' : 'flat',
    changePct: round(((c.close - c.open) / c.open) * 100, 4),
  }
}

// ── Tool: instruments ────────────────────────────────────────────────────────

export async function instruments() {
  const man = await getManifest()
  const rows = []
  for (const [pair, count] of Object.entries(man)) {
    rows.push({ instrument: pair, m1Candles: count, pipSize: pipSize(pair) })
  }
  return {
    instruments: rows.sort((a, b) => a.instrument.localeCompare(b.instrument)),
    baseResolution: 'M1',
    fields: ['timestamp', 'open', 'high', 'low', 'close'],
    volumeAvailable: false,
    note: 'No volume is stored — the binary format is timestamp + OHLC only. '
        + 'Range and body size are the available proxies for activity. '
        + 'Coverage dates come back with any candle query.',
  }
}

// ── Tool: candles ────────────────────────────────────────────────────────────

export async function candles({ instrument, timeframe = 'M5', from, to, limit = 200 }) {
  const mins = parseTimeframe(timeframe)
  const data = await getCandles(instrument, mins)
  const ps = pipSize(data.pair), d = digits(data.pair)

  const fromTs = parseWhen(from)
  const toTs   = parseWhen(to)
  let [i0, i1] = rangeIdx(data, fromTs, toTs)

  const total = Math.max(0, i1 - i0)
  const cap = Math.min(limit, 1000)
  // When the window is wider than the cap, the tail is what a trader means by
  // "show me" — keep the most recent bars rather than the oldest.
  const start = Math.max(i0, i1 - cap)

  const rows = []
  for (let i = start; i < i1; i++) {
    const c = candleAt(data, i)
    rows.push({ time: isoOf(c.time), ...metrics(c, ps, d) })
  }

  return {
    instrument: data.pair,
    timeframe: labelTf(mins),
    coverage: coverageOf(data),
    matched: total,
    returned: rows.length,
    truncated: total > rows.length ? `showing the most recent ${rows.length} of ${total}` : false,
    candles: rows,
  }
}

function labelTf(mins) {
  if (mins % 1440 === 0) return `D${mins / 1440}`.replace('D1', 'D1')
  if (mins % 60 === 0)   return `H${mins / 60}`
  return `M${mins}`
}

function coverageOf(data) {
  if (!data.count) return null
  return { from: isoOf(data.timestamps[0]), to: isoOf(data.timestamps[data.count - 1]), bars: data.count }
}

// ── Tool: session_scan ───────────────────────────────────────────────────────

/**
 * Walk a date range and pull specific bars out of a trading session.
 *
 * `bars: [1]` on M5 with session "nyse" means "the 09:30 five-minute candle,
 * every day" — the question that motivated this whole tool.
 *
 * Bars are numbered by their position within the session on that day, and each
 * row reports `minsFromOpen` so a missing opening bar (holiday, data gap) shows
 * up as a shifted ordinal instead of silently passing as the open.
 */
export async function sessionScan({
  instrument, session = 'newyork', timeframe = 'M5',
  bars = [1], from, to, daysOfWeek = null, includeRows = 50,
}) {
  const mins = parseTimeframe(timeframe)
  const sess = resolveSession(session)
  const data = await getCandles(instrument, mins)
  const ps = pipSize(data.pair), d = digits(data.pair)

  const wantAll  = bars === 'all' || (Array.isArray(bars) && bars.includes('all'))
  const wantSet  = wantAll ? null : new Set((Array.isArray(bars) ? bars : [bars]).map(Number))
  const dowSet   = daysOfWeek ? new Set(daysOfWeek.map(normDow)) : null

  const fromTs = parseWhen(from)
  const toTs   = parseWhen(to)
  const [i0, i1] = rangeIdx(data, fromTs, toTs)

  const picked = []
  const daysWithData = new Set()
  let curDate = null, ordinal = 0, daysSeen = 0

  for (let i = i0; i < i1; i++) {
    const ts = data.timestamps[i]
    const lp = localParts(sess.tz, ts)
    if (lp.minuteOfDay < sess.open || lp.minuteOfDay >= sess.close) continue
    if (dowSet && !dowSet.has(lp.dow)) continue

    if (lp.dateKey !== curDate) { curDate = lp.dateKey; ordinal = 0; daysSeen++ }
    daysWithData.add(lp.dateKey)
    ordinal++
    if (!wantAll && !wantSet.has(ordinal)) continue

    const c = candleAt(data, i)
    picked.push({
      date: lp.dateKey,
      localTime: `${String(lp.hour).padStart(2, '0')}:${String(lp.minute).padStart(2, '0')}`,
      utc: isoOf(ts),
      dayOfWeek: DOW_NAMES[lp.dow],
      barOfSession: ordinal,
      minsFromOpen: lp.minuteOfDay - sess.open,
      ...metrics(c, ps, d),
    })
  }

  const ranges  = picked.map(r => r.rangePips)
  const bodies  = picked.map(r => r.bodyPips)
  const ups     = picked.filter(r => r.direction === 'up').length
  const downs   = picked.filter(r => r.direction === 'down').length
  const misaligned = picked.filter(r => r.minsFromOpen !== (r.barOfSession - 1) * mins).length

  const cov = coverageOf(data)
  const winFrom = fromTs ?? (cov ? data.timestamps[0] : null)
  const winTo   = toTs   ?? (cov ? data.timestamps[data.count - 1] : null)
  const absent  = missingWeekdays(sess.tz, winFrom, winTo, daysWithData)

  return {
    instrument: data.pair,
    timeframe: labelTf(mins),
    session: { name: typeof session === 'string' ? session : 'custom', label: sess.label, timezone: sess.tz,
               localWindow: `${hm(sess.open)}–${hm(sess.close)}` },
    window: { from: from ?? coverageOf(data)?.from, to: to ?? coverageOf(data)?.to },
    tradingDays: daysSeen,
    barsMatched: picked.length,
    summary: {
      rangePips: describe(ranges, 1),
      bodyPips:  describe(bodies, 1),
      direction: { up: ups, down: downs, flat: picked.length - ups - downs,
                   upPct: picked.length ? round((ups / picked.length) * 100, 1) : null },
    },
    coverage: {
      weekdaysInWindow: absent.weekdays,
      daysWithSessionData: daysWithData.size,
      weekdaysWithNoData: absent.missing.length,
      missingPct: absent.weekdays ? round((absent.missing.length / absent.weekdays) * 100, 1) : null,
      sampleMissingDates: absent.missing.slice(0, 12),
    },
    dataQuality: [
      misaligned
        ? `${misaligned} of ${picked.length} bars did not sit exactly where their ordinal implies `
          + `(check minsFromOpen) — usually a holiday, half-day or gap in the feed.`
        : 'every returned bar sits on its expected offset from the session open',
      // A silently short sample is the failure mode that matters here: the
      // stats look perfectly healthy while a chunk of the period is simply
      // absent from the feed. Say it out loud rather than letting the caller
      // assume the window was fully covered.
      absent.missing.length > absent.weekdays * 0.03
        ? `${absent.missing.length} of ${absent.weekdays} weekdays in this window have no session data at all `
          + `(${round((absent.missing.length / absent.weekdays) * 100, 1)}%). Exchange holidays explain a handful; `
          + `the rest are gaps in the underlying feed. Treat the sample as incomplete.`
        : null,
    ].filter(Boolean).join(' '),
    volumeNote: 'Volume is not stored in this dataset; rangePips is the activity proxy.',
    returned: Math.min(picked.length, includeRows),
    rows: picked.slice(0, includeRows),
  }
}

const hm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`

/**
 * Which Mon–Fri dates in the window produced no session data at all.
 * Probes local midday so the date label can't slip across a boundary.
 */
function missingWeekdays(tz, fromTs, toTs, seen) {
  if (fromTs == null || toTs == null) return { weekdays: 0, missing: [] }
  const missing = []
  let weekdays = 0
  for (let ts = fromTs; ts < toTs; ts += 86400) {
    const lp = localParts(tz, ts + 43200)
    if (lp.dow === 0 || lp.dow === 6) continue
    weekdays++
    if (!seen.has(lp.dateKey)) missing.push(lp.dateKey)
  }
  return { weekdays, missing }
}

function normDow(v) {
  if (typeof v === 'number') return v
  const i = DOW_NAMES.findIndex(n => n.toLowerCase().startsWith(String(v).toLowerCase().slice(0, 3)))
  if (i < 0) throw new Error(`Unknown day "${v}"`)
  return i
}

// ── Tool: bucket_stats ───────────────────────────────────────────────────────

/**
 * Group every bar in a window by a calendar bucket and summarise movement.
 * Answers "which hour actually moves" / "is Monday different" without the
 * caller having to pull candles down and count them.
 */
export async function bucketStats({
  instrument, timeframe = 'H1', groupBy = 'hour',
  from, to, timezone = 'UTC',
}) {
  const mins = parseTimeframe(timeframe)
  const data = await getCandles(instrument, mins)
  const ps = pipSize(data.pair)

  const fromTs = parseWhen(from)
  const toTs   = parseWhen(to)
  const [i0, i1] = rangeIdx(data, fromTs, toTs)

  const groups = new Map()
  for (let i = i0; i < i1; i++) {
    const ts = data.timestamps[i]
    const lp = localParts(timezone, ts)
    const key =
      groupBy === 'dow'   ? DOW_NAMES[lp.dow] :
      groupBy === 'month' ? String(lp.month).padStart(2, '0') :
      groupBy === 'year'  ? String(lp.year) :
      String(lp.hour).padStart(2, '0')

    let g = groups.get(key)
    if (!g) { g = { ranges: [], up: 0, down: 0 }; groups.set(key, g) }
    g.ranges.push((data.highs[i] - data.lows[i]) / ps)
    if (data.closes[i] > data.opens[i]) g.up++
    else if (data.closes[i] < data.opens[i]) g.down++
  }

  const buckets = [...groups.entries()]
    .map(([key, g]) => ({
      bucket: key,
      bars: g.ranges.length,
      rangePips: describe(g.ranges, 1),
      upPct: round((g.up / (g.up + g.down || 1)) * 100, 1),
    }))
    .sort((a, b) => a.bucket.localeCompare(b.bucket))

  const busiest = buckets.slice().sort((a, b) => (b.rangePips.mean ?? 0) - (a.rangePips.mean ?? 0))[0]

  return {
    instrument: data.pair,
    timeframe: labelTf(mins),
    groupBy,
    timezone,
    window: { from: from ?? coverageOf(data)?.from, to: to ?? coverageOf(data)?.to },
    busiest: busiest ? { bucket: busiest.bucket, meanRangePips: busiest.rangePips.mean } : null,
    buckets,
    volumeNote: 'Ranked by average bar range, not volume — volume is not in this dataset.',
  }
}

// ── Tool: level_touches ──────────────────────────────────────────────────────

/**
 * How often price came back to a level, and what it did there.
 *
 * This is the numeric answer to "is my line actually respected?" — the same
 * question a chart drawing asks visually. Touches are de-duplicated: price
 * hovering around a level for an hour is one touch, not sixty.
 */
export async function levelTouches({
  instrument, price, tolerancePips = 5, timeframe = 'M15',
  from, to, separationBars = 4, includeRows = 40,
}) {
  if (!Number.isFinite(price)) throw new Error('price is required and must be a number')

  const mins = parseTimeframe(timeframe)
  const data = await getCandles(instrument, mins)
  const ps = pipSize(data.pair), d = digits(data.pair)
  const tol = tolerancePips * ps

  const fromTs = parseWhen(from)
  const toTs   = parseWhen(to)
  const [i0, i1] = rangeIdx(data, fromTs, toTs)

  const touches = []
  let lastIdx = -Infinity

  for (let i = i0; i < i1; i++) {
    const hi = data.highs[i], lo = data.lows[i]
    // The bar reached the band if the band intersects [low, high].
    if (hi < price - tol || lo > price + tol) continue
    if (i - lastIdx < separationBars) continue
    lastIdx = i

    // Where did price go over the following bars? That is what "respected"
    // means in practice — a reaction away from the level.
    const look = Math.min(i1 - 1, i + 20)
    let maxUp = 0, maxDown = 0
    for (let j = i + 1; j <= look; j++) {
      maxUp   = Math.max(maxUp,   (data.highs[j] - price) / ps)
      maxDown = Math.max(maxDown, (price - data.lows[j]) / ps)
    }
    const crossed = data.closes[i] > price + tol || data.closes[i] < price - tol

    touches.push({
      time: isoOf(data.timestamps[i]),
      close: round(data.closes[i], d),
      approachedFrom: data.opens[i] > price ? 'above' : 'below',
      reactionUpPips: round(maxUp, 1),
      reactionDownPips: round(maxDown, 1),
      closedThrough: crossed,
    })
  }

  const reactions = touches.map(t => Math.max(t.reactionUpPips, t.reactionDownPips))
  const held = touches.filter(t => !t.closedThrough).length

  return {
    instrument: data.pair,
    timeframe: labelTf(mins),
    level: round(price, d),
    tolerancePips,
    window: { from: from ?? coverageOf(data)?.from, to: to ?? coverageOf(data)?.to },
    touches: touches.length,
    heldOnClose: held,
    heldPct: touches.length ? round((held / touches.length) * 100, 1) : null,
    reactionPips: describe(reactions, 1),
    note: `Touches within ${separationBars} bars of each other are counted once.`,
    returned: Math.min(touches.length, includeRows),
    rows: touches.slice(0, includeRows),
  }
}
