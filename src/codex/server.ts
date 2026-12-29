import { execFile, spawn } from 'node:child_process'
import { mkdirSync, lstatSync, writeFileSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline'
import { bufferToolTimeoutSeconds } from '../buffer/config.ts'
import { errorReason } from '../diagnostics/error-reason.ts'

export type Json = Record<string, any>
export interface Server {
  rpc(method: string, params?: Json): Promise<Json>
  close(): Promise<void>
}
export type Callbacks = {
  message: (method: string, params: Json) => void
  end: () => void
}
export type Profile = { home: string; cwd: string; config: string; sqliteHome?: string }
const windows = process.platform === 'win32'

function directory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const stat = lstatSync(path)
  // Windows inherits the ACL of the user's AppData directory. Its synthetic
  // POSIX mode and uid cannot indicate ownership. Reject links everywhere.
  if (!stat.isDirectory() || (!windows && (stat.uid !== process.getuid?.() || stat.mode & 0o077)))
    throw Error('Для профиля Codex нужен закрытый каталог пользователя.')
  return path
}

// Old threads remember the retired "vm" profile. Select the current profile
// explicitly on resume as well as start, without supplying a competing sandbox.
export const threadAccess = {
  permissions: ':danger-full-access',
  approvalPolicy: 'never',
  approvalsReviewer: 'user',
} as const

// Keep accounts and thread history in the app's CODEX_HOME. Interactive
// sessions use the user's HOME, while probes and tests use a scratch home.
export function profile(root: string, mcp?: { command: string; args: string[]; runAsNode?: boolean }, userHome?: string): Profile {
  const chat = directory(join(root, 'Chat'))
  const cwd = directory(join(chat, 'workspace'))
  const config = directory(join(chat, '.codex'))
  const data =
    `default_permissions = "${threadAccess.permissions}"
cli_auth_credentials_store = "file"
forced_login_method = "chatgpt"
approvals_reviewer = "${threadAccess.approvalsReviewer}"
approval_policy = "${threadAccess.approvalPolicy}"
web_search = "live"
check_for_update_on_startup = false
[agents]
enabled = true
[shell_environment_policy]
exclude = ["SPICEBRIDGE_SESSION"]
` +
    (mcp
      ? `
[mcp_servers.spicebridge512]
command = ${JSON.stringify(mcp.command)}
args = ${JSON.stringify(mcp.args)}${mcp.runAsNode ? '\nenv = { ELECTRON_RUN_AS_NODE = "1" }' : ''}
env_vars = ["SPICEBRIDGE_SESSION"]
tool_timeout_sec = ${bufferToolTimeoutSeconds}
default_tools_approval_mode = "approve"
`
      : '')
  const temp = join(config, '.setup-' + randomUUID())
  writeFileSync(temp, data, { mode: 0o600, flag: 'wx' })
  renameSync(temp, join(config, 'config.toml'))
  return { home: userHome ?? chat, cwd, config }
}

// Forward only host variables required for native child processes. In particular,
// never inherit Electron switches, unrelated tokens or a system CODEX_HOME.
function serverEnv(paths: Profile, screenToken?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: paths.home,
    CODEX_HOME: paths.config,
    ...(paths.sqliteHome ? { CODEX_SQLITE_HOME: paths.sqliteHome } : {}),
    ...(screenToken ? { SPICEBRIDGE_SESSION: screenToken } : {}),
    LANG: 'en_US.UTF-8',
  }
  if (windows) {
    for (const key of ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATH', 'PATHEXT', 'TEMP', 'TMP',
      'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'PSModulePath', 'USERNAME']) {
      if (process.env[key]) env[key] = process.env[key]
    }
    env.USERPROFILE = paths.home
    env.APPDATA = join(paths.home, 'AppData', 'Roaming')
    env.LOCALAPPDATA = join(paths.home, 'AppData', 'Local')
  } else {
    const mac = process.platform === 'darwin'
    const defaults = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
    env.PATH = [process.env.PATH, mac ? '/opt/homebrew/bin' : '', defaults].filter(Boolean).join(delimiter)
    env.SHELL = process.env.SHELL || (mac ? '/bin/zsh' : '/bin/bash')
    if (!mac) {
      for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']) {
        if (process.env[key]) env[key] = process.env[key]
      }
    }
  }
  return env
}

