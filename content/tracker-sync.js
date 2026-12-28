/* 研究动态只传用户资料与操作产生的记录。每个项目/条目/反馈独立形成不可覆盖的版本链。
 * 远端内容不携带用户授权、不触发文献采集、模型请求或 Zotero 条目写入。 */
var DSTrackerSync=(function(){
  const HASH=/^[a-f0-9]{64}$/,PID=/^[A-Za-z0-9_-]{1,100}$/;
  const DOI=/^10\.\d{4,9}\/[^\s<>"\\]+$/i,AX=/^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z-]+)?\/\d{7})$/i;
  const strings=["goal","progress","plan","materials","topics","methods","authors","exclude","queries","crossrefQueries",
    "fulltext","author","arxiv","issns","rss","cites","forceTerms","forceExclude"];
  const flags=["forceEnabled","forceTitle","forceAbstract","forceKeywords","forceFulltext","forceFormula",
    "vectors","openalex","searchCrossref","semantic"];
  const valid=value=>{if(!value)throw Error("研究动态同步记录格式异常。");};
  const object=v=>v&&typeof v==="object"&&!Array.isArray(v);
  function text(value,max){
    valid(typeof value==="string"&&value.length<=max&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value));
    return value;
  }
  function list(value,max,count){
    valid(Array.isArray(value)&&value.length<=count);
    return value.map(s=>text(s,max));
  }
  const lines=s=>(s||"").split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  function profile(input){
    valid(object(input));
    const data={};
    for(const k of strings)if(input[k]!=null){
      data[k]=text(input[k],262144);
      valid(lines(data[k]).length<=2048);
    }
    for(const k of flags)if(input[k]!=null){
      valid(typeof input[k]==="boolean");data[k]=input[k];
    }
    for(const [k,max] of [["days",3650],["interval",168],["aiLimit",50]])if(input[k]!=null){
      valid(Number.isSafeInteger(input[k])&&input[k]>=1&&input[k]<=max);
      data[k]=input[k];
    }
    for(const value of lines(data.rss))DSTrackerFeeds.feedURL(value);
    for(const value of lines(data.author))DSTrackerFeeds.authorFilter(value);
    for(const value of lines(data.cites))valid(DOI.test(value));
    if(data.forceEnabled)valid(lines(data.forceTerms).length&&["forceTitle","forceAbstract","forceKeywords","forceFulltext"].some(k=>data[k]!==false));
    valid(Object.keys(data).length);
    for(const [key,def] of [["days",7],["interval",6],["aiLimit",3]])data[key]??=def;
    return data;
  }

  // 最小题录。不要捎带命中片段、原始请求参数、文库 ID、来源 URL 参数或候选库。
  function paper(p){
    valid(object(p));
    const data={title:text(p.title,16384),authors:list(p.authors||[],1024,8192)};
    valid(data.title.trim());
    if(p.doi){data.doi=text(p.doi,1024).toLowerCase();valid(DOI.test(data.doi));}
    if(p.arxiv){data.arxiv=text(p.arxiv,128);valid(AX.test(data.arxiv));}
    if(p.url&&!p.doi&&!p.arxiv){
      const url=new URL(text(p.url,4096));
      valid(["http:","https:"].includes(url.protocol)&&!url.username&&!url.password);
      url.search="";url.hash="";
      data.url=url.href;
    }
    if(p.abstract)data.abstract=text(p.abstract,524288);
    if(p.journal)data.journal=text(p.journal,4096);
    if(p.date)data.date=text(p.date,64);
    if(p.keywords?.length)data.keywords=list(p.keywords,2048,512);
    return data;
  }
  function analysis(value){
    valid(object(value));
    const ai={category:text(value.category,256),reason:text(value.reason,524288)};
    if(value.evidence!=null)ai.evidence=text(value.evidence,524288);
    if(value.impact!=null)ai.impact=text(value.impact,524288);
    if(value.model!=null){
      ai.model=text(value.model,256);
      valid(!/(?:https?:\/\/|bearer\s|sk-[a-z0-9_-]{16,})/i.test(ai.model));
    }
    valid(Number.isSafeInteger(value.time)&&value.time>=0&&value.time<8640000000000000);
    ai.time=value.time;
    // 只传可回查的页码与附件 key，不同步图像、缓存或后台研读授权。
    if(value.visual){
      const visual=DSVisualRecord.clean(value.visual);
      if(visual)ai.visual=visual;
    }
    return ai;
  }
  function sanitize(event){
    valid(object(event));
    const {kind,value}=event;
    if(kind==="profile")return {kind,value:profile(value)};
    if(kind==="publication"){
      valid(object(value)&&[0,1].includes(value.ignored)&&["","likely","confirmed"].includes(value.notice));
      const ax=text(value.ax,128),doi=text(value.doi,1024).toLowerCase();
      valid(AX.test(ax)&&DOI.test(doi));
      return {kind,value:{ax,doi,ignored:value.ignored,notice:value.notice}};
    }
    const doc=paper(event.doc);
    if(kind==="analysis")return {kind,doc,value:analysis(value)};
    valid(kind==="feedback"&&["star","ignored","added",""].includes(value));
    return {kind,doc,value};
  }
  async function identify(dav,entry){
    const {kind,value,doc}=entry;
    // 同一文献被多个来源重新补充摘要时，不重复上传相同的收藏或结论。
    const mark=await dav.hash(JSON.stringify(value));
    const subject=doc?(doc.doi||doc.arxiv||doc.url||[doc.title,doc.date,doc.authors[0]]):kind==="publication"?[value.ax,value.doi]:null;
    const topic=await dav.hash(JSON.stringify([kind,subject,kind==="analysis"?mark:null]));
    return {topic,mark};
  }
  const scopeSQL="scope=:scope AND lib=:lib AND pid=:pid";
  const schema=[
    "CREATE TABLE IF NOT EXISTS tracker_sync_heads (scope TEXT,lib INTEGER,pid TEXT,topic TEXT,digest TEXT,mark TEXT,paper INTEGER,PRIMARY KEY(scope,lib,pid,topic))",
    "CREATE TABLE IF NOT EXISTS tracker_sync_events (scope TEXT,lib INTEGER,pid TEXT,digest TEXT,topic TEXT,conflict TEXT,stamp INTEGER,PRIMARY KEY(scope,lib,pid,digest))"
  ];
  function envelope(account,pid,parent,entry){
    return JSON.stringify({version:1,account,pid,parent,entry});
  }

  class TrackerTransfer {
    constructor(api,dav,pid,result){
      this.api=api;this.store=api.store;this.dav=dav;this.pid=pid;this.lib=dav.lib;this.result=result;
      this.key={scope:dav.stateKey,lib:this.lib,pid};
    }
    async index(){
      const heads=await this.store.rows("topic digest mark paper","SELECT topic,digest,mark,paper FROM tracker_sync_heads WHERE "+scopeSQL,this.key);
      const events=await this.store.rows("digest topic","SELECT digest,topic FROM tracker_sync_events WHERE "+scopeSQL,this.key);
      this.heads=new Map(heads.map(h=>[h.topic,h]));
      this.seen=new Map(events.map(e=>[e.digest,e.topic]));
    }
    async snapshot(){
      const {lib,pid,store}=this,params={lib,pid};
      const rows=await store.rows("paper data feedback",
        "SELECT m.paper,p.data,m.feedback FROM papers p JOIN matches m ON m.paper=p.id WHERE p.lib=:lib AND m.pid=:pid "+
        "AND (m.feedback!='' OR m.paper IN (SELECT paper FROM tracker_sync_heads WHERE "+scopeSQL+" AND paper IS NOT NULL))",this.key);
      const ai=await store.rows("paper data ai","SELECT h.paper,p.data,h.ai FROM ai_history h JOIN papers p ON p.id=h.paper WHERE p.lib=:lib AND h.pid=:pid",params);
      const publications=await store.rows("ax doi notice ignored","SELECT ax,doi,notice,ignored FROM publication_feedback WHERE lib=:lib AND pid=:pid",params);
      const [monitor]=await store.rows("config","SELECT config FROM monitors WHERE lib=:lib AND pid=:pid",params);
      const records=new Map();
      const add=async(raw,paper=null)=>{
        let entry;
        try{entry=sanitize(raw);}catch{this.result.skipped++;return;}
        const {topic,mark}=await identify(this.dav,entry);
        if(entry.kind==="feedback"&&!entry.value&&!this.heads.has(topic))return;
        records.set(topic,{topic,mark,entry,paper});
      };
      if(monitor)await add({kind:"profile",value:JSON.parse(monitor.config)});
      for(const r of rows)await add({kind:"feedback",doc:JSON.parse(r.data),value:r.feedback},r.paper);
      for(const r of ai){
        let value;
        try{value=JSON.parse(r.ai);}catch{this.result.skipped++;continue;}
        await add({kind:"analysis",doc:JSON.parse(r.data),value});
      }
      for(const value of publications)await add({kind:"publication",value});
      return records;
    }
    async record(event,conflict){
      const {digest,mark,paper,topic,entry}=event;
      await this.store.db.execute(
        "INSERT OR IGNORE INTO tracker_sync_events(scope,lib,pid,digest,topic,conflict,stamp) VALUES(:scope,:lib,:pid,:digest,:topic,:conflict,:stamp)",
        {...this.key,digest,topic,conflict:conflict?JSON.stringify(entry):null,stamp:Date.now()});
      this.seen.set(digest,topic);
      if(conflict)return;
      const head={topic,digest,mark,paper:entry.kind==="feedback"?paper:null};
      await this.store.db.execute("REPLACE INTO tracker_sync_heads(scope,lib,pid,topic,digest,mark,paper) VALUES(:scope,:lib,:pid,:topic,:digest,:mark,:paper)",{...this.key,...head});
      this.heads.set(topic,head);
    }
    async upload(records,files,prefix){
      for(const local of records.values()){
        const {topic,mark,entry}=local,head=this.heads.get(topic);
        const known=head&&files.has(prefix+head.digest+".json");
        if(known&&head.mark===mark)continue;
        const body=envelope(this.dav.account,this.pid,known?head.digest:"",entry);
        const digest=await this.dav.hash(body),name=prefix+digest+".json";
        this.dav.check?.();
        if(files.has(name)){
          // 仍会通过下方的下载与校验路径，绝不单凭文件名确认内容。
          if(!this.seen.has(digest))continue;
        }else{
          if(await this.dav.put(name,body))this.result.uploaded++;
          files.add(name);
        }
        this.dav.check?.();
        await this.store.write(()=>this.store.db.executeTransaction(()=>this.record({...local,digest},false)));
      }
    }
    async readRemote(files,prefix){
      const events=[];
      let size=0;
      for(const name of files){
        if(!name.startsWith(prefix)||!name.endsWith(".json"))continue;
        const digest=name.slice(prefix.length,-5);
        if(!HASH.test(digest)||this.seen.has(digest))continue;
        this.dav.check?.();
        if(size>16*1024*1024){this.result.skipped++;continue;}
        const body=await this.dav.get(name);
        if(typeof body!=="string"||body.length>16*1024*1024||await this.dav.hash(body)!==digest){this.result.skipped++;continue;}
        try{
          const value=JSON.parse(body);
          valid(value.version===1&&value.account===this.dav.account&&value.pid===this.pid);
          const parent=text(value.parent,64),entry=sanitize(value.entry);
          valid(!parent||HASH.test(parent));
          // 投影后的字段与类型必须完全一致，拒绝额外权限、密钥及原型字段。
          valid(envelope(this.dav.account,this.pid,parent,entry)===body);
          events.push({digest,parent,entry,...await identify(this.dav,entry)});size+=body.length;
        }catch{this.result.skipped++;}
      }
      return events;
    }

    async matchPaper(doc){
      // 远端只可定位已有题录或新增一条。不得用远端元数据把两个本机版本合并或改写题名。
      const keys=DSTrackerStore.aliases(doc),{lib,pid,store}=this;
      const candidates=await store.rows("id data","SELECT id,data FROM papers WHERE lib=:lib AND id IN "+
        "(SELECT paper FROM aliases WHERE lib=:lib AND alias IN (:a,:b,:c,:d))",
        {lib,a:keys[0],b:keys[1]||"",c:keys[2]||"",d:keys[3]||""});
      const certain=candidates.filter(r=>{
        const p=JSON.parse(r.data);
        if(!DSTrackerStore.compatible(p,doc))return false;
        const ids=DSTrackerStore.aliases(p);
        if(keys.some(k=>/^[adu]:/.test(k)&&ids.includes(k)))return true;
        return p.title===doc.title&&p.date===doc.date&&p.authors?.[0]===doc.authors[0];
      });
      if(candidates.length&&certain.length!==1)return null;
      const data=doc.arxiv&&!doc.doi?{...doc,url:"https://arxiv.org/abs/"+doc.arxiv}:doc;
      const paper=certain[0]?.id||await store.upsert(lib,data,"跨设备同步");
      await store.db.execute("INSERT OR IGNORE INTO matches(pid,paper,revision,generation,level,score,detail) "+
        "VALUES(:pid,:paper,0,'dav','archive',0,:detail)",{pid,paper,detail:JSON.stringify({
          category:"同步题录",reasons:["其他设备保存的题录，本机重筛后更新匹配依据。"]})});
      return paper;
    }
    async apply(event,current){
      const {store,pid,lib}=this,{kind,value,doc}=event.entry;
      if(kind==="profile"){
        const [local]=await store.rows("lib config","SELECT lib,config FROM monitors WHERE pid=:pid",{pid});
        if(local&&local.lib!==lib)return false;
        const old=local?JSON.parse(local.config):{};
        // 不把别处新增的检索内容交给本机已授权的自动任务。保留旧设置及远端副本，等待本人核对。
        if(local&&(!current||old.enabled||old.background||old.automaticAI||old.pubAuto))return false;
        const cfg={days:7,interval:6,aiLimit:3,...value,enabled:false,automaticAI:false,pubAuto:false,
          background:false,forceOnline:false,pubAll:false,notify:false,forceNotify:false,modified:Date.now()};
        if(old.keys)cfg.keys=old.keys;
        if(old.model)cfg.model=old.model;
        await store.db.execute("REPLACE INTO monitors(pid,lib,config,enabled) VALUES(:pid,:lib,:config,0)",{pid,lib,config:JSON.stringify(cfg)});
        return true;
      }
      if(kind==="publication"){
        if(!current){
          const [present]=await store.rows("ignored","SELECT ignored FROM publication_feedback WHERE lib=:lib AND pid=:pid AND ax=:ax AND doi=:doi",
            {lib,pid,ax:value.ax,doi:value.doi});
          if(present)return false;
        }
        await store.db.execute("REPLACE INTO publication_feedback(lib,pid,ax,doi,ignored,notice) VALUES(:lib,:pid,:ax,:doi,:ignored,:notice)",{lib,pid,...value});
        return true;
      }
      const paper=await this.matchPaper(doc);
      if(!paper)return false;
      if(kind==="feedback"){
        const [found]=await store.rows("feedback","SELECT feedback FROM matches WHERE pid=:pid AND paper=:paper",{pid,paper});
        if(found.feedback&&found.feedback!==value&&current?.paper!==paper)return false;
        await store.db.execute("UPDATE matches SET feedback=:feedback WHERE pid=:pid AND paper=:paper",{pid,paper,feedback:value});
        event.paper=paper;
      }else{
        // 研读结论来自另一台设备，仅归入历史。绝不替换此处对应题录版本的当前结论。
        await store.db.execute("INSERT OR IGNORE INTO ai_history(pid,paper,stamp,ai) VALUES(:pid,:paper,:stamp,:ai)",
          {pid,paper,stamp:value.time,ai:JSON.stringify(value)});
      }
      return true;
    }
    async importChanges(events){
      const {store}=this;
      await store.write(()=>store.db.executeTransaction(async()=>{
        this.dav.check?.();
        // 下载期间用户可能继续修改。提交前在同一事务重新读取，判断共同祖先，不以设备时钟决定胜负。
        const records=await this.snapshot();
        const pending=new Map(events.map(e=>[e.digest,e])),children=new Map(),queue=[];
        for(const e of events){
          if(!e.parent||this.seen.has(e.parent))queue.push(e);
          else{
            if(!children.has(e.parent))children.set(e.parent,[]);
            children.get(e.parent).push(e);
          }
        }
        for(const event of queue){
          const {parent,digest,topic,mark}=event;
          if(parent&&this.seen.get(parent)!==topic)continue;
          const current=records.get(topic),head=this.heads.get(topic);
          const same=current?.mark===mark;
          const branched=parent!==(head?.digest||"");
          const edited=current?.mark!==head?.mark;
          let conflict=false;
          if(same){
            event.paper=current.paper;
          }else if(branched||edited||!await this.apply(event,current)){
            conflict=true;this.result.conflicts++;
          }else{
            records.set(topic,event);
            this.result.downloaded++;
          }
          await this.record(event,conflict);
          pending.delete(digest);
          if(children.has(digest))queue.push(...children.get(digest));
        }
        this.result.skipped+=pending.size;
        this.dav.check?.();
      }));
    }
    async run(files){
      const prefix="r1."+await this.dav.hash(this.pid)+".";
      const records=await this.store.write(async()=>{await this.index();return this.snapshot();});
      await this.upload(records,files,prefix);
      const events=await this.readRemote(files,prefix);
      if(!events.length)return;
      this.dav.check?.();
      if(this.api.jobs.has(this.pid)){this.result.skipped+=events.length;return;}
      // 拉取过程中项目可能在其他窗口被删除，不再补写已删除的监视器。
      const projects=this.api.plugin?.projects;
      const apply=async()=>{
        if(projects?.record)await projects.record(this.lib,this.pid);
        await this.importChanges(events);
      };
      if(projects?.enqueue)await projects.enqueue(apply);else await apply();
      this.api.progress?.({lib:this.lib,pid:this.pid},"跨设备同步已更新本机研究动态。",true);
    }
  }

  return class DSTrackerSync {
    constructor(plugin){this.plugin=plugin;}
    async run(dav){
      valid(/^[1-9]\d*$/.test(dav.account)&&Number.isSafeInteger(dav.lib)&&dav.lib>0&&HASH.test(dav.stateKey));
      dav.check?.();
      if(typeof Zotero!=="undefined"&&Zotero.Users){
        valid(String(Zotero.Users.getCurrentUserID())===dav.account&&Zotero.Libraries.userLibraryID===dav.lib);
      }
      const result={uploaded:0,downloaded:0,conflicts:0,skipped:0};
      const api=this.plugin.tracker;
      await api.ready();
      const store=api.store;
      await store.write(async()=>{for(const sql of schema)await store.db.execute(sql);});
      const files=new Set(await dav.list());
      const projects=await this.plugin.projects.list(dav.lib);
      for(const project of projects){
        dav.check?.();
        if(!PID.test(project.id)||api.jobs.has(project.id)){result.skipped++;continue;}
        await new TrackerTransfer(api,dav,project.id,result).run(files);
      }
      return result;
    }
  };
})();
