// Project-owned test pages. Neither Git metadata nor a Docker surface authorizes access.
import { chromium } from 'playwright';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import { isLikelyProdHost } from './runtime-profile.mjs';

const trim=(x,n=240)=>String(x??'').trim().slice(0,n);
const list=x=>Array.isArray(x)?x.map(v=>trim(v,120)).filter(Boolean).slice(0,25):[];
const privateText=/password|access.?token|refresh.?token|api.?key|bearer\s|session.?id|密码[:：]|验证码[:：]/i;
export function pageResource(data){
  const label=trim(data.label,72),role=trim(data.role,48),goal=trim(data.goal,400);
  if(!label||!role||!goal||!data.url||data.confirmedTest!==true) throw Error('请提供测试页面、角色、授权范围，并确认非生产环境。');
  const url=new URL(data.url);
  if(!['https:','http:'].includes(url.protocol)||url.username||url.password||isLikelyProdHost(url.hostname)||
    privateText.test(decodeURIComponent(url.href)+' '+goal+' '+role)||/[?&](?:code|key|token|ticket|sid|sign|auth)=/i.test(url.href))
    throw Error('请使用不含凭据的非生产测试页面地址。');
  const origins=[url.origin];
  for(const extra of list(data.origins)){
    const x=new URL(extra);
    if(!['http:','https:'].includes(x.protocol)||isLikelyProdHost(x.hostname)||x.username||x.password||x.pathname!=='/'||x.search||x.hash)throw Error('附加服务请只填明确授权的非生产来源，例如 https://test.example.org');
    if(!origins.includes(x.origin))origins.push(x.origin);
  }
  return {id:'page-'+randomUUID(),label,url:url.href,role,goal,origins,forbidden:list(data.forbidden),
    device:data.device==='mobile'?'mobile':'desktop',revision:1,confirmedAt:new Date().toISOString()};
}
export function allowedRequest(resource,raw,method,phase){
  let u;try{u=new URL(raw)}catch{return false}
  if(!resource.origins.includes(u.origin))return false;
  if(['GET','HEAD','OPTIONS'].includes(method))return !/\/(delete|remove|logout|publish|reset|revoke)(\/|$)/i.test(u.pathname);
  return method==='POST'&& phase==='login' && /\/(auth\/(login|refresh|captcha|verify|sms|code)|login|captcha)\/?$/i.test(u.pathname);
}
const secretSelector='input[type=password]:visible,input[autocomplete=one-time-code]:visible';
const now=()=>new Date().toISOString();
const safeName=x=>trim(x,100).replace(/[\w.%-]+@[\w.-]+/g,'[邮箱]').replace(/1\d{10}/g,'[手机号]');
export function createPageSessions({root,decide,cancel}){
  const sessions=new Map();
  const dir=pid=>path.join(root,'test-pages',pid);
  const read=(pid,file,fallback)=>{try{return JSON.parse(fs.readFileSync(path.join(dir(pid),file),'utf8'));}catch{return fallback;}};
  const write=(pid,file,data)=>{
    fs.mkdirSync(dir(pid),{recursive:true,mode:0o700});
    const dest=path.join(dir(pid),file);
    fs.writeFileSync(dest+'.tmp',JSON.stringify(data,null,2),{mode:0o600});
    fs.renameSync(dest+'.tmp',dest);
  };
  const resources=pid=>read(pid,'resources.json',[]);
  const outputs=pid=>read(pid,'results.json',[]);
  const find=(pid,id)=>resources(pid).find(x=>x.id===id);
  const current=(pid,id)=>{const t=sessions.get(pid);if(!t||t.id!==id)throw Error('未连接这项测试资源。');return t};
  const state=pid=>{
    const t=sessions.get(pid);
    return {resources:resources(pid),results:outputs(pid),session:t?{id:t.id,resourceId:t.resource.id,phase:t.phase,note:t.note,progress:t.progress,traffic:t.traffic,seq:t.seq,blocked:t.blocked,trace:t.trace,role:t.resource.role}:null};
  };
  function add(pid,body){
    const r=pageResource(body), prev=resources(pid);
    const same=prev.find(x=>x.url===r.url&&x.role===r.role&&x.goal===r.goal&&JSON.stringify(x.origins)===JSON.stringify(r.origins)&&JSON.stringify(x.forbidden)===JSON.stringify(r.forbidden));
    if(same)return same;
    write(pid,'resources.json',[r,...prev]);return r;
  }
  async function close(pid,id){
    const t=current(pid,id);
    sessions.delete(pid);t.phase='closed';t.controller.abort();cancel(t.id);clearTimeout(t.timer);
    await t.browser?.close().catch(()=>{});
  }
  function remove(pid,id){
    if(sessions.get(pid)?.resource.id===id)throw Error('请先断开当前测试页。');
    write(pid,'resources.json',resources(pid).filter(x=>x.id!==id));
  }
  async function connect(pid,resourceId,width){
    const resource=find(pid,resourceId);
    if(!resource)throw Error('没有已提供的测试页面，未启动浏览器。');
    if(sessions.has(pid))throw Error('请先断开原角色的浏览器。');
    const t={id:randomUUID(),resource,phase:'connecting',note:'连接测试页面',seq:0,traffic:[],blocked:[],trace:[],epoch:0,controller:new AbortController()};
    sessions.set(pid,t);
    try{
      const browser=t.browser=await chromium.launch({headless:false,args:['--disable-background-networking','--disable-sync','--disable-extensions','--disable-quic']});
      if(t.controller.signal.aborted){await browser.close();return;}
      browser.on('disconnected',()=>{if(sessions.get(pid)===t)void close(pid,t.id)});
      const ctx=t.ctx=await browser.newContext({viewport:{width:[390,768,1280].includes(width)?width:1280,height:840},locale:'zh-CN',serviceWorkers:'block',acceptDownloads:false});
      const page=t.page=await ctx.newPage();
      page.setDefaultTimeout(4200);
      ctx.on('page',p=>{if(p!==page)void p.close().catch(()=>{});});
      await ctx.routeWebSocket('**/*',ws=>{void ws.close()});
      await ctx.route('**/*',async route=>{
        const r=route.request(), u=new URL(r.url());
        if(!allowedRequest(resource,r.url(),r.method(),t.phase)){
          const info=r.method()+' '+u.origin+(r.resourceType()==='image'?'（图片）':'');
          if(!t.blocked.includes(info))t.blocked.push(info);
          if(['xhr','fetch','document'].includes(r.resourceType()))t.unavailable=true;
          return route.abort('blockedbyclient').catch(()=>{});
        }
        return route.continue().catch(()=>{});
      });
      page.on('response',resp=>{
        const req=resp.request();
        if(!['xhr','fetch','document'].includes(req.resourceType())||t.phase==='login')return;
        const u=new URL(resp.url());
        t.traffic.unshift({id:randomUUID(),method:req.method(),path:u.pathname,status:resp.status(),at:now(),ms:Math.max(0,Math.round(req.timing().responseStart))});
        t.traffic.length=Math.min(t.traffic.length,90);
        if(resp.status()===401)t.authLost=true;
        if(resp.status()>=500)t.serverError=true;
      });
      page.on('pageerror',()=>{if(t.phase==='running')t.pageError=true});
      t.phase='login';t.note='请在测试浏览器中登录。登录期间不录屏，不调用 DSH。';
      const response=await page.goto(resource.url,{waitUntil:'domcontentloaded',timeout:20000});
      if(!response?.ok() || !/text\/html/i.test(response.headers()['content-type']||''))throw Error('未返回可用的前端页面');
      t.timer=setTimeout(()=>void close(pid,t.id).catch(()=>{}),60*60*1000);
      t.timer.unref();
      await page.bringToFront();
    }catch(e){
      if(sessions.get(pid)===t)await close(pid,t.id);
      throw Error('无法打开已提供的页面，请核对地址、网络和登录来源。'+(t.blocked.join('、')||String(e.message).split('\n')[0].split('http')[0]));
    }
  }
  async function check(t){
    if(t.controller.signal.aborted||t.page.isClosed())throw Error('浏览器已断开');
    if(new URL(t.page.url()).origin!==new URL(t.resource.url).origin || t.authLost || await t.page.locator(secretSelector).count() || /(?:^|[/#])login(?:[/?#]|$)/i.test(new URL(t.page.url()).hash)){
      t.phase='login';t.image=null;t.note='请在测试浏览器中完成登录，确认角色后继续。';throw Error(t.note);
    }
  }
  async function snapshot(t){
    await check(t);
    const image=await t.page.screenshot({type:'jpeg',quality:72,mask:[t.page.locator('input[type=password],input[autocomplete=one-time-code]')]});
    if(['running','ready','paused'].includes(t.phase)){t.image=image;t.seq++;}
  }
  async function control(pid,body){
    const t=current(pid,body.id);
    if(body.action==='disconnect')return close(pid,t.id);
    if(body.action==='takeover'){
      t.epoch++;cancel(t.id);t.phase='login';t.note='人工接管中，自动操作已停止。确认角色后可重新测试。';t.image=null;
      return t.page.bringToFront();
    }
    if(body.action==='ready' && t.phase==='login'){
      t.authLost=false;
      await check(t);
      if(body.role!==t.resource.role)throw Error('请确认本次登录的角色');
      if(!trim(await t.page.locator('body').innerText()))throw Error('页面没有可见内容，请检查依赖。');
      t.phase='ready';t.note='已确认 '+t.resource.role+'，只执行授权的页面查询。';
      await snapshot(t);return;
    }
    if(body.action==='pause'&&t.phase==='running'){t.phase='paused';return;}
    if(body.action==='resume'&&t.phase==='paused'){await check(t);t.phase='running';return;}
    if(body.action==='stop' && ['paused','running'].includes(t.phase)){
      t.epoch++;cancel(t.id);t.phase='ready';t.note='已停止，未完成项不判通过。';return;
    }
    if(body.action==='resize'&&t.phase==='ready'&&[390,768,1280].includes(body.width)){
      await t.page.setViewportSize({width:body.width,height:840});await snapshot(t);return;
    }
    if(body.action==='refresh'&&t.phase==='ready'){await snapshot(t);return;}
    throw Error('当前状态不允许该操作');
  }
  async function execute(pid,body,items,onResult){
    const t=current(pid,body.id);
    if(t.phase!=='ready'||t.busy||t.resource.id!==body.resourceId)throw Error('测试页面未就绪，请连接页面并确认登录。');
    if(!items.length)throw Error('未选择测试卡');
    t.busy=true;t.phase='running';t.trace=[];t.note='DSH 正在读取测试要求';
    const epoch=++t.epoch;
    const checkpoint=async()=>{
      while(t.phase==='paused'&&epoch===t.epoch)await wait(150);
      if(t.epoch!==epoch||t.phase!=='running')throw Error('已停止或由人工接管');
      await check(t);
    };
    const report=[];
    try{
      for(const tc of items){
        await checkpoint();
        const start=Date.now(),trace=[],evidence=[];
        t.progress=tc.id;t.unavailable=false;t.pageError=false;t.serverError=false;
        const step=async(label,detail)=>{
          await checkpoint();
          const ev={idx:trace.length+1,label,action:'observe',surfaceLabel:t.resource.label,status:'pending',detail,at:now(),ms:Date.now()-start};
          trace.push(ev);t.trace=trace;t.note=detail;await snapshot(t);
          if(t.image)evidence.push(t.image);
        };
        let result;
        try{
          result=await runPageTask({t,tc,checkpoint,step,decide});
          await checkpoint();
          if(t.unavailable||t.serverError||t.pageError)result={status:'blocker',summary:'页面依赖被拦截、接口异常或前端报错，请核对接口流和资源范围。'};
        }catch(e){
          result={status:'warning',summary:safeName(String(e.message).split('\n')[0])||'缺少页面证据'};
        }
        const id=randomUUID();
        const record={id,caseId:tc.id,title:tc.title,resourceId:t.resource.id,role:t.resource.role,at:now(),trace,frames:evidence.length,...result};
        if(evidence.length){
          const target=path.join(dir(pid),id);fs.mkdirSync(target,{recursive:true,mode:0o700});
          evidence.forEach((img,i)=>fs.writeFileSync(path.join(target,i+'.jpg'),img,{mode:0o600}));
        }
        write(pid,'results.json',[record,...outputs(pid)].slice(0,80));
        report.push(record);
        await onResult(record);
        if(t.epoch!==epoch||t.phase==='login'||result.status==='warning')break;
      }
    }finally{
      t.busy=false;t.progress='';
      if(t.epoch===epoch&&['running','paused'].includes(t.phase)){
        t.phase='ready';t.note=report.at(-1)?.summary||'本次执行已停止';
      }
    }
    return report;
  }
  function frame(pid,id,index){
    if(id==='live')return sessions.get(pid)?.image;
    if(!/^[a-f0-9-]{36}$/.test(id)||!/^\d+$/.test(index))return null;
    const file=path.join(dir(pid),id,index+'.jpg');
    return fs.existsSync(file)?fs.readFileSync(file):null;
  }
  return {state,add,connect,control,execute,remove,frame};
}

async function runPageTask(options){
  const {runQuery}=await import('./page-query.mjs?revision='+fs.statSync(new URL('./page-query.mjs',import.meta.url)).mtimeMs);
  return runQuery(options);
}
