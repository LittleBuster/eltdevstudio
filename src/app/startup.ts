import type { AppUpdate, RuntimeState } from '../codex/api.ts'

type Status = 'waiting' | 'running' | 'done' | 'skipped' | 'warning'
export type StartupResult = Exclude<Status, 'waiting' | 'running'>
type Component = 'runtime' | 'app'
const stages = {
  app: 'Проверка обновлений приложения…',
  ui: 'Загрузка интерфейса…',
  local: 'Проверка Codex CLI и Code Mode Host…',
  tftp: 'Восстановление сервера TFTP…',
  terminal: 'Восстановление терминалов…',
  elphgram: 'Подключение к Elphgram…',
  ovirt: 'Подключение к oVirt и загрузка списка ВМ…',
  vm: 'Ожидание изображения виртуальной машины…',
  buffer: 'Подключение к Buffer512 на ВМ…',
  runtime: 'Проверка обновлений Codex…',
  chat: 'Подключение к Codex и загрузка чатов…',
}
type Step = keyof typeof stages
export type StartupView = {
  label: string
  progress: number
  steps: Record<Step, Status>
  download?: {
    component: Component
    phase: 'downloading' | 'verifying' | 'installing'
    version?: string
    received?: number
    total?: number
  }
  offer?: string
}

// Keep credentials, VM names, release notes and conversation data in the main process.
export function startupProgress(send: (view: StartupView) => void) {
  const steps: StartupView['steps'] = {
    app: 'waiting', ui: 'waiting', local: 'waiting', runtime: 'waiting',
    chat: 'waiting', tftp: 'waiting', terminal: 'waiting', elphgram: 'waiting',
    ovirt: 'waiting', vm: 'waiting', buffer: 'waiting',
  }
  const keys = Object.keys(stages) as Step[]
  const pending = new Set<string>()
  let sessions = 0, failed = false, collected = false
  let download: StartupView['download'], offer: string | undefined
  const frames = Promise.withResolvers<void>()

  function publish() {
    const active = keys.find(k => steps[k] === 'running')
    const completed = keys.filter(k => steps[k] !== 'waiting' && steps[k] !== 'running').length
    let label = active ? stages[active] : 'Подготовка рабочего места…'
    if (active === 'vm' && sessions > 1)
      label = 'Подключение к ВМ · ' + (sessions - pending.size) + ' из ' + sessions
    if (active === 'runtime' && download) label = 'Обновление компонентов Codex…'
    if (offer) label = 'Вышла новая версия приложения'
    if (download?.component === 'app') label = 'Обновление приложения…'
    if (completed === keys.length)
      label = keys.some(k => steps[k] === 'warning') ? 'Запуск завершён с предупреждениями' : 'Рабочее место готово'
    send({ label, progress: Math.round(100 * completed / keys.length), steps: { ...steps }, download, offer })
  }
  function status(step: Step, value: Status) {
    steps[step] = value
    publish()
  }
  async function run(step: Step, work: () => Promise<StartupResult>) {
    status(step, 'running')
    try {
      status(step, await work())
    } catch {
      status(step, 'warning')
    }
  }
  function checkFrames() {
    if (collected && !pending.size) frames.resolve()
    else publish()
  }
  return {
    publish,
    status,
    run,
    add(id: string) {
      if (collected) return
      pending.add(id)
      sessions++
    },
    frame(id: string, success: boolean) {
      if (!pending.delete(id)) return
      if (!success) failed = true
      checkFrames()
    },
    waitForFrames() {
      collected = true
      checkFrames()
      return run('vm', async () => {
        await frames.promise
        return failed ? 'warning' : sessions ? 'done' : 'skipped'
      })
    },
    release() {
      collected = true
      pending.clear()
      frames.resolve()
    },
    update(component: Component, state: RuntimeState | AppUpdate) {
      const { phase, latest: version, received, total } = state
      if (phase === 'downloading' || phase === 'verifying' || phase === 'installing') {
        download = { component, phase, version, received, total }
      } else if (download?.component === component) download = undefined
      publish()
    },
    offer(version?: string) {
      offer = version
      publish()
    },
  }
}
