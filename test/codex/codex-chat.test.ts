import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import * as core from '../../src/buffer/core/index.ts'
import { createChat, loginUrl } from '../../src/codex/chat.ts'
import type { VmInput } from '../../src/vm/vm-input.ts'
import type { ChatEvent, ChatRequest, ChatState } from '../../src/codex/api.ts'
import type { Callbacks, Json } from '../../src/codex/server.ts'
import type { ErrorLogger } from '../../src/diagnostics/api.ts'
import { createErrorJournal } from '../../src/diagnostics/journal.ts'
import { DirectBoard } from '../../src/buffer/direct.ts'
import { vmProjects } from '../../src/buffer/vm-projects.ts'
import { preferences } from '../../src/codex/preferences.ts'
import { checkPolicy, initialize, profile, startServer } from '../../src/codex/server.ts'

const hostSystem = process.platform === 'darwin' ? 'Mac' : process.platform === 'win32' ? 'Windows' : 'Linux'
const scope = {
  sandbox: { type: 'dangerFullAccess' },
  activePermissionProfile: { id: ':danger-full-access' },
  approvalPolicy: 'never',
  approvalsReviewer: 'user',
}
const account = { type: 'chatgpt', email: 'qa@example.invalid', planType: 'plus', workspaceName: 'Sandbox' }
const vm = { id: 'a', title: 'Ubuntu · QA' }
const cwd = '/fixture/workspace'
const authUrl = 'https://auth.openai.com/oauth/authorize?state=mock-login'
const verificationUrl = 'https://auth.openai.com/codex/device'
const user = (text: string) => ({ id: 'u', type: 'userMessage', content: [{ type: 'text', text }] })
const image = {
  sessionId: vm.id,
  url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNgFdHdJ8LA8P//f6F9KQAcVQVKAExZ5QAAAABJRU5ErkJggg==',
}
const capture = 'capture_vm_screen'
const speedTest = 'vm_speed_test'

// In-memory App Server and MCP peer. No external login, VM, clipboard or user profile.
type RpcEvent = { method: string; params: Json }
function fixture(
  t: test.TestContext,
  initial: Partial<typeof account> | null = account,
  settings?: Parameters<typeof createChat>[0]['preferences'],
  screens = {},
) {
  let target: ChatState['target'] = vm
  const calls: RpcEvent[] = [],
    events: ChatEvent[] = [],
    pages: string[] = [],
    operations: { name: string; args: Record<string, unknown> }[] = [],
    instances: Callbacks[] = []
  const handlers: Record<string, (params: Json) => Json | Promise<Json>> = {
    initialize: () => ({ userAgent: 'test' }),
    'account/read': () => ({ account: initial }),
    'account/login/start': ({ type }) => ({
      type,
      loginId: type + '-id',
      authUrl,
      verificationUrl,
      userCode: 'TEST-CODE',
    }),
    'model/list': () => ({
      data: [
        { model: 'hidden', hidden: true },
        { model: 'one' },
        { model: 'two', displayName: 'Two', isDefault: true, inputModalities: ['text', 'image'] },
      ],
    }),
    'thread/list': () => ({ data: [{ id: 'prev', preview: 'Earlier', updatedAt: 10 }] }),
    'thread/start': () => ({ ...scope, thread: { id: 'current' } }),
    'turn/start': () => ({ turn: { id: 'turn' } }),
  }
  const chat = createChat({
    ...screens,
    preferences: settings,
    version: '0.3.0',
    cwd,
    target: () => target,
    runtime: () => ({ version: '0.180.0', phase: 'idle' }),
    async checkUpdate() {},
    async launch(cb) {
      instances.push(cb)
      return {
        async rpc(method, params = {}) {
          calls.push({ method, params })
          return handlers[method]?.(params) ?? {}
        },
        async close() {},
      }
    },
    notify: (event) => events.push(structuredClone(event)),
    open: async (url) => {
      pages.push(url)
    },
  })
  t.after(() => chat.close())
  const peer = chat.guard({
    async call(name, args) {
      operations.push({ name, args })
      return 'ok'
    },
    close() {},
  })
  const request = (action: ChatRequest['action'], params: Json = {}) =>
    chat.request({ action, ...params } as ChatRequest)
  const emit = (method: string, params: Json) => {
    const instance = instances.at(-1)
    assert.ok(instance)
    instance.message(method, params)
  }
  return {
    chat,
    request,
    emit,
    handlers,
    events,
    pages,
    operations,
    instances,
    calls: (method: string) => calls.filter((call) => call.method === method).map((call) => call.params),
    setVm(next: ChatState['target']) {
      target = next
      chat.targetChanged()
    },
    invoke: (name: string, args: unknown = {}, signal = AbortSignal.timeout(2000)) =>
      peer.call(name, args as Json, signal, () => {}),
    async ask() {
      await request('start')
      return request('send', { text: 'Hello' })
    },
    turn: (method: string, item: Json) => emit(method, { threadId: 'current', turnId: 'turn', ...item }),
  }
}

test('warmup and restoring a visible panel wait for the same Codex process and library', async (t) => {
  for (const panelFirst of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), 'sb-chat-boot-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const library = { projectRoot: root, preferences: preferences(root), state: { path: root, custom: false } }
    library.preferences.write({ model: 'one', efforts: {}, threadId: 'prev' })
    const f = fixture(t, account, undefined, { libraries: library })
    const reply = Promise.withResolvers<Json>()
    f.handlers['thread/resume'] = () => reply.promise
    const first = panelFirst ? f.request('start') : f.chat.warmup()
    await tick()
    let finished = false
    const second = (panelFirst ? f.chat.warmup() : f.request('start')).then((result) => {
      finished = true
      return result
    })
    await tick()
    assert.equal(finished, false)
    assert.equal(f.chat.busy, true)
    assert.equal(f.calls('thread/resume').length, 1)
    reply.resolve({ ...scope, thread: { id: 'prev', cwd, turns: [{ items: [user('Saved message')] }] } })
    const [status, ready] = await Promise.all(panelFirst ? [second, first] : [first, second])
    assert.equal(status, 'ready')
    assert.ok(typeof ready === 'object')
    assert.equal(ready.loading, false)
    assert.equal(ready.threadId, 'prev')
    assert.equal(ready.items[0].text, 'Saved message')
    assert.equal(ready.model, 'one')
    assert.equal(f.chat.busy, false)
    assert.equal(await f.chat.warmup(), 'ready')
    assert.equal(f.instances.length, 1)
    for (const method of ['initialize', 'account/read', 'model/list', 'thread/list', 'thread/resume'])
      assert.equal(f.calls(method).length, 1, method)
    for (const method of ['thread/start', 'turn/start', 'account/login/start'])
      assert.equal(f.calls(method).length, 0, method)
    assert.deepEqual(f.pages, [])
  }
})

test('warmup with no account leaves login to the user and a failed launch is retryable', async (t) => {
  const f = fixture(t, null)
  f.handlers.initialize = () => ({})
  assert.equal(await f.chat.warmup(), 'error')
  assert.ok((await f.request('state')).error)
  f.handlers.initialize = () => ({ userAgent: 'test' })
  assert.equal((await f.request('start')).status, 'signedOut')
  assert.equal(await f.chat.warmup(), 'signedOut')
  assert.equal(f.instances.length, 2)
  assert.deepEqual(f.pages, [])
  for (const method of ['account/login/start', 'model/list', 'thread/list', 'turn/start'])
    assert.equal(f.calls(method).length, 0)
  f.chat.close()
  assert.equal(await f.chat.warmup(), 'error')
  assert.equal(f.instances.length, 2)
})

test('ChatGPT sign-in stays in the browser, cancellation ignores stale completions and logout clears chat', async (t) => {
  const f = fixture(t, null)
  assert.equal((await f.request('start')).status, 'signedOut')
  assert.equal((await f.request('login')).status, 'signingIn')
  assert.deepEqual(f.calls('account/login/start'), [{ type: 'chatgpt' }])
  await f.request('reopenLogin')
  assert.deepEqual(f.pages, [authUrl, authUrl])
  assert.equal((await f.request('cancelLogin')).status, 'signedOut')
  assert.deepEqual(f.calls('account/login/cancel'), [{ loginId: 'chatgpt-id' }])
  const device = await f.request('deviceLogin')
  assert.equal(device.loginCode, 'TEST-CODE')
  assert.equal(f.pages.at(-1), verificationUrl)
  assert.ok(!JSON.stringify(f.events).includes('mock-login'))
  f.handlers['account/read'] = () => ({ account })
  f.emit('account/login/completed', { loginId: 'chatgpt-id', success: true })
  assert.equal((await f.request('state')).status, 'signingIn')
  f.emit('account/login/completed', { loginId: 'chatgptDeviceCode-id', success: true })
  await tick()
  const state = await f.request('state')
  assert.equal(state.status, 'ready')
  assert.equal(state.loginCode, undefined)
  assert.equal(state.account?.email, account.email)
  assert.equal(state.model, 'two')
  assert.deepEqual(
    state.models.map((m) => m.id),
    ['one', 'two'],
  )
  assert.equal(state.threads.length, 1)
  const out = await f.request('logout')
  assert.equal(f.calls('account/logout').length, 1)
  assert.equal(out.status, 'signedOut')
  assert.equal(out.account, undefined)
  assert.deepEqual([...out.items, ...out.threads, ...out.models], [])
})

test('model capabilities drive effort and each model retains its choice between launches', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-chat-effort-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const list = () => ({
    data: [
      {
        model: 'one',
        isDefault: true,
        defaultReasoningEffort: 'high',
        supportedReasoningEfforts: [
          { reasoningEffort: 'low' },
          { reasoningEffort: 'high' },
          { reasoningEffort: 'ultra' },
        ],
      },
      {
        model: 'two',
        defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }],
      },
      { model: 'basic' },
    ],
  })
  const f = fixture(t, account, preferences(dir))
  f.handlers['model/list'] = list
  assert.equal((await f.request('start')).effort, 'high')
  assert.equal((await f.request('effort', { id: 'ultra' })).effort, 'ultra')
  assert.equal((await f.request('model', { id: 'two' })).effort, 'low')
  assert.equal((await f.request('effort', { id: 'ultra' })).effort, 'low')
  assert.equal((await f.request('effort', { id: 'medium' })).effort, 'medium')
  assert.equal((await f.request('model', { id: 'basic' })).effort, '')
  assert.equal((await f.request('model', { id: 'one' })).effort, 'ultra')
  const g = fixture(t, account, preferences(dir))
  g.handlers['model/list'] = list
  assert.equal((await g.request('start')).effort, 'ultra')
  assert.equal((await g.request('model', { id: 'two' })).effort, 'medium')
  await g.request('model', { id: 'one' })
  await g.request('send', { text: 'Hello' })
  assert.equal(g.calls('turn/start')[0].effort, 'ultra')
  assert.equal((await g.request('effort', { id: 'low' })).effort, 'ultra')
})

