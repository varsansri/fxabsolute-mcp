/**
 * Wall-clock time in a named timezone, for millions of candles.
 *
 * Session questions ("the first 5-minute candle of the New York session") are
 * only meaningful in exchange-local time, and exchange-local time moves twice a
 * year. Hard-coding "NY = 13:30 UTC" is wrong for roughly half the year, which
 * would quietly shift every result by an hour.
 *
 * Calling Intl per candle is correct but far too slow. A timezone's offset is a
 * step function that changes at most a few times a year, so we build the
 * transition table once (daily probe, then binary search for the exact second)
 * and answer each candle with a cached lookup.
 */

const TRANSITIONS = new Map()   // tz -> { starts: Int32Array(ts), offsets: Int32Array(sec) }

const TABLE_FROM = Date.UTC(2014, 0, 1) / 1000
const TABLE_TO   = Date.UTC(2032, 0, 1) / 1000
const DAY = 86400

const fmtCache = new Map()
function formatter(tz) {
  let f = fmtCache.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
    fmtCache.set(tz, f)
  }
  return f
}

/** Offset in seconds (local - UTC) at an instant. Uses Intl; call sparingly. */
function probeOffset(tz, ts) {
  const parts = formatter(tz).formatToParts(new Date(ts * 1000))
  const p = {}
  for (const { type, value } of parts) if (type !== 'literal') p[type] = +value
  const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000
  return asUTC - ts
}

function buildTable(tz) {
  const starts  = [TABLE_FROM]
  const offsets = [probeOffset(tz, TABLE_FROM)]

  let prev = offsets[0]
  for (let ts = TABLE_FROM + DAY; ts <= TABLE_TO; ts += DAY) {
    const off = probeOffset(tz, ts)
    if (off === prev) continue

    // Transition somewhere in (ts - DAY, ts]. Narrow it to the second.
    let lo = ts - DAY, hi = ts
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (probeOffset(tz, mid) === prev) lo = mid
      else hi = mid
    }
    starts.push(hi)
    offsets.push(off)
    prev = off
  }

  const table = { starts: Int32Array.from(starts), offsets: Int32Array.from(offsets) }
  TRANSITIONS.set(tz, table)
  return table
}

/** Offset in seconds (local - UTC) for a UTC timestamp. Cheap after warm-up. */
export function offsetAt(tz, ts) {
  if (tz === 'UTC') return 0
  const t = TRANSITIONS.get(tz) || buildTable(tz)
  const { starts, offsets } = t

  let lo = 0, hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid] <= ts) lo = mid
    else hi = mid - 1
  }
  return offsets[lo]
}

/**
 * Local calendar fields for a UTC timestamp.
 * Returns minute-of-day and day-of-week (0=Sun) plus Y/M/D for labelling.
 */
export function localParts(tz, ts) {
  const shifted = ts + offsetAt(tz, ts)
  const d = new Date(shifted * 1000)
  return {
    year:   d.getUTCFullYear(),
    month:  d.getUTCMonth() + 1,
    day:    d.getUTCDate(),
    hour:   d.getUTCHours(),
    minute: d.getUTCMinutes(),
    dow:    d.getUTCDay(),
    minuteOfDay: d.getUTCHours() * 60 + d.getUTCMinutes(),
    dateKey: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`,
  }
}

export const DOW_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

/**
 * Trading sessions in exchange-local time.
 * `open`/`close` are minutes from local midnight.
 */
export const SESSIONS = {
  sydney:   { tz: 'Australia/Sydney', open:  7 * 60, close: 16 * 60, label: 'Sydney' },
  tokyo:    { tz: 'Asia/Tokyo',       open:  9 * 60, close: 18 * 60, label: 'Tokyo' },
  london:   { tz: 'Europe/London',    open:  8 * 60, close: 17 * 60, label: 'London' },
  newyork:  { tz: 'America/New_York', open:  8 * 60, close: 17 * 60, label: 'New York (FX)' },
  nyse:     { tz: 'America/New_York', open:  9 * 60 + 30, close: 16 * 60, label: 'NYSE cash session' },
  // Where London and New York overlap — the highest-liquidity block of the day.
  overlap:  { tz: 'America/New_York', open:  8 * 60, close: 12 * 60, label: 'London/NY overlap' },
}

/** Resolve a session name or a custom {tz, open, close} spec. */
export function resolveSession(spec) {
  if (typeof spec === 'string') {
    const s = SESSIONS[spec.toLowerCase().replace(/[\s_-]/g, '')]
    if (!s) throw new Error(`Unknown session "${spec}". Known: ${Object.keys(SESSIONS).join(', ')}`)
    return s
  }
  if (spec && spec.tz) {
    const open  = parseHM(spec.open)
    const close = parseHM(spec.close)
    return { tz: spec.tz, open, close, label: `${spec.tz} ${spec.open}-${spec.close}` }
  }
  throw new Error('Session must be a known name or {tz, open:"HH:MM", close:"HH:MM"}')
}

function parseHM(v) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v))
  if (!m) throw new Error(`Time must be "HH:MM", got "${v}"`)
  return +m[1] * 60 + +m[2]
}

/** Parse an ISO date (YYYY-MM-DD) or full ISO datetime into a UTC unix second. */
export function parseWhen(v, fallback = null) {
  if (v == null || v === '') return fallback
  if (typeof v === 'number') return v
  const s = String(v).trim()
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00Z` : s)
  if (Number.isNaN(t)) throw new Error(`Could not parse date "${v}" — use YYYY-MM-DD`)
  return Math.floor(t / 1000)
}

export function isoOf(ts) {
  return new Date(ts * 1000).toISOString().replace('.000Z', 'Z')
}
