'use strict';
// A single wire contract for both ends of a signed edit session.
const {relativeParts,isSource,sourceText}=require('./project.cjs');
const file={type:'string',minLength:1,maxLength:1024,description:'Относительный путь к исходнику.'};
const paths={type:'array',items:file,minItems:1,maxItems:64,uniqueItems:true};
const hash={type:'string',pattern:'^[0-9a-fA-F]{64}$'};
const expected_sha256={...hash,description:'SHA-256 из read_source или file_info до начала операции.'};
const identifier={type:'string',pattern:'^[A-Za-z_$][A-Za-z0-9_$]{0,127}$'};
const fragment={type:'string',minLength:0,maxLength:32768};
const dry_run={type:'boolean',description:'true для просмотра плана без записи.'};
const preview={dry_run,expected_plan:{...hash,description:'Передай plan из предварительного просмотра, чтобы отклонить устаревшие правки.'}};
const byDefault={...preview,dry_run:{...dry_run,default:true}};
const object=(properties,required)=>({type:'object',properties,required,additionalProperties:false});
const edit=object({path:file,old_text:{...fragment,minLength:1},new_text:fragment,expected_sha256},
  ['path','old_text','new_text']);
const version={type:'string',pattern:'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}\\.[0-9]{3}Z-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$'};
const styles=['LLVM','Google','Chromium','Mozilla','WebKit','Microsoft','GNU'];
const specs=[
  ['apply_patch','Применить unified diff UTF-8 по точному контексту. Поддерживает создание и удаление через /dev/null, без переименований и перемещения блоков.',
    {patch:{...fragment,minLength:1,maxLength:61440},...preview},['patch']],
  ['multi_edit','Заменить фрагменты в одном или нескольких файлах по порядку. Каждый old_text должен встретиться один раз. Хеши относятся к исходным файлам.',
    {edits:{type:'array',items:edit,minItems:1,maxItems:64},...preview},['edits']],
  ['rename_symbol','Лексически переименовать идентификатор C/C++ в paths или по проекту. Одноимённые сущности в разных областях видимости не различаются. Сначала проверь план, затем передай dry_run=false и expected_plan.',
    {old_name:identifier,new_name:identifier,paths,...byDefault},['old_name','new_name']],
  ['format_code','Форматировать один файл C/C++ через clang-format, без чтения конфигурации проекта. Стиль по умолчанию LLVM.',
    {path:file,style:{type:'string',enum:styles},expected_sha256,...preview},['path']],
  ['restore_file','Восстановить последнюю копию файла из .buffer512-trash или конкретную version. При list=true только перечислить версии.',
    {path:file,version,list:{type:'boolean'},expected_sha256,...preview},['path']],
  ['checkpoint','Передай paths, чтобы сохранить контрольную точку. Можно указать будущие файлы в существующих каталогах. Для списка точек текущего проекта передай только list=true.',
    {paths,list:{type:'boolean'}},[]],
  ['rollback','Вернуть выбранные в checkpoint файлы, включая удаление вновь созданных. По умолчанию предпросмотр. Для отката передай dry_run=false и expected_plan из ответа.',
    {checkpoint_id:{type:'string',pattern:'^[a-f0-9]{64}$'},...byDefault},['checkpoint_id']]
];
const editTools=specs.map(([name,description,properties,required])=>({
  name,description:description+' Сессия MCP с правом записи на Ubuntu. До 64 файлов по 96 КиБ. При потере ответа проверь результат до повтора.',
  inputSchema:object(properties,required),annotations:{readOnlyHint:false,destructiveHint:name!=='checkpoint',openWorldHint:true}
}));
const isAdvancedEdit=name=>editTools.some(t=>t.name===name);
const bad=()=>{throw Error('Проверь параметры операции с исходниками.')};
function validate(rule,v){
  switch(rule.type){
    case 'object':
      if(!v||Object.getPrototypeOf(v)!==Object.prototype||rule.required.some(k=>!Object.hasOwn(v,k)))bad();
      for(const key of Object.keys(v)){
        if(!Object.hasOwn(rule.properties,key))bad();
        validate(rule.properties[key],v[key]);
      }
      break;
    case 'array':
      if(!Array.isArray(v)||v.length<rule.minItems||v.length>rule.maxItems||
         (rule.uniqueItems&&new Set(v).size!==v.length))bad();
      for(const item of v)validate(rule.items,item);
      break;
    case 'boolean':if(typeof v!=='boolean')bad();break;
    case 'string':
      if(typeof v!=='string'||!v.isWellFormed()||(rule.minLength&&!v.length)||
        (rule.maxLength&&Buffer.byteLength(v)>rule.maxLength)||(rule.enum&&!rule.enum.includes(v))||
        (rule.pattern&&!new RegExp(rule.pattern).test(v)))bad();
      if(rule===file){
        const parts=relativeParts(v);
        if(!parts.length||!isSource(parts.at(-1)))bad();
      }else if(!sourceText(v.replaceAll('\r\n','\n')))bad();
      break;
    default:bad();
  }
}
function validateAdvancedEdit(name,args){
  const tool=editTools.find(t=>t.name===name);
  if(!tool)bad();
  validate(tool.inputSchema,args);
  if((name==='rename_symbol'&&args.old_name===args.new_name)||
     (name==='multi_edit'&&args.edits.some(edit=>edit.old_text===edit.new_text))||
     (name==='checkpoint'&&!args.list&&!args.paths)||
     (args.list&&Object.keys(args).some(key=>key!=='list'&&key!=='path')))bad();
  if(Buffer.byteLength(JSON.stringify(args))>63*1024)throw Error('Раздели изменения на запросы до 63 КиБ.');
  const dry=args.dry_run??(name==='rename_symbol'||name==='rollback');
  return 'Правки · '+name+(args.list?' · версии':dry?' · предпросмотр':'')+
    (args.path?' · '+args.path:args.paths?' · файлов '+args.paths.length:args.edits?' · замен '+args.edits.length:'');
}
module.exports={editTools,isAdvancedEdit,validateAdvancedEdit};
