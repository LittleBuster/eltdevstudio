import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { groups } from '../src/buffer-config.ts'
import { createChat, loginUrl } from '../src/codex/chat.ts'
import { preferences } from '../src/codex/preferences.ts'
import { checkPolicy, initialize, profile, startServer } from '../src/codex/server.ts'

const scope = {
  sandbox: { type: 'readOnly', networkAccess: false },
  activePermissionProfile: { id: 'vm' },
  approvalsReviewer: 'user',
}
const account = { type: 'chatgpt', email: 'qa@example.invalid', planType: 'plus', workspaceName: 'Sandbox' }
const vm = { id: 'a', title: 'Ubuntu · QA' }
const cwd = '/fixture/workspace'
const authUrl = 'https://auth.openai.com/oauth/authorize?state=mock-login'
const verificationUrl = 'https://auth.openai.com/codex/device'
const user = (text) => ({ id: 'u', type: 'userMessage', content: [{ type: 'text', text }] })
const image = {
  sessionId: vm.id,
  url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNgFdHdJ8LA8P//f6F9KQAcVQVKAExZ5QAAAABJRU5ErkJggg==',
}
const capture = 'capture_vm_screen'

// In-memory App Server and MCP peer. No external login, VM, clipboard or user profile.
function fixture(t, initial = account, settings, screens = {}) {
  let target = vm
  const calls = [],
    events = [],
    pages = [],
    operations = [],
    instances = []
  const handlers = {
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
  const request = (action, params = {}) => chat.request({ action, ...params })
  const emit = (method, params) => instances.at(-1).message(method, params)
  return {
    chat,
    request,
    emit,
    handlers,
    events,
    pages,
    operations,
    instances,
    calls: (method) => calls.filter((call) => call.method === method).map((call) => call.params),
    setVm(next) {
      target = next
      chat.targetChanged()
    },
    invoke: (name, args = {}, signal = AbortSignal.timeout(2000)) => peer.call(name, args, signal, () => {}),
    async ask() {
      await request('start')
      return request('send', { text: 'Hello' })
    },
    turn: (method, item) => emit(method, { threadId: 'current', turnId: 'turn', ...item }),
  }
}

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
  assert.equal(state.account.email, account.email)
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
  const reply = Promise.withResolvers()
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
    if (reason === 'wrong folder')
      f.handlers['thread/list'] = () => ({ data: [{ id: 'prev', cwd: '/other' }] })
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
    sandbox: { type: 'dangerFullAccess' },
  })
  const rejected = await f.request('resume', { id: 'prev' })
  assert.equal(rejected.threadId, undefined)
  assert.match(rejected.error, /Mac/)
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
  assert.equal(done.items.at(-1).status, 'stopped')
  assert.equal(done.items.at(-1).text, 'Привет')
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

test('only sent attachments can be read, with no VM or general access to Mac files', async (t) => {
  const f = fixture(t)
  f.setVm(undefined)
  await f.request('start')
  const log = Buffer.from('старт\n' + 'OK\n'.repeat(14000) + 'Ошибка соединения\n')
  const file = await f.chat.prepareFile('сервис.log', log)
  const other = await f.chat.prepareFile('another.bin', Buffer.from([0, 3, 5]))
  const read = (file, args = {}) => f.invoke('read_chat_attachment', { id: file.id, mode: 'text', ...args })
  await assert.rejects(read(file))
  const sent = await f.request('send', { text: 'Найди ошибку', files: [file.id] })
  assert.deepEqual(sent.items[0].files, ['сервис.log'])
  assert.equal(sent.items[0].text, 'Найди ошибку')
  await assert.rejects(read(other))
  await assert.rejects(read(file, { path: '/etc/hosts' }))
  const body = f.calls('turn/start')[0].input[0].text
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
  assert.match((await send()).error, /offline/)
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
  assert.match(rejected.error, /не поддерживает/)
  assert.equal(rejected.running, false)
  assert.deepEqual(rejected.items, [])
  assert.equal(f.calls('thread/start').length, 0)
  assert.equal(f.calls('turn/start').length, 0)
})

test('switching tabs during thread creation cancels an attachment even after returning', async (t) => {
  let active = vm.id
  const f = fixture(t, account, undefined, { screenSession: () => active })
  const reply = Promise.withResolvers()
  f.handlers['thread/start'] = () => reply.promise
  await f.request('start')
  const sending = f.request('send', { text: 'Hi', image })
  active = 'other'
  f.chat.targetChanged()
  active = vm.id
  f.chat.targetChanged()
  reply.resolve({ ...scope, thread: { id: 'current' } })
  assert.equal((await sending).items.at(-1).role, 'error')
  assert.deepEqual(f.calls('turn/start'), [])
})

