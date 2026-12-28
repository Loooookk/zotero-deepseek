/* 两台设备，独立 :memory: 数据库，模拟不可覆盖的同账户 WebDAV。无网络与用户文库写入。 */
const test=require("node:test");
const assert=require("node:assert/strict");
const {DatabaseSync}=require("node:sqlite");
const {readFileSync}=require("node:fs");
const {join}=require("node:path");
const {runInNewContext}=require("node:vm");
const {createHash}=require("node:crypto");
const hash=s=>createHash("sha256").update(s).digest("hex");
const pid="99fb8ee1-95c3-4c02-9a5f-39986c7b453a";
const profile={forceEnabled:true,forceTerms:"PtBi2",forceExclude:"fuel cells",goal:"Topological states",
  days:700,interval:6,aiLimit:3,rss:"https://feeds.aps.org/rss/recent/prb.xml",automaticAI:true,enabled:true,
  pubAuto:true,pubAll:true,forceOnline:true,background:true,notify:true,forceNotify:true,keys:{one:"do-not-sync"},
  model:{apiKey:"private_key",id:"local_profile"},progress:"Local question",plan:"Graph",arxiv:"cond-mat.supr-con"};
const ai={category:"材料研究",reason:"surface states",evidence:"PtBi2",impact:"test",model:"model-label",time:1770000000000};
const paper=n=>({title:"Test record on PtBi2 #"+n,authors:["Example Researcher"],date:"2026-01-02",doi:"10.5555/example."+n,abstract:"Paper summary "+n});
const human={
  kind:"feedback",doc:paper(1),value:"star",
};
function server(){
  const files=new Map();
  return {
    files,dav(lib){
      return {lib,account:"111",stateKey:hash("user-dav"),hash:async t=>hash(t),
        list:async()=>[...files.keys()].reverse(),get:async name=>files.get(name),
        async put(name,body){
          if(files.has(name)){assert.equal(files.get(name),body);return false;}
          files.set(name,body);return true;
        }};
    },
    inject(entry,values={}){
      const body=JSON.stringify({version:1,account:"111",pid,parent:"",entry,...values});
      files.set("r1."+hash(pid)+"."+hash(body)+".json",body);
    },
  };
}

async function device(t,server,lib=1){
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  async function execute(sql,params){
    const st=db.prepare(sql);
    return (Array.isArray(params)?params:[params]).flatMap(p=>p?st.all(p):st.all())
      .map(row=>({getResultByName(key){assert.ok(Object.hasOwn(row,key));return row[key];}}));
  }
  const api={execute,executeCached:execute,async executeTransaction(fn){
    db.exec("BEGIN IMMEDIATE");
    try{const r=await fn();db.exec("COMMIT");return r;}catch(e){db.exec("ROLLBACK");throw e;}
  }};
  const env={URL,Zotero:{Users:{getCurrentUserID:()=>111},Libraries:{userLibraryID:lib},DataDirectory:{dir:"test"}},
    IOUtils:{async makeDirectory(){}},PathUtils:{join},ChromeUtils:{importESModule(){return {Sqlite:{async openConnection(){return api;}}};}}};
  for(const file of ["visual","tracker-store","tracker-feeds","tracker-sync"]){
    runInNewContext(readFileSync(join(__dirname,"../content/"+file+".js"),"utf8"),env);
  }
  const store=new env.DSTrackerStore();await store.init();
  const tracker={store,jobs:new Map(),ready:async()=>{}};
  const plugin={tracker,projects:{async list(id){assert.equal(id,lib);return [{id:pid}];}}};
  const sync=new env.DSTrackerSync(plugin);
  const dav=server.dav(lib);
  async function seed(n,feedback="",result=null){
    const id=await store.upsert(lib,{...paper(n),sources:["本地题录文件"]});
    db.prepare("INSERT INTO matches(pid,paper,feedback,revision,generation,level,detail) VALUES(?,?,?,1,'test','high','{}')").run(pid,id,feedback);
    if(result)db.prepare("INSERT INTO ai_history VALUES(?,?,?,?)").run(pid,id,result.time,JSON.stringify(result));
    return id;
  }
  const change=value=>db.prepare("UPDATE matches SET feedback=? WHERE pid=?").run(value,pid);
  const first=table=>db.prepare("SELECT * FROM "+table).get();
  const count=table=>db.prepare("SELECT count(*) n FROM "+table).get().n;
  return {db,lib,store,plugin,dav,sync:()=>sync.run(dav),seed,change,first,count};
}

test("研读图页来源按附件 key 同步，原图、临时解读及后台授权均保留在本机",async t=>{
  const s=server(),a=await device(t,s),b=await device(t,s,7);
  await a.store.save(pid,1,{...profile,model:{...profile.model,visualConsent:{provider:"private-provider"}}});
  const page={doc:1,key:"PAPER001",stamp:13579,page:3,figure:"Fig. 2",cached:false};
  const visual={mode:"smart",total:1,reason:"",pages:[{...page,image:"private-image"}],note:"private-note"};
  await a.seed(1,"",{...ai,visual});
  assert.equal((await a.sync()).uploaded,2);
  assert.doesNotMatch(JSON.stringify([...s.files.values()]),/visualConsent|private-image|private-provider|private-note/);
  assert.equal((await b.sync()).downloaded,2);
  const row=(await b.store.list(pid,7,"ai")).rows[0];
  const result=(await b.store.aiHistory(pid,7,row.id))[0].ai;
  assert.deepEqual(JSON.parse(JSON.stringify(result.visual.pages)),[page]);
  assert.equal((await b.sync()).uploaded,0);
});

