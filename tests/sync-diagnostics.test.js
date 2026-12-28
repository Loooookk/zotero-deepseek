/* 在内存 SQLite 上执行真实查询，模拟两台库的层级与异常状态。 */
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {readFileSync}=require("node:fs");
const {join}=require("node:path");
const {createHash}=require("node:crypto");
const {DatabaseSync}=require("node:sqlite");
const {runInNewContext}=require("node:vm");
const code=readFileSync(join(__dirname,"../content/sync-diagnostics.js"),"utf8");

function setup(t,lib=1,offset=0){
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec(`
    CREATE TABLE collections(collectionID INTEGER PRIMARY KEY,collectionName TEXT,parentCollectionID INT,libraryID INT,key TEXT,version INT,synced INT);
    CREATE TABLE deletedCollections(collectionID INTEGER PRIMARY KEY);
    CREATE TABLE syncCache(libraryID INT,key TEXT,syncObjectTypeID INT,version INT,data TEXT);
    CREATE TABLE syncObjectTypes(syncObjectTypeID INTEGER PRIMARY KEY,name TEXT);
    CREATE TABLE syncQueue(libraryID INT,key TEXT,syncObjectTypeID INT);
    CREATE TABLE syncDeleteLog(libraryID INT,key TEXT,syncObjectTypeID INT);
    CREATE TABLE items(itemID INTEGER PRIMARY KEY,libraryID INT,synced INT);
    CREATE TABLE deletedItems(itemID INTEGER PRIMARY KEY);
    CREATE TABLE itemAnnotations(itemID INTEGER PRIMARY KEY,isExternal INT);
    CREATE TABLE itemAttachments(itemID INTEGER PRIMARY KEY,parentItemID INT,linkMode INT,contentType TEXT,path TEXT,syncState INT);
    INSERT INTO syncObjectTypes VALUES(1,'collection'),(3,'item');
    INSERT INTO items VALUES(1,${lib},0),(2,99,0),(3,${lib},1);
    INSERT INTO itemAnnotations VALUES(1,1);
    INSERT INTO itemAttachments VALUES(3,NULL,0,'application/pdf','storage:paper.pdf',2);
    INSERT INTO collections VALUES(100,'hidden',NULL,99,'OTHERCOL',9,0);
    INSERT INTO syncQueue VALUES(99,'hidden',1);
    INSERT INTO collections VALUES(99,'trashed',NULL,${lib},'TRASHEDX',8,1);
    INSERT INTO deletedCollections VALUES(99);
  `);
  function add(id,key,name,parent=null){
    db.prepare("INSERT INTO collections VALUES(?,?,?,?,?,9,1)").run(id+offset,name,parent?parent+offset:null,lib,key);
    db.prepare("INSERT INTO syncCache VALUES(?,?,1,9,?)").run(lib,key,JSON.stringify({data:{name,parentCollection:parent?"FOLDERAA":false}}));
  }
  add(1,"FOLDERAA","Private topic");add(2,"FOLDERBB","Private child",1);
  const prefs={"sync.autoSync":true,"sync.storage.enabled":true,"sync.storage.protocol":"webdav",
    "sync.storage.downloadMode.personal":"on-sync","sync.storage.verified":true};
  const runner={enabled:true,getErrorsByLibrary:()=>[],syncInProgress:false};
  const local={SYNC_STATE_TO_UPLOAD:0,SYNC_STATE_TO_DOWNLOAD:1,SYNC_STATE_IN_SYNC:2,
    SYNC_STATE_FORCE_UPLOAD:3,SYNC_STATE_FORCE_DOWNLOAD:4,SYNC_STATE_IN_CONFLICT:5,storageRemainingForLibrary:new Map()};
  const info={available:true,automatic:true,interval:5,last:{time:Date.now(),uploaded:1,downloaded:3,conflicts:0,skipped:0}};
  const plugin={syncService:{info:()=>info},backup:{queue:"private-path"}};
  const env={setTimeout,clearTimeout,
    DSChatSync:{hash:s=>createHash("sha256").update(s).digest("hex")},
    IOUtils:{exists:async()=>false},
    Zotero:{Sync:{Runner:runner,Storage:{Local:local}},Prefs:{get:k=>prefs[k]},Users:{getCurrentUserID:()=>123456789},
      Libraries:{userLibraryID:lib,get:()=>({lastSync:new Date("2026-01-01")})},
      Attachments:{LINK_MODE_IMPORTED_FILE:0,LINK_MODE_IMPORTED_URL:1,LINK_MODE_LINKED_FILE:2,LINK_MODE_EMBEDDED_IMAGE:4},
      DB:{queryAsync:async(sql,params)=>{assert.match(sql,/^SELECT /i);return db.prepare(sql).all(...params);}}}
  };
  runInNewContext(code,env);
  async function inspect(){
    db.exec("PRAGMA query_only=1");
    try{return JSON.parse(JSON.stringify(await env.DSSyncDiagnostics.inspect(plugin)));}
    finally{db.exec("PRAGMA query_only=0");}
  }
  const compare=async client=>{
    db.exec("PRAGMA query_only=1");
    try{return JSON.parse(JSON.stringify(await env.DSSyncDiagnostics.compare(client)));}
    finally{db.exec("PRAGMA query_only=0");}
  };
  return {db,prefs,runner,info,env,local,inspect,compare};
}

