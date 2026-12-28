/* 研究动态：网络采集、项目匹配和模型阅读相互独立。只有已保存且开启的项目会定时联网。 */
var DSTracker = (function () {
  const DAY=86400000, HOUR=3600000;
  const day = ms => new Date(ms).toISOString().slice(0,10);
  const names = {arxiv:"arXiv",crossref:"Crossref",openalex:"OpenAlex",cites:"引用",author:"作者追踪",fulltext:"全文索引",semantic:"Semantic Scholar",rss:"订阅"};
  const lines = v => [...new Set(String(v||"").split(/\r?\n/).map(q=>q.trim()).filter(Boolean))];
  const nap = t=>new Promise(r=>setTimeout(r,t));
  const sourceName = s => names[s.kind]+" · "+s.value;
  function seedsOf(project){
    const byKey=new Map((project.allVersions||project.selection).map(p=>[p.key,p.id]));
    return project.selection.map(p=>{
      const item=Zotero.Items.get(p.id);if(!item)return null;
      const s=DSTrackerImport.seed(item);
      s.preprints=(project.publicationPairs||[]).filter(v=>v.target===p.key)
        .map(v=>DSTrackerImport.identifiers(Zotero.Items.get(byKey.get(v.source))).arxiv).filter(Boolean);
      return s;
    }).filter(p=>p?.title);
  }
  const forceFields=["forceEnabled","forceTerms","forceExclude","forceTitle","forceAbstract","forceKeywords","forceFulltext","forceFormula","forceOnline"];
  const forceDefaults={forceEnabled:false,forceTerms:"",forceExclude:"",forceTitle:true,forceAbstract:true,forceKeywords:true,
    forceFulltext:true,forceFormula:true,forceNotify:true,forceOnline:false};
  function sources(cfg) {
    const list = [];
    const force=cfg.forceOnline?DSTrackerMatch.forceTerms(cfg):[];
    const queries=[...force,cfg.queries].join("\n");
    for(const kind of ["arxiv","rss","crossref","openalex","semantic","cites","fulltext","author"]) {
      const terms = ["semantic","openalex"].includes(kind) ? (cfg[kind]?queries:"") :
        kind==="crossref"? [cfg.searchCrossref?(cfg.crossrefQueries?.trim()||queries):"",cfg.issns].join("\n"):
        kind==="fulltext"&&cfg.openalex&&cfg.forceFulltext!==false?[...force,cfg.fulltext].join("\n"):cfg[kind];
      for (const value of lines(terms)) list.push({kind,value});
    }
    return list.sort((a,b)=>Number(force.includes(b.value))-Number(force.includes(a.value)));
  }
  function credentials(key,encrypt) {
    const w=Zotero.getMainWindow();
    const sdr=w.Cc["@mozilla.org/security/sdr;1"].getService(w.Ci.nsISecretDecoderRing);
    return encrypt?sdr.encryptString(encodeURIComponent(key)):decodeURIComponent(sdr.decryptString(key));
  }
  const docKey = p => DSTrackerStore.aliases(p).filter(k=>!k.startsWith("r:"));
  function generation(config,seeds) {
    const itemInfo = seeds.map(s=>[s.doi,s.arxiv,s.title,s.authors,s.abstract,...(s.preprints||[])]);
    const input=JSON.stringify([config.modified,itemInfo,...(config.forceEnabled?forceFields.map(k=>config[k]):[])]);
    let hash=2166136261;
    for(let i=0;i<input.length;i++)hash=Math.imul(hash^input.charCodeAt(i),16777619);
    return "1."+hash;
  }
  function vectorScore(encoder,subjects) {
    if(!encoder)return ()=>0;
    const vectors=subjects.filter(Boolean).map(t=>encoder.encode(t.slice(0,3200))).filter(Boolean);
    return p=>{
      const v=encoder.encode((p.title+" "+p.title+" "+(p.abstract||"")).slice(0,3200));
      if(!v)return 0;
      let max=0;
      for(const q of vectors){
        let dot=0;
        for(let i=0;i<v.length;i++)dot+=v[i]*q[i];
        max=Math.max(max,dot);
      }
      return Math.min(max,1);
    };
  }
  function windowFor(state,kind,now,days) {
    if(state.range)return state.range;
    let depth = !state.ok ? days : 2;
    if(state.ok && now-state.week>=7*DAY)depth=Math.max(depth,30);
    if(state.ok && now-state.month>=30*DAY)depth=Math.max(depth,180);
    if(kind==="cites" && state.ok && now-state.quarter>=90*DAY)depth=Math.max(depth,3650);
    const start=Math.min(now-depth*DAY,state.ok?state.ok-DAY:now);
    return {from:day(start),until:day(now),depth,cursor:null,count:0,started:now};
  }
  return class DSTracker {
    constructor(plugin) {
      this.plugin=plugin;
      this.importer=new DSTrackerImport(plugin);
      this.store=new DSTrackerStore();
      this.publications=new DSPublications(this);
      this.feeds=new DSTrackerFeeds({
        request:(...args)=>this.request(...args),parseXML:s=>new DOMParser().parseFromString(s,"application/xml")
      });
      this.jobs=new Map();
      this.drafts=new Map();
      this.tail=Promise.resolve();
      this.watchers=new Set();
      this.hosts=new Map();this.requests=new Set();
    }
    start() {
      Zotero.uiReadyPromise.then(()=>{
        if(this.closed)return;
        const tick=()=>this.tick().catch(e=>Zotero.logError(e));
        this.startTimer=setTimeout(tick,18000);
        this.timer=setInterval(tick,5*60000);
      });
    }
    ready() {
      if(!this.opening)this.opening=this.store.init().catch(async e=>{await this.store.db?.close().catch(()=>{});this.opening=null;throw e;});
      return this.opening;
    }
    async shutdown() {
      this.closed=true; clearTimeout(this.startTimer);clearInterval(this.timer);
      for(const job of this.jobs.values())job.cancelled=true;
      for(const req of this.requests)req.abort();this.reviewAbort?.abort();
      await this.tail;
      await this.opening?.catch(()=>{});
      await this.store.pending;
      await this.store.db?.close();
    }
    open(lib,id) {
      this.plugin.registerChrome();
      const name="zoterodeepseek-track-"+lib;
      const w=Services.ww.getWindowByName(name,null);
      if(w&&!w.closed){ w.focus(); if(id)w.__trackSelect?.(id); return; }
      this.plugin._windowArgs.set(name,{lib,id});
      Services.ww.openWindow(null,"chrome://zdsfinal/content/windows/tracker.xhtml",name,
        "chrome,centerscreen,resizable=yes,width=1150,height=775",null);
    }
    async project(lib,pid) {
      const project=await this.plugin.projects.load(lib,pid);
      const seeds=seedsOf(project);
      await this.ready();
      const saved=await this.store.config(pid);
      const draft=DSTrackerMatch.suggest(seeds,project.title);
      const research=project.links.map(r=>r.title).filter(Boolean);
      const profile=saved || {...draft,goal:project.title,progress:"",plan:"",enabled:false,
        notify:true,openalex:true,interval:6,days:7,aiLimit:3,arxiv:"",rss:"",cites:"",issns:"",vectors:true};
      const info = {project,seeds,draft,profile:{...forceDefaults,...profile},research,saved:!!saved};
      return info;
    }
    sources(profile){return sources(profile).map(sourceName);}
    save(lib,pid,values,keys) {
      // 与项目回收操作串行，避免旧设置窗口在暂停之后重新启用自动任务。
      const work=()=>this.saveProfile(lib,pid,values,keys);
      return this.plugin.projects.enqueue?this.plugin.projects.enqueue(work):work();
    }
    async saveProfile(lib,pid,values,keys) {
      if(this.jobs.has(pid))throw Error("请先停止该项目正在进行的检查。");
      await this.plugin.projects.record(lib,pid);
      const old=await this.store.config(pid);
      const profile={...values,modified:Date.now(),keys:{...(old?.keys||{})}};
      for(const [k,v] of Object.entries(keys||{})){
        if(v==="-")delete profile.keys[k];
        else if(v)profile.keys[k]=credentials(v,true);
      }
      // 修改检查频率、密钥或来源时无需作废此前的 AI 摘录，也不必重算所有语义分数。
      const inputKeys=["materials","topics","methods","authors","queries","exclude","goal","progress","plan","cites","fulltext","author","vectors"];
      if(old&&inputKeys.every(k=>old[k]===profile[k]))profile.modified=old.modified;
      if(profile.forceEnabled){
        const terms=DSTrackerMatch.forceTerms(profile);
        if(!terms.length)throw Error("请在「关键词强制追踪」中填写至少一个关键词。");
        if(!["forceTitle","forceAbstract","forceKeywords","forceFulltext"].some(k=>profile[k]!==false))throw Error("请至少选择一个关键词匹配范围。");
      }
      if(profile.automaticAI){
        if(!profile.queries?.trim())throw Error("自动研读需要填写公开检索词。");
        if(!Number.isInteger(profile.aiLimit)||profile.aiLimit<1||profile.aiLimit>50)throw Error("自动研读上限可设置为每天 1–50 篇。");
        const model=this.activeModel();
        if(model.baseUrl!==values.model?.baseUrl||model.model!==values.model?.model||model.id!==values.model?.id)throw Error("模型配置有变化，请再次确认。");
        profile.model=model;
        // 旧的自动研读授权只覆盖公开题录。图页授权由本机同时核验模型及项目设置。
        if(values.model?.visualConsent===true&&this.automaticImages(model)){
          model.visualConsent={provider:this.plugin.api.profileInfo(model.id).provider||""};
        }
      }
      if(profile.enabled&&!profile.pubAuto&&!sources(profile).length)throw Error("请先填写至少一个订阅源或启用一组检索词。");
      if(!Number.isInteger(profile.days)||profile.days<1||profile.days>3650||
        !Number.isInteger(profile.interval)||profile.interval<1||profile.interval>168)throw Error("首次回查 1–3650 天，检查间隔 1–168 小时。");
      for(const s of sources(profile)){
        if(s.kind==="rss")DSTrackerFeeds.feedURL(s.value);
        if(s.kind==="author")DSTrackerFeeds.authorFilter(s.value);
        if(s.kind==="cites"&&!/^10\.\d{4,9}\/\S+$/i.test(s.value))throw Error("引用追踪请填 DOI，每行一个，例如 10.1038/s41586-023-06977-7。");
      }
      await this.store.save(pid,lib,profile);
      await this.writeSnapshots(lib);
      return profile;
    }
    async tick() {
      if(this.closed||this.ticking||!Zotero.getMainWindow())return;
      this.ticking=true;
      try{
        await this.ready();
        for(const {lib,pid,config} of await this.store.rows("lib pid config","SELECT * FROM monitors WHERE enabled=1")){
          if(this.closed||this.jobs.has(pid))continue;
          if(!(await this.plugin.projects.list(lib)).some(p=>p.id===pid))continue;
          const cfg=JSON.parse(config);
          if(cfg.nextCheck>Date.now())continue;
          this.run(lib,pid,"auto").catch(e=>Zotero.logError(e));
        }
      } finally {this.ticking=false;}
    }
    progress(job,msg,done=false) {
      job.msg=msg;
      for(const fn of this.watchers){try{fn(job.pid,msg,done);}catch{}}
    }
    stop(pid) {
      const job=this.jobs.get(pid);if(!job)return;
      job.cancelled=true;
      if(this.running===job){for(const req of this.requests)req.abort();this.reviewAbort?.abort();}
    }
    check(){
      if(this.closed || this.running?.cancelled)throw Error("已停止。已提交的页面保留，下次继续。");
    }
    async request(url,opts={}) {
      const u=new URL(url);
      if(u.protocol!=="https:"||u.username||u.password)throw Error("只允许公开 HTTPS 数据源。");
      const host=u.hostname;
      const last=this.hosts.get(host)||0;
      if(Date.now()-last<1050)await nap(1050-Date.now()+last);
      this.check();this.hosts.set(host,Date.now());
      return new Promise((resolve,reject)=>{
        const xhr=new XMLHttpRequest({mozAnon:true});
        this.requests.add(xhr);
        xhr.open("GET",url,true);xhr.timeout=40000;
        xhr.onprogress=e=>{ if(e.loaded>64*1024*1024)xhr.abort(); };
        for(const [k,v] of Object.entries(opts.headers||{}))xhr.setRequestHeader(k,v);
        if(Object.keys(opts.headers||{}).length || !/^(?:oaipmh\.arxiv\.org|api\.(?:crossref|openalex|semanticscholar)\.org)$/.test(host)) {
          // 身份验证只发送给原服务，避免跨站跳转携带令牌。
          xhr.channel.QueryInterface(Zotero.getMainWindow().Ci.nsIHttpChannel).redirectionLimit=0;
        }
        xhr.onload=()=>xhr.status>=200&&xhr.status<300?resolve(xhr.responseText):reject(Error(host+" · HTTP "+xhr.status));
        xhr.onerror=()=>reject(Error(host+" · 网络连接失败"));
        xhr.ontimeout=()=>reject(Error(host+" · 40 秒超时"));
        xhr.onabort=()=>reject(Error("请求已停止"));
        xhr.onloadend=()=>this.requests.delete(xhr);
        xhr.send();
      });
    }
    run(lib,pid,mode="sync"){
      if(this.plugin.projects.changing?.has(lib+"/"+pid))return Promise.reject(Error("项目已变动，请刷新后再试。"));
      if(this.jobs.has(pid))return this.jobs.get(pid).promise;
      const job={lib,pid,mode};
      this.jobs.set(pid,job);
      this.progress(job,"等待检查…");
      job.promise=this.tail.then(async()=>{
        this.running=job;
        try{
          this.check();
          const result=await this.refresh(job);
          this.progress(job,result,true);
          return result;
        }catch(e){
          this.progress(job,e.message,true);throw e;
        }finally{
          this.running=null;
          this.jobs.delete(pid);
        }
      });
      this.tail=job.promise.catch(()=>{});
      return job.promise;
    }

    async pull(job,cfg,source){
      const {lib,mode}=job,name=sourceName(source),now=job.historyStart||Date.now();
      const state=await this.store.state(lib,name);
      if(mode==="auto"&&state.retry>now)return "failed";
      if(mode==="auto"&&!state.range&&state.ok+cfg.interval*HOUR>now)return "ok";
      let range=windowFor(state,source.kind,now,cfg.days);
      if(mode==="history"&&source.kind!=="rss"){
        range=windowFor({},source.kind,now,cfg.days);
        if(state.range && state.range.from<range.from)range.from=state.range.from;
      }
      this.progress(job,name+" · "+range.from+" 至 "+range.until+" · 已取 "+range.count+" 条");
      let page;
      try {
        const key=cfg.keys?.[["cites","author","fulltext"].includes(source.kind)?"openalex":source.kind];
        page=await this.feeds.pull({...source,key:key?credentials(key,false):""},{...range,limit:100});
        this.check();
      }catch(e){
        this.check();
        const error=String(e.message||"未收到有效数据").slice(0,260);
        if(/badResumptionToken|HTTP 40[04]|cursor|续页|上一页/i.test(error)){
          range={...range,cursor:null,count:0};
        }
        Object.assign(state,{range,error,attempt:now,failures:(state.failures||0)+1});
        state.retry=now+Math.min(360,5*2**Math.min(7,state.failures-1))*60000;
        await this.store.write(()=>this.store.checkpoint(lib,name,state,error));
        return "failed";
      }
      const count=range.count+page.papers.length;
      const msg=(page.next?"待续页":"完成")+" · "+count+(page.total!=null?" / "+page.total:"")+" 条";
      Object.assign(state,{attempt:now,error:"",failures:0,retry:0,count,total:page.total??null,
        from:range.from,until:range.until,range:page.next?{...range,count,cursor:page.next}:null});
      if(!page.next){
        if(!state.ok||range.depth>=30)state.week=now;
        if(!state.ok||range.depth>=180)state.month=now;
        if(!state.ok||range.depth>=3650)state.quarter=now;
        state.ok=range.started;
      }
      this.progress(job,name+" · 保存 "+page.papers.length+" 条题录");
      await this.store.page(lib,name,page.papers,state,range.from+" – "+range.until+" · "+msg);
      return page.next?"more":"ok";
    }

    async refresh(job) {
      const {lib,pid,mode}=job;
      const {project,seeds,profile:cfg,saved}=await this.project(lib,pid);
      this.check();
      if(!saved)throw Error("请先保存研究档案与来源。");
      if(mode==="auto"&&!cfg.enabled)return "自动更新已暂停";
      let pubMsg="";
      if(mode==="publications" || (mode!=="local"&&cfg.pubAuto)){
        try{
          pubMsg=await this.publications.poll(job,project,cfg,cfg.keys?.openalex?credentials(cfg.keys.openalex,false):"");
        }catch(e){
          this.check();
          if(mode==="publications")throw e;
          Zotero.logError(e);pubMsg="发表追踪失败，请在发表追踪页重试";
        }
        if(mode==="publications")return pubMsg;
        this.progress(job,"已完成发表追踪 · "+pubMsg);
      }
      let backlog=[],failed=0;
      if(mode!=="local"){
        const list=sources(cfg);
        if(!list.length&&!cfg.pubAuto)throw Error("先在「追踪设置」中添加一个来源。");
        await this.consumeSnapshots(lib,list);
        backlog=list;
        if(mode==="history")job.historyStart=Date.now();
        // 每个平台单独排队，平台之间并行。分页与检查点仍在同一个本地事务内顺序提交。
        for(let round=0;round<3 && backlog.length;round++){
          const next=[];
          const lanes=new Map();
          for(const s of backlog){
            const lane=["cites","fulltext","author"].includes(s.kind)?"openalex":s.kind;
            if(!lanes.has(lane))lanes.set(lane,[]);
            lanes.get(lane).push(s);
          }
          const tasks=await Promise.allSettled([...lanes.values()].map(async queue=>{
            for(const source of queue){
              this.check();
              const result=await this.pull(round && mode==="history"?{...job,mode:"sync"}:job,cfg,source);
              if(result==="more")next.push(source);
              if(result==="failed")failed++;
            }
          }));
          for(const task of tasks)if(task.status==="rejected")throw task.reason;
          backlog=next;
          if(mode==="history"&&round===0&&backlog.length&&cfg.forceEnabled){
            const early=await this.rank(job,cfg,seeds);
            job.early=early;
            this.progress(job,"首轮匹配完成 · 可查看关键词命中，继续采集后续页");
          }
        }
      }
      this.check();
      let {checked,high,warning}=await this.rank(job,cfg,seeds);
      if(job.early){checked+=job.early.checked;high+=job.early.high;}
      const forceNotice=mode==="local"?0:await this.alertKeywords(job,cfg,project.title);
      if(cfg.automaticAI && mode!=="local"&&mode!=="history"){
        try{ warning+=await this.autoReview(job,cfg); }
        catch(e){
          this.check();warning+=" · 自动研读已暂停，"+(e.code==="PROFILE"?"请核对模型设置":"请手动研读核对接口");
          await this.store.write(()=>this.store.checkpoint(lib,"自动研读",{error:true},"调用失败，暂停并保留本地结果。"));
          cfg.automaticAI=false;
        }
      }
      this.check();
      if(mode!=="local"){
        cfg.nextCheck=Date.now()+(backlog.length||failed?5*60000:cfg.interval*HOUR);
        cfg.lastRun=Date.now();
        await this.store.save(pid,lib,cfg);
      }
      if(high&&cfg.notify&&mode!=="local"){
        try {
          const win=new Zotero.ProgressWindow({closeOnClick:true});
          win.changeHeadline("研究动态 · "+project.title);
          win.addDescription(high+" 篇新增或更新的高度相关论文。打开「工具 → DeepSeek 助手 → 研究动态」查看。");
          win.show();win.startCloseTimer(9000);
        }catch(e){Zotero.logError(e);}
      }
      return "本次匹配 "+checked+" 条"+(cfg.forceEnabled?"，新关键词提醒 "+forceNotice+" 篇":"")+"，其他高度相关更新 "+high+" 篇"+
        (failed?" · "+failed+" 个来源失败，查看采集记录":"")+
        (backlog.length?" · "+backlog.length+" 个来源待续页，"+(cfg.enabled?"5 分钟后继续":"请再次检查"):"")+warning+(pubMsg?" · "+pubMsg:"");
    }

    async alertKeywords(job,cfg,title){
      if(!cfg.forceEnabled||cfg.forceNotify===false)return 0;
      const {pid,lib}=job;
      const hits=await this.store.rows("id data detail",
        "SELECT p.id,p.data,m.detail FROM matches m JOIN papers p ON p.id=m.paper WHERE m.pid=:pid AND p.lib=:lib "+
        "AND m.level='high' AND m.feedback NOT IN ('ignored','added') AND "+DSTrackerStore.flag("force")+
        " AND instr(m.detail,'\"known\":true')=0 AND NOT EXISTS (SELECT 1 FROM keyword_alerts k WHERE k.pid=m.pid AND k.paper=m.paper) ORDER BY p.seen DESC",{pid,lib});
      if(!hits.length)return 0;
      this.check();
      const first=JSON.parse(hits[0].data);
      const terms=[...new Set(hits.flatMap(r=>JSON.parse(r.detail).force.terms))].slice(0,4);
      try{
        const win=new Zotero.ProgressWindow({closeOnClick:true});
        win.changeHeadline("关键词命中 · "+title+" · "+hits.length+" 篇");
        win.addDescription(terms.join("、")+" · "+first.title.slice(0,105)+(hits.length>1?" 等":"")+"。在「研究动态 → 新论文 → 关键词命中」查看。");
        win.show();win.startCloseTimer(11000);
      }catch(e){Zotero.logError(e);return 0;}
      await this.store.write(()=>this.store.db.executeTransaction(async()=>{
        const stamp=Date.now();
        await this.store.db.executeCached("INSERT OR IGNORE INTO keyword_alerts(pid,paper,stamp) VALUES(:pid,:id,:stamp)",
          hits.map(r=>({pid,id:r.id,stamp})));
        await this.store.checkpoint(lib,"关键词命中 · "+pid,{attempt:stamp,count:hits.length},"单独提醒 "+hits.length+" 篇");
      }));
      return hits.length;
    }

    // 只查同库、标识一致、已有索引的 PDF。全文不进入公共候选库或模型请求。
    async localTexts(lib,cfg){
      const skip=async()=>[];
      if(!cfg.forceEnabled||cfg.forceFulltext===false||!Zotero.FullText?.getItemCacheFile)return skip;
      const lookup=new Map();
      let n=0;
      for(const item of await Zotero.Items.getAll(lib,true,false)){
        if(++n%180===0){this.check();await nap(0);}
        if(item?.libraryID!==lib||item.deleted||!item.isRegularItem())continue;
        const ref=DSTrackerImport.identifiers(item);
        const keys=[ref.doi&&"d:"+ref.doi,ref.arxiv&&"a:"+ref.arxiv].filter(Boolean);
        for(const key of keys){
          if(!lookup.has(key))lookup.set(key,[]);
          lookup.get(key).push({ref,item});
        }
      }
      return async p=>{
        const texts=[],seen=new Set();
        for(const key of docKey(p))for(const {ref,item} of lookup.get(key)||[]){
          if(seen.has(item.id)||item.deleted||!DSTrackerStore.compatible(ref,p))continue;
          seen.add(item.id);
          for(const id of item.getAttachments()){
            this.check();
            const a=Zotero.Items.get(id);
            if(!a||a.deleted||!a.isPDFAttachment())continue;
            try{
              const path=Zotero.FullText.getItemCacheFile(a).path;
              const text=await IOUtils.readUTF8(path);
              if(text)texts.push(text);
            }catch{} // 未创建索引的附件保留原有的题录匹配。
          }
        }
        return texts;
      };
    }

    async rank(job,cfg,seeds) {
      const {pid,lib}=job;
      // 兼容加载后从旧版快照恢复的当前结果，重算分数前写入独立研读历史。
      await this.store.write(()=>this.store.archiveCurrent());
      const starred=await this.store.rows("data","SELECT p.data FROM matches m JOIN papers p ON p.id=m.paper WHERE pid=:pid AND p.lib=:lib AND feedback='star' ORDER BY p.id DESC LIMIT 40",{pid,lib});
      const examples=starred.map(row=>JSON.parse(row.data));
      const gen=generation(cfg,seeds), feedbackGen=generation({modified:0},examples);
      const core=[...seeds,...examples.map(({title,abstract,authors})=>({title,abstract,authors})),...lines(cfg.cites).map(doi=>({doi,title:"",authors:[]}))];
      // 题名可重合，按别名找候选后还需核对正式 DOI 和预印本号。
      const known=new Map(),pairs=new Map(),published=new Set();
      for(const seed of seeds)for(const ax of seed.preprints||[]){pairs.set(ax,seed.doi);published.add(seed.doi);}
      for(const seed of seeds)for(const key of docKey(seed)){
        if(!known.has(key))known.set(key,[]);
        known.get(key).push(seed);
      }
      const classify=DSTrackerMatch.compile(cfg,core);
      const readTexts=await this.localTexts(lib,cfg);
      const forceQuery=new Set(lines(cfg.fulltext));
      if(cfg.openalex&&cfg.forceOnline&&cfg.forceFulltext!==false)for(const term of DSTrackerMatch.forceTerms(cfg))forceQuery.add(term);
      const activeTerms=DSTrackerMatch.forceTerms(cfg);
      let encoder,warning="",high=0,checked=0,last=0;
      if(cfg.vectors) {
        try {encoder=await this.plugin.library.vectors.load();}
        catch {warning=" · 内置向量加载失败，本次按关键词匹配";}
      }
      const version=gen+(encoder?".vectors":".plain")+":"+feedbackGen;
      const similarity=vectorScore(encoder,[
        [cfg.materials,cfg.topics,cfg.methods,cfg.goal].join(" "),
        [cfg.progress,cfg.plan].filter(Boolean).join(" "),
        seeds.map(p=>p.title).join(" "),examples.map(p=>p.title).join(" ")
      ]);
      const assured=new Set(sources(cfg).filter(s=>["author","fulltext"].includes(s.kind)).map(sourceName));
      while(true) {
        this.check();
        const rows=await this.store.rows("id data revision previous oldgen",
          "SELECT p.id,p.data,p.revision,m.revision AS previous,m.generation AS oldgen FROM papers p LEFT JOIN matches m ON m.paper=p.id AND m.pid=:pid "+
          "WHERE p.lib=:lib AND p.id>:last AND (m.paper IS NULL OR m.generation!=:version OR m.revision!=p.revision"+
          (job.mode==="local"&&cfg.forceEnabled&&cfg.forceFulltext!==false?" OR 1=1":"")+") ORDER BY p.id LIMIT 90",
          {pid,lib,last,version});
        if(!rows.length)break;
        const batch=[];
        for(const row of rows){
          const p=JSON.parse(row.data);
          if(activeTerms.length&&cfg.forceFulltext!==false){
            const fromSources=(p.sources||[]).filter(s=>s.startsWith("全文索引 · ")).map(s=>s.slice("全文索引 · ".length));
            p.fulltextQueries=[...new Set([...(p.fulltextQueries||[]),...fromSources])].filter(q=>forceQuery.has(q));
            p.fulltextSnippets=await readTexts(p);
          }
          const detail=classify(p,similarity(p));
          const matched=p.sources?.find(label=>assured.has(label));
          if(matched&&!detail.forceExcluded&&!detail.force?.confirmed){
            detail.reasons.unshift("专门追踪命中 · "+matched+"（需核对原文）");
            if(detail.score<40){
              detail.level="related";detail.score=40;
              detail.category=matched.startsWith("作者")?"团队动态":"全文索引";
            }
          }
          const ax=p.arxiv||p.doi?.match(/^10\.48550\/arxiv\.(.+)$/i)?.[1];
          const linkedPre=ax&&pairs.has(ax)&&(!p.doi||/^10\.48550\/arxiv\./i.test(p.doi));
          const linkedPub=p.doi&&published.has(p.doi);
          if(detail.forceExcluded){
            if(linkedPre)detail.level="shadow";
          }else if(linkedPre||linkedPub){
            detail.known=true;detail.level=linkedPre?"shadow":"archive";
            detail.category="已关联版本";
            detail.reasons.unshift("项目已按正式版归为同一篇研究。");
          }else if(docKey(p).some(k=>known.get(k)?.some(s=>DSTrackerStore.compatible(s,p)))){
            detail.known=true;
            if(!p.change){
              detail.level="archive";
              detail.category="项目已有";
              detail.reasons.unshift("项目已关联该文献");
            }else{
              detail.level="high";
              detail.category="版本更新";
            }
          }
          if(detail.level==="high"&&!detail.force?.confirmed&&row.previous!==row.revision)high++;
          batch.push({pid,id:row.id,revision:row.revision,version,level:detail.level,score:detail.score,detail:JSON.stringify(detail)});
          last=row.id;checked++;
          if(checked%20===0){this.check();await nap(0);}
        }
        this.progress(job,"在本机匹配项目 · "+checked+" 篇");
        await this.store.write(()=>this.store.db.executeCached(
          "INSERT INTO matches(pid,paper,revision,generation,level,score,detail) VALUES(:pid,:id,:revision,:version,:level,:score,:detail) "+
          "ON CONFLICT(pid,paper) DO UPDATE SET revision=excluded.revision,generation=excluded.generation,level=excluded.level,score=excluded.score,detail=excluded.detail,"+
          "ai=CASE WHEN matches.revision=excluded.revision AND substr(matches.generation,1,instr(matches.generation,':'))=substr(excluded.generation,1,instr(excluded.generation,':')) THEN matches.ai ELSE NULL END,"+
          "feedback=CASE WHEN matches.feedback='added' AND matches.revision!=excluded.revision AND excluded.level='high' THEN '' ELSE matches.feedback END",batch));
      }
      return {high,checked,warning};
    }

    async snapshots(lib){
      const urls=new Set();
      const existing=new Set((await this.plugin.projects.list(lib)).map(p=>p.id));
      for(const {pid,config} of await this.store.rows("pid config","SELECT pid,config FROM monitors WHERE lib=:lib AND enabled=1",{lib})){
        const cfg=JSON.parse(config);
        if(!cfg.background||!existing.has(pid))continue;
        for(const s of sources(cfg)){
          if(s.kind==="rss")urls.add(s.value);
          if(s.kind==="arxiv"&&/^[a-z0-9.-]+$/i.test(s.value))urls.add("https://rss.arxiv.org/rss/"+s.value);
        }
      }
      return [...urls];
    }
    writeSnapshots(lib) {
      const work=(this.feedWrites||Promise.resolve()).then(async()=>{
        const path=PathUtils.join(Zotero.DataDirectory.dir,"zotero-deepseek","feeds-"+lib+".json");
        const urls=await this.snapshots(lib);
        if(urls.length || await IOUtils.exists(path))await IOUtils.writeJSON(path,{urls},{tmpPath:path+".tmp"});
      });
      this.feedWrites=work.catch(()=>{});
      return work;
    }
    async consumeSnapshots(lib,list) {
      const dir=PathUtils.join(Zotero.DataDirectory.dir,"zotero-deepseek","inbox-"+lib);
      if(!await IOUtils.exists(dir))return;
      const urls=new Set(await this.snapshots(lib));
      const allowed=new Set(list.flatMap(s=>s.kind==="rss"?[s.value]:s.kind==="arxiv"?["https://rss.arxiv.org/rss/"+s.value]:[]));
      for(const file of await IOUtils.getChildren(dir)){
        if(!file.endsWith(".json"))continue;
        this.check();
        try {
          const {url,xml,error,stamp}=await IOUtils.readJSON(file);
          if(!allowed.has(url)||!urls.has(url))continue;
          const name="Windows · "+url;
          if(error)await this.store.write(()=>this.store.checkpoint(lib,name,{error,attempt:stamp},String(error).slice(0,210)));
          else{
            const {papers}=this.feeds.parseSnapshot(url,xml);
            await this.store.page(lib,name,papers,{ok:stamp,count:papers.length},"后台快照 "+papers.length+" 条");
          }
          await IOUtils.remove(file);
        }catch(e){
          await this.store.write(()=>this.store.checkpoint(lib,"Windows · 快照异常",{error:true},String(e.message).slice(0,200)));
        }
      }
    }

    activeModel(){
      const id=this.plugin.api.activeProfileID();
      const {baseUrl,model}=this.plugin.api.profileInfo(id);
      return {id,baseUrl,model};
    }
    automaticImages(model){
      return !!this.plugin.visualPrefs?.allowsAutomatic(this.plugin.api.profileInfo(model.id));
    }

    // 不按相似题名猜测附件。文库里有多个版本、多个 PDF 或编号冲突时保留纯文字研读。
    async reviewPDF(lib,paper,signal){
      const doi=DSTrackerImport.doi(paper.doi);
      const ax=DSTrackerImport.arxiv(paper.arxiv)||DSTrackerImport.arxiv(doi);
      if(!doi&&!ax)return [];
      const formal=id=>id&&!id.startsWith("10.48550/arxiv.");
      const version=String(paper.version||ax?.version||"").replace(/^v/i,"");
      let match,tick=Date.now();
      for(const item of await Zotero.Items.getAll(lib,true,false)){
        if(signal?.aborted)throw Error("已停止研读。");
        if(Date.now()-tick>35){await nap(0);tick=Date.now();}
        if(!item||item.libraryID!==lib||item.deleted||item.parentItemID||
           !(item.isRegularItem()||item.isPDFAttachment()))continue;
        const ref=DSTrackerImport.identifiers(item);
        if(formal(doi)&&formal(ref.doi)&&doi!==ref.doi)continue;
        if(ax&&ref.arxiv&&(ax.arxiv!==ref.arxiv||version&&ref.version&&version!==ref.version))continue;
        if(!(doi&&doi===ref.doi||ax&&ax.arxiv===ref.arxiv))continue;
        if(match)return [];
        match=item;
      }
      if(!match)return [];
      const files=match.isPDFAttachment()?[match]:match.getAttachments().map(id=>Zotero.Items.get(id))
        .filter(p=>p?.isPDFAttachment()&&!p.deleted&&p.parentItemID===match.id&&p.libraryID===lib);
      if(files.length!==1)return [];
      const pdf=files[0];
      let stamp;
      try{stamp=await pdf.attachmentModificationTime;}catch{return [];}
      if(!stamp||pdf.deleted||match.deleted)return [];
      return [{itemID:match.id,sourceID:pdf.id,key:this.plugin.sources.keyOf(pdf),stamp,libraryID:lib,title:paper.title}];
    }

    reviewMode(task){
      const prefs=this.plugin.visualPrefs;
      const cfg=prefs?.read();
      if(!cfg?.enabled||!cfg.scopes.tracker||cfg.mode==="text")return null;
      return {mode:cfg.mode,preview:cfg.preview,captions:cfg.captions,quality:cfg.quality,limit:cfg.limit,
        capable:prefs.capability(task.profile)};
    }

    async reviewVisual(lib,plan,cfg,data,signal,{system,user,question}){
      const {task,automatic}=plan;
      const {visual,visualPrefs}=this.plugin;
      if(automatic){
        // 已有项目没有 visualConsent，继续沿用原来的文字请求。后台每篇仍然最多一次调用。
        if(!cfg.automaticAI||cfg.model?.visualConsent?.provider!==(task.profile.provider||"")||
           cfg.model?.id!==task.id||cfg.model?.baseUrl!==task.profile.baseUrl||cfg.model?.model!==task.profile.model||
           !visualPrefs.allowsAutomatic(task.profile)){
          return {summary:{mode:"text",pages:[],reason:"disabled",total:1}};
        }
        const docs=await this.reviewPDF(lib,data,signal);
        return visual.automatic({task,docs,question,signal,system,user});
      }
      if(JSON.stringify(this.reviewMode(task))!==JSON.stringify(plan.visualMode)){
        throw Error("图文设置已变化，请重新预览。");
      }
      const {text,summary}=await visual.enrich({scope:"tracker",task,docs:plan.visualDocs||[],question,signal});
      return {options:text?{system,user:user+"\n\n"+text}:null,summary};
    }
    async autoReview(job,cfg) {
      const {lib,pid}=job,now=Date.now();
      const [{n}]=await this.store.rows("n","SELECT count(*) AS n FROM reviews WHERE pid=:pid AND stamp>=:since",{pid,since:now-DAY});
      if(n>=cfg.aiLimit)return " · 已达 24 小时研读上限";
      const {id,baseUrl,model}=cfg.model;
      const task=this.plugin.task("library",id);
      if(task.profile.baseUrl!==baseUrl||task.profile.model!==model){
        throw Object.assign(Error("模型已变化"),{code:"PROFILE"});
      }
      const eligible=" FROM matches m JOIN papers p ON p.id=m.paper "+
        "WHERE m.pid=:pid AND p.lib=:lib AND m.level='high' AND m.feedback NOT IN ('ignored','added') AND m.ai IS NULL "+
        "AND p.revision=m.revision AND NOT EXISTS(SELECT 1 FROM ai_history h WHERE h.pid=m.pid AND h.paper=m.paper) "+
        "AND NOT EXISTS(SELECT 1 FROM reviews r WHERE r.pid=m.pid AND r.paper=m.paper)";
      const candidates=await this.store.rows("id data revision generation",
        "SELECT p.id,p.data,m.revision,m.generation"+eligible+" ORDER BY p.seen DESC,m.score DESC LIMIT 250",{lib,pid});
      const allowed=new Set(this.sources(cfg));
      let sent=0;
      for(const row of candidates){
        this.check();
        const p=JSON.parse(row.data);
        if(!p.abstract||p.sources.some(s=>s==="本地题录文件")||!p.sources.some(s=>allowed.has(s)))continue;
        const preview=DSTrackerAI.preview(cfg,p,false);
        // 先占用额度，取消、断电、接口失败均不自动重发同一篇。
        const reserved=await this.store.write(async()=>{
          const stamp=Date.now();
          await this.store.db.execute("INSERT OR IGNORE INTO reviews SELECT m.pid,m.paper,:stamp,'public'"+eligible+
            " AND p.id=:id AND m.revision=:revision AND m.generation=:generation"+
            " AND (SELECT count(*) FROM reviews WHERE pid=:pid AND stamp>=:since)<:quota",
            {pid,lib,id:row.id,revision:row.revision,generation:row.generation,stamp,since:stamp-DAY,quota:cfg.aiLimit});
          const [{n}]=await this.store.rows("n","SELECT changes() AS n");
          return n>0;
        });
        if(!reserved)continue;
        this.check();
        this.progress(job,"研读高度相关论文 · "+(sent+1)+" / "+(cfg.aiLimit-n));
        this.reviewAbort=new (Zotero.getMainWindow().AbortController)();
        try{
          await this.evaluate(lib,pid,row.id,{task,preview,automatic:true,revision:row.revision,generation:row.generation,modified:cfg.modified},this.reviewAbort.signal);
        }finally{this.reviewAbort=null;}
        if(++sent+n>=cfg.aiLimit)break;
      }
      return sent?" · 自动研读 "+sent+" 篇":"";
    }

    // 移入已删除与恢复都先撤销自动运行授权。保留历史、索引、密钥和手动设置。
    async pauseProject(lib,pid){
      this.stop(pid);
      await this.ready();
      const paused={enabled:false,background:false,automaticAI:false,pubAuto:false};
      await this.store.write(async()=>{
        const [row]=await this.store.rows("config","SELECT config FROM monitors WHERE pid=:pid AND lib=:lib",{pid,lib});
        if(!row)return;
        const config=JSON.stringify({...JSON.parse(row.config),...paused});
        await this.store.db.execute("UPDATE monitors SET config=:config,enabled=0 WHERE pid=:pid AND lib=:lib",{pid,lib,config});
      });
      const key="tracker:"+lib+":"+pid,ws=this.plugin?.workspace;
      const view=ws?.get(key);
      if(view?.draft)ws.set(key,{...view,draft:{...view.draft,...paused}});
      if(this.drafts.has(pid))this.drafts.set(pid,{...this.drafts.get(pid),...paused});
      await this.writeSnapshots(lib);
    }
    async fromFile(lib,pid,text) {
      if(this.jobs.has(pid))throw Error("请先完成当前检查。");
      await this.plugin.projects.record(lib,pid);
      const papers=DSTrackerFile.parse(text);
      const name="本地题录文件";
      await this.store.page(lib,name,papers,{ok:Date.now(),count:papers.length},"本地读取 "+papers.length+" 条");
      await this.run(lib,pid,"local");
      return papers.length;
    }

    async inspect(lib,pid) {
      const cfg=await this.store.config(pid);
      const states=[];
      for(const name of this.sources(cfg||{}))states.push({name,...await this.store.state(lib,name)});
      const logs=await this.store.rows("source stamp msg","SELECT source,stamp,msg FROM audit WHERE lib=:lib ORDER BY stamp DESC LIMIT 80",{lib});
      const [{n}]=await this.store.rows("n","SELECT count(*) AS n FROM papers WHERE lib=:lib",{lib});
      return {states,logs,n};
    }
    async test(lib,pid) {
      const {seeds}=await this.project(lib,pid);
      const measured=DSTrackerMatch.backtest(seeds);
      const absent=[];
      for(const s of seeds){
        const aliases=docKey(s);
        const hit=await this.store.rows("data","SELECT p.data FROM papers p WHERE p.lib=:lib AND p.id IN "+
          "(SELECT paper FROM aliases WHERE lib=:lib AND alias IN (:a,:b,:c))",
          {lib,a:aliases[0]||"",b:aliases[1]||"",c:aliases[2]||""});
        if(!hit.some(row=>DSTrackerStore.compatible(s,JSON.parse(row.data))))absent.push(s.title);
      }
      return {...measured,absent,seeds:seeds.length};
    }
    async feedback(pid,id,feedback){
      if(!["star","ignored","added",""].includes(feedback))throw Error("无效的标记。");
      await this.store.write(()=>this.store.db.execute("UPDATE matches SET feedback=:feedback WHERE pid=:pid AND paper=:id",{pid,id,feedback}));
    }
    async paper(lib,pid,id){
      await this.plugin?.projects?.record?.(lib,pid);
      const [row]=await this.store.rows("data revision generation","SELECT p.data,p.revision,m.generation FROM papers p JOIN matches m ON m.paper=p.id WHERE lib=:lib AND pid=:pid AND p.id=:id",{pid,id,lib});
      if(!row)throw Error("文献可能已合并，请刷新列表。");
      return {...row,data:JSON.parse(row.data)};
    }
    async add(lib,pid,id) {
      const row=await this.paper(lib,pid,id);
      const item=await this.importer.add(lib,pid,row.data);
      await this.feedback(pid,id,"added");
      return item;
    }
    async preview(lib,pid,id,privateMode) {
      const {data,revision,generation}=await this.paper(lib,pid,id);
      const cfg=await this.store.config(pid);
      const task=this.plugin.task("library",this.plugin.api.activeProfileID());
      const preview=DSTrackerAI.preview(cfg,data,privateMode);
      const visualMode=this.reviewMode(task);
      const visualDocs=visualMode?.capable==="yes"&&data.abstract?await this.reviewPDF(lib,data):[];
      return {task,preview,revision,generation,modified:cfg.modified,visualMode,visualDocs,lib,pid,id};
    }
    async evaluate(lib,pid,id,plan,signal) {
      const {task,preview,revision,generation,modified}=plan;
      const row=await this.paper(lib,pid,id);
      const cfg=await this.store.config(pid);
      if((plan.id!=null&&(plan.lib!==lib||plan.pid!==pid||plan.id!==id))||
         row.revision!==revision||row.generation!==generation||cfg.modified!==modified)throw Error("论文或项目已更新，请重新预览。");
      if(signal?.aborted)throw Error("已停止");
      const attach=this.plugin.visual?input=>this.reviewVisual(lib,plan,cfg,row.data,signal,input):null;
      const result=await DSTrackerAI.evaluate(task,preview,signal,attach);
      if(signal?.aborted)throw Error("已停止");
      const current=await this.store.saveAI(pid,lib,id,row.data,plan,{...result,model:task.modelLabel,time:Date.now()});
      const cost=this.plugin.usage.label(task.usage());
      return current?cost:["文献或项目已更新，本次结果已归入历史",cost].filter(Boolean).join(" · ");
    }
  };
})();
