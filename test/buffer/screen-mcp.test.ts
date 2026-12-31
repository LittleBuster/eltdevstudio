import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { crc32 } from 'node:zlib'
import { buildSync } from 'esbuild'
import { profileDirectory } from '../../src/app/app-profile.ts'
import { DirectBoard } from '../../src/buffer/direct.ts'
import * as core from '../../src/buffer/core/index.ts'
import { summaryFor } from '../../src/buffer/core/tools/dev-tools.ts'
import { attachmentTool, listen, proxy, screenTool, vmInputTool, vmSpeedTestTool } from '../../src/buffer/transport.ts'

// Synthetic 2 × 2 black frames, no real VM or clipboard.
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAADklEQVR4nGNkAAMWCAUAADgABkRoBWYAAAAASUVORK5CYII='
const jpeg =
  '/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEsAAQEAAAAAAAAAAAAAAAAAAAAIAQEAAAAAAAAAAAAAAAAAAAAAEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAAgACAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8An8AH/9k='
const url = 'data:image/png;base64,' + png
const name = 'capture_vm_screen'
const attachment = 'read_chat_attachment'
const vmInput = 'vm_input'
const speedTest = 'vm_speed_test'
const click = { action: 'click', x: 30, y: 80 }
const file = randomUUID()
const modes = { embedded: true, snapshotOnly: false, sessionEditsOnly: false }
const windows = process.platform === 'win32'
// Opening a Windows IPC connection also starts PowerShell to check the file and pipe ACLs.
const ipcTimeout = windows ? 30000 : 5000

function socketDirectory(root: string) {
  const id = createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 32)
  return join('/tmp', 'spicebridge512-' + id)
}

test('GUI and stdio share an existing profile until the new profile contains its own data', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'eds-profile-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const product = 'Eltex Developer Studio'
  const current = join(root, product)
  const legacy = join(root, 'SpiceBridge512')
  assert.equal(profileDirectory(root, product), current)
  mkdirSync(legacy)
  assert.equal(profileDirectory(root, product), legacy)
  mkdirSync(current)
  assert.equal(profileDirectory(root, product), legacy)
  mkdirSync(join(current, 'Crashpad'))
  assert.equal(profileDirectory(root, product), legacy)
  writeFileSync(join(current, 'ovirt.json'), '{}')
  assert.equal(profileDirectory(root, product), current)
})

test('Windows MCP entry answers on the first stdout line and gates embedded tools', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'MCP test '))
  const productName = 'Eltex Developer Studio'
  const data = join(root, productName)
  const existing = join(root, 'existing')
  const legacy = join(existing, 'SpiceBridge512')
  t.after(() => {
    for (const profile of [data, legacy, join(existing, productName)]) {
      if (!windows && existsSync(profile) && existsSync(socketDirectory(profile))) rmdirSync(socketDirectory(profile))
    }
    rmSync(root, { recursive: true, force: true })
  })
  const entry = join(root, 'dist', 'mcp.cjs')
  buildSync({
    entryPoints: [join(import.meta.dirname, '../../src/mcp.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: entry,
  })
  const version = '1.2.3'
  writeFileSync(join(root, 'package.json'), JSON.stringify({ productName, version }))
  const binary =
    windows || process.platform === 'darwin' ? String((await import('electron')).default) : process.execPath
  const params = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version } }
  const input = [
    { id: 1, method: 'initialize', params },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
  ]
    .map((msg) => JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
    .join('')
  function run(args: string[], token: string, appData = root) {
    const child = spawnSync(binary, [entry, ...args], {
      env: {
        ...process.env,
        HOME: root,
        USERPROFILE: root,
        APPDATA: appData,
        ELECTRON_RUN_AS_NODE: '1',
        SPICEBRIDGE_SESSION: token,
      },
      input,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    })
    assert.ifError(child.error)
    assert.equal(child.status, 0, child.stderr)
    const lines = child.stdout.split(/\r?\n/)
    assert.equal(lines.length, 3)
    assert.deepEqual(JSON.parse(lines[0]).result.serverInfo, { name: 'spicebridge512', version })
    return JSON.parse(lines[1]).result.tools.map((tool: { name: string }) => tool.name)
  }
  const external = run(['--mcp', '--snapshot-only'], randomUUID())
  assert.ok(existsSync(data))
  const embedded = ['--user-data-dir=' + data, '--mcp', '--embedded']
  assert.deepEqual(
    external,
    core.allTools.map((tool: { name: string }) => tool.name),
  )
  assert.deepEqual(run(embedded, ''), external)
  assert.deepEqual(run(embedded, randomUUID()), [...external, name, vmInput, attachment, speedTest])
  mkdirSync(legacy, { recursive: true })
  assert.deepEqual(run(['--mcp', '--snapshot-only'], '', existing), external)
  assert.equal(existsSync(join(existing, productName)), false)
})

