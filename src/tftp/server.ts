import { createSocket, type RemoteInfo, type Socket } from 'node:dgram'
import { isIPv4 } from 'node:net'
import type { TftpBlockReason } from '../tftp-api.ts'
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
  read?: (length: number, fromStart?: boolean) => Promise<Buffer>
  write?: (chunk: Buffer) => Promise<void>
  progress: (bytes: number) => void
  download?: (port: number, blockSize: number, windowSize: number, direct: boolean, reason?: TftpBlockReason) => void
  finish: () => Promise<void>
  fail: (message: string) => void
}

type Peer = Pick<RemoteInfo, 'address' | 'port'>
export type Listen69 = (
  address: string,
  port: number,
  incoming: (message: Buffer, peer: Peer) => void,
  failure: () => void,
) => { close(): void; send(data: Buffer, port: number, address: string): void }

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

type Client = { incoming: (message: Buffer) => void; stop: () => void }
type DownloadFallback = {
  port: number
  send: (message: Buffer, failed: () => void) => void
  startDirect?: 'negotiate' | 'plain'
  rememberTimeout: (mode: 'negotiate' | 'plain', lastRequest: Buffer) => void
}

type Request = ReturnType<typeof parseRequest>
function blockReason(request: Request, fallback = false): TftpBlockReason | undefined {
  if (request.blockSize === 512 && request.requestedBlock) return 'requested'
  if (fallback) return 'fallback'
  if (request.blockSize === 512) return 'default'
}

