/* 同一 Zotero 账户及已授权目标才可同步。授权与调度由插件入口控制。
 * 服务端只写不可覆盖的快照。会话在设备上合并，设备本地状态与密码均不上传。 */
var DSChatSync = (function(){
  const LIMIT=32*1024*1024, filename=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,209}$/;
  const win=()=>Zotero.getMainWindow();
  const pref=key=>Zotero.Prefs.get("sync.storage."+key);
  const utf8=text=>new (win().TextEncoder)().encode(text);
  const join=(...parts)=>PathUtils.join(...parts);
  const clone=v=>JSON.parse(JSON.stringify(v));
  class SyncIssue extends Error {}
  const requireValue=(value,message="同步文件不符合格式要求。")=>{if(!value)throw new SyncIssue(message);};
  function sha(text){
    const w=win(),hash=w.Cc["@mozilla.org/security/hash;1"].createInstance(w.Ci.nsICryptoHash);
    hash.init(hash.SHA256);
    const data=utf8(text);
    hash.update(data,data.length);
    return Array.from(hash.finish(false),c=>c.charCodeAt(0).toString(16).padStart(2,"0")).join("");
  }
  function settings(owner){
    const opts=owner.options?.()||{};
    const mode=opts.mode||"follow",parts=opts.parts||{chat:true,library:true,tracker:true,prompts:false};
    requireValue(mode!=="off","仅本机保存。可在「本机备份」中创建快照或导出 ZIP。");
    requireValue(["dav","follow","folder","zotero"].includes(mode),"请选择同步方式。");
    const account=String(Zotero.Users.getCurrentUserID()||"");
    // 账户取消关联后可能仍有旧 userID。这里只查看原生同步的登录状态，不读取 API 密钥。
    const signedIn=Zotero.Sync?.Runner?.enabled??Zotero.Sync?.Data?.Local?.hasCachedCredentials;
    requireValue(/^[1-9]\d*$/.test(account)&&signedIn===true,"请先在 Zotero 登录个人账户并完成一次同步。");
    const lib=Zotero.Libraries.userLibraryID;
    const finish=(host,stateKey,other={})=>{
      const scope=parts.chat&&parts.library&&parts.tracker&&!parts.prompts&&mode==="follow"?stateKey:
        sha(JSON.stringify([stateKey,mode,!!parts.chat,!!parts.library,!!parts.tracker,!!parts.prompts]));
      return {mode,account,lib,scope,stateKey,host,parts,...other};
    };
    if(mode==="folder"){
      requireValue(opts.folder,"请选择共享文件夹。");
      return finish("同步文件夹",sha(JSON.stringify([account,"folder",opts.folder])),{folder:opts.folder});
    }
    if(mode==="zotero"){
      requireValue(pref("enabled")&&pref("protocol")==="zotero","请先在 Zotero 设置中为个人文库启用 Zotero 官方文件同步。");
      requireValue(/^[a-f0-9]{32}$/.test(opts.device),"请重新保存官方存储设置。");
      let skipped;
      try{skipped=JSON.parse(Zotero.Prefs.get("sync.librariesToSkip")||"[]");}catch{}
      requireValue(Array.isArray(skipped)&&!skipped.includes("L"+lib),"请在 Zotero 同步设置中勾选我的文库。");
      return finish("Zotero Storage",sha(JSON.stringify([account,"zotero",opts.device])),{device:opts.device});
    }
    if(mode==="dav"){
      const base=DSSyncTargets.base(opts.url),username=opts.username;
      requireValue(typeof username==="string"&&username&&!/[:\r\n]/.test(username)&&opts.encrypted,"请保存独立 WebDAV 账号及密码。");
      return finish(new URL(base).host,sha(JSON.stringify([account,base,username])),{base,username,encrypted:opts.encrypted});
    }
    requireValue(pref("enabled")&&pref("protocol")==="webdav","请在 Zotero 的个人文库同步设置中启用 WebDAV。");
    requireValue(pref("scheme")==="https","为保护聊天内容，仅支持 HTTPS WebDAV。");
    const address=String(pref("url")||"").trim();
    requireValue(address&&!/[\\?#\s]/.test(address)&&!address.includes("://")&&!address.split("/")[0].includes("@"),"请检查 Zotero WebDAV 地址。");
    // 与 Zotero 自动创建的 zotero/ 同级。不要把子目录放入原生附件清理器的扫描范围。
    const base=new URL("https://"+address.replace(/\/+$/,"")+"/");
    requireValue(base.hostname&&base.protocol==="https:"&&!base.username&&!base.password,"请检查 Zotero WebDAV 地址。");
    requireValue(pref("verified"),"请先在 Zotero 中验证 WebDAV 服务器。");
    const username=pref("username");
    requireValue(typeof username==="string"&&username&&!/[:\r\n]/.test(username)&&Zotero.Sync?.Storage?.Mode?.WebDAV,
      "请在 Zotero 中检查已保存的 WebDAV 账户。");
    const scope=sha(JSON.stringify([account,base.href,username]));
    return finish(base.host,scope,{username,base:base.href});
  }
  async function authorization(cfg){
    let password;
    try{
      if(cfg.mode==="dav")password=DSSyncTargets.password(cfg);
      else password=await new Zotero.Sync.Storage.Mode.WebDAV({}).getPassword();
    }catch{}
    requireValue(typeof password==="string"&&password.length>0&&password.length<16384,
      cfg.mode==="dav"?"请重新填写独立 WebDAV 密码。":"无法使用 Zotero 已保存的 WebDAV 登录信息。请在 Zotero 中重新验证服务器。");
    return "Basic "+win().btoa(String.fromCharCode(...utf8(cfg.username+":"+password)));
  }
  function listNames(xml,base){
    requireValue(!/<!DOCTYPE|<!ENTITY/i.test(xml));
    const doc=new DOMParser().parseFromString(xml,"application/xml");
    requireValue(doc.documentElement?.localName==="multistatus","WebDAV 返回的目录格式异常。");
    const result=new Set();
    const folder=new URL(base);
    for(const row of doc.getElementsByTagNameNS("*","response")){
      const href=row.getElementsByTagNameNS("*","href")[0]?.textContent?.trim();
      if(!href)continue;
      // href 只能用来识别本目录的文件名，不跟随远端返回的地址。
      const parsed=new URL(href,folder);
      if(parsed.username||parsed.password||parsed.origin!==folder.origin||parsed.search||parsed.hash)continue;
      const path=decodeURIComponent(parsed.pathname);
      const root=decodeURIComponent(folder.pathname);
      if(!path.startsWith(root))continue;
      const name=path.slice(root.length);
      if(filename.test(name))result.add(name);
    }
    return [...result].sort();
  }
  function client(owner,cfg,auth,kind){
    const base=cfg.base+"zds-"+kind+"-v1-u"+cfg.account+"/";
    const check=()=>requireValue(!owner.closed&&settings(owner).scope===cfg.scope,"同步已停止或账户设置已变化。");
    const send=(method,name="",body="",root=false)=>new Promise((resolve,reject)=>{
      check();
      requireValue(!name||filename.test(name));
      const xhr=new XMLHttpRequest({mozAnon:true});
      const fail=msg=>{owner.requests.delete(xhr);reject(new SyncIssue(msg));};
      try{
        if("mozBackgroundRequest" in xhr)xhr.mozBackgroundRequest=true;
        xhr.open(method,root?cfg.base:base+name,true);
        xhr.timeout=35000;
        xhr.channel.QueryInterface(win().Ci.nsIHttpChannel).redirectionLimit=0;
        xhr.overrideMimeType("text/plain; charset=UTF-8");
        xhr.setRequestHeader("Authorization",auth);
        xhr.setRequestHeader("Cache-Control","no-store, no-cache");
        const flags=win().Ci.nsIRequest;
        if(flags)xhr.channel.loadFlags|=flags.LOAD_BYPASS_CACHE|flags.INHIBIT_CACHING|flags.LOAD_ANONYMOUS;
        if(method==="PROPFIND"){
          xhr.setRequestHeader("Depth",root?"0":"1");
          xhr.setRequestHeader("Content-Type","application/xml; charset=utf-8");
        }else if(method==="PUT"){
          requireValue(typeof body==="string"&&utf8(body).length<=LIMIT);
          xhr.setRequestHeader("If-None-Match","*");
          xhr.setRequestHeader("Content-Type","application/json; charset=utf-8");
        }
        xhr.onload=()=>{
          owner.requests.delete(xhr);
          try{check();}catch{return fail("同步已停止或账户设置已变化。");}
          if(xhr.status===401||xhr.status===403)return fail("WebDAV 拒绝访问，请检查已保存的账户和读写权限。");
          if(xhr.status>=300&&xhr.status<400)return fail("已停止 WebDAV 重定向，请使用最终 HTTPS 地址。");
          if(xhr.responseText.length>LIMIT)return fail("同步文件过大。");
          resolve({status:xhr.status,text:xhr.responseText});
        };
        xhr.onprogress=e=>{if(e.loaded>LIMIT)xhr.abort();};
        xhr.onerror=()=>fail("WebDAV 连接失败，请检查网络、HTTPS 证书与服务器地址。");
        xhr.onabort=()=>fail("同步已取消或文件过大。");
        xhr.ontimeout=()=>fail("WebDAV 请求超时。");
        owner.requests.add(xhr);
        xhr.send(body||null);
      }catch{fail("无法建立安全的 WebDAV 请求。");}
    });
    return {
      lib:cfg.lib,account:cfg.account,stateKey:cfg.stateKey,hash:async text=>sha(text),check,
      async probe(){
        const response=await send("PROPFIND","","<propfind xmlns='DAV:'><prop><resourcetype/></prop></propfind>");
        if(response.status===404){
          const root=await send("PROPFIND","","<propfind xmlns='DAV:'><prop><resourcetype/></prop></propfind>",true);
          requireValue(root.status===207,"找不到 WebDAV 根目录，请核对地址和权限。");
          listNames(root.text,cfg.base);
          return false;
        }
        requireValue(response.status===207,"无法列出 WebDAV 目录，请检查访问权限。");
        listNames(response.text,base);
        return true;
      },
      async list(){
        const list=()=>send("PROPFIND","","<propfind xmlns='DAV:'><prop><resourcetype/></prop></propfind>");
        let response=await list();
        if(response.status===404){
          const created=await send("MKCOL");
          requireValue([201,405].includes(created.status),"无法创建插件专用 WebDAV 目录。");
          response=await list();
        }
        requireValue(response.status===207,"无法读取 WebDAV 目录，请检查服务器和权限。");
        return listNames(response.text,base);
      },
      async get(name){
        requireValue(filename.test(name));
        const result=await send("GET",name);
        requireValue(result.status===200,"未能读取 WebDAV 文件。");
        return result.text;
      },
      async put(name,text){
        requireValue(filename.test(name));
        const result=await send("PUT",name,text);
        requireValue([200,201,204,412].includes(result.status),"未能写入 WebDAV 文件。");
        // 部分服务会对未实际保存的 PUT 返回成功。逐文件回读一致后才允许上层更新检查点。
        requireValue(await this.get(name)===text,"WebDAV 回读校验未通过，已保留本机数据。");
        return result.status!==412;
      }
    };
  }

  // 明确列举可同步字段，不携带偏好、连接信息、工作草稿、本地路径或 PDF 文件。
  function chatData(chat,key,lib){
    const ids=new Set([0]);
    const stable=lib?lib+"-"+key:key;
    function claim(id){
      requireValue(Number.isSafeInteger(id)&&id>0&&id<Number.MAX_SAFE_INTEGER-100000&&!ids.has(id));
      ids.add(id);return id;
    }
    const name=v=>{requireValue(typeof v==="string"&&v.length>0&&v.length<=250);return v;};
    const sameKey=v=>typeof v==="string"&&(v===key||v.replace(/^\d+-/,"")===key);
    function message(m){
      requireValue(m&&["assistant","user"].includes(m.role)&&typeof m.content==="string");
      const clean={role:m.role,content:m.content};
      for(const field of ["modelLabel","sourceLabel"])if(typeof m[field]==="string")clean[field]=m[field];
      if(m.role==="assistant"){
        if(m.visual && typeof DSVisualRecord!=="undefined"){
          const record=DSVisualRecord.clean(m.visual);
          if(record && record.pages.every(p=>sameKey(p.key)))clean.visual=record;
        }
        if(typeof m.modelKey==="string"&&/^[a-f0-9]{64}$/.test(m.modelKey))clean.modelKey=m.modelKey;
        if(Number.isSafeInteger(m.generatedAt)&&m.generatedAt>0&&m.generatedAt<8640000000000000)clean.generatedAt=m.generatedAt;
      }
      if(m.partial===true)clean.partial=true;
      if(Number.isSafeInteger(m.citationVersion))clean.citationVersion=m.citationVersion;
      if(Number.isSafeInteger(m.favoriteID)&&m.favoriteID>0)clean.favoriteID=m.favoriteID;
      if(Array.isArray(m.citations))clean.citations=m.citations.map(c=>{
        requireValue(typeof c?.id==="string" && typeof c.text==="string" && (!c.key||sameKey(c.key)));
        const citation={id:c.id,text:c.text};
        if(c.key) citation.key=stable;
        if(Number.isFinite(c.stamp))citation.stamp=c.stamp;
        return citation;
      });
      const s=m.selection;
      if(s&&sameKey(s.key)&&typeof s.text==="string"&&Number.isFinite(s.stamp)){
        const position=DeepSeekReading.position(s.position);
        if(position){
          clean.selection={key:stable,stamp:s.stamp,position,text:s.text};
          for(const k of ["pageLabel","sortIndex","mode"])if(typeof s[k]==="string")clean.selection[k]=s[k];
        }
      }
      if(m.usage&&typeof m.usage==="object"){
        const stats={};
        for(const k of ["input","output","total","cached","estimates","requests","unpriced","interrupted"])
          if(Number.isFinite(m.usage[k]))stats[k]=m.usage[k];
        if(m.usage.costs){
          stats.costs={};
          for(const currency of ["CNY","USD"])if(Number.isFinite(m.usage.costs[currency]))stats.costs[currency]=m.usage.costs[currency];
        }
        if(stats.requests!=null)clean.usage=stats;
      }
      return clean;
    }
    const messages=items=>{requireValue(Array.isArray(items));return items.map(message);};
    requireValue(chat?.version===1&&Array.isArray(chat.branches??[])&&Array.isArray(chat.favorites??[]));
    const out={version:1,messages:messages(chat.messages),branches:[],active:0,favorites:[]};
    for(const b of chat.branches||[])out.branches.push({id:claim(b.id),title:name(b.title),messages:messages(b.messages)});
    if(out.branches.some(b=>b.id===chat.active))out.active=chat.active;
    for(const f of chat.favorites||[]){
      requireValue(f.question?.role==="user"&&f.answer?.role==="assistant");
      out.favorites.push({id:claim(f.id),topic:name(f.topic),question:message(f.question),answer:message(f.answer)});
    }
    return out;
  }
  const conflictsTitle="同步分支";
  const same=(a,b)=>a.role===b.role&&a.content===b.content&&!!a.partial===!!b.partial&&
    a.modelKey===b.modelKey&&a.generatedAt===b.generatedAt;
  const prefix=(a,b)=>a.length<=b.length&&a.every((m,i)=>same(m,b[i]));
  function merge(local,remote){
    if(!local)return {chat:remote,conflict:false};
    const chat=clone(local);
    chat.branches??=[];chat.favorites??=[];
    let next=1,conflict=false;
    for(const e of [...chat.branches,...chat.favorites])next=Math.max(next,e.id+1);
    const ids=new Map();
    for(const f of remote.favorites){
      const old=chat.favorites.find(x=>x.topic===f.topic&&same(x.question,f.question)&&same(x.answer,f.answer));
      const id=old?.id??next++;
      ids.set(f.id,id);
      if(!old)chat.favorites.push({...f,id,answer:{...f.answer,favoriteID:id}});
    }
    for(const incoming of [{title:conflictsTitle,messages:remote.messages},...remote.branches]){
      const main=incoming.title===conflictsTitle;
      const options=chat.branches.filter(b=>b.title===incoming.title);
      if(main)options.unshift(chat);
      const msgs=incoming.messages.map(m=>{
        const message={...m};
        if(ids.has(m.favoriteID))message.favoriteID=ids.get(m.favoriteID);
        else delete message.favoriteID;
        return message;
      });
      // 旧快照永远不能缩短本地会话。共同前缀才可追加，双方都续写了就建立独立分支。
      const found=options.find(b=>prefix(msgs,b.messages)) || options.find(b=>prefix(b.messages,msgs));
      if(found){
        const target=found.messages;
        for(let i=0;i<Math.min(target.length,msgs.length);i++){
          if(!target[i].favoriteID&&msgs[i].favoriteID)target[i].favoriteID=msgs[i].favoriteID;
        }
        if(msgs.length>target.length)target.push(...msgs.slice(target.length));
      }else{
        if(options.length)conflict=true;
        chat.branches.push({id:next++,title:incoming.title,messages:msgs});
      }
    }
    return {chat,conflict};
  }
  const busy=session=>session&&(session.closed||session.loading||session.loadFailed||session.request||session.error);
  async function saveLocal(manager,id,path,before,after,check){
    const sessions=manager.sessions, session=sessions.get(id);
    if(busy(session))return false;
    manager.imports??=new Map();
    if(manager.imports.has(id))return false;
    let release;
    const lock=new Promise(resolve=>{release=resolve;});
    manager.imports.set(id,lock);
    if(session){session.loading=true;session.ready=lock;}
    try{
      await session?.writing;
      const latest=await IOUtils.exists(path)?await IOUtils.readJSON(path):null;
      if(JSON.stringify(before)!==JSON.stringify(latest)||session?.request||session?.closed||session?.error)return false;
      if(!latest)await IOUtils.makeDirectory(manager.directory,{createAncestors:true,ignoreExisting:true});
      check?.();
      await IOUtils.writeJSON(path,after,{tmpPath:path+".sync.tmp"});
      if(session&&!session.closed){
        session.threads=[{id:0,title:"主对话",messages:after.messages},...after.branches];
        session.active=after.active||0;
        session.favorites=after.favorites;
        for(const e of [...session.threads,...session.favorites])session.nextID=Math.max(session.nextID,e.id+1);
      }
      return true;
    }finally{
      manager.imports.delete(id);release();
      if(session){session.loading=false;session.notify();}
    }
  }
  const counters=()=>({uploaded:0,downloaded:0,conflicts:0,skipped:0});
  return class DSChatSync{
    constructor(plugin){
      this.plugin=plugin;
      this.requests=new Set();
      this.closed=false;
      this.stopping=new Promise(resolve=>{this.stopWaiting=resolve;});
    }
    static hash(text){return sha(text);}
    info(){
      try{
        const {account,host,scope}=settings(this);
        return {available:true,account,host,scope,reason:""};
      }catch(e){return {available:false,account:"",host:"",scope:"",reason:e instanceof SyncIssue?e.message:"请在 Zotero 检查个人账户和 WebDAV 配置。"};}
    }
    async shutdown(){
      this.closed=true;this.stopWaiting();
      for(const xhr of this.requests)xhr.abort();
      await this.pending?.catch(()=>{});
    }
    run(scope){
      if(this.pending)return this.pending;
      this.pending=this.sync(scope).catch(e=>{
        throw e instanceof SyncIssue?e:new Error(e.publicMessage||"未能完成同步，请检查账号、同步目标和读写权限。");
      }).finally(()=>{this.pending=null;});
      return this.pending;
    }
    async probe(){
      requireValue(!this.pending,"请等待本轮同步结束。");
      try{
        const cfg=settings(this),check=()=>requireValue(!this.closed&&settings(this).scope===cfg.scope,"同步目标已变更。");
        if(["dav","follow"].includes(cfg.mode)){
          const auth=await authorization(cfg);
          let missing=0;
          for(const k of Object.keys(cfg.parts))if(cfg.parts[k]&&!await client(this,cfg,auth,k).probe())missing++;
          return "WebDAV 可读取。"+(missing?"有 "+missing+" 个专用目录尚未创建。":"")+"只读检测未测试写入权限。";
        }
        const store=cfg.mode==="folder"?new DSFolderStore(cfg,check):new DSZoteroStore(cfg,check);
        await store.prepare(true);
        for(const k of Object.keys(cfg.parts))if(cfg.parts[k])await store.list(k);
        return cfg.mode==="folder"?"文件夹可读取。未测试写入及第三方网盘传输。":"本机官方存储配置与快照读取检查通过，未验证云端上传及剩余配额。";
      }catch(e){throw e instanceof SyncIssue?e:new Error(e.publicMessage||"只读检测失败，请检查目标配置与访问权限。");}
    }
    async sync(scope){
      const cfg=settings(this);
      requireValue(!this.closed&&(!scope||cfg.scope===scope),"账户或同步目标已变更，请重新确认同步范围。");
      // 原生密钥服务或文库初始化仍在等待时，关闭插件也不能滞留同步任务。
      const wait=async work=>{
        const value=await Promise.race([work,this.stopping]);
        requireValue(!this.closed&&settings(this).scope===cfg.scope,"同步已停止或账户设置已变化。");
        return value;
      };
      await wait(Zotero.Libraries.get(cfg.lib).waitForDataLoad("item"));
      const check=()=>requireValue(!this.closed&&settings(this).scope===cfg.scope,"同步已停止或账户设置已变化。");
      const store=cfg.mode==="folder"?new DSFolderStore(cfg,check):cfg.mode==="zotero"?new DSZoteroStore(cfg,check):null;
      const auth=store?null:await wait(authorization(cfg));
      if(store)await store.prepare();
      const result={...counters(),errors:[]};
      const steps=[
        ["chat","单篇问答",dav=>this.syncChats(dav)],
        ["library","文献库问答",dav=>new DSLibrarySync(this.plugin).run(dav)],
        ["tracker","研究动态",dav=>new DSTrackerSync(this.plugin).run(dav)],
        ["prompts","自定义提示词",dav=>DSPromptSync.run(this.plugin,dav)]
      ].filter(([kind])=>cfg.parts[kind]);
      requireValue(steps.length,"未选择同步内容。");
      for(const [kind,label,process] of steps){
        const dav=store?{lib:cfg.lib,account:cfg.account,stateKey:cfg.stateKey,hash:async text=>sha(text),check,
          list:()=>store.list(kind),get:name=>store.get(kind,name),put:(name,text)=>store.put(kind,name,text)
        }:client(this,cfg,auth,kind);
        dav.check();
        try{
          const stats=await process(dav);
          for(const k of Object.keys(counters()))result[k]+=Number(stats[k])||0;
        }catch(e){
          result.errors.push(label+" · "+(e instanceof SyncIssue?e.message:e.publicMessage||"同步中断，已保留本机记录，请重试。"));
          result.skipped++;
        }
      }
      check();
      if(store)await store.commit();
      if(result.errors.length===steps.length)throw new SyncIssue(result.errors.join(" · "));
      return result;
    }

    async syncChats(dav){
      const {lib,account,stateKey}=dav,manager=this.plugin.chats,dir=manager.directory;
      const result=counters(),items=new Map();
      const match=/^([A-Z0-9]{8})\.([a-f0-9]{64})\.json$/;
      const local=new RegExp("^"+lib+"-([A-Z0-9]{8})\\.json$");
      const stateFile=join(Zotero.DataDirectory.dir,"zotero-deepseek","chat-sync-state.json");
      const state=await IOUtils.exists(stateFile)?await IOUtils.readJSON(stateFile):{version:1,accounts:{}};
      requireValue(state?.version===1&&state.accounts&&/^[a-f0-9]{64}$/.test(stateKey),"单篇问答的本机同步状态不可读，文件已保留。");
      const entries=state.accounts[stateKey]??={};
      const envelope=(data,key)=>JSON.stringify({version:1,account,key,chat:chatData(data,key,null)});
      if(await IOUtils.exists(dir)){
        for(const path of await IOUtils.getChildren(dir)){
          const name=local.exec(PathUtils.filename(path));
          if(name)items.set(name[1],new Set());
        }
      }
      for(const name of await dav.list()){
        const m=match.exec(name);
        if(!m)continue;
        if(!items.has(m[1]))items.set(m[1],new Set());
        items.get(m[1]).add(m[2]);
      }
      for(const [key,remote] of items){
        dav.check?.();
        const id=lib+"-"+key,path=join(dir,id+".json");
        try{
          const item=Zotero.Items.getByLibraryAndKey(lib,key);
          if(!item||item.deleted||item.libraryID!==lib||item.key!==key||(!item.isPDFAttachment()&&!item.isRegularItem())){
            result.skipped++;continue;
          }
          const session=manager.sessions.get(id);
          if(busy(session)){result.skipped++;continue;}
          await session?.writing;
          const before=await IOUtils.exists(path)?await IOUtils.readJSON(path):null;
          const old=entries[key]||{};
          const seen=new Set(old.seen||[]);
          const text=before?envelope(before,key):null;
          const original=text?await dav.hash(text):null;
          const file=hash=>key+"."+hash+".json";
          const unseen=[...remote].filter(hash=>hash!==original&&!seen.has(hash));
          let chat=before,conflict=false,failed=false;
          for(const hash of unseen){
            dav.check?.();
            try{
              const raw=await dav.get(file(hash));
              requireValue(await dav.hash(raw)===hash);
              const envelope=JSON.parse(raw);
              requireValue(envelope?.version===1&&envelope.account===account&&envelope.key===key);
              const merged=merge(chat,chatData(envelope.chat,key,lib));
              chat=merged.chat; conflict||=merged.conflict;
              seen.add(hash);
            }catch{failed=true;}
          }
          if(failed)result.skipped++;
          const updated=chat&&JSON.stringify(chat)!==JSON.stringify(before);
          if(busy(manager.sessions.get(id))){result.skipped++;continue;}
          if(text&&old.local!==original&&!remote.has(original)){
            const current=await IOUtils.exists(path)?await IOUtils.readJSON(path):null;
            if(JSON.stringify(current)!==JSON.stringify(before)||busy(manager.sessions.get(id))){result.skipped++;continue;}
            if(await dav.put(file(original),text))result.uploaded++;
          }
          if(original)seen.add(original);
          if(updated){
            if(!await saveLocal(manager,id,path,before,chat,dav.check)){result.skipped++;continue;}
            result.downloaded++;
            if(conflict)result.conflicts++;
          }
          if(!chat)continue;
          // 合并不触发回传，双方只发送本机实际编辑。删除不会同步到其他设备，也不自动取回已见的旧快照。
          const last=updated?await dav.hash(envelope(chat,key)):original;
          entries[key]={local:last,seen:[...seen]};
        }catch{result.skipped++;}
      }
      dav.check?.();
      if(items.size){
        await IOUtils.makeDirectory(join(Zotero.DataDirectory.dir,"zotero-deepseek"),{createAncestors:true,ignoreExisting:true});
        await IOUtils.writeJSON(stateFile,state,{tmpPath:stateFile+".tmp"});
      }
      return result;
    }
  };
})();
