// End-to-end, isolated smoke test for the actual CLI and packaged MCP peer.
// A loopback-only Responses fixture supplies tokens. No login or model calls.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { createChat } from '../src/codex/chat.ts'
import { profile, startServer, probe } from '../src/codex/server.ts'
import { listen } from '../src/buffer/transport.ts'

const app = resolve(process.argv[2] || 'release/SpiceBridge512.app')
const binary = resolve(process.argv[3] || join(app, 'Contents/Resources/codex/codex'))
const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version
const root = mkdtempSync(join(tmpdir(), 'spicebridge-chat-'))
let count = 0,
  sawReply = false,
  offeredDelegation = false
const provider = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/responses') {
    res.writeHead(404)
    res.end()
    return
  }
  const data = []
  for await (const part of req) data.push(part)
  const body = JSON.parse(Buffer.concat(data))
  if (!count) offeredDelegation = JSON.stringify(body).includes('spawn_agent')
  if (
    body.input?.some(
      (row) => row.type === 'function_call_output' && JSON.stringify(row.output).includes('guest-smoke'),
    )
  )
    sawReply = true
  const n = ++count
  const id = 'smoke-' + n
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  const event = (obj) => res.write('event: ' + obj.type + '\ndata: ' + JSON.stringify(obj) + '\n\n')
  event({ type: 'response.created', response: { id } })
  if (n === 1) {
    event({
      type: 'response.output_item.done',
      item: {
        type: 'function_call',
        namespace: 'mcp__spicebridge512',
        name: 'start_edit_session',
        arguments: '{}',
        call_id: 'test-1',
      },
    })
  } else {
    const msg = 'msg_' + randomUUID()
    const item = (text) => ({
      type: 'message',
      role: 'assistant',
      id: msg,
      content: [{ type: 'output_text', text }],
    })
    event({ type: 'response.output_item.added', item: item('') })
    for (const delta of ['Привет, ', 'SpiceBridge', '512!']) {
      await wait(70)
      event({ type: 'response.output_text.delta', delta })
    }
    event({ type: 'response.output_item.done', item: item('Привет, SpiceBridge512!') })
  }
  event({
    type: 'response.completed',
    response: { id, usage: { input_tokens: 4, output_tokens: 8, total_tokens: 12 } },
  })
  res.end()
})

await probe(binary, version)
provider.listen(0, '127.0.0.1')
await once(provider, 'listening')
const base = 'http://127.0.0.1:' + provider.address().port
const paths = profile(root, {
  command: join(app, 'Contents/MacOS/SpiceBridge512'),
  args: ['--user-data-dir=' + root, '--mcp', '--embedded'],
})
const file = join(paths.config, 'config.toml')
writeFileSync(
  file,
  'model_provider = "fixture"\nmodel = "gpt-5.4"\nchatgpt_base_url = "' +
    base +
    '"\n' +
    readFileSync(file, 'utf8'),
)
appendFileSync(
  file,
  '\n[model_providers.fixture]\nname="Test"\nbase_url="' +
    base +
    '/v1"\nwire_api="responses"\nrequires_openai_auth=false\nrequest_max_retries=0\nstream_max_retries=0\n',
)
let active,
  calls = 0,
  deltas = 0
const target = { id: 'fixture', title: 'Test VM' }
const chat = createChat({
  version,
  cwd: paths.cwd,
  target: () => target,
  runtime: () => ({ version: 'test', phase: 'idle' }),
  checkUpdate: async () => {},
  open: async () => assert.fail('Unexpected login URL'),
  notify(event) {
    if (event.type === 'delta') deltas++
  },
  async launch(callbacks) {
    active = startServer(binary, paths, callbacks)
    return {
      async rpc(method, params) {
        const result = await active.rpc(method, params)
        if (method === 'account/read') {
          assert.equal(result.account, null)
          return { account: { type: 'chatgpt', email: 'test@example.invalid' } }
        }
        return result
      },
      close: () => active.close(),
    }
  },
})
const shutdown = listen(
  root,
  (modes) => {
    assert.ok(modes.embedded)
    return chat.guard({
      async call(name) {
        assert.equal(name, 'start_edit_session')
        calls++
        return 'guest-smoke'
      },
      close() {},
    })
  },
  () => assert.fail('MCP listener failed'),
)
try {
  const start = await chat.request({ action: 'start' })
  assert.equal(start.status, 'ready', start.error)
  assert.ok(start.models.length)
  const ultra = start.models.find((m) => m.efforts.includes('ultra'))
  assert.ok(ultra, 'Expected ultra support in the packaged model catalog')
  await chat.request({ action: 'model', id: ultra.id })
  assert.equal((await chat.request({ action: 'effort', id: 'ultra' })).effort, 'ultra')
  await chat.request({ action: 'send', text: 'Проверка' })
  const until = Date.now() + 25000
  while (Date.now() < until) {
    const state = await chat.request({ action: 'state' })
    if (state.approval) {
      assert.equal(calls, 0)
      await chat.request({ action: 'approval', id: state.approval.id, allow: true })
    }
    if (!state.running) break
    await wait(40)
  }
  const state = await chat.request({ action: 'state' })
  assert.ok(!state.running, 'Timed out waiting for the local test turn')
  assert.deepEqual(
    state.items.filter((i) => i.role === 'error'),
    [],
  )
  assert.equal(state.items.filter((i) => i.role === 'user').length, 1)
  assert.equal(state.items.at(-1)?.text, 'Привет, SpiceBridge512!')
  assert.equal(calls, 1)
  assert.ok(sawReply)
  // Ultra is a CLI preset. Codex uses a model-specific wire effort plus
  // delegated work. Check its tools here and its own saved preset on resume.
  assert.ok(offeredDelegation)
  assert.ok(deltas > 0)
  assert.equal((await chat.request({ action: 'new' })).threadId, undefined)
  // The history database can flush just after the turn completes.
  for (let n = 0; n < 40; n++) {
    const history = await chat.request({ action: 'history' })
    if (history.threads.some((t) => t.id === state.threadId)) break
    await wait(100)
  }
  const resumed = await chat.request({ action: 'resume', id: state.threadId })
  assert.equal(resumed.threadId, state.threadId, resumed.error)
  assert.equal(resumed.effort, 'ultra')
  assert.equal(resumed.items.at(-1)?.text, 'Привет, SpiceBridge512!')
  console.log('Packaged Codex App Server + MCP, approval, stream, history and resume OK')
} finally {
  chat.close()
  await active?.close()
  shutdown()
  provider.closeAllConnections()
  provider.close()
  rmSync(root, { recursive: true, force: true })
}
