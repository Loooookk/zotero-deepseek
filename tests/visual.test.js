const test=require("node:test");
const assert=require("node:assert/strict");
const {readFileSync}=require("node:fs");
const {runInNewContext}=require("node:vm");
const {join}=require("node:path");
const src=readFileSync(join(__dirname,"../content/visual.js"),"utf8");
function setup(){
  const env={URL,DSAnswerContext:{identify:p=>p.model}};
  runInNewContext(src,env);
  const opts={scope:"library",question:"能隙",signal:new AbortController().signal,
    task:{profile:{model:"vision",baseUrl:"https://example.invalid"},id:"mock",lang:"zh"},
    docs:[{itemID:2,number:8,title:"test"}]};
  const settings={mode:"smart",enabled:true,scopes:{library:true},quality:"auto",
    cache:true,preview:true,limit:0,captions:true,warn:true};
  const plugin={visualPrefs:{read:()=>settings,capability:()=>"yes"},vision:{validate:async()=>{}}};
  const service=Object.assign(Object.create(env.DSVisual.prototype),{plugin});
  const cache=new Map(),requests=[];
  opts.task.chat=async req=>{requests.push(req);return "observations";};
  env.DSVisual.hash=value=>JSON.stringify(value);
  service.cached=async (key,value)=>{if(!key)return "";if(value)cache.set(key,value);return cache.get(key);};
  service.preview=async plan=>plan.rows;
  service.source=async doc=>({doc:doc.number,key:"1-ABC12345",sourceID:doc.itemID,stamp:7,
    blocks:[{id:"P1.1",text:"We discuss Fig. 3 in the supplement."},
      {id:"P3.1",text:"0.2 0.4 0.6 Sample coordinate Figure 3. Gap measurements"},
      {id:"P4.1",text:"图 2. First panel"}]});
  let closed=0;
  service.pdf={open:async()=>({count:7,render:async()=>"data:image/jpeg;base64,YWJj",close:async()=>{closed++;}})};
  return {env,opts,settings,plugin,service,cache,requests,closed:()=>closed};
}

test("从坐标刻度和图注合并的文字中定位候选图号，正文中的引用不当作图注",async()=>{
  const {env,service}=setup();
  const pages=env.DSVisual.rank(await service.source({}),"请比较 Fig. 3 的能隙");
  assert.equal(pages[0].page,3);
  assert.equal(pages[0].figure,"Fig. 3");
  assert.equal(pages[0].caption,"Figure 3. Gap measurements");
  assert.equal(pages.find(p=>p.page===1).figure,"");
  assert.equal(env.DSVisual.rank(await service.source({}),"第 4 页")[0].page,4);
});

test("按确认页组装请求，只上传选中的页面，不把图像写进解读、历史与缓存",async()=>{
  const {service,opts,requests,cache,env}=setup();
  service.preview=async p=>[p.rows[0]];
  const answer=await service.enrich(opts);
  assert.equal(requests.length,1);
  assert.equal(requests[0].messages[1].content.filter(p=>p.type==="image_url").length,1);
  assert.equal(answer.summary.pages[0].page,3);
  assert.equal(answer.summary.pages[0].doc,8);
  assert.match(answer.text,/observations/);
  const receipt=env.DSVisualRecord.clean({...answer.summary,token:"secret",pages:[{...answer.summary.pages[0],image:"image_url",apiKey:"secret"}]});
  assert.doesNotMatch(JSON.stringify([answer,receipt,...cache.values()]),/image_url|data:image|secret/);
  assert.equal((await service.enrich(opts)).summary.pages[0].cached,true);
  assert.equal(requests.length,1);
  opts.question="another question";
  await service.enrich(opts);
  assert.equal(requests.length,2);
  opts.task.profile.model="different";
  await service.enrich(opts);
  assert.equal(requests.length,3);
  service.plugin.visualPrefs.read().cache=false;
  await service.enrich(opts);
  assert.equal(requests.length,4);
});

test("全文模式分批发送全部页面，完成后释放 PDF 资源",async()=>{
  const {service,opts,requests,settings,closed}=setup();
  settings.mode="full";
  settings.limit=1;
  const result=await service.enrich(opts);
  assert.deepEqual(Array.from(result.summary.pages,p=>p.page),[1,2,3,4,5,6,7]);
  assert.deepEqual(requests.map(r=>r.messages[1].content.filter(p=>p.type==="image_url").length),[3,3,1]);
  assert.equal(closed(),4);
});

test("文字模式、未确认的模型、取消、预览后的范围变化均不上传图片", async()=>{
  const {service,opts,requests,settings,plugin}=setup();
  settings.mode="text";
  assert.equal((await service.enrich(opts)).summary.mode,"text");
  settings.mode="smart";
  plugin.visualPrefs.capability=()=>"unknown";
  assert.equal((await service.enrich(opts)).summary.reason,"unknown");
  plugin.visualPrefs.capability=()=>"yes";
  service.preview=async()=>null;
  await assert.rejects(service.enrich(opts),{code:"VISUAL_CANCEL"});
  service.preview=async p=>p.rows;
  opts.beforeSend=async()=>{throw Error("scope changed");};
  await assert.rejects(service.enrich(opts),/scope changed/);
  assert.equal(requests.length,0);
});

test("模型明确拒绝图片才走文字回退，网络和鉴权错误不会触发重试",async()=>{
  const {service,opts}=setup();
  opts.task.chat=async()=>{throw Error("Model does not support image input");};
  assert.equal((await service.enrich(opts)).summary.reason,"model");
  opts.task.chat=async()=>{throw Error("Unauthorized");};
  await assert.rejects(service.enrich(opts),/Unauthorized/);
});

test("项目文字范围不受智能选图上限影响，缓存命中仍复核附件", async()=>{
  const {service,opts,plugin}=setup();
  opts.docs=Array.from({length:98},(_,i)=>({number:i+1,itemID:i+1}));
  const result=await service.enrich(opts);
  assert.equal(result.summary.total,98);
  assert.equal(result.summary.pages.length,16);
  plugin.vision.validate=async()=>{throw Error("modified");};
  await assert.rejects(service.enrich(opts),/modified/);
});
