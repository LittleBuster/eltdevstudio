'use strict';
// A separate, session-scoped grant for project changes. Each grant pins a
// local root and a fresh public key. Reading a snapshot never creates a grant.
const {randomBytes,generateKeyPairSync,createHash,sign}=require('node:crypto');
const {maxMessageBytes:LIMIT}=require('./text-capacity.cjs');
const {setTimeout:pause}=require('node:timers/promises');
const {posix}=require('node:path');
const {hasResult,summaryFor}=require('./dev-tools.cjs');
const {cacheKey,makeCache,createMeter,decodeResult}=require('./session-transfer.cjs');
const {decode,exchange,stop,mcpTimeout}=require('./mcp-link.cjs');
const {measureSpeed}=require('./vm-speed.cjs');
const nonce=()=>randomBytes(12).toString('base64url');
const code=(id,key)=>String(createHash('sha256').update('B512 edits 1 '+id+' '+key)
  .digest().readUInt32BE(0)%100000000).padStart(8,'0');
const message=(id,q)=>Buffer.from(JSON.stringify(['B512 edits 1',id,q.n,q.nonce,q.name,q.args,...(q.base?[q.base]:[])]));
const invalid=()=>Error('Подпись или номер правки не совпадает. Сессия закрыта.');
const startHint='На Ubuntu выбери папку и включи «Автоприём MCP» или нажми «Сессия MCP», затем вызови start_edit_session.';
const uncertain='Статус правки не получен. Проверь файл на Ubuntu перед повтором.';
// A signed, internal no-op seals an interrupted sequence slot. Never replay
// the original command: Ubuntu may have applied it even if the ACK was lost.
const syncName='_resume_session';
const folderId=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const unavailable='Папки недоступны. Обновите Buffer512 на Ubuntu и включите автоприём MCP.';
function catalog(value){
  const invalid=()=>Error('Buffer512 вернул некорректный список папок.');
  if(!folderId(value?.active)||!Array.isArray(value.folders)||value.folders.length>100||
    Object.keys(value).length!==2||Buffer.byteLength(JSON.stringify(value))>30000)throw invalid();
  const ids=new Set(),paths=new Set();
  for(const entry of value.folders){
    if(!folderId(entry?.id)||typeof entry.git!=='boolean'||typeof entry.path!=='string'||
      Object.keys(entry).length!==3||ids.has(entry.id)||paths.has(entry.path)||
      !posix.isAbsolute(entry.path)||posix.normalize(entry.path)!==entry.path||
      Buffer.byteLength(entry.path)>4096||/[\p{Cc}\p{Cf}\p{Cs}]/u.test(entry.path))throw invalid();
    ids.add(entry.id);
    paths.add(entry.path);
  }
  if(!ids.has(value.active))throw invalid();
  return value;
}
function signed(session,q){
  q.sig=sign(null,message(session.id,q),session.privateKey).toString('base64url');
  return JSON.stringify(q);
}
async function syncPending(s,ctx){
  const q={v:1,n:s.n,nonce:nonce(),name:syncName,args:{nonce:s.pending}};
  await exchange(ctx,'W512',signed(s,q));
  const reply=decode(await exchange(ctx,'R512'),['nonce','status'],512);
  if(reply.nonce!==q.nonce||reply.status!=='ready')throw invalid();
  delete s.pending;
}