test('only the last thread ID is restored, after a scoped lookup and without starting work', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-chat-view-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const settings = preferences(dir)
  const f = fixture(t, account, settings)
  const models = () => ({
    data: [
      { model: 'one', isDefault: true },
      {
        model: 'two',
        supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'ultra' }],
      },
    ],
  })
  f.handlers['model/list'] = models
  await f.ask()
  f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await f.request('model', { id: 'two' })
  await f.request('effort', { id: 'ultra' })
  f.chat.close()
  const persisted = readFileSync(join(dir, 'chat-model.json'), 'utf8')
  assert.equal(JSON.parse(persisted).threadId, 'current')
  assert.doesNotMatch(persisted, /Hello|qa@example|Earlier/)

  const g = fixture(t, account, settings)
  g.handlers['model/list'] = models
  g.handlers['thread/list'] = () => ({ data: [{ id: 'current', cwd, preview: 'Earlier', updatedAt: 10 }] })
  const reply = Promise.withResolvers<Json>()
  g.handlers['thread/resume'] = () => reply.promise
  const pending = g.request('start')
  await tick()
  assert.equal(g.calls('thread/list')[0].currentAccountOnly, true)
  assert.equal(g.calls('thread/list')[0].cwd, cwd)
  assert.equal(g.calls('thread/resume')[0].threadId, 'current')
  assert.equal((await g.request('state')).loading, true)
  await g.request('send', { text: 'do not send during restore' })
  reply.resolve({
    ...scope,
    model: 'one',
    thread: { id: 'current', cwd, turns: [{ items: [user('Earlier')] }] },
  })
  const restored = await pending
  assert.equal(restored.threadId, 'current')
  assert.equal(restored.items[0].text, 'Earlier')
  assert.equal(restored.model, 'two')
  assert.equal(restored.effort, 'ultra')
  assert.equal(restored.running, false)
  assert.equal(g.calls('turn/start').length, 0)
  assert.equal(g.calls('thread/start').length, 0)
  await assert.rejects(g.invoke('git_status'))
  assert.deepEqual(g.operations, [])
  await g.request('new')
  assert.equal(settings.read().threadId, undefined)
  await g.request('resume', { id: 'current' })
  assert.equal(settings.read().threadId, 'current')
  await g.request('logout')
  assert.equal(settings.read().threadId, undefined)
})

test('signed-out, inaccessible, mismatched and unsafe threads fall back to an empty chat', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-chat-fallback-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const settings = preferences(dir)
  for (const reason of [
    'signedOut',
    'missing',
    'wrong folder',
    'lookup failed',
    'mismatch',
    'policy',
    'resume failed',
  ]) {
    settings.write({ model: 'one', efforts: {}, threadId: 'prev' })
    const f = fixture(t, reason === 'signedOut' ? null : account, settings)
    if (reason === 'missing') f.handlers['thread/list'] = () => ({ data: [] })
    if (reason === 'wrong folder') f.handlers['thread/list'] = () => ({ data: [{ id: 'prev', cwd: '/other' }] })
    if (reason === 'lookup failed')
      f.handlers['thread/list'] = () => {
        throw Error('offline')
      }
    f.handlers['thread/resume'] = () => {
      if (reason === 'resume failed') throw Error('gone')
      return {
        ...scope,
        approvalsReviewer: reason === 'policy' ? 'auto_review' : 'user',
        thread: { id: reason === 'mismatch' ? 'other' : 'prev' },
      }
    }
    const result = await f.request('start')
    assert.equal(result.status, reason === 'signedOut' ? 'signedOut' : 'ready', reason)
    assert.equal(result.threadId, undefined, reason)
    assert.deepEqual(result.items, [], reason)
    assert.equal(result.loading, false, reason)
    assert.equal(
      f.calls('thread/resume').length,
      ['policy', 'mismatch', 'resume failed'].includes(reason) ? 1 : 0,
      reason,
    )
    assert.equal(settings.read().threadId, undefined, reason)
    assert.equal(settings.read().model, 'one', reason)
    assert.equal(f.calls('turn/start').length, 0, reason)
  }
})

test('a failed browser flow can be retried and only a ChatGPT account opens the chat', async (t) => {
  const f = fixture(t, { type: 'apiKey' })
  assert.equal((await f.request('start')).status, 'signedOut')
  await f.request('login')
  f.emit('account/login/completed', { loginId: 'chatgpt-id', success: false })
  const failed = await f.request('state')
  assert.equal(failed.status, 'signedOut')
  assert.ok(failed.error)
  await f.request('login')
  f.handlers['account/read'] = () => ({ account })
  f.emit('account/login/completed', { loginId: 'chatgpt-id', success: true })
  await tick()
  assert.equal((await f.request('state')).status, 'ready')
  assert.deepEqual(f.pages, [authUrl, authUrl])
})

test('login never opens untrusted schemes, embedded credentials, nonstandard ports or lookalike domains', async (t) => {
  const f = fixture(t, null)
  await f.request('start')
  for (const url of [
    'http://auth.openai.com/login',
    'https://auth.openai.com.example.invalid/login',
    'https://name@auth.openai.com/login',
    'https://auth.openai.com:8443/',
    'blob:https://auth.openai.com/mock',
    'file:///mock',
  ]) {
    assert.throws(() => loginUrl(url))
    f.handlers['account/login/start'] = () => ({ type: 'chatgpt', loginId: 'bad', authUrl: url })
    const state = await f.request('login')
    assert.equal(state.status, 'signedOut')
    assert.ok(state.error)
    assert.equal(f.pages.length, 0)
  }
})

test('history and resume remain scoped to the current account and workspace and enforce the VM policy', async (t) => {
  const f = fixture(t)
  f.handlers['thread/resume'] = () => ({
    ...scope,
    model: 'one',
    thread: {
      id: 'prev',
      turns: [
        {
          status: 'completed',
          items: [
            user('Question'),
            { id: 'a', type: 'agentMessage', text: 'Answer' },
            {
              id: 'mcp',
              type: 'mcpToolCall',
              tool: 'git_status',
              arguments: { unused: 'private' },
              status: 'completed',
            },
            { id: 'internal', type: 'reasoning', text: 'private' },
          ],
        },
      ],
    },
  })
  await f.request('start')
  const history = await f.request('history')
  const filter = f.calls('thread/list').at(-1)
  assert.ok(filter)
  assert.equal(filter.currentAccountOnly, true)
  assert.equal(filter.cwd, cwd)
  assert.deepEqual(history.threads, [{ id: 'prev', title: 'Earlier', updatedAt: 10000 }])
  await f.request('resume', { id: 'foreign' })
  assert.equal(f.calls('thread/resume').length, 0)
  const resumed = await f.request('resume', { id: 'prev' })
  assert.equal(resumed.threadId, 'prev')
  assert.equal(resumed.model, 'one')
  assert.deepEqual(
    resumed.items.map((i) => i.text),
    ['Question', 'Answer', 'git_status'],
  )
  assert.ok(!JSON.stringify(f.events).includes('private'))
  const blank = await f.request('new')
  assert.deepEqual(f.calls('thread/unsubscribe'), [{ threadId: 'prev' }])
  assert.equal(blank.threadId, undefined)
  assert.deepEqual(blank.items, [])
  f.handlers['thread/resume'] = () => ({
    ...scope,
    thread: { id: 'prev' },
    sandbox: { type: 'readOnly', networkAccess: false },
  })
  const rejected = await f.request('resume', { id: 'prev' })
  assert.equal(rejected.threadId, undefined)
  assert.match(rejected.error ?? '', /полный доступ/)
})

test('new and restored chats request full host access and refresh the current instructions', async (t) => {
  const f = fixture(t)
  await f.ask()
  f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  f.handlers['thread/resume'] = () => ({ ...scope, thread: { id: 'prev' } })
  await f.request('resume', { id: 'prev' })
  await f.request('send', { text: 'Search' })
  const threads = [...f.calls('thread/start'), ...f.calls('thread/resume')]
  const turns = f.calls('turn/start')
  const { clientInfo } = f.calls('initialize')[0]
  assert.equal(clientInfo.title, 'Eltex Developer Studio')
  assert.equal(clientInfo.name, 'spicebridge512')
  assert.equal(threads.length, 2)
  assert.equal(turns.length, 2)
  for (const params of [...threads, ...turns]) {
    assert.equal(params.permissions, ':danger-full-access')
    assert.equal(params.approvalPolicy, 'never')
  }
  for (const params of threads) {
    assert.match(params.developerInstructions, /Codex inside Eltex Developer Studio/)
    assert.match(params.developerInstructions, /live web search/)
    assert.match(params.developerInstructions, /vm_speed_test directly with no arguments/)
    assert.doesNotMatch(params.developerInstructions, /off limits|Do not try to access local files/)
  }
  for (const { additionalContext } of turns) {
    assert.ok(additionalContext.access.value.includes(`full ${hostSystem} access`))
    assert.match(additionalContext.access.value, /all Buffer512 operations.*Git commits and pushes.*without asking/)
    assert.match(additionalContext.access.value, /vm_speed_test.*each direction.*Studio ↔ Buffer512 over SPICE/)
    assert.match(additionalContext.vmUse.value, /disabled/)
  }
})

test('the chat shows search and local tool activity without exposing raw inputs or results', async (t) => {
  const f = fixture(t)
  await f.ask()
  for (const [type, text, status] of [
    ['webSearch', 'Поиск в интернете', 'completed'],
    ['commandExecution', `Команда на ${hostSystem}`, 'failed'],
    ['fileChange', `Изменение файлов на ${hostSystem}`, 'completed'],
  ]) {
    const item = { type, id: type, query: 'secret-query', command: 'secret-cmd', changes: ['secret-path'] }
    f.turn('item/started', { item })
    const running = (await f.request('state')).items.at(-1)
    assert.equal(running?.status, 'running')
    f.turn('item/completed', { item: { ...item, status, aggregatedOutput: 'secret-output' } })
    assert.deepEqual((await f.request('state')).items.at(-1), {
      id: running.id,
      text,
      role: 'tool',
      status: status === 'failed' ? 'error' : 'done',
    })
  }
  assert.doesNotMatch(JSON.stringify(f.events), /secret-/)
})

