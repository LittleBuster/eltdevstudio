import { createSocket, type RemoteInfo, type Socket } from 'node:dgram'
import { isIPv4 } from 'node:net'
import { ACK, DATA, ERROR, errorPacket, packet, parseRequest } from './packet.ts'

export type TftpRequest = {
  name: string
  peer: string
  direction: 'read' | 'write'
  size?: number
  signal: AbortSignal
}

export type TftpTransfer = {
  size?: number
  signal: AbortSignal
  read?: (length: number) => Promise<Buffer>
  write?: (chunk: Buffer) => Promise<void>
  progress: (bytes: number) => void
  finish: () => Promise<void>
  fail: (message: string) => void
}

type Peer = Pick<RemoteInfo, 'address' | 'port'>
export type Listen69 = (
  address: string,
  port: number,
  incoming: (message: Buffer, peer: Peer) => void,
  failure: () => void,
) => { close(): void }

type Options = {
  address: string
  port: number
  listen69?: Listen69
  open: (request: TftpRequest) => Promise<TftpTransfer>
  onError: (message: string) => void
}

const maxActive = 16
const maxRetries = 5

// Only explicit TFTP errors may cross the network. A native fs error can
// include the Mac's full local path and must never be reflected to a client.
function problem(error: unknown): [number, string] {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'ENOSPC' || code === 'EDQUOT') return [3, 'Недостаточно места для файла.']
  if (
    error instanceof Error &&
    typeof code === 'number' &&
    Number.isInteger(code) &&
    code >= 0 &&
    code <= 8
  ) {
    if (error.message && error.message.length <= 160 && !/[\x00-\x1f/\\]/.test(error.message))
      return [code, error.message]
    return [code, 'Не удалось передать файл.']
  }
  return [0, 'Ошибка доступа к файлу.']
}

function reply(socket: Socket, peer: Peer, code: number, message: string) {
  socket.send(errorPacket(code, message), peer.port, peer.address, () => {})
}

type Client = { repeat: (request: Buffer) => void; stop: () => void }

