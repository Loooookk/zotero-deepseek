/* 本机目标与凭据不进入备份包或同步快照。独立地址与 Zotero 附件设置互不修改。 */
var DSSyncTargets=(()=>{
  const modes=["follow","dav","folder","zotero","off"];
  const defaults={chat:true,library:true,tracker:true,prompts:false};
  const check=(condition,text)=>{if(!condition)throw Error(text);};
  const parts=obj=>Object.fromEntries(Object.entries(defaults).map(([k,d])=>[k,typeof obj?.[k]==="boolean"?obj[k]:d]));
  function view(x={}){
    return {mode:modes.includes(x.mode)?x.mode:x.mode?"off":"follow",url:x.url||"",username:x.username||"",
      folder:x.folder||"",hasPassword:!!x.encrypted,parts:parts(x.parts)};
  }
  function base(input){
    const address=String(input||"").trim();
    let u;
    try{u=new URL(address);}catch{}
    check(/^https:\/\/[^/]/i.test(address)&&u?.protocol==="https:"&&u.hostname&&!/[?#\\\s]/.test(address)&&
      !u.username&&!u.password&&!address.split("/")[2].includes("@"),"请填写完整的 https:// 地址，不含账号、密码、查询参数和片段。");
    return u.href.replace(/\/+$/,"")+"/";
  }
  function sdr(){
    const w=Zotero.getMainWindow();
    return w.Cc["@mozilla.org/security/sdr;1"].getService(w.Ci.nsISecretDecoderRing);
  }
  function password(o){
    try{return decodeURIComponent(sdr().decryptString(o.encrypted));}
    catch{throw Error("本机无法解密此密码，请重新输入独立 WebDAV 密码。");}
  }
  function safeRoot(root){
    const f=Zotero.File.pathToFile(root);
    check(f.isDirectory()&&!f.isSymlink(),"请选择已存在的本地目录，不能使用符号链接。");
    const z=Zotero.File.pathToFile(Zotero.DataDirectory.dir);
    check(!z.equals(f)&&!z.contains(f),"请在 Zotero 数据目录之外选择同步文件夹。");
    return f.path;
  }
  function prepare(input,prev={}){
    const {mode}=input;
    check(modes.includes(mode),"未知的同步方式。");
    const q={...prev,mode,parts:parts(input.parts||prev.parts)};
    check(mode==="off"||Object.values(q.parts).some(Boolean),"请至少选择一类数据，或切换至仅本机保存。");
    if(mode==="dav"){
      q.url=base(input.url);
      q.username=String(input.username||"").trim();
      check(q.username&&!/[:\r\n]/.test(q.username),"请输入有效的 WebDAV 用户名。");
      if(input.password){
        check(typeof input.password==="string"&&input.password.length<16384,"请检查密码长度。");
        try{q.encrypted=sdr().encryptString(encodeURIComponent(input.password));}
        catch{throw Error("无法加密保存独立密码，旧设置未改动。");}
      }else check(q.encrypted&&prev.url===q.url&&prev.username===q.username,"首次设置或更换服务器、账号时，请输入对应的密码或应用密码。");
    }
    if(mode==="folder"){
      check(input.folder,"请选择同步文件夹。");
      try{q.folder=safeRoot(input.folder);}catch{throw Error("请选择 Zotero 数据目录以外的现有文件夹，不能使用符号链接。");}
    }
    if(mode==="zotero"&&!/^[a-f0-9]{32}$/.test(q.device||"")){
      q.device=Zotero.getMainWindow().crypto.randomUUID().replace(/-/g,"");
    }
    return q;
  }
  return {view,parts,prepare,base,password,safeRoot};
})();

var DSFolderStore=class DSFolderStore{
  constructor(cfg,check){this.cfg=cfg;this.check=check;}
  fail(message){throw Object.assign(Error(message),{publicMessage:message});}
  async prepare(readOnly=false){
    this.check();
    try{this.root=DSSyncTargets.safeRoot(this.cfg.folder);}
    catch{this.fail("共享文件夹不可用，请检查挂载、路径与读取权限。");}
    this.readOnly=readOnly;
    this.available=new Set();
    for(const k of ["chat","library","tracker","prompts"]){
      if(!this.cfg.parts[k])continue;
      this.check();
      const dir=this.dir(k);
      if(!await IOUtils.exists(dir)){
        if(readOnly)continue;
        await IOUtils.makeDirectory(dir,{ignoreExisting:true,createAncestors:false});
      }
      this.guard(dir,true);
      this.available.add(k);
    }
  }
  guard(path,directory=false){
    this.check();
    const f=Zotero.File.pathToFile(path);
    if(f.isSymlink()||(directory?!f.isDirectory():!f.isFile()))this.fail("同步目录中存在链接或异常文件，操作已停止。");
  }
  dir(kind){
    if(!["chat","library","tracker","prompts"].includes(kind))this.fail("未知同步类型。");
    return PathUtils.join(this.root,"zds-"+kind+"-v1-u"+this.cfg.account);
  }
  path(kind,name){
    if(!/^[a-z0-9][a-z0-9_.-]{0,204}\.json$/i.test(name))this.fail("同步文件名不正确。");
    const d=this.dir(kind);
    this.guard(d,true);
    // 版本链名称最长可到 200 字符。使用短文件名，避免 Windows 上长路径写入失败。
    return PathUtils.join(d,this.leaf(name));
  }
  leaf(name){return name.length>90?"v1-"+DSChatSync.hash(name)+".zds":name;}
  async list(kind){
    if(!this.available.has(kind))return [];
    const d=this.dir(kind);
    this.guard(d,true);
    const names=[];
    for(const p of await IOUtils.getChildren(d)){
      const n=PathUtils.filename(p);
      if(/^v1-[a-f0-9]{64}\.zds$/.test(n)){
        this.guard(p);
        const bytes=await IOUtils.read(p,{maxBytes:220});
        const name=new (Zotero.getMainWindow().TextDecoder)().decode(bytes).split("\n")[0];
        if(this.leaf(name)!==n||this.path(kind,name)!==p)this.fail("同步文件头损坏，请检查网盘是否已经同步完成。");
        names.push(name);
      }else if(/^[a-z0-9][a-z0-9_.-]{0,84}\.json$/i.test(n))names.push(n);
    }
    return names.sort();
  }
  async get(kind,name){
    const p=this.path(kind,name);
    this.guard(p);
    if((await IOUtils.stat(p)).size>32*1024*1024+220)this.fail("同步文件超过 32 MB。");
    const v=await IOUtils.readUTF8(p);
    this.check();
    if(this.leaf(name)===name)return v;
    if(!v.startsWith(name+"\n"))this.fail("同步文件头不匹配。");
    return v.slice(name.length+1);
  }
  async put(kind,name,text){
    if(this.readOnly)this.fail("检测期间禁止写入。");
    const p=this.path(kind,name);
    if(new (Zotero.getMainWindow().TextEncoder)().encode(text).length>32*1024*1024)this.fail("同步文件超过 32 MB。");
    let written=false;
    if(!await IOUtils.exists(p)){
      const tmp=PathUtils.join(this.dir(kind),Zotero.getMainWindow().crypto.randomUUID()+".tmp");
      try{
        await IOUtils.writeUTF8(tmp,this.leaf(name)===name?text:name+"\n"+text,{mode:"create"});
        this.check();
        await IOUtils.move(tmp,p,{noOverwrite:true});
        written=true;
      }catch{
        if(!await IOUtils.exists(p))this.fail("无法写入同步文件夹，请检查可用空间与权限。");
      }finally{await IOUtils.remove(tmp,{ignoreAbsent:true}).catch(()=>{});}
    }
    if(await this.get(kind,name)!==text)this.fail("同步文件内容不同，已保留两个设备的原始记录。");
    return written;
  }
  async commit(){this.check();}
};
