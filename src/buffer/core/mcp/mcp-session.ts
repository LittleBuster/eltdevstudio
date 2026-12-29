import { randomBytes } from 'node:crypto'
import { maxMessageBytes } from '../transfer/text-capacity.ts'
import { setTimeout as pause } from 'node:timers/promises'
import { createClient, exchange, stop, decode, mcpTimeout, type ExchangeContext, type LinkOptions } from './mcp-link.ts'
import { validate, sessionTools, sessionChanges } from '../tools/mcp-tools.ts'
import { allTools, hasResult } from '../tools/dev-tools.ts'
import { validateSnapshot, querySnapshot, type SnapshotFiles } from '../tools/project.ts'
import { createActivity, describe } from './mcp-activity.ts'
import { sendChange, isChange } from './mcp-change.ts'
import { createEditClient, UnknownOutcome } from './mcp-edits.ts'

import type { Board, Services, SessionClient, Call } from '../types.ts'
import type { ToolArgs } from '../tools/tool-types.ts'

export type SessionOptions = LinkOptions &
  Partial<Pick<Services, 'vault' | 'activity' | 'indexMonitor'>> & {
    viewer?(): Promise<string>
    snapshotOnly?: boolean
    sessionEditsOnly?: boolean
    boundProject?: boolean
  }
type Report = Parameters<Call>[3]
type Snapshot = { created: number; files: SnapshotFiles }

