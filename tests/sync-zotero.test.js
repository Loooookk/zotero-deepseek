/* 两台模拟设备共享隔离的内存文库，不联网，不导入用户数据。 */
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {readFileSync}=require("node:fs");
const {join,posix}=require("node:path");
const {runInNewContext}=require("node:vm");
const {createHash}=require("node:crypto");
const hash=s=>createHash("sha256").update(s).digest("hex");
const script=readFileSync(join(__dirname,"../content/sync-zotero.js"),"utf8");
const A="a".repeat(32),B="b".repeat(32);
const filename=s=>"ABCDEF12."+hash(s)+".json";
function fake(){
  const files=new Map(),dirs=new Set(),items=new Map(),events=[];
  const io={
    stat:async p=>({size:Buffer.byteLength(files.get(p)),type:"regular"}),
    writeUTF8:async(p,str,{tmpPath,flush})=>{
      assert.ok(tmpPath&&flush);events.push("write");files.set(p,str);
    },
    readUTF8:async p=>files.get(p),
    makeDirectory:async p=>dirs.add(p),
    getChildren:async p=>[...files.keys()].filter(f=>posix.dirname(f)===p),
    exists:async p=>files.has(p)||dirs.has(p),
    remove:async p=>files.delete(p)
  };
  const lib=9,local={SYNC_STATE_TO_UPLOAD:0,SYNC_STATE_TO_DOWNLOAD:1,SYNC_STATE_IN_SYNC:2,
      SYNC_STATE_FORCE_UPLOAD:3,SYNC_STATE_FORCE_DOWNLOAD:4,SYNC_STATE_IN_CONFLICT:5,
      getModeForLibrary:()=>"zfs"};
  const runner={enabled:true,downloadFile:async item=>{
    events.push("download");files.set(item.getFilePath(),item.cloud);item.attachmentSyncState=2;
  }};
  const zotero={
    DataDirectory:{dir:"/home"},Users:{getCurrentUserID:()=>57},Libraries:{userLibraryID:lib},
    Sync:{Storage:{Local:local},Runner:runner},Prefs:{get:k=>k==="sync.storage.enabled"},
    getMainWindow:()=>({TextEncoder}),
    File:{pathToFile:p=>({path:p,isSymlink:()=>false})},
    Search:class{
      addCondition(){}
      async search(){assert.equal(this.libraryID,lib);return [...items.keys()];}
    },
    Items:{getAsync:async id=>items.get(id)},
    Attachments:{
      LINK_MODE_IMPORTED_FILE:0,getStorageDirectory:item=>zotero.File.pathToFile("/storage/"+item.key),
      async importFromFile({libraryID,title,file,contentType}){
        events.push("import");
        assert.equal(libraryID,lib);assert.equal(contentType,"application/octet-stream");
        const id=items.size+1,key="ZOTERO0"+id;
        const item={libraryID,key,attachmentFilename:posix.basename(file),title,
          attachmentLinkMode:0,attachmentSyncState:0,isAttachment:()=>true,
          getField(k){return this[k];},
          getFilePath(){return "/storage/"+this.key+"/"+this.attachmentFilename;},
          async saveTx(){assert.equal(this.attachmentSyncState,"to_upload");this.attachmentSyncState=0;events.push("save");}};
        files.set(item.getFilePath(),files.get(file));items.set(id,item);
        return item;
      }
    }
  };
  const context={DSChatSync:{hash},Zotero:zotero,PathUtils:{join:posix.join,filename:posix.basename},IOUtils:io};
  runInNewContext(script,context);
  const store=(device=A,check=()=>{},parts)=>new context.DSZoteroStore({account:"57",lib,device,parts},check);
  return {store,zotero,items,files,events,runner,local,io};
}
async function upload(store,text){
  const a=store();await a.prepare();
  await a.put("chat",filename(text),text);await a.commit();
}
test("只读检查和空同步不建附件或暂存目录，拒绝写入",async()=>{
  const {store,items,events}=fake(),p=store();
  const info=await p.prepare(true);
  assert.equal(info.devices,0);
  await assert.rejects(p.put("chat",filename("x"),"x"));
  await assert.rejects(p.commit());
  const s=store();await s.prepare();await s.commit();
  assert.deepEqual(events,[]);assert.equal(items.size,0);
});
test("两台设备各一个托管附件，单篇、文库、研究与提示词隔离，更新不覆盖其他设备",async()=>{
  const {store,items,files,events}=fake();
  const a=store();await a.prepare();
  for(const kind of ["chat","tracker","library","prompts"]){
    const name=filename(kind);
    assert.equal(await a.put(kind,name,kind),true);
    assert.equal(await a.put(kind,name,kind),false);
  }
  await a.commit();
  const item=items.get(1),original=files.get(item.getFilePath());
  item.attachmentSyncState=2;
  const b=store(B);await b.prepare();
  assert.deepEqual([...(await b.list("chat"))],[filename("chat")]);
  assert.equal(await b.get("tracker",filename("tracker")),"tracker");
  await b.put("chat",filename("other"),"other");await b.commit();
  assert.equal(items.size,2);assert.equal(files.get(item.getFilePath()),original);
  const second=files.get(items.get(2).getFilePath());
  await upload(store,"later");
  assert.equal(items.size,2);assert.equal(files.get(items.get(2).getFilePath()),second);
  assert.ok(events.includes("save"));
  const c=store(B);await c.prepare(true);
  assert.equal((await c.list("chat")).length,3);
  assert.equal(await c.get("chat",filename("later")),"later");
});
test("暂存先于检查点，导入中断后自动恢复，不重复建附件",async()=>{
  const {store,zotero,files,items}=fake();
  const a=store();await a.prepare();
  await a.put("library",filename("档案"),"档案");
  assert.ok([...files.keys()].some(f=>f.endsWith(".pending")));
  const fn=zotero.Attachments.importFromFile;
  zotero.Attachments.importFromFile=async()=>{throw Error("private path");};
  await assert.rejects(a.commit(),e=>!!e.publicMessage&&!String(e).includes("private path"));
  zotero.Attachments.importFromFile=fn;
  const r=store();assert.equal((await r.prepare()).pending,1);
  assert.equal(await r.get("library",filename("档案")),"档案");
  await r.commit();
  assert.equal(items.size,1);assert.equal([...files.keys()].some(f=>f.endsWith(".pending")),false);
  const b=store(B);await b.prepare();assert.equal(await b.get("library",filename("档案")),"档案");
});
test("按需下载只针对专用托管附件，诊断无下载，未上传的附件不会被覆盖",async()=>{
  const {store,items,files,events}=fake();await upload(store,"test");
  const item=items.get(1);
  items.set(2,{...item,attachmentFilename:"paper.pdf"});
  items.set(3,{...item,libraryID:55});items.set(4,{...item,attachmentLinkMode:2});
  item.cloud=files.get(item.getFilePath());files.delete(item.getFilePath());
  await assert.rejects(store(B).prepare(),/下载/);
  item.attachmentSyncState=1;
  await assert.rejects(store(B).prepare(true),/下载/);
  assert.equal(events.includes("download"),false);
  const b=store(B);await b.prepare();assert.equal(events.filter(x=>x==="download").length,1);
  assert.equal(await b.get("chat",filename("test")),"test");
});
test("损坏、重名、改动、原生冲突或错账号均停止，原附件保留",async()=>{
  const {store,items,files,zotero,local,runner}=fake();await upload(store,"v");
  const item=items.get(1),path=item.getFilePath(),raw=files.get(path);
  item.attachmentSyncState=5;
  await assert.rejects(store(B).prepare(),/冲突/);
  item.attachmentSyncState=2;
  items.set(2,{...item});await assert.rejects(store(B).prepare(),/多份/);items.delete(2);
  files.set(path,raw.replace('"v"','"z"'));
  await assert.rejects(store(B).prepare(),/校验/);
  files.set(path,raw.replace('"57"','"38"'));
  await assert.rejects(store(B).prepare(),/校验/);
  files.set(path,raw);
  const a=store();await a.prepare();
  await a.put("chat",filename("new"),"new");
  files.set(path,raw+" ");
  await assert.rejects(a.commit(),/变动/);assert.equal(files.get(path),raw+" ");
  item.deleted=true;await assert.rejects(store().prepare(),/回收站/);
  runner.syncInProgress=true;await assert.rejects(store().prepare(),/正在同步/);
  runner.syncInProgress=false;local.getModeForLibrary=()=>"webdav";
  await assert.rejects(store().prepare(),/个人账号/);
  local.getModeForLibrary=()=>"zfs";zotero.Users.getCurrentUserID=()=>58;
  await assert.rejects(store().prepare(),/个人账号/);
});
test("摘要不匹配、路径穿越和中途关闭均不能写入快照",async()=>{
  const {store,items}=fake();let closed=false;
  const a=store(A,()=>{if(closed)throw Error("closed");});await a.prepare();
  await assert.rejects(a.put("chat",filename("x"),"y"),/校验/);
  await assert.rejects(a.put("chat","../a.json","x"),/校验/);
  await a.put("chat",filename("x"),"x");closed=true;
  await assert.rejects(a.commit());assert.equal(items.size,0);
});
test("中断后取消某类同步时，仍保留其本机暂存但不会上传",async()=>{
  const {store,files,items}=fake();
  const a=store();await a.prepare();
  await a.put("chat",filename("private"),"private");
  const b=store(A,undefined,{library:true});await b.prepare();
  await b.put("library",filename("project"),"project");
  await b.commit();
  const raw=files.get(items.get(1).getFilePath());
  assert.ok(!raw.includes("private")&&raw.includes("project"));
  assert.equal([...files.keys()].filter(k=>k.endsWith(".pending")).length,1);
  const c=store();await c.prepare();await c.commit();
  assert.ok(files.get(items.get(1).getFilePath()).includes("private"));
});