test("跨设备只传追踪档案、历史研读和显式反馈，其他候选、密钥和授权不上传，重复同步零写入",async t=>{
  const s=server(),a=await device(t,s),b=await device(t,s,7);
  await a.store.save(pid,1,profile);
  await a.seed(1,"star",ai);await a.seed(2,"added");await a.seed(3,"ignored");await a.seed(4);
  a.db.prepare("INSERT INTO publication_feedback VALUES(?,?,?,?,?,?)").run(1,pid,"2503.12345","10.5555/5",1,"confirmed");
  assert.equal((await a.sync()).uploaded,6);
  const raw=JSON.stringify([...s.files.values()]);
  assert.doesNotMatch(raw,/private_key|do-not-sync|local_profile|example\.4|automaticAI|enabled|pubAuto|forceOnline|notify|本地题录文件/);
  assert.equal((await b.sync()).downloaded,6);
  const cfg=await b.store.config(pid);
  assert.equal(cfg.goal,profile.goal);assert.equal(cfg.forceExclude,"fuel cells");
  for(const key of ["enabled","pubAuto","pubAll","background","automaticAI","notify","forceNotify","forceOnline"])assert.equal(cfg[key],false);
  assert.ok(!cfg.keys&&!cfg.model);
  assert.equal(b.count("papers"),3);assert.equal(b.count("ai_history"),1);
  assert.equal(b.first("papers").lib,7);
  assert.equal(b.first("publication_feedback").ignored,1);
  const counts=await b.store.counts(pid,7);
  for(const key of ["star","ignored","added","ai"])assert.equal(counts[key],1);
  const record=(await b.store.list(pid,7,"ai")).rows[0];
  assert.equal(record.ai,null);
  assert.equal((await b.store.aiHistory(pid,7,record.id))[0].ai.reason,ai.reason);
  assert.deepEqual(Object.values(await b.sync()),[0,0,0,0]);
  assert.deepEqual(Object.values(await a.sync()),[0,0,0,0]);
});
test("线性更新与撤销标记跨设备生效，第三台设备逆序取回版本仍按共同祖先处理",async t=>{
  const s=server(),a=await device(t,s),b=await device(t,s),c=await device(t,s);
  await a.seed(1,"star");await a.sync();await b.sync();
  b.change("ignored");assert.equal((await b.sync()).uploaded,1);
  await a.sync();assert.equal(a.first("matches").feedback,"ignored");
  a.change("");assert.equal((await a.sync()).uploaded,1);
  await b.sync();assert.equal(b.first("matches").feedback,"");
  await c.sync();assert.equal(c.first("matches").feedback,"");
  assert.equal(s.files.size,3);
});
test("并发反馈冲突保留本机及远端副本，不反复发送；不同研读结果全部追加",async t=>{
  const s=server(),a=await device(t,s),b=await device(t,s);
  await a.seed(1,"star",ai);await b.seed(1,"ignored",{...ai,time:ai.time+180,reason:"another"});
  await a.sync();
  assert.equal((await b.sync()).conflicts,1);
  assert.equal((await a.sync()).conflicts,1);
  assert.equal(a.first("matches").feedback,"star");assert.equal(b.first("matches").feedback,"ignored");
  assert.equal(a.count("ai_history"),2);assert.equal(b.count("ai_history"),2);
  assert.equal((await b.sync()).conflicts,0);
  assert.match(a.db.prepare("SELECT conflict FROM tracker_sync_events WHERE conflict IS NOT NULL").get().conflict,/ignored/);
});
test("拒绝未授权开关、非本人、跨项目、异常链接及篡改内容",async t=>{
  const s=server(),a=await device(t,s);
  s.inject(human,{account:"999"});s.inject(human,{pid:"foreign"});
  s.inject({kind:"profile",value:{goal:"test",enabled:true,automaticAI:true}});
  s.inject({kind:"profile",value:{rss:"https://feeds.example.org/news/?apiKey=123"}});
  s.inject({kind:"feedback",doc:{title:"x",authors:[],url:"file:///local-file"},value:"added"});
  s.inject({kind:"analysis",doc:paper(1),value:{...ai,model:{key:"invalid"}}});
  s.files.set("r1."+hash(pid)+"."+hash("invalid")+".json","{}");
  assert.equal((await a.sync()).skipped,7);
  for(const table of ["papers","matches","monitors","ai_history"])assert.equal(a.count(table),0);
  a.dav.account="22";await assert.rejects(a.sync());
});
test("跨设备更改设置不影响原机器的自动任务，导入同名论文不覆盖本机结论",async t=>{
  const s=server(),a=await device(t,s),b=await device(t,s);
  await a.store.save(pid,1,profile);await a.sync();await b.sync();
  await b.store.save(pid,1,{...await b.store.config(pid),queries:"new words"});
  await b.sync();
  assert.equal((await a.sync()).conflicts,1);
  assert.equal((await a.store.config(pid)).enabled,true);assert.equal((await a.store.config(pid)).queries,undefined);
  assert.equal((await a.store.config(pid)).keys.one,"do-not-sync");
});
test("导入中断回滚项目写入，后续重试不重复，活动项目延后处理",async t=>{
  const s=server(),a=await device(t,s),b=await device(t,s);
  await a.seed(1,"star",ai);await a.sync();
  b.plugin.tracker.jobs.set(pid,{});
  assert.equal((await b.sync()).skipped,1);b.plugin.tracker.jobs.clear();
  b.db.exec("CREATE TRIGGER stop BEFORE INSERT ON ai_history BEGIN SELECT RAISE(ABORT,'stop'); END");
  await assert.rejects(b.sync(),/stop/);
  assert.equal(b.count("ai_history"),0);assert.equal(b.count("matches"),0);assert.equal(b.count("tracker_sync_events"),0);
  b.db.exec("DROP TRIGGER stop");
  assert.equal((await b.sync()).downloaded,2);assert.equal(b.count("ai_history"),1);
});
