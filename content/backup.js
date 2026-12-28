/* 插件档案只在本地创建。启动阶段处理待恢复快照，早于所有写入及定时任务。 */
var DSBackup = (function(){
  const join=(...args)=>PathUtils.join(...args);
  const exists=p=>IOUtils.exists(p);
  const mkdir=p=>IOUtils.makeDirectory(p,{createAncestors:true,ignoreExisting:true});
  const write=(p,obj)=>IOUtils.writeJSON(p,obj,{tmpPath:p+".tmp"});
  const fail=msg=>{throw Error(msg);};
  // Windows 在刚关闭 SQLite 的文件句柄时，IOUtils.move 可能回退为逐文件复制并留下空目标。
  // 仅在同一目录重命名已校验的临时快照，短暂占用时稍后重试，不覆盖任何旧快照。
  async function promote(tmp,dst){
    if(!Zotero.isWin)return IOUtils.move(tmp,dst,{noOverwrite:true});
    for(const delay of [0,100,250,500,1000]){
      if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
      if(await exists(dst))fail("目标快照已存在，已保留原备份。");
      try{
        const src=Zotero.File.pathToFile(tmp);
        src.moveTo(src.parent,PathUtils.filename(dst));
        return;
      }catch(e){if(delay===1000)throw e;}
    }
  }
  const idOK=s=>typeof s==="string"&&/^\d{13}-[a-z0-9]{6,16}$/.test(s);
  const newID=()=>Date.now()+"-"+Math.random().toString(36).slice(2,12).padEnd(8,"0");
  const SQLite=()=>ChromeUtils.importESModule("resource://gre/modules/Sqlite.sys.mjs").Sqlite;
  const DB="literature.sqlite";
  const folders=["archive","chats","library-history"];
  const singles=["workspace.json",DB];
  const isRoot=s=>folders.includes(s)||singles.includes(s)||/^feeds-\d+\.json$/.test(s);
  const existingRoot=s=>isRoot(s)||/^literature\.sqlite-(wal|shm|journal)$/.test(s);
  const fileOK=s=>typeof s==="string"&&s.length<=400&&s.split("/").every(k=>/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(k)&&!k.endsWith(".")&&!/^(?:com\d|lpt\d|con|prn|nul|aux)(?:\.|$)/i.test(k))&&(
    singles.includes(s)||/^feeds-\d+\.json$/.test(s)||/^chats\/\d+-[A-Za-z0-9]+\.json$/.test(s)||
    /^archive\/\d+\/(?:research|vision|group|project|favorite)\/[0-9a-f-]+\.json(?:\.\d+\.(?:source|rows\.\d+|summaries\.\d+))?$/.test(s)||
    /^library-history\/\d+-[a-zA-Z0-9_-]+\/[0-9a-f-]+\.json$/.test(s));
  const digest=async path=>{
    if(IOUtils.computeHexDigest)return (await IOUtils.computeHexDigest(path,"sha256")).toLowerCase();
    const {Cc,Ci}=Zotero.getMainWindow(),stream=Cc["@mozilla.org/network/file-input-stream;1"].createInstance(Ci.nsIFileInputStream);
    stream.init(Zotero.File.pathToFile(path),1,0,0);
    try{
      const hash=Cc["@mozilla.org/security/hash;1"].createInstance(Ci.nsICryptoHash);
      hash.init(hash.SHA256);hash.updateFromStream(stream,0xffffffff);
      return Array.from(hash.finish(false),c=>c.charCodeAt(0).toString(16).padStart(2,"0")).join("");
    }finally{stream.close();}
  };
  async function readFile(path){
    if(Zotero.File.pathToFile(path).isSymlink())fail("不支持链接文件，请使用本地目录。");
    return IOUtils.stat(path);
  }
  const checkSum=async(path,entry)=>{
    const stat=await readFile(path);
    if(stat.type!=="regular"||stat.size!==entry.size||await digest(path)!==entry.sha256)fail("文件校验失败 · "+entry.name);
  };
  const counts=()=>({chats:0,messages:0,history:0,projects:0,research:0,extras:0,monitors:0,ai:0,papers:0});
  function validate(m){
    if(m?.format!=="zds-snapshot"||m.schema!==1||!Array.isArray(m.files)||!m.files.length||
        m.files.length>100000||!idOK(m.id)||!Number.isSafeInteger(m.time)||
        !Object.keys(counts()).every(k=>Number.isSafeInteger(m.counts?.[k])&&m.counts[k]>=0))
      fail("备份清单不完整，或来自不支持的版本。");
    const set=new Set();
    let sum=0;
    for(const f of m.files){
      if(!fileOK(f?.name)||!Number.isSafeInteger(f.size)||f.size<0||!/^[0-9a-f]{64}$/.test(f.sha256)||set.has(f.name.toLowerCase()))
        fail("备份包含无效文件或重名记录。");
      set.add(f.name.toLowerCase());sum+=f.size;
    }
    if(sum!==m.bytes||sum>32*1024**3)fail("备份大小与清单不符，或超过 32 GB。");
    return m;
  }
  function compare(a,b){
    return Object.keys(counts()).filter(k=>a[k]!==b[k]);
  }
  function countRecord(summary,name,row){
    if(!row||typeof row!=="object")fail("档案格式错误 · "+name);
    if(name.startsWith("chats/")){
      if(!Array.isArray(row.messages))fail("对话文件格式错误 · "+name);
      summary.chats++;summary.messages+=row.messages.length+(row.branches||[]).reduce((n,b)=>n+b.messages.length,0);
    }else if(name.startsWith("library-history/")){
      if(!Array.isArray(row.turns))fail("问答历史格式错误 · "+name);
      summary.history++;
    }else if(name.startsWith("archive/")){
      if(!row.data||name.split("/")[2]!==row.kind)fail("项目记录格式错误 · "+name);
      if(row.kind==="project")summary.projects++;
      else if(row.kind==="research")summary.research++;
      else summary.extras++;
    }
  }
  async function dbCounts(db,summary,safe=false){
    const query=async sql=>(await db.execute(sql))[0].getResultByIndex(0);
    if(safe){
      if(await query("PRAGMA quick_check")!=="ok"||await query("SELECT count(*) FROM sqlite_master WHERE type IN ('trigger','view') OR instr(upper(sql),'VIRTUAL TABLE')>0"))
        fail("备份数据库未通过完整性检查。");
    }
    const hasHistory=await query("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='ai_history'");
    summary.monitors=await query("SELECT count(*) FROM monitors");
    summary.papers=await query("SELECT count(*) FROM papers");
    summary.ai=hasHistory?await query("SELECT count(*) FROM (SELECT pid,paper,ai FROM ai_history UNION SELECT pid,paper,ai FROM matches WHERE ai IS NOT NULL)"):
      await query("SELECT count(*) FROM matches WHERE ai IS NOT NULL");
  }
  async function pauseRemote(db){
    // 外部副本不能继承另一台机器的令牌或自动调用权限。
    await db.execute("PRAGMA secure_delete=ON");
    await db.executeTransaction(async()=>{
      for(const r of await db.execute("SELECT pid,config FROM monitors")){
        const config=JSON.parse(r.getResultByName("config"));
        Object.assign(config,{keys:{},enabled:false,automaticAI:false,background:false});
        delete config.model;
        await db.execute("UPDATE monitors SET config=:cfg,enabled=0 WHERE pid=:pid",
          {pid:r.getResultByName("pid"),cfg:JSON.stringify(config)});
      }
    });
    await db.execute("VACUUM");
  }
  const clean=path=>IOUtils.remove(path,{recursive:true,ignoreAbsent:true});
  async function listFiles(dir){
    const files=[];
    async function scan(folder,rel){
      if(!(await exists(folder)))return;
      const stat=await readFile(folder);
      if(stat.type==="directory"){
        if(rel.split("/").length>3)fail("意外的档案子目录 · "+rel);
        for(const child of await IOUtils.getChildren(folder)){
          const leaf=PathUtils.filename(child);
          if(leaf.endsWith(".tmp")||leaf.startsWith("."))continue;
          await scan(child,rel+"/"+leaf);
        }
      }else if(fileOK(rel))files.push(rel);
      else fail("无法备份未知格式 · "+rel);
    }
    if(await exists(dir))for(const path of await IOUtils.getChildren(dir)){
      const name=PathUtils.filename(path);
      if(isRoot(name))await scan(path,name);
    }
    return files.sort();
  }
  return class DSBackup {
    constructor(plugin){
      this.plugin=plugin;
      this.data=join(Zotero.DataDirectory.dir,"zotero-deepseek");
      this.root=join(Zotero.DataDirectory.dir,"zotero-deepseek-backups");
      this.meta=join(this.root,"status.json");
      this.queue=join(this.root,"restore.json");
      this.journal=join(this.root,"moving.json");
      this.pending=Promise.resolve();
      this.notice="";
    }
    static validPath(s){return fileOK(s);}
    static validate(m){return validate(m);}
    static compare(a,b){return compare(a,b);}
    static countRecord(s,n,r){countRecord(s,n,r);}
    static summary(){return counts();}
    safeID(id){if(!idOK(id))fail("快照编号无效。");return join(this.root,id);}
    open(){
      this.plugin.registerChrome();
      const name="zoterodeepseek-backup",w=Services.ww.getWindowByName(name,null);
      if(w&&!w.closed){w.focus();return;}
      Services.ww.openWindow(null,"chrome://zdsfinal/content/windows/backup.xhtml",name,"chrome,centerscreen,resizable=yes,width=925,height=745",null);
    }
    serial(fn){
      const work=this.pending.then(fn);
      this.pending=work.catch(()=>{});return work;
    }
    async readStatus(){return await exists(this.meta)?IOUtils.readJSON(this.meta):{};}
    async saveStatus(patch){await write(this.meta,{...await this.readStatus(),...patch});}
    async list(){
      const result=[];
      for(const path of await IOUtils.getChildren(this.root)){
        const id=PathUtils.filename(path);
        if(!idOK(id))continue;
        try{result.push(await this.manifest(id));}
        catch{result.push({id,time:Number(id.slice(0,13)),invalid:true});}
      }
      return result.sort((a,b)=>b.time-a.time);
    }
    async manifest(id){
      const path=this.safeID(id);await readFile(path);
      const file=join(path,"manifest.json");
      if((await readFile(file)).size>32*1024*1024)fail("备份清单过大。");
      const m=validate(await IOUtils.readJSON(file));
      if(m.id!==id)fail("备份编号不一致。");
      return m;
    }
    async verify(id){
      const m=await this.manifest(id),folder=this.safeID(id);
      const tally=counts();
      for(const f of m.files){
        const src=join(folder,...f.name.split("/"));
        await checkSum(src,f);
        if(f.name===DB){
          const db=await SQLite().openConnection({path:src,readOnly:true});
          try{await dbCounts(db,tally,true);}finally{await db.close();}
        }else if(f.name.endsWith(".json"))countRecord(tally,f.name,await IOUtils.readJSON(src));
      }
      if(compare(m.counts,tally).length)fail("备份记录数量与清单不符。");
      return m;
    }
    async flush(){
      const p=this.plugin;
      await p.workspace?.flush();
      await Promise.all([p.projects?.pending,p.archive?.pending,p.library?.history?.pending,
        p.tracker?.store?.pending,...Array.from(p.chats?.sessions?.values()||[],s=>s.writing)]);
    }
    async withDB(fn){
      const store=this.plugin.tracker?.store;
      if(store?.db&&!this.plugin.tracker.closed)return store.write(()=>fn(store.db));
      const db=await SQLite().openConnection({path:join(this.data,DB)});
      try{return await fn(db);}finally{await db.close();}
    }
    async snapshot(reason="manual",portable=false,version=this.plugin.version){
      await this.flush();
      const paths=await listFiles(this.data);
      if(!paths.length)fail("当前还没有可备份的插件数据。");
      const id=newID(),dst=this.safeID(id),tmp=dst+".part",summary=counts();
      const files=[],time=Date.now();
      await mkdir(tmp);
      try{
        for(const name of paths){
          const src=join(this.data,...name.split("/")),to=join(tmp,...name.split("/"));
          await mkdir(PathUtils.parent(to));
          if(name===DB){
            await this.withDB(async db=>{
              // Gecko defaults to 5 pages per 250 ms, which stalls startup for large libraries.
              if(typeof db.backup==="function")await db.backup(to,2048,1);
              else await db.execute("VACUUM INTO :file",{file:to});
            });
            const copy=await SQLite().openConnection({path:to});
            try{
              await dbCounts(copy,summary,true);
              if(portable)await pauseRemote(copy);
            }finally{await copy.close();}
          }else{
            await IOUtils.copy(src,to,{noOverwrite:true});
            if(name.endsWith(".json"))countRecord(summary,name,await IOUtils.readJSON(to));
          }
          files.push({name,size:(await IOUtils.stat(to)).size,sha256:await digest(to)});
        }
        const m={format:"zds-snapshot",schema:1,id,time,reason,version,files,counts:summary,
          portable,bytes:files.reduce((n,f)=>n+f.size,0)};
        await write(join(tmp,"manifest.json"),validate(m));
        await promote(tmp,dst);
        return m;
      }catch(e){await clean(tmp).catch(()=>{});throw e;}
    }

    create(){return this.serial(()=>this.snapshot());}
    async stats(){
      await this.flush();
      const c=counts();
      for(const name of await listFiles(this.data)){
        if(name===DB)await this.withDB(db=>dbCounts(db,c));
        else if(name.endsWith(".json"))countRecord(c,name,await IOUtils.readJSON(join(this.data,...name.split("/"))));
      }
      return c;
    }
    async exportZip(file){
      return this.serial(async()=>{
        const m=await this.snapshot("export",true);
        const tmp=file+"."+newID()+".part";
        try{
          await this.verify(m.id);
          if(!/\.zip$/i.test(file))fail("导出文件名须以 .zip 结尾。");
          if(!await Zotero.File.zipDirectory(this.safeID(m.id),tmp)&&!await exists(tmp))fail("压缩失败。");
          const z=this.reader(tmp);
          try{z.test(null);if(!z.hasEntry("manifest.json"))fail("无法读取导出清单。");}finally{z.close();}
          await IOUtils.move(tmp,file,{noOverwrite:false});
          return m;
        }finally{await clean(tmp).catch(()=>{});await clean(this.safeID(m.id)).catch(()=>{});}
      });
    }
    reader(path){
      const {Cc,Ci}=Zotero.getMainWindow();
      const z=Cc["@mozilla.org/libjar/zip-reader;1"].createInstance(Ci.nsIZipReader);
      z.open(Zotero.File.pathToFile(path));return z;
    }
    async importZip(file){
      return this.serial(async()=>{
        const id=newID(),dst=this.safeID(id),tmp=dst+".part";
        const z=this.reader(file);
        let promoted=false;
        try{
          await mkdir(tmp);
          const manifest=join(tmp,"manifest.json");
          const extract=(name,path,limit)=>{
            const entry=z.getEntry(name);
            if(!entry||entry.isDirectory||entry.realSize>limit||(entry.permissions&0xf000)===0xa000)
              fail("无效的备份文件 · "+name);
            z.extract(name,Zotero.File.pathToFile(path));
          };
          extract("manifest.json",manifest,32*1024*1024);
          const m=validate(await IOUtils.readJSON(manifest));
          if(!m.portable)fail("请选择由「导出备份」生成的 ZIP。");
          for(const f of m.files){
            const target=join(tmp,...f.name.split("/"));
            await mkdir(PathUtils.parent(target));
            extract(f.name,target,f.size);
            await checkSum(target,f);
            if(f.name===DB){
              const db=await SQLite().openConnection({path:target});
              try{await dbCounts(db,counts(),true);await pauseRemote(db);}finally{await db.close();}
              f.size=(await IOUtils.stat(target)).size;f.sha256=await digest(target);
            }
          }
          Object.assign(m,{id,reason:"import",bytes:m.files.reduce((sum,f)=>sum+f.size,0)});
          await write(manifest,m);
          await promote(tmp,dst);promoted=true;
          return await this.verify(id);
        }catch(e){await clean(promoted?dst:tmp).catch(()=>{});throw e;}finally{z.close();}
      });
    }
    async schedule(id){
      return this.serial(async()=>{
        await this.verify(id);
        const hash=await digest(join(this.safeID(id),"manifest.json"));
        await write(this.queue,{id,hash});
      });
    }
    async cancel(){await IOUtils.remove(this.queue,{ignoreAbsent:true});}
    async rollback(){
      if(!await exists(this.journal))return;
      const rec=await IOUtils.readJSON(this.journal);
      if(!idOK(rec.id)||![rec.before,rec.after].every(a=>Array.isArray(a)&&a.every(existingRoot)))fail("恢复日志异常，已停止写入。");
      const stage=join(this.root,rec.id+".swap");
      for(const n of rec.after){
        const old=join(stage,"previous",n),live=join(this.data,n),temp=join(stage,"prepared",n);
        if(!await exists(temp)&&await exists(live)&&(await exists(old)||!rec.before.includes(n)))
          await IOUtils.move(live,temp,{noOverwrite:true});
      }
      for(const n of rec.before){
        const from=join(stage,"previous",n);
        if(await exists(from))await IOUtils.move(from,join(this.data,n),{noOverwrite:true});
      }
      await IOUtils.remove(this.journal);await clean(stage).catch(()=>{});
    }
    async applyQueued(){
      const {id,hash}=await IOUtils.readJSON(this.queue);
      const folder=this.safeID(id),m=await this.verify(id);
      if(hash!==await digest(join(folder,"manifest.json")))fail("已选择的快照发生变化。");
      if((await listFiles(this.data)).length)await this.snapshot("rollback");
      await mkdir(this.data);
      const stamp=newID(),stage=join(this.root,stamp+".swap"),prepared=join(stage,"prepared"),old=join(stage,"previous");
      await mkdir(old);await mkdir(prepared);
      try{
        const before=(await IOUtils.getChildren(this.data)).map(p=>PathUtils.filename(p)).filter(existingRoot);
        const after=[...new Set(m.files.map(f=>f.name.split("/")[0]))];
        for(const f of m.files){
          const src=join(folder,...f.name.split("/")),to=join(prepared,...f.name.split("/"));
          await mkdir(PathUtils.parent(to));
          await IOUtils.copy(src,to,{noOverwrite:true});
          await checkSum(to,f);
        }
        await write(this.journal,{id:stamp,before,after});
        for(const n of before)await IOUtils.move(join(this.data,n),join(old,n),{noOverwrite:true});
        for(const n of after)await IOUtils.move(join(prepared,n),join(this.data,n),{noOverwrite:true});
        const afterCounts=await this.stats();
        if(compare(m.counts,afterCounts).length)fail("恢复后数量不符，已回退。");
        const consent=join(this.root,"sync.json");
        if(await exists(consent)){
          const settings=await IOUtils.readJSON(consent);
          await write(consent,{interval:settings.interval,target:settings.target,history:settings.history,automatic:false});
        }
        await this.cancel();
        await IOUtils.remove(this.journal);
        await clean(stage).catch(()=>{});
        return m;
      }catch(e){
        await this.rollback();await clean(stage).catch(()=>{});throw e;
      }
    }
    async beforeOpen(){
      await mkdir(this.root);
      await this.rollback();
      let prev=await this.readStatus().catch(()=>({}));
      let note="";
      if(await exists(this.queue)){
        try{
          const m=await this.applyQueued();
          note="恢复完成，文件及记录数量已核对。请核对内容后重新开启自动同步。";prev={...prev,before:m.counts};
        }catch(e){
          if(await exists(this.journal))throw e;
          await this.cancel();note="恢复未执行或已回退 · "+String(e.message||e);
        }
      }
      try{
        if(prev.version!==this.plugin.version&&!note){
          const names=await listFiles(this.data);
          if(names.length&&!prev.before){
            const m=await this.snapshot("upgrade",false,prev.version||"首次接管");
            prev.before=m.counts;
            note="升级前快照已保存";
          }
        }
        this.baseline=prev.before;
        this.notice=note;
        await this.saveStatus({version:this.plugin.version,before:null,note:note||prev.note||"",time:note?Date.now():prev.time||0});
      }catch(e){this.notice="升级备份失败，请检查空间 · "+String(e.message||e);Zotero.logError(e);}
    }
    afterOpen(){
      if(!this.baseline&&!this.notice)return;
      this.serial(async()=>{
        try{
          if(this.baseline){
            const current=await this.stats(),diff=compare(this.baseline,current);
            this.notice+=(diff.length?" · 数量有变化，请核对数据与备份":" · 完整性核对通过");
            await this.saveStatus({time:Date.now(),note:this.notice,beforeCheck:this.baseline,afterCheck:current,diff});
          }
        }catch(e){this.notice="完整性核对失败 · "+String(e.message||e);Zotero.logError(e);}
        if(/失败|变化|回退|恢复未/.test(this.notice))Zotero.uiReadyPromise.then(()=>this.plugin.alert(this.notice));
      });
    }
    async close(reason){
      await this.pending;
      if(typeof ADDON_UPGRADE!=="undefined"&&(reason===ADDON_UPGRADE||reason===ADDON_DOWNGRADE)){
        if((await listFiles(this.data)).length){
          const m=await this.snapshot("beforeUpdate");
          await this.saveStatus({before:m.counts});
        }
      }
    }
  };
})();
