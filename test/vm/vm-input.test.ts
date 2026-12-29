import type { Input } from '../../src/shared/ipc.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { validInput, vmKeyCodes } from '../../src/vm/vm-input.ts'
import { playVmInput } from '../../src/renderer/vm/vm-input.ts'

const screen = { width: 1920, height: 1080, relative: false }
const point = { x: 1919, y: 1079 }
const click = { action: 'click', ...point } as const
const drag = { action: 'drag', x: 70, y: 10, toX: 3, toY: 28 } as const
const key = (keys: string[]): import('../../src/vm/vm-input.ts').VmInput => ({ action: 'key', keys })
const type = (text: string): import('../../src/vm/vm-input.ts').VmInput => ({ action: 'type', text })

function fixture() {
  const events: Input[] = []
  const controller = new AbortController()
  const run = (input: import('../../src/vm/vm-input.ts').VmInput, frame = screen) =>
    playVmInput(input, frame, (e) => events.push(e), controller.signal)
  return { run, events, controller }
}

test('VM Use accepts only bounded typed commands and known physical keys', () => {
  for (const command of [
    click,
    drag,
    { ...click, button: 'middle' },
    { ...click, action: 'move' },
    { action: 'scroll', ...point, delta: -20 },
    type('x'.repeat(256)),
    ...vmKeyCodes.map((code) => key([code])),
  ])
    assert.equal(validInput(command), true)
  for (const command of [
    null,
    [],
    {},
    { action: 'eval' },
    { ...click, paste: 'text' },
    { ...click, x: -1 },
    { ...click, y: 1.5 },
    { ...click, x: 65536 },
    { ...click, y: '1' },
    { ...click, x: NaN },
    { ...click, button: 1 },
    { ...click, action: 'move', button: 'left' },
    { ...drag, toY: undefined },
    ...[0, 0.1, 21, -22].map((delta) => ({ action: 'scroll', ...point, delta })),
    key([]),
    key(Array(1)),
    key(['KeyA', 'KeyA']),
    key(['KeyA', 'KeyB', 'KeyC', 'KeyD', 'KeyE', 'KeyF']),
    key(['ControlLeft', 'Return']),
    key(['constructor']),
    key(['__proto__']),
    type(''),
    type('x'.repeat(257)),
    type('echo\n'),
    type('x\t'),
    type('x\u0000'),
    type('Привет'),
  ])
    assert.equal(validInput(command), false)
})

test('invalid input, out-of-bounds endpoints and relative pointer mode yield no SPICE events', async () => {
  const { run, events } = fixture()
  await assert.rejects(run(type('valid prefix + 😀')))
  await assert.rejects(run(key(['ControlLeft', 'unknown'])))
  await assert.rejects(run({ ...click, x: 1920 }))
  await assert.rejects(run({ ...drag, toY: 1080 }))
  await assert.rejects(run(click, { ...screen, relative: true }), /USB Tablet/)
  assert.deepEqual(events, [])
})

test('VM Use emits US scan codes, releasing modifiers in reverse order', async () => {
  const { run, events } = fixture()
  await run(key(['ControlLeft', 'ShiftLeft', 'KeyC']))
  await run(type('aZ!'))
  assert.deepEqual(events, [
    ['key', 29, true],
    ['key', 42, true],
    ['key', 46, true],
    ['key', 46, false],
    ['key', 42, false],
    ['key', 29, false],
    ['key', 30, true],
    ['key', 30, false],
    ['key', 42, true],
    ['key', 44, true],
    ['key', 44, false],
    ['key', 42, false],
    ['key', 42, true],
    ['key', 2, true],
    ['key', 2, false],
    ['key', 42, false],
  ])
})

test('all printable ASCII characters map to distinct physical chords without clipboard access', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { run, events } = fixture()
  const ascii = Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32)).join('')
  const result = run(type(ascii))
  const chords = new Set()
  for (const _ of ascii) {
    const held: number[] = []
    for (const [kind, scan, down] of events.splice(0)) {
      assert.equal(kind, 'key')
      assert.ok(Number.isInteger(scan) && scan > 0)
      if (down) held.push(scan)
      else {
        if (scan !== 42) chords.add(held.join('+'))
        assert.equal(held.pop(), scan)
      }
    }
    assert.equal(held.length, 0)
    t.mock.timers.tick(100)
    await new Promise(setImmediate)
  }
  await result
  assert.equal(chords.size, ascii.length)
})

test('mouse coordinates and button masks are sent in guest pixels', async () => {
  const { run, events } = fixture()
  await run({ action: 'move', x: 0, y: 0 })
  await run({ ...click, action: 'double_click', button: 'right' })
  await run({ action: 'scroll', x: 200, y: 15, delta: 1 })
  assert.deepEqual(events, [
    ['mouse', 0, 0, 0],
    ['mouse', 1919, 1079, 0],
    ['button', 3, true, 4],
    ['button', 3, false, 0],
    ['button', 3, true, 4],
    ['button', 3, false, 0],
    ['mouse', 200, 15, 0],
    ['button', 5, true, 0],
    ['button', 5, false, 0],
  ])
  events.length = 0
  await run(drag)
  assert.deepEqual(events.slice(0, 2), [
    ['mouse', 70, 10, 0],
    ['button', 1, true, 1],
  ])
  assert.ok(events.slice(2, -1).every(([kind, , , mask]) => kind === 'mouse' && mask === 1))
  assert.deepEqual(events.slice(-2), [
    ['mouse', 3, 28, 1],
    ['button', 1, false, 0],
  ])
})

test('manual takeover immediately releases the drag and cancels all remaining movement', async () => {
  const controller = new AbortController()
  const events: Input[] = []
  await assert.rejects(
    playVmInput(
      drag,
      screen,
      (event) => {
        events.push(event)
        if (event[0] === 'mouse' && event[3] === 1) {
          controller.abort()
          assert.deepEqual(events.at(-1), ['button', 1, false, 0])
        }
      },
      controller.signal,
    ),
    /прерван/,
  )
  assert.equal(events.length, 4)
})

test('stop during typing releases the current chord and never starts the next', async () => {
  const { run, events, controller } = fixture()
  const job = run(type('ABC'))
  controller.abort()
  await assert.rejects(job, /прерван/)
  await assert.rejects(run(click), /прерван/)
  assert.deepEqual(events, [
    ['key', 42, true],
    ['key', 30, true],
    ['key', 30, false],
    ['key', 42, false],
  ])
})
