// This module only handles release metadata. Never pass it clipboard data.
import type { UpdateState } from '../../api.ts'

type Options = { request?: (url: string, options: RequestInit) => Promise<Response>; timeout?: number }
type Request = { seq?: number; action: string; text?: string }
type Pending = { controller: AbortController; promise: Promise<UpdateState> }
const API = 'https://api.github.com/repos/LittleBuster/eltdevstudio/releases'
const versionPattern = /^v?(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/
function parse(value: unknown) {
  return typeof value === 'string' && versionPattern.exec(value)?.slice(1).map(Number)
}
function newer(tag: string, current: string) {
  const a = parse(tag),
    b = parse(current)
  if (!a || !b) throw new Error('Bad version')
  const i = a.findIndex((v, i) => v !== b[i])
  return i >= 0 && a[i] > b[i]
}

async function metadata(response: Response): Promise<unknown> {
  if (!response.body) throw Error('Empty response')
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if ((size += value.length) > 1024 * 1024) {
        await reader.cancel()
        throw Error('Large response')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function createUpdates(current: string, { request = globalThis.fetch, timeout = 6000 }: Options = {}) {
  if (!parse(current)) throw new Error('Invalid local version')
  let secret = '',
    pending: Pending | null = null
  const empty = 'Обновления можно проверить без входа в GitHub.'
  const state = (status: string, message: string, latest?: string): UpdateState => ({
    current,
    status,
    message,
    latest,
    authorized: !!secret,
  })
  let info = state('signed-out', empty)
  async function check(signal: AbortSignal) {
    const get = (path: string) =>
      request(API + path, {
        method: 'GET',
        redirect: 'error',
        signal,
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'eltex-developer-studio/' + current,
          ...(secret ? { Authorization: 'Bearer ' + secret } : {}),
        },
      })
    let r = await get('/latest')
    if (r.status === 404) {
      // Private repositories and repositories with no releases can both return 404.
      await r.body?.cancel()
      r = await get('?per_page=1')
      if (r.ok) {
        const list = await metadata(r)
        if (!Array.isArray(list)) throw Error('Bad response')
        return state('empty', 'Стабильных выпусков пока нет.')
      }
    }
    if (!r.ok) {
      await r.body?.cancel()
      if (r.status === 429 || (r.status === 403 && r.headers.get('x-ratelimit-remaining') === '0'))
        return state('error', 'Лимит запросов GitHub исчерпан. Повтори проверку позже.')
      if (!secret) return state('error', 'GitHub не смог вернуть сведения об обновлении.')
      if ([401, 403, 404].includes(r.status))
        return state('unauthorized', 'Проверь срок действия токена и доступ на чтение к LittleBuster/eltdevstudio.')
      return state('error', 'GitHub не смог вернуть сведения об обновлении.')
    }
    const result = await metadata(r)
    if (
      !result ||
      typeof result !== 'object' ||
      !('draft' in result) ||
      result.draft !== false ||
      !('prerelease' in result) ||
      result.prerelease !== false ||
      !('tag_name' in result) ||
      typeof result.tag_name !== 'string' ||
      !parse(result.tag_name)
    )
      return state('error', 'Неверный формат версии на GitHub.')
    const latest = result.tag_name.replace(/^v/, '')
    return newer(latest, current)
      ? state('available', 'Доступна версия ' + latest + '.', latest)
      : state('current', 'Установлена актуальная версия ' + current + '.', latest)
  }
  function stop() {
    pending?.controller.abort()
    pending = null
    secret = ''
    info = state('signed-out', empty)
  }
  function refresh() {
    if (pending) return pending.promise
    info = state('checking', 'Проверяем GitHub…')
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)])
    const promise = check(signal)
      .catch(() => state('offline', 'Не удалось проверить обновления. Проверь подключение к GitHub.'))
      .then((result) => {
        if (pending?.controller !== controller) return info
        pending = null
        if (result.status === 'unauthorized') {
          secret = ''
          result.authorized = false
        }
        info = result
        return info
      })
    pending = { controller, promise }
    return promise
  }
  return async function handle({ seq, action, text }: Request) {
    if (action === 'updateLogout') stop()
    if (action === 'updateLogin') {
      stop()
      if (typeof text === 'string' && /^github_pat_[A-Za-z0-9_]{20,244}$/.test(text)) secret = text
      else info = state('unauthorized', 'Нужен fine-grained токен GitHub для этого репозитория.')
    }
    if (action === 'updates' || (action === 'updateLogin' && secret)) await refresh()
    return { seq, update: { ...info } }
  }
}
export { createUpdates, newer }