test('live Codex failures retain the visible item id and a safe reason without copying tool inputs or outputs', async (t) => {
  const errors: Parameters<ErrorLogger>[0][] = []
  const f = fixture(t, account, undefined, { logError: errors.push.bind(errors) })
  await f.ask()
  const tool = {
    id: 'mcp-1', type: 'mcpToolCall', tool: 'edit_file', arguments: { content: 'private-input' },
    status: 'completed', durationMs: 125,
    result: { isError: true, content: [{ type: 'text', text: 'Устаревшая версия файла.\nprivate-stack' }] },
  }
  f.turn('item/completed', { item: tool, threadId: 'other' })
  f.turn('item/completed', { item: { ...tool, id: 'ok', result: { ...tool.result, isError: false } } })
  f.turn('item/completed', { item: { ...tool, id: 'cancel', status: 'cancelled' } })
  f.turn('error', { error: { message: 'private-retry' }, willRetry: true })
  assert.equal(errors.length, 0)
  f.turn('item/started', { item: { type: 'mcpToolCall', id: tool.id, tool: tool.tool } })
  f.turn('item/completed', { item: tool })
  f.turn('item/completed', { item: tool })
  const failed = (await f.request('state')).items.at(-1)
  assert.equal(failed?.status, 'error')
  assert.deepEqual(errors, [{
    id: failed.id, source: 'codex', operation: tool.tool, message: 'Устаревшая версия файла.', durationMs: 125,
  }])
  f.turn('item/completed', {
    item: { ...tool, id: 'vm', tool: 'vm_input', error: { message: 'private-input' } },
  })
  f.turn('item/completed', {
    item: {
      id: 'command', type: 'commandExecution', command: 'private-cmd', status: 'failed',
      aggregatedOutput: 'private-output', exitCode: 17,
    },
  })
  assert.equal(errors[1].operation, 'Ввод в ВМ')
  assert.match(errors[2].message, /17/)
  const error = { message: 'Нет связи. Bearer private-token ' + image.url }
  f.turn('error', { error })
  f.turn('turn/completed', { turn: { id: 'turn', status: 'failed', error } })
  const last = (await f.request('state')).items.at(-1)
  assert.equal(last?.role, 'error')
  assert.equal(errors.length, 4)
  assert.equal(errors[3].id, last?.id)
  assert.match(errors[3].message, /Нет связи/)
  assert.doesNotMatch(JSON.stringify(errors), /private-|data:image/)
  f.handlers['thread/resume'] = ({ threadId }) => ({
    ...scope, thread: { id: threadId, turns: [{ id: 'turn', status: 'failed', error, items: [tool] }] },
  })
  const other = await f.request('resume', { id: 'prev' })
  assert.notEqual(other.items[0].id, failed.id)
  assert.notEqual(other.items[1].id, last?.id)
  const resumed = await f.request('resume', { id: 'current' })
  assert.equal(resumed.items[0].status, 'error')
  assert.equal(resumed.items[0].id, failed.id)
  assert.equal(resumed.items[1].id, last?.id)
  assert.equal(errors.length, 4)
})