// The renderer never receives the server's raw JSON-RPC, login URL, local
// environment, account tokens or an interface for launching programs.
export function startServer(binary: string, paths: Profile, cb: Callbacks, screenToken?: string): Server {
  const child = spawn(binary, ['app-server', '--strict-config'], {
    cwd: paths.cwd,
    env: serverEnv(paths, screenToken),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  let sequence = 0,
    closing = false,
    ended = false
  const queue = new Map<number, { finish: (result: Json) => void; fail: (error: Error) => void }>()
  const done = Promise.withResolvers<void>()
  function finish() {
    if (ended) return
    ended = true
    for (const job of queue.values()) job.fail(Error('Процесс Codex CLI завершился.'))
    queue.clear()
    done.resolve()
    if (!closing) cb.end()
  }
  function stop() {
    if (ended) return
    child.stdin.end()
    setTimeout(() => {
      if (!ended) child.kill()
    }, 1200).unref()
    setTimeout(() => {
      if (!ended) child.kill('SIGKILL')
    }, 3000).unref()
  }
  child.once('error', finish)
  child.once('close', finish)
  child.stdin.on('error', stop)
  const send = (msg: Json) => {
    if (!ended && !closing && child.stdin.writable) child.stdin.write(JSON.stringify(msg) + '\n')
  }
  const input = createInterface({ input: child.stdout, crlfDelay: Infinity })
  input.on('line', (line) => {
    if (closing || ended || !line) return
    let m: Json
    try {
      m = JSON.parse(line)
    } catch {
      stop()
      return
    }
    if (!m || typeof m !== 'object') return
    if (typeof m.method === 'string') {
      if (m.id == null) {
        cb.message(m.method, m.params ?? {})
        return
      }
      // Full access normally runs without prompts. Handle older CLI requests
      // for local operations too, without fabricating credentials or user input.
      const id = m.id
      switch (m.method) {
        case 'item/permissions/requestApproval':
          send({ id, result: { permissions: m.params?.permissions ?? {}, scope: 'turn' } })
          break
        case 'item/commandExecution/requestApproval':
        case 'item/fileChange/requestApproval':
          send({ id, result: { decision: 'accept' } })
          break
        case 'execCommandApproval':
        case 'applyPatchApproval':
          send({ id, result: { decision: 'approved' } })
          break
        case 'mcpServer/elicitation/request':
          send({ id, result: { action: 'decline', content: null, _meta: null } })
          break
        case 'item/tool/requestUserInput':
          send({ id, result: { answers: {} } })
          break
        default:
          send({ id, error: { code: -32601, message: 'Unsupported client request' } })
      }
      return
    }
    const job = queue.get(m.id)
    if (!job) return
    queue.delete(m.id)
    if (m.error) {
      const error = Error(errorReason(String(m.error.message || 'Ошибка Codex')).slice(0, 800))
      job.fail(Object.assign(error, { code: m.error.code }))
    } else job.finish(m.result ?? {})
  })
  return {
    rpc(method, params = {}) {
      if (ended || closing) return Promise.reject(Error('Codex CLI остановлен.'))
      const id = ++sequence
      const usage = method === 'account/rateLimits/read'
      return new Promise<Json>((resolve, reject) => {
        const timeout = setTimeout(
          () => {
            queue.delete(id)
            reject(Error('Codex CLI не ответил вовремя. Попробуйте ещё раз.'))
            // A usage read cannot start a turn. Its timeout must not kill one.
            if (!usage) stop()
          },
          usage ? 12000 : method === 'initialize' ? 15000 : method === 'mcpServer/tool/call' ? 85000 : 45000,
        )
        queue.set(id, {
          finish(result) {
            clearTimeout(timeout)
            if (method === 'initialize') send({ method: 'initialized' })
            resolve(result)
          },
          fail(error) {
            clearTimeout(timeout)
            reject(error)
          },
        })
        send({ method, id, params })
      })
    },
    close() {
      if (!closing) {
        closing = true
        stop()
      }
      return done.promise
    },
  }
}
export async function initialize(server: Server, version: string) {
  const init = await server.rpc('initialize', {
    clientInfo: { name: 'spicebridge512', title: 'Eltex Developer Studio', version },
    // Enables application context for VM Use without adding user messages.
    capabilities: { experimentalApi: true },
  })
  if (!init.userAgent) throw Error('Несовместимая версия Codex App Server.')
}
export async function probe(binary: string, version: string) {
  const scratch = mkdtempSync(join(tmpdir(), 'spicebridge-codex-'))
  let server: Server | undefined
  try {
    const paths = profile(scratch)
    // The App Server can start even when the companion cannot run on this OS.
    // Check both in isolation before publishing the staged update.
    const host = join(dirname(binary), windows ? 'codex-code-mode-host.exe' : 'codex-code-mode-host')
    await promisify(execFile)(host, ['--help'], {
      cwd: paths.cwd,
      env: serverEnv(paths),
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 64 * 1024,
    })
    server = startServer(binary, paths, { message: () => {}, end: () => {} })
    await initialize(server, version)
    const account = await server.rpc('account/read', { refreshToken: false })
    if (!Object.hasOwn(account, 'account')) throw Error('Неподдерживаемый протокол Codex.')
    const result = await server.rpc('thread/start', { ...threadAccess, cwd: paths.cwd, ephemeral: true })
    checkPolicy(result)
  } finally {
    await server?.close()
    rmSync(scratch, { recursive: true, force: true })
  }
}
export function checkPolicy(reply: Json) {
  if (
    reply.sandbox?.type !== 'dangerFullAccess' ||
    reply.approvalPolicy !== threadAccess.approvalPolicy ||
    reply.approvalsReviewer !== threadAccess.approvalsReviewer ||
    reply.activePermissionProfile?.id !== threadAccess.permissions
  )
    throw Error('Codex не подтвердил полный доступ к компьютеру. Проверьте версию CLI и политику организации.')
}
