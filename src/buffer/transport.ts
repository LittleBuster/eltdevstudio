import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs'
import { createConnection, createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { isUtf8 } from 'node:buffer'
import { checkPipe, readPrivate, writePrivate } from '../shared/private-file.ts'
import { validInput } from '../vm/vm-input.ts'
import * as core from './core/index.ts'
import { type Call } from './core/index.ts'
import { maxMessageBytes } from './core/transfer/text-capacity.ts'
import { attachmentTool, maxScreenUrl, screenTool, validAttachmentArgs, vmInputTool, vmSpeedTestTool } from './screen.ts'

export { attachmentTool, screenTool, vmInputTool, vmSpeedTestTool }

export type Modes = { snapshotOnly: boolean; sessionEditsOnly: boolean; embedded?: boolean }
export type Peer = { call: Call; close(): void }
const offline = 'Откройте Eltex Developer Studio и подключите канал MCP в нужной вкладке.'
const windows = process.platform === 'win32'
const pipePath = (name: string) => '\\\\.\\pipe\\' + name
const record = (root: string) => join(root, 'mcp.pipe')
const privateTextLimit = 2 * 1024 * 1024
const imageLimit = maxScreenUrl + Buffer.byteLength(JSON.stringify({ text: '' }))

// No TCP listener, no shared clipboard and no project credentials on the command
// line. macOS limits socket paths to 104 bytes, even in a long userData path.
function endpoint(root: string) {
  const id = createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 32)
  const dir = join('/tmp', 'spicebridge512-' + id)
  try {
    mkdirSync(dir, { mode: 0o700 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw Error('Нет доступа к локальному каналу MCP.')
  return join(dir, 'host.sock')
}

type Message = Record<string, unknown>
const object = (m: unknown): m is Message => !!m && typeof m === 'object' && !Array.isArray(m)
function send(socket: Socket, value: Message) {
  if (!socket.destroyed) socket.write(JSON.stringify(value) + '\n')
}
function messages(socket: Socket, limit: () => number, consume: (item: Message) => void) {
  // Keep idle sockets small even when a project message can span many chunks.
  const baseline = 64 * 1024
  let line = Buffer.allocUnsafe(baseline)
  let used = 0
  socket.on('data', (chunk: Buffer) => {
    for (let i = 0; i < chunk.length && !socket.destroyed; ) {
      const offset = chunk.indexOf(10, i)
      const end = offset < 0 ? chunk.length : offset
      const max = limit()
      const needed = used + end - i
      if (needed > max) {
        socket.destroy()
        return
      }
      if (needed > line.length) {
        const larger = Buffer.allocUnsafe(Math.min(max, Math.max(line.length * 2, needed)))
        line.copy(larger, 0, 0, used)
        line.fill(0, 0, used)
        line = larger
      }
      used += chunk.copy(line, used, i, end)
      if (offset < 0) return
      try {
        const data = line.subarray(0, used)
        if (!isUtf8(data)) throw Error()
        const msg = JSON.parse(data.toString('utf8'))
        if (!object(msg)) throw Error()
        consume(msg)
      } catch {
        socket.destroy()
        return
      } finally {
        line.fill(0, 0, used)
        if (line.length > baseline) line = Buffer.allocUnsafe(baseline)
        used = 0
      }
      i = end + 1
    }
  })
}

export function listen(
  root: string,
  createPeer: (m: Modes) => Peer,
  failed: () => void,
  authorizeEmbedded?: (token: string) => boolean,
) {
  const name = 'spicebridge512-' + randomUUID()
  const token = windows ? randomUUID() : undefined
  const path = windows ? pipePath(name) : endpoint(root)
  const previous = !windows && lstatSync(path, { throwIfNoEntry: false })
  // Electron has already acquired the single-instance lock for this profile.
  if (previous) {
    if (!previous.isSocket() || previous.uid !== process.getuid?.()) throw Error(offline)
    unlinkSync(path)
  }
  const connections = new Set<Socket>()
  const server = createServer((socket) => {
    connections.add(socket)
    let peer: Peer | undefined
    let current: AbortController | undefined
    let screenToken: string | undefined
    const authorized = () => !!screenToken && authorizeEmbedded?.(screenToken) === true
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      connections.delete(socket)
      current?.abort()
      peer?.close()
    })
    messages(
      socket,
      () => (peer ? maxMessageBytes : 128 * 1024),
      (msg) => {
        if (!peer) {
          if (
            msg.type !== 'hello' ||
            (windows && msg.token !== token) ||
            typeof msg.snapshotOnly !== 'boolean' ||
            typeof msg.sessionEditsOnly !== 'boolean'
          )
            return void socket.destroy()
          // The socket permissions alone do not distinguish another process
          // of this user from the MCP child of the current Codex server.
          if (msg.embedded === true) {
            if (msg.snapshotOnly || msg.sessionEditsOnly || typeof msg.screenToken !== 'string')
              return void socket.destroy()
            screenToken = msg.screenToken
            if (!authorized()) return void socket.destroy()
          }
          peer = createPeer({
            snapshotOnly: msg.snapshotOnly,
            sessionEditsOnly: msg.sessionEditsOnly,
            ...(msg.embedded === true ? { embedded: true } : {}),
          })
          return
        }
        if (msg.type === 'cancel') {
          current?.abort()
          return
        }
        const screen = msg.name === screenTool.name
        const attachment = msg.name === attachmentTool.name
        const input = msg.name === vmInputTool.name
        const speed = msg.name === vmSpeedTestTool.name
        const privateTool = screen || attachment || input || speed
        if (
          current ||
          msg.type !== 'call' ||
          typeof msg.name !== 'string' ||
          !object(msg.args) ||
          ((privateTool || screenToken !== undefined) && !authorized()) ||
          (privateTool && Object.keys(msg).length !== 3) ||
          ((screen || speed) && Object.keys(msg.args).length > 0) ||
          (input && !validInput(msg.args)) ||
          (attachment && !validAttachmentArgs(msg.args)) ||
          (!privateTool && !core.allTools.some((t) => t.name === msg.name))
        )
          return void socket.destroy()
        const request = new AbortController()
        current = request
        const progress = (progress: string) => {
          if (current !== request || request.signal.aborted || (privateTool && !authorized())) return
          send(socket, { progress })
        }
        const done = (msg: Message) => {
          if (privateTool && (request.signal.aborted || !authorized())) {
            const subject = screen ? 'снимка экрана ВМ' : input ? 'управления ВМ' : 'вложения'
            msg = { error: speed ? 'Тест скорости с ВМ отменён.' : 'Запрос ' + subject + ' отменён.' }
          }
          current = undefined
          send(socket, msg)
        }
        peer.call(msg.name, msg.args, request.signal, progress).then(
          (text) => done({ text }),
          (e) => done({ error: e instanceof Error ? e.message : 'Ошибка операции MCP.' }),
        )
      },
    )
  })
  server.maxConnections = 32
  server.on('error', failed)
  server.listen(path)
  if (server.listening) {
    try {
      if (windows) {
        checkPipe(name, true)
        writePrivate(record(root), JSON.stringify({ name, token }))
      } else chmodSync(path, 0o600)
    } catch {
      server.close()
      failed()
    }
  }
  return () => {
    if (windows) {
      try { unlinkSync(record(root)) } catch {}
    }
    for (const socket of connections) socket.destroy()
    server.close()
  }
}

// The stdio child only negotiates MCP and forwards explicit tool calls. The GUI
// owns the grant, the live SPICE connection and the encrypted project vault.
// Reconnect while idle, never retry a tool call after losing a response.
export function proxy(root: string, modes: Modes): Peer {
  const path = windows ? '' : endpoint(root)
  const screenToken =
    modes.embedded && !modes.snapshotOnly && !modes.sessionEditsOnly
      ? process.env.SPICEBRIDGE_SESSION
      : undefined
  let socket: Socket | undefined
  let retry: NodeJS.Timeout | undefined
  let closed = false
  let pending:
    | {
        resolve: (s: string) => void
        reject: (e: Error) => void
        report: (s: string) => void
        limit: number
      }
    | undefined
  function connect() {
    clearTimeout(retry)
    let pipe = path
    let token: string | undefined
    if (windows) {
      try {
        // Re-read on reconnect. Each GUI instance publishes a new private pipe.
        const info = JSON.parse(readPrivate(record(root), 256))
        if (!/^spicebridge512-[0-9a-f-]{36}$/.test(info.name) || typeof info.token !== 'string')
          throw Error(offline)
        checkPipe(info.name, false)
        pipe = pipePath(info.name)
        token = info.token
      } catch {
        if (!closed) retry = setTimeout(connect, 2500).unref()
        return
      }
    }
    const conn = (socket = createConnection(pipe))
    conn.on('error', () => conn.destroy())
    conn.once('close', () => {
      if (socket !== conn) return
      socket = undefined
      pending?.reject(Error(offline))
      pending = undefined
      if (!closed) retry = setTimeout(connect, 2500).unref()
    })
    send(conn, { type: 'hello', ...modes, screenToken, token })
    messages(
      conn,
      () => pending?.limit ?? privateTextLimit,
      (msg) => {
        if (!pending) return
        if (typeof msg.progress === 'string') return pending.report(msg.progress)
        if (typeof msg.text === 'string') pending.resolve(msg.text)
        else pending.reject(Error(typeof msg.error === 'string' ? msg.error : offline))
        pending = undefined
      },
    )
    return conn
  }
  connect()
  return {
    async call(name, args, signal, report) {
      if (closed || pending) throw Error(offline)
      const screen = name === screenTool.name
      const speed = name === vmSpeedTestTool.name
      const attachment = name === attachmentTool.name
      if (screen && (!screenToken || !object(args) || Object.keys(args).length))
        throw Error('Запрос снимка экрана ВМ недоступен.')
      if (speed && (!screenToken || !object(args) || Object.keys(args).length))
        throw Error('Тест скорости с ВМ недоступен или переданы лишние параметры.')
      if (attachment && (!screenToken || !validAttachmentArgs(args)))
        throw Error('Запрос вложения чата недоступен.')
      const input = name === vmInputTool.name
      if (input && (!screenToken || !validInput(args)))
        throw Error('Управление ВМ недоступно или параметры некорректны.')
      const image = screen || (attachment && args.mode === 'page')
      const limit = image ? imageLimit : attachment || input || speed ? privateTextLimit : maxMessageBytes
      signal.throwIfAborted()
      const conn = socket && !socket.destroyed ? socket : connect()
      if (!conn) throw Error(offline)
      const cancel = () => send(conn, { type: 'cancel' })
      signal.addEventListener('abort', cancel, { once: true })
      try {
        return await new Promise<string>((resolve, reject) => {
          pending = { resolve, reject, report, limit }
          send(conn, { type: 'call', name, args })
        })
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    },
    close() {
      closed = true
      clearTimeout(retry)
      socket?.destroy()
    },
  }
}