test('reused and nonstandard call ids link to the right persisted error after resume', async t => {
  const root = mkdtempSync(join(tmpdir(), 'studio-chat-log-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const journal = () => createErrorJournal(root, async () => '')
  const f = fixture(t, account, undefined, { logError: journal().record })
  const failed = (reason: string) => ({
    type: 'mcpToolCall', id: 'test/1', tool: 'edit_file', status: 'failed', error: { message: reason },
  })
  const turns = ['turn', 'next'].map(id => ({ id, status: 'completed', items: [failed('Ошибка ' + id)] }))
  f.handlers['thread/resume'] = ({ threadId }) => ({
    ...scope, thread: { id: threadId, turns: threadId === 'current' ? turns : [] },
  })
  await f.ask()
  for (const turn of turns) {
    if (turn.id === 'next') {
      f.handlers['turn/start'] = () => ({ turn: { id: turn.id } })
      await f.request('send', { text: 'Again' })
    }
    f.turn('item/completed', { turnId: turn.id, item: turn.items[0] })
    f.turn('turn/completed', { turnId: turn.id, turn })
  }
  await f.request('resume', { id: 'prev' })
  f.handlers['turn/start'] = () => ({ turn: { id: 'turn' } })
  await f.request('send', { text: 'Other project' })
  f.turn('item/completed', { threadId: 'prev', item: failed('Другой проект') })
  f.turn('turn/completed', { threadId: 'prev', turn: turns[0] })
  const { entries } = journal().read()
  assert.equal(new Set(entries.map(entry => entry.id)).size, 3)
  const resumed = await f.request('resume', { id: 'current' })
  assert.deepEqual(resumed.items.map(item => entries.find(e => e.id === item.id)?.message), ['Ошибка turn', 'Ошибка next'])
})

test('Codex extracts JSON error messages before trimming or publishing the server response', async t => {
  const errors: Parameters<ErrorLogger>[0][] = []
  const f = fixture(t, account, undefined, { logError: errors.push.bind(errors) })
  const body = JSON.stringify({ detail: { input: 'private-input'.repeat(100) }, error: { message: 'Нет доступа' } })
  await f.ask()
  f.turn('item/completed', {
    item: { type: 'mcpToolCall', id: 'call', tool: 'read_file', error: { message: body } },
  })
  f.turn('turn/completed', { turn: { id: 'turn', status: 'failed', error: { message: 'HTTP 400: ' + body } } })
  assert.deepEqual(errors.map(e => e.message), ['Нет доступа', 'Нет доступа'])
  assert.doesNotMatch(JSON.stringify(f.events), /private-input/)
})

test('Codex reports startup errors, survives journal failures and skips interrupted operations', async (t) => {
  const errors: Parameters<ErrorLogger>[0][] = []
  const projectLink = { state: { status: 'waiting', message: '' }, select() {} }
  const logError: ErrorLogger = (event) => {
    errors.push(event)
    throw Error('disk full')
  }
  const f = fixture(t, account, undefined, { logError, projectLink })
  f.handlers.initialize = () => { throw Error('CLI offline') }
  assert.equal((await f.request('start')).error, 'CLI offline')
  assert.equal(errors[0].message, 'CLI offline')
  f.handlers.initialize = () => ({ userAgent: 'test' })
  await f.ask()
  await f.request('stop')
  f.turn('item/completed', { item: { id: 'cancelled', type: 'mcpToolCall', tool: 'read_file', status: 'failed' } })
  f.turn('turn/completed', { turn: { id: 'turn', status: 'interrupted' } })
  assert.equal((await f.request('state')).items.at(-1)?.status, 'stopped')
  assert.equal(errors.length, 1)
  projectLink.state = { status: 'error', message: 'Папка недоступна.' }
  f.chat.targetChanged()
  f.chat.targetChanged()
  assert.equal(errors.length, 2)
  assert.equal(errors[1].message, projectLink.state.message)
})

test('a rejected stop preserves tool and turn errors received during and after the interrupt', async t => {
  const errors: Parameters<ErrorLogger>[0][] = []
  const f = fixture(t, account, undefined, { logError: errors.push.bind(errors) })
  await f.ask()
  const reply = Promise.withResolvers<Json>()
  f.handlers['turn/interrupt'] = () => reply.promise
  const stopping = f.request('stop')
  const item = { type: 'mcpToolCall', id: 'first', tool: 'read_file', status: 'failed' }
  f.turn('item/completed', { item })
  reply.reject(Error('Не удалось остановить'))
  assert.equal((await stopping).running, true)
  f.turn('item/completed', { item: { ...item, id: 'second' } })
  f.turn('turn/completed', { turn: { id: 'turn', status: 'failed', error: { message: 'Ошибка ответа' } } })
  const failed = (await f.request('state')).items.filter(i => i.status === 'error' || i.role === 'error')
  assert.equal(failed.length, 3)
  assert.equal(errors.length, 4)
  for (const row of failed) assert.equal(errors.filter(e => e.id === row.id).length, 1)
})

test('a late stop rejection cannot affect a new turn or hide its actual failure', async t => {
  const errors: Parameters<ErrorLogger>[0][] = []
  const f = fixture(t, account, undefined, { logError: errors.push.bind(errors) })
  await f.ask()
  const reply = Promise.withResolvers<Json>()
  f.handlers['turn/interrupt'] = () => reply.promise
  const stopping = f.request('stop')
  f.turn('turn/completed', { turn: { id: 'turn', status: 'interrupted' } })
  f.handlers['turn/start'] = () => ({ turn: { id: 'next' } })
  f.handlers['turn/interrupt'] = () => ({})
  await f.request('send', { text: 'Again' })
  await f.request('stop')
  reply.reject(Error('Stale stop error'))
  await stopping
  assert.equal((await f.request('state')).error, undefined)
  f.turn('item/completed', { turnId: 'next', item: { type: 'commandExecution', id: 'cmd', status: 'failed' } })
  f.turn('turn/completed', { turnId: 'next', turn: { id: 'next', status: 'failed', error: { message: 'CLI offline' } } })
  const failed = (await f.request('state')).items.slice(-2)
  assert.equal(failed[0].status, 'error')
  assert.deepEqual(errors.map(e => e.id), failed.map(item => item.id))
})

test('turn events replace placeholders, isolate other threads and turns, stream deltas and interrupt', async (t) => {
  const f = fixture(t)
  const state = await f.ask()
  assert.equal(state.running, true)
  assert.equal(f.chat.busy, true)
  assert.deepEqual(f.calls('turn/start')[0].input, [{ type: 'text', text: 'Hello', text_elements: [] }])
  f.turn('item/started', { item: user('Hello') })
  f.turn('item/completed', { item: user('Hello') })
  const delta = 'item/agentMessage/delta'
  f.turn(delta, { itemId: 'a', delta: 'ignored', threadId: 'other' })
  f.turn(delta, { itemId: 'a', delta: 'ignored', turnId: 'other' })
  f.turn(delta, { itemId: 'a', delta: 'При' })
  f.turn(delta, { itemId: 'a', delta: 'вет' })
  assert.deepEqual(f.events.at(-1), { type: 'delta', id: 'a', text: 'вет' })
  assert.deepEqual(
    (await f.request('state')).items.map((i) => i.text),
    ['Hello', 'Привет'],
  )
  await f.request('send', { text: 'No duplicate' })
  assert.equal(f.calls('turn/start').length, 1)
  await f.request('stop')
  assert.deepEqual(f.calls('turn/interrupt'), [{ threadId: 'current', turnId: 'turn' }])
  f.turn('turn/completed', { turn: { id: 'turn', status: 'interrupted' } })
  f.turn(delta, { itemId: 'a', delta: 'ignored' })
  const done = await f.request('state')
  assert.equal(done.items.at(-1)?.status, 'stopped')
  assert.equal(done.items.at(-1)?.text, 'Привет')
  assert.equal(f.chat.busy, false)
})

test('VM image input uses the app-server image type and only a marker returns to chat or history', async (t) => {
  const f = fixture(t, account, undefined, { screenSession: () => vm.id })
  const text = 'Что изображено на экране виртуальной машины?'
  assert.deepEqual(
    (await f.request('start')).models.map((m) => m.vision),
    [false, true],
  )
  const sent = await f.request('send', { text: ' ', image })
  assert.equal(sent.items[0].image, true)
  const content = [
    { type: 'text', text, text_elements: [] },
    { type: 'image', url: image.url },
  ]
  assert.deepEqual(f.calls('turn/start')[0].input, content)
  const item = { id: 'u', type: 'userMessage', content }
  f.turn('item/completed', { item })
  f.turn('turn/completed', {
    turn: { id: 'turn', status: 'failed', error: { message: 'Bad image ' + image.url } },
  })
  const expected = [{ id: 'u', role: 'user', image: true, text }]
  assert.deepEqual((await f.request('state')).items.slice(0, 1), expected)
  f.handlers['thread/resume'] = () => ({ ...scope, thread: { id: 'prev', turns: [{ items: [item] }] } })
  assert.deepEqual((await f.request('resume', { id: 'prev' })).items, expected)
  assert.ok(!JSON.stringify(f.events).includes('data:image/'))
})

test('only sent attachments can be read, with no VM or general access to host files', async (t) => {
  const f = fixture(t)
  f.setVm(undefined)
  await f.request('start')
  const log = Buffer.from('старт\n' + 'OK\n'.repeat(14000) + 'Ошибка соединения\n')
  const file = await f.chat.prepareFile('сервис.log', log)
  const other = await f.chat.prepareFile('another.bin', Buffer.from([0, 3, 5]))
  const read = (file: { id: string }, args: Record<string, unknown> = {}) =>
    f.invoke('read_chat_attachment', { id: file.id, mode: 'text', ...args })
  await assert.rejects(read(file))
  const sent = await f.request('send', { text: 'Найди ошибку', files: [file.id] })
  assert.deepEqual(sent.items[0].files, ['сервис.log'])
  assert.equal(sent.items[0].text, 'Найди ошибку')
  await assert.rejects(read(other))
  await assert.rejects(read(file, { path: '/etc/hosts' }))
  const body = f.calls('turn/start')[0].input[0].text
  assert.ok(body.includes('[SpiceBridge512 attachments]'))
  const [preview] = JSON.parse(body.slice(body.indexOf('{'))).files
  assert.equal(preview.id, file.id)
  assert.equal(preview.partial, true)
  assert.equal(preview.start.length + preview.end.length, 16000)
  assert.ok(!body.includes(other.id))
  f.turn('item/completed', { item: user(body) })
  assert.ok(!JSON.stringify(f.events).includes('Ошибка соединения'))
  const { matches } = JSON.parse(await read(file, { mode: 'search', query: 'Ошибка' }))
  assert.equal(matches[0].line, 14002)
  assert.equal(JSON.parse(await read(file, { offset: matches[0].offset })).text, 'Ошибка соединения\n')
  f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await assert.rejects(read(file))
  await f.request('send', { text: 'Продолжи', files: [other.id] })
  assert.equal(JSON.parse(await read(other, { mode: 'hex' })).hex, '000305')
  assert.equal(JSON.parse(await read(file)).nextOffset, 12000)
  f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await f.request('new')
  await f.request('send', { text: 'Другой чат' })
  await assert.rejects(read(file))
  await assert.rejects(read(other))
  assert.deepEqual(f.operations, [])
})

test('failed file sends keep the draft, attachment removal revokes access, and connection profiles are excluded', async (t) => {
  const f = fixture(t)
  await f.request('start')
  for (const name of ['../log', '/absolute', 'secret.VV', 'host\n.txt'])
    await assert.rejects(f.chat.prepareFile(name, Buffer.from('x')))
  await assert.rejects(f.chat.prepareFile('renamed.txt', Buffer.from('[virt-viewer]\npassword=demo')))
  await assert.rejects(f.chat.prepareFile('huge.log', new Uint8Array(32 * 1024 * 1024 + 1)))
  const { id } = await f.chat.prepareFile('app.log', Buffer.from('Сбой'))
  const send = () => f.request('send', { text: '', files: [id] })
  const start = f.handlers['turn/start']
  f.handlers['turn/start'] = () => {
    throw Error('offline')
  }
  assert.match((await send()).error ?? '', /offline/)
  assert.equal((await f.request('state')).items.length, 0)
  f.handlers['turn/start'] = start
  assert.equal((await send()).running, true)
  f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  const removed = await f.chat.prepareFile('removed.log', Buffer.from('test'))
  f.chat.discardFile(removed.id)
  assert.ok((await f.request('send', { text: '', files: [removed.id] })).error)
  assert.ok((await send()).error)
})

test('image files work with no VM and remain distinct from a screenshot in history', async (t) => {
  const f = fixture(t)
  await f.request('start')
  const file = await f.chat.prepareFile('pic.png', Buffer.from(image.url.split(',')[1], 'base64'))
  const send = () => f.request('send', { text: 'Что это?', files: [file.id] })
  await f.request('model', { id: 'one' })
  assert.ok((await send()).error)
  await f.request('model', { id: 'two' })
  assert.ok((await send()).running)
  const input = f.calls('turn/start')[0].input
  assert.deepEqual(input[1], { type: 'image', url: image.url })
  f.turn('item/completed', { item: { id: 'u', type: 'userMessage', content: input } })
  assert.deepEqual((await f.request('state')).items[0], {
    id: 'u',
    role: 'user',
    text: 'Что это?',
    files: ['pic.png'],
  })
})

test('invalid images and unsupported models are rejected before creating a thread', async (t) => {
  const f = fixture(t, account, undefined, { screenSession: () => vm.id })
  await f.request('start')
  for (const bad of [
    null,
    {},
    { ...image, sessionId: 'other' },
    { ...image, url: 'https://example.invalid/screen.png' },
    { ...image, url: 'data:image/jpeg;base64,aA==' },
    { ...image, url: 'data:image/png;base64,' + 'A'.repeat(8 * 1024 * 1024 + 4) },
  ]) {
    assert.ok((await f.request('send', { text: 'Hello', image: bad })).error)
  }
  await f.request('model', { id: 'one' })
  const rejected = await f.request('send', { text: 'Hello', image })
  assert.match(rejected.error ?? '', /не поддерживает/)
  assert.equal(rejected.running, false)
  assert.deepEqual(rejected.items, [])
  assert.equal(f.calls('thread/start').length, 0)
  assert.equal(f.calls('turn/start').length, 0)
})

test('switching tabs during thread creation cancels an attachment even after returning', async (t) => {
  let active = vm.id
  const f = fixture(t, account, undefined, { screenSession: () => active })
  const reply = Promise.withResolvers<Json>()
  f.handlers['thread/start'] = () => reply.promise
  await f.request('start')
  const sending = f.request('send', { text: 'Hi', image })
  active = 'other'
  f.chat.targetChanged()
  active = vm.id
  f.chat.targetChanged()
  reply.resolve({ ...scope, thread: { id: 'current' } })
  assert.equal((await sending).items.at(-1)?.role, 'error')
  assert.deepEqual(f.calls('turn/start'), [])
})

test('screen requests require a vision turn and the original VM, but no project channel', async (t) => {
  let active = vm.id
  let requests = 0
  const f = fixture(t, account, undefined, {
    screenSession: () => active,
    async requestScreen(id: string) {
      assert.equal(id, vm.id)
      requests++
      return image.url
    },
  })
  f.setVm(undefined)
  await assert.rejects(f.invoke(capture))
  await f.ask()
  await assert.rejects(f.invoke(capture, { id: 'other' }))
  await assert.rejects(f.invoke('git_status'))
  assert.equal(await f.invoke(capture), image.url)
  await assert.rejects(f.invoke(capture))
  active = 'other'
  await assert.rejects(f.invoke(capture))
  f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  active = vm.id
  f.setVm({ id: 'other', title: 'Other' })
  await f.request('send', { text: 'Different MCP target' })
  await assert.rejects(f.invoke(capture))
  f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  f.setVm(vm)
  await f.request('model', { id: 'one' })
  await f.request('send', { text: 'Text only' })
  await assert.rejects(f.invoke(capture))
  assert.equal(requests, 1)
  assert.deepEqual(f.operations, [])
})

test('a refusal or a manual attachment prevents a repeated screen request in that turn', async (t) => {
  let requests = 0
  const f = fixture(t, account, undefined, {
    screenSession: () => vm.id,
    async requestScreen() {
      requests++
      throw Error('declined')
    },
  })
  await f.ask()
  await assert.rejects(f.invoke(capture), /declined/)
  await assert.rejects(f.invoke(capture))
  f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await f.request('send', { text: 'Question', image })
  await assert.rejects(f.invoke(capture))
  assert.equal(requests, 1)
})

test('only one screen preview can be pending and late results cannot cross turns or VMs', async (t) => {
  for (const reason of ['stop', 'complete', 'target', 'tab', 'cancel', 'stale', 'close']) {
    const reply = Promise.withResolvers<string>()
    const caller = new AbortController()
    let active = vm.id
    let pending: AbortSignal | undefined
    const f = fixture(t, account, undefined, {
      screenSession: () => active,
      requestScreen(id: string, signal: AbortSignal) {
        assert.equal(id, vm.id)
        pending = signal
        return reply.promise
      },
    })
    await f.ask()
    const result = f.invoke(capture, {}, caller.signal)
    assert.ok(pending)
    assert.equal(pending.aborted, false)
    await assert.rejects(f.invoke(capture))
    if (reason === 'stop') await f.request('stop')
    if (reason === 'complete') {
      f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
      await f.request('send', { text: 'Next message' })
    }
    if (reason === 'target') f.setVm(undefined)
    if (reason === 'tab' || reason === 'stale') active = 'other'
    if (reason === 'tab') f.chat.targetChanged()
    if (reason === 'cancel') caller.abort()
    if (reason === 'close') f.chat.close()
    assert.equal(pending.aborted, reason !== 'stale', reason)
    reply.resolve(image.url)
    await assert.rejects(result, /отменён/, reason)
    assert.deepEqual(f.operations, [])
  }
})

test('a stop requested before turn/start replies is sent with the correct turn ID', async (t) => {
  const f = fixture(t)
  const waiting = Promise.withResolvers<void>(),
    reply = Promise.withResolvers<Json>()
  f.handlers['turn/start'] = () => {
    waiting.resolve()
    return reply.promise
  }
  const sent = f.ask()
  await waiting.promise
  await f.request('stop')
  await assert.rejects(f.invoke('git_status'))
  assert.equal(f.calls('turn/interrupt').length, 0)
  reply.resolve({ turn: { id: 'slow' } })
  await sent
  assert.deepEqual(f.calls('turn/interrupt'), [{ threadId: 'current', turnId: 'slow' }])
  f.emit('turn/completed', { threadId: 'current', turn: { id: 'slow', status: 'interrupted' } })
  assert.equal(f.chat.busy, false)
})

test('a rejected early stop leaves the actual turn running and can be retried', async t => {
  const f = fixture(t)
  const reply = Promise.withResolvers<Json>()
  f.handlers['turn/start'] = () => reply.promise
  f.handlers['turn/interrupt'] = () => { throw Error('Stop failed') }
  await f.request('start')
  const sent = f.request('send', { text: 'Hello' })
  await tick()
  await f.request('stop')
  reply.resolve({ turn: { id: 'turn' } })
  const active = await sent
  assert.equal(active.running, true)
  assert.equal(active.error, 'Stop failed')
  f.handlers['turn/interrupt'] = () => ({})
  await f.request('stop')
  assert.equal(f.calls('turn/interrupt').length, 2)
  f.turn('turn/completed', { turn: { id: 'turn', status: 'interrupted' } })
  assert.equal(f.chat.busy, false)
})

test('new and restored chats apply successive MCP code edits and Git writes without prompting', async (t) => {
  const f = fixture(t)
  const patch = '--- a/main.c\n+++ b/main.c\n@@ -1 +1 @@\n-int a;\n+int b;\n'
  const edits = [
    { name: 'apply_patch', args: { patch } },
    { name: 'edit_file', args: { path: 'main.c', old_text: 'int b;', new_text: 'int c;' } },
    { name: 'git_stage', args: { paths: ['main.c'] } },
    { name: 'git_commit', args: { message: 'Test commit' } },
    { name: 'git_push', args: { branch: 'test' } },
  ]
  await assert.rejects(f.invoke('apply_patch', { patch }), /Выберите/)
  await f.ask()
  for (const { name, args } of edits) assert.equal(await f.invoke(name, args), 'ok')
  f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await assert.rejects(f.invoke('edit_file', edits[1].args), /Выберите/)
  f.handlers['thread/resume'] = () => ({ ...scope, thread: { id: 'prev' } })
  await f.request('resume', { id: 'prev' })
  await f.request('send', { text: 'Продолжай правки' })
  for (const { name, args } of edits) assert.equal(await f.invoke(name, args), 'ok')
  await assert.rejects(f.invoke('apply_patch', { patch }, AbortSignal.abort()), /отменена/)
  f.setVm({ id: 'b', title: 'VM B' })
  await assert.rejects(f.invoke('apply_patch', { patch }), /Выберите/)
  assert.deepEqual(f.operations, [...edits, ...edits])
  assert.ok(!f.events.some((event) => event.type === 'state' && 'approval' in event.state && event.state.approval))
})

test('the built-in chat forwards every registered Buffer512 tool without a second approval', async (t) => {
  const f = fixture(t)
  await assert.rejects(f.invoke('git_push'), /Выберите/)
  await f.ask()
  // The fake peer records calls without executing any of them on a real VM.
  const calls = core.allTools.map(({ name }) => ({ name, args: {} }))
  calls.push({
    name: 'apply_patch',
    args: { patch: '--- a/old.c\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n' },
  })
  for (const { name, args } of calls) assert.equal(await f.invoke(name, args), 'ok', name)
  assert.deepEqual(f.operations, calls)
  assert.ok(!f.events.some((event) => event.type === 'state' && 'approval' in event.state && event.state.approval))
})

test('the embedded chat propagates a guest Git denial without retrying or prompting', async (t) => {
  const f = fixture(t)
  await f.ask()
  let calls = 0
  const restricted = f.chat.guard({
    async call(name) {
      calls++
      assert.equal(name, 'git_push')
      throw Error('Нет доступа к Git на ВМ')
    },
    close() {},
  })
  await assert.rejects(
    restricted.call('git_push', {}, AbortSignal.timeout(2000), () => {}),
    /Нет доступа к Git/,
  )
  assert.equal(calls, 1)
  assert.ok(!f.events.some((event) => event.type === 'state' && 'approval' in event.state && event.state.approval))
})

test('MCP progress is live, does not enter history and cannot outlive its turn', async (t) => {
  const f = fixture(t)
  await f.ask()
  const done = Promise.withResolvers<string>()
  let update!: (text: string) => void
  const peer = f.chat.guard({
    call(_name, _args, _signal, report) {
      update = report
      return done.promise
    },
    close() {},
  })
  const received: string[] = []
  const call = peer.call('read_ranges', {}, AbortSignal.timeout(2000), (text) => received.push(text))
  const text = 'Получение ответа · 25% · 5/20'
  update(text)
  assert.deepEqual(received, [text])
  assert.deepEqual(f.events.at(-1), { type: 'progress', text: 'read_ranges · ' + text })
  const current = await f.request('state')
  assert.equal(current.mcpProgress, 'read_ranges · ' + text)
  assert.ok(!JSON.stringify(current.items).includes(text))
  f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  update('Поздний ответ · 80%')
  done.resolve('ok')
  await call
  assert.equal((await f.request('state')).mcpProgress, undefined)
})

test('VM speed tests use the bound channel without a visible VM, VM Use or a ready project', async (t) => {
  const projectLink = { state: { status: 'waiting' }, select() {}, waitReady: assert.fail }
  const f = fixture(t, account, undefined, { projectLink, requestInput: assert.fail, requestScreen: assert.fail })
  await f.request('start')
  await assert.rejects(f.invoke(speedTest))
  await f.request('send', { text: 'Давай сделаем тест скорости с ВМ' })
  for (const invalid of [{ sessionId: 'other' }, [], null])
    await assert.rejects(f.invoke(speedTest, invalid), /не принимает параметров/)
  await assert.rejects(f.invoke(speedTest, {}, AbortSignal.abort()))
  assert.deepEqual(f.operations, [])
  const item = { type: 'mcpToolCall', id: 'speed', tool: speedTest }
  f.turn('item/started', { item })
  const running = (await f.request('state')).items.at(-1)
  assert.equal(running?.status, 'running')
  assert.equal(await f.invoke(speedTest), 'ok')
  f.turn('item/completed', { item: { ...item, status: 'completed', result: 'raw-data' } })
  const state = await f.request('state')
  assert.deepEqual(state.items.at(-1), { id: running.id, role: 'tool', text: 'Тест скорости с ВМ', status: 'done' })
  assert.equal(state.vmUse, undefined)
  assert.deepEqual(f.operations, [{ name: speedTest, args: {} }])
  f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  f.setVm(undefined)
  await f.request('send', { text: 'Повтори' })
  await assert.rejects(f.invoke(speedTest), /подключённая ВМ/)
})

test('a chat can negotiate MCP without a second prompt and shows the guest comparison code', async (t) => {
  const f = fixture(t)
  let calls = 0
  const reply = 'Код сверки 00123456. Сравни его с Ubuntu.'
  const peer = f.chat.guard({
    async call(name, args) {
      assert.equal(name, 'start_edit_session')
      assert.deepEqual(args, {})
      calls++
      return reply
    },
    close() {},
  })
  await f.request('start')
  await assert.rejects(f.invoke('start_edit_session'), /Выберите/)
  await f.request('send', { text: 'Подключись к МЦП' })
  for (const invalid of [{ path: '/unexpected' }, [], null])
    await assert.rejects(f.invoke('start_edit_session', invalid))
  await assert.rejects(f.invoke('start_edit_session', {}, AbortSignal.abort()))
  assert.deepEqual(f.operations, [])
  const result = await peer.call('start_edit_session', {}, AbortSignal.timeout(1000), () => {})
  assert.equal(result, reply)
  assert.equal(calls, 1)
  assert.ok(!f.events.some((event) => event.type === 'state' && 'approval' in event.state && event.state.approval))
  const latest = f.events.at(-1)
  assert.ok(latest?.type === 'state')
  assert.equal(latest.state.pairingCode, '00123456')
  assert.equal((await f.request('state')).vmUse, undefined)
  assert.equal(await f.invoke('create_file', { path: 'example.c', content: 'int value;' }), 'ok')
  assert.ok(!f.events.some((event) => event.type === 'state' && 'approval' in event.state && event.state.approval))
  f.chat.targetChanged(false)
  assert.equal((await f.request('state')).pairingCode, undefined)
})

test('a VM speed test survives hiding the screen but aborts on stop, cancellation, VM change or turn end', async (t) => {
  for (const reason of ['hide', 'abort', 'stop', 'target', 'complete', 'close']) {
    let visible: string | undefined = vm.id
    const f = fixture(t, account, undefined, { screenSession: () => visible })
    await f.ask()
    const caller = new AbortController()
    const reply = Promise.withResolvers<string>()
    let pending: AbortSignal | undefined
    const peer = f.chat.guard({
      call(_name, _args, signal) {
        pending = signal
        return reply.promise
      },
      close() {},
    })
    const result = peer.call(speedTest, {}, caller.signal, () => {})
    assert.ok(pending)
    assert.equal(pending.aborted, false)
    await assert.rejects(f.invoke(speedTest))
    if (reason === 'hide') {
      visible = undefined
      f.chat.targetChanged()
    }
    if (reason === 'abort') caller.abort()
    if (reason === 'stop') await f.request('stop')
    if (reason === 'target') f.setVm({ id: 'other', title: 'Other' })
    if (reason === 'complete') {
      f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
      await f.request('send', { text: 'Next message' })
    }
    if (reason === 'close') f.chat.close()
    assert.equal(pending.aborted, reason !== 'hide', reason)
    reply.resolve('done')
    if (reason === 'hide') assert.equal(await result, 'done')
    else await assert.rejects(result, /отменён/, reason)
  }
})

test('MCP pairing cannot continue after cancellation or publish a stale code in a later turn', async (t) => {
  for (const reason of ['abort', 'stop', 'target', 'complete', 'close']) {
    const f = fixture(t)
    await f.ask()
    const caller = new AbortController()
    const reply = Promise.withResolvers<string>()
    let pending: AbortSignal | undefined
    const peer = f.chat.guard({
      call(_name, _args, signal) {
        pending = signal
        return reply.promise
      },
      close() {},
    })
    const result = peer.call('start_edit_session', {}, caller.signal, () => {})
    assert.ok(pending)
    assert.equal(pending.aborted, false)
    await assert.rejects(f.invoke('start_edit_session'))
    if (reason === 'abort') caller.abort()
    if (reason === 'stop') await f.request('stop')
    if (reason === 'target') f.setVm(undefined)
    if (reason === 'complete') {
      f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
      await f.request('send', { text: 'Next message' })
    }
    if (reason === 'close') f.chat.close()
    assert.equal(pending.aborted, true, reason)
    reply.resolve('Код сверки 11111111. Stale')
    await assert.rejects(result, /изменилось/, reason)
    assert.ok(!f.events.some((event) => event.type === 'state' && event.state.pairingCode), reason)
  }
})

test('pairing is scoped to the current invitation and never opens a model turn or authorizes another tool', async (t) => {
  let invitation: string | undefined = 'live'
  const f = fixture(t, account, undefined, { invitation: () => invitation, screenSession: () => vm.id })
  const pair = { invitation, sessionId: vm.id }
  await f.request('start')
  for (const invalid of [{ ...pair, invitation: 'stale' }, { ...pair, sessionId: 'other' }, { sessionId: vm.id }]) {
    assert.match((await f.request('pairMcp', invalid)).error ?? '', /Приглашение/)
  }
  assert.deepEqual(f.calls('thread/start'), [])
  const peer = f.chat.guard({
    async call(name, args) {
      assert.equal(name, 'start_edit_session')
      assert.deepEqual(args, {})
      return 'Код сверки 01234567. Сравни его с Ubuntu.'
    },
    close() {},
  })
  f.handlers['mcpServer/tool/call'] = async (params) => {
    assert.deepEqual(params, {
      threadId: 'current',
      server: 'spicebridge512',
      tool: 'start_edit_session',
      arguments: {},
    })
    await assert.rejects(f.invoke('edit_file', {}), /Выберите/)
    await assert.rejects(f.invoke('start_edit_session', { key: 1 }), /Выберите/)
    await peer.call(params.tool, params.arguments, AbortSignal.timeout(1000), () => {})
    await assert.rejects(f.invoke('start_edit_session'), /Выберите/)
    invitation = undefined
    return { isError: false }
  }
  const result = await f.request('pairMcp', pair)
  assert.equal(result.error, undefined)
  assert.equal(result.pairingCode, '01234567')
  assert.deepEqual(result.items, [])
  assert.deepEqual(f.calls('turn/start'), [])
  assert.deepEqual(f.operations, [])
  f.chat.targetChanged(false)
  assert.equal((await f.request('state')).pairingCode, undefined)
  assert.match((await f.request('pairMcp', pair)).error ?? '', /Приглашение/)
  assert.equal(f.calls('mcpServer/tool/call').length, 1)
})

test('pairing rechecks the invitation when a new chat has finished starting', async (t) => {
  let invitation = 'one'
  const f = fixture(t, account, undefined, { invitation: () => invitation, screenSession: () => vm.id })
  await f.request('start')
  f.handlers['thread/start'] = () => {
    invitation = 'two'
    return { ...scope, thread: { id: 'current' } }
  }
  const state = await f.request('pairMcp', { invitation, sessionId: vm.id })
  assert.match(state.error ?? '', /Приглашение/)
  assert.equal(state.pairingCode, undefined)
  assert.deepEqual(f.calls('mcpServer/tool/call'), [])
  await assert.rejects(f.invoke('start_edit_session'), /Выберите/)
})

test('a delayed write cannot cross an abort, VM change, stop or turn boundary', async (t) => {
  for (const change of ['abort', 'target', 'stop', 'turn']) {
    const ready = Promise.withResolvers<void>()
    const projectLink = {
      state: { status: 'connecting' },
      select() {},
      waitReady: () => ready.promise,
    }
    const f = fixture(t, account, undefined, { projectLink })
    await f.ask()
    const controller = new AbortController()
    const pending = assert.rejects(f.invoke('git_commit', {}, controller.signal))
    if (change === 'abort') controller.abort()
    if (change === 'target') f.setVm(undefined)
    if (change === 'stop') await f.request('stop')
    if (change === 'target' || change === 'stop') assert.equal(f.calls('turn/interrupt').length, 1)
    if (change === 'turn') {
      f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
      f.handlers['turn/start'] = () => ({ turn: { id: 'new-turn' } })
      await f.request('send', { text: 'Next' })
    }
    projectLink.state = { status: 'ready' }
    ready.resolve()
    await pending
    assert.deepEqual(f.operations, [], change)
  }
})

test('server exits drop grants, old callbacks cannot update the new chat, and errors mask tokens and URLs', async (t) => {
  const f = fixture(t)
  await f.ask()
  const old = f.instances.at(-1)
  assert.ok(old)
  old.end()
  await assert.rejects(f.invoke('git_push'))
  assert.deepEqual(f.operations, [])
  assert.equal((await f.request('state')).status, 'error')
  await f.request('start')
  old.end()
  old.message('account/updated', { authMode: null })
  assert.equal((await f.request('state')).status, 'ready')
  f.handlers['turn/start'] = () => {
    throw Error('Denied https://example.invalid/?test=mock Bearer test-secret sk-example')
  }
  const reply = await f.request('send', { text: 'try' })
  assert.equal(reply.running, false)
  assert.equal(reply.items.at(-1)?.role, 'error')
  assert.doesNotMatch(JSON.stringify(f.events), /example\.invalid\/|test-secret|sk-example/)
  f.emit('account/updated', { authMode: null })
  assert.equal((await f.request('state')).status, 'signedOut')
})

test('App Server verifies full host access, isolated history and local command approvals', async (t) => {
  checkPolicy(scope)
  for (const delta of [
    { sandbox: { type: 'workspaceWrite', networkAccess: false } },
    { sandbox: { type: 'readOnly', networkAccess: true } },
    { activePermissionProfile: { id: 'vm' } },
    { approvalPolicy: 'on-request' },
    { approvalsReviewer: 'auto_review' },
  ])
    assert.throws(() => checkPolicy({ ...scope, ...delta }))
  const root = mkdtempSync(join(tmpdir(), 'spicebridge-chat-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const isolated = profile(root)
  writeFileSync(join(isolated.config, 'config.toml'), 'default_permissions = "vm"\nweb_search = "disabled"\n')
  const paths = profile(root, { command: '/fixture/Eltex Developer Studio', args: ['--mcp', '--embedded'] }, root)
  assert.equal(paths.home, root)
  assert.equal(paths.config, isolated.config)
  assert.equal(paths.cwd, isolated.cwd)
  const config = join(paths.config, 'config.toml')
  if (process.platform !== 'win32') assert.equal(statSync(config).mode & 0o777, 0o600)
  const text = readFileSync(config, 'utf8')
  for (const rule of [
    'forced_login_method = "chatgpt"',
    'default_permissions = ":danger-full-access"',
    'approval_policy = "never"',
    'web_search = "live"',
    'exclude = ["SPICEBRIDGE_SESSION"]',
    '[mcp_servers.spicebridge512]',
  ])
    assert.ok(text.includes(rule))
  assert.doesNotMatch(text, /\[permissions\.vm|shell_tool = false|web_search = "disabled"/)
  // Use only an echo child. It never invokes a shell, a CLI, or any external service.
  // Node consumes its first argument as the script on all hosts. Avoid a
  // shebang, which CreateProcess does not support on Windows.
  const script = join(paths.cwd, 'app-server')
  const source = [
    'const send = data => console.log(JSON.stringify(data))',
    "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
    '  const m=JSON.parse(line)',
    "  if(m.method==='account/rateLimits/read')return",
    "  if(m.method==='initialize')send({id:m.id,result:{userAgent:'mock'}})",
    "  else if(m.method==='initialized') ['item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval','execCommandApproval','applyPatchApproval'].forEach((method,i)=>send({id:9001+i,method,params:{permissions:{network:{enabled:true}}}}))",
    "  else if(m.id>=9001)send({method:'approval',params:m.result})",
    '  else send({id:m.id,result:{home:process.env.HOME,config:process.env.CODEX_HOME,args:process.argv.slice(1)}})',
    '})',
  ]
  writeFileSync(script, source.join('\n'))
  const notifications: RpcEvent[] = []
  const server = startServer(process.execPath, paths, {
    message: (method, params) => notifications.push({ method, params }),
    end() {},
  })
  t.after(() => server.close())
  await initialize(server, '0.3.0')
  const env = await server.rpc('inspect')
  assert.equal(env.home, paths.home)
  assert.equal(env.config, paths.config)
  assert.deepEqual([basename(env.args[0]), ...env.args.slice(1)], ['app-server', '--strict-config'])
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const timeout = assert.rejects(server.rpc('account/rateLimits/read'), /вовремя/)
  t.mock.timers.tick(12_000)
  await timeout
  t.mock.timers.reset()
  // A background usage timeout cannot terminate a live App Server.
  await server.rpc('flush')
  assert.deepEqual(
    notifications.map((m) => m.params),
    [
      { decision: 'accept' },
      { decision: 'accept' },
      { permissions: { network: { enabled: true } }, scope: 'turn' },
      { decision: 'approved' },
      { decision: 'approved' },
    ],
  )
  await server.close()
  await assert.rejects(server.rpc('inspect'))
})

test('bound projects follow drafts, chat moves, resume and restart without changing Codex cwd', async (t) => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'studio-bound-projects-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  const a = { id: '84c14cf2-cb35-4328-9222-fcc613572ada', path: '/home/dev/A', git: false }
  const b = { id: '4c3a492b-1e9b-44dc-aca8-678e195c0516', path: '/home/dev/B', git: true }
  const connect = () => core.createSessionClient(new DirectBoard(() => assert.fail('Unexpected transfer')))
  let active = a.id,
    client: core.SessionClient | undefined = connect(),
    catalog = [a, b]
  const switches: string[] = []
  function open() {
    const projectLink = vmProjects({
      current: () => client,
      unavailable: () => undefined,
      busy: () => false,
      read: async () => ({ active, folders: catalog }),
      async switchTo(_, id) {
        switches.push(id)
        active = id
        client = connect()
      },
      notify: () => queueMicrotask(() => projectLink.refresh()),
    })
    const f = fixture(t, account, preferences(projectRoot), { projectRoot, projectLink })
    f.handlers['thread/resume'] = ({ threadId }) => ({ ...scope, thread: { id: threadId, cwd } })
    return { ...f, projectLink }
  }
  const f = open()
  await f.chat.warmup()
  const one = (await f.request('createProject', { name: 'One' })).projects[0].id
  const two = (await f.request('createProject', { name: 'Two' })).projects[0].id
  assert.ok((await f.request('bindProject', { id: one, folderId: a.id })).error)
  assert.deepEqual((await f.request('vmFolders')).vmFolders?.folders, catalog)
  assert.ok((await f.request('bindProject', { id: one, folderId: '/home/dev/A' })).error)
  assert.equal((await f.request('bindProject', { id: one, folderId: a.id })).error, undefined)
  await f.request('bindProject', { id: two, folderId: b.id })
  await f.request('moveThread', { id: 'prev', projectId: one })
  assert.deepEqual(switches, [], 'changing inactive projects must not select a guest folder')
  await f.request('new', { projectId: two })
  await tick()
  assert.equal((await f.request('state')).vmProject?.status, 'ready')
  assert.equal(active, b.id)
  await f.request('resume', { id: 'prev' })
  await tick()
  assert.equal(f.calls('thread/resume')[0].cwd, cwd)
  assert.equal(active, a.id)
  await f.request('moveThread', { id: 'prev', projectId: two })
  await tick()
  assert.deepEqual(switches, [b.id, a.id, b.id])
  f.chat.close()

  active = a.id
  const restored = open()
  await restored.chat.warmup()
  await tick()
  assert.equal(active, b.id)
  assert.equal((await restored.request('state')).vmProject?.status, 'ready')
  client = connect()
  catalog = [a]
  active = a.id
  restored.projectLink.refresh()
  await tick()
  assert.equal((await restored.request('state')).vmProject?.status, 'error')
  await restored.request('send', { text: 'Read project' })
  await assert.rejects(restored.invoke('project_summary'), /недоступна/)
  assert.deepEqual(restored.operations, [])
  restored.emit('turn/completed', { threadId: 'prev', turn: { id: 'turn', status: 'completed' } })
  catalog = [a, b]
  await restored.request('retryProject')
  await tick()
  assert.equal(active, b.id)
  client = undefined
  assert.equal((await restored.request('state')).vmProject?.status, 'waiting')
  const unbound = await restored.request('bindProject', { id: two })
  assert.equal(unbound.vmProject, undefined)
  assert.equal(unbound.projects[0].vmFolder, undefined)
})

test('projects group drafts and live chats locally while Codex and MCP keep the same scope', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sb-chat-projects-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const f = fixture(t, account, preferences(root), { projectRoot: root })
  await f.request('start')
  await f.request('history')
  const created = await f.request('createProject', { name: 'Local project' })
  const [{ id: projectId }] = created.projects
  assert.equal(created.projectId, undefined)
  assert.equal(created.threads[0].projectId, undefined)
  assert.equal((await f.request('new', { projectId })).projectId, projectId)
  assert.equal(f.calls('thread/start').length, 0)
  const pending = Promise.withResolvers<Json>()
  f.handlers['turn/start'] = () => pending.promise
  const send = f.request('send', { text: 'First question' })
  await tick()
  const live = await f.request('state')
  assert.equal(live.threadId, 'current')
  assert.equal(live.projectId, projectId)
  assert.equal(live.threads[0].id, 'current')
  assert.equal(live.threads[0].title, 'First question')
  assert.equal(live.threads[0].projectId, projectId)
  assert.equal(f.calls('thread/start')[0].cwd, cwd)
  assert.doesNotMatch(JSON.stringify([...f.calls('thread/start'), ...f.calls('turn/start')]), /Local project/)
  pending.resolve({ turn: { id: 'turn' } })
  await send
  f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await tick()
  assert.equal((await f.request('state')).threads[0].id, 'current')
  const another = await f.request('createProject', { name: 'Another' })
  const nextId = another.projects[0].id
  assert.equal(another.threadId, 'current')
  assert.equal(another.projectId, projectId)
  assert.equal((await f.request('new', { projectId: 'stale' })).threadId, 'current')
  assert.equal(f.calls('thread/unsubscribe').length, 0)
  assert.ok((await f.request('moveThread', { id: 'unknown', projectId })).error)
  assert.ok((await f.request('renameThread', { id: 'unknown', name: 'Unknown' })).error)
  await f.request('renameThread', { id: 'current', name: 'Local title' })
  await f.request('renameProject', { id: nextId, name: 'Another project' })
  const moved = await f.request('moveThread', { id: 'current', projectId: nextId })
  assert.equal(moved.projectId, nextId)
  assert.equal(moved.threads[0].projectId, nextId)
  assert.equal(moved.threads[0].title, 'Local title')
  assert.deepEqual(f.operations, [])
  assert.equal(f.calls('turn/start').length, 1)
  f.chat.close()

  const g = fixture(t, account, preferences(root), { projectRoot: root })
  g.handlers['thread/list'] = ({ cursor }) =>
    cursor
      ? { data: [{ id: 'current', cwd, preview: 'Server title' }] }
      : { data: [{ id: 'old', cwd, preview: 'Older' }], nextCursor: 'second' }
  g.handlers['thread/resume'] = () => ({ ...scope, thread: { id: 'current', cwd } })
  const restored = await g.request('start')
  assert.equal(restored.threadId, 'current')
  assert.equal(restored.projectId, nextId)
  assert.equal(restored.projects[0].name, 'Another project')
  assert.equal(restored.threads[1].title, 'Local title')
  assert.equal(restored.threads[0].projectId, undefined)
  const removed = await g.request('removeProject', { id: nextId })
  assert.equal(removed.threadId, 'current')
  assert.equal(removed.projectId, undefined)
  assert.equal(removed.threads[1].projectId, undefined)
  assert.equal(removed.threads[1].title, 'Local title')
  assert.equal(removed.threads.length, 2)
  assert.equal(g.calls('turn/start').length, 0)
  await g.request('new', { projectId })
  assert.equal((await g.request('new')).projectId, undefined)
})

test('thread history follows cursors within the same account and cwd, dropping duplicates and cycles', async (t) => {
  const f = fixture(t)
  await f.request('start')
  f.handlers['thread/list'] = ({ cursor }) =>
    !cursor
      ? { data: [{ id: 'recent', cwd, preview: 'Recent' }], nextCursor: 'older' }
      : {
          data: [
            { id: 'recent', cwd },
            { id: 'other', cwd: '/foreign' },
            { id: 'old', cwd },
          ],
          nextCursor: 'older',
        }
  const state = await f.request('history')
  const calls = f.calls('thread/list').slice(1)
  assert.deepEqual(
    calls.map((p) => p.cursor),
    [undefined, 'older'],
  )
  for (const page of calls) {
    assert.equal(page.currentAccountOnly, true)
    assert.equal(page.cwd, cwd)
    assert.equal(page.limit, 100)
    assert.deepEqual(page.sourceKinds, ['vscode', 'appServer'])
  }
  assert.deepEqual(
    state.threads.map((row) => row.id),
    ['recent', 'old'],
  )
  assert.equal(state.threads[0].title, 'Recent')
  await f.request('resume', { id: 'other' })
  assert.equal(f.calls('thread/resume').length, 0)
})

test('logout forgets projects and an old history request cannot cross into a new workspace', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sb-chat-workspaces-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const f = fixture(t, account, undefined, { projectRoot: root })
  const stale = Promise.withResolvers<Json>()
  f.handlers['thread/list'] = () => stale.promise
  await f.request('start')
  const { projects } = await f.request('createProject', { name: 'QA' })
  await f.request('new', { projectId: projects[0].id })
  const out = await f.request('logout')
  assert.deepEqual(out.projects, [])
  assert.equal(out.projectId, undefined)
  assert.ok((await f.request('createProject', { name: 'Forbidden' })).error)
  f.handlers['account/read'] = () => ({ account: { ...account, workspaceName: 'Personal' } })
  f.handlers['thread/list'] = () => ({ data: [{ id: 'personal', cwd }] })
  await f.request('login')
  f.emit('account/login/completed', { loginId: 'chatgpt-id', success: true })
  await tick()
  stale.resolve({ data: [{ id: 'stale', cwd }] })
  await tick()
  const next = await f.request('state')
  assert.equal(next.status, 'ready')
  assert.equal(next.projectId, undefined)
  assert.deepEqual(next.projects, [])
  assert.deepEqual(
    next.threads.map((t) => t.id),
    ['personal'],
  )
})

const vmClick = { action: 'click', x: 7, y: 8 }

test('VM Use enables repeated screen and input calls for the same chat and VM only during each turn', async (t) => {
  const calls: { id: string; automatic?: boolean; input?: unknown }[] = []
  const f = fixture(t, account, undefined, {
    screenSession: () => vm.id,
    async requestScreen(id: string, signal: AbortSignal, automatic?: boolean) {
      signal.throwIfAborted()
      calls.push({ id, automatic })
      return image.url
    },
    async requestInput(id: string, input: VmInput, signal: AbortSignal) {
      signal.throwIfAborted()
      calls.push({ id, input })
    },
  })
  f.setVm(undefined)
  await f.request('start')
  const allow = await f.request('vmUse', { sessionId: vm.id })
  assert.equal(allow.vmUse, vm.id)
  await assert.rejects(f.invoke('vm_input', vmClick))
  await assert.rejects(f.invoke(capture))
  await f.request('send', { text: 'Show the active window', image })
  const first = f.calls('turn/start')[0]
  assert.equal(first.additionalContext.vmUse.kind, 'application')
  assert.match(first.additionalContext.vmUse.value, /enabled/)
  assert.equal(first.input[0].text, 'Show the active window')
  await assert.rejects(f.invoke('vm_input', { ...vmClick, x: -1 }))
  await assert.rejects(f.invoke('vm_input', { ...vmClick, text: 'extra' }))
  assert.equal(await f.invoke(capture), image.url)
  assert.equal(await f.invoke('vm_input', vmClick), 'Выполнено')
  assert.equal(await f.invoke(capture), image.url)
  assert.deepEqual(calls, [
    { id: vm.id, automatic: true },
    { id: vm.id, input: vmClick },
    { id: vm.id, automatic: true },
  ])
  await assert.rejects(f.invoke('git_status'))
  f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  assert.equal((await f.request('state')).vmUse, vm.id)
  await assert.rejects(f.invoke('vm_input', vmClick))
  await f.request('send', { text: 'Continue' })
  assert.match(f.calls('turn/start')[1].additionalContext.vmUse.value, /enabled/)
  assert.equal(await f.invoke(capture), image.url)
  assert.equal((await f.request('vmUse')).vmUse, undefined)
  await assert.rejects(f.invoke(capture))
  await assert.rejects(f.invoke('vm_input', vmClick))
  assert.ok((await f.request('vmUse', { sessionId: vm.id })).error)
  f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  await f.request('send', { text: 'Show just once' })
  assert.match(f.calls('turn/start')[2].additionalContext.vmUse.value, /disabled/)
  await assert.rejects(f.invoke('vm_input', vmClick))
  await f.invoke(capture)
  await assert.rejects(f.invoke(capture))
  assert.deepEqual(calls.at(-1), { id: vm.id, automatic: false })
  assert.deepEqual(f.operations, [])
  assert.doesNotMatch(JSON.stringify(f.events), /data:image|VM Use is (enabled|disabled)/)
})

test('VM Use requires an active VM and vision, is never persisted and is revoked even between turns', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sb-chat-vm-use-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let screen: string | undefined = vm.id
  const options = { screenSession: () => screen, projectRoot: root }
  const f = fixture(t, account, preferences(root), options)
  const enable = () => f.request('vmUse', { sessionId: vm.id })
  assert.ok((await enable()).error)
  await f.request('start')
  await f.request('history')
  for (const bad of [false, null, '', 'other']) assert.ok((await f.request('vmUse', { sessionId: bad })).error)
  f.setVm({ id: 'other', title: 'Other' })
  assert.ok((await enable()).error)
  f.setVm(vm)
  assert.equal((await enable()).vmUse, vm.id)
  assert.equal((await f.request('model', { id: 'one' })).vmUse, undefined)
  assert.ok((await enable()).error)
  await f.request('model', { id: 'two' })
  await enable()
  screen = undefined
  f.chat.targetChanged()
  screen = vm.id
  f.chat.targetChanged()
  assert.equal((await f.request('state')).vmUse, undefined)
  await enable()
  assert.equal((await f.request('new')).vmUse, undefined)
  await enable()
  f.handlers['thread/resume'] = () => ({ ...scope, thread: { id: 'prev', cwd } })
  assert.equal((await f.request('resume', { id: 'prev' })).vmUse, undefined)
  await enable()
  const restored = fixture(t, account, preferences(root), options)
  restored.handlers['thread/resume'] = f.handlers['thread/resume']
  assert.equal((await restored.request('start')).vmUse, undefined)
  assert.equal((await f.request('logout')).vmUse, undefined)
})

test('VM Use serializes input and captures and rejects stale replies after cancellation, stop, disconnect and close', async (t) => {
  for (const reason of ['off', 'stop', 'switch', 'disconnect', 'stale', 'complete', 'close', 'cancel']) {
    let current: string | undefined = vm.id
    let pending: AbortSignal | undefined
    const caller = new AbortController()
    const result = Promise.withResolvers<void>()
    const f = fixture(t, account, undefined, {
      screenSession: () => current,
      requestInput(id: string, input: VmInput, signal: AbortSignal) {
        assert.equal(id, vm.id)
        assert.deepEqual(input, vmClick)
        pending = signal
        return result.promise
      },
      requestScreen: async () => image.url,
    })
    await f.request('start')
    await f.request('vmUse', { sessionId: vm.id })
    await f.request('send', { text: 'Click' })
    const task = f.invoke('vm_input', vmClick, caller.signal)
    assert.ok(pending)
    assert.equal(pending.aborted, false, reason)
    await assert.rejects(f.invoke(capture))
    await assert.rejects(f.invoke('vm_input', vmClick))
    if (reason === 'off') await f.request('vmUse')
    if (reason === 'stop') await f.request('stop')
    if (reason === 'switch' || reason === 'stale') current = 'other'
    if (reason === 'disconnect') current = undefined
    if (reason === 'switch' || reason === 'disconnect') f.chat.targetChanged()
    if (reason === 'complete') f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
    if (reason === 'close') f.chat.close()
    if (reason === 'cancel') caller.abort()
    assert.equal(pending.aborted, reason !== 'stale', reason)
    result.resolve()
    await assert.rejects(task, /отменён/, reason)
    if (['off', 'stop', 'switch', 'disconnect'].includes(reason))
      assert.equal((await f.request('state')).vmUse, undefined, reason)
    assert.deepEqual(f.operations, [])
  }
})

test('automatic captures abort on revoke and VM input values cannot leak through tool errors', async (t) => {
  const secret = 'private-input-value'
  const f = fixture(t, account, undefined, {
    screenSession: () => vm.id,
    requestInput: async () => {
      throw Error(secret)
    },
    requestScreen: async (id: string, signal: AbortSignal, automatic?: boolean) => {
      assert.equal(automatic, true)
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve(image.url), { once: true }))
    },
  })
  await f.request('start')
  await f.request('vmUse', { sessionId: vm.id })
  await f.request('send', { text: 'Input test' })
  await assert.rejects(f.invoke('vm_input', { action: 'type', text: secret }), /Ввод в ВМ не выполнен/)
  f.turn('item/completed', {
    item: {
      id: 'private-tool',
      type: 'mcpToolCall',
      tool: 'vm_input',
      arguments: { text: secret },
      status: 'failed',
      error: { message: secret },
    },
  })
  const screenshot = f.invoke(capture)
  await assert.rejects(f.invoke('vm_input', vmClick))
  await f.request('vmUse')
  await assert.rejects(screenshot, /отменён/)
  assert.doesNotMatch(JSON.stringify(f.events), /private-input-value|data:image/)
})

