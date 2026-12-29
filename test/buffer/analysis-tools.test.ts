import assert from 'node:assert/strict'
import { test } from 'node:test'
import { analysisTools } from '../../src/buffer/core/tools/analysis-tools.ts'
import { hasResult, summaryFor } from '../../src/buffer/core/tools/dev-tools.ts'

const profile = { arch: 'mipsel', standard: 'gnu11', include_paths: ['sdk/include'], defines: ['PORTS=8'] }
const path = 'include/board.h'
const symbol = 'board'

test('C/C++ analysis can run as read-only requests and in batches without logging macro values', () => {
  const requests = [
    { name: 'analysis_profile', arguments: profile },
    { name: 'get_reverse_includes', arguments: { path, profile } },
    { name: 'get_affected_files', arguments: { path, symbol, profile } },
    { name: 'find_implementations', arguments: { symbol } },
    { name: 'find_unused', arguments: {} },
    { name: 'get_struct_layout', arguments: { path, symbol, profile } },
    { name: 'diagnostics_diff', arguments: { path, baseline: 'a'.repeat(32), profile } },
  ]
  for (const request of requests) {
    const tool = analysisTools.find(({ name }) => name === request.name)
    assert.ok(tool?.annotations.readOnlyHint && hasResult(request.name))
    assert.doesNotMatch(summaryFor(request.name, request.arguments), /PORTS=8/)
  }
  summaryFor('batch_query', { requests })
})

test('C/C++ analysis rejects invalid profiles and mismatched settings before sending requests', () => {
  for (const settings of [
    { defines: ['N=2', 'N=4'] },
    { defines: ['X=1\n#define Y'] },
    { include_paths: ['/outside'] },
    { include_paths: ['../other'] },
    { arch: '-m32' },
    { flags: ['-include'] },
  ]) {
    assert.throws(() => summaryFor('analysis_profile', settings))
    assert.throws(() => summaryFor('get_diagnostics', { path, profile: settings }))
  }
  assert.throws(() => summaryFor('get_struct_layout', { path, symbol, arch: 'arm', profile }))
  assert.throws(() => summaryFor('diagnostics_diff', { path, baseline: 'broken' }))
  assert.throws(() => summaryFor('get_affected_files', {}))
})