test("账号与目录指纹跨本机 ID 一致，移动父分类可检出，排除外部批注、回收站与群组",async t=>{
  const a=setup(t),b=setup(t,8,10);
  const rows=await a.inspect(),other=await b.inspect();
  assert.deepEqual(rows.map(r=>r.level),["ok","ok","ok","ok","ok"]);
  assert.equal(rows[0].detail,other[0].detail);
  assert.equal(rows[2].detail,other[2].detail);
  assert.match(rows[2].detail,/2 个分类（顶层 1）/);
  assert.match(rows[1].detail,/条目待上传 0/);
  assert.doesNotMatch(JSON.stringify(rows),/Private|FOLDER|private-path|123456789/);
  b.db.exec("UPDATE collections SET parentCollectionID=NULL WHERE key='FOLDERBB'");
  const diff=(await b.inspect())[2];
  const hash=row=>row.detail.match(/目录指纹 (\w+)/)[1];
  assert.notEqual(hash(diff),hash(rows[2]));
  assert.equal(diff.level,"warn");assert.match(diff.detail,/本机缓存差异 1/);
});

test("队列、删除、坏缓存、循环层级均可检出，诊断不会自动修复",async t=>{
  const {inspect,db}=setup(t);
  db.exec(`UPDATE collections SET synced=0 WHERE key='FOLDERBB';
    UPDATE syncCache SET data='not json' WHERE key='FOLDERAA';
    INSERT INTO syncQueue VALUES(1,'foo',1),(1,'bar',3);
    INSERT INTO syncDeleteLog VALUES(1,'removed',1);
    INSERT INTO items VALUES(4,1,0);`);
  const rows=await inspect();
  assert.match(rows[1].detail,/条目待上传 1 .*删除待同步 1 .*重试队列 2/);
  assert.match(rows[2].detail,/待同步 1 .*待删除 1 .*重试 1 .*缺少可比缓存 1/);
  assert.equal(rows[2].level,"warn");
  db.exec("UPDATE collections SET parentCollectionID=2 WHERE key='FOLDERAA'");
  const cycle=(await inspect())[2];
  assert.equal(cycle.level,"error");assert.match(cycle.detail,/层级异常/);
  assert.equal(db.prepare("SELECT parentCollectionID FROM collections WHERE key='FOLDERAA'").get().parentCollectionID,2);
});

test("WebDAV 验证、按需下载、Zotero 容量、外链和文件冲突区分显示",async t=>{
  const {inspect,db,prefs,local}=setup(t);
  db.exec(`UPDATE itemAttachments SET syncState=1;
    INSERT INTO items VALUES(4,1,1),(5,1,1),(6,1,1);
    INSERT INTO itemAttachments VALUES(4,NULL,2,'application/pdf','private-path',0),
      (5,NULL,0,'application/pdf','storage:gone.pdf',0),(6,NULL,1,'text/html','storage:a.html',2);
    INSERT INTO deletedItems VALUES(5);`);
  prefs["sync.storage.downloadMode.personal"]="on-demand";
  const files=(await inspect())[3];
  assert.equal(files.level,"info");
  assert.match(files.detail,/托管附件 2（PDF 1）.*待上传 0.*待下载 1.*外链 PDF 1/);
  assert.match(files.action,/按需下载/);
  prefs["sync.storage.verified"]=false;
  assert.match((await inspect())[3].detail,/WebDAV 未验证/);
  prefs["sync.storage.protocol"]="zotero";
  local.storageRemainingForLibrary.set(1,0);
  assert.match((await inspect())[3].detail,/Zotero Storage.*存储空间预警/);
  db.exec("UPDATE itemAttachments SET syncState=5 WHERE itemID=3;UPDATE itemAttachments SET syncState=3 WHERE itemID=6");
  const error=(await inspect())[3];
  assert.equal(error.level,"error");assert.match(error.detail,/待上传 1 .*冲突 1/);
});

