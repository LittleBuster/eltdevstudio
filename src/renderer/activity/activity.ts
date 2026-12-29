import type { BufferState } from '../../buffer/api.ts'
import type { Stats, Session, Zoom } from '../vm/viewer.ts'
import { clamp } from '../vm/geometry.ts'
import { announceSize, resizeHandle } from '../shell/panel.ts'
import { logRows } from '../buffer/buffer-view.ts'

type Tab = { session: Session; display: { zoom: Zoom; automatic: boolean }; stats?: Stats }
type Preference = 'auto' | 'open' | number
type Sample = { rx: number; tx: number }
const minHeight = 96
const key = 'activityHeight'

export function activityHeight(
  choice: Preference,
  width: number,
  height: number,
  fitted?: { width: number; height: number },
) {
  const max = Math.max(minHeight, height - 240)
  const space =
    fitted?.width && fitted.height ? Math.round(height - (width * fitted.height) / fitted.width) : 0
  if (choice === 'auto' && space < minHeight) return 0
  // When pinned open, use the minimum at the edge of a fitted image.
  // Avoid a sudden jump from 96 to 156 while dragging the side divider.
  return clamp(typeof choice === 'number' ? choice : fitted ? space : 156, minHeight, max)
}

function preferences(): { choice: Preference; hidden: boolean } {
  try {
    const { choice, hidden } = JSON.parse(localStorage.getItem(key) || '{}')
    if (
      choice === 'auto' ||
      choice === 'open' ||
      (Number.isSafeInteger(choice) && choice >= minHeight && choice <= 32768)
    )
      return { choice, hidden: hidden === true }
  } catch {
    /* Unavailable storage. */
  }
  return { choice: 'auto', hidden: false }
}

// Samples use the cumulative byte counters of the selected SPICE session.
// The renderer never needs clipboard text to draw either series.
export class BufferTraffic {
  readonly samples: Sample[] = []
  private last?: { received: number; sent: number; at: number }
  sample(stats: Pick<Stats, 'received' | 'sent'>, at: number) {
    const { received, sent } = stats
    const prev = this.last
    if (prev && (received < prev.received || sent < prev.sent || at - prev.at > 5000)) this.samples.length = 0
    else if (prev && at > prev.at) {
      const dt = (at - prev.at) / 1000
      this.samples.push({ rx: (received - prev.received) / dt, tx: (sent - prev.sent) / dt })
      if (this.samples.length > 60) this.samples.shift()
    }
    this.last = { received, sent, at }
  }
}

