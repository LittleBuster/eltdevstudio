import { type ToolSpec, type Rule, type ToolArgs, type ObjectRule, isRecord, validInteger } from './tool-types.ts'
import { analysisContext, validateAnalysis } from './analysis-tools.ts'
// A single wire contract for both ends of a signed edit session.
import { relativeParts, isSource, sourceText } from './project.ts'
const file = { type: 'string' as const, minLength: 1, maxLength: 1024, description: 'Относительный путь к исходнику.' }
const paths = { type: 'array' as const, items: file, minItems: 1, uniqueItems: true }
const scope = { ...file, description: 'Относительный путь к папке или файлу.' }
const extension = { type: 'string' as const, pattern: '^[.]?[a-zA-Z0-9]{1,16}$' }
const position = { type: 'integer' as const, minimum: 1, maximum: 10000000 }
const hash = { type: 'string' as const, pattern: '^[0-9a-fA-F]{64}$' }
const expected_sha256 = { ...hash, description: 'SHA-256 из read_source или file_info до начала операции.' }
const identifier = { type: 'string' as const, pattern: '^[A-Za-z_$][A-Za-z0-9_$]{0,127}$' }
const fragment = { type: 'string' as const, minLength: 0 }
const dry_run = { type: 'boolean' as const, description: 'true для просмотра плана без записи.' }
const preview = {
  dry_run,
  expected_plan: {
    ...hash,
    description: 'Передай plan из предварительного просмотра, чтобы отклонить устаревшие правки.',
  },
}
const byDefault = { ...preview, dry_run: { ...dry_run, default: true } }
const object = (properties: Record<string, Rule>, required: string[]): ObjectRule => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
const edit = object({ path: file, old_text: { ...fragment, minLength: 1 }, new_text: fragment, expected_sha256 }, [
  'path',
  'old_text',
  'new_text',
])
const version = {
  type: 'string' as const,
  pattern:
    '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}\\.[0-9]{3}Z-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$',
}
const styles = ['LLVM', 'Google', 'Chromium', 'Mozilla', 'WebKit', 'Microsoft', 'GNU']
const specs: ToolSpec[] = [
  [
    'apply_patch',
    'Применить unified diff UTF-8 по точному контексту. Поддерживает создание и удаление через /dev/null, без переименований и перемещения блоков.',
    { patch: { ...fragment, minLength: 1 }, ...preview },
    ['patch'],
  ],
  [
    'multi_edit',
    'Заменить фрагменты в одном или нескольких файлах по порядку. Каждый old_text должен встретиться один раз. Хеши относятся к исходным файлам.',
    { edits: { type: 'array', items: edit, minItems: 1 }, ...preview },
    ['edits'],
  ],
  [
    'rename_symbol',
    'Лексически переименовать идентификатор C/C++ в paths или по проекту. Одноимённые сущности в разных областях видимости не различаются. Сначала проверь план, затем передай dry_run=false и expected_plan.',
    { old_name: identifier, new_name: identifier, paths, ...byDefault },
    ['old_name', 'new_name'],
  ],
  [
    'format_code',
    'Форматировать один файл C/C++ через clang-format, без чтения конфигурации проекта. Стиль по умолчанию LLVM.',
    { path: file, style: { type: 'string', enum: styles }, expected_sha256, ...preview },
    ['path'],
  ],
  [
    'restore_file',
    'Восстановить последнюю копию файла из .buffer512-trash или конкретную version. При list=true только перечислить версии.',
    { path: file, version, list: { type: 'boolean' }, expected_sha256, ...preview },
    ['path'],
  ],
  [
    'checkpoint',
    'Передай paths, чтобы сохранить контрольную точку. Можно указать будущие файлы в существующих каталогах. Для списка точек текущего проекта передай только list=true.',
    { paths, list: { type: 'boolean' } },
    [],
  ],
  [
    'rollback',
    'Вернуть выбранные в checkpoint файлы, включая удаление вновь созданных. По умолчанию предпросмотр. Для отката передай dry_run=false и expected_plan из ответа.',
    { checkpoint_id: { type: 'string', pattern: '^[a-f0-9]{64}$' }, ...byDefault },
    ['checkpoint_id'],
  ],
  [
    'replace_all',
    'Буквально заменить все неперекрывающиеся вхождения в исходниках. Укажи path для папки или файла, либо paths для списка файлов. Без них поиск по всему проекту. Фильтры extensions и case_sensitive. Сначала проверь план, затем передай dry_run=false и expected_plan. Для отката вернётся checkpoint_id.',
    {
      old_text: { ...fragment, minLength: 1 },
      new_text: fragment,
      case_sensitive: { type: 'boolean', default: true },
      path: scope,
      paths,
      extensions: { type: 'array', items: extension, minItems: 1, uniqueItems: true },
      ...byDefault,
    },
    ['old_text', 'new_text'],
  ],
  [
    'semantic_rename',
    'Переименовать символ C/C++ через clangd в позиции line,column (с 1, UTF-16). Передай до 32 дополнительных файлов проекта в paths. Укажи файлы вместе с заголовками, при необходимости передай config и profile как для get_diagnostics. Сначала проверь план, затем передай dry_run=false и expected_plan.',
    {
      path: file,
      line: position,
      column: position,
      new_name: { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]{0,127}$' },
      ...analysisContext,
      paths: { ...paths, maxItems: 32 },
      expected_sha256,
      ...byDefault,
    },
    ['path', 'line', 'column', 'new_name'],
  ],
]
const editTools = specs.map(([name, description, properties, required = []]) => ({
  name,
  description:
    description +
    ' Сессия MCP с правом записи на Ubuntu. Патч применяется на Ubuntu локально. При потере ответа проверь результат до повтора.',
  inputSchema: object(properties, required),
  annotations: { readOnlyHint: false, destructiveHint: name !== 'checkpoint', openWorldHint: true },
}))
const isAdvancedEdit = (name: string) => editTools.some((t) => t.name === name)
function bad(): never {
  throw Error('Проверь параметры операции с исходниками.')
}
function validate(rule: Rule, v: unknown) {
  switch (rule.type) {
    case 'object':
      if (!isRecord(v) || rule.required.some((k) => !Object.hasOwn(v, k))) bad()
      for (const key of Object.keys(v)) {
        if (!Object.hasOwn(rule.properties, key)) bad()
        validate(rule.properties[key], v[key])
      }
      break
    case 'array':
      if (
        !Array.isArray(v) ||
        (rule.minItems !== undefined && v.length < rule.minItems) ||
        (rule.maxItems !== undefined && v.length > rule.maxItems) ||
        (rule.uniqueItems && new Set(v).size !== v.length)
      )
        bad()
      for (const item of v) validate(rule.items, item)
      break
    case 'boolean':
      if (typeof v !== 'boolean') bad()
      break
    case 'integer':
      if (!validInteger(v, rule)) bad()
      break
    case 'string':
      if (
        typeof v !== 'string' ||
        !v.isWellFormed() ||
        (rule.minLength && !v.length) ||
        (rule.maxLength && Buffer.byteLength(v) > rule.maxLength) ||
        (rule.enum && !rule.enum.includes(v)) ||
        (rule.pattern && !new RegExp(rule.pattern).test(v))
      )
        bad()
      if (rule === file) {
        const parts = relativeParts(v)
        if (!parts.length || !isSource(parts.at(-1))) bad()
      } else if (rule === scope) relativeParts(v)
      else if (!sourceText(v.replaceAll('\r\n', '\n'))) bad()
      break
    default:
      bad()
  }
}
function validateAdvancedEdit(name: string, args: ToolArgs) {
  const tool = editTools.find((t) => t.name === name)
  if (!tool) bad()
  validate(tool.inputSchema, args)
  if (name === 'semantic_rename') {
    const { path, config, language, profile } = args
    validateAnalysis('get_diagnostics', {
      path,
      ...(config !== undefined && { config }),
      ...(language !== undefined && { language }),
      ...(profile !== undefined && { profile }),
    })
  }
  if (['rollback', 'replace_all', 'semantic_rename'].includes(name) && args.dry_run === false && !args.expected_plan)
    throw Error('Сначала запроси предпросмотр с dry_run=true и передай полученный plan в expected_plan.')
  if (
    (name === 'rename_symbol' && args.old_name === args.new_name) ||
    (name === 'replace_all' && (args.old_text === args.new_text || (args.path !== undefined && args.paths !== undefined))) ||
    (name === 'semantic_rename' && Array.isArray(args.paths) && args.paths.includes(args.path)) ||
    (name === 'multi_edit' &&
      Array.isArray(args.edits) &&
      args.edits.some((edit) => isRecord(edit) && edit.old_text === edit.new_text)) ||
    (name === 'checkpoint' && !args.list && !args.paths) ||
    (args.list && Object.keys(args).some((key) => key !== 'list' && key !== 'path'))
  )
    bad()
  const dry = args.dry_run ?? ['rename_symbol', 'rollback', 'replace_all', 'semantic_rename'].includes(name)
  return (
    'Правки · ' +
    name +
    (args.list ? ' · версии' : dry ? ' · предпросмотр' : '') +
    (args.path
      ? ' · ' + args.path
      : Array.isArray(args.paths)
        ? ' · файлов ' + args.paths.length
        : Array.isArray(args.edits)
          ? ' · замен ' + args.edits.length
          : '')
  )
}
export { editTools, isAdvancedEdit, validateAdvancedEdit }