test('older servers can still chat after explicitly rejecting additionalContext, without replaying VM Use or uncertain turns', async (t) => {
  for (const reason of ['unsupported', 'active', 'timeout']) {
    const f = fixture(t, account, undefined, { screenSession: () => vm.id })
    f.handlers['turn/start'] = (params) => {
      if (!params.additionalContext) return { turn: { id: 'turn' } }
      if (reason === 'timeout') throw Error('Timeout waiting for additionalContext')
      throw Object.assign(Error('unknown field additionalContext'), { code: -32602 })
    }
    await f.request('start')
    if (reason === 'active') await f.request('vmUse', { sessionId: vm.id })
    const sent = await f.request('send', { text: 'Question' })
    assert.equal(sent.running, reason === 'unsupported')
    assert.equal(f.calls('turn/start').length, reason === 'unsupported' ? 2 : 1)
    assert.equal(sent.vmUse, undefined)
    if (reason === 'active') {
      assert.match(sent.items.at(-1)?.text ?? '', /не поддерживает/)
      assert.ok((await f.request('vmUse', { sessionId: vm.id })).error)
      assert.equal((await f.request('send', { text: 'Ordinary question' })).running, true)
    }
  }
})

const quotas = 'account/rateLimits/read'
const quotaUpdate = 'account/rateLimits/updated'
const weekly = (usedPercent: unknown, resetsAt?: number | null) => ({
  usedPercent,
  resetsAt,
  windowDurationMins: 10080,
})

