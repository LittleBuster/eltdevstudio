// A separate one-shot invitation is required even if a snapshot is open.
// The return channel carries one fixed status and a correlation nonce, never
// file contents, a preview, local error strings or the selected directory.
import { randomBytes } from 'node:crypto'
import { maxMessageBytes as LIMIT } from '../transfer/text-capacity.ts'
import { setTimeout as pause } from 'node:timers/promises'
import { validateChange, changeTools } from '../tools/mcp-tools.ts'
import type { Activity, Board, Call } from '../types.ts'
import type { ToolArgs } from '../tools/tool-types.ts'
import { exchange, stop, decode, type ExchangeContext, type LinkOptions } from './mcp-link.ts'
const token = () => randomBytes(12).toString('base64url')
const isChange = (name: string) => changeTools.some((t) => t.name === name)
const statuses: Record<string, string> = {
  applied: 'Изменение применено на Ubuntu. Для чтения изменений обнови снимок проекта.',
  declined: 'Пользователь отклонил изменение на Ubuntu.',
  rejected: 'Изменение не удалось подготовить. Проверь путь и содержимое на Ubuntu.',
  failed: 'Ubuntu не смогла завершить изменение. Проверь проект перед повтором.',
  expired: 'Время подтверждения истекло. Изменение не применено.',
}
const uncertain = 'Подтверждение не получено. Проверь состояние файла на Ubuntu перед повтором.'
async function sendChange(
  board: Board,
  { store, timing = {} }: LinkOptions,
  name: string,
  args: ToolArgs,
  abort: AbortSignal,
  report: Parameters<Call>[3],
  event: Activity,
) {
  if (!isChange(name)) throw Error('Операция недоступна в разовом режиме.')
  const summary = validateChange(name, args)
  event.rename(summary)
  const nonce = token()
  const data = JSON.stringify({ v: 1, nonce, name, args })
  if (Buffer.byteLength(data) > LIMIT)
    throw Error('Недостаточно памяти для передачи запроса. Раздели изменения на части.')
  if (board.backend === 'missing') throw Error('Нет связи с гостевым агентом SPICE.')
  const signal = timing.total === undefined ? abort : AbortSignal.any([abort, AbortSignal.timeout(timing.total)])
  const ctx: ExchangeContext = { board, store, timing, signal, platform: 'darwin', op: 'change' }
  const hint = 'На Ubuntu открой MCP, выбери папку и нажми «Принять правку».'
  report(hint)
  const until = Date.now() + (timing.invite ?? 45000)
  try {
    do {
      signal.throwIfAborted()
      const m = /^B512 CHANGE ([-_A-Za-z0-9]{16})$/.exec((await board.read(512)).trim())
      if (m) {
        ctx.id = m[1]
        break
      }
      await pause(timing.invitePoll ?? 180, undefined, { signal })
    } while (Date.now() < until)
    if (!ctx.id) throw Error(hint)
    ctx.connected = true
    await exchange(ctx, 'W512', data)
    report('Сверь правку на Ubuntu и нажми «Применить» или «Отклонить».')
    let receipt
    try {
      receipt = decode(await exchange(ctx, 'R512'), ['nonce', 'status'], 512)
    } catch {
      throw Error(uncertain)
    }
    const { status } = receipt
    if (receipt.nonce !== nonce || typeof status !== 'string' || !Object.hasOwn(statuses, status))
      throw Error(uncertain)
    if (status !== 'applied') throw Error(statuses[status])
    return statuses.applied
  } catch (e) {
    if (signal.aborted) {
      await stop(ctx)
      throw Error(ctx.connected ? uncertain : 'Запрос отменён.')
    }
    throw e
  }
}

export { isChange, sendChange }
