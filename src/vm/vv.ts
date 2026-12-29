export type Options = {
  host: string
  port?: number
  tlsPort?: number
  username?: string
  password?: string
  hostSubject?: string
  ca?: string
  proxy?: string
  secureChannels?: string[]
  disableChannels?: string[]
  disableFileTransfer?: boolean
  colorDepth?: number
  clipboard: boolean
  muted: boolean
}
export type Session = {
  id: string
  title: string
  host: string
  clipboardAllowed: boolean
  displayKey: string
  ovirt?: boolean
  automatic?: boolean
}
export const MAX_VV = 1024 * 1024

// GLib key files escape embedded PEM line breaks. Never interpolate passwords
// or proxy credentials into URLs, UI strings or diagnostic messages.
function unescapeValue(value: string) {
  const escapes: Record<string, string> = { n: '\n', r: '\r', s: ' ', t: '\t', '\\': '\\' }
  return value.replace(/\\([nrst\\])/g, (_, c) => escapes[c])
}

export function parseVV(text: string) {
  if (text.length > MAX_VV || text.includes('\0')) throw Error('Некорректный файл .vv.')
  let active = false
  const fields = new Map<string, string>()
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trimStart()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[')) {
      active = line.trim() === '[virt-viewer]'
      continue
    }
    const eq = line.indexOf('=')
    if (!active || eq <= 0) continue
    fields.set(line.slice(0, eq).trim().toLowerCase(), unescapeValue(line.slice(eq + 1).trimStart()))
  }
  const get = (k: string) => fields.get(k)?.trim() || ''
  const flag = (k: string) => /^(1|true|yes)$/i.test(get(k))
  if (get('type').toLowerCase() !== 'spice') throw Error('Нужен файл .vv для SPICE с разделом [virt-viewer].')
  const host = get('host').replace(/^\[(.+)\]$/, '$1')
  if (!host || /[\s/@\\?#\x00-\x1f]/.test(host) || host.length > 255)
    throw Error('Проверьте адрес сервера в файле .vv.')
  function port(k: string) {
    const s = get(k)
    if (!s || s === '-1' || s === '0') return undefined
    if (!/^\d{1,5}$/.test(s) || Number(s) < 1 || Number(s) > 65535) throw Error('В файле .vv неверный порт.')
    return Number(s)
  }
  const plain = port('port'),
    tlsPort = port('tls-port')
  if (!plain && !tlsPort) throw Error('В файле .vv нет порта SPICE.')
  const list = (k: string) =>
    get(k)
      .split(/[,;]/)
      .map((v) => v.trim())
      .filter(Boolean)
  const secure = list('secure-channels'),
    disabled = list('disable-channels')
  if (secure.length && !tlsPort) throw Error('Для защищённых каналов нужен tls-port.')
  if (disabled.some((v) => ['main', 'display', 'all'].includes(v)))
    throw Error('В файле отключён основной канал или изображение.')
  const ca = get('ca') || undefined
  if (ca && !(ca.startsWith('-----BEGIN CERTIFICATE-----') && ca.endsWith('-----END CERTIFICATE-----')))
    throw Error('Некорректный сертификат CA в файле .vv.')
  const proxy = get('proxy') || undefined
  if (proxy && !/^https?:\/\/[^\s]+$/i.test(proxy)) throw Error('Неверный адрес прокси в файле .vv.')
  const depth = Number(get('color-depth'))
  const options: Options = {
    host,
    port: plain,
    tlsPort,
    username: get('username') || undefined,
    password: fields.get('password'),
    hostSubject: get('host-subject') || undefined,
    ca,
    proxy,
    secureChannels: secure,
    disableChannels: disabled,
    disableFileTransfer:
      flag('disable-file-transfer') ||
      flag('disable-file-xfer') ||
      /^(0|false|no)$/i.test(get('enable-file-transfer')),
    colorDepth: [16, 32].includes(depth) ? depth : undefined,
    clipboard: false,
    muted: false,
  }
  const title = (
    get('title')
      .replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, ' ')
      .trim() || host
  ).slice(0, 100)
  return {
    options,
    title,
    fullscreen: flag('fullscreen'),
    clipboardAllowed: !flag('disable-copy-paste') && !flag('disable-clipboard'),
  }
}
