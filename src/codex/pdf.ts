import { execFile } from 'node:child_process'
import { resolve } from 'node:path'

// The app always runs as dist/main.cjs. Node tests import the TypeScript
// module directly from the project root, before building Electron.
const helper = resolve(typeof __dirname === 'string' ? __dirname + '/..' : '.', 'build/pdf-reader')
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

async function read(data: Uint8Array, page?: number): Promise<Buffer> {
  if (!data.byteLength) throw Error(errors[2])
  if (data.byteLength > 32 * MiB) throw Error(errors[9])
  return new Promise((accept, reject) => {
    const child = execFile(
      helper,
      [page === undefined ? 'text' : String(page)],
      {
        encoding: 'buffer',
        timeout: 20_000,
        killSignal: 'SIGKILL',
        maxBuffer: (page === undefined ? 8 : 6) * MiB,
        env: { LANG: 'en_US.UTF-8' },
      },
      (error, stdout) => {
        if (!error) return accept(stdout)
        const detail = typeof error.code === 'number' && errors[error.code]
        reject(
          Error(
            detail ||
              (error.killed
                ? 'Обработка PDF заняла слишком много времени. Выберите часть документа.'
                : 'Не удалось запустить или завершить обработку PDF.'),
          ),
        )
      },
    )
    // The child can exit before it consumes the last chunk of malformed input.
    // Its exit status carries the actual error, including timeout and ENOENT.
    child.stdin!.on('error', () => {}).end(data)
  })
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