// A fresh local port is the transfer ID. Only the original client address
// and port may advance a transfer, including during option negotiation.
function exchange(
  options: Options,
  peer: Peer,
  lastRequest: Buffer,
  request: Request,
  fallback: DownloadFallback,
  release: () => void,
  lingering: Set<() => void>,
): Client {
  const socket = createSocket('udp4')
  const controller = new AbortController()
  const { reading, size } = request
  let { blockSize, windowSize, timeout, fixedTimeout } = request
  let direct = false
  let sentAt = 0
  let repeats = 0
  let file: TftpTransfer | undefined
  let bound = false
  let ended = false
  let first = true
  let outgoing: Buffer[] = []
  let timer: NodeJS.Timeout | undefined
  let waited = 0
  let delay = timeout
  let rtt = 0
  let variation = 0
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
    if (direct) {
      if (notify) fallback.send(errorPacket(code, message), () => {})
      socket.close()
    } else if (bound && notify)
      socket.send(errorPacket(code, message), peer.port, peer.address, () => socket.close())
    else socket.close()
    file?.fail(message)
  }

  function cancel() {
    fail(0, 'Передача отменена.')
  }

  function resend() {
    for (const message of outgoing) {
      if (ended) return
      if (direct) fallback.send(message, () => fail(0, 'Ошибка отправки с порта сервера.', false))
      else socket.send(message, peer.port, peer.address)
    }
  }

  function timeoutMessage(previous: Buffer) {
    const expected = reading ? 'ACK ' + block : 'DATA ' + ((block + 1) & 0xffff)
    const op = previous.readUInt16BE()
    const last = op === DATA ? 'DATA ' + block : op === ACK ? 'ACK ' + block : 'OACK'
    const port = direct ? fallback.port : socket.address().port
    const mode = direct ? 'Режим совместимости. ' : ''
    const attempts = repeats ? ' Повторов запроса — ' + repeats + '.' : ''
    return `${mode}Не получен ${expected} после ${last}. UDP ${port} → ${peer.port}, блок ${blockSize} Б.${attempts}`
  }

  function retry() {
    if (ended || !outgoing.length) return
    // Back off after loss but retain the full waiting budget for slow flash writes.
    waited += delay
    const remaining = timeout * (maxRetries + 1) - waited
    if (remaining <= 0) {
      // Even at zero confirmed bytes, ACK 0 proves that the client accepted the options.
      if (reading && bytes === 0) fallback.rememberTimeout(direct && first ? 'plain' : 'negotiate', lastRequest)
      return fail(0, timeoutMessage(outgoing.at(-1)!), false)
    }
    delay = Math.min(delay * 2, timeout, remaining)
    timer = setTimeout(retry, delay)
    resend()
  }

  function send(messages: Buffer[]) {
    if (ended) return
    outgoing = messages
    waited = 0
    sentAt = performance.now()
    delay = rtt ? Math.min(timeout, Math.max(200, Math.ceil(rtt + 4 * variation))) : timeout
    timer = setTimeout(retry, delay)
    resend()
  }

  function sampleRoundTrip() {
    // Only measure an unambiguous DATA/ACK pair. Honour an agreed timeout verbatim.
    if (fixedTimeout || waited || (first && repeats)) return
    const sample = performance.now() - sentAt
    variation = rtt ? (3 * variation + Math.abs(rtt - sample)) / 4 : sample / 2
    rtt = rtt ? (7 * rtt + sample) / 8 : sample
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

  function fits(length: number, expected?: number, pending = 0) {
    if (expected == null) return true
    const total = bytes + pending + length
    return length < blockSize ? total === expected : total <= expected
  }

  // An ACK for part of a window starts the next window at the first missing
  // block. Keep those packets, including any short final packet, for replay.
  async function nextData(transfer: TftpTransfer, pending: Buffer[] = []) {
    while (pending.length < windowSize && (!pending.length || pending.at(-1)!.length === blockSize + 4)) {
      // DATA 1 might have already been read before a new RRQ changed the
      // block size. Use confirmed bytes, not the wrapping wire block number.
      const data = await transfer.read!(blockSize, bytes === 0 && !pending.length)
      if (ended) return
      if (data.length > blockSize || !fits(data.length, transfer.size, pending.length * blockSize))
        return fail(0, 'Размер файла изменился во время передачи.')
      block = (block + 1) & 0xffff
      pending.push(packet(DATA, block, data))
    }
    send(pending)
  }

  async function advance(transfer: TftpTransfer, previous: Buffer[], incoming: Buffer, acknowledged: number) {
    if (reading) {
      // The first ACK can refer to an OACK instead of actual data.
      if (previous[0].readUInt16BE() !== DATA) return nextData(transfer)
      const last = previous[acknowledged - 1]
      bytes += (acknowledged - 1) * blockSize + last.length - 4
      transfer.progress(bytes)
      if (ended) return
      if (last.length === blockSize + 4) return nextData(transfer, previous.slice(acknowledged))
    } else {
      block = incoming.readUInt16BE(2)
      const data = incoming.subarray(4)
      if (!fits(data.length, size)) return fail(8, 'Размер файла не совпадает с заявленным.')
      await transfer.write!(data)
      if (ended) return
      bytes += data.length
      transfer.progress(bytes)
      if (ended) return
      if (data.length === blockSize) return send([packet(ACK, block)])
    }

    // A WRQ is acknowledged only after the file has been published successfully.
    await transfer.finish()
    if (ended) return
    end()
    if (reading) socket.close()
    else dally(incoming)
  }

  function receive(message: Buffer, remote: Peer) {
    if (ended) return
    const op = message.length >= 2 ? message.readUInt16BE() : 0
    if (remote.port !== peer.port || remote.address !== peer.address) {
      if (remote.port && op !== ERROR) reply(socket, remote, 5, 'Неизвестный идентификатор передачи.')
      return
    }
    if (op === ERROR) {
      const code = message.length >= 4 ? ' (TFTP ' + message.readUInt16BE(2) + ')' : ''
      return fail(0, 'Клиент прервал передачу' + code + '.', false)
    }
    if (!outgoing.length || !file) return
    const valid = reading
      ? op === ACK && message.length === 4
      : op === DATA && message.length >= 4 && message.length <= blockSize + 4
    if (!valid) return fail(4, 'Некорректный пакет TFTP.')
    const index = message.readUInt16BE(2)
    if (!reading && index === block) return resend()
    if (!reading && index !== ((block + 1) & 0xffff)) return
    // Count only new confirmations, including when a window spans 65535 → 0.
    // Never retransmit DATA on a duplicate ACK (Sorcerer's Apprentice bug).
    const acknowledged = reading ? outgoing.length - ((block - index) & 0xffff) : 1
    if (acknowledged <= 0) return
    if (reading && acknowledged === outgoing.length && outgoing[0].readUInt16BE() === DATA)
      sampleRoundTrip()
    clearTimeout(timer)
    first = false
    const previous = outgoing
    outgoing = [] // Ignore duplicate packets during asynchronous disk I/O.
    void advance(file, previous, message, acknowledged).catch((error) => fail(...problem(error)))
  }

  // A new RRQ may be a client that accepts replies only from the listener.
  // Try its performance options there before falling back to plain TFTP.
  // Never downgrade on a timer: the client might have sent a lost ACK 0.
  async function startDirect(transfer: TftpTransfer, next: Request, plain: boolean) {
    direct = true
    clearTimeout(timer)
    const data = outgoing[0]?.readUInt16BE() === DATA
    const downgrade = request.blockSize !== 512 || next.blockSize !== 512
    request = next
    if (!plain && (next.blockSize !== 512 || next.windowSize > 1)) {
      block = 0
      blockSize = next.blockSize
      windowSize = next.windowSize
      timeout = next.timeout
      fixedTimeout = next.fixedTimeout
      transfer.download?.(fallback.port, blockSize, windowSize, true, blockReason(next))
      return send([next.oack(transfer.size)!])
    }
    blockSize = 512
    windowSize = 1
    timeout = 2000
    fixedTimeout = false
    transfer.download?.(fallback.port, blockSize, windowSize, true, blockReason(next, downgrade))
    // A plain RRQ may have consumed the first 512 bytes already. An
    // unanswered OACK hasn't read from disk yet.
    if (data) return send(outgoing)
    outgoing = []
    await nextData(transfer)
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
    if (reading && fallback.startDirect)
      return startDirect(file, request, fallback.startDirect === 'plain')
    if (reading) file.download?.(socket.address().port, blockSize, windowSize, false, blockReason(request))
    const negotiated = request.oack(file.size)
    if (negotiated) send([negotiated])
    else if (reading) await nextData(file)
    else send([packet(ACK, 0)])
  }

  socket.on('error', () => { if (!direct) fail(0, 'Ошибка передачи по UDP.', false) })
  socket.on('message', (message, remote) => {
    if (!direct) receive(message, remote)
  })
  socket.bind(0, options.address, () => void start().catch((error) => fail(...problem(error))))
  return {
    incoming(message) {
      const op = message.readUInt16BE()
      if (direct && (op === ACK || op === ERROR)) return receive(message, peer)
      if (!first || !file || !outgoing.length || ended) return
      const same = lastRequest.equals(message)
      if (!reading) {
        if (same) resend()
        return
      }
      let next = request
      if (!same) {
        try {
          next = parseRequest(message)
          if (!next.reading || next.name !== request.name) return
        } catch {
          return
        }
      }
      repeats++
      // Immediate duplicates are normal on a lossy link. A later retry
      // or changed option set indicates a client restarting negotiation.
      if (same && (performance.now() - sentAt < 1000 || (direct && outgoing[0].readUInt16BE() === DATA)))
        return resend()
      lastRequest = message
      // A changed RRQ is a new proposal, even on the listener port. Only a
      // repeated, unanswered proposal there warrants dropping its options.
      void startDirect(file, next, direct && same).catch((error) => fail(...problem(error)))
    },
    stop: () => fail(0, 'Сервер остановлен.'),
  }
}

