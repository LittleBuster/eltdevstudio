import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { createElement as icon, Cable, X } from 'lucide'
import type { SerialCommand, SerialEvent, SerialOptions, SerialResult } from '../../serial/api.ts'
import { bridge } from '../vm/viewer.ts'
import { isMac } from '../shell/platform.ts'
import { node } from '../codex/codex-content.ts'

const endings = { CR: '\r', LF: '\n', 'CR+LF': '\r\n' }
const encoder = new TextEncoder()
export const standard = (options: SerialOptions) =>
  options.dataBits + options.parity[0].toUpperCase() + options.stopBits

export async function request(command: SerialCommand): Promise<SerialResult> {
  try {
    return await bridge.serial(command)
  } catch {
    return { error: 'Нет ответа от службы последовательных портов.' }
  }
}

export function validRate(value: string) {
  return /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= 4000000
}

// A tab owns its terminal and connection for their whole lifetime. Hiding or
// rearranging panes never reparents an xterm or redirects its input.
export class SerialPane {
  readonly tab = node('div', 'term-tab')
  readonly select = node('button', 'term-select')
  readonly close = node('button', 'term-close')
  readonly pane = node('section', 'term-pane')
  readonly caption = node('div', 'term-caption')
  readonly empty = node('button', 'term-empty')
  private readonly name = node('span')
  private readonly label = node('strong')
  private readonly format = node('small')
  private readonly screen = node('div', 'term-display')
  private lastPort = ''
  private lastFormat = ''
  private fit?: FitAddon
  search?: SearchAddon
  term?: Terminal
  id?: number
  resume?: string
  busy = false
  breaking = false
  error = ''
  rx = 0
  tx = 0
  options: SerialOptions
  rate: string
  ending: keyof typeof endings
  echo: boolean

  private readonly changed: () => void
  private readonly traffic: () => void

  constructor(saved: Record<string, unknown>, changed: () => void, traffic: () => void) {
    this.changed = changed
    this.traffic = traffic
    this.options = {
      path: typeof saved.path === 'string' ? saved.path : '',
      baudRate: typeof saved.baudRate === 'number' && validRate(String(saved.baudRate)) ? saved.baudRate : 115200,
      dataBits: saved.dataBits === 5 || saved.dataBits === 6 || saved.dataBits === 7 ? saved.dataBits : 8,
      stopBits: saved.stopBits === 2 ? 2 : 1,
      parity: saved.parity === 'even' || saved.parity === 'odd' ? saved.parity : 'none',
      flow: saved.flow === 'hardware' || saved.flow === 'software' ? saved.flow : 'none',
    }
    if (this.path && typeof saved.resume === 'string' && saved.resume) this.resume = saved.resume
    this.rate = String(this.options.baudRate)
    this.ending = saved.ending === 'LF' || saved.ending === 'CR+LF' ? saved.ending : 'CR'
    this.echo = saved.echo === true
    this.select.append(node('span', 'term-dot'), this.name)
    this.close.append(icon(X))
    this.tab.append(this.select, this.close)
    this.caption.append(node('span', 'term-dot'), this.label, this.format)
    this.empty.append(icon(Cable), node('span', '', 'Выбрать порт'))
    this.pane.append(this.caption, this.screen, this.empty)
  }

  get connected() { return this.id !== undefined }
  get locked() { return this.connected || this.busy }
  get path() { return this.options.path }

