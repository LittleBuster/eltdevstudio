import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateAdvancedEdit } from '../../src/buffer/core/tools/edit-tools.ts'
import { validateIndex } from '../../src/buffer/core/tools/index-tools.ts'

test('multi-range reads and regular expressions reject malformed requests before signing', () => {
  const path = 'src/main.c'
  const range = { start_line: 10, end_line: 15 }
  const pattern = 'secret_pattern\\d+'
  validateIndex('read_ranges', { path, ranges: [range, { start_line: 1, end_line: 3 }] })
  for (const ranges of [[], [null], [{ ...range, extra: true }], [{ ...range, end_line: 1 }],
    [range, { start_line: 1, end_line: 300 }], Array(33).fill(range)]) {
    assert.throws(() => validateIndex('read_ranges', { path, ranges }))
  }
  const options = { pattern, paths: ['src', 'include'], extensions: ['c', '.h'], case_sensitive: false }
  assert.doesNotMatch(validateIndex('search_regex', options), /secret_pattern/)
  for (const override of [{ path }, { pattern: '[' }, { paths: ['../src'] }, { extensions: ['*'] },
    { paths: [] }, { case_sensitive: 'true' }]) {
    assert.throws(() => validateIndex('search_regex', { ...options, ...override }))
  }
})

test('bulk edits, semantic renames and rollbacks require a preview plan before committing', () => {
  const tools = {
    rollback: { checkpoint_id: 'a'.repeat(64) },
    replace_all: { path: 'src', extensions: ['c'], old_text: 'text_before', new_text: 'text_after' },
    semantic_rename: { path: 'main.c', paths: ['include/main.h'], line: 1, column: 5, new_name: 'new_symbol' },
  }
  for (const [name, args] of Object.entries(tools)) {
    const label = validateAdvancedEdit(name, args)
    assert.match(label, /предпросмотр/)
    assert.doesNotMatch(label, /text_before|text_after|new_symbol/)
    const apply = { ...args, dry_run: false }
    assert.throws(() => validateAdvancedEdit(name, apply), /expected_plan/)
    assert.throws(() => validateAdvancedEdit(name, { ...apply, expected_plan: 'bad' }))
    assert.doesNotMatch(validateAdvancedEdit(name, { ...apply, expected_plan: 'f'.repeat(64) }), /предпросмотр/)
  }
  validateAdvancedEdit('semantic_rename', {
    ...tools.semantic_rename, config: 'kernel/.config', profile: { include_paths: ['sdk'], defines: ['CONFIG_HW=1'] },
  })
  for (const override of [{ config: '../.config' }, { config: 'keys.txt' }, { profile: { include_paths: ['../sdk'] } },
    { profile: { defines: ['HW=1', 'HW=2'] } }, { profile: { standard: 'c++17' }, language: 'c' }, { column: 0 }, { line: 1.5 }, { paths: ['main.c'] }, { paths: ['../main.h'] },
    { paths: Array.from({ length: 33 }, (_, i) => i + '.c') }]) {
    assert.throws(() => validateAdvancedEdit('semantic_rename', { ...tools.semantic_rename, ...override }))
  }
  for (const override of [{ paths: ['main.c'] }, { path: '../src' }, { extensions: [] }]) {
    assert.throws(() => validateAdvancedEdit('replace_all', { ...tools.replace_all, ...override }))
  }
})