const validVersion = (s: unknown): s is string => typeof s === 'string' && /^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(s)
const mismatch = () => Error('Ответ не соответствует приглашению. Начни обмен заново.')
function createSessionClient(board: Board, options: SessionOptions = {}): SessionClient {
  const { timing = {}, store, vault, viewer = async () => 'unknown', activity = createActivity() } = options
  const single = createClient(board, options)
  const edits = createEditClient(board, options)
  // Keep hadSaved set if another client removes the saved snapshot. A read
  // must not silently switch to the clipboard after that external deletion.
  let live: Snapshot | undefined,
    lastContact: string | undefined,
    hadSaved = false
  async function snapshot(): Promise<Snapshot | undefined> {
    if (live) return live
    const saved = await vault?.load()
    if (!saved) return
    if (saved.v !== 1 || !Number.isSafeInteger(saved.created) || saved.created < 1) throw mismatch()
    validateSnapshot(saved.files)
    hadSaved = true
    return saved
  }
  function contact(version: string) {
    lastContact = 'Buffer512 ' + version + ' · ' + new Date().toISOString()
  }
  async function recognize(ctx: ExchangeContext, report: Report) {
    if (board.backend === 'missing') throw Error('Нет связи с гостевым агентом SPICE.')
    const check = ctx.op === 'check'
    const pattern = check ? /^B512 CHECK ([-_A-Za-z0-9]{16})$/ : /^B512 SHARE ([-_A-Za-z0-9]{16})$/
    const hint = check
      ? 'На Ubuntu нажми «MCP → Проверить связь».'
      : 'На Ubuntu выбери «Сессия проекта» и нажми «Поделиться снимком».'
    report(hint)
    const until = Date.now() + (timing.invite ?? (check ? mcpTimeout : 45000))
    do {
      ctx.signal.throwIfAborted()
      const m = pattern.exec((await board.read(512)).trim())
      if (m) {
        ctx.id = m[1]
        return
      }
      await pause(timing.invitePoll ?? 150, undefined, { signal: ctx.signal })
    } while (Date.now() < until)
    throw Error('Приглашение не получено. ' + hint + ' Проверь канал SPICE в Eltex Developer Studio.')
  }
  async function accept(op: 'check' | 'share', abort: AbortSignal, report: Report) {
    // Leave time for the handshake and final receipt after a late invitation.
    const timeout = timing.total ?? (op === 'check' ? mcpTimeout + 35000 : null)
    const signal = timeout === null ? abort : AbortSignal.any([abort, AbortSignal.timeout(timeout)])
    const ctx: ExchangeContext = { board, store, platform: 'darwin', timing, op, signal }
    // Buffer512 uses the SHARE correlation tag to detect .cts/.mts support.
    // Keep H512's 16-character format and leave CHECK unmarked.
    const nonce = op === 'share' ? 'TS1_' + randomBytes(9).toString('base64url') : randomBytes(12).toString('base64url')
    const receipt = (ok: boolean, stored = false) => exchange(ctx, 'K512', JSON.stringify({ v: 1, nonce, ok, stored }))
    try {
      await recognize(ctx, report)
      ctx.connected = true
      await exchange(ctx, 'H512', JSON.stringify({ v: 1, op, nonce }))
      const check = op === 'check'
      report(check ? 'Ожидаю ответ приложения Ubuntu…' : 'Принимаю снимок проекта…')
      const fields = ['op', 'nonce', 'version']
      if (!check) fields.push('saved', 'files')
      const reply = decode(await exchange(ctx, 'J512'), fields, check ? 512 : maxMessageBytes)
      if (reply.op !== op || reply.nonce !== nonce || !validVersion(reply.version)) throw mismatch()
      contact(reply.version)
      if (check) {
        await receipt(true)
        return 'Ubuntu ответила · ' + lastContact + '. Связь по каналу SPICE подтверждена.'
      }
      const { files, saved } = reply
      try {
        if (typeof saved !== 'boolean' || !validateSnapshot(files)) throw mismatch()
        const created = Date.now()
        signal.throwIfAborted()
        if (saved) {
          if (!vault) throw Error('Для сохранения запусти MCP из приложения на Mac.')
          await vault.save({ v: 1, created, files }, signal)
          live = undefined
        } else {
          if (await vault?.load())
            throw Error(
              'Сначала закрой сохранённый проект командой close_project или включи «Запомнить проект» на Ubuntu.',
            )
          signal.throwIfAborted()
          live = { files, created }
        }
        hadSaved = saved
      } catch (e) {
        // A completed negative receipt is terminal. STOP would overwrite its
        // final frame before the other side can display the actual reason.
        if (!signal.aborted)
          await receipt(false)
            .then(() => {
              ctx.connected = false
            })
            .catch(() => {})
        throw e
      }
      let warning = ''
      try {
        await receipt(true, saved)
      } catch {
        warning = ' Ubuntu могла не получить подтверждение. Проверь состояние сессии.'
      }
      return (
        'Снимок принят · файлов ' +
        files.length +
        (saved ? ' · сохранён на Mac.' : ' · в памяти до закрытия проекта или выхода из MCP.') +
        ' Чтение и поиск локальные. Для изменений повтори передачу.' +
        warning
      )
    } catch (e) {
      if (signal.aborted) {
        await stop(ctx)
        throw Error(abort.aborted ? 'Запрос отменён.' : 'Время обмена истекло.')
      }
      if (ctx.id) await stop(ctx)
      throw e
    }
  }

  // The host may outlive its stdio peer or lose the pinned SPICE tab.
  // Never reuse a grant, snapshot in memory or index lease after disconnect.
  const lifetime = new AbortController()
  function invoke(name: string, args?: ToolArgs, signal?: AbortSignal, report?: Report): Promise<string>
  function invoke(
    name: '__studio_folders',
    args: ToolArgs,
    signal: AbortSignal,
    report: undefined,
    studio: true,
  ): ReturnType<SessionClient['folders']>
  function invoke(
    name: '__studio_select',
    args: ToolArgs,
    signal: AbortSignal,
    report: undefined,
    studio: true,
  ): Promise<void>
  function invoke(
    name: 'vm_speed_test',
    args: ToolArgs,
    signal: AbortSignal,
    report: Report,
    studio: true,
  ): Promise<string>
  async function invoke(
    name: string,
    args: ToolArgs = {},
    signal?: AbortSignal,
    report: Report = () => {},
    studio = false,
  ): Promise<string | void | Awaited<ReturnType<SessionClient['folders']>>> {
    lifetime.signal.throwIfAborted()
    const abort = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
    const event = activity.begin(describe(name), allTools.find((tool) => tool.name === name)?.name)
    try {
      const probe = edits.suspend()
      if (probe) await probe
      if (abort.aborted) throw Error('Запрос отменён.')
      const sessionTool = sessionTools.some((t) => t.name === name)
      let result
      if (studio && name === 'vm_speed_test') {
        result = await edits.speedTest(abort, report)
      } else if (
        studio ||
        name === 'start_edit_session' ||
        name === 'end_edit_session' ||
        hasResult(name) ||
        sessionChanges.some((t) => t.name === name) ||
        (isChange(name) && (edits.active() || options.sessionEditsOnly))
      ) {
        result = await edits.call(name, args, abort, report, event)
      } else if (isChange(name)) {
        result = await sendChange(board, options, name, args, abort, report, event)
      } else if (sessionTool) {
        if (!args || Object.getPrototypeOf(args) !== Object.prototype || Object.keys(args).length)
          throw Error('Команда не принимает параметры.')
        if (name === 'project_status') {
          const status = await viewer()
          const local =
            status === 'detected' ? 'обнаружен' : status === 'not_seen' ? 'не обнаружен' : 'не удалось проверить'
          const current = options.boundProject ? null : await snapshot()
          const details = options.boundProject
            ? 'Открыта привязанная папка ВМ. Используй project_tree, read_source и search_code.'
            : current
              ? 'Снимок · файлов ' +
                current.files.length +
                ' · ' +
                new Date(current.created).toISOString() +
                (current === live ? ' · в памяти MCP' : ' · сохранён на Mac')
              : 'Активного снимка нет.'
          const hint = edits.active()
            ? ''
            : ' Последний ответ Ubuntu в этом процессе · ' +
              (lastContact || 'пока нет') +
              '. Для проверки сейчас используй check_connection.'
          result = 'Канал SPICE на Mac · ' + local + '.' + hint + '\n' + details + '\n' + edits.status()
        } else if (name === 'close_project') {
          if (vault) await vault.forget()
          hadSaved = false
          live = undefined
          result = 'Снимок закрыт. Сохранённая копия на Mac удалена. Исходники на Ubuntu не изменены.'
        } else result = await accept(name === 'check_connection' ? 'check' : 'share', abort, report)
      } else {
        validate(name, args)
        const current = await snapshot()
        abort.throwIfAborted()
        if (!current && options.snapshotOnly)
          throw Error('Включён режим «Только снимок». Открой проект через open_project.')
        if (!current && hadSaved)
          throw Error(
            'Снимок закрыт. Прими новый через open_project или перейди к разовым запросам через close_project.',
          )
        event.rename((current ? 'Снимок · ' : 'Ubuntu · ') + describe(name, args))
        result = current ? querySnapshot(current.files, name, args) : await single(name, args, abort, report)
      }
      event.finish()
      return result
    } catch (e) {
      // Lower layers can turn a signal timeout into a generic cancellation.
      // The combined signal retains the first reason, including a real STOP.
      if (abort.aborted && abort.reason?.name === 'TimeoutError') {
        const error = Error('Истекло время ожидания ответа Buffer512. Итог операции неизвестен.', { cause: e })
        event.finish('error', error.message)
        throw e instanceof UnknownOutcome ? e : error
      }
      if (abort.aborted || (e instanceof Error && /отменён|отклонил/.test(e.message))) event.finish('cancelled')
      else event.finish('error', e instanceof Error ? e.message : undefined)
      throw e
    } finally {
      if (lifetime.signal.aborted) {
        live = undefined
        edits.close()
      } else edits.resume()
    }
  }
  // Studio controls and signed tool calls share one register and one grant.
  // Only local methods can route private controls to the edit client.
  let queue: Promise<void> | undefined
  function enqueue<T>(task: () => Promise<T>) {
    const result = queue ? queue.then(task) : task()
    const next = result.then(release, release)
    function release() {
      if (queue === next) queue = undefined
    }
    queue = next
    return result
  }
  function call(name: string, args?: ToolArgs, signal?: AbortSignal, report?: Report) {
    return enqueue(() => invoke(name, args, signal, report))
  }
  call.folders = (signal: AbortSignal) => enqueue(() => invoke('__studio_folders', {}, signal, undefined, true))
  call.selectFolder = (id: string, signal: AbortSignal) =>
    enqueue(() => invoke('__studio_select', { id }, signal, undefined, true))
  call.speedTest = (signal: AbortSignal, report: Report) =>
    enqueue(() => invoke('vm_speed_test', {}, signal, report, true))
  call.active = edits.active
  call.access = edits.access
  call.owns = edits.owns
  call.accept = edits.accept
  call.heartbeat = edits.heartbeat
  call.revoke = edits.revoke
  call.close = () => {
    lifetime.abort()
    edits.close()
    live = undefined
  }
  return call
}
export { createSessionClient }
