'use strict';
// The GUI renews a lease for progress updates. Automatic session checks use
// the same signed probe stream even with the index panel closed or complete.
const fs=require('node:fs');
const {join}=require('node:path');
const {randomUUID,randomBytes,sign}=require('node:crypto');
const {setTimeout:pause}=require('node:timers/promises');
const {sessionDirectory,readPrivate,privateFile}=require('./mcp-activity.cjs');
const fields=['processed','total','rate','eta','elapsed','files','functions','structs','macros','skipped','revision'];
const phases=['counting','indexing','finalizing','ready','error'];
const maxLease=7000;
function counters(value){
  if(!value||!phases.includes(value.phase))return null;
  const result={phase:value.phase};
  for(const key of fields){
    const n=value[key];
    if(n!==null&&(!(key==='rate'?Number.isFinite(n):Number.isSafeInteger(n))||n<0||n>Number.MAX_SAFE_INTEGER))return null;
    result[key]=n;
  }
  return result.processed===null||result.elapsed===null?null:result;
}
function createIndexMonitor(parent){
  function read(name){
    try{
      const dir=sessionDirectory(parent);
      if(dir)return JSON.parse(readPrivate(join(dir,name),2048)?.toString()||'null');
    }catch{}
    return null;
  }
  function save(name,value){
    let tmp;
    try{
      const dir=sessionDirectory(parent,true),file=join(dir,name);
      privateFile(file,2048);
      tmp=join(dir,'.index-'+randomUUID());
      fs.writeFileSync(tmp,JSON.stringify(value),{mode:0o600,flag:'wx'});
      fs.renameSync(tmp,file);
      return true;
    }catch{
      if(tmp)try{fs.unlinkSync(tmp)}catch{}
      return false;
    }
  }
  function watch(enabled){
    const record=read('index.json');
    if(typeof record?.owner!=='string'||!Number.isSafeInteger(record.pid)||record.pid<1)return null;
    try{process.kill(record.pid,0)}catch{return null}
    save('watch.json',{owner:record.owner,until:enabled?Date.now()+maxLease:0});
    const status=counters(record.status);
    return status&&Number.isSafeInteger(record.updatedAt)?{...status,updatedAt:record.updatedAt}:null;
  }
  function open(board,grant,timing){
    // Use an unrelated local owner ID. Session IDs, signatures and keys stay in memory.
    const owner=randomUUID(),pid=process.pid;
    if(!save('index.json',{owner,pid,status:null}))return;
    const lifetime=new AbortController(),signal=lifetime.signal;
    let timer,pending,last='',lateReply='',sequence=0,done=false,paused=true,replyPrefix='';
    const current=()=>!signal.aborted&&read('index.json')?.owner===owner;
    function publish(value){
      const status=counters(value);
      if(!status||!current())return;
      done=status.phase==='ready'||status.phase==='error';
      save('index.json',{owner,pid,status,updatedAt:Date.now()});
    }
    function consume(line){
      if(line==='B512 STOP '+grant.id){
        done=true;
        if(current())save('index.json',null);
        return 'missed';
      }
      if(!replyPrefix||!line.startsWith(replyPrefix))return 'skipped';
      const status=counters(JSON.parse(line.slice(replyPrefix.length)));
      if(!status)return 'skipped';
      last=line;
      replyPrefix='';
      publish(status);
      return 'alive';
    }
    async function probe(abort){
      const lease=abort?null:read('watch.json'),now=Date.now();
      if(!abort&&(lease?.owner!==owner||!Number.isSafeInteger(lease.until)||lease.until<=now||lease.until>now+maxLease))return 'skipped';
      if(!current())return 'skipped';
      // Do not overwrite text copied by the user or another client's frames.
      const cancel=abort?AbortSignal.any([signal,abort]):signal;
      // An interrupted speed probe can still be on the register, or its
      // exact, precomputed reply may arrive just after cancellation.
      const line=(await board.read(Math.max(512,last.length,lateReply.length),cancel)).trim();
      if(cancel.aborted||paused||(lease&&lease.until<=Date.now()))return 'skipped';
      if(!last||(line!==last&&(!lateReply||line!==lateReply)))return consume(line);
      lateReply='';
      const nonce=randomBytes(12).toString('base64url');
      const request='B512 INDEX? '+grant.id+' '+(++sequence)+' '+nonce;
      const signed=request+' '+sign(null,Buffer.from(request),grant.privateKey).toString('base64url');
      replyPrefix='B512 INDEX '+nonce+' ';
      await board.write(signed,cancel);
      if(signal.aborted)return 'skipped';
      grant.meter.write(signed);
      last=signed;
      const end=Date.now()+(timing.probeWait??850);
      do{
        await pause(timing.poll??60,undefined,{signal:cancel});
        const answer=(await board.read(512,cancel)).trim();
        if(cancel.aborted)return 'skipped';
        if(answer!==last)return consume(answer);
      }while(Date.now()<end);
      return 'missed';
    }
    function run(abort){
      pending=probe(abort).catch(()=>'skipped').finally(()=>{
        pending=undefined;
        schedule();
      });
      return pending;
    }
    function schedule(){
      if(signal.aborted||paused||done||timer||pending)return;
      timer=setTimeout(()=>{
        timer=undefined;
        run();
      },timing.probeInterval??2000);
      timer.unref();
    }
    function suspend(){
      paused=true;
      clearTimeout(timer);
      timer=undefined;
      return pending;
    }
    function heartbeat(abort){
      if(paused||signal.aborted||abort.aborted)return 'skipped';
      if(pending)return pending;
      clearTimeout(timer);
      timer=undefined;
      return run(abort);
    }
    return {publish,suspend,heartbeat,
      resume(){paused=false;schedule()},
      frame(line,expected=''){last=line??'';lateReply=expected;replyPrefix='';done=false},
      close(){clearTimeout(timer);if(current())save('index.json',null);lifetime.abort()}
    };
  }
  return {open,watch};
}
module.exports={createIndexMonitor};
