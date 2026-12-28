import { lstat, mkdir, mkdtemp, readdir, rename, rm, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { RuntimeState } from '../codex-api.ts'
import {
  binaries,
  downloadRelease,
  extractRelease,
  latestRelease,
  newer,
  stable,
  verifyBinary,
} from './runtime-files.ts'

type Options = {
  root: string
  bundled: string
  notify: (state: RuntimeState) => void
  probe: (binary: string) => Promise<void>
}

const files = {
  downloadRelease,
  extractRelease,
  latestRelease,
  verifyBinary,
  bundledOnly: process.platform !== 'darwin',
}
const [cli] = binaries
type Installation = { version: string; file: string }
const managed = /^([0-9.]+|\.partial)-[A-Za-z0-9]{6}$/

async function owned(path: string, mask: number) {
  const stat = await lstat(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & mask)
    throw Error('Каталог обновлений Codex недоступен.')
}

async function prepare(root: string) {
  const parent = join(root, 'codex'),
    folder = join(parent, 'versions')
  for (const path of [root, parent, folder]) {
    try {
      await mkdir(path, { mode: 0o700 })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
    await owned(path, path === folder ? 0o077 : 0o022)
  }
  return folder
}

// Directory rename publishes a complete, verified build in a single step.
// An interrupted download or failed App Server handshake remains invisible.
async function installations(folder: string) {
  const dirs = await readdir(folder, { withFileTypes: true })
  const all: Installation[] = []
  for (const entry of dirs) {
    if (!entry.isDirectory()) continue
    const version = managed.exec(entry.name)?.[1]
    if (!version) continue
    const dir = join(folder, entry.name)
    try {
      await owned(dir, 0o077)
    } catch {
      continue
    }
    if (version === '.partial') {
      await retire(dir)
    } else if (stable(version)) all.push({ version, file: join(dir, cli) })
  }
  return all.sort((a, b) => (a.version === b.version ? 0 : newer(a.version, b.version) ? -1 : 1))
}

// Only remove the files we create. Never recursively delete an unfamiliar
// directory under userData. Prune at startup, before any chat child is started.
async function retire(dir: string) {
  for (const name of [...binaries, 'codex.tar.gz']) await unlink(join(dir, name)).catch(() => {})
  await rmdir(dir).catch(() => {})
}

export function createRuntime(options: Options, io = files) {
  if (!isAbsolute(options.root) || !isAbsolute(options.bundled))
    throw Error('Требуется абсолютный путь к Codex.')
  const controller = new AbortController()
  const { signal } = controller
  let active: Installation | undefined
  let state: RuntimeState = { phase: 'idle', version: '' }
  let initial: Promise<void> | undefined
  let checking: Promise<void> | undefined

  function emit(next: Omit<RuntimeState, 'version'>) {
    if (signal.aborted) return
    state = { ...next, version: active?.version ?? '' }
    options.notify({ ...state })
  }

  async function initialize() {
    const file = join(options.bundled, cli)
    try {
      active = { file, version: await io.verifyBinary(file, signal) }
    } catch {
      /* A verified local update can still be used. */
    }
    if (signal.aborted) return
    // macOS authenticates updates by Apple team and executable identifier.
    // On Linux and Windows only the pinned pair from the app is eligible.
    if (io.bundledOnly) {
      if (active) emit({ phase: 'idle' })
      else emit({
        phase: 'error',
        message: 'Не удалось проверить комплект Codex. Переустановите Eltex Developer Studio.',
      })
      return
    }
    try {
      const cached = await installations(await prepare(options.root))
      let keep = 0
      for (const item of cached) {
        if (signal.aborted) return
        if (keep >= 2) {
          await retire(dirname(item.file))
          continue
        }
        try {
          if ((await io.verifyBinary(item.file, signal)) !== item.version) continue
        } catch {
          continue
        }
        keep++
        if (!active || newer(item.version, active.version)) active = item
      }
    } catch {
      /* A read-only profile must not prevent use of the bundled CLI. */
    }
    if (active) emit({ phase: 'idle' })
    else emit({ phase: 'error', message: 'Не найден проверенный Codex CLI. Запустите проверку обновлений.' })
  }

  function init() {
    return (initial ??= initialize())
  }

  async function update() {
    await init()
    if (signal.aborted) return
    if (io.bundledOnly) {
      if (active) emit({ phase: 'ready', message: 'Codex обновляется вместе с Eltex Developer Studio.' })
      return
    }
    emit({ phase: 'checking' })
    let latest: string | undefined, stage: string | undefined
    let failure = 'Не удалось проверить обновления Codex. Проверьте подключение к интернету.'
    try {
      const release = await io.latestRelease(signal)
      latest = release.version
      if (active && !newer(latest, active.version)) {
        emit({ phase: 'ready', latest, message: 'Установлена актуальная версия Codex.' })
        return
      }
      signal.throwIfAborted()
      failure = 'Не удалось подготовить каталог обновлений Codex.'
      const folder = await prepare(options.root)
      stage = await mkdtemp(join(folder, '.partial-'))
      const progress = (received: number, total: number) =>
        emit({
          phase: 'downloading',
          latest,
          received,
          total,
          progress: Math.floor((92 * received) / total),
        })
      progress(0, release.size)
      failure = 'Не удалось загрузить Codex или проверить контрольную сумму.'
      await io.downloadRelease(release, stage, signal, progress)
      signal.throwIfAborted()
      failure = 'Не удалось проверить архив или подпись OpenAI.'
      emit({ phase: 'verifying', latest, progress: 94 })
      await io.extractRelease(stage, signal)
      const binary = join(stage, cli)
      if ((await io.verifyBinary(binary, signal)) !== latest) throw Error()
      signal.throwIfAborted()
      failure = 'Новая версия Codex не прошла проверку совместимости.'
      emit({ phase: 'installing', latest, progress: 97 })
      await options.probe(binary)
      signal.throwIfAborted()
      const path = join(folder, latest + '-' + basename(stage).slice(-6))
      failure = 'Не удалось установить обновление Codex.'
      await rename(stage, path)
      stage = undefined
      active = { version: latest, file: join(path, cli) }
      emit({ phase: 'ready', latest, progress: 100, message: 'Codex обновлён до ' + latest + '.' })
    } catch {
      emit({
        phase: 'error',
        latest,
        message: failure + (active ? ' Сохранена версия ' + active.version + '.' : ''),
      })
    } finally {
      if (stage) await rm(stage, { recursive: true, force: true }).catch(() => {})
    }
  }

  return {
    init,
    check() {
      return (checking ??= update().finally(() => {
        checking = undefined
      }))
    },
    close() {
      controller.abort()
    },
    state() {
      return { ...state }
    },
    binary() {
      if (!active || signal.aborted) throw Error('Codex CLI пока недоступен.')
      return active.file
    },
  }
}
