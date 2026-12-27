// esbuild substitutes the host platform when bundling the sandboxed renderer.
export const isMac = process.platform === 'darwin'
export const hostName = isMac ? 'Mac' : 'ПК'
export const commandKey = isMac ? '⌘' : 'Ctrl+'
export const shiftCommandKey = isMac ? '⇧⌘' : 'Ctrl+Shift+'
export const fullscreenKey = isMac ? '⌃⌘F' : 'F11'

export function compactFolder(path: string) {
  const separator = process.platform === 'win32' ? /[\\/]/ : /\//
  const last = path.split(separator).at(-1)
  return last === path ? path : (process.platform === 'win32' ? '…\\' : '…/') + last
}
