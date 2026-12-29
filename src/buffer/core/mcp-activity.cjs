'use strict';
const fs=require('node:fs');
const {join,isAbsolute}=require('node:path');
const {randomUUID}=require('node:crypto');

const labels={
  vm_speed_test:'Тест скорости с ВМ',
  start_edit_session:'Открытие сессии MCP',end_edit_session:'Завершение сессии MCP',
  project_status:'Статус проекта',open_project:'Приём проекта',close_project:'Закрытие проекта',
  check_connection:'Проверка связи с Ubuntu',list_files:'Список файлов',read_file:'Чтение файла',
  grep:'Поиск текста',find_symbol:'Поиск символа'
};
// Only use validated paths. Never put search terms, arbitrary errors, file
// contents, clipboard frames, absolute paths or protocol arguments in the log.
function describe(name,args={}){
  const label=Object.hasOwn(labels,name)?labels[name]:'Запрос MCP';
  const file=args.path&&args.path!=='.'?' · '+args.path:'';
  const first=args.start_line??1;
  return label+file+(name==='read_file'?' · строки '+first+'–'+(args.end_line??first+99):'');
}

function privateAccess(st,mask){
  return typeof process.getuid!=='function'||(st.uid===process.getuid()&&!(st.mode&mask));
}

function sessionDirectory(parent,create=false){
  if(typeof parent!=='string'||!isAbsolute(parent))throw Error('Укажи папку данных приложения.');
  const dir=join(parent,'Buffer512');
  for(const path of [parent,dir]){
    if(create)try{fs.mkdirSync(path,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
    const st=fs.lstatSync(path,{throwIfNoEntry:false});
    if(!st&&!create)return null;
    if(!st?.isDirectory()||st.isSymbolicLink()||!privateAccess(st,path===dir?0o077:0o022))
      throw Error('Небезопасный каталог приложения.');
  }
  return dir;
}

function checkFile(st,max){
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||!privateAccess(st,0o077)||st.size>max)
    throw Error('Недоступный файл приложения.');
}

function privateFile(file,max){
  const st=fs.lstatSync(file,{throwIfNoEntry:false});
  if(st)checkFile(st,max);
  return st;
}

function readPrivate(file,max){
  const before=privateFile(file,max);
  if(!before)return null;
  const {O_RDONLY,O_NOFOLLOW=0,O_NONBLOCK=0}=fs.constants;
  const fd=fs.openSync(file,O_RDONLY|O_NOFOLLOW|O_NONBLOCK);
  try{
    const st=fs.fstatSync(fd);
    checkFile(st,max);
    if(before.dev!==st.dev||before.ino!==st.ino)throw Error('Файл приложения был заменён.');
    const bytes=Buffer.alloc(st.size);
    for(let i=0;i<bytes.length;){
      const n=fs.readSync(fd,bytes,i,bytes.length-i,i);
      if(!n)throw Error('Файл приложения был изменён.');
      i+=n;
    }
    if(fs.fstatSync(fd).size!==st.size)throw Error('Файл приложения был изменён.');
    return bytes;
  }finally{fs.closeSync(fd)}
}

function readLog(file){
  try{
    const bytes=readPrivate(file,524288);
    if(!bytes)return [];
    const data=JSON.parse(bytes.toString('utf8'));
    if(!Array.isArray(data))return [];
    return data.slice(-100).filter(x=>x&&typeof x.id==='string'&&typeof x.action==='string'&&
      x.action.length<=320&&Number.isSafeInteger(x.start)&&(x.end===null||Number.isSafeInteger(x.end))&&
      ['running','done','cancelled','error'].includes(x.status))
      .map(({id,action,start,end,status})=>({id,action,start,end,status}));
  }catch(e){
    if(e.code==='ENOENT'||e instanceof SyntaxError)return [];
    throw e;
  }
}

// Several Codex windows may share a log. The lock only covers the bounded
// read/rename, never a request, a Keychain prompt or a clipboard transfer.
function updateLog(parent,change){
  const dir=sessionDirectory(parent,true),file=join(dir,'activity.json'),lock=file+'.lock';
  const until=performance.now()+150;
  for(;;){
    try{fs.mkdirSync(lock,{mode:0o700});break}
    catch(e){
      if(e.code!=='EEXIST'||performance.now()>=until)throw e;
      try{
        const st=fs.lstatSync(lock);
        if(st.isDirectory()&&!st.isSymbolicLink()&&Date.now()-st.mtimeMs>30000)fs.rmdirSync(lock);
      }catch{}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,4);
    }
  }
  const tmp=join(dir,'.log-'+randomUUID());
  try{
    const entries=readLog(file);
    change(entries);
    fs.writeFileSync(tmp,JSON.stringify(entries.slice(-100)),{mode:0o600,flag:'wx'});
    fs.renameSync(tmp,file);
  }finally{
    try{fs.unlinkSync(tmp)}catch{}
    fs.rmdirSync(lock);
  }
}

function createActivity(parent){
  const entries=[];
  function change(fn){
    fn(entries);
    if(entries.length>100)entries.shift();
    if(parent)try{updateLog(parent,fn)}catch{/* A broken log must not interrupt an approved operation. */}
  }
  function begin(action){
    const id=randomUUID(),start=Date.now();
    const clean=text=>[...text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu,' ')].slice(0,160).join('');
    change(rows=>rows.push({id,start,end:null,action:clean(action),status:'running'}));
    function update(status,description){
      const end=status==='running'?null:Math.max(start,Date.now());
      change(rows=>{
        const row=rows.find(x=>x.id===id);
        if(!row||row.status!=='running')return;
        if(description)row.action=clean(description);
        Object.assign(row,{status,end});
      });
    }
    return {rename:text=>update('running',text),finish:(status='done')=>update(status)};
  }
  function history(){
    const dir=parent&&sessionDirectory(parent);
    return dir?readLog(join(dir,'activity.json')):[];
  }
  return {begin,history,list:()=>entries.map(e=>({...e})),clear:()=>change(rows=>rows.splice(0))};
}
module.exports={describe,createActivity,sessionDirectory,privateFile,readPrivate};
