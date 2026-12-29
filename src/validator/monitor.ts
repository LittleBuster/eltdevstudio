import type { Firmware, ValidatorFilter } from '../validator-api.ts'
import { type ValidatorClient, ValidatorError } from './client.ts'
import { filename } from './download.ts'

type Revision = [id: number, uploaded: number, name: string]
export type MonitorSettings = {
  folder: string
  identity: string
  filter: ValidatorFilter
  catalog?: Revision[]
}

const uploaded = (file: Firmware) => Date.parse(file.created_at) || 0
const destination = (file: Firmware) => filename(file).normalize('NFC').toLowerCase()
const revision = (file: Firmware): Revision => [file.id, uploaded(file), destination(file)]

export function watchFiles(client: Pick<ValidatorClient, 'list'>, filter: ValidatorFilter, catalog?: Revision[]) {
  const match = { ...filter, latest: false }
  const limit = 100
  // "seen" suppresses repeat polls while a transfer is pending. Only the initial
  // catalog and committed downloads survive a restart, so an interrupted job is retried.
  const seen = new Map<number, number>()
  const committed = new Map<number, Revision>()
  const latest = new Map<string, Revision>()
  let dirty = false
  let initialized = catalog !== undefined
  let next = 2

  function record(row: Revision) {
    const [id, time, name] = row
    committed.set(id, row)
    const prior = latest.get(name)
    if (!prior || time > prior[1] || (time === prior[1] && id > prior[0])) latest.set(name, row)
  }

  if (catalog !== undefined && !Array.isArray(catalog))
    throw new ValidatorError('Повреждены данные мониторинга. Включите мониторинг заново.')
  for (const row of catalog ?? []) {
    if (!Array.isArray(row) || row.length !== 3 || !Number.isSafeInteger(row[0]) || row[0] <= 0 ||
      !Number.isSafeInteger(row[1]) || typeof row[2] !== 'string' || seen.has(row[0]))
      throw new ValidatorError('Повреждены данные мониторинга. Включите мониторинг заново.')
    seen.set(row[0], row[1])
    record(row)
  }

  async function poll(signal: AbortSignal) {
    // The API orders by descending ID. A new upload can keep an old ID, even
    // on a later page. Snapshot all pages once, then rotate through the tail.
    let rows = await client.list(match, 1, limit, signal)
    let page = next
    const changed = new Map<number, Firmware>()
    while (true) {
      signal.throwIfAborted()
      const count = changed.size
      for (const file of rows) {
        const previous = changed.get(file.id)
        const known = previous ? uploaded(previous) : seen.get(file.id)
        if (known === undefined || uploaded(file) > known) changed.set(file.id, file)
      }
      if (rows.length < limit) {
        page = 2
        break
      }
      if (!initialized && changed.size === count)
        throw new ValidatorError('Валидатор повторил страницу каталога. Повторим проверку позже.')
      if (initialized && page === next + 3) break
      rows = await client.list(match, page++, limit, signal)
    }
    next = page
    for (const file of changed.values()) seen.set(file.id, uploaded(file))
    if (!initialized) {
      for (const file of changed.values()) record(revision(file))
      initialized = true
      dirty = true
      return []
    }
    // Multiple uploads may share one flat TFTP filename. Publish the newest last.
    return Array.from(changed.values()).sort((a, b) => uploaded(a) - uploaded(b) || a.id - b.id)
  }

  function superseded(file: Firmware) {
    const time = uploaded(file)
    const prior = latest.get(destination(file))
    return (seen.get(file.id) ?? 0) > time ||
      !!prior && (prior[1] > time || (prior[1] === time && prior[0] > file.id))
  }

  return Object.assign(poll, {
    superseded,
    commit(file: Firmware) {
      record(revision(file))
      dirty = true
    },
    checkpoint(save: (rows: Revision[]) => void) {
      if (!dirty) return
      save(Array.from(committed.values()))
      dirty = false
    },
  })
}
