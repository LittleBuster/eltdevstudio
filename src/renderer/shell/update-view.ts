import type { AppUpdate, RuntimeState } from '../../codex/api.ts'
import { bridge } from '../vm/viewer.ts'
import { markdown } from '../codex/codex-content.ts'
import { isMac } from './platform.ts'

const el = (id: string) => document.getElementById(id)!
const button = (id: string) => el(id) as HTMLButtonElement
const show = (id: string, s = '') => {
  if (el(id).textContent !== s) el(id).textContent = s
}
const busy = (state: AppUpdate | RuntimeState) =>
  ['downloading', 'verifying', 'installing'].includes(state.phase)
const stages = {
  downloading: 'Загружаем обновление…',
  verifying: 'Проверяем подлинность…',
  installing: 'Устанавливаем обновление…',
  available: '',
  checking: 'Проверяем обновления…',
  idle: '',
  current: 'Установлена последняя версия.',
  ready: 'Codex CLI и Code Mode Host готовы к работе.',
  error: 'Не удалось проверить обновления.',
}
const mb = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
function progress(id: 'app' | 'codex', state: AppUpdate | RuntimeState) {
  const bar = el(id + '-progress') as HTMLProgressElement
  const active = busy(state)
  const percent =
    state.progress ??
    (state.received != null && state.total ? (state.received / state.total) * 100 : undefined)
  bar.hidden = !active && state.phase !== 'checking'
  if (active && percent != null) bar.value = percent
  else bar.removeAttribute('value')
  show(id + '-percent', active && percent != null ? Math.round(bar.value) + ' %' : '')
  show(id + '-stage', state.message || stages[state.phase])
  show(
    id + '-versions',
    [state.version, state.latest !== state.version && state.latest].filter(Boolean).join(' → '),
  )
  const size =
    state.received == null
      ? ''
      : [state.received, state.total]
          .filter((v) => v != null)
          .map((v) => mb.format(v! / 1048576))
          .join(' из ') + ' МиБ'
  show(id === 'app' ? 'app-byte-count' : 'codex-bytes', active ? size : '')
}

// CLI updates are automatic. Only the application's install button may request
// a restart. Queue the second dialog if another modal already has focus.
export function updates(notify: (s: string) => void, checkCodex: () => Promise<unknown>) {
  const cli = el('codex-update-window') as HTMLDialogElement
  const app = el('app-update-window') as HTMLDialogElement
  let runtime: RuntimeState | undefined
  let release: AppUpdate = { phase: 'idle', version: '' }
  let manual = false,
    background = false,
    installRequested = false
  let notes: string | undefined
  function schedule() {
    if (document.querySelector('dialog[open]')) return
    if (runtime && busy(runtime) && !background) cli.showModal()
    else if (manual || installRequested || release.phase === 'available') app.showModal()
  }
  document.addEventListener('close', () => setTimeout(schedule, 0), true)
  button('codex-background').onclick = () => {
    background = true
    cli.close()
  }
  cli.oncancel = () => {
    background = true
  }
  cli.onclose = () => {
    background = !!runtime && busy(runtime)
  }

  function renderRuntime(state: RuntimeState) {
    const wasBusy = !!runtime && busy(runtime)
    runtime = state
    const version = state.version ? 'v' + state.version : '—'
    show('codex-version', version)
    for (const id of ['codex-auth-version', 'codex-account-version'])
      show(id, state.version ? 'Codex CLI ' + version : '')
    const checking = state.phase === 'checking'
    button('codex-check').disabled = checking
    show('codex-check-label', busy(state) ? 'Показать ход обновления' : 'Проверить обновления')
    const hint = state.message || stages[state.phase]
    show('codex-update-status', hint || 'Оба компонента обновляются вместе при запуске.')
    if (busy(state)) {
      progress('codex', state)
    } else {
      if (cli.open) cli.close()
      background = false
      if (wasBusy) notify(state.phase === 'error' ? hint : 'Codex CLI и Code Mode Host обновлены до ' + version)
    }
    schedule()
  }
  button('codex-check').onclick = async () => {
    if (runtime && busy(runtime)) {
      background = false
      schedule()
      return
    }
    button('codex-check').disabled = true
    await checkCodex()
    button('codex-check').disabled = runtime?.phase === 'checking'
  }

  if (!isMac) {
    button('app-updates').hidden = true
    return renderRuntime
  }

  function renderApp(state: AppUpdate) {
    release = state
    const available = state.phase === 'available',
      updating = busy(state)
    const checking = state.phase === 'checking'
    installRequested = false
    show('app-version', available ? '↑ ' + state.latest : state.version ? 'v' + state.version : '')
    button('app-updates').classList.toggle('fresh', available)
    app.classList.toggle('cx-failed', state.phase === 'error')
    show('app-update-title', available ? 'Доступна новая версия Eltex Developer Studio' : 'Обновление Eltex Developer Studio')
    progress('app', state)
    if (available && notes !== state.notes) {
      notes = state.notes
      el('app-notes').replaceChildren(markdown(notes || '', false))
      el('app-notes').scrollTop = 0
    }
    el('app-changes').hidden = !available || !state.notes?.trim()
    el('app-restart-warning').hidden = !available
    button('app-install').hidden = !available
    button('app-install').disabled = false
    button('app-check').hidden = available || updating || checking
    button('app-dismiss').hidden = updating
    button('app-dismiss').disabled = false
    show('app-dismiss', available ? 'Позже' : 'Закрыть')
    schedule()
  }
  async function request(action: 'state' | 'check' | 'install' | 'dismiss') {
    try {
      renderApp(await bridge.appUpdate(action))
    } catch {
      renderApp({
        phase: 'error',
        version: release.version,
        message: 'Не удалось связаться со службой обновлений.',
      })
    }
  }
  button('app-updates').onclick = () => {
    manual = true
    if (release.phase === 'available' || release.phase === 'checking' || busy(release)) {
      schedule()
      return
    }
    renderApp({ phase: 'checking', version: release.version })
    void request('check')
  }
  button('app-check').onclick = () => button('app-updates').click()
  button('app-install').onclick = () => {
    if (!app.open || release.phase !== 'available' || installRequested) return
    manual = installRequested = true
    button('app-install').disabled = button('app-dismiss').disabled = true
    void request('install')
  }
  button('app-dismiss').onclick = () => app.close()
  app.oncancel = (e) => {
    if (installRequested || busy(release)) e.preventDefault()
  }
  app.onclose = () => {
    if (installRequested || busy(release)) return
    manual = false
    if (release.phase === 'available') {
      release = { phase: 'idle', version: release.version }
      void request('dismiss')
    }
  }
  bridge.onAppUpdate(renderApp)
  void request('state')
  return renderRuntime
}