export async function listenTftp(options: Options): Promise<{ port: number; close(): void }> {
  if (!isIPv4(options.address)) throw new Error('Укажите локальный IPv4-адрес.')
  const server = createSocket('udp4')
  // Darwin permits port 69 without elevation on a wildcard socket. Only the
  // native receiver can constrain that socket to our interface and check the
  // actual destination IP. It also sends replies for single-port downloads.
  const native = options.port === 69 && options.listen69
  let receiver: ReturnType<Listen69> | undefined
  const clients = new Map<string, Client>()
  // Some clients retry only after our timeout. Keep no files or sockets,
  // just a bounded hint for the next RRQ from the same endpoint.
  const unanswered = new Map<string, { name: string; until: number; mode: 'negotiate' | 'plain'; rrq: Buffer }>()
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
    if (closed || !peer.port || message.length < 2) return
    const key = peer.address + ':' + peer.port
    const current = clients.get(key)
    if (current) return current.incoming(message)
    const op = message.readUInt16BE()
    if (op === ERROR || op === ACK) return
    if (clients.size >= maxActive) return reply(server, peer, 0, 'Сервер занят.')
    try {
      const request = parseRequest(message)
      const previous = unanswered.get(key)
      unanswered.delete(key)
      const fallback: DownloadFallback = {
        port: native ? options.port : server.address().port,
        startDirect: previous?.name === request.name && previous.until > performance.now()
          ? previous.rrq.equals(message) ? previous.mode : 'negotiate'
          : undefined,
        rememberTimeout(mode, rrq) {
          if (unanswered.size >= maxActive * 2) unanswered.delete(unanswered.keys().next().value!)
          unanswered.set(key, { name: request.name, mode, rrq, until: performance.now() + 30000 })
        },
        send(data, failed) {
          if (closed) return
          try {
            if (receiver) receiver.send(data, peer.port, peer.address)
            else server.send(data, peer.port, peer.address, (err) => { if (err) failed() })
          } catch {
            failed()
          }
        },
      }
      clients.set(
        key,
        exchange(options, peer, message, request, fallback, () => clients.delete(key), lingering),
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
