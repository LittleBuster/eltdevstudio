import assert from 'node:assert/strict'
import test from 'node:test'
import { frameStream } from '../../src/vm/frame-stream.ts'

function fixture() {
  const engine = {
    paused: false,
    refreshes: 0,
    pauseFrames(on: boolean) {
      this.paused = on
    },
    refresh() {
      this.refreshes++
    },
  }
  const stream = frameStream(engine)
  function send(w = 1920) {
    const frame: Parameters<typeof stream.prepare>[0] = {
      type: 'frame',
      data: new Uint8Array(),
      width: 1920,
      height: 1080,
      x: 0,
      y: 0,
      w,
      h: 1080,
    }
    stream.prepare(frame)
    return frame
  }
  return { engine, stream, send }
}

test('A hidden guest wakes for one fresh full frame, skipping queued frames and dirty rectangles', () => {
  const { engine, stream, send } = fixture()
  stream.setVisible(false)
  assert.equal(engine.paused, false)
  const queued = send()
  assert.equal(engine.paused, true)
  stream.capture(1)
  assert.equal(engine.refreshes, 1)
  assert.equal(engine.paused, false)
  assert.equal(queued.captureId, undefined)
  stream.ack()
  assert.equal(send(640).captureId, undefined)
  stream.ack()
  assert.equal(engine.paused, false)
  assert.equal(send().captureId, 1)
  assert.equal(engine.paused, true)
  stream.ack()
  assert.equal(engine.paused, true)
})

test('Cancellation restores the hidden state and cannot cancel the next capture', () => {
  const { engine, stream, send } = fixture()
  send()
  stream.ack()
  stream.setVisible(false)
  stream.capture(1)
  stream.cancel(1)
  assert.equal(engine.paused, true)
  stream.capture(2)
  stream.cancel(1)
  assert.equal(engine.paused, false)
  stream.setVisible(true)
  assert.equal(send().captureId, 2)
  assert.equal(engine.paused, false)
  assert.equal(send().captureId, undefined)
})

test('Capture honors the two-frame IPC limit and visibility changes in flight', () => {
  const { engine, stream, send } = fixture()
  send()
  send()
  stream.capture(3)
  assert.equal(engine.paused, true)
  stream.setVisible(false)
  stream.ack()
  assert.equal(engine.paused, false)
  assert.equal(send().captureId, 3)
  stream.ack()
  assert.equal(engine.paused, true)
})
