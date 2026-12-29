import { isUtf8 } from 'node:buffer'
import { maxMessageBytes as LIMIT } from '../transfer/text-capacity.ts'
import {
  attachmentTool,
  parseScreen,
  screenTool,
  validAttachmentArgs,
  validInput,
  vmInputTool,
  vmSpeedTestTool,
} from '../../screen.ts'
import type { Readable, Writable } from 'node:stream'
import type { Call } from '../types.ts'
import type { ToolArgs } from '../tools/tool-types.ts'

type RpcID = number | string
type Request = { name: string; arguments: ToolArgs }
type Job = {
  id: RpcID
  controller: AbortController
  timer?: NodeJS.Timeout
  next?: { id: RpcID; params: Request; token?: RpcID }
}
type ServerOptions = {
  version: string
  tools: readonly { name: string }[]
  call: Call
  input?: Readable & { unref?: () => void }
  output?: Writable
}
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const object = (x: unknown): x is ToolArgs => x !== null && typeof x === 'object' && !Array.isArray(x)
const identifier = (x: unknown): x is RpcID => typeof x === 'string' || Number.isSafeInteger(x)
const toolResult = (text: string, isError = false) => ({ content: [{ type: 'text', text }], isError })

// Each stdio session owns one transport. Keep reading during a call so the
// client can cancel it or ping the server while waiting for approval.
function serveMcp({ version, tools, call, input = process.stdin, output = process.stdout }: ServerOptions) {
  let phase: 'new' | 'negotiated' | 'ready' = 'new',
    active: Job | null = null,
    closed = false
  const { promise, resolve } = Promise.withResolvers<void>()
  function cancel() {
    if (!active) return
    clearInterval(active.timer)
    active.controller.abort()
  }
  function close() {
    if (closed) return
    closed = true
    cancel()
    input.pause()
    input.off('data', consume)
    input.unref?.()
    output.off('drain', resume)
    resolve()
  }
  function resume() {
    if (!closed) input.resume()
  }
  function send(msg: ToolArgs) {
    if (closed) return
    try {
      if (!output.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')) input.pause()
    } catch {
      close()
    }
  }
  const fail = (id: RpcID | null, code: number, message: string) => send({ id, error: { code, message } })
  const invalid = (id: RpcID) => fail(id, -32602, 'Некорректные параметры запроса.')

  async function invoke(id: RpcID, params: Request, progressToken?: RpcID) {
    const job: Job = { id, controller: new AbortController() }
    active = job
    const signal = job.controller.signal
    const screen = params.name === screenTool.name
    const attachment = params.name === attachmentTool.name
    const image = screen || (attachment && params.arguments.mode === 'page')
    let progress = 0,
      last = -Infinity,
      stage = screen
        ? 'Запрашиваю снимок экрана ВМ.'
        : params.name === vmInputTool.name
          ? 'Управляю виртуальной машиной.'
          : params.name === vmSpeedTestTool.name
            ? 'Измеряю скорость канала Studio ↔ Buffer512 по SPICE.'
            : attachment
              ? 'Читаю вложение чата.'
              : 'Ожидаю ответ в «Buffer512» на Ubuntu.'
    function report(message?: string) {
      if (progressToken === undefined || active !== job || signal.aborted || closed) return
      if (typeof message === 'string' && message) stage = message.slice(0, 240)
      if (performance.now() - last < 250 || output.writableNeedDrain) return
      last = performance.now()
      send({ method: 'notifications/progress', params: { progressToken, progress: ++progress, message: stage } })
    }
    if (progressToken !== undefined) {
      job.timer = setInterval(report, 10000)
      report()
    }
    let result
    try {
      signal.throwIfAborted()
      const text = await call(params.name, params.arguments, signal, report)
      if (typeof text !== 'string') throw Error('Неверный формат ответа.')
      result = image ? { content: [{ type: 'image', ...parseScreen(text) }], isError: false } : toolResult(text)
    } catch (e) {
      result = toolResult((e instanceof Error && e.message) || 'Запрос не выполнен.', true)
    } finally {
      clearInterval(job.timer)
      active = null
    }
    if (!signal.aborted) send({ id, result })
    else if (!closed && job.next) void invoke(job.next.id, job.next.params, job.next.token)
  }

  function dispatch(msg: unknown) {
    if (
      !object(msg) ||
      msg.jsonrpc !== '2.0' ||
      typeof msg.method !== 'string' ||
      'result' in msg ||
      'error' in msg ||
      (msg.id !== undefined && !identifier(msg.id))
    )
      return fail(null, -32600, 'Invalid Request')
    const { id, method, params = {} } = msg
    if (id === undefined) {
      if (!object(params)) return
      if (method === 'notifications/initialized' && phase === 'negotiated') phase = 'ready'
      if (
        method === 'notifications/cancelled' &&
        active &&
        (params.reason === undefined || typeof params.reason === 'string')
      ) {
        if (params.requestId === active.id) cancel()
        else if (active.next && params.requestId === active.next.id) active.next = undefined
      }
      return
    }
    if (active?.id === id || active?.next?.id === id) return fail(id, -32600, 'Duplicate request ID')
    if (!object(params) || ('_meta' in params && !object(params._meta))) return invalid(id)
    if (method === 'ping') return send({ id, result: {} })
    if (method === 'initialize') {
      if (phase !== 'new') return fail(id, -32600, 'Already initialized')
      const { protocolVersion, capabilities, clientInfo } = params
      if (
        typeof protocolVersion !== 'string' ||
        !protocolVersion ||
        !object(capabilities) ||
        !object(clientInfo) ||
        typeof clientInfo.name !== 'string' ||
        typeof clientInfo.version !== 'string'
      )
        return invalid(id)
      phase = 'negotiated'
      return send({
        id,
        result: {
          protocolVersion: versions.includes(protocolVersion) ? protocolVersion : versions[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'spicebridge512', version },
        },
      })
    }
    if (phase !== 'ready') return fail(id, -32002, 'Server not initialized')
    if (method === 'tools/list') return 'cursor' in params ? invalid(id) : send({ id, result: { tools } })
    if (method !== 'tools/call') return fail(id, -32601, 'Method not found')
    const token = object(params._meta) ? params._meta.progressToken : undefined
    const args = 'arguments' in params ? params.arguments : {}
    if (
      typeof params.name !== 'string' ||
      !tools.some((t) => t.name === params.name) ||
      !object(args) ||
      ((params.name === screenTool.name || params.name === vmSpeedTestTool.name) && Object.keys(args).length) ||
      (params.name === vmInputTool.name && !validInput(args)) ||
      (params.name === attachmentTool.name && !validAttachmentArgs(args)) ||
      Object.keys(params).some((k) => !['name', 'arguments', '_meta'].includes(k)) ||
      (token !== undefined && !identifier(token))
    )
      return invalid(id)
    const request: Request = { name: params.name, arguments: args }
    // Cancellation has no stdio reply. Hold one successor until the IPC
    // response to the cancelled call has drained from the shared transport.
    if (active?.controller.signal.aborted && !active.next) {
      active.next = { id, params: request, token }
      return
    }
    if (active) return send({ id, result: toolResult('Дождись завершения предыдущего запроса.', true) })
    void invoke(id, request, token)
  }

  // Grow only for bytes already received. Never reserve a full request
  // up front and release large buffers at the next newline.
  const baseline = 64 * 1024
  let line = Buffer.allocUnsafe(baseline)
  let used = 0,
    oversized = false
  function consume(chunk: Buffer | string) {
    if (typeof chunk === 'string') chunk = Buffer.from(chunk)
    for (let start = 0; !closed && start < chunk.length; ) {
      const newline = chunk.indexOf(10, start)
      const end = newline === -1 ? chunk.length : newline
      const needed = used + end - start
      if (needed > LIMIT) oversized = true
      if (!oversized && needed > line.length) {
        const larger = Buffer.allocUnsafe(Math.min(LIMIT, Math.max(line.length * 2, needed)))
        line.copy(larger, 0, 0, used)
        line = larger
      }
      if (!oversized) used += chunk.copy(line, used, start, end)
      if (newline === -1) return
      const frame = line.subarray(0, used),
        tooLong = oversized
      if (line.length > baseline) line = Buffer.allocUnsafe(baseline)
      used = 0
      oversized = false
      start = newline + 1
      if (tooLong) {
        fail(null, -32600, 'Request too large')
        continue
      }
      if (!frame.length) continue
      let msg: unknown
      try {
        if (!isUtf8(frame)) throw Error()
        msg = JSON.parse(frame.toString('utf8'))
      } catch {
        fail(null, -32700, 'Parse error')
        continue
      }
      dispatch(msg)
    }
  }
  output.on('drain', resume).once('error', close).once('close', close)
  input.once('end', close).once('error', close).once('close', close).on('data', consume)
  return promise
}
export { serveMcp }
