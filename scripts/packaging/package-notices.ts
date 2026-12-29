import { copyFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { findPackageJSON } from 'node:module'
import { dirname, join } from 'node:path'

// The JavaScript bundle and native serial addon ship on every platform.
export function copyNodeNotices(notices: string) {
  const roots = [
    'lucide',
    '@noble/hashes',
    'marked',
    'nodemailer',
    'imapflow',
    'postal-mime',
    '@xterm/xterm',
    '@xterm/addon-fit',
    '@xterm/addon-search',
    '@serialport/bindings-cpp',
    '@serialport/stream',
  ]
  // Resolve dependencies from the importing package so nested versions are included.
  const manifests = new Set(roots.map((name) => findPackageJSON(name, import.meta.url)))
  const versions = new Map<string, Set<string>>()
  for (const manifest of manifests) {
    if (!manifest) throw Error('Unable to locate the package manifest for a bundled dependency')
    const { name, version, dependencies = {} } = JSON.parse(readFileSync(manifest, 'utf8'))
    for (const dependency of Object.keys(dependencies)) {
      // build.ts replaces this loader with a direct require of serialport.node.
      if (dependency !== 'node-gyp-build') manifests.add(findPackageJSON(dependency, manifest))
    }
    const seen = versions.get(name) ?? new Set()
    if (seen.has(version)) continue
    const stem = name.replace('/', '-') + (seen.size ? '-' + version : '')
    versions.set(name, seen.add(version))
    const dir = dirname(manifest)
    // @zone-eu/mailsplit offers MIT or EUPL. Use its MIT license.
    const file = readdirSync(dir).find((file) => /^license(?:\.(?:md|txt|mit))?$/i.test(file))
    if (!file) throw Error('Missing license for ' + name)
    copyFileSync(join(dir, file), join(notices, stem + '.txt'))
  }

  // Nodemailer vendors punycode.js. Its MIT notice is a plain comment stripped by esbuild.
  const source = readFileSync(new URL(import.meta.resolve('nodemailer/lib/punycode')), 'utf8')
  const notice = source.match(/^\/\*([\s\S]*?)\*\//)?.[1].trim()
  if (!notice?.includes('Copyright Mathias Bynens')) throw Error('Missing nodemailer punycode notice')
  writeFileSync(join(notices, 'nodemailer-punycode.txt'), notice + '\n')
}
