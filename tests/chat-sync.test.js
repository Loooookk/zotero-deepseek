/* 两台隔离设备、空白 WebDAV 服务和内存文件系统。测试过程不接触本机账户或网络。 */
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {readFileSync}=require("node:fs");
const {join,posix}=require("node:path");
const {runInNewContext}=require("node:vm");
const {createHash}=require("node:crypto");
const script=readFileSync(join(__dirname,"../content/chat-sync.js"),"utf8");
const copy=x=>JSON.parse(JSON.stringify(x));
const hash=text=>createHash("sha256").update(text).digest("hex");
const key="ABCD1234";
const question=(content="问题")=>({role:"user",content});
const answer=(content="答案")=>({role:"assistant",content});
const make=(reply="答案")=>({version:1,messages:[question(),answer(reply)],branches:[],favorites:[],active:0});
const counts=(u=0,d=0,c=0,s=0)=>({uploaded:u,downloaded:d,conflicts:c,skipped:s});

function device(server=new Map(),lib=1,account="57"){
  const files=new Map(),dir="/data/zotero-deepseek/chats",path=dir+"/"+lib+"-"+key+".json";
  const sessions=new Map(),plugin={chats:{directory:dir,sessions}};
  const owner={lib,account,passwords:0,seen:[],calls:[]};
  const prefs={enabled:true,protocol:"webdav",scheme:"https",verified:true,username:"demo",url:"dav.invalid/files/"};
  const win={TextEncoder,btoa:v=>Buffer.from(v,"binary").toString("base64"),Ci:{},Cc:{
    "@mozilla.org/security/hash;1":{createInstance:()=>({init(){this.hash=createHash("sha256");},update(buf){this.hash.update(buf);},finish(){return this.hash.digest("latin1");}})}
  }};
  const entries=new Map([[key,{key,libraryID:lib,isRegularItem:()=>false,isPDFAttachment:()=>true}]]);
  class FakeXML {
    parseFromString(xml){
      const rows=Array.from(xml.matchAll(/<href>(.*?)<\/href>/g),m=>({getElementsByTagNameNS(){return [{textContent:m[1]}];}}));
      return {documentElement:{localName:"multistatus"},getElementsByTagNameNS:()=>rows};
    }
  }
  class FakeRequest {
    constructor(opts){assert.equal(opts.mozAnon,true);this.headers={};this.channel={QueryInterface:()=>this.channel};}
    open(method,url){this.method=method;this.url=url;}
    overrideMimeType(){}
    setRequestHeader(k,v){this.headers[k]=v;}
    abort(){this.onabort();}
    send(body){
      owner.calls.push(this);
      if(owner.server)return owner.server(this,body);
      this.status=207;this.responseText="<multistatus></multistatus>";this.onload();
    }
  }
  const env={
    URL,DOMParser:FakeXML,XMLHttpRequest:FakeRequest,DeepSeekReading:{position:x=>x},
    PathUtils:{join:posix.join,filename:posix.basename},
    IOUtils:{exists:async p=>files.has(p)||p===dir,getChildren:async()=>[...files.keys()].filter(k=>k.startsWith(dir+"/")),
      readJSON:async p=>copy(files.get(p)),writeJSON:async(p,data)=>files.set(p,copy(data)),makeDirectory:async()=>{}},
    DSLibrarySync:class{async run(dav){owner.seen.push("library");await dav.list();return counts();}},
    DSTrackerSync:class{async run(dav){owner.seen.push("tracker");await dav.list();return counts();}},
    Zotero:{
      Users:{getCurrentUserID:()=>owner.account},Prefs:{get:k=>prefs[k.split(".").pop()]},
      Sync:{Runner:{enabled:true},Storage:{Mode:{WebDAV:class{async getPassword(){owner.passwords++;return owner.password?await owner.password():"mock-not-a-real-password";}}}}},
      DataDirectory:{dir:"/data"},Items:{getByLibraryAndKey:(lib,k)=>entries.get(k)},getMainWindow:()=>win,
      Libraries:{userLibraryID:lib,get:()=>({waitForDataLoad:async()=>{}})}
    }
  };
  runInNewContext(script,env);
  const sync=new env.DSChatSync(plugin);
  const dav={lib,account,stateKey:hash(account),hash:async text=>hash(text),list:async()=>[...server.keys()],
    get:async name=>server.get(name),put:async(name,text)=>{assert.equal(server.has(name),false);server.set(name,text);return true;}};
  return {files,owner,prefs,entries,env,path,sessions,sync,dav,
    get:()=>copy(files.get(path)),save:x=>files.set(path,copy(x)),
    step:async()=>copy(await sync.syncChats(dav))};
}

