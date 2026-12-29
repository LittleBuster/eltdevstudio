// End-to-end, isolated smoke test for the actual CLI and packaged MCP peer.
// A loopback-only Responses fixture supplies tokens. No login or model calls.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import type { ChatState, ChatImage } from '../../src/codex/api.ts'
import { createChat } from '../../src/codex/chat.ts'
import { chatLibraries } from '../../src/codex/libraries.ts'
import { profile, startServer, initialize, probe } from '../../src/codex/server.ts'
import { listen } from '../../src/buffer/transport.ts'
import { fixture as pdfFixture } from '../../test/codex/pdf-fixture.ts'

const app = resolve(process.argv[2] || 'release/Eltex Developer Studio.app')
const binary = resolve(process.argv[3] || join(app, 'Contents/Resources/codex/codex'))
const screenToken = randomUUID()
const networkProof = randomUUID()
const version = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version
const root = mkdtempSync(join(tmpdir(), 'spicebridge-chat-'))
// Synthetic 2 × 2 PNG. No real VM or host screen is accessed by this test.
const imageUrl =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNgFdHdJ8LA8P//f6F9KQAcVQVKAExZ5QAAAABJRU5ErkJggg=='
type Block = { type: 'input_image'; image_url: string } | { type: 'input_text'; text: string }
type Tool = { name?: string; type: string; tools?: Tool[]; external_web_access?: boolean }
type Row = { type: string; role?: string; call_id?: string; output: Block[]; content: Block[]; tools?: Tool[] }
type RequestBody = { input: Row[]; tools?: Tool[] }
const hasImage = (blocks: unknown) =>
  Array.isArray(blocks) && blocks.some((p) => p.type === 'input_image' && p.image_url === imageUrl)
const logData = 'connected\nTIMEOUT local-fixture-491\nclosed'
const marker = '\n\n[SpiceBridge512 attachments]\n'
const inputs = new Map()
const results = new Map<number | string, Block[]>()
const migration: RequestBody[] = []
let migrating = true
// Recent models receive incremental definitions in additional_tools.
function offeredTools(body: RequestBody) {
  return [
    ...(body.tools ?? []),
    ...body.input.flatMap((row) => (row.type === 'additional_tools' ? (row.tools ?? []) : [])),
  ]
}
// Use the opaque IDs the model actually receives, never the app's local state.
function attachmentFromInput(rows: Row[]) {
  const block = rows
    .findLast((row) => row.role === 'user')
    ?.content?.find((part) => part.type === 'input_text' && part.text.includes(marker))
  if (block?.type === 'input_text') return JSON.parse(block.text.split(marker)[1]).files[0]
}
let count = 0,
  sawVmUse = false,
  sawImage = false,
  offeredExec = false,
  requestExec = false,
  offeredDelegation = false
