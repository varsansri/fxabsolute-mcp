/**
 * Agent side of the chart bridge.
 *
 * The trader opens a chart, reads out a pairing code, and their own agent
 * joins the same Supabase Realtime channel. Messages the trader types (or
 * speaks) arrive here with a structured snapshot of the chart attached.
 *
 * MCP is request/response — the server cannot wake an agent up. So the agent
 * drives: it calls fxa_wait_for_message, which parks until the trader says
 * something, answers, and calls fxa_reply. That loop works on any MCP-capable
 * client without needing server-initiated messages.
 */

import { createClient } from '@supabase/supabase-js'

const ORIGIN = process.env.FXA_ORIGIN || 'https://www.fxabsolute.com'

let state  = null   // { code, client, channel, queue, waiters, agentName }
let config = null

/**
 * Bridge credentials come from the site itself, so pairing works out of the
 * box with no setup. The key involved is the publishable one already present
 * in every visitor's browser bundle — it grants nothing extra here.
 */
async function loadConfig() {
  if (config) return config

  if (process.env.FXA_SUPABASE_URL && process.env.FXA_SUPABASE_ANON_KEY) {
    config = {
      supabaseUrl: process.env.FXA_SUPABASE_URL,
      supabasePublishableKey: process.env.FXA_SUPABASE_ANON_KEY,
    }
    return config
  }

  const url = `${ORIGIN}/bridge-config.json`
  const res = await fetch(url)
  if (!res.ok) {
    throw new Error(
      `Could not read bridge config from ${url} (HTTP ${res.status}). `
      + 'Set FXA_SUPABASE_URL and FXA_SUPABASE_ANON_KEY to pair manually.',
    )
  }
  config = await res.json()
  return config
}

function channelName(code) {
  return `fxa-bridge-${code.toUpperCase()}`
}

export function isConnected() {
  return !!state
}

export function currentCode() {
  return state?.code ?? null
}

export async function connect(code, agentName = 'coding agent') {
  if (!/^[A-Za-z0-9]{4,12}$/.test(String(code || '').trim())) {
    throw new Error(`"${code}" is not a valid pairing code — expected the 6 characters shown in the chart's AI tab.`)
  }
  if (state) await disconnect()

  const { supabaseUrl, supabasePublishableKey } = await loadConfig()
  const client = createClient(supabaseUrl, supabasePublishableKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { params: { eventsPerSecond: 5 } },
  })

  const queue   = []
  const waiters = []

  const channel = client.channel(channelName(code), {
    config: { broadcast: { self: false } },
  })

  channel.on('broadcast', { event: 'message' }, ({ payload }) => {
    // Hand straight to whoever is parked, otherwise buffer it so a message
    // sent between polls is not lost.
    const waiter = waiters.shift()
    if (waiter) waiter.resolve(payload)
    else queue.push(payload)
  })

  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Timed out joining the bridge channel.')),
      15000,
    )
    channel.subscribe(status => {
      if (status === 'SUBSCRIBED') { clearTimeout(timer); resolve() }
      else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        clearTimeout(timer)
        reject(new Error(`Could not join the bridge channel (${status}).`))
      }
    })
  })

  state = { code: code.toUpperCase(), client, channel, queue, waiters, agentName }

  // Announce, so the browser flips to "connected" without the trader acting.
  await channel.send({ type: 'broadcast', event: 'hello', payload: { agent: agentName } })

  return state.code
}

export async function disconnect() {
  if (!state) return false
  const { channel, client, waiters } = state
  try { await channel.send({ type: 'broadcast', event: 'bye', payload: {} }) } catch {}
  for (const w of waiters) w.resolve(null)
  try { await client.removeChannel(channel) } catch {}
  state = null
  return true
}

/** Park until the trader sends something, or the timeout expires. */
export function waitForMessage(timeoutSec = 240) {
  if (!state) throw new Error('Not connected. Call fxa_connect_chart with the trader\'s pairing code first.')

  const queued = state.queue.shift()
  if (queued) return Promise.resolve(queued)

  return new Promise(resolve => {
    const waiter = { resolve }
    state.waiters.push(waiter)
    setTimeout(() => {
      const i = state?.waiters.indexOf(waiter)
      if (i != null && i >= 0) {
        state.waiters.splice(i, 1)
        resolve(null)
      }
    }, Math.max(5, Math.min(timeoutSec, 600)) * 1000)
  })
}

export async function reply(text) {
  if (!state) throw new Error('Not connected.')
  await state.channel.send({ type: 'broadcast', event: 'typing', payload: { on: false } })
  await state.channel.send({ type: 'broadcast', event: 'reply', payload: { text } })
  return true
}

/** Show the thinking indicator while the agent works on a long answer. */
export async function setTyping(on) {
  if (!state) return false
  await state.channel.send({ type: 'broadcast', event: 'typing', payload: { on: !!on } })
  return true
}
