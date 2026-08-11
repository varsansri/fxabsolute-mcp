#!/usr/bin/env node
/**
 * FXAbsolute MCP server.
 *
 * Connects a coding agent directly to FXAbsolute's candle history, so the model
 * queries the numbers instead of squinting at a screenshot of a chart.
 *
 * Data is read from the repo's public/data when running inside the checkout,
 * otherwise fetched once from the live site and cached on disk.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema, ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'

import { instruments, candles, sessionScan, bucketStats, levelTouches } from './analysis.js'
import { SESSIONS } from './time.js'

const SESSION_NAMES = Object.keys(SESSIONS)

const TOOLS = [
  {
    name: 'fxa_instruments',
    description:
      'List every instrument FXAbsolute has candle data for, with bar counts and pip size. '
      + 'Call this first if you are unsure what is available. Also states plainly which '
      + 'fields exist — notably, this dataset has no volume.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: () => instruments(),
  },
  {
    name: 'fxa_candles',
    description:
      'Fetch OHLC candles for an instrument over a date range, at any timeframe from M1 to W1. '
      + 'Higher timeframes are aggregated from M1 on true clock boundaries. Returns the most '
      + 'recent bars when the range exceeds the limit.',
    inputSchema: {
      type: 'object',
      properties: {
        instrument: { type: 'string', description: 'e.g. EURUSD, XAUUSD, SPX500, BTCUSD' },
        timeframe:  { type: 'string', description: 'M1, M5, M15, M30, H1, H4, D1, W1. Default M5.' },
        from:       { type: 'string', description: 'ISO date YYYY-MM-DD (inclusive)' },
        to:         { type: 'string', description: 'ISO date YYYY-MM-DD (exclusive)' },
        limit:      { type: 'number', description: 'Max bars to return, capped at 1000. Default 200.' },
      },
      required: ['instrument'],
      additionalProperties: false,
    },
    handler: a => candles(a),
  },
  {
    name: 'fxa_session_scan',
    description:
      'Pull specific bars out of a trading session across a whole date range, and summarise them. '
      + 'Example: the first 5-minute candle of the New York session every day for six months '
      + '(instrument SPX500, session nyse, timeframe M5, bars [1]). Session windows are evaluated '
      + 'in exchange-local time with daylight saving handled, so results do not shift by an hour '
      + 'in summer. Use this instead of pulling raw candles and filtering them yourself.',
    inputSchema: {
      type: 'object',
      properties: {
        instrument: { type: 'string' },
        session: {
          type: 'string',
          description: `One of: ${SESSION_NAMES.join(', ')}. "nyse" is the 09:30–16:00 New York cash session; "newyork" is the wider 08:00–17:00 FX session.`,
        },
        timeframe: { type: 'string', description: 'Default M5.' },
        bars: {
          type: 'array',
          items: { type: ['number', 'string'] },
          description: 'Which bars of the session to take, 1-based (1 = the opening bar). Use ["all"] for every bar in the session. Default [1].',
        },
        from: { type: 'string', description: 'ISO date YYYY-MM-DD' },
        to:   { type: 'string', description: 'ISO date YYYY-MM-DD' },
        daysOfWeek: {
          type: 'array', items: { type: ['number', 'string'] },
          description: 'Optional filter, e.g. ["Monday","Friday"] or [1,5].',
        },
        includeRows: { type: 'number', description: 'How many individual rows to return alongside the summary. Default 50.' },
      },
      required: ['instrument'],
      additionalProperties: false,
    },
    handler: a => sessionScan(a),
  },
  {
    name: 'fxa_bucket_stats',
    description:
      'Group every bar in a window by hour of day, day of week, month or year, and report how '
      + 'much each bucket moves. Answers "which hour is actually worth trading" and "is Monday '
      + 'different" in one call. Ranked by average bar range, since volume is not available.',
    inputSchema: {
      type: 'object',
      properties: {
        instrument: { type: 'string' },
        timeframe:  { type: 'string', description: 'Default H1.' },
        groupBy:    { type: 'string', enum: ['hour', 'dow', 'month', 'year'], description: 'Default hour.' },
        timezone:   { type: 'string', description: 'IANA zone for the buckets, e.g. America/New_York. Default UTC.' },
        from: { type: 'string' },
        to:   { type: 'string' },
      },
      required: ['instrument'],
      additionalProperties: false,
    },
    handler: a => bucketStats(a),
  },
  {
    name: 'fxa_level_touches',
    description:
      'Test whether a price level actually held. Finds every time price reached the level, '
      + 'de-duplicates clustered touches, and measures the reaction that followed. This is the '
      + 'numeric version of asking whether a horizontal line on the chart is respected.',
    inputSchema: {
      type: 'object',
      properties: {
        instrument:     { type: 'string' },
        price:          { type: 'number', description: 'The level to test.' },
        tolerancePips:  { type: 'number', description: 'How close counts as a touch. Default 5.' },
        timeframe:      { type: 'string', description: 'Default M15.' },
        from: { type: 'string' },
        to:   { type: 'string' },
        separationBars: { type: 'number', description: 'Minimum bars between distinct touches. Default 4.' },
        includeRows:    { type: 'number', description: 'Default 40.' },
      },
      required: ['instrument', 'price'],
      additionalProperties: false,
    },
    handler: a => levelTouches(a),
  },
]

const server = new Server(
  { name: 'fxabsolute', version: '0.1.0' },
  { capabilities: { tools: {} } },
)

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
}))

server.setRequestHandler(CallToolRequestSchema, async req => {
  const tool = TOOLS.find(t => t.name === req.params.name)
  if (!tool) throw new Error(`Unknown tool: ${req.params.name}`)

  try {
    const result = await tool.handler(req.params.arguments ?? {})
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  } catch (err) {
    // Surface the reason to the model so it can correct the call itself,
    // rather than failing the turn with an opaque transport error.
    return {
      isError: true,
      content: [{ type: 'text', text: `${tool.name} failed: ${err.message}` }],
    }
  }
})

const transport = new StdioServerTransport()
await server.connect(transport)
