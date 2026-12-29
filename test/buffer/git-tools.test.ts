import assert from 'node:assert/strict'
import test from 'node:test'
import { gitReadOnly, gitTools, validateGit } from '../../src/buffer/core/tools/git-tools.ts'
import { summaryFor } from '../../src/buffer/core/tools/dev-tools.ts'

const path = 'src/clock.c'
const expected_version = 'a'.repeat(64)
const hunk_ids = ['h1', 'h3']

test('Git history and conflict readers work in a batch, staging requires a separate write', () => {
  const requests = [
    { name: 'git_diff_page', arguments: { path, expected_version, offset: 75 } },
    { name: 'git_file_at_revision', arguments: { path, commit: 'abc1234', start_line: 40 } },
    { name: 'git_conflict_details', arguments: { path, start_line: 40, end_line: 55 } },
    { name: 'git_search_history', arguments: { query: 'private phrase', branch: 'origin/main' } },
  ]
  for (const { name, arguments: args } of requests) {
    assert.ok(gitReadOnly(name))
    assert.doesNotMatch(validateGit(name, args), /private phrase/)
    assert.throws(() => validateGit(name, { ...args, path: '../outside.c' }))
    assert.throws(() => validateGit(name, { ...args, path: 'src/*.c' }))
  }
  assert.ok(summaryFor('batch_query', { requests }))
  const write = { name: 'git_stage_hunks', arguments: { path, hunk_ids, expected_version } }
  assert.ok(validateGit(write.name, write.arguments))
  assert.ok(gitTools.find(t => t.name === write.name)?.annotations.destructiveHint)
  assert.throws(() => summaryFor('batch_query', { requests: [write] }))
})

test('Git operations reject invalid revisions, ranges, cursors and partial staging arguments', () => {
  const rejected: [string, Record<string, unknown>][] = [
    ['git_stage_hunks', { path, hunk_ids }],
    ['git_stage_hunks', { path, hunk_ids, expected_version, patch: 'untrusted' }],
    ['git_stage_hunks', { path, hunk_ids: [], expected_version }],
    ['git_stage_hunks', { path, hunk_ids: ['h1', 'h1'], expected_version }],
    ['git_stage_hunks', { path, hunk_ids: ['--unsafe-paths'], expected_version }],
    ['git_diff_page', { path, offset: 2 }],
    ['git_diff_page', { path, expected_version: 'bad' }],
    ['git_file_at_revision', { path, commit: 'HEAD~1' }],
    ['git_file_at_revision', { path, commit: 'HEAD', branch: 'main' }],
    ['git_conflict_details', { path, start_line: 3, end_line: 2 }],
    ['git_search_history', { path, query: 'a\nb' }],
  ]
  for (const [name, args] of rejected) assert.throws(() => validateGit(name, args))
})
