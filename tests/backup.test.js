const test=require("node:test");
const assert=require("node:assert/strict");
const {readFileSync}=require("node:fs");
const {join}=require("node:path");
const {runInNewContext}=require("node:vm");
const code=n=>readFileSync(join(__dirname,"../content",n+".js"),"utf8");
function setup(){
 const files=new Map(),timers=new Map();
 const env={PathUtils:{join},IOUtils:{
   exists:async p=>files.has(p),readJSON:async p=>structuredClone(files.get(p)),
   writeJSON:async (p,data)=>{files.set(p,structuredClone(data));},
   move:async (p,t)=>{if(!files.has(p)||files.has(t))throw Error("collision");files.set(t,files.get(p));files.delete(p);},
   remove:async p=>files.delete(p)
 },Zotero:{uiReadyPromise:Promise.resolve(),DataDirectory:{dir:"/db"}},
 setInterval:(fn,ms)=>{timers.set(fn,ms);return fn;},clearInterval:fn=>timers.delete(fn),
 setTimeout:()=>null,clearTimeout:()=>{}};
 for(const file of ["backup","sync-service"])runInNewContext(code(file),env);
 const backup=new env.DSBackup({});backup.flush=async()=>{};
 let backups=0,called=0,scope="a";
 backup.stats=async()=>({projects:1});backup.snapshot=async()=>{backups++};
 const engine={info:()=>({available:true,scope}),shutdown:async()=>{},run:async key=>{
   assert.equal(key,scope);assert.ok(backups);called++;return {uploaded:1,downloaded:3,skipped:0,conflicts:0};
 }};
 return {B:env.DSBackup,files,timers,backup,engine,get calls(){return called},get snapshots(){return backups},
 change:()=>{scope="b"},service:()=>new env.DSSyncService({backup},engine)};
}

test("快照只装入允许的档案，拒绝系统路径、凭据、越界和大小写别名",()=>{
 const {B}=setup();
 for(const name of ["archive/1/research/a3-a2.json.17003.rows.25","library-history/1-selection-xx2/abc.json","literature.sqlite","workspace.json","chats/1-KEY13456.json"])assert.ok(B.validPath(name),name);
 for(const name of ["prefs.js","../zotero.sqlite","chats/../../prefs.js","chats/1-x.json..","chats/1-a.json:abc","library-index/2.json","backups/1.json","sync.json","chats\\1-Y.json","sync-library/1/state.json","/absolute.json","archive/1/project/evil.exe"])assert.ok(!B.validPath(name),name);
 const entry={name:"chats/1-X.json",size:32,sha256:"a".repeat(64)},snap={format:"zds-snapshot",schema:1,id:"1798421644378-123456",time:1,bytes:32,counts:B.summary(),files:[entry]};
 assert.ok(B.validate(snap));assert.throws(()=>B.validate({...snap,bytes:2}));
 assert.throws(()=>B.validate({...snap,files:[entry,{...entry,name:"chats/1-x.json"}],bytes:64}));
 assert.throws(()=>B.validate({...snap,files:[{...entry,sha256:null}]}));
});

test("升级核对能发现单篇历史、分支、项目和研读的数量差异",()=>{
 const {B}=setup(),a=B.summary(),b=B.summary();
 B.countRecord(a,"chats/1-x.json",{messages:[1,2],branches:[{messages:[3]}]});
 B.countRecord(a,"archive/1/project/a.json",{kind:"project",data:{}});
 assert.equal(a.messages,3);assert.equal(a.projects,1);
 assert.throws(()=>B.countRecord(b,"archive/1/project/a.json",{kind:"vision",data:{}}));
 b.ai=1;assert.deepEqual([...B.compare(a,b)],["chats","messages","projects","ai"]);
});

test("模拟启动恢复途中断电，原目录按日志回退，可重复调用",async()=>{
 const {backup,files}=setup();
 const id="1798421644378-123456",stage=join(backup.root,id+".swap"),live=backup.data;
 const a=join(live,"archive"),chat=join(live,"chats"),db=join(live,"literature.sqlite");
 files.set(backup.journal,{id,before:["archive","literature.sqlite"],after:["archive","chats"]});
 files.set(join(stage,"previous","archive"),"original");
 files.set(a,"temporary");files.set(chat,"new");files.set(db,"old DB");
 await backup.rollback();await backup.rollback();
 assert.equal(files.get(a),"original");assert.ok(!files.has(chat));assert.equal(files.get(db),"old DB");
 assert.ok(!files.has(backup.journal));
 files.set(backup.journal,{id,before:["../escape"],after:[]});
 await assert.rejects(backup.rollback());
});

test("同步须主动开通，先备份；更换用户或服务器自动暂停，关闭后不再联网",async()=>{
 const x=setup(),s=x.service();await s.start();
 await s.tick();assert.equal(x.calls,0);
 await s.automatic(true,"a");
 await s.tick();await s.tick();assert.equal(x.snapshots,1);assert.equal(x.calls,2);
 x.change();await s.tick();assert.equal(x.calls,2);assert.ok(s.info().changed);
 await assert.rejects(s.run("a"));await s.automatic(false);await s.shutdown();
 assert.equal(x.timers.size,0);
});

test("默认 5 分钟可调整，计时器立即更新且重启保留，非法值不落盘",async()=>{
 const x=setup(),s=x.service();await s.start();
 assert.equal(s.info().interval,5);
 await s.interval(17);assert.deepEqual([...x.timers.values()],[1020000]);
 for(const n of [0,NaN,1.5,10081])await assert.rejects(s.interval(n));
 await s.shutdown();const t=x.service();await t.start();
 assert.equal(t.info().interval,17);assert.deepEqual([...x.timers.values()],[1020000]);
 await t.interval(5);await t.shutdown();
});

test("保存待恢复计划后禁止上传，失败延时，同一时间仅有一轮同步",async()=>{
 const x=setup(),s=x.service();
 await s.start();await s.automatic(true,"a");
 x.files.set(x.backup.queue,{});await assert.rejects(s.run("a"));assert.equal(x.calls,0);
 x.files.delete(x.backup.queue);
 await Promise.all([s.run("a"),s.run("a")]);assert.equal(x.calls,1);
 x.engine.run=async()=>{throw Error("断网")};await assert.rejects(s.run("a"));
 assert.ok(s.state.retry>Date.now());await s.shutdown();
});
