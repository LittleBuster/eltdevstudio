import type { Frame } from '../shared/ipc.ts'

// Bound IPC latency while the renderer is drawing. Hidden tabs normally
// pause after their first frame, accumulating damage on the native surface.
export function frameStream(engine: { pauseFrames(on: boolean): void; refresh(): void }) {
  let visible = true
  let first = true
  let pending = 0
  let captureId: number | undefined
  const sync = () => engine.pauseFrames(pending >= 2 || (!visible && !first && captureId === undefined))

  return {
    ack() {
      pending = Math.max(0, pending - 1)
      sync()
    },
    setVisible(on: boolean) {
      visible = on
      sync()
      if (on) engine.refresh()
    },
    capture(id: number) {
      captureId = id
      sync()
      engine.refresh()
    },
    cancel(id: number) {
      if (captureId !== id) return
      captureId = undefined
      sync()
    },
    prepare(frame: Frame) {
      first = false
      pending++
      // Tag only the first whole surface after refresh. Frames already
      // queued on the MessagePort cannot satisfy a new capture request.
      if (
        captureId !== undefined &&
        frame.x === 0 &&
        frame.y === 0 &&
        frame.w === frame.width &&
        frame.h === frame.height
      ) {
        frame.captureId = captureId
        captureId = undefined
      }
      if (!visible || pending >= 2) sync()
    },
  }
}
