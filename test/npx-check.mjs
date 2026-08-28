import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
const t = new StdioClientTransport({ command: 'npx', args: ['-y', 'fxabsolute-mcp'], cwd: '/tmp/npxtest' })
const c = new Client({ name: 'probe', version: '1' }, { capabilities: {} })
await c.connect(t)
const { tools } = await c.listTools()
console.log('tools via npx:', tools.length)
console.log(tools.map(x => x.name).join(', '))
const r = await c.callTool({ name: 'fxa_instruments', arguments: {} })
const j = JSON.parse(r.content[0].text)
console.log('instruments:', j.instruments.length, '| volume flagged:', j.volumeAvailable)
await c.close()
