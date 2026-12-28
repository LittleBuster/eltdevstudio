import type { Firmware, ValidatorFilter } from '../validator-api.ts'
import type { ValidatorClient } from './client.ts'

// /files is paginated, newest id first. Always check the head, then rotate
// through older pages to catch delayed approvals without an unbounded poll.
export function watchFiles(client: Pick<ValidatorClient, 'list'>, filter: ValidatorFilter) {
  const match = { ...filter, latest: false }
  const limit = 100
  const seen = new Set<number>()
  let baseline = false
  let floor = 0
  let next = 2

  return async (signal: AbortSignal) => {
    const first = await client.list(match, 1, limit, signal)
    if (!baseline) {
      // Older records can surface when newer versions are deleted. Only
      // consider ids in the initial window or newer than that window.
      if (first.length === limit) floor = first.at(-1)!.id
      for (const file of first) seen.add(file.id)
      baseline = true
      return []
    }
    const found = new Map<number, Firmware>()
    let page = next, rows = first
    while (true) {
      for (const file of rows) {
        if (file.id >= floor && !seen.has(file.id)) found.set(file.id, file)
      }
      if (rows.length < limit || rows.at(-1)!.id <= floor) {
        page = 2
        break
      }
      if (page === next + 3) break
      rows = await client.list(match, page++, limit, signal)
    }
    signal.throwIfAborted()
    next = page
    for (const id of found.keys()) seen.add(id)
    return Array.from(found.values()).sort((a, b) => a.id - b.id)
  }
}
