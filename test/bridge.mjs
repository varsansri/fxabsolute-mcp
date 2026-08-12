/**
 * End-to-end bridge test against the real Supabase Realtime service.
 * Stands up a fake browser and a real agent side, then round-trips a message.
 *
 *   node test/bridge.mjs
 */

import { createClient } from '@supabase/supabase-js'
import * as bridge from '../src/bridge.js'

const ORIGIN = process.env.FXA_ORIGIN || 'https://www.fxabsolute.com'

let failed = 0
const check = (label, ok, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`)
}

const cfg = await (await fetch(`${ORIGIN}/bridge-config.json`)).json()
check('bridge config is published', !!cfg.supabaseUrl && !!cfg.supabasePublishableKey)

const CODE = 'TEST' + Math.random().toString(36).slice(2, 4).toUpperCase()

// ── Fake browser side ────────────────────────────────────────────────────────
const browser = createClient(cfg.supabaseUrl, cfg.supabasePublishableKey, {
  auth: { persistSession: false, autoRefreshToken: false },
})

const got = { hello: null, reply: null, typing: [] }
const chan = browser.channel(`fxa-bridge-${CODE}`, { config: { broadcast: { self: false } } })
chan.on('broadcast', { event: 'hello' },  ({ payload }) => { got.hello = payload })
chan.on('broadcast', { event: 'reply' },  ({ payload }) => { got.reply = payload })
chan.on('broadcast', { event: 'typing' }, ({ payload }) => { got.typing.push(payload.on) })

await new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('browser subscribe timed out')), 15000)
  chan.subscribe(s => { if (s === 'SUBSCRIBED') { clearTimeout(t); res() } })
})
check('browser joined the channel', true)

// ── Agent side ───────────────────────────────────────────────────────────────
const joined = await bridge.connect(CODE, 'Test Agent')
check('agent connected', joined === CODE, joined)
check('agent reports connected', bridge.isConnected())

const wait = ms => new Promise(r => setTimeout(r, ms))
await wait(1200)
check('browser saw the agent announce itself', got.hello?.agent === 'Test Agent', JSON.stringify(got.hello))

// ── Trader -> agent, with chart context ──────────────────────────────────────
const pending = bridge.waitForMessage(20)
await wait(400)
await chan.send({
  type: 'broadcast', event: 'message',
  payload: {
    id: 'm1', text: 'is this trendline respected?',
    context: { instrument: 'EURUSD', timeframe: 'M15', drawings: [{ tool: 'trend line', heightInPips: 42 }] },
  },
})

const received = await pending
check('agent received the message', received?.text === 'is this trendline respected?', JSON.stringify(received?.text))
check('chart context came through', received?.context?.instrument === 'EURUSD',
  JSON.stringify(received?.context?.drawings))

// ── Buffering: a message sent while nobody is parked must not be lost ────────
await chan.send({ type: 'broadcast', event: 'message', payload: { id: 'm2', text: 'second one' } })
await wait(900)
const buffered = await bridge.waitForMessage(10)
check('message sent between polls was buffered', buffered?.text === 'second one', JSON.stringify(buffered?.text))

// ── Agent -> trader ──────────────────────────────────────────────────────────
await bridge.setTyping(true)
await wait(500)
await bridge.reply('It held 3 of 4 touches.')
await wait(1200)
check('trader received the reply', got.reply?.text === 'It held 3 of 4 touches.', JSON.stringify(got.reply))
check('thinking indicator toggled on then off', got.typing.includes(true) && got.typing.includes(false),
  JSON.stringify(got.typing))

// ── Timeout path ─────────────────────────────────────────────────────────────
const t0 = Date.now()
const none = await bridge.waitForMessage(5)
check('returns null on timeout', none === null, `after ${((Date.now() - t0) / 1000).toFixed(1)}s`)

// ── Validation + teardown ────────────────────────────────────────────────────
let threw = false
try { await bridge.connect('nope!') } catch { threw = true }
check('rejects a malformed pairing code', threw)

check('disconnect returns true', await bridge.disconnect() === true)
check('reports disconnected', !bridge.isConnected())

await browser.removeChannel(chan)
console.log(`\n${failed ? `${failed} FAILED` : 'all passed'}`)
process.exit(failed ? 1 : 0)
