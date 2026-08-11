/**
 * Candle loading for the FXAbsolute MCP server.
 *
 * Binary layout (big-endian), identical to what the browser reads:
 *   [0..3]   uint32  candle count
 *   per candle (20 bytes):
 *     uint32  unix timestamp (seconds, UTC)
 *     float32 open, high, low, close
 *
 * NOTE: there is no volume field. 20 bytes is exactly ts + OHLC. Any tool that
 * wants volume has to say so plainly rather than inventing a proxy.
 *
 * Source resolution, in order:
 *   1. FXA_DATA_DIR              — explicit local directory
 *   2. <pkg>/../public/data      — running from inside the repo
 *   3. FXA_ORIGIN/data/*.bin     — fetched once, cached under FXA_CACHE_DIR
 */

import { readFile, writeFile, mkdir, access } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'

const HERE     = path.dirname(fileURLToPath(import.meta.url))
const REPO_DATA = path.resolve(HERE, '../../public/data')
const ORIGIN   = process.env.FXA_ORIGIN || 'https://www.fxabsolute.com'
const CACHE_DIR = process.env.FXA_CACHE_DIR || path.join(os.homedir(), '.cache', 'fxabsolute-mcp')

const pairCache = new Map()   // PAIR -> data
const aggCache  = new Map()   // `${PAIR}:${minutes}` -> data
let manifest    = null

async function exists(p) {
  try { await access(p); return true } catch { return false }
}

/** Directory holding .bin files, or null if we must go over the network. */
async function localDir() {
  if (process.env.FXA_DATA_DIR) return process.env.FXA_DATA_DIR
  if (await exists(REPO_DATA)) return REPO_DATA
  return null
}

async function readSource(filename) {
  const dir = await localDir()
  if (dir) {
    const p = path.join(dir, filename)
    if (await exists(p)) return readFile(p)
  }

  // Fall back to the live site, caching so it is a one-time cost per pair.
  const cached = path.join(CACHE_DIR, filename)
  if (await exists(cached)) return readFile(cached)

  const url = `${ORIGIN}/data/${filename}`
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Could not fetch ${url} — HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  await mkdir(CACHE_DIR, { recursive: true })
  await writeFile(cached, buf)
  return buf
}

export async function getManifest() {
  if (manifest) return manifest
  const raw = await readSource('manifest.json')
  manifest = JSON.parse(raw.toString('utf8'))
  return manifest
}

export async function listPairs() {
  return Object.keys(await getManifest()).sort()
}

function parseBin(buf) {
  // Buffer -> DataView over the exact bytes (Buffer may be a slice of a pool).
  const view  = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const count = view.getUint32(0, false)

  const timestamps = new Uint32Array(count)
  const opens  = new Float32Array(count)
  const highs  = new Float32Array(count)
  const lows   = new Float32Array(count)
  const closes = new Float32Array(count)

  let off = 4
  for (let i = 0; i < count; i++) {
    timestamps[i] = view.getUint32(off, false)
    opens[i]      = view.getFloat32(off + 4,  false)
    highs[i]      = view.getFloat32(off + 8,  false)
    lows[i]       = view.getFloat32(off + 12, false)
    closes[i]     = view.getFloat32(off + 16, false)
    off += 20
  }
  return { count, timestamps, opens, highs, lows, closes }
}

/** Base M1 candles for a pair. Cached for the life of the process. */
export async function loadPair(pair) {
  const P = pair.toUpperCase()
  if (pairCache.has(P)) return pairCache.get(P)

  const man = await getManifest()
  if (!(P in man)) {
    throw new Error(`Unknown instrument "${pair}". Available: ${Object.keys(man).sort().join(', ')}`)
  }

  const data = parseBin(await readSource(`${P}_M1.bin`))
  data.pair = P
  data.minutes = 1
  pairCache.set(P, data)
  return data
}

/**
 * Aggregate M1 into `minutes` buckets, keyed on WALL-CLOCK time.
 *
 * This deliberately differs from the browser chart, which aggregates by array
 * index (every N bars). Index bucketing is fine for bar-by-bar replay, but for
 * analysis it silently drifts: forex data has weekend and holiday gaps, so the
 * Nth group of 60 M1 bars stops lining up with a real clock hour and an "H1
 * candle" can end up straddling a weekend. Bucketing on floor(ts / period)
 * keeps every bar on a true period boundary, which is what session and
 * hour-of-day questions depend on.
 *
 * Gaps produce no bar at all rather than a synthetic one — an absent bar is
 * honest, an invented flat bar is not.
 */
export async function getCandles(pair, minutes = 1) {
  const base = await loadPair(pair)
  if (minutes === 1) return base

  const key = `${base.pair}:${minutes}`
  if (aggCache.has(key)) return aggCache.get(key)

  const period = minutes * 60
  const { count, timestamps, opens, highs, lows, closes } = base

  const outTs = new Uint32Array(count)
  const outO  = new Float32Array(count)
  const outH  = new Float32Array(count)
  const outL  = new Float32Array(count)
  const outC  = new Float32Array(count)

  let n = -1
  let curBucket = -1

  for (let i = 0; i < count; i++) {
    const bucket = Math.floor(timestamps[i] / period)
    if (bucket !== curBucket) {
      n++
      curBucket = bucket
      outTs[n] = bucket * period
      outO[n]  = opens[i]
      outH[n]  = highs[i]
      outL[n]  = lows[i]
    } else {
      if (highs[i] > outH[n]) outH[n] = highs[i]
      if (lows[i]  < outL[n]) outL[n] = lows[i]
    }
    outC[n] = closes[i]
  }
  n++

  const result = {
    pair: base.pair,
    minutes,
    count: n,
    timestamps: outTs.slice(0, n),
    opens:  outO.slice(0, n),
    highs:  outH.slice(0, n),
    lows:   outL.slice(0, n),
    closes: outC.slice(0, n),
  }
  aggCache.set(key, result)
  return result
}

/** First index with timestamp >= target (may equal data.count). */
export function lowerBound(data, targetTs) {
  let lo = 0, hi = data.count
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (data.timestamps[mid] < targetTs) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** Half-open index range [from, to) covering [fromTs, toTs). */
export function rangeIdx(data, fromTs, toTs) {
  return [
    fromTs == null ? 0 : lowerBound(data, fromTs),
    toTs   == null ? data.count : lowerBound(data, toTs),
  ]
}

export function candleAt(data, i) {
  return {
    time:  data.timestamps[i],
    open:  data.opens[i],
    high:  data.highs[i],
    low:   data.lows[i],
    close: data.closes[i],
  }
}

/** Pip size, matching the browser's convention so numbers agree across surfaces. */
export function pipSize(pair) {
  const P = pair.toUpperCase()
  if (P.includes('JPY')) return 0.01
  if (P === 'XAUUSD')    return 0.1
  if (['SPX500', 'NAS100', 'US30', 'BTCUSD', 'ETHUSD'].includes(P)) return 1
  return 0.0001
}

/** Decimal places for display, again matching the chart. */
export function digits(pair) {
  const P = pair.toUpperCase()
  if (P.includes('JPY')) return 3
  if (P === 'XAUUSD')    return 2
  if (['SPX500', 'NAS100', 'US30', 'BTCUSD', 'ETHUSD'].includes(P)) return 1
  return 5
}

export function clearCaches() {
  pairCache.clear()
  aggCache.clear()
}