function createEditClient(board,{store,indexMonitor,timing={}}){
  let grant;
  const automatic=()=>grant&&grant.access!=='manual';
  const autoStatus=()=>'Сессия MCP открыта автоматически. Доступны '+
    (grant.access==='both_git'?'индекс, правки и Git.':'индекс и правки без Git.');
  // Only Ubuntu can opt a project into automatic acceptance. EDIT itself
  // carries no permissions. A delayed receipt can complete this same grant.
  function accept(frame){
    if(!grant||grant.access!=='manual')return false;
    const prefix='B512 ACTIVE '+grant.id+' ';
    if(frame===prefix+'BOTH')grant.access='both';
    else if(frame===prefix+'BOTH_GIT')grant.access='both_git';
    else return false;
    grant.monitor?.frame(frame);
    return true;
  }
  function clear(){
    grant?.monitor?.close();
    grant=undefined;
  }
  async function start(abort,report){
    report('Ищу сессию MCP на Ubuntu…');
    const signal=AbortSignal.any([abort,AbortSignal.timeout(timing.total??75000)]);
    const deadline=Date.now()+(timing.invite??45000);
    const poll=timing.invitePoll??180;
    let id;
    do{
      signal.throwIfAborted();
      const m=/^B512 EDIT ([-_A-Za-z0-9]{16})$/.exec((await board.read(512,signal)).trim());
      if(m&&m[1]!==grant?.id){id=m[1];break}
      if(automatic())return autoStatus();
      await pause(poll,undefined,{signal});
    }while(Date.now()<deadline);
    if(!id)throw Error(grant?'Сессия уже открыта. Заверши её через end_edit_session.':startHint);
    clear();
    const {publicKey,privateKey}=generateKeyPairSync('ed25519');
    const key=publicKey.export({format:'der',type:'spki'}).toString('base64url');
    const ctx={id,board,signal,timing,store,platform:'darwin'};
    await exchange(ctx,'E512',JSON.stringify({v:1,key}));
    signal.throwIfAborted();
    const pairing=grant={id,privateKey,n:0,access:'manual',cache:makeCache(),meter:createMeter()};
    try{
      const until=Date.now()+(timing.acceptWait??Math.min(1500,poll*10));
      do{
        const line=(await board.read(512,signal)).trim();
        signal.throwIfAborted();
        if(grant!==pairing||line==='B512 STOP '+id)throw Error('Сессия закрыта на Ubuntu.');
        accept(line);
        if(automatic()||Date.now()>=until)break;
        await pause(Math.min(poll,50),undefined,{signal});
      }while(true);
      grant.monitor=indexMonitor?.open(board,grant,timing);
      grant.monitor?.frame(automatic()?'B512 ACTIVE '+id+' '+grant.access.toUpperCase():ctx.idleFrame);
      if(automatic())return autoStatus();
    }catch(error){
      if(grant===pairing)clear();
      throw error;
    }
    return 'Код сверки '+code(id,key)+'. Сравни его с Ubuntu, проверь папку, выбери режим и нажми «Разрешить». '+
      'Операции выбранного режима разрешены до завершения сессии. С индексом вызови project_context для чтения памяти проекта.';
  }
  async function call(name,args,abort,report,event){
    const ending=name==='end_edit_session',reading=hasResult(name);
    const listing=name==='__studio_folders',selecting=name==='__studio_select',studio=listing||selecting;
    let summary;
    if(grant?.switching)throw Error('Дождитесь подключения к выбранной папке.');
    if(ending||name==='start_edit_session'){
      if(!args||Object.getPrototypeOf(args)!==Object.prototype||Object.keys(args).length)
        throw Error('Команда не принимает параметры.');
      if(!ending)return start(abort,report);
      summary='завершение сессии';
    }else{
      if(studio&&!automatic())throw Error('Для выбора папки включите автоприём MCP на Ubuntu.');
      if(selecting&&!folderId(args.id))throw Error('Некорректный идентификатор папки.');
      summary=listing?'Список папок Buffer512':selecting?'Смена папки Buffer512':summaryFor(name,args);
      event.rename('Сессия · '+summary);
    }
    const s=grant;
    if(!s)throw Error(startHint);
    const key=cacheKey(name,args),previous=s.cache.get(key);
    const before=name==='transfer_stats'?s.meter.snapshot():null;
    const q={v:1,n:s.n+1,nonce:nonce(),name,args};
    if(previous)q.base=previous.digest;
    const data=signed(s,q);
    if(Buffer.byteLength(data)>LIMIT)throw Error('Недостаточно памяти для передачи запроса. Раздели изменения на части.');
    const signal=timing.total===undefined?abort:AbortSignal.any([abort,AbortSignal.timeout(timing.total)]);
    const ctx={id:s.id,board,signal,timing:{wait:mcpTimeout,...timing},store,platform:'darwin',op:'change',connected:true,meter:s.meter};
    let sent=false,receipt;
    try{
      if((await board.read(512)).trim()==='B512 STOP '+s.id)throw Error('Сессия закрыта на Ubuntu.');
      if(s.pending){
        report('Восстанавливаю сессию MCP…');
        await syncPending(s,ctx);
      }
      report(ending?'Завершаю сессию…':reading?'Ожидаю результат запроса на Ubuntu…':'Ожидаю результат изменения на Ubuntu…');
      await exchange(ctx,'W512',data);
      sent=true;
      s.n=q.n;
      ctx.studio=studio;
      ctx.catalog=listing;
      if(reading)ctx.timing.wait=timing.wait??190000;
      receipt=reading?decode(await exchange(ctx,'I512'),['nonce','status','result'],32768):
        listing?decode(await exchange(ctx,'R512'),['nonce','status'],32768,['result']):
        decode(await exchange(ctx,'R512'),['nonce','status'],512);
      const statuses=ending?['ended']:reading||listing?['ok','failed','denied']:['applied','failed','denied'];
      if(receipt.nonce!==q.nonce||!statuses.includes(receipt.status))throw invalid();
    }catch(error){
      if(!ending&&!abort.aborted&&(error.code==='ETIMEDOUT'||signal.aborted)){
        const syncing=!!s.pending;
        if(!syncing){s.n=q.n;s.pending=q.nonce}
        event.rename('Сессия · обрыв связи · '+summary);
        if(syncing)throw Error('Связь ещё не восстановлена. Команда не отправлена.');
        if(studio)throw Error(unavailable);
        throw Error('Связь прервалась. Следующий вызов восстановит сессию без повтора команды. Проверь журнал Ubuntu.');
      }
      clear();
      if(!signal.aborted){
        const phase=sent?'получение ответа':'отправка запроса';
        event.rename('Сессия · сбой · '+phase+' · '+summary);
      }
      if(signal.aborted)await stop(ctx);
      if(studio)throw Error(unavailable);
      if(sent)throw Error(reading?'Ответ потерян. Проверь журнал Ubuntu перед повтором запроса.':uncertain);
      throw Error('Сессия MCP недоступна. Проверь её на Ubuntu. '+error.message);
    }
    s.monitor?.frame(ctx.idleFrame);
    if(ending){clear();return 'Сессия MCP завершена.'}
    if(studio){
      if(receipt.status==='denied')throw Error(unavailable);
      if(receipt.status==='failed')throw Error('Проверьте доступность папок и настройки автоприёма на Ubuntu.');
      if(listing)return catalog(receipt.result);
      // The next EDIT gets a fresh grant. Leave teardown to the host but
      // never issue another operation or heartbeat against the old folder.
      s.switching=true;
      return;
    }
    if(receipt.status==='denied')throw Error('Режим на Ubuntu не разрешает эту операцию. Проверь настройки сессии MCP.');
    if(reading){
      if(receipt.status==='failed')throw Error(receipt.result?.error||'Ошибка запроса. Проверь журнал Ubuntu.');
      if(before){
        const {frames,bytes,...counts}=before;
        event.rename('Статистика MCP · ↑ '+bytes+' Б · ↓ '+receipt.result.bytes+' Б · кэш '+counts.cacheHits+' · дельты '+counts.deltas);
        return JSON.stringify({toUbuntu:{frames,bytes},fromUbuntu:receipt.result,...counts,...s.cache.info()});
      }
      const result=decodeResult(previous,receipt.result);
      if(receipt.result?._b512)event.rename((receipt.result._b512==='same'?'Из кэша · ':'Только изменения · ')+summaryFor(name,args));
      if(name==='project_summary')s.monitor?.publish(result.indexStatus);
      s.cache.put(key,result);
      s.meter.record(q,receipt,result);
      return JSON.stringify(result);
    }
    if(receipt.status==='failed')throw Error('Изменение не выполнено. Проверь журнал и путь на Ubuntu.');
    s.meter.record(q,receipt);
    return 'Изменение применено на Ubuntu. Для чтения изменений обнови снимок проекта.';
  }
  // The direct SPICE channel also delivers STOP while no tool is running.
  function revoke(frame){
    if(!grant||frame!=='B512 STOP '+grant.id)return false;
    clear();
    return true;
  }
  async function heartbeat(signal){
    if(!automatic()||!grant.monitor||grant.pending||grant.switching)return 'skipped';
    return grant.monitor.heartbeat(signal);
  }
  async function speedTest(signal,report){
    if(!grant)throw Error('Для теста скорости нужна активная сессия Buffer512 на ВМ.');
    if(grant.pending||grant.switching)throw Error('Дождитесь восстановления сессии Buffer512.');
    return JSON.stringify(await measureSpeed(board,grant,signal,report,timing));
  }
  return {call,close:clear,revoke,accept,heartbeat,speedTest,access:()=>grant?.access,owns:id=>!!grant&&grant.id===id,
    suspend:()=>grant?.monitor?.suspend(),resume:()=>{if(!grant?.switching)grant?.monitor?.resume()},
    active:()=>!!grant,status:()=>automatic()?autoStatus():grant?
    'Ключ MCP действует до завершения сессии. Доступ возможен только при включённой сессии Ubuntu.':
    'Ключа MCP нет.'};
}

module.exports={createEditClient};
