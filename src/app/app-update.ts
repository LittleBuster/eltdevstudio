import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import type { AppUpdate } from '../codex/api.ts'
import { macUpdateArch, prepareInstall, type MacArch } from './app-update-macos.ts'

const packageName = 'eltex-developer-studio'
const project = 'LittleBuster/eltdevstudio'
const latest = 'https://api.github.com/repos/' + project + '/releases/latest'
const versionPattern = /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/
const hosts = new Set([
  'https://release-assets.githubusercontent.com',
  'https://objects.githubusercontent.com',
])
const headers = { 'User-Agent': packageName }
type Options = {
  version: string
  appPath: string
  notify: (state: AppUpdate) => void
  canInstall: () => boolean
  quit: () => void
}
type Action = 'state' | 'check' | 'install' | 'dismiss'
type Release = { version: string; notes: string; url: string; size: number; sha256: string }
type Progress = (received: number) => void

function newer(a: string, b: string) {
  const x = a.split('.').map(Number),
    y = b.split('.').map(Number)
  return (x[0] - y[0] || x[1] - y[1] || x[2] - y[2]) > 0
}

export function parseAppRelease(info: unknown, installed: string, arch = macUpdateArch()): Release | null {
  const invalid = () => new Error('Не удалось проверить сведения о выпуске Eltex Developer Studio.')
  if (!arch) return null
  if (!info || typeof info !== 'object' || !versionPattern.test(installed)) throw invalid()
  const { tag_name: tag, body, draft, prerelease, assets } = info as Record<string, unknown>
  if (
    typeof tag !== 'string' ||
    !tag.startsWith('v') ||
    !versionPattern.test(tag.slice(1)) ||
    draft !== false ||
    prerelease !== false
  )
    throw invalid()
  const version = tag.slice(1)
  if (!newer(version, installed)) return null
  const suffix = '-' + version + '-' + arch + '.dmg'
  const name = packageName + suffix
  const url = 'https://github.com/' + project + '/releases/download/' + tag + '/' + name
  if (!Array.isArray(assets)) throw invalid()
  const matches = assets.filter((a) => a?.name === name)
  // Renaming the repository does not replace existing binaries. An old
  // release contains a different .app and cannot update this installation.
  if (!matches.length && assets.some(a => a?.name === 'SpiceBridge512' + suffix)) return null
  const asset = matches[0]
  if (
    matches.length !== 1 ||
    asset.browser_download_url !== url ||
    asset.state !== 'uploaded' ||
    !Number.isSafeInteger(asset.size) ||
    asset.size < 1 ||
    asset.size > 1024 * 1024 * 1024 ||
    typeof asset.digest !== 'string' ||
    !/^sha256:[0-9a-f]{64}$/.test(asset.digest)
  )
    throw invalid()
  return {
    version,
    url,
    sha256: asset.digest.slice(7),
    size: asset.size,
    notes: typeof body === 'string' ? body.trim().slice(0, 16000) : '',
  }
}

// Bound the decompressed bytes, even if a proxy omits the HTTP content length.
async function* bytes(response: Response, limit: number) {
  if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw Error('Некорректный ответ GitHub.')
  }
  const reader = response.body.getReader()
  let received = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if ((received += value.length) > limit) throw Error('Слишком большой ответ GitHub.')
      yield value
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

async function check(version: string, signal: AbortSignal, arch: MacArch) {
  const res = await fetch(latest, {
    headers: { ...headers, Accept: 'application/vnd.github+json' },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
  })
  if (res.status === 404) {
    await res.body?.cancel()
    return null
  }
  const chunks: Uint8Array[] = []
  for await (const chunk of bytes(res, 2 * 1024 * 1024)) chunks.push(chunk)
  return parseAppRelease(JSON.parse(Buffer.concat(chunks).toString('utf8')), version, arch)
}

