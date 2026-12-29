import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { constants } from 'node:fs'
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const name = 'Eltex Developer Studio'
const bundle = name + '.app'
// Preserve the installed application's signing identity across the rename.
const identifier = 'io.github.littlebuster.spicebridge512'
const prefix = '.eltex-developer-studio-update-'
const legacyPrefix = '.spicebridge512-update-'
const environment = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: homedir() }
const opts = { env: environment, timeout: 120000 }
const invalid = () => new Error('Не удалось проверить пакет Eltex Developer Studio.')

async function identity(path: string) {
  const st = await lstat(path, { bigint: true })
  if (!st.isDirectory()) throw invalid()
  return st.dev + ':' + st.ino
}

function compatible(required: unknown, installed: string) {
  if (typeof required !== 'string' || !/^\d{1,4}(?:\.\d{1,4}){0,2}$/.test(required)) return false
  const [a, b = 0, c = 0] = installed.split('.').map(Number)
  const [x, y = 0, z = 0] = required.split('.').map(Number)
  return (a - x || b - y || c - z) >= 0
}

export type MacArch = 'arm64' | 'x64'

export function macUpdateArch(platform = process.platform, arch = process.arch): MacArch | null {
  return platform === 'darwin' && (arch === 'arm64' || arch === 'x64') ? arch : null
}

// DMGs ship thin executables. Reading the Mach-O header directly avoids a
// Command Line Tools prompt from lipo on a clean Mac.
export function matchesMacExecutable(header: Buffer, arch: MacArch) {
  const cpu = { arm64: 0x0100000c, x64: 0x01000007 }[arch]
  return (
    header.length >= 16 &&
    header.readUInt32LE(0) === 0xfeedfacf &&
    header.readUInt32LE(4) === cpu &&
    header.readUInt32LE(12) === 2
  )
}

async function checkArchitecture(binary: string) {
  const arch = macUpdateArch()
  if (!arch) throw invalid()
  const file = await open(binary, constants.O_RDONLY | constants.O_NOFOLLOW)
  const header = Buffer.alloc(16)
  try {
    const { bytesRead } = await file.read(header, 0, 16, 0)
    if (bytesRead !== 16 || !matchesMacExecutable(header, arch)) throw invalid()
  } finally {
    await file.close()
  }
}

async function verify(path: string, version: string, signal: AbortSignal, team?: string) {
  const command = { ...opts, signal }
  const plist = join(path, 'Contents', 'Info.plist')
  const binary = join(path, 'Contents', 'MacOS', name)
  if (
    (await realpath(path)) !== path ||
    (await realpath(plist)) !== plist ||
    (await realpath(binary)) !== binary
  )
    throw invalid()
  const info = JSON.parse(
    (await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], command)).stdout,
  )
  if (
    info.CFBundleIdentifier !== identifier ||
    info.CFBundleExecutable !== name ||
    info.CFBundleShortVersionString !== version ||
    info.CFBundleVersion !== version
  )
    throw invalid()
  const os = (await run('/usr/bin/sw_vers', ['-productVersion'], command)).stdout.trim()
  if (!compatible(info.LSMinimumSystemVersion, os)) throw invalid()
  await checkArchitecture(binary)
  const args = ['--verify', '--strict', '--deep']
  if (team) args.push('-R=anchor apple generic and certificate leaf[subject.OU] = "' + team + '"')
  await run('/usr/bin/codesign', [...args, path], command)
  const { stderr } = await run('/usr/bin/codesign', ['-dv', '--verbose=4', path], command)
  const signedBy = /^TeamIdentifier=(not set|[A-Z0-9]{10})$/m.exec(stderr)?.[1]
  if (!signedBy || !stderr.includes('\nIdentifier=' + identifier + '\n') || (team && team !== signedBy))
    throw invalid()
  if (signedBy === 'not set') {
    if (!/^Signature=adhoc$/m.test(stderr)) throw invalid()
    return undefined
  }
  return signedBy
}

