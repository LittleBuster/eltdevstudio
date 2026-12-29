import { mkdirSync } from 'node:fs'
import { proxy, screenTool, vmInputTool, attachmentTool, vmSpeedTestTool } from './transport.ts'
import * as core from './core/index.ts'

// Both the GUI-backed and the Windows Node-only launcher use the same
// permission checks, token binding, and list of tools.
export async function serveStdio(root: string, version: string, args: string[]) {
  const offset = args.indexOf('--mcp')
  if (offset < 0) return 64
  const flags = args.slice(offset + 1)
  if (flags.some((f) => !['--snapshot-only', '--session-edits', '--embedded'].includes(f)))
    return 64
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const link = proxy(root, {
    snapshotOnly: flags.includes('--snapshot-only'),
    sessionEditsOnly: flags.includes('--session-edits'),
    embedded: flags.includes('--embedded'),
  })
  try {
    const tools =
      flags.length === 1 && flags[0] === '--embedded' && process.env.SPICEBRIDGE_SESSION
        ? [...core.allTools, screenTool, vmInputTool, attachmentTool, vmSpeedTestTool]
        : core.allTools
    await core.serveMcp({ tools, call: link.call, version })
  } finally {
    link.close()
  }
  return 0
}
