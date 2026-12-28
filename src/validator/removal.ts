import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { Firmware, ValidatorRemoval } from '../validator-api.ts'
import { CertificateRequired, ValidatorError, type ValidatorClient } from './client.ts'

type Source = Pick<ValidatorClient, 'list' | 'remove' | 'actionStatus'>
const ownVersions = { search: '', validator: '', all: false, latest: false }
const pageSize = 100

// Keep the full set of approved IDs in the main process. The renderer can
// confirm this specific plan, but cannot add targets or supply a server path.
export function removalPlan(all: boolean) {
  const state: ValidatorRemoval = {
    phase: 'preparing', token: randomUUID(), all, total: 0, size: 0, preview: [],
    removed: 0, failed: 0, uncertain: 0,
  }
  return { state, ids: new Set<number>(), abort: new AbortController() }
}
export type RemovalPlan = ReturnType<typeof removalPlan>

export async function collectFiles(plan: RemovalPlan, client: Source, selected: Firmware | undefined, progress: () => void) {
  const { state, ids, abort: { signal } } = plan
  if (state.all ? selected !== undefined : !selected)
    throw new ValidatorError('Обновите список прошивок и повторите выбор.')
  let owner: string | undefined
  // Finish paging before deleting anything. Otherwise every deletion shifts
  // later pages and a path-based delete could remove versions uploaded later.
  for (let page = 1; ; page++) {
    const rows = selected ? [selected] : await client.list(ownVersions, page, pageSize, signal)
    signal.throwIfAborted()
    for (const file of rows) {
      owner ??= file.user
      if (state.all && (!owner.trim() || file.user !== owner))
        throw new ValidatorError('Не удалось проверить владельца файлов. Очистка отменена.')
      if (ids.has(file.id)) throw new ValidatorError('Каталог изменился. Подготовьте список для удаления заново.')
      ids.add(file.id)
      state.total++
      state.size += file.size
      if (state.preview.length < 5) state.preview.push(file)
    }
    if (selected || rows.length < pageSize) return
    progress()
  }
}

export async function executeRemoval(plan: RemovalPlan, client: Source, progress: () => void, interval = 2000) {
  const { state, ids, abort: { signal } } = plan
  const queue = ids.values()
  const deleted = new Set<number>()
  async function worker() {
    while (!state.stopped && !signal.aborted) {
      const { value: id, done } = queue.next()
      if (done) return
      let action: number | undefined
      try {
        action = await client.remove(id, signal)
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)])
        while (true) {
          deadline.throwIfAborted()
          const status = await client.actionStatus(action, deadline)
          if (status === 'success') {
            deleted.add(id)
            state.removed++
            break
          }
          if (status === 'error') {
            state.failed++
            state.message ??= 'Валидатор не смог удалить файл №' + id + ' (операция №' + action + ').'
            break
          }
          await wait(interval, undefined, { signal: deadline })
        }
      } catch (e) {
        if (signal.aborted) return
        // A missing response does not imply failure. Never retry a DELETE or
        // count a queued, unconfirmed action as a successful deletion.
        const rejected = action === undefined && e instanceof ValidatorError &&
          (e instanceof CertificateRequired || (e.status !== undefined && e.status < 500))
        if (rejected) state.failed++
        else state.uncertain++
        const detail = e instanceof CertificateRequired ? 'Проверьте сертификат и обновите список.'
          : e instanceof ValidatorError ? e.message : 'Обновите список для проверки результата.'
        state.message ??= (action ? 'Операция №' + action : 'Файл №' + id) + '. ' + detail
        if (state.all && !(rejected && e.status === 404)) state.stopped = true
      }
      progress()
    }
  }
  // Stopping prevents new submissions. Already accepted actions still need
  // their final statuses, even when the user has left the Validator tab.
  await Promise.all(Array.from({ length: Math.min(4, ids.size) }, worker))
  return deleted
}