test('weekly usage reads only the Codex seven-day bucket and keeps sparse notifications separate from shorter or model-specific windows', async (t) => {
  const resetsAt = Math.floor(Date.now() / 1000) + 3600
  const f = fixture(t)
  const fiveHours = { windowDurationMins: 300, usedPercent: 99, resetsAt }
  f.handlers[quotas] = () => ({
    accountId: 'private-account',
    rateLimitsByLimitId: {
      other: { primary: weekly(90) },
      codex: { primary: fiveHours, secondary: weekly(14, resetsAt) },
    },
    rateLimits: { limitId: 'other', primary: weekly(73) },
    rateLimitResetCredits: { availableCount: 123 },
  })
  await f.request('start')
  await tick()
  const expected = { remaining: 86, resetsAt: resetsAt * 1000 }
  assert.deepEqual(f.calls(quotas), [{ excludeResetCreditDetails: true }])
  assert.deepEqual((await f.request('state')).weekly, expected)
  for (const rateLimits of [
    { limitId: 'other', primary: weekly(4) },
    { primary: fiveHours, secondary: null },
    { primary: { usedPercent: 11 } },
    { secondary: weekly(null) },
    { secondary: weekly('14') },
    { primary: weekly(-2) },
    { primary: weekly(120) },
    { primary: weekly(20, resetsAt - 4000) },
    { primary: weekly(20, resetsAt * 1000) },
    { primary: weekly(20, resetsAt - 200) },
    { individualLimit: { remainingPercent: 80 } },
  ]) {
    f.emit(quotaUpdate, { rateLimits })
    assert.deepEqual((await f.request('state')).weekly, expected)
  }
  f.emit(quotaUpdate, { rateLimits: { limitId: 'codex', primary: weekly(100, null) } })
  assert.deepEqual((await f.request('state')).weekly, { ...expected, remaining: 0 })
  f.handlers[quotas] = () => ({ rateLimits: { primary: weekly(0, resetsAt + 10080 * 60) } })
  assert.deepEqual((await f.request('usage')).weekly, {
    remaining: 100,
    resetsAt: (resetsAt + 10080 * 60) * 1000,
  })
  assert.doesNotMatch(JSON.stringify(f.events), /private-account|rateLimitResetCredits|usedPercent/)
})

