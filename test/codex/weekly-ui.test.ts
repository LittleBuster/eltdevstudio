import assert from 'node:assert/strict'
import test from 'node:test'
import { timeToReset } from '../../src/renderer/codex/weekly.ts'

test('weekly countdown uses elapsed time, stays readable under a day, and never resets on its own', () => {
  const hour = 3600000
  for (const [ms, value] of [
    [168 * hour, '7 д'],
    [49.5 * hour, '2 д 1 ч'],
    [24 * hour, '1 д'],
    [24 * hour - 1, '23 ч 59 м'],
    [hour, '1 ч'],
    [hour - 1, '59 мин'],
    [1, '< 1 мин'],
    [0, ''],
    [-1, ''],
    [NaN, ''],
  ] as const)
    assert.equal(timeToReset(ms), value)
})
