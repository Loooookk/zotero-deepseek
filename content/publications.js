/* 预印本的公开发表证据与用户的关联选择分开存放，绝不覆盖 PDF。 */
var DSPublications = (function(){
  const DAY=86400000, pause=()=>new Promise(resolve=>setTimeout(resolve,0));
  const formal=doi=>!!doi&&!/^10\.48550\/arxiv\./i.test(doi);
  const linked=(a,b)=>a.relatedItems.includes(b.key)&&b.relatedItems.includes(a.key);
  const valid=(item,lib)=>item?.libraryID===lib&&!item.deleted&&!item.parentItemID&&item.isRegularItem();
  const ids=item=>({id:item.id,key:item.key});
  const seed=item=>({...DSTrackerImport.seed(item),...ids(item),itemType:Zotero.ItemTypes.getName(item.itemTypeID)});
  const journal=p=>p.itemType==="journalArticle"&&formal(p.doi);
  const count=a=>a.getAnnotations().length;
  const pdfs=item=>item?item.getAttachments().map(id=>Zotero.Items.get(id))
    .filter(p=>p&&!p.deleted&&p.isPDFAttachment()).sort((a,b)=>count(b)-count(a)):[];
  const next=c=>c?c.checked+(c.errors?.length?DAY:7*DAY):0;
  function axes(p){
    const keys=["t:"+DSTrackerImport.titleKey(p.title)];
    if(p.arxiv)keys.push("a:"+p.arxiv);
    if(formal(p.doi))keys.push("d:"+p.doi);
    for(const author of p.authors.slice(0,24)){
      const parts=author.toLowerCase().normalize("NFKD").replace(/\p{M}/gu,"").match(/[\p{L}]+/gu);
      if(parts?.length)for(const word of [parts[0],parts.at(-1)])if(word.length>1)keys.push("n:"+word);
    }
    return new Set(keys);
  }
  return class DSPublications{
    constructor(api){
      this.api=api;this.db=api.store;
      this.lookup=new DSPublicationLookup({request:(...args)=>api.request(...args),
        parseXML:s=>new DOMParser().parseFromString(s,"application/xml")});
      this.compare=new DSPublicationCompare(api.plugin);
      this.annotations=new DSPublicationAnnotations();
    }
    async index(project,all=false){
      const lib=project.libraryID;
      const members=new Set((project.allVersions||project.selection).map(r=>r.key));
      const pres=new Map(),arts=new Map(),index=new Map();
      let stamp=Date.now();
      for(const item of await Zotero.Items.getAll(lib,true,false)){
        if(Date.now()-stamp>30){await pause();stamp=Date.now();}
        if(!valid(item,lib))continue;
        const p=seed(item);
        if(!p.title)continue;
        const article=journal(p);
        if(!article&&(!(all||members.has(p.key))||!p.arxiv))continue;
        const target=article?arts:pres,key=article?p.doi:p.arxiv;
        p.priority=Number(members.has(p.key))*2+Number(item.getAttachments().length>0);
        if(!target.has(key)||target.get(key).priority<p.priority)target.set(key,p);
      }
      for(const p of arts.values())for(const k of axes(p)){
        if(!index.has(k))index.set(k,[]);
        index.get(k).push(p);
      }
      const cache=new Map(),fb=new Map();
      for(const r of await this.db.rows("ax checked data","SELECT ax,checked,data FROM publication_cache WHERE lib=:lib",{lib})){
        if(pres.has(r.ax))cache.set(r.ax,{...JSON.parse(r.data),checked:r.checked});
      }
      for(const r of await this.db.rows("ax doi notice ignored","SELECT ax,doi,notice,ignored FROM publication_feedback WHERE lib=:lib AND pid=:pid",{lib,pid:project.id})){
        fb.set(r.ax+"|"+r.doi,r);
      }
      return {lib,project,members,pres,arts,index,cache,fb};
    }
    rows(idx,p){
      const {arts,cache,fb,index,project,members}=idx,stored=cache.get(p.arxiv)||{};
      const hits=new Map(),source=Zotero.Items.get(p.id),local=new Set();
      const paired=a=>project.publicationPairs?.some(v=>v.source===p.key&&v.target===a.key);
      for(const k of axes(p))for(const q of index.get(k)||[])local.add(q);
      for(const key of source.relatedItems){
        const item=Zotero.Items.getByLibraryAndKey(idx.lib,key);
        if(valid(item,idx.lib)){
          const a=seed(item);if(journal(a))local.add(a);
        }
      }
      for(const article of local){
        const m=paired(article)?{level:"confirmed",score:1,reason:"已在本项目确认关联"}:DSPublicationLookup.match(p,article);
        if(m)hits.set(article.doi,{...m,article});
      }
      for(const remote of stored.papers||[]){
        const doi=DSTrackerImport.doi(remote.doi);
        if(!formal(doi)||hits.get(doi)?.level==="confirmed")continue;
        const entry=arts.get(doi);
        if(entry?.arxiv&&entry.arxiv!==p.arxiv){
          hits.set(doi,{article:entry,level:"likely",reason:"本机正式版的 arXiv 编号冲突，请核对题录后再关联。",conflict:true});
          continue;
        }
        const article=entry?{...remote,...entry,abstract:entry.abstract||remote.abstract}:{...remote,doi};
        hits.set(doi,{article,level:remote.level,score:remote.score,reason:remote.reason});
      }
      if([...hits.values()].filter(h=>h.level==="confirmed").length>1){
        for(const hit of hits.values())if(!paired(hit.article)){
          hit.level="likely";hit.reason="多个正式 DOI 指向该预印本，请核对期刊记录。";
        }
      }
      const base={preprint:p,inProject:members.has(p.key),checked:stored.checked||0,errors:stored.errors||[],
        journalRef:stored.journalRef||"",annCount:pdfs(source).reduce((n,a)=>n+count(a),0)};
      const rows=[];
      for(const match of hits.values()){
        const a=match.article,f=fb.get(p.arxiv+"|"+a.doi);
        const related=a.id&&linked(source,Zotero.Items.get(a.id));
        const row={...base,...match,related,linked:!!(related&&(paired(a)||!base.inProject)),ignored:!!f?.ignored,notice:f?.notice||""};
        row.status=row.linked?"linked":row.ignored?"ignored":row.level;
        rows.push(row);
      }
      if(!rows.length)rows.push({...base,status:"waiting"});
      return rows;
    }
    async list(project,all){
      const idx=await this.index(project,all),data=[];
      let i=0;
      for(const p of idx.pres.values()){
        if(++i%20===0)await pause();
        data.push(...this.rows(idx,p));
      }
      const order={confirmed:0,likely:1,linked:2,waiting:3,ignored:4};
      return data.sort((a,b)=>order[a.status]-order[b.status]||b.annCount-a.annCount||String(b.article?.date||"").localeCompare(a.article?.date||""));
    }
    set(lib,pid,row,field,value){
      if(!["notice","ignored"].includes(field))throw Error("未知操作");
      const params={lib,pid,ax:row.preprint.arxiv,doi:row.article.doi,value};
      return this.db.write(()=>this.db.db.execute("INSERT INTO publication_feedback(lib,pid,ax,doi,"+field+") VALUES(:lib,:pid,:ax,:doi,:value) ON CONFLICT(lib,pid,ax,doi) DO UPDATE SET "+field+"=excluded."+field,params));
    }
    async poll(job,project,cfg,key){
      const api=this.api,{lib,pid}=job,manual=job.mode==="publications";
      const idx=await this.index(project,cfg.pubAll);
      let todo=[],seen=0,failed=0,fresh=0,likely=0,first="";
      const now=Date.now(),records=new Map();
      for(const p of idx.pres.values()){
        if(records.size%20===0){api.check();await pause();}
        const rows=this.rows(idx,p);
        records.set(p.arxiv,rows);
        if(rows.some(row=>row.linked))continue;
        if(manual||next(idx.cache.get(p.arxiv))<=now)todo.push(p);
      }
      // 同样未查过的文献优先处理已有批注的版本，后续按到期时间轮换。
      todo.sort((a,b)=>next(idx.cache.get(a.arxiv))-next(idx.cache.get(b.arxiv))||
        records.get(b.arxiv)[0].annCount-records.get(a.arxiv)[0].annCount);
      const limit=manual?todo.length:Math.min(5,todo.length);
      for(const p of todo.slice(0,limit)){
        api.check();
        api.progress(job,"发表追踪 · "+(seen+1)+" / "+limit+" · arXiv "+p.arxiv);
        let data;
        try{data=await this.lookup.lookup(p,{key,check:()=>api.check()});}
        catch(e){api.check();data={papers:[],errors:["查询中断，稍后重试"]};}
        api.check();
        const old=idx.cache.get(p.arxiv);
        if(data.errors?.length)failed++;
        // 重试失败不抹去此前查到的证据。
        if(!data.papers.length&&data.errors?.length&&!data.errors.some(msg=>/不同的正式 DOI|冲突|多个不同/.test(msg))){
          data.papers=old?.papers||[];
          data.journalRef=data.journalRef||old?.journalRef||"";
        }
        const checked=Date.now();
        await this.db.write(()=>this.db.db.execute("REPLACE INTO publication_cache VALUES(:lib,:ax,:checked,:data)",
          {lib,ax:p.arxiv,checked,data:JSON.stringify(data)}));
        idx.cache.set(p.arxiv,{...data,checked});
        records.set(p.arxiv,this.rows(idx,p));seen++;
      }
      for(const rows of records.values()){
        api.check();
        for(const r of rows){
          if(!r.article||r.ignored||r.linked||r.notice===r.level)continue;
          if(r.level==="confirmed"){fresh++;first=first||r.article.title;}else likely++;
          await this.set(lib,pid,r,"notice",r.level);
        }
      }
      const result="预印本 "+idx.pres.size+" 篇，联网核查 "+seen+" 篇，新增发表 "+fresh+" 篇，待核对 "+likely+" 项"+
        (todo.length>limit?"，待轮查 "+(todo.length-limit)+" 篇":"")+(failed?"，"+failed+" 篇部分来源失败":"");
      await this.db.write(()=>this.db.checkpoint(lib,"发表追踪 · "+pid,{attempt:now,count:seen},result));
      if(cfg.notify&&(fresh||likely)){
        try{
          const w=new Zotero.ProgressWindow({closeOnClick:true});
          w.changeHeadline(project.title+" · 发表追踪");
          w.addDescription((fresh?"已正式发表 "+fresh+" 篇 "+first.slice(0,90):"")+(likely?" 有 "+likely+" 项待核对":"")+"。在「研究动态 → 发表追踪」查看。");
          w.show();w.startCloseTimer(11000);
        }catch(e){Zotero.logError(e);}
      }
      return result;
    }
    item(lib,p,pre=false){
      const item=Zotero.Items.get(p.id);
      if(!valid(item,lib)||item.key!==p.key)throw Error("条目已更改，请刷新。");
      const now=seed(item);
      if(pre?(!p.arxiv||now.arxiv!==p.arxiv||journal(now)):(!journal(now)||now.doi!==p.doi))
        throw Error("文献标识已变化，请重新核对。");
      return item;
    }
    attachments(lib,row){
      const source=this.item(lib,row.preprint,true);
      const target=row.article?.id?this.item(lib,row.article):null;
      return {sources:pdfs(source),targets:pdfs(target),related:!!target&&linked(source,target)};
    }
    async link(lib,pid,row){
      const projects=this.api.plugin.projects;
      return projects.enqueue(async()=>{
        await DSTrackerImport.library(lib).waitForDataLoad("item");
        const project=await projects.record(lib,pid);
        const source=this.item(lib,row.preprint,true);
        const data=project.data, members=data.selection;
        const inProject=members.some(r=>r.key===source.key);
        if(inProject!==row.inProject)throw Error("项目成员已更改，请刷新后重试。");
        const paper=DSTrackerImport.normalize(row.article);
        if(!formal(paper.doi))throw Error("缺少期刊 DOI。");
        let target=row.article.id?this.item(lib,row.article):null;
        if(!target){
          for(const item of await Zotero.Items.getAll(lib,true,false)){
            if(!valid(item,lib)||item.id===source.id)continue;
            const a=seed(item);
            if(journal(a)&&a.doi===paper.doi){target=item;break;}
          }
        }
        const compatible=()=>{
          if(target){
            const a=seed(target);
            if(!valid(target,lib)||!journal(a)||a.doi!==paper.doi)throw Error("期刊条目标识已变化，请刷新。");
            if(a.arxiv&&a.arxiv!==row.preprint.arxiv)throw Error("期刊条目的 arXiv 编号冲突，请核对后再关联。");
          }
          if(paper.arxiv&&paper.arxiv!==row.preprint.arxiv)throw Error("来源的 arXiv 编号冲突。");
        };
        compatible();
        if(source===target)throw Error("原条目与正式版相同。");
        const pairs=data.publicationPairs||[];
        const prev=pairs.find(v=>v.source===source.key);
        if(prev&&prev.target!==target?.key){
          const prior=Zotero.Items.getByLibraryAndKey(lib,prev.target);
          if(valid(prior,lib)&&linked(source,prior))throw Error("已有其他正式版，请先在 Zotero 核对关联。");
        }
        await Zotero.DB.executeTransaction(async()=>{
          DSTrackerImport.library(lib);
          this.item(lib,row.preprint,true);
          compatible();
          if(!target){
            target=new Zotero.Item("journalArticle");target.libraryID=lib;
            const fields={title:paper.title,DOI:paper.doi,date:paper.date,publicationTitle:paper.journal,
              abstractNote:paper.abstract,url:"https://doi.org/"+paper.doi,extra:"arXiv: "+row.preprint.arxiv};
            for(const key of ["volume","issue","pages","ISSN"])if(row.article[key])fields[key]=String(row.article[key]);
            for(const [k,v] of Object.entries(fields))if(v)target.setField(k,v);
            if(paper.authors.length)target.setCreators(paper.authors.map(a=>Zotero.Utilities.cleanAuthor(a,"author",a.includes(","))));
            await target.save();
          }
          if(source.addRelatedItem(target))await source.save();
          if(target.addRelatedItem(source))await target.save();
        });
        if(inProject){
          if(!members.some(r=>r.key===target.key))members.push(ids(target));
          data.publicationPairs=pairs.filter(v=>v.source!==source.key);
          data.publicationPairs.push({source:source.key,target:target.key});
          try{await projects.write(lib,project);}
          catch{throw Error("Zotero 已关联。项目保存失败，请再次关联以补齐项目记录。");}
        }
        return ids(target);
      });
    }
  };
})();