test("已排除文库、待恢复、跳过和冲突独立呈现，禁止将原始错误和配置写入报告",async t=>{
  const {inspect,env,runner,prefs,info}=setup(t);
  prefs["sync.librariesToSkip"]='["L1","G42"]';
  runner.getErrorsByLibrary=()=>[{message:"private server error"}];
  info.warning="private token";info.last.conflicts=1;info.last.skipped=2;
  env.IOUtils.exists=async()=>true;
  const rows=await inspect();
  assert.match(rows[0].detail,/已排除我的文库.*1 项异常/);
  assert.equal(rows[0].level,"error");assert.notEqual(rows[2].level,"ok");
  assert.match(rows[4].detail,/等待恢复.*跳过 2.*冲突 1/);
  assert.equal(rows[4].level,"warn");
  assert.doesNotMatch(JSON.stringify(rows),/private|token/i);
  runner.enabled=false;
  assert.match((await inspect())[0].detail,/账号未就绪/);
});

test("某个表不可用时其余诊断仍能完成，不能把失败说成已同步",async t=>{
  const {inspect,db}=setup(t);
  db.exec("DROP TABLE syncCache");
  const rows=await inspect();
  assert.deepEqual(rows.map(r=>r.level),["ok","ok","warn","ok","ok"]);
  assert.match(rows[2].detail,/未能读取/);
});

function cloud(){
  const nodes={FOLDERAA:["Private topic",false],FOLDERBB:["Private child","FOLDERAA"]};
  const calls=[];
  const api={
    async getVersions(type,uid,object,params){
      calls.push(["versions",type,uid,object,Object.keys(params).length]);
      return {libraryVersion:"99",versions:Object.fromEntries(Object.keys(nodes).map(k=>[k,13]))};
    },
    downloadObjects(type,uid,object,keys){
      calls.push(["objects",type,uid,object,keys.length]);
      return [Promise.resolve({keys,json:keys.map(key=>({key,version:13,
        data:{key,name:nodes[key][0],parentCollection:nodes[key][1]}}))})];
    }
  };
  return {nodes,calls,api};
}

test("官方云端只请求分类，核对相同名称与不同父级的两侧完整路径",async t=>{
  const {compare}=setup(t),{nodes,calls,api}=cloud();
  const match=await compare(api);
  assert.equal(match.length,1);assert.equal(match[0].level,"ok");
  assert.deepEqual(calls,[["versions","user",123456789,"collection",0],
    ["objects","user",123456789,"collection",2],["versions","user",123456789,"collection",0]]);
  nodes.FOLDERBB[1]=false;
  const moved=await compare(api);
  assert.equal(moved[1].label,"上级分类不同");
  assert.equal(moved[1].detail,"本机 · 我的文库 › Private topic › Private child");
  assert.equal(moved[1].action,"云端 · 我的文库 › Private child");
  nodes.FOLDERBB[1]="FOLDERAA";nodes.FOLDERAA[0]="New name";
  const renamed=await compare(api);
  assert.equal(renamed[1].label,"名称不同");
  assert.equal(renamed[2].label,"随祖先分类变化");
  assert.match(renamed[2].action,/New name › Private child/);
});

test("不合并同名异 key，分页读取 100 个以上的分类并限制报告至 30 行",async t=>{
  const {compare}=setup(t),{nodes,calls,api}=cloud();
  delete nodes.FOLDERBB;
  nodes.FOLDERCC=["Private child","FOLDERAA"];
  for(let i=0;i<124;i++)nodes["B"+String(i).padStart(7,"0")]=["New "+i,false];
  const rows=await compare(api);
  assert.deepEqual(calls.filter(c=>c[0]==="objects").map(c=>c[4]),[100,26]);
  assert.equal(rows.length,31);assert.match(rows[0].detail,/受影响 126 个.*仅本机 1 .*仅云端 125 .*展示前 30 个/);
  assert.equal(rows[1].label,"仅本机有");
  assert.equal(rows[2].label,"仅云端有");
});

test("官网响应不完整、并发变更、网络错误、身份切换或父子循环时不误判差异、不暴露异常内容",async t=>{
  const {compare,env}=setup(t);
  async function failed(api){
    const rows=await compare(api);assert.equal(rows.length,1);
    assert.equal(rows[0].level,"error");
    assert.doesNotMatch(JSON.stringify(rows),/Private|secret|仅本机|仅云端/);
  }
  const {nodes,api}=cloud();
  await failed({...api,downloadObjects:()=>[Promise.resolve({json:[]})]});
  await failed({...api,downloadObjects:()=>[Promise.resolve({error:Error("secret")})]});
  await failed({...api,downloadObjects:()=>[Promise.reject(Error("secret"))]});
  let count=0;
  await failed({...api,getVersions:async(...args)=>{
    if(++count===2)nodes.FOLDERCC=["Added",false];
    return api.getVersions(...args);
  }});
  nodes.FOLDERAA[1]="FOLDERBB";
  await failed(api);
  nodes.FOLDERAA[1]=false;
  await failed({...api,getVersions:async(...args)=>{
    env.Zotero.Users.getCurrentUserID=()=>9876;
    return api.getVersions(...args);
  }});
});
