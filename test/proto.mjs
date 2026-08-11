import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const t = new StdioClientTransport({ command: 'node', args: ['src/index.js'], cwd: '/root/fxabsolute/mcp' })
const c = new Client({ name: 'probe', version: '1' }, { capabilities: {} })
await c.connect(t)

const { tools } = await c.listTools()
console.log('TOOLS:', tools.map(x => x.name).join(', '), '\n')

const r = await c.callTool({
  name: 'fxa_session_scan',
  arguments: { instrument: 'SPX500', session: 'nyse', timeframe: 'M5', bars: [1],
               from: '2024-01-01', to: '2024-07-01', includeRows: 2 },
})
const j = JSON.parse(r.content[0].text)
console.log('session:', JSON.stringify(j.session))
console.log('tradingDays:', j.tradingDays, 'barsMatched:', j.barsMatched)
console.log('rangePips:', JSON.stringify(j.summary.rangePips))
console.log('direction:', JSON.stringify(j.summary.direction))
console.log('dataQuality:', j.dataQuality)
console.log('sample row:', JSON.stringify(j.rows[0]))

const bad = await c.callTool({ name: 'fxa_candles', arguments: { instrument: 'GOLD' } })
console.log('\nerror path isError=', bad.isError, '|', bad.content[0].text.slice(0, 110))

await c.close()