async function stdio(
  t: test.TestContext,
  call: core.Call,
  tools = [...core.allTools, screenTool, attachmentTool, vmInputTool, vmSpeedTestTool],
) {
  const input = new PassThrough()
  const output = new PassThrough()
  const server = core.serveMcp({ version: 'test', tools, call, input, output })
  t.after(() => {
    input.end()
    return server
  })
  let id = 0
  const send = (msg: object) => input.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
  async function ask(method: string, params: Record<string, unknown> = {}) {
    const reply = once(output, 'data')
    send({ id: ++id, method, params })
    return JSON.parse((await reply)[0])
  }
  await ask('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  })
  send({ method: 'notifications/initialized' })
  return ask
}

function host(t: test.TestContext, call: core.Call, flags = modes) {
  const root = mkdtempSync(join(tmpdir(), 'screen-mcp-'))
  const dir = socketDirectory(root)
  const session = { token: randomUUID() }
  const stop = listen(
    root,
    () => ({ call, close() {} }),
    assert.fail,
    (token) => token === session.token,
  )
  const previous = process.env.SPICEBRIDGE_SESSION
  let client: ReturnType<typeof proxy>
  try {
    process.env.SPICEBRIDGE_SESSION = session.token
    client = proxy(root, flags)
  } finally {
    if (previous === undefined) delete process.env.SPICEBRIDGE_SESSION
    else process.env.SPICEBRIDGE_SESSION = previous
  }
  t.after(() => {
    client.close()
    stop()
    if (!windows) rmdirSync(dir)
    rmdirSync(root)
  })
  if (windows) {
    const { name, token } = JSON.parse(readFileSync(join(root, 'mcp.pipe'), 'utf8'))
    assert.match(name, /^spicebridge512-[a-f0-9-]{36}$/)
    assert.notEqual(name, token)
    return { client, session, path: '\\\\.\\pipe\\' + name, token }
  }
  return { client, session, path: join(dir, 'host.sock') }
}

test('only embedded MCP offers VM Use and speed tests, never the guest, external MCP or batch_query', async (t) => {
  const external = await stdio(t, assert.fail, core.allTools)
  const listed = (await external('tools/list')).result.tools
  assert.equal(listed.length, 110)
  const guest = core.createSessionClient(new DirectBoard(() => assert.fail('Unexpected transfer')))
  t.after(() => guest.close())
  // Even an inherited token must be ignored when the embedded flag is absent.
  const { client } = host(t, assert.fail, { ...modes, embedded: false })
  for (const [name, args, error] of [
    [vmInput, click, /Управление ВМ/],
    [speedTest, {}, /Тест скорости/],
  ] as const) {
    assert.ok(!listed.some((tool: { name: string }) => tool.name === name))
    const request = { name, arguments: args }
    assert.equal((await external('tools/call', request)).error.code, -32602)
    assert.throws(() => summaryFor('batch_query', { requests: [request] }), /только именованные запросы чтения/)
    await assert.rejects(guest(name, args), /Неизвестный инструмент/)
    await assert.rejects(
      client.call(name, args, new AbortController().signal, () => {}),
      error,
    )
  }
})

test('embedded VM speed test forwards no arguments and returns a text report through IPC', async (t) => {
  const calls: { name: string; args: Record<string, unknown> }[] = []
  const report = 'Studio ↔ Buffer512'
  const { client } = host(t, async (name, args) => {
    calls.push({ name, args })
    return report
  })
  const ask = await stdio(t, client.call)
  const spec = (await ask('tools/list')).result.tools.find((tool: { name: string }) => tool.name === speedTest)
  assert.match(spec.description, /Studio ↔ Buffer512 по SPICE/)
  assert.deepEqual(spec.inputSchema, { type: 'object', properties: {}, additionalProperties: false })
  for (const args of [null, [], { sessionId: 'other' }]) {
    assert.equal((await ask('tools/call', { name: speedTest, arguments: args })).error.code, -32602)
    await assert.rejects(
      client.call(speedTest, args as Record<string, unknown>, new AbortController().signal, () => {}),
      /Тест скорости/,
    )
  }
  assert.deepEqual(calls, [])
  for (const args of [undefined, {}]) {
    const { result } = await ask('tools/call', { name: speedTest, arguments: args })
    assert.deepEqual(result, { isError: false, content: [{ type: 'text', text: report }] })
    assert.deepEqual(calls.splice(0), [{ name: speedTest, args: {} }])
  }
})

test('VM speed test IPC forwards progress and drops late data after cancellation', { timeout: ipcTimeout }, async (t) => {
  const caller = new AbortController()
  const updates: string[] = []
  const { client } = host(t, async (_name, _args, signal, report) => {
    report('measuring')
    await once(signal, 'abort')
    report('late update')
    return 'late result'
  })
  const result = client.call(speedTest, {}, caller.signal, (message) => {
    updates.push(message)
    caller.abort()
  })
  await assert.rejects(result, /Тест скорости с ВМ отменён/)
  assert.deepEqual(updates, ['measuring'])
})

test('embedded VM input forwards one bounded action and returns plain text', async (t) => {
  const calls: { name: string; args: Record<string, unknown> }[] = []
  const { client } = host(t, async (name, args) => {
    calls.push({ name, args })
    return 'OK'
  })
  const ask = await stdio(t, client.call)
  const tools = (await ask('tools/list')).result.tools
  const spec = tools.find((tool: { name: string }) => tool.name === vmInput)
  assert.deepEqual(spec.inputSchema.required, ['action'])
  assert.equal(spec.inputSchema.additionalProperties, false)
  assert.equal(spec.inputSchema.properties.text.maxLength, 256)
  assert.match(tools.find((tool: { name: string }) => tool.name === name).description, /VM Use/)
  for (const args of [
    { action: 'move', x: 0, y: 0 },
    click,
    { ...click, action: 'double_click', button: 'left' },
    { action: 'drag', x: 10, y: 12, toX: 120, toY: 123 },
    { action: 'scroll', x: 40, y: 22, delta: -20 },
    { action: 'key', keys: ['ControlLeft', 'KeyC'] },
    { action: 'type', text: 'a'.repeat(256) },
  ]) {
    const { result } = await ask('tools/call', { name: vmInput, arguments: args })
    assert.deepEqual(result, { isError: false, content: [{ type: 'text', text: 'OK' }] })
    assert.deepEqual(calls.splice(0), [{ name: vmInput, args }])
  }
})

test('invalid input is rejected before forwarding at both stdio and proxy boundaries', async (t) => {
  const { client } = host(t, assert.fail)
  const ask = await stdio(t, assert.fail)
  for (const args of [
    null,
    undefined,
    [],
    {},
    { action: 'click' },
    { ...click, sessionId: 'other' },
    { ...click, action: 'move', button: 'left' },
    { ...click, x: -1 },
    { ...click, x: 1.5 },
    { ...click, action: 'drag', toX: 3 },
    { ...click, action: 'scroll', delta: 0 },
    { action: 'key', keys: ['Enter', 'Enter'] },
    { action: 'key', keys: ['unknown'] },
    { action: 'type', text: 'abc\n' },
    { action: 'type', text: 'x'.repeat(257) },
    { action: 'type', text: 'abc', keys: ['Enter'] },
  ]) {
    assert.equal((await ask('tools/call', { name: vmInput, arguments: args })).error.code, -32602)
    await assert.rejects(
      client.call(vmInput, args as Record<string, unknown>, new AbortController().signal, () => {}),
      /Управление ВМ/,
    )
  }
})

test('revoking an embedded token stops new VM input on an existing socket', async (t) => {
  let calls = 0
  const { client, session } = host(t, async () => {
    calls++
    return 'OK'
  })
  const send = () => client.call(vmInput, click, new AbortController().signal, () => {})
  assert.equal(await send(), 'OK')
  session.token = randomUUID()
  await assert.rejects(send())
  assert.equal(calls, 1)
})

test('screen capture accepts no arguments and emits an image only for embedded MCP', async (t) => {
  const external = await stdio(t, assert.fail, core.allTools)
  assert.ok(!(await external('tools/list')).result.tools.some((tool: { name: string }) => tool.name === name))
  assert.equal((await external('tools/call', { name })).error.code, -32602)
  let calls = 0
  let response = url
  const ask = await stdio(t, async () => {
    calls++
    return response
  })
  const spec = (await ask('tools/list')).result.tools.find((tool: { name: string }) => tool.name === name)
  assert.deepEqual(spec.inputSchema, { type: 'object', properties: {}, additionalProperties: false })
  for (const args of [null, [], { sessionId: 'other' }])
    assert.equal((await ask('tools/call', { name, arguments: args })).error.code, -32602)
  assert.equal(calls, 0)
  assert.deepEqual((await ask('tools/call', { name: 'project_status' })).result.content, [{ type: 'text', text: url }])
  for (const [mimeType, data] of [
    ['image/png', png],
    ['image/jpeg', jpeg],
  ]) {
    response = 'data:' + mimeType + ';base64,' + data
    assert.deepEqual((await ask('tools/call', { name })).result, {
      isError: false,
      content: [{ type: 'image', data, mimeType }],
    })
  }
})

test('attachments accept only a file UUID and arguments appropriate to the read mode', async (t) => {
  const external = await stdio(t, assert.fail, core.allTools)
  const listed = (await external('tools/list')).result.tools
  assert.equal(listed.length, 110)
  assert.ok(!listed.some((tool: { name: string }) => tool.name === attachment))
  const invoke = (ask: Awaited<ReturnType<typeof stdio>>, args: unknown) =>
    ask('tools/call', { name: attachment, arguments: args })
  assert.equal((await invoke(external, { id: file, mode: 'text' })).error.code, -32602)
  const ask = await stdio(t, assert.fail)
  const spec = (await ask('tools/list')).result.tools.find((tool: { name: string }) => tool.name === attachment)
  assert.deepEqual(spec.inputSchema.required, ['id', 'mode'])
  assert.equal(spec.inputSchema.additionalProperties, false)
  for (const args of [
    undefined,
    null,
    [],
    {},
    { mode: 'text' },
    { id: file },
    { id: '/tmp/notes.txt', mode: 'text' },
    { id: file, mode: 'read' },
    { id: file, mode: 'text', path: '/tmp/notes.txt' },
    { id: file, mode: 'text', page: 0 },
    { id: file, mode: 'text', offset: -1 },
    { id: file, mode: 'text', query: 'hello' },
    { id: file, mode: 'search' },
    { id: file, mode: 'search', query: 1 },
    { id: file, mode: 'search', query: '' },
    { id: file, mode: 'search', query: 'я'.repeat(257) },
    { id: file, mode: 'search', query: 'Q', page: 2 },
    { id: file, mode: 'page' },
    { id: file, mode: 'page', page: 1.5 },
    { id: file, mode: 'page', page: '1' },
    { id: file, mode: 'page', page: 1, offset: 0 },
    { id: file, mode: 'hex', page: 1 },
    { id: file, mode: 'hex', offset: Number.MAX_SAFE_INTEGER + 1 },
  ])
    assert.equal((await invoke(ask, args)).error.code, -32602, JSON.stringify(args))
})

test('only attachment page mode turns a data URL into an image through stdio and the socket', async (t) => {
  const calls: { name: string; args: Record<string, unknown> }[] = []
  let response = url
  const { client } = host(t, async (name, args) => {
    calls.push({ name, args })
    return response
  })
  const ask = await stdio(t, client.call)
  const read = async (options: Record<string, unknown>) => {
    const args = { id: file, ...options }
    const { result } = await ask('tools/call', { name: attachment, arguments: args })
    assert.deepEqual(calls.pop(), { name: attachment, args })
    return result
  }
  for (const opts of [
    { mode: 'text' },
    { mode: 'text', page: 1, offset: 23 },
    { mode: 'search', query: 'Протокол', offset: 2 },
    { mode: 'search', query: '🌐'.repeat(256) },
    { mode: 'hex', offset: 0 },
  ])
    assert.deepEqual(await read(opts), { content: [{ type: 'text', text: url }], isError: false })
  assert.deepEqual(await read({ mode: 'page', page: 2 }), {
    content: [{ type: 'image', data: png, mimeType: 'image/png' }],
    isError: false,
  })
  response = 'data:image/jpeg;base64,' + jpeg
  assert.deepEqual(await read({ mode: 'page', page: 1 }), {
    content: [{ type: 'image', data: jpeg, mimeType: 'image/jpeg' }],
    isError: false,
  })
  response = 'secret text where page image was expected'
  const bad = await read({ mode: 'page', page: 2 })
  assert.equal(bad.isError, true)
  assert.ok(!JSON.stringify(bad).includes(response))
})

test('malformed, mislabeled and oversized images produce a tool error without echoing any payload', async (t) => {
  let response: string | null
  const ask = await stdio(t, async () => response as string)
  for (response of [
    null,
    'https://example.invalid/screen.png',
    'data:image/png;base64,',
    'data:image/jpeg;base64,' + png,
    'data:image/png;base64,' + jpeg,
    'data:image/gif;base64,' + png,
    url.slice(0, -4),
    url + '\n',
    url + '====',
    'data:image/png;base64,' + 'A'.repeat(8 * 1024 * 1024 + 4),
  ]) {
    const { result } = await ask('tools/call', { name, arguments: {} })
    assert.equal(result.isError, true)
    assert.equal(result.content[0].type, 'text')
    assert.match(result.content[0].text, /^Неверный формат [^:]+\.$/)
  }
})

test('a 6 MiB PNG crosses the socket only in image mode for VM and attachment tools', async (t) => {
  const frame = Buffer.from(png, 'base64')
  const chunk = Buffer.alloc(6 * 1024 * 1024 - frame.length, 65)
  chunk.writeUInt32BE(chunk.length - 12)
  chunk.write('tEXtTest\0', 4)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  const data = Buffer.concat([frame.subarray(0, -12), chunk, frame.subarray(-12)]).toString('base64')
  const { client } = host(t, async () => 'data:image/png;base64,' + data)
  const ask = await stdio(t, client.call)
  const { result } = await ask('tools/call', { name })
  assert.equal(result.isError, false)
  assert.equal(result.content[0].type, 'image')
  assert.equal(result.content[0].data, data)
  const page = await ask('tools/call', { name: attachment, arguments: { id: file, mode: 'page', page: 1 } })
  assert.equal(page.result.content[0].data, data)
  assert.equal((await ask('tools/call', { name: vmInput, arguments: click })).result.isError, true)
  const oversized = await ask('tools/call', { name: attachment, arguments: { id: file, mode: 'text' } })
  assert.equal(oversized.result.isError, true)
})

test(
  'the socket rejects forged embedded clients, restricted modes and extra arguments',
  { timeout: ipcTimeout },
  async (t) => {
    let calls = 0
    const { path, session, token } = host(t, async () => {
      calls++
      return url
    })
    async function rejected(overrides: object, call: object) {
      const hello = { type: 'hello', ...modes, token, screenToken: session.token, ...overrides }
      const socket = createConnection(path)
      socket.on('data', () => assert.fail('Unexpected data from a private tool'))
      socket.write(JSON.stringify(hello) + '\n' + JSON.stringify({ type: 'call', ...call }) + '\n')
      await once(socket, 'close')
    }
    if (windows) {
      await rejected({ token: undefined }, { name, args: {} })
      await rejected({ token: randomUUID() }, { name, args: {} })
    }
    for (const [overrides, args] of [
      [{ embedded: false }],
      [{ screenToken: undefined }],
      [{ screenToken: null }],
      [{ screenToken: randomUUID() }],
      [{ snapshotOnly: true }],
      [{ sessionEditsOnly: true }],
      [{}, { sessionId: 'other' }],
    ]) {
      for (const call of [
        { name, args: args ?? {} },
        { name: speedTest, args: args ?? {} },
        { name: attachment, args: { id: file, mode: 'text', ...args } },
        { name: vmInput, args: { ...click, ...args } },
      ])
        await rejected(overrides, call)
    }
    // Bypass both the stdio validator and proxy. The listening socket must
    // enforce the same limits even for a properly authenticated child.
    for (const payload of [
      { args: { action: 'type', text: 'a'.repeat(257) } },
      { args: { action: 'key', keys: ['KeyA', 'KeyA'] } },
      { args: click, sessionId: 'other' },
    ])
      await rejected({}, { name: vmInput, ...payload })
    assert.equal(calls, 0)
  },
)

test('a session change withholds late replies from all private tools', async (t) => {
  for (const params of [
    { name },
    { name: speedTest },
    { name: attachment, arguments: { id: file, mode: 'text' } },
    { name: vmInput, arguments: click },
  ]) {
    const { client, session } = host(t, async () => {
      session.token = randomUUID()
      return url
    })
    const ask = await stdio(t, client.call)
    const { result } = await ask('tools/call', params)
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /отменён/)
  }
})
