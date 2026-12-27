import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

// The app always runs as dist/main.cjs. Node tests import the TypeScript
// module directly from the project root, before building Electron.
const build = resolve(typeof __dirname === 'string' ? __dirname + '/..' : '.', 'build')
const MiB = 1024 * 1024
const errors: Record<number, string> = {
  2: 'Не удалось прочитать PDF. Проверьте, что файл не повреждён.',
  3: 'Для открытия PDF нужен пароль. Выберите разблокированную копию.',
  4: 'В этом PDF запрещено копирование содержимого.',
  5: 'В PDF больше 2000 страниц. Выберите часть документа.',
  6: 'Такой страницы в PDF нет.',
  7: 'В PDF слишком много текста. Выберите часть документа.',
  8: 'Не удалось получить изображение страницы PDF.',
  9: 'Размер PDF превышает 32 МиБ.',
}

const timedOut = 'Обработка PDF заняла слишком много времени. Выберите часть документа.'
const unavailable = 'Не удалось запустить или завершить обработку PDF.'
type Tool = 'pdf-reader' | 'pdfinfo' | 'pdftotext' | 'pdftoppm'

function command(tool: Tool) {
  const local = resolve(build, tool + (process.platform === 'win32' ? '.exe' : ''))
  const env: NodeJS.ProcessEnv = { LANG: 'C', LC_ALL: 'C' }
  if (process.platform === 'win32') {
    env.SystemRoot = process.env.SystemRoot
    env.PATH = build
  } else if (process.platform === 'linux') {
    if (!existsSync(local) && (!process.versions.electron || process.defaultApp))
      return { file: resolve('/usr/bin', tool), env }
    env.LD_LIBRARY_PATH = resolve(build, 'lib')
  }
  return { file: local, env }
}

// Each helper accepts bytes on stdin and returns data on stdout. Neither
// document paths nor potentially sensitive parser diagnostics leave here.
function execute(tool: Tool, args: string[], data: Uint8Array, limit: number, deadline: number): Promise<Buffer> {
  const { file, env } = command(tool)
  const timeout = deadline - Date.now()
  if (timeout <= 0) throw Error(timedOut)
  return new Promise((accept, reject) => {
    const child = execFile(
      file,
      args,
      {
        encoding: 'buffer',
        timeout,
        killSignal: 'SIGKILL',
        maxBuffer: limit,
        windowsHide: true,
        env,
      },
      (error, stdout, stderr) => {
        if (!error) return accept(stdout)
        if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
          return reject(Error(errors[tool === 'pdftoppm' ? 8 : 7]))
        if (error.killed) return reject(Error(timedOut))
        if (typeof error.code !== 'number') return reject(Error(unavailable))
        if (tool === 'pdf-reader') return reject(Error(errors[error.code] || unavailable))
        if (/incorrect password/i.test(stderr.toString('utf8'))) return reject(Error(errors[3]))
        reject(Error(errors[error.code === 3 ? 4 : 2]))
      },
    )
    // The child can exit before it consumes the last chunk of malformed input.
    // Its exit status carries the actual error, including timeout and ENOENT.
    child.stdin!.on('error', () => {}).end(data)
  })
}

async function read(data: Uint8Array, page?: number): Promise<Buffer> {
  if (!data.byteLength) throw Error(errors[2])
  if (data.byteLength > 32 * MiB) throw Error(errors[9])
  const deadline = Date.now() + 20_000
  const limit = (page === undefined ? 8 : 6) * MiB
  if (process.platform === 'darwin')
    return execute('pdf-reader', [page === undefined ? 'text' : String(page)], data, limit, deadline)

  // Poppler may render copy-restricted documents. Enforce the same policy
  // before requesting text OR a JPEG. Reject ambiguous fields in metadata.
  const info = (await execute('pdfinfo', ['-'], data, MiB, deadline)).toString('utf8')
  const headers = [...info.matchAll(/^Pages:[ \t]*(\d+)\r?\nEncrypted:[ \t]*([^\r\n]+)$/gm)]
  if (headers.length !== 1) throw Error(errors[2])
  const [, count, policy] = headers[0]
  if (policy !== 'no' && !/^yes \(.*\bcopy:yes\b/.test(policy)) throw Error(errors[4])
  const pages = Number(count)
  if (!pages) throw Error(errors[2])
  if (pages > 2000) throw Error(errors[5])
  if (page !== undefined) {
    if (page > pages) throw Error(errors[6])
    const args = ['-f', String(page), '-l', String(page), '-singlefile', '-cropbox',
      '-scale-to', '2000', '-jpeg', '-jpegopt', 'quality=92', '-']
    return execute('pdftoppm', args, data, limit, deadline)
  }
  const text = await execute('pdftotext', ['-enc', 'UTF-8', '-eol', 'unix', '-', '-'], data, limit, deadline)
  const result = text.toString('utf8').split('\f')
  if (result.pop() !== '' || result.length !== pages) throw Error(errors[2])
  const json = Buffer.from(JSON.stringify(result))
  if (json.length > limit) throw Error(errors[7])
  return json
}

export async function pdfText(data: Uint8Array): Promise<string[]> {
  const output = await read(data)
  try {
    const pages = JSON.parse(output.toString('utf8'))
    if (Array.isArray(pages) && pages.length && pages.every((p) => typeof p === 'string')) return pages
  } catch {
    // Never propagate parser diagnostics that could include document contents.
  }
  throw Error(errors[2])
}

export async function pdfPage(data: Uint8Array, page: number): Promise<string> {
  if (!Number.isSafeInteger(page) || page < 1 || page > 2000) throw Error(errors[6])
  const jpeg = await read(data, page)
  if (jpeg.length < 5 || jpeg.readUIntBE(0, 3) !== 0xffd8ff || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9)
    throw Error(errors[8])
  return 'data:image/jpeg;base64,' + jpeg.toString('base64')
}
