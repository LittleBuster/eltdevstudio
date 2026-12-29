import assert from 'node:assert/strict'
import test from 'node:test'
import { activityHeight, BufferTraffic } from '../../src/renderer/activity/activity.ts'
import { panelBounds, readLayout } from '../../src/renderer/shell/panel.ts'

test('auto height exactly consumes the two Full HD bands when fitted to width', () => {
  const hd = { width: 1920, height: 1080 }
  // 854 minus 742.5, rounded to the nearest CSS pixel.
  assert.equal(activityHeight('auto', 1320, 854, hd), 112)
  assert.equal(activityHeight('auto', 1040, 784, hd), 199)
  assert.equal(activityHeight('auto', 1600, 900, hd), 0)
  assert.equal(activityHeight('auto', 1200, 600, hd), 0)
  assert.equal(activityHeight('auto', 1040, 784), 0)
  assert.equal(activityHeight('auto', 1040, 784, { width: 0, height: 0 }), 0)
})
test('manual size survives a constrained viewport and leaves room for guest input', () => {
  assert.equal(activityHeight(225, 1100, 800), 225)
  assert.equal(activityHeight(395, 500, 466), 226)
  assert.equal(activityHeight(41, 1100, 800), 96)
  assert.equal(activityHeight('open', 1100, 465), 156)
  assert.deepEqual(panelBounds('mcp', 920), { min: 340, max: 460 })
  assert.deepEqual(panelBounds('codex', 1320), { min: 360, max: 860 })
})
test('malformed settings cannot open arbitrary elements or two copies of Codex', () => {
  const defaults = readLayout(null)
  assert.deepEqual(readLayout('{'), defaults)
  assert.deepEqual(readLayout('null'), defaults)
  const bad = readLayout(
    JSON.stringify({ panel: '__proto__', previousPanel: 'toString', codexMain: 'true', editDefaults: true }),
  )
  assert.equal(bad.panel, undefined)
  assert.equal(bad.previousPanel, 'mcp')
  assert.equal(bad.codexMain, false)
  assert.equal(bad.editDefaults, false)
  assert.equal(readLayout('{"panel":"codex","codexMain":true}').codexMain, false)
  assert.equal(readLayout('{"panel":"settings","codexMain":true}').codexMain, true)
})
test('buffer chart separates receive and transmit, bounds history and handles reconnects', () => {
  const counters = new BufferTraffic()
  const push = (received: number, sent: number, time: number) => counters.sample({ received, sent }, time)
  push(128, 0, 500)
  push(3200, 30720, 2000)
  assert.deepEqual(counters.samples, [{ rx: 2048, tx: 20480 }])
  for (let i = 1; i <= 70; i++) push(3200, 30720 + i, 2000 + i * 1000)
  assert.equal(counters.samples.length, 60)
  assert.deepEqual(counters.samples.at(-1), { rx: 0, tx: 1 })
  push(0, 0, 73000)
  assert.deepEqual(counters.samples, [])
  push(1024, 0, 74000)
  assert.deepEqual(counters.samples.at(-1), { rx: 1024, tx: 0 })
  push(2048, 0, 80000)
  assert.deepEqual(counters.samples, [])
})