  render(index: number, active: boolean, slot: number) {
    const title = this.path.replace(/^\/dev\//, '') || 'Терминал ' + (index + 1)
    const format = this.rate + ' · ' + standard(this.options)
    const history = !!this.term && !this.connected
    this.name.textContent = title
    this.label.textContent = history ? 'Последний вывод · ' + this.lastPort : title
    this.label.title = this.label.textContent
    this.format.textContent = history ? this.lastFormat : format
    this.pane.classList.toggle('has-history', history)
    this.select.title = this.error || [this.path || title, format].join(' · ')
    this.select.setAttribute('aria-pressed', String(active))
    this.close.title = (this.connected ? 'Отключить и закрыть ' : 'Закрыть ') + title
    this.close.setAttribute('aria-label', this.close.title)
    this.close.disabled = this.busy
    this.pane.hidden = slot < 0
    this.pane.setAttribute('aria-label', title)
    this.pane.dataset.slot = this.pane.style.order = String(slot)
    this.empty.hidden = !!this.term
    for (const element of [this.pane, this.tab]) {
      element.classList.toggle('is-active', active)
      element.classList.toggle('is-online', this.connected)
      element.classList.toggle('has-error', !!this.error)
    }
  }

  resize() {
    if (this.pane.hidden || !this.term || !this.screen.clientWidth || !this.screen.clientHeight) return
    if (!this.term.element) this.term.open(this.screen)
    this.fit?.fit()
  }

  private async transmit(data: Uint8Array) {
    const id = this.id
    if (id === undefined || this.busy || !data.length) return
    if (data.length > 65536) {
      this.error = 'Передавайте текст частями до 64 КиБ.'
      return this.changed()
    }
    const result = await request({ type: 'write', id, data })
    if (id !== this.id) return
    if (result.error) {
      this.error = result.error
      return this.changed()
    }
    this.tx += data.length
    this.traffic()
  }

  async sendBreak() {
    const id = this.id
    if (id === undefined || this.busy || this.breaking) return
    this.breaking = true
    this.changed()
    const result = await request({ type: 'break', id })
    if (this.id !== id) return
    this.breaking = false
    this.error = result.error || ''
    this.changed()
  }

  start(id: number, fontSize: number) {
    this.id = id
    this.lastPort = this.path
    this.lastFormat = this.rate + ' · ' + standard(this.options)
    this.rx = this.tx = 0
    this.term?.dispose()
    const term = this.term = new Terminal({
      fontFamily: 'Menlo, Consolas, "DejaVu Sans Mono", monospace', fontSize,
      lineHeight: 1.18, cursorBlink: true, cursorInactiveStyle: 'outline', scrollback: 10000,
      convertEol: true, allowProposedApi: true,
      theme: {
        background: '#090f15', foreground: '#d8e6ed', cursor: '#58efbd', cursorAccent: '#081712',
        selectionBackground: '#317462aa', black: '#24323a', red: '#ff897d', green: '#5be3ac',
        yellow: '#f5cc78', blue: '#71b7ff', magenta: '#c4a4ff', cyan: '#66d9ff', white: '#eaf2f8',
      },
    })
    this.fit = new FitAddon()
    this.search = new SearchAddon()
    term.loadAddon(this.fit)
    term.loadAddon(this.search)
    term.onData((text) => {
      if (!this.connected || this.busy || term !== this.term) return
      const output = encoder.encode(text.replace(/\r\n?/g, endings[this.ending]))
      if (this.echo && !text.includes('\x1b') && output.length <= 65536) {
        if (text === '\x7f' || text === '\b') term.write('\b \b')
        else term.write(text.replace(/\r\n?/g, '\r\n'))
      }
      void this.transmit(output)
    })
    term.onBinary((text) => {
      if (term === this.term) void this.transmit(Uint8Array.from(text, (c) => c.charCodeAt(0)))
    })
    term.attachCustomKeyEventHandler((event) => {
      if (event.defaultPrevented || event.metaKey || (event.ctrlKey && event.key === 'Tab')) return false
      if (!isMac && event.ctrlKey && !event.altKey) {
        if (event.code === 'KeyV' || (event.code === 'KeyC' && term.hasSelection())) return false
      }
      return true
    })
    this.resize()
  }

  receive(event: SerialEvent) {
    if (this.id !== event.id) return
    if (event.type === 'closed') this.disconnected(event.error)
    else {
      this.term?.write(event.data)
      this.rx += event.data.byteLength
      this.traffic()
    }
  }

  disconnected(message?: string) {
    this.id = undefined
    this.resume = undefined
    this.breaking = false
    if (this.term) this.term.options.disableStdin = true
    if (message) this.error = message
    this.changed()
  }

  dispose() {
    this.term?.dispose()
    this.tab.remove()
    this.pane.remove()
  }
}
