// Node/Electron use "x64" in artifact names. Apple's toolchain calls it "x86_64".
export const macArch =
  process.platform === 'darwin' && (process.arch === 'arm64' || process.arch === 'x64')
    ? { arm64: 'arm64', x64: 'x86_64' }[process.arch]
    : undefined
