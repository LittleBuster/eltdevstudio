import test from 'node:test'
import assert from 'node:assert/strict'
import type { ScreenRequest, VmInputRequest } from '../../src/shared/ipc.ts'
import { createScreenRequests, createVmInputRequests } from '../../src/codex/screen.ts'

// A synthetic 2 × 2 PNG. No viewer, native clipboard or VM is needed.
const image =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNgFdHdJ8LA8P//f6F9KQAcVQVKAExZ5QAAAABJRU5ErkJggg=='

function fixture(t: test.TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const vm = { id: 'alpha' }
  const events: ScreenRequest[] = []
  const { request, reply } = createScreenRequests(
    () => vm.id,
    (event) => events.push(event),
  )
  const controller = new AbortController()
  return { vm, events, request, reply, controller, signal: controller.signal }
}

test('one preview accepts only its own reply and a repeated approval cannot satisfy the next request', async (t) => {
  const { events, request, reply, controller, signal } = fixture(t)
  const first = request('alpha', signal)
  const { id } = events[0]
  assert.ok(id)
  await assert.rejects(request('alpha', signal), /недоступен/)
  assert.deepEqual(events, [{ id, sessionId: 'alpha' }])
  reply('unknown', 'alpha')
  reply(id, 'alpha', image)
  assert.equal(await first, image)

  const second = request('alpha', signal)
  assert.notEqual(events[1].id, id)
  reply(id, 'alpha', image)
  reply(events[1].id, 'alpha')
  await assert.rejects(second, /не передан/)
  controller.abort()
  t.mock.timers.tick(90000)
  assert.equal(events.length, 2)
})

test('both the original session and the active VM must match when the preview returns', async (t) => {
  const { vm, events, request, reply, signal } = fixture(t)
  await assert.rejects(request('', signal), /недоступен/)
  await assert.rejects(request('beta', signal), /недоступен/)
  assert.deepEqual(events.slice(), [])

  const wrongSource = request('alpha', signal)
  reply(events[0].id, 'beta', image)
  await assert.rejects(wrongSource, /не передан/)

  const switched = request('alpha', signal)
  vm.id = 'beta'
  reply(events[1].id, 'alpha', image)
  await assert.rejects(switched, /не передан/)
})

test('a malformed approved frame is rejected and releases the preview slot', async (t) => {
  const { events, request, reply, signal } = fixture(t)
  const bad = request('alpha', signal)
  reply(events[0].id, 'alpha', 'data:image/png;base64,aA==')
  await assert.rejects(bad, /Неверный формат/)
  const next = request('alpha', signal)
  reply(events[1].id, 'alpha', image)
  assert.equal(await next, image)
})

test('an aborted turn never opens a preview and aborting mid-preview closes it exactly once', async (t) => {
  const { events, request, reply, controller, signal } = fixture(t)
  await assert.rejects(request('alpha', AbortSignal.abort()), /недоступен/)
  assert.deepEqual(events.slice(), [])
  const pending = request('alpha', signal)
  controller.abort()
  reply(events[0].id, 'alpha', image)
  await assert.rejects(pending, /не передан/)
  t.mock.timers.tick(90000)
  assert.deepEqual(events, [events[0], { ...events[0], cancel: true }])
})

test('90 seconds without approval cancels only the expired request and ignores its late frame', async (t) => {
  const { events, request, reply, signal } = fixture(t)
  const pending = request('alpha', signal)
  t.mock.timers.tick(89999)
  assert.equal(events.length, 1)
  t.mock.timers.tick(1)
  await assert.rejects(pending, /не передан/)
  assert.deepEqual(events, [events[0], { ...events[0], cancel: true }])
  const next = request('alpha', signal)
  reply(events[0].id, 'alpha', image)
  reply(events[2].id, 'alpha')
  await assert.rejects(next, /не передан/)
})

test('automatic captures carry an explicit flag and expire without a manual preview', async (t) => {
  const { events, request, reply, signal } = fixture(t)
  const first = request('alpha', signal, true)
  assert.equal(events[0].automatic, true)
  reply(events[0].id, 'alpha', image)
  assert.equal(await first, image)
  const second = request('alpha', signal, true)
  t.mock.timers.tick(10000)
  await assert.rejects(second, /не передан/)
  assert.deepEqual(events[2], { id: events[1].id, sessionId: 'alpha', cancel: true })
})

test('VM input IPC validates the session, rejects late and concurrent replies and omits text from cancellation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let active = 'alpha'
  const events: VmInputRequest[] = []
  const { request, reply } = createVmInputRequests(
    () => active,
    (event) => events.push(event),
  )
  const controller = new AbortController()
  const input = { action: 'type', text: 'private' } as const
  const send = () => request('alpha', input, controller.signal)
  const one = send()
  const { id } = events[0]
  assert.deepEqual(events[0], { id, sessionId: 'alpha', input })
  await assert.rejects(send(), /недоступен/)
  reply('unknown', 'alpha', 'invalid')
  reply(id, 'alpha')
  await one
  const expired = send()
  reply(id, 'alpha')
  t.mock.timers.tick(10000)
  await assert.rejects(expired, /не выполнен/)
  assert.deepEqual(events[2], { id: events[1].id, sessionId: 'alpha', cancel: true })
  const failed = send()
  reply(events[events.length - 1].id, 'alpha', input.text)
  await assert.rejects(failed, { message: 'Ввод в ВМ не выполнен.' })
  const stale = send()
  active = 'other'
  reply(events[events.length - 1].id, 'alpha')
  await assert.rejects(stale)
  await assert.rejects(send())
  active = 'alpha'
  const aborted = send()
  controller.abort()
  await assert.rejects(aborted)
  assert.deepEqual(events.at(-1), { id: events[events.length - 2].id, sessionId: 'alpha', cancel: true })
})
