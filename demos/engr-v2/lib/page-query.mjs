import { randomUUID } from 'node:crypto';

// Let the single DSH session select a visible field and query type. Never send it cookies,
// values, supplier lists, network bodies, credentials, or arbitrary tool authority.
const normalize=s=>String(s||'').replace(/\s+/g,'').replace(/／/g,'/');
const visible=locator=>locator.filter({visible:true});
const clean=s=>String(s||'').replace(/^[\s└├─]+/,'').replace(/\s+/g,' ').trim().slice(0,150);
const safeLabel=s=>clean(s).replace(/[\w.%-]+@[\w.-]+/g,'[邮箱]').replace(/\d{7,}/g,'…');
const labelSelector='.mk-label, label, [role="combobox"], [aria-haspopup="listbox"], .el-select__placeholder, .ant-select-selection-placeholder';
const pickerSelector='.mk-dd-trigger, [role="combobox"], [aria-haspopup="listbox"], .el-select__wrapper, .ant-select-selector';
const searchSelector='.mk-dd-panel input,.mk-dd-search input,.el-select__input, [role=listbox] input,input[type="search"],input[placeholder*="名称"],input[placeholder*="关键"],input[placeholder*="搜索"],input[role="combobox"],input[placeholder*="筛选"]';
const optionSelector='.mk-dd-item, [role="option"], .el-select-dropdown__item, .ant-select-item-option';
const forbiddenAction=/删除|保存|提交|支付|注销|修改密码|导入|导出|批量上架|确认上架|审批|充值/;
export async function runQuery({t,tc,checkpoint,step,decide}){
  const {resource:r,page}=t;
  const guard=async()=>{
    await checkpoint();
    const controls=visible(page.locator('button,a,[role=button],.btn,[role=menuitem]'));
    const found=(await controls.allInnerTexts()).map(normalize).filter(x=>r.forbidden.some(y=>normalize(y)===x));
    if(found.length){
      await step('权限异常线索','角色 '+r.role+' 可见预期隐藏的控件：'+found.slice(0,3).join('、')+'。未点击。');
      throw Error('疑似权限问题：发现预期隐藏的入口，尚未证明能执行操作。');
    }
  };
  if(forbiddenAction.test(tc.title+' '+(tc.goal||'')))throw Error('当前资源仅授权前端查询，未执行这项业务操作。');
  if(!/搜索|筛选|查询|查找|检索/.test(r.goal))throw Error('需提供允许查询的页面、字段及预期。');
  const pageUrl=new URL(r.url);
  const redirect=new URLSearchParams(pageUrl.hash.split('?')[1]||'').get('redirect');
  if(redirect){
    const route=decodeURIComponent(redirect);
    if(/^\/pages\/[\w/-]+$/.test(route))pageUrl.hash='#'+route;
  }
  await guard();
  const current=new URL(page.url());
  if(pageUrl.pathname!==current.pathname||pageUrl.hash.split('?')[0]!==current.hash.split('?')[0]){
    await page.goto(pageUrl.href,{waitUntil:'domcontentloaded',timeout:16000});
  }
  await guard();
  await visible(page.locator(pickerSelector+', '+searchSelector)).first().waitFor({timeout:8000}).catch(()=>{});
  await visible(page.getByText('加载中…',{exact:true})).first().waitFor({state:'hidden',timeout:6000}).catch(()=>{});
  await guard();
  const pickers=visible(page.locator(pickerSelector));
  const direct=visible(page.locator(searchSelector));
  const fields=await pickers.evaluateAll((els,sel)=>els.map(el=>el.parentElement?.parentElement?.querySelector(sel)?.textContent || el.getAttribute('aria-label') || el.innerText || '下拉选择'),labelSelector);
  const choices=fields.map((s,i)=>({kind:'dropdown',i,label:safeLabel(s)}));
  for(const [i,x] of (await direct.evaluateAll(nodes=>nodes.map(n=>n.placeholder||n.getAttribute('aria-label')||''))).entries())choices.push({kind:'input',i,label:safeLabel(x)});
  if(!choices.length) throw Error('页面没有可操作的搜索框。请确认登录、页面地址和测试账号权限。');
  const names=choices.map(x=>x.label);
  await step('页面就绪','已发现 '+names.length+' 个可搜索控件。DSH 正在选择本次操作。');
  const {decision,sessionId}=await decide({id:t.id,sessionId:t.dshSession,request:{
    role:r.role,scope:r.goal,task:tc.title,expected:tc.expected||'',controls:names,
    instruction:'仅在授权的页面内做存在与不存在的关键词搜索。任务与范围不一致则 index=-1。选字段编号（从0开始），entity 为目标对象类别，例如供应商。返回 {"index":数字,"entity":"对象类别","testExisting":true,"testMissing":true}。不需要也不允许生成实际账号、数据或 URL。'
  }});
  if(sessionId)t.dshSession=sessionId;
  const field=choices[decision?.index];
  if(!field||!Number.isInteger(decision?.index)||!decision.testExisting||!decision.testMissing)throw Error('DSH 无法将当前测试卡匹配到授权的两项搜索，未操作。');
  const entity=normalize(decision.entity);
  if(!entity||!normalize(r.goal).includes(entity)||!normalize(field.label).includes(entity))throw Error('字段与授权对象不符，停止。');
  const picker=pickers.nth(field.i);
  const open=async()=>{
    await guard();
    const container=picker.locator('..');
    if(!(await container.locator('input:visible').count()))await picker.click();
    const inner=container.locator('input:visible:not([type=password])');
    if(await inner.first().waitFor({timeout:1200}).then(()=>true,()=>false) && await inner.count()===1)return inner.first();
    const inputs=visible(page.locator(searchSelector));
    await inputs.first().waitFor({timeout:3500});
    const input=inputs.filter({visible:true});
    for(const i of await input.all()){
      if(normalize(await i.getAttribute('placeholder')).includes(entity))return i;
    }
    if(await input.count()===1)return input.first();
    throw Error('未找到唯一的查询输入框');
  };
  let box=field.kind==='dropdown'?await open():direct.nth(field.i);
  const options=visible(page.locator(optionSelector));
  const records=field.kind==='dropdown'?options:visible(page.locator('tbody tr,[role=row]'));
  await records.first().waitFor({timeout:5500});
  const read=async()=> (await records.allInnerTexts()).map(clean).filter(s=>s&&!/^全部|^请选择/.test(s));
  let rows=[];
  for(let i=0;i<12;i++){rows=await read();if(rows.some(x=>normalize(x).startsWith(entity)))break;await page.waitForTimeout(180);}
  const candidate=rows.find(x=>normalize(x).startsWith(entity)&&x.includes('测试'))||rows.find(x=>normalize(x).startsWith(entity))||rows.find(x=>!/[·•]/.test(x));
  if(!candidate)throw Error('没有可用的'+entity+'样本，未虚构正例。');
  const stripped=candidate.replace(/^[^·•]{1,10}[·•]\s*/,'');
  const m=stripped.match(/^(.*)[（(]([^()（）]+)[)）]$/);
  const key=(m?.[1]||stripped.split('\t')[0]).trim();
  const identifier=m?.[2];
  if(!key||key.length>60||/密码|令牌/.test(key))throw Error('无法确定有效查询关键字');
  await step('选择样本','从当前可见列表选取一条'+entity+'，不访问数据库。');
  await guard();await box.fill(key);if(await box.inputValue()!==key)throw Error('未成功输入已有名称');await page.waitForTimeout(500);
  const matches=await read(), hit=matches.find(x=>normalize(x)===normalize(candidate));
  const found=!!hit&&matches.every(x=>normalize(x).toLowerCase().includes(normalize(key).toLowerCase()));
  await step('已有记录',found?'搜索「'+key+'」，命中 '+matches.length+' 项，包含原记录。':'输入已有名称后未正确筛选，返回 '+matches.length+' 项。');
  let details=null;
  if(found&&field.kind==='dropdown'){
    await guard();
    const matching=options.filter({hasText:key});
    let selected=false;
    for(const opt of await matching.all()){
      if(normalize(clean(await opt.innerText()))===normalize(candidate)){await opt.click();selected=true;break;}
    }
    const submit=visible(page.getByText('查询',{exact:true}));
    if(await submit.count()===1){await guard();await submit.click();}
    await page.waitForTimeout(800);
    await visible(page.getByText('加载中…',{exact:true})).first().waitFor({state:'hidden',timeout:8000});
    await guard();
    const output=await visible(page.locator('th,[role=columnheader],tbody tr,[role=row]')).evaluateAll(nodes=>nodes.map(x=>[x.innerText,x.title].join(' ')));
    const result=output.find(x=>normalize(x).includes(normalize(key))&&(!identifier||normalize(x).includes(normalize(identifier))));
    details=selected&&!!result;
    const supplierHeaders=await visible(page.locator('th .mk-supplier')).count();
    if(supplierHeaders>1)details=false;
    await step('结果区',details?'结果区显示同一条'+entity+'的名称'+(identifier?'和 ID':'')+'。':'已选候选项，但结果区未确认对应记录。');
    box=await open();
  }
  await guard();
  const absent='无此记录'+randomUUID().slice(0,10);
  if(rows.some(x=>x.includes(absent)))throw Error('反例关键词发生碰撞，需重试');
  await box.fill(absent);if(await box.inputValue()!==absent)throw Error('未成功输入不存在的名称');await page.waitForTimeout(700);
  const remaining=await read();
  const empty=await visible(page.getByText(/^(无匹配项|暂无数据|暂无匹配|无匹配结果|无数据|没有匹配.*|未找到.*|没有找到.*)$/)).first().innerText({timeout:1800}).catch(()=>'');
  const error=await visible(page.locator('[role=alert],.uni-toast,.el-message--error,.ant-message-error,.ac-error')).first().innerText({timeout:300}).catch(()=>'');
  const negative=remaining.length===0&&!!empty&&!error;
  await step('不存在的记录','搜索「'+absent+'」，候选 '+remaining.length+' 项，'+(empty?'页面显示「'+clean(empty)+'」':'未观察到空态提示')+(error?'，出现错误提示':'，未观察到错误提示')+'。');
  await guard();
  const passed=found&&details!==false&&negative;
  return {status:passed?'passed':'blocker',summary:(found?'已有记录可查':'已有记录筛选异常')+(details===false?'，结果区未核实':'')+'；'+(negative?'不存在时显示「'+clean(empty)+'」，无报错。':'不存在时结果异常或缺少空态，请复核。'),assertions:{found,details,negative}};
}