test("同一账户的两台设备映射附件 key，只发送个人问答和引用，重启后没有回传循环",async()=>{
  const server=new Map(),a=device(server,1),b=device(server,9);
  const x=make();x.messages[1].citations=[{id:"P1.1",key:"1-"+key,text:"已引用片段",stamp:23,path:"私人路径"}];
  Object.assign(x.messages[1],{modelKey:hash("模型"),modelLabel:"GPT",generatedAt:1798423282413});
  x.messages[1].usage={requests:1,total:4,profileID:"私人模板",apiKey:"私人密钥"};
  x.messages[0].selection={key:"1-"+key,stamp:23,text:"已选句子",position:{pageIndex:0}};
  x.draft="未发送草稿";x.password="私人密码";
  a.save(x);
  a.files.set(a.path.replace("1-","2-"),make("群组文献"));
  assert.deepEqual(await a.step(),counts(1));
  assert.equal(server.size,1);
  assert.doesNotMatch([...server.values()][0],/私人|草稿|群组文献/);
  assert.deepEqual(await b.step(),counts(0,1));
  assert.equal(b.get().messages[1].citations[0].key,"9-"+key);
  assert.equal(b.get().messages[1].modelKey,hash("模型"));
  assert.equal(b.get().messages[1].generatedAt,1798423282413);
  assert.equal(b.get().messages[1].modelLabel,"GPT");
  assert.equal(b.get().messages[0].selection.key,"9-"+key);
  assert.deepEqual(await b.step(),counts());
  const y=b.get();y.messages.push(question("再问"),answer("追答"));b.save(y);
  assert.deepEqual(await b.step(),counts(1));
  assert.deepEqual(await a.step(),counts(0,1));
  assert.equal(a.get().messages.at(-1).content,"追答");
  assert.equal(a.get().draft,"未发送草稿");
  assert.deepEqual(await a.step(),counts());
  assert.deepEqual(await b.step(),counts());
  assert.equal(server.size,2);
});

test("两端同时续写、收藏及同名分支改写，原有分支编号不变，合并幂等",async()=>{
  const server=new Map(),a=device(server),b=device(server,4);
  a.save(make());await a.step();await b.step();
  for(const [device,s] of [[a,"甲"],[b,"乙"]]){
    const x=device.get();
    const ask=question("追问"),response={...answer(s),favoriteID:2};
    x.messages.push(ask,response);
    x.favorites=[{id:2,topic:"收藏"+s,question:ask,answer:response}];
    x.branches=[{id:1,title:"深入",messages:[question(),answer("分支"+s)]}];
    x.active=1;device.save(x);
  }
  await a.step();
  assert.deepEqual(await b.step(),counts(1,1,1));
  assert.deepEqual(await a.step(),counts(0,1,1));
  for(const [device,s] of [[a,"甲"],[b,"乙"]]){
    const chat=device.get();
    assert.equal(chat.active,1);
    assert.equal(chat.messages.at(-1).content,s);
    assert.equal(chat.branches[0].messages.at(-1).content,"分支"+s);
    assert.equal(chat.branches.length,3);
    assert.equal(chat.favorites.length,2);
    const imported=chat.branches.find(x=>x.title==="同步分支").messages.at(-1);
    assert.notEqual(imported.content,s);
    assert.equal(imported.favoriteID,chat.favorites.find(x=>x.answer.content===imported.content).id);
    assert.deepEqual(await device.step(),counts());
  }
  a.files.delete(a.path);assert.deepEqual(await a.step(),counts());
  assert.equal(a.files.has(a.path),false);
  assert.equal(server.size,3);
});

test("已打开会话支持就地刷新，在途会话、未知附件、无效 SHA 或跨账户快照不覆盖",async()=>{
  const server=new Map(),a=device(server),b=device(server,4),other=device(server,8,"19");
  a.save(make());await a.step();
  const s={request:{},writing:Promise.resolve(),notify(){this.painted=true;},nextID:1};
  b.sessions.set("4-"+key,s);
  assert.deepEqual(await b.step(),counts(0,0,0,1));
  s.request=null;
  assert.deepEqual(await b.step(),counts(0,1));
  assert.equal(s.painted,true);
  assert.equal(s.threads[0].messages[0].content,"问题");
  assert.deepEqual(await other.step(),counts(0,0,0,1));
  assert.equal(other.files.has(other.path),false);
  server.set(key+"."+hash("not-same")+".json","{}");
  assert.deepEqual(await b.step(),counts(0,0,0,1));
  assert.equal(b.get().messages.at(-1).content,"答案");
  b.entries.delete(key);
  assert.deepEqual(await b.step(),counts(0,0,0,1));
});

test("仅检查配置无需访问密码，账户、WebDAV 服务器或用户名变更后旧授权立即失效",async()=>{
  const {owner,prefs,sync}=device();
  const info=sync.info();
  assert.equal(info.host,"dav.invalid");
  assert.equal(info.account,"57");
  assert.match(info.scope,/^[0-9a-f]{64}$/);
  assert.equal(owner.passwords,0);
  prefs.scheme="http";assert.equal(sync.info().available,false);
  prefs.scheme="https";prefs.verified=false;assert.equal(sync.info().available,false);
  prefs.verified=true;prefs.url="alice:password@dav.invalid/files";assert.equal(sync.info().available,false);
  prefs.url="dav.invalid/files/";prefs.username="changed";await assert.rejects(sync.run(info.scope),/变更/);
  prefs.username="demo";prefs.url="dav.invalid/other/";await assert.rejects(sync.run(info.scope),/变更/);
  prefs.url="dav.invalid/files/";owner.account="58";await assert.rejects(sync.run(info.scope),/变更/);
  owner.account=null;assert.equal(sync.info().available,false);
  assert.equal(owner.passwords,0);
  assert.equal(owner.calls.length,0);
});

