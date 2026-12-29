import type { Input } from '../../shared/ipc.ts'
import { validInput, vmScans, type VmInput } from '../../vm/vm-input.ts'

// Physical US keyboard positions. The guest handles layout and lock state.
// Never route model-supplied text through the Mac or SPICE clipboard.
const typing = new Map<string, number[]>()
function printable(code: string, plain: string, shifted?: string) {
  typing.set(plain, [vmScans[code]])
  if (shifted) typing.set(shifted, [vmScans.ShiftLeft, vmScans[code]])
}
for (const c of 'abcdefghijklmnopqrstuvwxyz') printable('Key' + c.toUpperCase(), c, c.toUpperCase())
for (let n = 0; n < 10; n++) printable('Digit' + n, String(n), ')!@#$%^&*('[n])
for (const [code, pair] of Object.entries({
  Space: ' ',
  Backquote: '\u0060~',
  Minus: '-_',
  Equal: '=+',
  BracketLeft: '[{',
  BracketRight: ']}',
  Backslash: '\\|',
  Semicolon: ';:',
  Quote: '\'"',
  Comma: ',<',
  Period: '.>',
  Slash: '/?',
}))
  printable(code, pair[0], pair[1])

export async function playVmInput(
  input: VmInput,
  screen: { width: number; height: number; relative: boolean },
  send: (event: Input) => void,
  signal: AbortSignal,
) {
  if (!validInput(input)) throw Error('Некорректная команда VM Use.')
  const check = () => {
    if (signal.aborted) throw Error('Ввод VM Use прерван.')
  }
  async function wait(ms: number) {
    await new Promise((resolve) => setTimeout(resolve, ms))
    check()
  }
  check()
  if (input.action === 'key' || input.action === 'type') {
    const chords =
      input.action === 'key'
        ? [input.keys.map((code) => vmScans[code])]
        : Array.from(input.text, (c) => typing.get(c)!)
    for (const chord of chords) {
      // Keep down and up in the same event loop task. No key is held while waiting.
      let held = 0
      try {
        for (const scan of chord) {
          check()
          send(['key', scan, true])
          held++
        }
      } finally {
        while (held) send(['key', chord[--held], false])
      }
      await wait(9)
    }
    return
  }

  if (screen.relative)
    throw Error('Для точного позиционирования мыши включите указатель USB Tablet в настройках ВМ.')
  const inside = (x: number, y: number) => x < screen.width && y < screen.height
  if (!inside(input.x, input.y) || (input.action === 'drag' && !inside(input.toX, input.toY)))
    throw Error('Координаты выходят за пределы экрана ВМ. Запросите актуальный снимок.')

  // Coordinates are already in the guest framebuffer, independent of host zoom or clipping.
  send(['mouse', input.x, input.y, 0])
  if (input.action === 'move') return
  await wait(24)
  let held = 0
  function press(button: number) {
    held = button
    send(['button', button, true, button <= 3 ? 1 << (button - 1) : 0])
  }
  function release() {
    if (held) send(['button', held, false, 0])
    held = 0
  }
  // Release synchronously, before forwarding a manual click or closing the port.
  signal.addEventListener('abort', release, { once: true })
  try {
    check()
    if (input.action === 'scroll') {
      for (let i = 0; i < Math.abs(input.delta); i++) {
        press(input.delta < 0 ? 4 : 5)
        release()
        await wait(18)
      }
    } else if (input.action === 'drag') {
      const dx = input.toX - input.x,
        dy = input.toY - input.y
      const steps = Math.max(1, Math.min(24, Math.ceil(Math.hypot(dx, dy) / 24)))
      press(1)
      for (let i = 1; i <= steps; i++) {
        await wait(12)
        send(['mouse', input.x + Math.round((dx * i) / steps), input.y + Math.round((dy * i) / steps), 1])
      }
      await wait(12)
    } else {
      const button = { left: 1, middle: 2, right: 3 }[input.button ?? 'left']
      press(button)
      await wait(20)
      release()
      if (input.action === 'double_click') {
        await wait(55)
        press(button)
        await wait(20)
      }
    }
  } finally {
    signal.removeEventListener('abort', release)
    release()
  }
}
