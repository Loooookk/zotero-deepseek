const {test}=require("node:test");
const assert=require("node:assert/strict");
const {runInNewContext}=require("node:vm");
const {readFileSync}=require("node:fs");
const {join,posix}=require("node:path");
const {createHash,randomUUID}=require("node:crypto");
const sha=x=>createHash("sha256").update(x).digest("hex");
function device(){
 const disk=new Map(),requests=[];
 const prefs={enabled:true,protocol:"webdav",scheme:"https",username:"alice",url:"dav.invalid/dav/",verified:true};
 const sdr={encryptString:s=>"encrypted:"+Buffer.from(s).toString("base64"),decryptString:s=>Buffer.from(s.slice(10),"base64").toString()};
 const win={crypto:{randomUUID},TextEncoder,TextDecoder,btoa:s=>Buffer.from(s,"binary").toString("base64"),Ci:{},Cc:{
   "@mozilla.org/security/sdr;1":{getService:()=>sdr},
   "@mozilla.org/security/hash;1":{createInstance(){return {init(){},update(b){this.b=b},finish(){return createHash("sha256").update(this.b).digest("latin1")}}}}
 }};
 class XHR{
   constructor(){this.channel={QueryInterface:()=>this.channel}}
   open(method,url){requests.push({method,url})}
   setRequestHeader(){}
   overrideMimeType(){}
   send(){this.status=207;this.responseText="<multistatus/>";this.onload()}
 }
 const env={URL,PathUtils:{join:posix.join,filename:posix.basename},XMLHttpRequest:XHR,
  DOMParser:class{parseFromString(){return {documentElement:{localName:"multistatus"},getElementsByTagNameNS:()=>[]}}},
  IOUtils:{readJSON:async p=>structuredClone(disk.get(p)),writeJSON:async(p,v)=>disk.set(p,structuredClone(v)),
   exists:async p=>disk.has(p),makeDirectory:async()=>{}},
  Zotero:{Prefs:{get:k=>k==="sync.librariesToSkip"?"[]":prefs[k.split(".").pop()]},getMainWindow:()=>win,
   Users:{getCurrentUserID:()=>57},Libraries:{userLibraryID:1},Sync:{Runner:{enabled:true},Storage:{Mode:{WebDAV:class{async getPassword(){return "fake"}}}}}}};
 for(const f of ["sync-targets","sync-prompts","chat-sync","sync-service"])runInNewContext(readFileSync(join(__dirname,"../content/"+f+".js"),"utf8"),env);
 const plugin={backup:{root:"/data"}};
 return {disk,requests,prefs,env,plugin,svc:new env.DSSyncService(plugin)};
}
test("旧版授权沿用，探测只发 PROPFIND，扩大范围必须重新同意",async()=>{
 const {svc,requests,disk}=device();
 const scope=sha(JSON.stringify(["57","https://dav.invalid/dav/","alice"]));
 svc.state={automatic:true,scope,interval:17};
 assert.equal(svc.info().automatic,true);
 assert.equal(svc.config().parts.prompts,false);
 await svc.probe();
 assert.deepEqual(requests.map(r=>r.method),["PROPFIND","PROPFIND","PROPFIND"]);
 assert.equal(disk.size,0);
 await svc.configure({...svc.config(),parts:{...svc.config().parts,prompts:true}});
 assert.equal(svc.info().automatic,false);assert.equal(svc.info().interval,17);
 assert.notEqual(svc.info().scope,scope);
 await assert.rejects(svc.automatic(true,scope));
});
test("独立地址不能复用其他服务器口令，原生附件设置原样保留，关闭后不联网",async()=>{
 const {svc,requests,prefs,disk}=device();
 const v={mode:"dav",url:"https://another.invalid/dav/",username:"bob",password:"dummy secret"};
 for(const url of ["http://another.invalid","https://a@another.invalid","https://another.invalid/#x","https://another.invalid/?x=4"]){
   await assert.rejects(svc.configure({...v,url}));
 }
 await svc.configure(v);assert.equal(svc.info().available,true);
 await assert.rejects(svc.configure({...v,url:"https://different.invalid",password:""}));
 await assert.rejects(svc.configure({...v,username:"mallory",password:""}));
 await svc.probe();assert.equal(requests.length,3);
 assert(requests.every(r=>r.url.startsWith(v.url+"zds-")));
 assert.equal(prefs.url,"dav.invalid/dav/");
 assert.doesNotMatch(JSON.stringify([...disk.values()]),/dummy secret/);
 assert.doesNotMatch(JSON.stringify(svc.config()),/encrypted:/);
 await svc.configure({mode:"off"});await assert.rejects(svc.probe());assert.equal(requests.length,3);
 prefs.protocol="zotero";await svc.configure({mode:"zotero"});
 const scope=svc.info().scope;assert.equal(svc.info().available,true);
 await svc.configure({mode:"off"});await svc.configure({mode:"zotero"});assert.equal(svc.info().scope,scope);
 prefs.protocol="webdav";assert.equal(svc.info().available,false);
});
test("提示词只传文字，保留各端模型，冲突时不覆写本机",async()=>{
 const remote=new Map();
 const create=()=>{
   const {env,plugin}=device();
   let data={items:[],tasks:{summary:{profileID:"local-only"}}};
   plugin.templates={read:()=>structuredClone(data),defaults:()=>[],save:v=>{data=structuredClone(v)}};
   const dav={account:"57",stateKey:"a".repeat(64),hash:async s=>sha(s),check(){},list:async()=>[...remote.keys()],
     get:async name=>remote.get(name),put:async(name,t)=>{remote.set(name,t);return true}};
   return {step:()=>env.DSPromptSync.run(plugin,dav),get value(){return data.tasks.summary},edit(s){data.tasks.summary.instruction=s}};
 };
 const a=create(),b=create();
 a.edit("摘要");assert.equal((await a.step()).uploaded,1);
 assert.doesNotMatch([...remote.values()].join(""),/local-only/);
 assert.equal((await b.step()).downloaded,1);assert.equal(b.value.instruction,"摘要");assert.equal(b.value.profileID,"local-only");
 assert.equal((await b.step()).uploaded,0);
 a.edit("甲");b.edit("乙");await a.step();assert.equal((await b.step()).conflicts,1);
 assert.equal(b.value.instruction,"乙");assert.equal((await a.step()).conflicts,1);
 assert.equal(a.value.instruction,"甲");
});
