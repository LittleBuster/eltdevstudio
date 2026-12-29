import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const versionPattern = /^v(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/
const parts = (tag: string) => versionPattern.exec(tag)?.slice(1).map(Number)
const compare = ([a, b, c]: number[], [x, y, z]: number[]) => a - x || b - y || c - z

// The source version is the floor. Published tags are the durable counter,
// including across merges from branches with an older package.json.
export function releaseVersion(base: string, tags: string[], own: string[] = []) {
  const floor = parts('v' + base)
  if (!floor) throw Error('Invalid package version')
  const existing = own
    .map(parts)
    .filter((v) => v !== undefined)
    .sort(compare)
    .at(-1)
  if (existing) return existing.join('.')
  const highest = tags
    .map(parts)
    .filter((v) => v !== undefined)
    .concat([floor])
    .sort(compare)
    .at(-1)!
  highest[2]++
  const version = highest.join('.')
  if (!parts('v' + version)) throw Error('Patch version overflow')
  return version
}
if (import.meta.main) {
  const git = (...args: string[]) =>
    execFileSync('git', ['tag', '--list', 'v*', ...args], { encoding: 'utf8' })
      .trim()
      .split('\n')
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
  console.log(releaseVersion(version, git(), git('--points-at', 'HEAD')))
}