test("WebDAV 私有子目录、禁止重定向、无 URL 凭据、不可覆盖写、错误隔离与并发复用",async()=>{
  const {sync,owner,save,files}=device();
  save(make());
  let created=false,remoteText;
  owner.server=(xhr,body)=>{
    xhr.responseText="";
    if(xhr.url.includes("zds-library-"))xhr.status=302;
    else if(xhr.url.includes("zds-tracker-")){
      xhr.status=207;xhr.responseText="<multistatus/>";
    }else if(xhr.method==="PROPFIND"){
      xhr.status=created?207:404;
      xhr.responseText="<multistatus><href>https://external.invalid/abc.json</href><href>/other/wrong.json</href></multistatus>";
    }else if(xhr.method==="MKCOL"){
      xhr.status=201;created=true;
    }else if(xhr.method==="PUT"){
      xhr.status=201;
      assert.match(body,/答案/);
      remoteText=body;
    }else if(xhr.method==="GET"){
      xhr.status=200;xhr.responseText=remoteText;
    }else throw new Error("unexpected");
    xhr.onload();
  };
  const scope=sync.info().scope;
  const [r,second]=await Promise.all([sync.run(scope),sync.run(scope)]);
  assert.equal(r,second);
  assert.equal(owner.passwords,1);
  assert.equal(r.uploaded,1);
  assert.equal(r.skipped,1);
  assert.match(r.errors[0],/重定向/);
  assert.deepEqual(owner.seen,["library","tracker"]);
  assert.deepEqual(owner.calls.map(x=>x.method),["PROPFIND","MKCOL","PROPFIND","PUT","GET","PROPFIND","PROPFIND"]);
  for(const xhr of owner.calls){
    assert.match(xhr.url,/^https:\/\/dav\.invalid\/files\/zds-(chat|library|tracker)-v1-u57\//);
    assert.equal(xhr.channel.redirectionLimit,0);
    assert.match(xhr.headers.Authorization,/^Basic /);
    if(xhr.method==="PUT")assert.equal(xhr.headers["If-None-Match"],"*");
  }
  assert.doesNotMatch(JSON.stringify([r,[...files]]),/mock-not|Authorization|demo|dav\.invalid/);
});

test("在途 WebDAV 请求和密码服务挂起时均可主动退出",async()=>{
  for(const blocked of ["credential","xhr"]){
    const {owner,sync}=device();
    let entered;
    const started=new Promise(resolve=>{entered=resolve;});
    if(blocked==="credential")owner.password=()=>{entered();return new Promise(()=>{});};
    else owner.server=()=>{entered();};
    const run=sync.run(sync.info().scope);
    await started;
    const rejected=assert.rejects(run,/已停止/);
    await sync.shutdown();
    await rejected;
    assert.equal(sync.requests.size,0);
    assert.equal(owner.calls.length,blocked==="credential"?0:1);
  }
});

test("主条目无 PDF 也可同步，读取期间用户继续编辑则延后接收，不覆盖新消息",async()=>{
  const server=new Map(),a=device(server),b=device(server,4);
  for(const dev of [a,b]){
    dev.entries.set(key,{key,libraryID:dev.owner.lib,isRegularItem:()=>true,isPDFAttachment:()=>false});
  }
  a.save(make("远端"));await a.step();
  b.save(make("本地"));
  const get=b.dav.get;
  b.dav.get=async name=>{b.save(make("处理中更新"));return get(name);};
  assert.deepEqual(await b.step(),counts(0,0,0,1));
  assert.equal(b.get().messages[1].content,"处理中更新");
  b.dav.get=get;
  assert.deepEqual(await b.step(),counts(1,1,1));
  assert.equal(b.get().messages[1].content,"处理中更新");
  assert.equal(b.get().branches[0].messages[1].content,"远端");
});

test("用户解除 Zotero 关联但旧用户编号仍在时拒绝同步，PUT 假成功不记录已发送",async()=>{
  const {owner,sync,save,env}=device();
  const scope=sync.info().scope;
  env.Zotero.Sync.Runner.enabled=false;
  assert.equal(sync.info().available,false);
  await assert.rejects(sync.run(scope),/登录个人账户/);
  assert.equal(owner.passwords,0);
  env.Zotero.Sync.Runner.enabled=true;
  save(make());
  owner.server=xhr=>{
    xhr.status=xhr.method==="PROPFIND"?207:xhr.method==="PUT"?201:200;
    xhr.responseText=xhr.method==="PROPFIND"?"<multistatus/>":"{}";
    xhr.onload();
  };
  for(let i=0;i<2;i++){
    const result=await sync.run(scope);
    assert.equal(result.uploaded,0);
    assert.equal(result.skipped,1);
  }
  assert.equal(owner.calls.filter(r=>r.method==="PUT").length,2);
  assert.ok(owner.calls.every(r=>!r.url.includes("/zotero/")));
});