test('screen requests require a vision turn and the original VM, but no project channel', async (t) => {
  let active = vm.id
  let requests = 0
  const f = fixture(t, account, undefined, {
    screenSession: () => active,
    async requestScreen(id) {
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
    const reply = Promise.withResolvers()
    const caller = new AbortController()
    let active = vm.id
    let pending
    const f = fixture(t, account, undefined, {
      screenSession: () => active,
      requestScreen(id, signal) {
        assert.equal(id, vm.id)
        pending = signal
        return reply.promise
      },
    })
    await f.ask()
    const result = f.invoke(capture, {}, caller.signal)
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
  const waiting = Promise.withResolvers(),
    reply = Promise.withResolvers()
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

test('the chat guard allows reads and requires explicit, matching approval for each guest write', async (t) => {
  const f = fixture(t)
  await assert.rejects(f.invoke('project_status'))
  await f.ask()
  for (const name of [
    'read_file',
    'read_source',
    'project_summary',
    'git_status',
    'memory_get',
    'batch_query',
  ]) {
    assert.equal(await f.invoke(name), 'ok')
  }
  const args = { path: 'main.c', content: 'int value;' }
  const pending = f.invoke('create_file', args)
  const { approval } = await f.request('state')
  assert.equal(approval.title, 'create_file')
  assert.ok(approval.message.includes(vm.title))
  assert.deepEqual(JSON.parse(approval.details), args)
  await f.request('approval', { id: 'unrelated', allow: true })
  assert.equal(f.operations.length, 6)
  await f.request('approval', { id: approval.id, allow: true })
  assert.equal(await pending, 'ok')
  assert.deepEqual(f.operations.at(-1), { name: 'create_file', args })
  const changes = groups
    .filter((g) => ['mcpAutoEdit', 'mcpAutoGitWrite'].includes(g.id))
    .flatMap((g) => g.tools)
  for (const name of [...changes, 'start_edit_session', 'open_project', 'close_project']) {
    const denied = assert.rejects(f.invoke(name))
    const { approval: next } = await f.request('state')
    assert.equal(next?.title, name)
    assert.notEqual(next.id, approval.id)
    await f.request('approval', { id: next.id, allow: false })
    await denied
  }
  assert.equal(f.operations.length, 7)
})

test('aborting, changing or losing the target invalidates pending MCP approvals', async (t) => {
  const f = fixture(t)
  await f.ask()
  const controller = new AbortController()
  const aborted = assert.rejects(f.invoke('git_commit', {}, controller.signal))
  controller.abort()
  await aborted
  assert.equal((await f.request('state')).approval, undefined)
  const denied = assert.rejects(f.invoke('apply_patch', { path: 'main.c' }))
  const { approval } = await f.request('state')
  f.setVm(undefined)
  assert.equal((await f.request('state')).approval, undefined)
  assert.equal(f.calls('turn/interrupt').length, 1)
  await denied
  f.setVm({ id: 'b', title: 'VM B' })
  await f.request('approval', { id: approval.id, allow: true })
  await assert.rejects(f.invoke('read_file'))
  assert.deepEqual(f.operations, [])
  assert.ok(f.calls('turn/interrupt').length)
})

test('server exits drop grants, old callbacks cannot update the new chat, and errors mask tokens and URLs', async (t) => {
  const f = fixture(t)
  await f.ask()
  const pending = assert.rejects(f.invoke('git_push'))
  const old = f.instances.at(-1)
  old.end()
  await pending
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
  assert.equal(reply.items.at(-1).role, 'error')
  assert.doesNotMatch(JSON.stringify(f.events), /example\.invalid\/|test-secret|sk-example/)
  f.emit('account/updated', { authMode: null })
  assert.equal((await f.request('state')).status, 'signedOut')
})

test('App Server policy rejects host access and a private stdio mock verifies handshake and local denials', async (t) => {
  for (const delta of [
    { sandbox: { type: 'workspaceWrite', networkAccess: false } },
    { sandbox: { type: 'readOnly', networkAccess: true } },
    { activePermissionProfile: { id: 'host' } },
    { approvalsReviewer: 'auto_review' },
  ])
    assert.throws(() => checkPolicy({ ...scope, ...delta }))
  const root = mkdtempSync(join(tmpdir(), 'spicebridge-chat-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const paths = profile(root, { command: '/fixture/SpiceBridge512', args: ['--mcp', '--embedded'] })
  const config = join(paths.config, 'config.toml')
  assert.equal(statSync(config).mode & 0o777, 0o600)
  const text = readFileSync(config, 'utf8')
  for (const rule of [
    'forced_login_method = "chatgpt"',
    'shell_tool = false',
    'hooks = false',
    '[mcp_servers.spicebridge512]',
  ])
    assert.ok(text.includes(rule))
  // Use only an echo child. It never invokes a shell, a CLI, or any external service.
  const binary = join(root, 'fake-app-server.cjs')
  const source = [
    '#!' + process.execPath,
    'const send = data => console.log(JSON.stringify(data))',
    "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
    '  const m=JSON.parse(line)',
    "  if(m.method==='initialize')send({id:m.id,result:{userAgent:'mock'}})",
    "  else if(m.method==='initialized')send({id:9001,method:'item/commandExecution/requestApproval',params:{}})",
    "  else if(m.id===9001)send({method:'denied',params:{decision:m.result.decision}})",
    '  else send({id:m.id,result:{home:process.env.HOME,config:process.env.CODEX_HOME,args:process.argv.slice(2)}})',
    '})',
  ]
  writeFileSync(binary, source.join('\n'), { mode: 0o700 })
  const notifications = []
  const server = startServer(binary, paths, {
    message: (method, params) => notifications.push({ method, params }),
    end() {},
  })
  t.after(() => server.close())
  await initialize(server, '0.3.0')
  const env = await server.rpc('inspect')
  assert.equal(env.home, paths.home)
  assert.equal(env.config, paths.config)
  assert.deepEqual(env.args, ['app-server', '--strict-config'])
  await server.rpc('flush')
  assert.deepEqual(notifications, [{ method: 'denied', params: { decision: 'decline' } }])
  await server.close()
  await assert.rejects(server.rpc('inspect'))
})
