// Exercise the actual packaged executable in the same stdio mode Codex starts.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { once } from 'node:events'

const root = mkdtempSync(join(tmpdir(), 'sb512-check-'))
const version = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version
const binary = resolve(process.argv[2] || 'release/Eltex Developer Studio.app/Contents/MacOS/Eltex Developer Studio')
const child = spawn(binary, ['--user-data-dir=' + root, '--mcp', '--snapshot-only'], {
  stdio: ['pipe', 'pipe', 'inherit'],
  timeout: process.platform === 'win32' ? 120000 : 20000,
})
const exited = once(child, 'close')
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
const send = (msg: Record<string, unknown>) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
let id = 0
async function request(method: string, params: Record<string, unknown> = {}) {
  send({ method, params, id: ++id })
  const line = await lines.next()
  assert.ok(!line.done, 'MCP exited before replying to ' + method)
  const reply = JSON.parse(line.value)
  assert.equal(reply.jsonrpc, '2.0')
  assert.equal(reply.id, id)
  assert.ok(!reply.error, reply.error?.message)
  return reply.result
}
try {
  const greeting = await request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'Eltex Developer Studio smoke test', version },
  })
  assert.deepEqual(greeting.serverInfo, { name: 'spicebridge512', version })
  send({ method: 'notifications/initialized' })
  assert.deepEqual(await request('ping'), {})
  const { tools }: { tools: { name: string; inputSchema: { properties: Record<string, { maxLength?: number }> } }[] } =
    await request('tools/list')
  assert.equal(new Set(tools.map((t) => t.name)).size, 110)
  const create = tools.find((tool) => tool.name === 'create_file')
  assert.ok(create)
  assert.equal(create.inputSchema.properties.content.maxLength, undefined)
  // Exercise the packaged stdio reader without requesting a real file change.
  assert.deepEqual(await request('ping', { _meta: { padding: 'Ж'.repeat(160000) } }), {})
  const check = await request('tools/call', { name: 'check_connection', arguments: {} })
  assert.equal(check.isError, true)
  assert.match(check.content[0].text, /Eltex Developer Studio/)
  child.stdin.end()
  assert.ok((await lines.next()).done, 'Unexpected stdout after shutdown')
  assert.deepEqual(await exited, [0, null])
  console.log('MCP stdio OK, 110 tools, offline call rejected')
} finally {
  if (child.exitCode === null && !child.signalCode) child.kill()
  await exited
  rmSync(root, { recursive: true, force: true })
}
