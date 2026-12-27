'use strict';
// A separate, foreground-only grant for project changes. Each grant pins a
// local root and a fresh public key. Reading a snapshot never creates a grant.
const {randomBytes,generateKeyPairSync,createHash,sign}=require('node:crypto');
const {setTimeout:pause}=require('node:timers/promises');
const {hasResult,summaryFor}=require('./dev-tools.cjs');
const {cacheKey,makeCache,createMeter,decodeResult}=require('./session-transfer.cjs');
const {decode,exchange,stop,mcpTimeout}=require('./mcp-link.cjs');
const nonce=()=>randomBytes(12).toString('base64url');
const code=(id,key)=>String(createHash('sha256').update('B512 edits 1 '+id+' '+key)
  .digest().readUInt32BE(0)%100000000).padStart(8,'0');
const message=(id,q)=>Buffer.from(JSON.stringify(['B512 edits 1',id,q.n,q.nonce,q.name,q.args,...(q.base?[q.base]:[])]));
const invalid=()=>Error('Подпись или номер правки не совпадает. Сессия закрыта.');
const startHint='На Ubuntu выбери папку и нажми «Сессия MCP», затем вызови start_edit_session.';
const uncertain='Статус правки не получен. Проверь файл на Ubuntu перед повтором.';
// A signed, internal no-op seals an interrupted sequence slot. Never replay
// the original command: Ubuntu may have applied it even if the ACK was lost.
const syncName='_resume_session';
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
  function clear(){
    grant?.monitor?.close();
    grant=undefined;
  }
  async function start(abort,report){
    report(startHint);
    const signal=AbortSignal.any([abort,AbortSignal.timeout(timing.total??75000)]);
    const deadline=Date.now()+(timing.invite??45000);
    let id;
    do{
      signal.throwIfAborted();
      const m=/^B512 EDIT ([-_A-Za-z0-9]{16})$/.exec((await board.read(512)).trim());
      if(m&&m[1]!==grant?.id){id=m[1];break}
      await pause(timing.invitePoll??180,undefined,{signal});
    }while(Date.now()<deadline);
    if(!id)throw Error(grant?'Сессия уже открыта. Заверши её через end_edit_session.':startHint);
    clear();
    const {publicKey,privateKey}=generateKeyPairSync('ed25519');
    const key=publicKey.export({format:'der',type:'spki'}).toString('base64url');
    const ctx={id,board,signal,timing,store,platform:'darwin'};
    await exchange(ctx,'E512',JSON.stringify({v:1,key}));
    signal.throwIfAborted();
    grant={id,privateKey,n:0,cache:makeCache(),meter:createMeter()};
    grant.monitor=indexMonitor?.open(board,grant,timing);
    grant.monitor?.frame(ctx.idleFrame);
    return 'Код сверки '+code(id,key)+'. Сравни его с Ubuntu, проверь папку, выбери режим и нажми «Разрешить». '+
      'Операции выбранного режима разрешены до завершения сессии. С индексом вызови project_context для чтения памяти проекта.';
  }
  async function call(name,args,abort,report,event){
    const ending=name==='end_edit_session',reading=hasResult(name);
    if(ending||name==='start_edit_session'){
      if(!args||Object.getPrototypeOf(args)!==Object.prototype||Object.keys(args).length)
        throw Error('Команда не принимает параметры.');
      if(!ending)return start(abort,report);
    }else event.rename('Сессия · '+summaryFor(name,args));
    const s=grant;
    if(!s)throw Error(startHint);
    const key=cacheKey(name,args),previous=s.cache.get(key);
    const before=name==='transfer_stats'?s.meter.snapshot():null;
    const q={v:1,n:s.n+1,nonce:nonce(),name,args};
    if(previous)q.base=previous.digest;
    const data=signed(s,q);
    if(Buffer.byteLength(data)>65536)throw Error('Размер запроса с параметрами больше 64 КиБ.');
    const signal=AbortSignal.any([abort,AbortSignal.timeout(timing.total??230000)]);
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
      if(reading)ctx.timing.wait=timing.wait??190000;
      receipt=reading?decode(await exchange(ctx,'I512'),['nonce','status','result'],32768):
        decode(await exchange(ctx,'R512'),['nonce','status'],512);
      const statuses=ending?['ended']:reading?['ok','failed','denied']:['applied','failed','denied'];
      if(receipt.nonce!==q.nonce||!statuses.includes(receipt.status))throw invalid();
    }catch(error){
      if(!ending&&!abort.aborted&&(error.code==='ETIMEDOUT'||signal.aborted)){
        const syncing=!!s.pending;
        if(!syncing){s.n=q.n;s.pending=q.nonce}
        event.rename('Сессия · обрыв связи · '+summaryFor(name,args));
        if(syncing)throw Error('Связь ещё не восстановлена. Команда не отправлена.');
        throw Error('Связь прервалась. Следующий вызов восстановит сессию без повтора команды. Проверь журнал Ubuntu.');
      }
      clear();
      if(!signal.aborted){
        const phase=sent?'получение ответа':'отправка запроса';
        event.rename('Сессия · сбой · '+phase+' · '+(ending?'завершение сессии':summaryFor(name,args)));
      }
      if(signal.aborted)await stop(ctx);
      if(sent)throw Error(reading?'Ответ потерян. Проверь журнал Ubuntu перед повтором запроса.':uncertain);
      throw Error('Сессия MCP недоступна. Проверь её на Ubuntu. '+error.message);
    }
    s.monitor?.frame(ctx.idleFrame);
    if(ending){clear();return 'Сессия MCP завершена.'}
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
  return {call,close:clear,revoke,suspend:()=>grant?.monitor?.suspend(),resume:()=>grant?.monitor?.resume(),
    active:()=>!!grant,status:()=>grant?
    'Ключ MCP действует до завершения сессии. Доступ возможен только при включённой сессии Ubuntu.':
    'Ключа MCP нет.'};
}

module.exports={createEditClient};
