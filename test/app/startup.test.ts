import test from 'node:test'
import assert from 'node:assert/strict'
import { startupProgress, type StartupView } from '../../src/app/startup.ts'

const services = ['ui', 'local', 'runtime', 'tftp', 'terminal', 'elphgram', 'ovirt', 'chat', 'app'] as const

test('the first update check leaves all workspace steps waiting', async () => {
  let view!: StartupView
  const boot = startupProgress(state => { view = state })
  await boot.run('app', async () => 'done')
  assert.equal(view.steps.app, 'done')
  assert.ok(Object.entries(view.steps).every(([key, status]) => key === 'app' || status === 'waiting'))
  boot.status('ui', 'running')
  assert.match(view.label, /интерфейса/)
})

test('startup waits for each VM, including a frame delivered before oVirt finishes listing', async () => {
  const views: StartupView[] = []
  const latest = () => {
    const view = views.at(-1)
    assert.ok(view)
    return view
  }
  const boot = startupProgress((view) => views.push(view))
  boot.publish()
  boot.add('a')
  boot.frame('a', true)
  boot.add('b')
  boot.add('c')
  for (const step of services) boot.status(step, 'done')
  const complete = boot.waitForFrames()
  boot.frame('a', false)
  boot.frame('unknown', true)
  assert.match(latest().label, /1 из 3/)
  boot.frame('b', false)
  await Promise.resolve()
  assert.match(latest().label, /2 из 3/)
  assert.ok(latest().progress < 100)
  boot.frame('c', true)
  await complete
  assert.equal(latest().steps.vm, 'warning')
  assert.equal(latest().steps.buffer, 'waiting')
  assert.ok(latest().progress < 100)
  const buffer = boot.run('buffer', async () => 'done')
  assert.equal(latest().steps.buffer, 'running')
  assert.match(latest().label, /Buffer512/)
  await buffer
  assert.equal(latest().steps.buffer, 'done')
  assert.equal(latest().progress, 100)
  assert.ok(views.every((v, i) => !i || v.progress >= views[i - 1].progress))
})

test('startup completes without a warning if the VM or Buffer512 is absent', async () => {
  for (const connected of [false, true]) {
    let view!: StartupView
    const boot = startupProgress((state) => {
      view = state
    })
    for (const step of services) boot.status(step, 'done')
    if (connected) {
      boot.add('vm')
      boot.frame('vm', true)
    }
    await boot.waitForFrames()
    await boot.run('buffer', async () => 'skipped')
    assert.equal(view.steps.vm, connected ? 'done' : 'skipped')
    assert.equal(view.steps.buffer, 'skipped')
    assert.equal(view.progress, 100)
    assert.equal(view.label, 'Рабочее место готово')
  }
})

test('terminal and Elphgram are independent startup steps, including partial restoration', async () => {
  let view!: StartupView
  const boot = startupProgress(state => { view = state })
  for (const step of services) {
    if (step !== 'terminal' && step !== 'elphgram') boot.status(step, 'done')
  }
  await boot.waitForFrames()
  boot.status('buffer', 'skipped')
  const ports = Promise.withResolvers<'warning'>()
  const chat = Promise.withResolvers<'done'>()
  const terminal = boot.run('terminal', () => ports.promise)
  const elphgram = boot.run('elphgram', () => chat.promise)
  assert.match(view.label, /терминалов/)
  assert.equal(view.steps.elphgram, 'running')
  const start = view.progress
  ports.resolve('warning')
  await terminal
  assert.equal(view.steps.terminal, 'warning')
  assert.match(view.label, /Elphgram/)
  assert.ok(view.progress > start && view.progress < 100)
  chat.resolve('done')
  await elphgram
  assert.equal(view.steps.elphgram, 'done')
  assert.equal(view.progress, 100)
  assert.match(view.label, /предупреждениями/)
})

test('skipping the wait releases a stalled session and does not cancel other services', async () => {
  let view!: StartupView
  const boot = startupProgress((state) => {
    view = state
  })
  boot.add('vm')
  const frames = boot.waitForFrames()
  boot.release()
  await frames
  await boot.run('tftp', async () => {
    throw Error('unavailable')
  })
  await boot.run('chat', async () => 'done')
  assert.equal(view.steps.tftp, 'warning')
  assert.equal(view.steps.chat, 'done')
})

test('the second meter follows the active download without exposing release data', () => {
  let view!: StartupView
  const boot = startupProgress((state) => {
    view = state
  })
  for (const id of ['runtime', 'app'] as const) {
    const other = id === 'runtime' ? 'app' : 'runtime'
    boot.update(id, {
      version: '1.2.2',
      phase: 'downloading',
      latest: '1.2.3',
      received: 16,
      total: 32,
      notes: 'private',
    })
    boot.update(other, { version: '1.2.2', phase: 'checking' })
    assert.deepEqual(view.download, {
      component: id,
      phase: 'downloading',
      version: '1.2.3',
      received: 16,
      total: 32,
    })
    for (const phase of ['verifying', 'installing'] as const) {
      boot.update(id, { version: '1.2.2', phase })
      assert.equal(view.download?.phase, phase)
    }
    boot.update(id, { version: '1.2.2', phase: 'error' })
    assert.equal(view.download, undefined)
  }
})
