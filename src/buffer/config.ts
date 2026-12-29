// A large snapshot can take hours over a slow SPICE register. The protocol
// separately times out stalled frames and supports cancellation during transfer.
export const bufferToolTimeoutSeconds = 24 * 60 * 60

// Keep in sync with the Buffer512 host approval groups.
const permissions = {
  mcpAutoSession: [
    'start_edit_session',
    'end_edit_session',
    'project_status',
    'check_connection',
    'open_project',
    'close_project',
    'transfer_stats',
    'operation_status',
  ],
  mcpSnapshotOnly: ['read_file', 'list_files', 'grep', 'find_symbol'],
  mcpAutoIndex: [
    'project_summary',
    'project_tree',
    'file_outline',
    'get_function',
    'get_struct',
    'get_callers',
    'get_callees',
    'get_dependencies',
    'get_references',
    'get_changes',
    'read_source',
    'read_ranges',
    'search_regex',
    'file_info',
    'search_code',
    'find_definition',
    'get_macros',
    'expand_macro',
    'get_ifdefs',
    'get_config',
    'get_type',
    'get_struct_usage',
    'get_call_graph',
    'get_include_tree',
    'get_diagnostics',
    'get_reverse_includes',
    'get_affected_files',
    'diagnostics_diff',
    'analysis_profile',
    'find_implementations',
    'get_struct_layout',
    'find_unused',
    'project_context',
    'memory_search',
    'memory_get',
  ],
  mcpAutoEdit: [
    'create_file',
    'edit_file',
    'rename_file',
    'delete_file',
    'create_directory',
    'remove_directory',
    'copy_file',
    'append_file',
    'edit_lines',
    'apply_patch',
    'multi_edit',
    'rename_symbol',
    'replace_all',
    'semantic_rename',
    'format_code',
    'restore_file',
    'checkpoint',
    'rollback',
    'memory_save',
    'memory_delete',
  ],
  mcpAutoGit: [
    'git_status',
    'git_diff',
    'git_diff_page',
    'git_file_at_revision',
    'git_conflict_details',
    'git_search_history',
    'git_log',
    'git_branches',
    'git_branch_info',
    'git_branch_compare',
    'git_reflog',
    'git_review',
    'git_blame',
    'git_show',
    'git_diff_branches',
    'git_stash_list',
    'git_tags',
  ],
  mcpAutoGitWrite: [
    'git_fetch',
    'git_pull',
    'git_push',
    'git_stage',
    'git_stage_hunks',
    'git_unstage',
    'git_commit',
    'git_switch',
    'git_branch_create',
    'git_branch_rename',
    'git_branch_upstream',
    'git_branch_delete',
    'git_merge',
    'git_merge_continue',
    'git_merge_abort',
    'git_amend',
    'git_rebase',
    'git_rebase_continue',
    'git_rebase_abort',
    'git_cherry_pick',
    'git_cherry_pick_continue',
    'git_cherry_pick_abort',
    'git_stash',
    'git_restore',
    'git_tag_create',
  ],
}
const labels: Record<keyof typeof permissions, string> = {
  mcpAutoSession: 'Связь, сессии, снимки и статистика',
  mcpSnapshotOnly: 'Чтение и поиск только в снимке',
  mcpAutoIndex: 'Исходники, анализ C/C++ и память проекта',
  mcpAutoEdit: 'Правки, удаление, откат и запись заметок',
  mcpAutoGit: 'Просмотр статуса, истории и различий Git',
  mcpAutoGitWrite: 'Изменения в Git, push и удаление веток',
}
export const groups = Object.entries(permissions).map(([id, tools]) => ({
  id,
  label: labels[id as keyof typeof permissions],
  tools,
}))

// Use a separate server name. Never edit the user's existing Codex configuration.
export function makeConfig(path: string, args: string[], selected: string[]): string {
  const enabled = new Set(selected)
  const all = groups.every((g) => enabled.has(g.id))
  const flags = [...args]
  if (enabled.has('mcpSnapshotOnly')) flags.push('--snapshot-only')
  if (enabled.has('mcpAutoEdit')) flags.push('--session-edits')
  const result = [
    '[mcp_servers.spicebridge512]',
    'command = ' + JSON.stringify(path),
    'args = ' + JSON.stringify(flags),
    'tool_timeout_sec = ' + bufferToolTimeoutSeconds,
    'default_tools_approval_mode = "' + (all ? 'approve' : 'prompt') + '"',
  ]
  if (!all) {
    const tools = groups.filter((g) => enabled.has(g.id)).flatMap((g) => g.tools)
    if (enabled.has('mcpAutoIndex') && enabled.has('mcpAutoGit')) tools.push('batch_query')
    for (const name of tools) {
      result.push('', '[mcp_servers.spicebridge512.tools.' + name + ']', 'approval_mode = "approve"')
    }
  }
  return result.join('\n') + '\n'
}