// Only retire our own private staging directories. Never remove a mounted
// image or a bundle still in use by an older external stdio MCP session.
async function retire(parent: string) {
  const entries = await readdir(parent, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const stagePrefix = [prefix, legacyPrefix].find(p => entry.name.startsWith(p))
    if (!stagePrefix || !/^[A-Za-z0-9]{6}$/.test(entry.name.slice(stagePrefix.length))) continue
    try {
      const path = join(parent, entry.name),
        st = await lstat(path)
      if (
        !st.isDirectory() ||
        st.uid !== process.getuid?.() ||
        st.mode & 0o077 ||
        Date.now() - st.mtimeMs < 48 * 3600 * 1000 ||
        !(await lstat(join(path, '.staged'))).isFile()
      )
        continue
      // rmdir fails on a live mount. A failed cleanup can be retried later.
      await rmdir(join(path, 'image')).catch((e) => {
        if (e.code !== 'ENOENT') throw e
      })
      const prior = join(path, stagePrefix === legacyPrefix ? 'SpiceBridge512.app' : bundle)
      if ((await lstat(prior).catch(() => null))?.isDirectory()) {
        const inUse = await run('/usr/sbin/lsof', ['-nP', '-t', '+D', prior], {
          ...opts,
          timeout: 5000,
        }).then(
          () => true,
          (e) => e.code !== 1 || !!e.stdout || !!e.stderr,
        )
        if (inUse) continue
        await rm(prior, { recursive: true })
      }
      await unlink(join(path, 'release.dmg')).catch(() => {})
      await unlink(join(path, '.staged'))
      await rmdir(path)
    } catch {
      /* A stale unrelated directory cannot block an install. */
    }
  }
}

export async function prepareInstall(appPath: string, version: string, signal: AbortSignal) {
  if (
    !macUpdateArch() ||
    !isAbsolute(appPath) ||
    basename(appPath) !== bundle ||
    !(await lstat(appPath)).isDirectory()
  )
    throw invalid()
  const app = await realpath(appPath)
  if (
    basename(app) !== bundle ||
    app.startsWith('/Volumes/') ||
    app.includes('/AppTranslocation/') ||
    app.includes('/.Trash/') ||
    app.includes('/' + prefix) ||
    app.includes('/' + legacyPrefix)
  )
    throw invalid()
  const parent = dirname(app)
  if ((await lstat(parent)).mode & 0o002) throw invalid()
  await access(parent, constants.W_OK | constants.X_OK)
  const original = await identity(app)
  const team = await verify(app, version, signal)
  const installer = join(app, 'Contents', 'Resources', 'app', 'build', 'install-update')
  if ((await realpath(installer)) !== installer) throw invalid()
  await access(installer, constants.X_OK)
  await retire(parent)
  signal.throwIfAborted()
  const stage = await mkdtemp(join(parent, prefix))
  // Create the marker before the first byte is downloaded. A force quit
  // during a download must not leave an unrecognizable partial image.
  try {
    await writeFile(join(stage, '.staged'), '', { flag: 'wx', mode: 0o600 })
  } catch (e) {
    await rmdir(stage).catch(() => {})
    throw e
  }
  const path = join(stage, 'release.dmg'),
    image = join(stage, 'image'),
    candidate = join(stage, bundle)
  let mounted = false
  let checked: string | undefined
  async function detach() {
    if (!mounted) return
    await run('/usr/bin/hdiutil', ['detach', '-quiet', image], opts).catch(() =>
      run('/usr/bin/hdiutil', ['detach', '-quiet', '-force', image], opts),
    )
    mounted = false
  }
  return {
    path,
    async verify(next: string) {
      const command = { ...opts, signal }
      await mkdir(image, { mode: 0o700 })
      try {
        await run(
          '/usr/bin/hdiutil',
          ['attach', '-quiet', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', image, path],
          command,
        )
        mounted = true
        const src = join(image, bundle)
        if (!(await lstat(src)).isDirectory()) throw invalid()
        await run('/usr/bin/ditto', [src, candidate], command)
      } finally {
        await detach()
      }
      await unlink(path)
      await rmdir(image).catch((e) => {
        if (e.code !== 'ENOENT') throw e
      })
      await verify(candidate, next, signal, team)
      checked = await identity(candidate)
    },
    async start() {
      if (!checked || (await identity(app)) !== original || (await identity(candidate)) !== checked)
        throw invalid()
      signal.throwIfAborted()
      const worker = spawn(installer, [app, candidate, original, checked, String(process.pid)], {
        env: environment,
        cwd: '/',
        detached: true,
        stdio: 'ignore',
      })
      await once(worker, 'spawn')
      worker.unref()
    },
    async dispose() {
      await detach()
      // The image directory must be empty and unmounted before removal.
      await rmdir(image).catch((e) => {
        if (e.code !== 'ENOENT') throw e
      })
      await rm(stage, { recursive: true, force: true })
    },
  }
}
