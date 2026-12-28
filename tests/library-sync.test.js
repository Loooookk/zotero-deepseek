/* 两台逻辑设备练习真实归档类与问答历史。所有文件、DAV 数据和文库均为进程内替身。 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { basename, dirname, join } = require("node:path");
const { runInNewContext } = require("node:vm");
const sha = text => createHash("sha256").update(text).digest("hex");
const copy = value => JSON.parse(JSON.stringify(value));
function device(server, lib) {
  const files = new Map(), dirs = new Set(), missing = new Set();
  const dav = { account:"12345", lib, stateKey:sha("server"),
    list: async()=>[...server.keys()], hash:async text=>sha(text),
    get:async name=>server.get(name), put:async(name, text)=>{
      assert.match(name,/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,209}$/);
      if (server.has(name)) return false;
      server.set(name,text);
      return true;
    } };
  const IOUtils={
    exists:async p=>files.has(p)||dirs.has(p),
    readJSON:async p=>JSON.parse(files.get(p)),
    makeDirectory:async p=>{while(p!==dirname(p)){dirs.add(p);p=dirname(p);}},
    getChildren:async path=>[...dirs,...files.keys()].filter(f=>dirname(f)===path),
    remove:async p=>files.delete(p),
    writeJSON:async(p,value,opts)=>{
      assert.ok(dirs.has(dirname(p))); assert.equal(opts.tmpPath,p+".tmp");
      files.set(p,JSON.stringify(value));
    },
  };
  const get=(id,key)=>missing.has(key)?null:({key,id:id*1000+(key==="PAPER"?1:key==="ATTACH"?2:100+Number(key.slice(1))),libraryID:id,
      isPDFAttachment:()=>key==="ATTACH",isRegularItem:()=>key!=="ATTACH"});
  const env={PathUtils:{join,filename:basename}, IOUtils, Zotero:{
    DataDirectory:{dir:"/virtual"},Users:{getCurrentUserID:()=>12345},getMainWindow:()=>({crypto:{randomUUID}}),
    Items:{getByLibraryAndKey:get},Collections:{getByLibraryAndKey:(id,key)=>({libraryID:id,key,id:id*100})},
    Libraries:{userLibraryID:lib,get:()=>({async waitForDataLoad(){}})},
  }};
  for(const module of ["archive","library-history","library","projects","research","vision","library-sync"]){
    runInNewContext(readFileSync(join(__dirname,"../content/"+module+".js"),"utf8"),env);
  }
  const history=new env.DeepSeekLibraryHistory(),archive=new env.DeepSeekArchive();
  const plugin={archive,library:Object.assign(Object.create(env.DeepSeekLibrary.prototype),{history})};
  plugin.projects=new env.DeepSeekProjects(plugin);
  plugin.research=new env.DeepSeekResearch(plugin);
  plugin.vision=new env.DeepSeekVision(plugin);
  return {env,dav,plugin,history,archive,files,missing,sync:()=>new env.DSLibrarySync(plugin).run(dav)};
}
function turn(question="问题",answer="原文 [D1S1]"){
  const paper={libraryID:1,itemID:1001,key:"PAPER",number:1,title:"示例研究",abstract:"示例摘要",
    passages:[{sourceID:1002,key:"1-ATTACH",stamp:10,id:"P1.2",marker:"D1S1",text:"证据",page:1}]};
  return {question,response:{answer,cited:[1],citations:["D1S1"],modelLabel:"GPT",modelKey:sha("model"),generatedAt:1798423282413,
    result:{hits:[paper],manual:true,checked:[paper]}}};
}
const selection=[{id:1001,key:"PAPER"}];
const saveGroup=(d,title,prev={})=>d.archive.save("group",d.dav.lib,{...prev,title,status:"1",data:{selection:[{key:"PAPER",id:d.dav.lib*1000+1}]}});
test("历史、来源、项目关联、分组、收藏、图表按 key 重定位，重试无重复上传，无凭据、群组和草稿",async()=>{
  const server=new Map(),a=device(server,1),b=device(server,7);
  const project=await a.archive.save("project",1,{title:"测试项目",data:{selection,analyzed:["PAPER"],links:[]}});
  const config={libraryID:1,projectID:project.id,selection,scopes:[{id:"current",label:"项目"}]};
  const chat=await a.history.save(config,"current",{turns:[turn()],pinned:true,customTitle:"题名"});
  await a.plugin.projects.link(1,project.id,{kind:"chat",id:chat.id,scope:"current",config});
  await a.history.save({libraryID:1,collectionKey:"COLL"},"collection",{turns:[turn("分类里的问题")]});
  await a.history.save({libraryID:9},"library",{turns:[{question:"NEVER",response:{answer:"a",cited:[],citations:[],result:{hits:[]}}}]});
  await a.archive.save("group",9,{title:"NEVER",data:{selection}});
  const group=await saveGroup(a,"组");
  const fav=await a.archive.save("favorite",1,{title:"回答",data:{turn:turn()}});
  const vision=await a.archive.save("vision",1,{title:"图表",data:{question:"图？",answer:"图。",oaKey:"NEVER",selections:[
    {key:"1-ATTACH",sourceID:1002,page:2,stamp:3,excerpts:[],area:{x:0,y:0,w:12,h:12,width:90,height:90}}
  ]}});
  a.files.set(join("/virtual","zotero-deepseek","workspace.json"),"NEVER");
  const up=await a.sync();
  assert.equal(up.uploaded,6);assert.equal(up.skipped,0);
  assert.ok(![...server.values()].join("").includes("NEVER"));
  const down=await b.sync();assert.equal(down.downloaded,6);assert.equal(down.skipped,0);
  const other=await b.archive.load("project",7,project.id),link=other.data.links[0];
  assert.equal(other.data.selection[0].id,7001);assert.equal(link.id,chat.id);
  assert.equal(link.config.selection[0].id,7001);
  const restored=await b.history.load(link.config,link.scope,link.id);
  assert.equal(restored.pinned,true);assert.equal(restored.title,"题名");
  const answer=restored.turns[0].response;
  assert.equal(answer.modelKey,sha("model"));
  assert.equal(answer.modelLabel,"GPT");
  assert.equal(answer.generatedAt,1798423282413);
  assert.deepEqual(copy(answer.sourceID),[7001]);
  assert.equal(answer.result.checked[0].passages[0].key,"7-ATTACH");
  assert.equal(answer.result.hits[0].passages[0].sourceID,7002);
  assert.equal((await b.history.list({libraryID:7,collectionKey:"COLL"},"collection")).length,1);
  assert.equal((await b.archive.load("group",7,group.id)).data.selection[0].id,7001);
  assert.equal((await b.archive.load("vision",7,vision.id)).data.selections[0].key,"7-ATTACH");
  assert.equal((await b.archive.load("favorite",7,fav.id)).data.turn.response.result.hits[0].itemID,7001);
  assert.deepEqual(copy(await b.sync()),{uploaded:0,downloaded:0,conflicts:0,skipped:0});
});
test("恢复分片任务并保留已完成前缀，在第二台设备追加进度后同源更新",async()=>{
  const server=new Map(),a=device(server,1),b=device(server,7);
  const hits=Array.from({length:60},(_,n)=>({itemID:1100+n,key:"R"+n,libraryID:1,number:n+1,abstract:"样本",passages:[]}));
  const record=await a.archive.save("research",1,{title:"矩阵",data:{mode:"matrix",fields:["摘要"],question:"对比",
    state:"partial",hits,rows:[],sections:[],modelLabel:"M"}});
  const value=[{value:"有证据",refs:[]}];
  await a.archive.appendResearch(1,{...record,field:"rows",index:0,value});
  assert.equal((await a.sync()).uploaded,1);
  assert.equal((await b.sync()).downloaded,1);
  const remote=await b.archive.load("research",7,record.id);
  assert.equal(remote.data.hits[0].itemID,7100);
  assert.equal(remote.data.rows[0][0].value,"有证据");
  await b.archive.appendResearch(7,{...remote,field:"rows",index:1,value});
  assert.equal((await b.sync()).uploaded,1);
  assert.equal((await a.sync()).downloaded,1);
  assert.equal((await a.archive.load("research",1,record.id)).data.rows.length,2);
});
test("冲突、断线重试与本机删除不覆盖原件，旧设备可以跨多个版本接续",async()=>{
  const server=new Map(),a=device(server,1),b=device(server,7);
  const original=await saveGroup(a,"原件");
  await a.sync(); await b.sync();
  let next=await saveGroup(a,"修改一",original);await a.sync();
  next=await saveGroup(a,"修改二",next);await a.sync();
  assert.equal((await b.sync()).downloaded,1);
  const remote=(await b.archive.list("group",7))[0];
  assert.equal(remote.title,"修改二");
  const left=await saveGroup(a,"左",next);const right=await saveGroup(b,"右",remote);
  await a.sync();assert.equal((await b.sync()).conflicts,1);assert.equal((await a.sync()).conflicts,1);
  assert.equal((await b.sync()).conflicts,0);
  assert.ok([...b.files.keys()].some(f=>f.includes("conflicts")));
  assert.equal((await b.archive.load("group",7,right.id)).title,"右");
  assert.equal((await a.archive.load("group",1,left.id)).title,"左");
  await b.archive.remove("group",7,right.id,right.updatedAt);
  await b.sync();assert.equal(await b.archive.load("group",7,right.id),null);
});
test("账号漂移、跨库来源、未同步的本机条目与服务器损坏均不能改写文献",async()=>{
  const server=new Map(),a=device(server,1),b=device(server,7);
  await saveGroup(a,"示例");
  await a.sync();
  b.dav.account="999";
  await assert.rejects(b.sync());b.dav.account="12345";
  b.missing.add("PAPER");assert.equal((await b.sync()).skipped,1);
  b.missing.clear();
  const [[name,text]]=server;server.set(name,text+" ");
  assert.equal((await b.sync()).skipped,1);
  assert.equal((await b.archive.list("group",7)).length,0);
  server.set(name,text);
  assert.equal((await b.sync()).downloaded,1);
  await a.archive.save("vision",1,{title:"图",data:{question:"提问",answer:"回答",selections:[
    ...["1-ATTACH","9-ATTACH"].map(key=>({key,sourceID:1002,page:2,stamp:3,excerpts:[],area:{x:0,y:0,w:12,h:12,width:90,height:90}}))
  ]}});
  const result=await a.sync();assert.equal(result.skipped,1);assert.equal(result.uploaded,0);
});
test("大段问答分片丢失或账号不符时不落盘，补齐后可重试",async()=>{
  const server=new Map(),a=device(server,1),b=device(server,7);
  const answer="a".repeat(2100000);
  const item=await a.history.save({libraryID:1},"library",{turns:[turn("测试",answer)]});
  assert.equal((await a.sync()).uploaded,1);
  const file=[...server.keys()].find(key=>key.startsWith("zdlpart-"));
  assert.ok(file);
  const part=server.get(file);server.delete(file);
  assert.equal((await b.sync()).skipped,1);
  server.set(file,part);
  const name=[...server.keys()].find(key=>key.startsWith("zdl1-"));
  const text=server.get(name),forged=JSON.stringify({...JSON.parse(text),account:"67890"});
  const wrong=name.slice(0,-69)+sha(forged)+".json";
  server.delete(name);server.set(wrong,forged);
  assert.equal((await b.sync()).skipped,1);
  assert.equal((await b.history.list({libraryID:7},"library")).length,0);
  server.delete(wrong);server.set(name,text);
  assert.equal((await b.sync()).downloaded,1);
  const other=await b.history.load({libraryID:7},"library",item.id);
  assert.equal(other.turns[0].response.answer.length,answer.length);
  assert.equal((await b.sync()).uploaded,0);
});

test("项目回收和恢复跨设备，活动窗口推迟接收，自动任务保持暂停",async()=>{
  const server=new Map(),a=device(server,1),b=device(server,7);
  const p=await a.plugin.projects.save(1,{title:"项目"});
  const pauses=[];
  b.plugin.tracker={jobs:new Map(),async pauseProject(lib,id){pauses.push([lib,id]);}};
  await a.sync();await b.sync();
  assert.equal((await b.plugin.projects.list(7)).length,1);
  const win={closed:false};
  b.plugin.projects.busy(7,p.id,win,true);
  const deleted=await a.plugin.projects.remove(1,p.id,p.updatedAt);
  await a.sync();
  assert.equal((await b.sync()).skipped,1);
  assert.ok(await b.plugin.projects.load(7,p.id));
  b.plugin.projects.busy(7,p.id,win,false);
  assert.equal((await b.sync()).downloaded,1);
  assert.equal((await b.plugin.projects.list(7)).length,0);
  const [other]=await b.plugin.projects.trash(7);
  assert.equal(other.deletedAt,deleted.deletedAt);
  assert.equal((await b.sync()).uploaded,0);
  await a.plugin.projects.restore(1,p.id,deleted.updatedAt);await a.sync();
  assert.equal((await b.sync()).downloaded,1);
  assert.equal((await b.plugin.projects.load(7,p.id)).title,p.title);
  assert.equal((await b.plugin.projects.trash(7)).length,0);
  assert.deepEqual(pauses,[[7,p.id],[7,p.id]]);
});
test("本机已编辑的项目不会被另一台设备并发删除，回收项目不会被旧端编辑误恢复",async()=>{
  const server=new Map(),a=device(server,1),b=device(server,7);
  const p=await a.plugin.projects.save(1,{title:"项目"});
  await a.sync();await b.sync();
  const bProject=await b.plugin.projects.load(7,p.id);
  await b.plugin.projects.save(7,{...bProject,title:"本机新增"});
  await a.plugin.projects.remove(1,p.id,p.updatedAt);await a.sync();
  assert.equal((await b.sync()).conflicts,1);
  assert.equal((await b.plugin.projects.load(7,p.id)).title,"本机新增");
  assert.equal((await a.sync()).conflicts,1);
  assert.equal((await a.plugin.projects.trash(1)).length,1);
  const server2=new Map(),x=device(server2,1),y=device(server2,7);
  const row=await x.plugin.projects.save(1,{title:"B"});
  await x.plugin.projects.remove(1,row.id,row.updatedAt);
  await x.sync();await y.sync();
  const old=await y.archive.load("project",7,row.id);
  delete old.data.deletedAt;
  await y.archive.save("project",7,{...old,title:"旧端编辑"});
  await y.sync();
  assert.equal((await x.sync()).conflicts,1);
  assert.equal((await x.plugin.projects.trash(1))[0].title,"B");
});
