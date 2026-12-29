import test from 'node:test'
import assert from 'node:assert/strict'
import { releaseVersion } from '../../scripts/packaging/release-version.ts'

test('auto-release bumps the highest stable patch, once per commit', () => {
  assert.equal(releaseVersion('0.3.0', []), '0.3.1')
  const tags = ['v0.3.9', 'v0.3.11', 'v0.1.99', 'v7.0.0-rc.1', 'other', 'v1.0.03']
  assert.equal(releaseVersion('0.3.0', tags), '0.3.12')
  assert.equal(releaseVersion('0.4.0', tags), '0.4.1')
  assert.equal(releaseVersion('0.3.0', tags, ['v0.3.9']), '0.3.9')
  assert.throws(() => releaseVersion('1.0.0', ['v2.0.99999999']))
})
