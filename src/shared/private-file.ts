import { execFileSync } from 'node:child_process'
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

const windows = process.platform === 'win32'

// .NET Framework in Windows PowerShell ships with Windows. Use the actual SID,
// never a translated account name or Node's synthetic Windows uid/mode bits.
// The command is constant. File names never become code and data goes via stdin.
function security(command: string, name: string, input = '') {
  const root = process.env.SystemRoot || 'C:\\Windows'
  try {
    execFileSync(
      join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      [
        '-NoProfile', '-NonInteractive', '-Command',
        "$ErrorActionPreference='Stop'; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User; " + command,
      ],
      {
        env: {
          SystemRoot: root, WINDIR: root, PATH: join(root, 'System32'),
          TEMP: process.env.TEMP, USERPROFILE: process.env.USERPROFILE, SB512_NAME: name,
        },
        windowsHide: true, timeout: 8000, input, stdio: 'pipe',
      },
    )
  } catch {
    throw Error('Не удалось проверить права доступа текущего пользователя Windows.')
  }
}

export function readPrivate(file: string, limit: number) {
  const before = lstatSync(file, { bigint: true })
  if (!before.isFile() || before.nlink !== 1n || before.size > limit) throw Error()
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = fstatSync(fd, { bigint: true })
    if (stat.dev !== before.dev || stat.ino !== before.ino || stat.nlink !== 1n || stat.size > limit)
      throw Error()
    if (windows) {
      security(
        `
        $acl=[IO.File]::GetAccessControl($env:SB512_NAME)
        $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
        if (!$acl.AreAccessRulesProtected -or $acl.GetOwner($sid.GetType()) -ne $sid -or
            $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid) { exit 1 }
        `,
        file,
      )
    } else if (stat.mode & 0o077n || stat.uid !== BigInt(process.getuid!())) throw Error()
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

export function writePrivate(file: string, data: string) {
  const temp = file + '.' + randomUUID()
  try {
    if (windows) {
      security(
        `
        $acl=[Security.AccessControl.FileSecurity]::new()
        $acl.SetOwner($sid)
        $acl.SetAccessRuleProtection($true,$false)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow'))
        $f=[IO.FileStream]::new($env:SB512_NAME,[IO.FileMode]::CreateNew,
          [Security.AccessControl.FileSystemRights]::Write,[IO.FileShare]::None,4096,[IO.FileOptions]::WriteThrough,$acl)
        try { [Console]::OpenStandardInput().CopyTo($f) } finally { $f.Dispose() }
        `,
        temp, data,
      )
    } else writeFileSync(temp, data, { mode: 0o600, flag: 'wx', flush: true })
    renameSync(temp, file)
  } catch (error) {
    try { unlinkSync(temp) } catch {}
    throw error
  }
}

// Apply a protected DACL to the named pipe itself before publishing it. Deny
// network logons (even with the same account). Clients also check its owner
// before sending any MCP traffic, in case the app crashed and left a stale file.
export function checkPipe(name: string, server: boolean) {
  security(
    `
    $serve=${server ? '$true' : '$false'}
    $rights=[IO.Pipes.PipeAccessRights]'Read, ReadPermissions'
    if ($serve) { $rights=$rights -bor [IO.Pipes.PipeAccessRights]'ChangePermissions,TakeOwnership' }
    $p=[IO.Pipes.NamedPipeClientStream]::new('.',$env:SB512_NAME,$rights,'None','Identification','None')
    try {
      $p.Connect(2000)
      if ($serve) {
        $acl=[IO.Pipes.PipeSecurity]::new()
        $acl.SetSecurityDescriptorSddlForm("D:P(D;;GA;;;NU)(A;;GA;;;$sid)",[Security.AccessControl.AccessControlSections]::Access)
        $acl.SetOwner($sid)
        $p.SetAccessControl($acl)
      }
      if ($p.GetAccessControl().GetOwner($sid.GetType()) -ne $sid) { exit 1 }
    } finally { $p.Dispose() }
    `,
    name,
  )
}