async function download(release: Release, path: string, abort: AbortSignal, progress: Progress) {
  const signal = AbortSignal.any([abort, AbortSignal.timeout(900000)])
  let res = await fetch(release.url, { redirect: 'manual', signal, headers })
  if (res.status === 302) {
    await res.body?.cancel()
    const to = new URL(res.headers.get('location') ?? '')
    if (!hosts.has(to.origin) || to.username || to.password || to.hash)
      throw Error('Недопустимый адрес загрузки.')
    res = await fetch(to, { redirect: 'error', signal, headers })
  }
  const hash = createHash('sha256')
  let received = 0,
    last = 0
  async function* content() {
    for await (const part of bytes(res, release.size)) {
      hash.update(part)
      received += part.length
      if (Date.now() - last >= 120) {
        last = Date.now()
        progress(received)
      }
      yield part
    }
  }
  // An invalid first chunk can abort the pipeline before an asynchronous
  // stream open finishes. Never create the DMG after staging cleanup starts.
  const file = await open(path, 'wx', 0o600)
  await pipeline(content(), file.createWriteStream(), { signal })
  if (received !== release.size || hash.digest('hex') !== release.sha256)
    throw Error('Контрольная сумма образа не совпала.')
  progress(received)
}

export function createAppUpdater(options: Options, prepare = prepareInstall, arch = macUpdateArch()) {
  const { version, appPath } = options
  const control = new AbortController()
  const { signal } = control
  let release: Release | null = null
  let state: AppUpdate = { phase: 'idle', version }
  let busy = false
  function emit(next: Omit<AppUpdate, 'version'>) {
    if (signal.aborted) return
    state = { version, ...next }
    options.notify({ ...state })
  }
  async function install(build: Release) {
    const details = { latest: build.version, notes: build.notes }
    const wait = () =>
      emit({
        phase: 'available',
        ...details,
        message: 'Дождитесь завершения операций Codex, Buffer512 и передачи файлов, затем повторите установку.',
      })
    if (!options.canInstall()) {
      wait()
      return
    }
    if (!appPath) {
      emit({
        phase: 'error',
        message: 'Для установки обновлений запустите Eltex Developer Studio из папки «Программы».',
      })
      return
    }
    let failure =
      'Не удалось подготовить обновление. Перенесите приложение в «Программы» и проверьте права на запись.'
    let job: Awaited<ReturnType<typeof prepare>> | undefined
    try {
      const progress = (received: number) =>
        emit({
          phase: 'downloading',
          latest: build.version,
          received,
          total: build.size,
          progress: Math.floor((90 * received) / build.size),
        })
      progress(0)
      job = await prepare(appPath, version, signal)
      signal.throwIfAborted()
      failure = 'Не удалось загрузить обновление или подтвердить контрольную сумму DMG.'
      await download(build, job.path, signal, progress)
      signal.throwIfAborted()
      emit({ phase: 'verifying', latest: build.version, progress: 92 })
      failure = 'Не удалось подтвердить подпись, версию или совместимость Eltex Developer Studio с этим Mac.'
      await job.verify(build.version)
      signal.throwIfAborted()
      if (!options.canInstall()) {
        wait()
        return
      }
      failure = 'Не удалось запустить установку. Текущая версия сохранена.'
      emit({ phase: 'installing', latest: build.version, progress: 98 })
      await job.start()
      job = undefined // The detached installer now owns the private staging directory.
      emit({
        phase: 'installing',
        latest: build.version,
        progress: 100,
        message: 'Eltex Developer Studio перезапускается…',
      })
      options.quit()
    } catch {
      emit({ phase: 'error', ...details, message: failure })
    } finally {
      await job?.dispose().catch(() => {})
    }
  }

  return {
    async request(action: Action): Promise<AppUpdate> {
      if (signal.aborted || busy || state.phase === 'installing') return { ...state }
      if (!arch) {
        return { ...state, message: 'Для этой платформы скачайте обновление из выпусков Eltex Developer Studio на GitHub.' }
      }
      busy = true
      try {
        if (action === 'dismiss') {
          release = null
          emit({ phase: 'idle' })
        } else if (action === 'check') {
          release = null
          emit({ phase: 'checking' })
          try {
            release = await check(version, signal, arch)
            if (release) emit({ phase: 'available', latest: release.version, notes: release.notes })
            else emit({ phase: 'current', message: 'Новых выпусков Eltex Developer Studio нет.' })
          } catch {
            emit({ phase: 'error', message: 'Не удалось проверить обновления Eltex Developer Studio на GitHub.' })
          }
        } else if (action === 'install' && release && state.phase === 'available') await install(release)
      } finally {
        busy = false
      }
      return { ...state }
    },
    close() {
      control.abort()
    },
  }
}