const provider = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/network-check') {
    res.end(networkProof)
    return
  }
  if (req.method !== 'POST' || req.url !== '/v1/responses') {
    res.writeHead(404)
    res.end()
    return
  }
  const data = []
  for await (const part of req) data.push(part)
  const body: RequestBody = JSON.parse(Buffer.concat(data).toString('utf8'))
  if (migrating) migration.push(body)
  else if (!count) {
    const tools = offeredTools(body)
    offeredExec = tools.some(
      (ns) => ns.name === 'functions' && ns.tools?.some((tool) => tool.type === 'custom' && tool.name === 'exec'),
    )
    offeredDelegation = JSON.stringify(body).includes('spawn_agent')
    sawImage = body.input?.some((row) => row.role === 'user' && hasImage(row.content))
  }
  const n = migrating ? 0 : ++count
  const output = body.input?.find((row) => row.type === 'function_call_output' && row.call_id === 'test-' + (n - 1))
  if (output) results.set(n - 1, output.output)
  const exec = body.input?.find((row) => row.type === 'custom_tool_call_output' && row.call_id === 'code-mode')
  if (exec) results.set('code-mode', exec.output)
  const id = migrating ? 'migration-' + migration.length : 'smoke-' + n
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  const event = (obj: { type: string } & Record<string, unknown>) =>
    res.write('event: ' + obj.type + '\ndata: ' + JSON.stringify(obj) + '\n\n')
  event({ type: 'response.created', response: { id } })
  if (migrating && migration.length === 2) {
    event({
      type: 'response.output_item.done',
      item: {
        type: 'function_call',
        name: 'exec_command',
        arguments: JSON.stringify({
          cmd: 'test -z "$SPICEBRIDGE_SESSION" && printf migrated > access-check.txt',
          workdir: paths.cwd,
          login: false,
        }),
        call_id: 'access-check',
      },
    })
  } else if (requestExec) {
    requestExec = false
    // A direct MCP function_call bypasses the code-mode host and can pass
    // even when the real model's only route to Buffer512 is broken.
    event({
      type: 'response.output_item.done',
      item: {
        type: 'custom_tool_call',
        namespace: 'functions',
        name: 'exec',
        // Exercise the Mac network path even on models that only advertise
        // code-mode tools to this unauthenticated fixture.
        input: `text(await tools.exec_command({
          cmd: "/usr/bin/curl -q --noproxy '*' -fsS --max-time 3 ${base}/network-check",
          login: false
        }))
        text(await tools.mcp__spicebridge512__project_status({}))
        text(await tools.mcp__spicebridge512__vm_speed_test({}))
        text(await tools.mcp__spicebridge512__edit_file({path: 'main.c', old_text: 'int a;', new_text: 'int b;'}))
        text(await tools.mcp__spicebridge512__edit_file({path: 'main.c', old_text: 'int b;', new_text: 'int c;'}))
        text(await tools.mcp__spicebridge512__git_stage({paths: ['main.c']}))
        text(await tools.mcp__spicebridge512__git_commit({message: 'Fixture commit'}))
        text(await tools.mcp__spicebridge512__git_push({branch: 'fixture'}))`,
        call_id: 'code-mode',
      },
    })
  } else if ([1, 3, 5, 7, 9, 10, 11].includes(n)) {
    let args = {}
    if (n === 9)
      sawVmUse = body.input.some((row) => row.role === 'developer' && JSON.stringify(row).includes('VM Use is enabled'))
    if (n === 10) args = { action: 'type', text: 'fixture-vm-key' }
    if (n === 5 || n === 7) {
      const attachment = attachmentFromInput(body.input)
      inputs.set(n, attachment)
      args =
        n === 5
          ? { id: attachment?.id, mode: 'search', query: 'TIMEOUT' }
          : { id: attachment?.id, mode: 'page', page: 2 }
    }
    event({
      type: 'response.output_item.done',
      item: {
        type: 'function_call',
        namespace: 'mcp__spicebridge512',
        name:
          n === 1
            ? 'start_edit_session'
            : n === 10
              ? 'vm_input'
              : [3, 9, 11].includes(n)
                ? 'capture_vm_screen'
                : 'read_chat_attachment',
        arguments: JSON.stringify(args),
        call_id: 'test-' + n,
      },
    })
  } else {
    const msg = 'msg_' + randomUUID()
    const item = (text: string) => ({
      type: 'message',
      role: 'assistant',
      id: msg,
      content: [{ type: 'output_text', text }],
    })
    event({ type: 'response.output_item.added', item: item('') })
    for (const delta of ['Привет, ', 'Eltex ', 'Developer Studio!']) {
      await wait(70)
      event({ type: 'response.output_text.delta', delta })
    }
    event({ type: 'response.output_item.done', item: item('Привет, Eltex Developer Studio!') })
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
const address = provider.address()
assert.ok(address && typeof address !== 'string')
const base = 'http://127.0.0.1:' + address.port
const paths = profile(root, {
  command: join(app, 'Contents/MacOS/Eltex Developer Studio'),
  args: ['--user-data-dir=' + root, '--mcp', '--embedded'],
})
const file = join(paths.config, 'config.toml')
function configureFixture(config: string) {
  // Use a catalog model exposing native search even without a ChatGPT
  // account. The separate Ultra test below exercises the code-mode host.
  writeFileSync(
    file,
    `model_provider = "fixture"
model = "gpt-5.5"
chatgpt_base_url = "${base}"
${config}
[model_providers.fixture]
name = "Test"
base_url = "${base}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
`,
  )
}
async function seedLegacyThread() {
  // The CLI stores the profile ID and original developer instructions in
  // the rollout. Merely switching config.toml cannot migrate such a thread.
  const current = readFileSync(file, 'utf8')
  configureFixture(`default_permissions = "vm"
web_search = "disabled"
check_for_update_on_startup = false
[permissions.vm.filesystem]
":minimal" = "read"
[permissions.vm.network]
enabled = false
[features]
shell_tool = false
`)
  const done = Promise.withResolvers()
  const legacy = startServer(binary, paths, {
    message(method, params) {
      if (method === 'turn/completed') done.resolve(params.turn.status)
    },
    end: () => done.resolve('closed'),
  })
  try {
    await initialize(legacy, version)
    const { thread, sandbox, activePermissionProfile } = await legacy.rpc('thread/start', {
      cwd: paths.cwd,
      developerInstructions: 'The host shell is always off limits.',
    })
    assert.equal(activePermissionProfile.id, 'vm')
    assert.equal(sandbox.type, 'readOnly')
    await legacy.rpc('turn/start', {
      threadId: thread.id,
      input: [{ type: 'text', text: 'Старый чат', text_elements: [] }],
    })
    assert.equal(await Promise.race([done.promise, wait(15000, 'timeout', { ref: false })]), 'completed')
    assert.equal(migration.length, 1)
    assert.ok(!offeredTools(migration[0]).some((t) => t.type === 'web_search' || t.name === 'exec_command'))
    return thread.id
  } finally {
    await legacy.close()
    configureFixture(current)
  }
}
let active: ReturnType<typeof startServer> | undefined,
  pairingPeer: symbol | undefined,
  statusPeer: symbol | undefined,
  calls = 0,
  statusCalls = 0,
  editCalls = 0,
  gitCalls = 0,
  commands = 0,
  screens = 0,
  deltas = 0
let target: { id: string; title: string } | undefined = { id: 'fixture', title: 'Test VM' }
let choice: string | undefined
const libraries = chatLibraries(root, async () => choice)
const chat = createChat({
  version,
  libraries,
  cwd: paths.cwd,
  target: () => target,
  invitation: () => 'fixture-invite',
  screenSession: () => target?.id,
  async requestInput(id, input, signal) {
    assert.equal(id, target?.id)
    assert.deepEqual(input, { action: 'type', text: 'fixture-vm-key' })
    signal.throwIfAborted()
    commands++
  },
  async requestScreen(id, signal, automatic) {
    assert.equal(id, target?.id)
    assert.equal(!!automatic, screens > 0)
    signal.throwIfAborted()
    screens++
    return imageUrl
  },
  runtime: () => ({ version: 'test', phase: 'idle' }),
  checkUpdate: async () => {},
  open: async () => assert.fail('Unexpected login URL'),
  notify(event) {
    if (event.type === 'delta') deltas++
  },
  async launch(callbacks, selection) {
    libraries.open(selection)
    paths.sqliteHome = libraries.sqliteHome
    const client = startServer(binary, paths, callbacks, screenToken)
    active = client
    return {
      async rpc(method, params) {
        const result = await client.rpc(method, params)
        if (method === 'account/read') {
          assert.equal(result.account, null)
          return { account: { type: 'chatgpt', email: 'test@example.invalid' } }
        }
        return result
      },
      close: () => client.close(),
    }
  },
})
const shutdown = listen(
  root,
  (modes) => {
    assert.ok(modes.embedded)
    const peer = Symbol('embedded MCP connection')
    return chat.guard({
      async call(name, args) {
        // Simulate the guest. No repository or remote is touched by these calls.
        if (name.startsWith('git_')) {
          assert.equal(peer, pairingPeer)
          assert.deepEqual(
            [name, args],
            [
              ['git_stage', { paths: ['main.c'] }],
              ['git_commit', { message: 'Fixture commit' }],
              ['git_push', { branch: 'fixture' }],
            ][gitCalls++],
          )
          return 'fixture-' + name
        }
        if (name === 'edit_file') {
          assert.equal(peer, pairingPeer)
          assert.deepEqual(args, {
            path: 'main.c',
            old_text: editCalls ? 'int b;' : 'int a;',
            new_text: editCalls ? 'int c;' : 'int b;',
          })
          return 'fixture-edit-' + ++editCalls
        }
        assert.deepEqual(args, {})
        if (name === 'vm_speed_test') {
          assert.equal(peer, pairingPeer)
          return 'fixture-speed-result'
        }
        if (name === 'project_status') {
          statusPeer = peer
          statusCalls++
          return 'offline-project-status'
        }
        assert.equal(name, 'start_edit_session')
        calls++
        if (calls === 1) return 'Код сверки 00005120. guest-smoke'
        pairingPeer = peer
        return 'Код сверки 01234567. Test'
      },
      close() {},
    })
  },
  () => assert.fail('MCP listener failed'),
  (token) => screenToken === token,
)
function checkState(state: ChatState) {
  const visible = JSON.stringify(state)
  for (const hidden of [
    'data:image/',
    '[SpiceBridge512 attachments]',
    'local-fixture-491',
    '0x7F',
    'fixture-vm-key',
    '<vmUse>',
    '<access>',
  ])
    assert.ok(!visible.includes(hidden), 'Attachment payload leaked into ChatState')
}
async function send(text: string, attachments: { image?: ChatImage; files?: string[] } = {}) {
  const sent = await chat.request({ action: 'send', text, ...attachments })
  assert.ok(!sent.error, sent.error)
  checkState(sent)
  const until = Date.now() + 25000
  while (Date.now() < until) {
    const state = await chat.request({ action: 'state' })
    assert.equal(Reflect.get(state, 'approval'), undefined, 'Unexpected approval prompt in the embedded chat')
    if (!state.running) break
    await wait(40)
  }
  const state = await chat.request({ action: 'state' })
  assert.ok(!state.running, 'Timed out waiting for the local test turn')
  assert.deepEqual(
    state.items.filter((i) => i.role === 'error'),
    [],
  )
  checkState(state)
  assert.equal(state.items.at(-1)?.text, 'Привет, Eltex Developer Studio!')
  return state
}
try {
  const legacyId = await seedLegacyThread()
  const start = await chat.request({ action: 'start' })
  assert.equal(start.status, 'ready', start.error)
  assert.ok(start.models.length)
  await chat.request({ action: 'history' })
  const upgraded = await chat.request({ action: 'resume', id: legacyId })
  assert.equal(upgraded.threadId, legacyId, upgraded.error)
  assert.ok(upgraded.items.some((i) => i.role === 'user' && i.text === 'Старый чат'))
  await send('Проверка доступа')
  const tools = offeredTools(migration[1])
  assert.ok(tools.some((t) => t.type === 'web_search' && t.external_web_access === true))
  assert.ok(tools.some((t) => t.name === 'exec_command'))
  const instructions = migration[1].input
    .filter((r) => r.role === 'developer')
    .flatMap((r) => r.content.map((c) => (c.type === 'input_text' ? c.text : '')))
    .join('\n')
  assert.match(instructions, /host shell is always off limits.*<access>.*live web search.*<\/access>/is)
  assert.match(instructions, /all Buffer512 operations.*Git commits and pushes.*without asking/)
  assert.equal(readFileSync(join(paths.cwd, 'access-check.txt'), 'utf8'), 'migrated')
  migrating = false
  console.log('Legacy VM-only thread resumed with live web search and local command execution OK')
  const project = (await chat.request({ action: 'createProject', name: 'Test project' })).projects[0]
  assert.ok(project.id)
  assert.equal((await chat.request({ action: 'new', projectId: project.id })).projectId, project.id)
  const ultra = start.models.find((m) => m.vision && m.efforts.includes('ultra'))
  assert.ok(ultra, 'Expected a model with image and ultra support in the packaged model catalog')
  await chat.request({ action: 'model', id: ultra.id })
  assert.equal((await chat.request({ action: 'effort', id: 'ultra' })).effort, 'ultra')
  const state = await send('Подключись к MCP', { image: { url: imageUrl, sessionId: target.id } })
  assert.equal(state.items.filter((i) => i.role === 'user').length, 1)
  assert.ok(sawImage, 'Responses did not receive the PNG attachment')
  assert.equal(state.items.find((i) => i.role === 'user')?.image, true)
  assert.equal(calls, 1)
  assert.equal(state.pairingCode, '00005120')
  assert.ok(JSON.stringify(results.get(1))?.includes('guest-smoke'))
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
  assert.ok(state.threadId)
  const resumed = await chat.request({ action: 'resume', id: state.threadId })
  assert.equal(resumed.threadId, state.threadId, resumed.error)
  assert.equal(resumed.projectId, project.id)
  assert.equal(resumed.threads.find((t) => t.id === state.threadId)?.projectId, project.id)
  assert.equal(resumed.effort, 'ultra')
  const user = resumed.items.find((i) => i.role === 'user')
  assert.equal(user?.image, true)
  assert.equal(user?.text, 'Подключись к MCP')
  assert.ok(!JSON.stringify(resumed).includes('data:image/'))
  assert.equal(resumed.items.at(-1)?.text, 'Привет, Eltex Developer Studio!')
  assert.equal(screens, 0)
  await send('Посмотри на экран виртуальной машины.')
  assert.equal(screens, 1)
  assert.ok(hasImage(results.get(3)), 'Responses did not receive an image block from capture_vm_screen')
  // The host-side attachment tool works without a VM or a Buffer512 project.
  target = undefined
  chat.targetChanged()
  const log = await chat.prepareFile('gateway.log', new Uint8Array(Buffer.from(logData)))
  const logQuestion = 'В какой строке ошибка?'
  const withLog = await send(logQuestion, { files: [log.id] })
  assert.deepEqual(inputs.get(5), { ...log, text: logData })
  const search = results.get(5)?.find((p) => p.type === 'input_text' && p.text.includes('local-fixture-491'))
  assert.ok(search?.type === 'input_text', 'Log search did not return context to Responses')
  const { matches } = JSON.parse(search.text)
  assert.equal(matches[0].line, 2)
  assert.equal(matches[0].context, logData)
  assert.deepEqual(withLog.items.findLast((i) => i.role === 'user')?.files, [log.name])
  const pdf = await chat.prepareFile('protocol.pdf', pdfFixture())
  const pdfQuestion = 'Покажи схему на второй странице.'
  const withPdf = await send(pdfQuestion, { files: [pdf.id] })
  assert.equal(inputs.get(7)?.id, pdf.id)
  assert.equal(inputs.get(7)?.pageTextFrom1[0].trim(), 'Packet "ACK" 0x7F')
  assert.ok(
    results.get(7)?.some((p) => p.type === 'input_image' && p.image_url.startsWith('data:image/jpeg;base64,/9j/')),
    'PDF page request did not return an image to Responses',
  )
  assert.deepEqual(withPdf.items.findLast((i) => i.role === 'user')?.files, [pdf.name])
  await chat.request({ action: 'new' })
  const reopened = await chat.request({ action: 'resume', id: state.threadId })
  assert.equal(reopened.threadId, state.threadId, reopened.error)
  checkState(reopened)
  assert.deepEqual(
    reopened.items.filter((item) => item.files).map(({ text, files }) => ({ text, files })),
    [
      { text: logQuestion, files: [log.name] },
      { text: pdfQuestion, files: [pdf.name] },
    ],
  )
  assert.equal(calls, 1)
  assert.equal(screens, 1)
  target = { id: 'fixture', title: 'Test VM' }
  chat.targetChanged()
  assert.equal((await chat.request({ action: 'vmUse', sessionId: target.id })).vmUse, target.id)
  const controlled = await send('Проверь экран перед вводом и после него.')
  assert.ok(sawVmUse, 'Missing VM Use grant in developer context')
  assert.equal(commands, 1)
  assert.equal(screens, 3)
  assert.ok(hasImage(results.get(9)) && hasImage(results.get(11)))
  assert.ok(JSON.stringify(results.get(10)).includes('Выполнено'))
  assert.equal(controlled.vmUse, target.id)
  assert.equal((await chat.request({ action: 'new' })).vmUse, undefined)
  const resumedVm = await chat.request({ action: 'resume', id: state.threadId })
  assert.equal(resumedVm.projectId, project.id)
  assert.equal(resumedVm.vmUse, undefined)
  checkState(resumedVm)
  // The pairing button uses the active thread's MCP connection directly.
  const beforePairing = count
  const paired = await chat.request({ action: 'pairMcp', sessionId: target.id, invitation: 'fixture-invite' })
  assert.equal(paired.pairingCode, '01234567', paired.error)
  assert.equal(count, beforePairing, 'Pairing must not request a model response')
  assert.equal(calls, 2, 'Expected one manual pairing request')
  if (offeredExec) {
    requestExec = true
    await send('Проверь статус проекта через Buffer512, сделай тест скорости с ВМ и внеси две правки в main.c.')
    assert.ok(JSON.stringify(results.get('code-mode') ?? null).includes(networkProof), 'Loopback GET failed')
    assert.match(JSON.stringify(results.get('code-mode') ?? null), /offline-project-status/)
    assert.match(JSON.stringify(results.get('code-mode') ?? null), /fixture-speed-result/)
    assert.equal(screens, 3)
    assert.equal(commands, 1)
    assert.equal(statusCalls, 1)
    assert.equal(editCalls, 2)
    assert.equal(gitCalls, 3)
    assert.match(JSON.stringify(results.get('code-mode') ?? null), /fixture-edit-2/)
    assert.match(JSON.stringify(results.get('code-mode') ?? null), /fixture-git_push/)
    assert.equal(statusPeer, pairingPeer, 'The chat must keep the MCP session opened by the pairing button')
    console.log(
      'Code-mode loopback GET, project_status, vm_speed_test, edits, Git stage, commit and push without prompts OK',
    )
  } else {
    console.log('Code-mode test skipped: selected model does not advertise functions.exec')
  }
  console.log('Packaged Codex + MCP pairing, VM Use, capture, log search, PDF, stream and project resume OK')
  const external = mkdtempSync(join(tmpdir(), 'spicebridge-library-'))
  try {
    choice = external
    const empty = await chat.request({ action: 'chooseLibrary' })
    assert.equal(empty.status, 'ready', empty.error)
    assert.equal(empty.library?.custom, true)
    assert.deepEqual(empty.threads, [])
    assert.deepEqual(empty.projects, [])
    assert.deepEqual(empty.items, [])
    assert.equal(empty.vmUse, undefined)
    const other = (await chat.request({ action: 'createProject', name: 'Прошивки' })).projects[0]
    await chat.request({ action: 'new', projectId: other.id })
    const second = await send('Только в новой папке')
    assert.equal(second.projectId, other.id)
    const local = await chat.request({ action: 'defaultLibrary' })
    assert.equal(local.threadId, state.threadId, local.error)
    assert.equal(local.projectId, project.id)
    assert.ok(!local.threads.some((t) => t.id === second.threadId))
    const files = readdirSync(external, { recursive: true, encoding: 'utf8' })
    assert.ok(files.some((file) => file.endsWith(second.threadId + '.jsonl')))
    assert.ok(!files.some((file) => /auth\.json|config\.toml|\.sqlite/.test(file)))
    const again = await chat.request({ action: 'chooseLibrary' })
    assert.equal(again.threadId, second.threadId, again.error)
    assert.equal(again.projectId, other.id)
    assert.deepEqual(
      again.threads.map((t) => t.id),
      [second.threadId],
    )
    assert.ok(again.items.some((i) => i.role === 'user' && i.text === 'Только в новой папке'))
    assert.equal((await chat.request({ action: 'defaultLibrary' })).threadId, state.threadId)
    console.log('Packaged Codex switched libraries, saved a real rollout and restored both histories OK')
  } finally {
    rmSync(external, { recursive: true, force: true })
  }
} finally {
  chat.close()
  await active?.close()
  shutdown()
  provider.closeAllConnections()
  provider.close()
  rmSync(root, { recursive: true, force: true })
}