// A fresh local port is the transfer ID. Only the original client address
// and port may advance a transfer, including during option negotiation.
function exchange(
  options: Options,
  peer: Peer,
  initial: Buffer,
  request: ReturnType<typeof parseRequest>,
  release: () => void,
  lingering: Set<() => void>,
): Client {
  const socket = createSocket('udp4')
  const controller = new AbortController()
  const { blockSize, timeout, reading, size } = request
  let file: TftpTransfer | undefined
  let bound = false
  let ended = false
  let first = true
  let outgoing: Buffer | undefined
  let timer: NodeJS.Timeout | undefined
  let retries = 0
  let block = 0
  let bytes = 0

  function end() {
    ended = true
    clearTimeout(timer)
    file?.signal.removeEventListener('abort', cancel)
    release()
  }

  function fail(code: number, message: string, notify = true) {
    if (ended) return
    end()
    controller.abort()
    if (bound && notify)
      socket.send(errorPacket(code, message), peer.port, peer.address, () => socket.close())
    else socket.close()
    file?.fail(message)
  }

  function cancel() {
    fail(0, 'Передача отменена.')
  }

  function resend() {
    if (outgoing && !ended) socket.send(outgoing, peer.port, peer.address)
  }

  function retry() {
    if (ended || !outgoing) return
    if (retries++ >= maxRetries) return fail(0, 'Истекло время ожидания клиента.')
    resend()
    timer = setTimeout(retry, timeout)
  }

  function send(message: Buffer) {
    if (ended) return
    outgoing = message
    retries = 0
    resend()
    timer = setTimeout(retry, timeout)
  }

  // Keep the final ACK briefly so a client can recover from a lost reply.
  // This socket can no longer write the file or occupy an active slot.
  function dally(last: Buffer) {
    const ack = packet(ACK, block)
    const acknowledge = () => socket.send(ack, peer.port, peer.address, () => {})
    const close = () => {
      clearTimeout(timer)
      lingering.delete(close)
      socket.close()
    }
    if (lingering.size >= maxActive * 2) lingering.values().next().value?.()
    lingering.add(close)
    socket.off('message', receive)
    socket.on('message', (message, remote) => {
      if (remote.port === peer.port && remote.address === peer.address && last.equals(message)) acknowledge()
    })
    timer = setTimeout(close, Math.max(6000, timeout * 2))
    acknowledge()
  }

  function fits(length: number, expected?: number) {
    if (expected == null) return true
    const total = bytes + length
    return length < blockSize ? total === expected : total <= expected
  }

  async function nextData(transfer: TftpTransfer) {
    const data = await transfer.read!(blockSize)
    if (ended) return
    if (data.length > blockSize || !fits(data.length, transfer.size))
      return fail(0, 'Размер файла изменился во время передачи.')
    block = (block + 1) & 0xffff
    send(packet(DATA, block, data))
  }

  async function advance(transfer: TftpTransfer, previous: Buffer, incoming: Buffer) {
    if (reading) {
      // The first ACK can refer to an OACK instead of actual data.
      if (previous.readUInt16BE() !== DATA) return nextData(transfer)
      bytes += previous.length - 4
      transfer.progress(bytes)
      if (ended) return
      if (previous.length === blockSize + 4) return nextData(transfer)
    } else {
      block = incoming.readUInt16BE(2)
      const data = incoming.subarray(4)
      if (!fits(data.length, size)) return fail(8, 'Размер файла не совпадает с заявленным.')
      await transfer.write!(data)
      if (ended) return
      bytes += data.length
      transfer.progress(bytes)
      if (ended) return
      if (data.length === blockSize) return send(packet(ACK, block))
    }

    // A WRQ is acknowledged only after the file has been published successfully.
    await transfer.finish()
    if (ended) return
    end()
    if (reading) socket.close()
    else dally(incoming)
  }

  function receive(message: Buffer, remote: RemoteInfo) {
    if (ended) return
    const op = message.length >= 2 ? message.readUInt16BE() : 0
    if (remote.port !== peer.port || remote.address !== peer.address) {
      if (remote.port && op !== ERROR) reply(socket, remote, 5, 'Неизвестный идентификатор передачи.')
      return
    }
    if (op === ERROR) return fail(0, 'Клиент прервал передачу.', false)
    if (!outgoing || !file) return
    const valid = reading
      ? op === ACK && message.length === 4
      : op === DATA && message.length >= 4 && message.length <= blockSize + 4
    if (!valid) return fail(4, 'Некорректный пакет TFTP.')
    const index = message.readUInt16BE(2)
    if (!reading && index === block) return resend()
    // Never retransmit DATA on a duplicate ACK (Sorcerer's Apprentice bug).
    if (index !== (reading ? block : (block + 1) & 0xffff)) return
    clearTimeout(timer)
    first = false
    const previous = outgoing
    outgoing = undefined // Ignore duplicate packets during asynchronous disk I/O.
    void advance(file, previous, message).catch((error) => fail(...problem(error)))
  }

  async function start() {
    bound = true
    if (ended) return
    file = await options.open({
      name: request.name,
      peer: peer.address,
      direction: reading ? 'read' : 'write',
      size,
      signal: controller.signal,
    })
    if (ended) return file.fail('Сервер остановлен.')
    if (file.signal.aborted) return cancel()
    file.signal.addEventListener('abort', cancel, { once: true })
    const negotiated = request.oack(file.size)
    if (negotiated) send(negotiated)
    else if (reading) await nextData(file)
    else send(packet(ACK, 0))
  }

  socket.on('error', () => fail(0, 'Ошибка передачи по UDP.', false))
  socket.on('message', receive)
  socket.bind(0, options.address, () => void start().catch((error) => fail(...problem(error))))
  return {
    repeat(message) {
      if (first && initial.equals(message)) resend()
    },
    stop: () => fail(0, 'Сервер остановлен.'),
  }
}

export async function listenTftp(options: Options): Promise<{ port: number; close(): void }> {
  if (!isIPv4(options.address)) throw new Error('Укажите локальный IPv4-адрес.')
  const server = createSocket('udp4')
  // Darwin permits port 69 without elevation on a wildcard socket. Only the
  // native receiver can constrain that socket to our interface and check the
  // actual destination IP. The JS socket sends errors from the selected IP.
  const native = options.port === 69 && options.listen69
  let receiver: ReturnType<Listen69> | undefined
  const clients = new Map<string, Client>()
  const lingering = new Set<() => void>()
  let closed = false
  function close() {
    if (closed) return
    closed = true
    receiver?.close()
    server.close()
    for (const client of clients.values()) client.stop()
    for (const finish of lingering) finish()
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.bind(native ? 0 : options.port, options.address, () => {
      server.off('error', reject)
      resolve()
    })
  })
  function failure() {
    if (closed) return
    close()
    options.onError('Ошибка UDP. Сервер TFTP остановлен.')
  }
  server.on('error', failure)
  function incoming(message: Buffer, peer: Peer) {
    if (closed || !peer.port || message.length < 2 || message.readUInt16BE() === ERROR) return
    const key = peer.address + ':' + peer.port
    const current = clients.get(key)
    if (current) return current.repeat(message)
    if (clients.size >= maxActive) return reply(server, peer, 0, 'Сервер занят.')
    try {
      const request = parseRequest(message)
      clients.set(
        key,
        exchange(options, peer, message, request, () => clients.delete(key), lingering),
      )
    } catch (error) {
      reply(server, peer, ...problem(error))
    }
  }
  if (native) {
    try {
      receiver = native(options.address, options.port, incoming, failure)
    } catch (e) {
      close()
      throw e
    }
  } else server.on('message', incoming)
  return { port: native ? options.port : server.address().port, close }
}