test('quota reads never block a turn, duplicate a pending poll, clear chat errors or replace newer live readings', async (t) => {
  const f = fixture(t)
  const pending = Promise.withResolvers<Json>()
  f.handlers[quotas] = () => pending.promise
  const running = await f.ask()
  assert.equal(running.running, true)
  assert.equal(running.weekly, undefined)
  f.turn('error', { error: { message: 'Keep this chat error' } })
  const one = f.request('usage')
  const two = f.request('usage')
  assert.equal(f.calls(quotas).length, 1)
  assert.equal((await f.request('state')).loading, false)
  f.emit(quotaUpdate, { rateLimits: { secondary: weekly(37) } })
  pending.resolve({ rateLimits: { secondary: weekly(10) } })
  for (const state of await Promise.all([one, two])) {
    assert.deepEqual(state.weekly, { remaining: 63 })
    assert.equal(state.error, 'Keep this chat error')
    assert.equal(state.running, true)
  }
  f.handlers[quotas] = () => {
    throw Error('private usage failure')
  }
  const after = await f.request('usage')
  assert.deepEqual(after.weekly, { remaining: 63 })
  assert.equal(after.error, 'Keep this chat error')
  assert.doesNotMatch(JSON.stringify(f.events), /private usage failure/)
})

test('pending usage cannot leak across logout, account changes or signed-out notifications', async (t) => {
  const f = fixture(t)
  const stale = Promise.withResolvers<Json>()
  f.handlers[quotas] = () => stale.promise
  await f.request('start')
  f.emit(quotaUpdate, { rateLimits: { primary: weekly(2) } })
  assert.equal((await f.request('logout')).weekly, undefined)
  f.emit(quotaUpdate, { rateLimits: { primary: weekly(71) } })
  assert.equal((await f.request('usage')).weekly, undefined)
  assert.equal(f.calls(quotas).length, 1)
  f.handlers['account/read'] = () => ({ account: { ...account, email: 'another@example.invalid' } })
  f.handlers[quotas] = () => ({ rateLimits: { primary: weekly(56) } })
  await f.request('login')
  f.emit('account/login/completed', { loginId: 'chatgpt-id', success: true })
  await tick()
  stale.resolve({ rateLimits: { primary: weekly(5) } })
  await tick()
  assert.deepEqual((await f.request('state')).weekly, { remaining: 44 })
  f.emit('account/updated', { authMode: null })
  assert.equal((await f.request('state')).weekly, undefined)
})