export function createActivityPanel(bytes: (n: number) => string) {
  const el = (name: string) => document.getElementById('activity-' + name)!
  const set = (name: string, text: string) => {
    const node = el(name)
    if (node.textContent !== text) node.textContent = text
  }
  const workspace = document.getElementById('workspace')!
  const pane = el('panel'),
    grip = el('resizer'),
    toggle = el('toggle') as HTMLButtonElement
  const traffic = new WeakMap<Tab, BufferTraffic>()
  const prefs = preferences()
  let preview: number | undefined
  let tab: Tab | undefined,
    mainChat = false
  let entries: BufferState['entries'] = []
  let drawn = '',
    target: BufferState['target'] = null
  function log() {
    if (pane.hidden) return
    const label = target?.title || ''
    set('target', label)
    el('target').title = label ? 'Канал MCP · ' + label : ''
    const list = el('list')
    const stamp = JSON.stringify(entries)
    if (stamp === drawn && !entries.some((e) => e.status === 'running')) return
    drawn = stamp
    set('count', entries.length ? String(entries.length) : '')
    el('empty').hidden = !!entries.length
    list.hidden = !entries.length
    logRows(entries, list, el('rows'))
  }
  function chart() {
    if (pane.hidden) return
    const samples = tab ? (traffic.get(tab)?.samples ?? []) : []
    const latest = samples.at(-1)
    const peak = Math.max(1, ...samples.flatMap((s) => [s.rx, s.tx]))
    for (const dir of ['rx', 'tx'] as const) {
      const amount = dir === 'rx' ? tab?.stats?.received : tab?.stats?.sent
      set(dir, amount == null ? '—' : bytes(latest?.[dir] ?? 0) + '/с')
      el(dir).parentElement!.title =
        (dir === 'rx' ? 'Из ВМ' : 'В ВМ') + (amount == null ? '' : ' · всего ' + bytes(amount))
      const points = samples.map((v, i) => [
        (((60 - samples.length + i) * 300) / 59).toFixed(1),
        (57 - (53 * v[dir]) / peak).toFixed(2),
      ])
      const path = el('graph').querySelector('.activity-' + dir)!
      const d = points.length > 1 ? 'M' + points.join('L') : ''
      if (path.getAttribute('d') !== d) path.setAttribute('d', d)
    }
    el('graph').setAttribute(
      'aria-label',
      'Буфер за 60 с. Приём ' + el('rx').textContent + ', отправка ' + el('tx').textContent,
    )
    el('graph').parentElement!.title = 'Трафик буфера за 60 с' + (tab ? ' · ' + tab.session.title : '')
  }
  function layout() {
    const s = tab?.stats,
      h = workspace.clientHeight
    const fitted =
      tab?.display.zoom === 'fit' && !tab.display.automatic && s?.state === 'connected' ? s : undefined
    const px =
      mainChat || prefs.hidden ? 0 : activityHeight(preview ?? prefs.choice, workspace.clientWidth, h, fitted)
    const changed = pane.hidden && !!px
    pane.hidden = !px
    if (workspace.style.getPropertyValue('--activity-height') !== px + 'px')
      workspace.style.setProperty('--activity-height', px + 'px')
    toggle.disabled = mainChat
    toggle.setAttribute('aria-pressed', String(!!px))
    const label = (px ? 'Скрыть' : 'Показать') + ' нижнюю панель · журнал MCP и трафик буфера'
    toggle.title = label
    toggle.setAttribute('aria-label', label)
    pane.toggleAttribute('data-tall', px >= 151)
    pane.toggleAttribute('data-wide', px > 0 && pane.clientWidth >= 650)
    if (!px) return
    announceSize(grip, minHeight, Math.max(minHeight, h - 240), px)
    el('auto').setAttribute('aria-pressed', String(preview == null && typeof prefs.choice !== 'number'))
    set('fps', s?.state === 'connected' ? String(s.fps) : '—')
    set('rtt', s?.state === 'connected' && s.rtt != null ? Math.round(s.rtt) + ' мс' : '—')
    set('cpu', s?.state === 'connected' && s.cpu != null ? Math.round(s.cpu) + ' %' : '—')
    set('memory', s?.state === 'connected' && s.memory != null ? Math.round(s.memory) + ' МБ' : '—')
    if (changed) {
      log()
      chart()
    }
  }
  function choose(value: Preference, hidden = false) {
    preview = undefined
    prefs.choice = value
    prefs.hidden = hidden
    try {
      if (location.search !== '?smoke') localStorage.setItem(key, JSON.stringify(prefs))
    } catch {
      /* Session only. */
    }
    layout()
  }
  const cancel = resizeHandle(
    grip,
    pane,
    (px) => {
      preview = px
      layout()
    },
    (px) =>
      choose(px == null ? 'open' : clamp(px, minHeight, Math.max(minHeight, workspace.clientHeight - 240))),
  )
  const open = () => choose(typeof prefs.choice === 'number' ? prefs.choice : 'open')
  const hide = () => choose(prefs.choice, true)
  toggle.onclick = () => (pane.hidden ? open() : hide())
  el('close').onclick = hide
  el('auto').onclick = () => choose('open')
  new ResizeObserver(layout).observe(workspace)
  return {
    open,
    hide,
    display(active: Tab | undefined, codexMain: boolean) {
      const changed = tab !== active
      if (changed || mainChat !== codexMain) cancel()
      tab = active
      mainChat = codexMain
      layout()
      if (changed) chart()
    },
    buffer(state: BufferState) {
      target = state.target
      entries = state.entries
      log()
    },
    sample(tabs: Tab[]) {
      const now = performance.now()
      for (const t of tabs) {
        if (t.stats?.state !== 'connected') {
          traffic.delete(t)
          continue
        }
        let series = traffic.get(t)
        if (!series) {
          series = new BufferTraffic()
          traffic.set(t, series)
        }
        series.sample(t.stats, now)
      }
      chart()
      if (entries.some((e) => e.status === 'running')) log()
    },
  }
}
