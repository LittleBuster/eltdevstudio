// RFC 1350 with the octet options from RFC 2347, 2348, 2349 and 7440 (downloads).
const RRQ = 1,
  WRQ = 2
export const DATA = 3,
  ACK = 4,
  ERROR = 5

export function packet(op: number, id: number, payload?: Buffer) {
  const result = Buffer.allocUnsafe(4 + (payload?.length ?? 0))
  result.writeUInt16BE(op, 0)
  result.writeUInt16BE(id, 2)
  payload?.copy(result, 4)
  return result
}

export function errorPacket(code: number, message: string) {
  return packet(ERROR, code, Buffer.from(message + '\0'))
}

function invalid(message = 'Некорректный запрос TFTP.', code = 4): never {
  throw Object.assign(new Error(message), { code })
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function parseRequest(message: Buffer) {
  if (message.length < 6 || message.length > 512 || message.at(-1) !== 0) invalid()
  const op = message.readUInt16BE()
  if (op !== RRQ && op !== WRQ) invalid()
  let fields: string[]
  try {
    fields = decoder.decode(message.subarray(2, -1)).split('\0')
  } catch {
    invalid('Имя файла должно быть в UTF-8.')
  }
  const [filename, mode] = fields
  if (!filename || !mode || fields.length % 2 || /[\x00-\x1f\x7f]/.test(filename)) invalid()
  // Some switches prepend the current directory to every RRQ and WRQ.
  // Strip just that prefix. The folder still validates a single, visible filename.
  const name = filename.startsWith('./') ? filename.slice(2) : filename
  if (mode.toLowerCase() !== 'octet') invalid('Выберите двоичный режим octet.')

  const seen = new Set<string>()
  const accepted: string[] = []
  let blockSize = 512
  let windowSize = 1
  let seconds = 2
  let fixedTimeout = false
  let size: number | undefined
  for (let i = 2; i < fields.length; i += 2) {
    const key = fields[i].toLowerCase()
    const value = fields[i + 1]
    if (!key || seen.has(key)) invalid('Некорректные параметры TFTP.', 8)
    seen.add(key)
    if (!['blksize', 'timeout', 'tsize'].includes(key) && !(op === RRQ && key === 'windowsize')) continue
    const n = Number(value)
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(n)) invalid('Некорректное значение параметра TFTP.', 8)
    if (key === 'blksize') {
      if (n < 8 || n > 65464) invalid('Некорректный размер блока.', 8)
      // Keep IP + UDP + TFTP headers and data within a 1500-byte IPv4 packet.
      blockSize = Math.min(n, 1468)
      accepted.push(key, String(blockSize))
    } else if (key === 'windowsize') {
      if (n < 1 || n > 65535) invalid('Некорректный размер окна.', 8)
      // Bound the burst and the amount of data retained for retransmission.
      windowSize = Math.min(n, 8)
      accepted.push(key, String(windowSize))
    } else if (key === 'timeout') {
      if (n < 1 || n > 255) invalid('Некорректный интервал повтора.', 8)
      // Decline long intervals rather than tying up a slot for many minutes.
      if (n > 10) continue
      seconds = n
      fixedTimeout = true
      accepted.push(key, value)
    } else if (op === WRQ) {
      size = n
      accepted.push(key, value)
    } else if (n !== 0) invalid('Для чтения укажите tsize=0.', 8)
  }
  function oack(fileSize?: number) {
    const items = [...accepted]
    if (op === RRQ && seen.has('tsize') && fileSize != null) items.push('tsize', String(fileSize))
    if (items.length) return Buffer.from('\0\x06' + items.join('\0') + '\0')
  }
  return {
    name, reading: op === RRQ, size, blockSize, windowSize, timeout: seconds * 1000, fixedTimeout, oack,
    requestedBlock: seen.has('blksize'),
  }
}