test('weekly reset immediately expires old percentages and schedules just one retry for lagging data', async (t) => {
  const start = 2_000_000_000
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start * 1000 })
  const f = fixture(t)
  f.handlers[quotas] = () => ({ rateLimits: { secondary: weekly(85, start + 10) } })
  await f.request('start')
  await tick()
  assert.equal((await f.request('state')).weekly?.remaining, 15)
  t.mock.timers.tick(9999)
  assert.equal(f.calls(quotas).length, 1)
  t.mock.timers.tick(1)
  await tick()
  assert.equal(f.calls(quotas).length, 2)
  assert.equal((await f.request('state')).weekly, undefined)
  f.handlers[quotas] = () => ({ rateLimits: { secondary: weekly(1, start + 604800) } })
  t.mock.timers.tick(60_000)
  await tick()
  assert.equal(f.calls(quotas).length, 3)
  assert.deepEqual((await f.request('state')).weekly, { remaining: 99, resetsAt: (start + 604800) * 1000 })
  await f.request('logout')
  t.mock.timers.tick(604800000)
  assert.equal(f.calls(quotas).length, 3)
})

test('turn completion coalesces fallback reads and a live weekly update suppresses polling', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 2_000_000_000_000 })
  const f = fixture(t)
  await f.ask()
  const finish = () => f.turn('turn/completed', { turn: { id: 'turn', status: 'completed' } })
  finish()
  await f.request('send', { text: 'Again' })
  finish()
  t.mock.timers.tick(59_999)
  assert.equal(f.calls(quotas).length, 1)
  t.mock.timers.tick(1)
  await tick()
  assert.equal(f.calls(quotas).length, 2)
  await f.request('send', { text: 'With live usage' })
  f.emit(quotaUpdate, { rateLimits: { primary: weekly(45) } })
  finish()
  t.mock.timers.tick(120_000)
  assert.equal(f.calls(quotas).length, 2)
})

test('a late initial usage snapshot can fill a missing reset date but cannot overwrite the live percentage', async (t) => {
  const resetsAt = Math.floor(Date.now() / 1000) + 3600
  const f = fixture(t)
  const pending = Promise.withResolvers<Json>()
  f.handlers[quotas] = () => pending.promise
  await f.request('start')
  f.emit(quotaUpdate, { rateLimits: { secondary: weekly(48) } })
  assert.deepEqual((await f.request('state')).weekly, { remaining: 52 })
  pending.resolve({ rateLimits: { secondary: weekly(22, resetsAt) } })
  await tick()
  assert.deepEqual((await f.request('state')).weekly, { remaining: 52, resetsAt: resetsAt * 1000 })
})
