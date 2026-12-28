'use strict';
// This module only handles release metadata. Never pass it clipboard data.
const API = 'https://api.github.com/repos/LittleBuster/eltdevstudio/releases';
const versionPattern = /^v?(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
function parse(value) {
  return typeof value === 'string' && versionPattern.exec(value)?.slice(1).map(Number);
}
function newer(tag, current) {
  const a=parse(tag), b=parse(current);
  if (!a || !b) throw new Error('Bad version');
  const i=a.findIndex((v,i)=>v!==b[i]);
  return i>=0 && a[i]>b[i];
}

async function metadata(response) {
  const chunks=[];
  let size=0;
  for await (const chunk of response.body) {
    if ((size+=chunk.length)>1024*1024) throw Error('Large response');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function createUpdates(current, {request=globalThis.fetch, timeout=6000}={}) {
  if (!parse(current)) throw new Error('Invalid local version');
  let secret='', pending;
  const empty='Обновления можно проверить без входа в GitHub.';
  const state=(status,message,latest)=>({current,status,message,latest,authorized:!!secret});
  let info=state('signed-out',empty);
  async function check(signal) {
    const get=path=>request(API+path, {
      method:'GET', redirect:'error', signal,
      headers:{Accept:'application/vnd.github+json','User-Agent':'eltex-developer-studio/'+current,
        ...(secret?{Authorization:'Bearer '+secret}:{})}
    });
    let r=await get('/latest');
    if(r.status===404) {
      // Private repositories and repositories with no releases can both return 404.
      await r.body?.cancel();
      r=await get('?per_page=1');
      if(r.ok) {
        const list=await metadata(r);
        if(!Array.isArray(list))throw Error('Bad response');
        return state('empty','Стабильных выпусков пока нет.');
      }
    }
    if(!r.ok) {
      await r.body?.cancel();
      if(r.status===429 || (r.status===403 && r.headers.get('x-ratelimit-remaining')==='0'))
        return state('error','Лимит запросов GitHub исчерпан. Повтори проверку позже.');
      if(!secret)return state('error','GitHub не смог вернуть сведения об обновлении.');
      if([401,403,404].includes(r.status))
        return state('unauthorized','Проверь срок действия токена и доступ на чтение к LittleBuster/eltdevstudio.');
      return state('error','GitHub не смог вернуть сведения об обновлении.');
    }
    const result=await metadata(r);
    const tag=result?.tag_name;
    if(result?.draft!==false || result.prerelease!==false || !parse(tag))
      return state('error','Неверный формат версии на GitHub.');
    const latest=tag.replace(/^v/,'');
    return newer(latest,current)
      ? state('available','Доступна версия '+latest+'.',latest)
      : state('current','Установлена актуальная версия '+current+'.',latest);
  }
  function stop(){
    pending?.controller.abort();
    pending=null;
    secret='';
    info=state('signed-out',empty);
  }
  function refresh(){
    if(pending)return pending.promise;
    info=state('checking','Проверяем GitHub…');
    const owner=pending={controller:new AbortController()};
    const signal=AbortSignal.any([owner.controller.signal,AbortSignal.timeout(timeout)]);
    owner.promise=check(signal).catch(()=>state('offline','Не удалось проверить обновления. Проверь подключение к GitHub.'))
    .then(result=>{
      if(pending!==owner)return info;
      pending=null;
      if(result.status==='unauthorized') {secret='';result.authorized=false;}
      info=result;
      return info;
    });
    return owner.promise;
  }
  return async function handle({seq,action,text}){
    if(action==='updateLogout')stop();
    if(action==='updateLogin'){
      stop();
      if(typeof text==='string' && /^github_pat_[A-Za-z0-9_]{20,244}$/.test(text)) secret=text;
      else info=state('unauthorized','Нужен fine-grained токен GitHub для этого репозитория.');
    }
    if(action==='updates'||(action==='updateLogin'&&secret))await refresh();
    return {seq,update:{...info}};
  };
}
module.exports={createUpdates,newer};
