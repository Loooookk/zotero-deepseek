var { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");
(function(){
  const plugin=Zotero.DeepSeek,api=plugin.tracker,db=api.store;
  const initial=plugin._windowArgs.get(window.name);
  plugin._windowArgs.delete(window.name);
  const lib=initial.lib,$=id=>document.getElementById(id);
  const filters={force:"关键词命中",indexOnly:"全文待核",inbox:"推荐",high:"高度相关",related:"相关",review:"待核对",star:"收藏",ai:"AI 研读记录",added:"已加入",ignored:"已忽略",excluded:"排除记录",all:"全部"};
  const fields=["forceEnabled","forceTerms","forceExclude","forceTitle","forceAbstract","forceKeywords","forceFulltext","forceFormula","forceOnline","forceNotify","materials","topics","methods","authors","exclude","goal","progress","plan","queries","crossrefQueries","fulltext","author","arxiv","issns","rss","cites","days","interval","vectors","enabled","notify","background","openalex","searchCrossref","semantic","automaticAI","aiLimit","pubAuto","pubAll"];
  const tabs=["papers","versions","settings","activity","coverage"];
  let pid,info,tab,dirty=false,busy=false,filter="inbox",offset=0,selected=0,seq=0,searchTimer,plan,aiCtrl,aiEpoch=0;
  const fmt=t=>t?new Date(t).toLocaleString("zh-CN",{hour12:false}):"尚无";
  function el(parent,tag,text,cls){
    const node=document.createElement(tag);
    if(text!=null)node.textContent=text;
    if(cls)node.className=cls;
    parent.append(node);return node;
  }
  function notice(msg="",error=false){
    clearTimeout(noticeTimer);
    $("status").textContent=msg;
    $("status").hidden=!msg;
    if(msg&&!error&&!api.jobs.has(pid))noticeTimer=setTimeout(()=>{$("status").hidden=true;},7500);
    $("status").classList.toggle("error",error);
  }
  function fail(e){notice(e.message||String(e),true);}
  function click(elm,fn){
    const b=typeof elm==="string"?$(elm):elm;
    b.addEventListener("click",async()=>{
      if(b.disabled)return;
      try{await fn();}catch(e){fail(e);}
    });
    return b;
  }
  function btn(parent,text,fn,cls){return click(el(parent,"button",text,cls),fn);}
  function placeholder(node,title,body,action){
    const d=el(node,"div",null,"placeholder");el(d,"h2",title);el(d,"p",body);
    if(action)btn(d,"追踪设置",()=>show("settings"));
  }
  function portal(url) {
    const target=new URL(url);
    if(!["https:","http:"].includes(target.protocol)||target.username||target.password)throw Error("链接无效。");
    Zotero.launchURL(target.href);
  }
  const pubs=new PublicationPanel({api,lib,$,el,btn,click,portal,fmt,notice,ensureSaved,show,start,
    current:()=>({info,pid,tab,dirty,busy}),refresh:async()=>{
      const target=pid,next=await api.project(lib,target);
      if(target===pid){info=next;if(!dirty)fill();await pubs.load();}
    }});
  function controls(){
    const job=api.jobs.has(pid);
    $("check").hidden=job||!info;$("stop").hidden=!job;
    $("tabs").hidden=!info;
    $("removeProject").hidden=!info;
    $("removeProject").disabled=!!(busy||aiCtrl);
    for(const id of ["create","createFirst","projectTrash","trashFirst"])$(id).disabled=busy;
    $("monitor").hidden=!info;
    for(const b of $("moreMenu").querySelectorAll("[data-tab]"))b.hidden=!info;
    $("check").disabled=!!(busy||dirty);
    for(const id of ["save","saveRun","historyRun","supplement","local","test","pubRun"])$(id).disabled=!!(busy||job);
    if(!info)return;
    const cfg=info.profile;
    $("mode").textContent=cfg.enabled?"每 "+cfg.interval+" 小时检查":"自动检查已关";
    $("monitor").classList.toggle("on",!!cfg.enabled);
    $("last").textContent=cfg.lastRun?"上次运行 "+fmt(cfg.lastRun):"尚未联网检查";
    $("discard").hidden=!dirty;
    $("dirty").textContent=dirty?"有未保存的修改":info.saved?"档案已保存在本机":"请核对档案与来源";
  }
  function read(){
    const data={};
    for(const id of fields){
      const n=$(id);
      data[id]=n.type==="checkbox"?n.checked:n.type==="number"?Number(n.value):n.value.trim();
    }
    return data;
  }
  function changed(modified=true){
    dirty=modified;
    if(modified)queueState();
    const options=read(),list=api.sources(options);
    $("forceOptions").hidden=!options.forceEnabled;
    $("forceBox").classList.toggle("on",options.forceEnabled);
    const count=s=>new Set(s.split(/\r?\n/).map(v=>v.trim()).filter(Boolean)).size;
    $("forceSummary").textContent=options.forceEnabled?
      count(options.forceTerms)+" 个关注词 · "+count(options.forceExclude)+" 个排除词 · 明确命中后优先保留，不受 AI 评分或普通降权影响。":
      "设置始终关注的材料或短语，独立查看命中记录。";
    pubs.journals();
    $("sourceCount").textContent="预览将要访问的来源 · "+list.length+" 项";
    $("outgoing").textContent=list.join("\n")||"还没有可用的来源";
    controls();
  }
  function append(id,values) {
    if(id==="goal"){ $(id).value=[$(id).value,values].filter(Boolean).join(" · ");changed();return; }
    $(id).value=[...new Set(($(id).value+"\n"+values).split(/\r?\n/).map(t=>t.trim()).filter(Boolean))].join("\n");
    changed();
  }
  function fill(){
    for(const id of fields){
      const n=$(id),v=info.profile[id];
      if(n.type==="checkbox")n.checked=!!v;else n.value=v??"";
    }
    for(const [id,key] of [["oaKey","openalex"],["ssKey","semantic"]]){
      $(id).value="";$(id).placeholder=info.profile.keys?.[key]?"已保存 · 留空不变":"未设置";
    }
    $("summary").textContent=info.seeds.length+" 篇项目文献 · "+info.research.length+" 条关联记录。可在「数据与备份」中设置项目与研读成果的跨设备同步。";
    $("history").hidden=!info.research.length;
    $("records").replaceChildren();
    for(const record of info.research)btn($("records"),record,()=>append("goal",record.replace(/\s+/g," "))).title="点击补充到本机研究目标";
    changed(false);
  }
  function ensureSaved(){
    if(dirty||!info?.saved){show("settings");throw Error("请先保存档案及检索范围。");}
  }
  const space=plugin.workspace;
  const scoped=["force","indexOnly","excluded"],panes={summary:"摘要",evidence:"命中依据",ai:"AI 研读"};
  const projectKey="tracker:"+lib, stateKey=()=>projectKey+":"+pid;
  let view={},pageRows=[],total=0,pane="summary",restoreScroll=false,restoring=false;
  let saveTimer,noticeTimer,historyToken=0;
  const number=n=>Number.isSafeInteger(n)&&n>=0?n:0;
  const string=s=>typeof s==="string"?s:"";
  // 仅保留白名单内的界面字段。未提交密钥、模型及研读请求不属于草稿。
  function remember(){
    clearTimeout(saveTimer);
    if(!pid||!info||restoring)return;
    view={...view,tab,filter,offset,selected,pane,query:$("search").value,
      recent:$("forceRecent").checked,hideKnown:$("forceHideKnown").checked,
      pubSearch:$("pubSearch").value,pubFilter:pubs.filter,pubLimit:pubs.limit,
      draft:dirty?Object.fromEntries(fields.map(k=>[k,$(k).type==="checkbox"?$(k).checked:$(k).value])):null};
    if(tab==="papers"){
      view.list=Math.round($("list").scrollTop);
      view.detail=Math.round($("detail").scrollTop);
      view.sources=!!$("detail").querySelector("details.sources")?.open;
      view.authors=!!$("detail").querySelector("details.authors")?.open;
    }else if(tab)view[tab]=Math.round($(tab).scrollTop);
    if(dirty)api.drafts.set(pid,view.draft);else api.drafts.delete(pid);
    space?.set(stateKey(),view);
  }
  function queueState(){
    if(!pid||restoring)return;
    clearTimeout(saveTimer);saveTimer=setTimeout(remember,180);
  }
  function restoreView(){
    view=space?.get(stateKey(),{})||{};
    filter=Object.hasOwn(filters,view.filter)?view.filter:info.profile.forceEnabled?"force":"inbox";
    pane=Object.hasOwn(panes,view.pane)?view.pane:"summary";
    offset=number(view.offset);selected=number(view.selected);
    $("search").value=string(view.query);
    $("forceRecent").checked=!!view.recent;
    $("forceHideKnown").checked=!!view.hideKnown;
    $("pubSearch").value=string(view.pubSearch);
    if(Object.hasOwn(pubs.labels,view.pubFilter))pubs.filter=view.pubFilter;
    pubs.limit=Math.min(5000,Math.max(20,number(view.pubLimit)));
    restoreScroll=true;
  }
  function closeMenus(focus=false){
    for(const menu of document.querySelectorAll(".menu:not([hidden])")){
      menu.hidden=true;
      const trigger=menu.previousElementSibling;
      trigger.setAttribute("aria-expanded","false");
      if(focus)trigger.focus();
    }
  }
  for(const trigger of document.querySelectorAll(".trigger")){
    click(trigger,()=>{
      const menu=trigger.nextElementSibling,open=menu.hidden;
      closeMenus();
      if(open){
        menu.hidden=false;
        trigger.setAttribute("aria-expanded","true");
        const rect=menu.getBoundingClientRect();
        menu.style.maxHeight=Math.max(90,window.innerHeight-rect.top-12)+"px";
        menu.style.left=rect.right>window.innerWidth-8?Math.min(0,window.innerWidth-rect.width-trigger.getBoundingClientRect().left-8)+"px":"";
        (menu.querySelector("button.active")||menu.querySelector("button:not([hidden])"))?.focus({preventScroll:true});
      }
    });
  }
  document.addEventListener("click",event=>{
    if(!event.target.closest(".trigger"))closeMenus();
  });
  document.addEventListener("focusin",event=>{if(!event.target.closest(".choice"))closeMenus();});
  document.addEventListener("keydown",event=>{
    if(event.key==="Escape"){closeMenus(true);return;}
    const menu=event.target.closest(".menu");
    if(!menu||!["ArrowUp","ArrowDown"].includes(event.key))return;
    const buttons=[...menu.querySelectorAll("button:not([hidden]):not(:disabled)")];
    const i=buttons.indexOf(event.target);
    event.preventDefault();buttons[(i+(event.key==="ArrowDown"?1:-1)+buttons.length)%buttons.length]?.focus();
  });
  window.addEventListener("resize",()=>closeMenus());
  function projectLabel(p){return p.title+(p.status?" · "+p.status:"");}
  function projectMenu(list){
    $("projects").replaceChildren();
    for(const p of list)btn($("projects"),projectLabel(p),()=>select(p.id),p.id===pid?"active":"");
  }
  async function select(id,force=false,removed=false){
    if((!force&&id===pid)||busy)return;
    if(!removed&&hasKeys()&&!window.confirm("切换项目后，未保存的密钥需重新输入。其他修改将保存在本机草稿中。继续吗？"))return;
    remember();clearTimeout(searchTimer);seq++;
    busy=true;restoring=true;controls();
    try{
      const list=await plugin.projects.list(lib);
      const want=id||space?.get(projectKey,"");
      const active=list.find(p=>p.id===want)||list[0];
      const data=active&&await api.project(lib,active.id);
      pubs.reset();pid=active?.id;info=data;pageRows=[];total=0;tab=null;
      projectMenu(list);
      $("empty").hidden=!!info;
      $("title").textContent=info?projectLabel(active):"科研项目";
      $("projectToggle").title=info?info.project.title+" · 切换科研项目":"科研项目";
      $("results").replaceChildren();
      dirty=false;
      if(!info){
        space?.set(projectKey,"");
        for(const t of tabs)$(t).hidden=true;
        $("oaKey").value=$("ssKey").value="";
        $("list").replaceChildren();$("detail").replaceChildren();
        $("moreName").textContent="更多";$("moreToggle").classList.toggle("active",false);
        notice("可以新建项目，或从项目回收站恢复。");return;
      }
      space?.set(projectKey,pid);
      restoreView();fill();
      const draft=api.drafts.get(pid)||view.draft;
      if(draft&&typeof draft==="object"){
        for(const id of fields){
          if(!Object.hasOwn(draft,id))continue;
          if($(id).type==="checkbox")$(id).checked=!!draft[id];
          else $(id).value=draft[id]??"";
        }
        changed();
      }
      await show(!info.saved?"settings":tabs.includes(view.tab)?view.tab:draft?"settings":"papers");
      if(tab!=="papers")$(tab).scrollTop=number(view[tab]);
      notice(api.jobs.get(pid)?.msg||(draft?"已恢复本机设置草稿。未保存的密钥需重新输入。":!info.saved?"已从项目题录生成草稿。请核对公开检索词和来源，保存前不会联网。":""));
    }finally{restoring=false;busy=false;controls();queueState();}
  }
  function hasKeys(){return dirty&&($("oaKey").value||$("ssKey").value);}
  async function show(name){
    if(!info||!tabs.includes(name))return;
    if(tab&&tab!==name){remember();if(tab==="papers")restoreScroll=true;}
    closeMenus();seq++;tab=name;
    for(const t of tabs)$(t).hidden=t!==name;
    for(const b of document.querySelectorAll("[data-tab]")){
      b.classList.toggle("active",b.dataset.tab===name);
      b.setAttribute("aria-pressed",String(b.dataset.tab===name));
    }
    const more=name==="activity"||name==="coverage";
    $("moreName").textContent=more?(name==="activity"?"采集记录":"漏检检查"):"更多";
    $("moreToggle").classList.toggle("active",more);
    if(name==="papers")await render();
    if(name==="activity")await logs();
    if(name==="versions")await pubs.load();
    if(name!=="papers"&&tab===name)$(name).scrollTop=number(view[name]);
    queueState();
  }
  async function save(sync){
    const cfg=read();
    if(sync&&!cfg.pubAuto&&!api.sources(cfg).length)throw Error("请在下方填写公开检索词或订阅地址。");
    if(cfg.automaticAI){
      cfg.model=api.activeModel();
      cfg.model.visualConsent=api.automaticImages(cfg.model);
      const images=cfg.model.visualConsent?"\n本项目将允许后台自动发送本地 PDF 图页。仅限 DOI 或 arXiv 编号唯一匹配的文献，每篇最多一页和相关图注，发送前不再弹窗。":"\n本项目后台仅发送文字。";
      if(!window.confirm("开启自动研读可能收费。每 24 小时最多 "+cfg.aiLimit+" 次，发送公开检索词及高相关论文的题名、摘要、日期与期刊。"+images+"\n\n服务地址 "+cfg.model.baseUrl+"\n模型 "+cfg.model.model+"\n公开检索词\n"+cfg.queries+"\n\n确认保存并允许后续自动调用吗？"))return;
    }
    busy=true;controls();
    try{
      info.profile=await api.save(lib,pid,cfg,{openalex:$("oaKey").value.trim(),semantic:$("ssKey").value.trim()});
      api.drafts.delete(pid);info.saved=true;fill();
      if(info.profile.forceEnabled){filter="force";offset=0;selected=0;}
    }finally{busy=false;controls();}
    await show(sync?"papers":"settings");
    await start(sync?"sync":"local");
  }
  async function start(mode){
    ensureSaved();
    const work=api.run(lib,pid,mode);
    controls();
    try{await work;}finally{controls();}
  }
  async function update(target,msg,done){
    if(pid!==target||window.closed)return;
    notice(msg,/失败|出错|异常/.test(msg));
    if(tab==="papers"&&msg.startsWith("首轮匹配完成"))await render();
    if(tab==="versions"&&msg.startsWith("已完成发表追踪"))await pubs.load();
    if(done){
      const current=await db.config(pid);
      if(pid!==target||window.closed)return;
      info.profile=current||info.profile;
      if(msg.startsWith("跨设备同步")&&current){
        info.saved=true;
        if(!dirty)fill();
      }else if(!dirty)$("automaticAI").checked=!!info.profile.automaticAI;
      if(tab==="papers")await render();
      if(tab==="activity")await logs();
      if(tab==="versions")await pubs.load();
    }
    controls();
  }
  const pageSize=40;
  function jumpPage(index,last=false){
    offset=Math.max(0,index)*pageSize;
    selected=0;restoreScroll=false;
    return render(last);
  }
  function drawPages(){
    const pages=$("pages"),current=Math.floor(offset/pageSize),last=Math.max(0,Math.ceil(total/pageSize)-1);
    pages.replaceChildren();
    $("prev").disabled=current===0;$("next").disabled=current===last;
    $("pagination").title=total?(offset+1)+"–"+(offset+pageRows.length)+" / "+total:"暂无结果";
    const start=Math.max(0,Math.min(last-2,current-1));
    let previous=-1;
    for(const i of new Set([0,start,Math.min(start+1,last),Math.min(start+2,last),last])){
      if(i>previous+1)el(pages,"span","…");
      const b=btn(pages,String(i+1),()=>jumpPage(i),i===current?"primary":"");
      b.setAttribute("aria-label","第 "+(i+1)+" 页");
      if(i===current)b.setAttribute("aria-current","page");
      previous=i;
    }
  }
  function selectFilter(key){
    pane=key==="ai"?"ai":key==="excluded"?"evidence":"summary";
    filter=key;
    return jumpPage(0);
  }
  async function render(last=false){
    const epoch=++seq,q=$("search").value.trim();
    const counts=await db.counts(pid,lib);
    if(epoch!==seq||tab!=="papers")return;
    if(!info?.profile.forceEnabled&&scoped.includes(filter)){filter="inbox";offset=0;}
    const days=Number(info.profile.days)||7;
    $("forceDays").textContent="近 "+days+" 天";
    $("forceHideGroup").hidden=filter==="excluded";
    const range={hideKnown:filter!=="excluded"&&$("forceHideKnown").checked};
    if($("forceRecent").checked){
      const now=Date.now();
      range.from=new Date(now-days*86400000).toISOString().slice(0,10);
      range.until=new Date(now).toISOString().slice(0,10);
    }
    // 定时补查和升级可能改变页码。只在保持当前阅读位置时追踪稳定的候选编号。
    if(selected)range.anchor=selected;
    const {n,rows,offset:actual}=await db.list(pid,lib,filter,q,offset,range);
    if(epoch!==seq||tab!=="papers")return;
    if(Number.isSafeInteger(actual))offset=actual;
    if(!rows.length&&offset)return jumpPage(Math.max(0,Math.ceil(n/pageSize)-1));
    total=n;pageRows=rows;
    const hints={force:"匹配关键词原文，按题录日期从新到旧排列。",indexOnly:"仅有全文索引线索，原文仍需核对。",excluded:"命中优先排除方向，已停止推荐和提醒。",ai:"项目内的历次研读，包含已加入和归档的记录。"};
    $("forceHint").hidden=!scoped.includes(filter);
    $("filterName").textContent=filters[filter];
    $("filterToggle").title=(hints[filter]||filters[filter])+" 点击切换分组";
    $("currentCount").textContent=n+" 条";
    $("totalCount").textContent=(filter==="force"?"共命中 ":"共 ")+(counts[filter]??n)+" 条";
    $("totalCount").title="本组筛选前的总数";
    $("filters").replaceChildren();
    for(const [id,label] of Object.entries(filters)){
      if(scoped.includes(id)&&!info.profile.forceEnabled)continue;
      const b=btn($("filters"),label,()=>selectFilter(id),filter===id?"active":"");
      b.dataset.filter=id;el(b,"small",counts[id]??0);
    }
    drawPages();
    const list=$("list"),d=$("detail");
    const same=rows.some(r=>r.id===selected);
    const top=same?(restoreScroll?number(view.list):list.scrollTop):0;
    const detailTop=same?(restoreScroll?number(view.detail):d.scrollTop):0;
    const preserve=same?{
      sources:restoreScroll?view.sources:d.querySelector("details.sources")?.open,
      authors:restoreScroll?view.authors:d.querySelector("details.authors")?.open,
      detailTop,
    }:{};
    restoreScroll=false;
    list.replaceChildren();d.replaceChildren();
    $("decision").hidden=!rows.length;
    if(!rows.length){
      selected=0;
      $("page").textContent="0 条";
      $("prevPaper").disabled=$("nextPaper").disabled=true;
      placeholder(list,counts.all?"此处暂无论文":"尚无候选论文",
        counts.all?"切换到「全部」或更换搜索词。":"保存检索范围后，点击「立即检查」。",!counts.all);
      placeholder(d,"从候选列表选择一篇","可查看推荐依据、原始摘要和各来源记录。论文不会自动加入项目。");
      queueState();return;
    }
    for(const [index,row] of rows.entries()){
      const p=row.data;
      const b=btn(list,"",()=>selectPaper(index));
      const match=row.detail.force;
      const badge=match?.confirmed?"关键词命中 · "+match.terms.slice(0,2).join(" / ")+(row.detail.known||row.feedback==="added"?" · 已加入":""):
        match?.indexOnly?"全文待核 · "+match.terms[0]:row.detail.category+" · "+row.score+" 分";
      el(b,"span",(row.feedback==="star"?"★  ":"")+badge,"tag "+(match?.confirmed?"ok":row.level));
      el(b,"strong",clean(p.title));
      const source=[p.date,journal(p.journal)||p.authors?.[0],(row.ai||row.aiCount)&&"已研读"].filter(Boolean).join(" · ");
      el(b,"small",source).title=source;b.title=clean(p.title);
    }
    list.scrollTop=top;
    selectPaper(same?rows.findIndex(r=>r.id===selected):last?rows.length-1:0,!same,preserve);
  }
  function clean(value){
    return String(value||"").replace(/<\/?(?:mml:|jats:)?(?:mrow|mtext|mi|mn|mo|math|msub|msup|msubsup|sup|sub|italic|bold|i|b)\b[^>]*>/gi,"")
      .replace(/\bPt\s*Bi\s*(?:\$_\{?2\}?\$|2|₂)(?!\d)/gi,"PtBi₂");
  }
  function journal(value){
    if(!value)return "";
    const parts=value.split("/");
    return parts.length===2&&parts[0]===parts[1]?parts[0]:value;
  }
  function selectPaper(index,scroll=true,preserve={}){
    const row=pageRows[index];
    if(!row)return;
    selected=row.id;
    const buttons=$("list").children;
    for(const [i,b] of [...buttons].entries()){
      b.classList.toggle("active",i===index);
      b.setAttribute("aria-pressed",String(i===index));
    }
    if(scroll)buttons[index].scrollIntoView({block:"nearest"});
    const position=offset+index+1;
    $("page").textContent="第 "+position+" 条　共 "+total+" 条";
    $("prevPaper").disabled=position===1;
    $("nextPaper").disabled=position===total;
    detail(row,preserve);queueState();
  }
  function step(direction){
    const index=pageRows.findIndex(row=>row.id===selected);
    if(index<0)return;
    const next=index+direction;
    if(next>=0&&next<pageRows.length)return selectPaper(next);
    if(offset+next>=0&&offset+next<total)return jumpPage(Math.floor(offset/pageSize)+direction,direction<0);
  }
  function highlighted(parent,text,row){
    // 只按原文中出现的完整词或短语标示，避免把检索词当作正则表达式或 HTML。
    const source=clean(text);
    const terms=[...new Set([...(row.detail.force?.terms||[]),...(row.data.keywords||[])].map(clean)
      .filter(t=>t.length>2&&t.length<=90))].slice(0,15).sort((a,b)=>b.length-a.length);
    if(!terms.length){parent.textContent=source;return;}
    const re=new RegExp("(?<![a-z0-9])(?:"+terms.map(v=>v.replace(/[.*+?^\x24{}()|[\]\\]/g,"\\$&")).join("|")+")(?![a-z0-9])","gi");
    let last=0;
    for(const m of source.matchAll(re)){
      parent.append(source.slice(last,m.index));el(parent,"mark",m[0]);last=m.index+m[0].length;
    }
    parent.append(source.slice(last));
  }
  function summary(d,row){
    const p=row.data;
    highlighted(el(d,"p",null,"body"),p.abstract||"此来源尚未提供摘要。已保留题录，可打开原文核对。",row);
    if(p.keywords?.length){
      const keywords=el(d,"p",null,"keywords");
      el(keywords,"strong","关键词");keywords.append("　"+p.keywords.map(clean).join("  ·  "));
    }
    const sources=el(d,"details",null,"sources");
    el(sources,"summary","来源与版本");
    if(p.doi)btn(sources,"DOI · "+p.doi,()=>portal("https://doi.org/"+p.doi));
    if(p.arxiv)btn(sources,"arXiv · "+p.arxiv,()=>portal("https://arxiv.org/abs/"+p.arxiv));
    if(p.versions?.length)el(sources,"p",p.versions.join(" · "));
    for(const s of p.sources||[])el(sources,"div",s,"meta");
    el(sources,"small","首次采集于 "+fmt(row.seen)+(p.change?" · 版本更新 "+fmt(p.change):""));
  }
  function evidence(d,row){
    el(d,"div",(filters[row.level]||"归档")+"    /    "+row.detail.category+(row.detail.protected?"    ·    优先保留":""),"tag "+row.level);
    const hit=row.detail.force;
    if(hit){
      const result=el(d,"div",null,"panel keywordEvidence"+(hit.confirmed?" exact":""));
      el(result,"h3",hit.confirmed?"关键词命中 · "+hit.terms.join("、"):"全文待核 · "+hit.terms.join("、"));
      if(hit.indexOnly)el(result,"p","此检索返回了题录，尚无确切文字证据。请打开原文核对。");
      else for(const h of hit.hits){
        const line=el(result,"div",null,"hitLine");
        el(line,"strong",h.field+" · "+h.term);
        if(h.excerpt)highlighted(el(line,"p"),h.excerpt,row);
        else if(h.field==="正文片段")el(line,"p","在本机 PDF 索引中检出。原文没有上传。");
      }
    }
    const why=el(d,"div",null,"panel");
    el(why,"h3","本机匹配依据");const ul=el(why,"ul");
    for(const t of row.detail.reasons)el(ul,"li",t);
  }
  async function openAI(){
    if(aiCtrl)throw Error("请先完成或停止当前研读。");
    $("private").checked=false;
    $("aiDialog").showModal();
    try{await previewAI();}catch(e){$("aiDialog").close();throw e;}
  }
  async function readings(d,row,detailTop){
    const key=++historyToken,target=pid;
    const button=btn(d,row.aiCount||row.ai?"重新研读":"开始研读",openAI,"primary");
    button.id="readAI";
    el(d,"small","先预览发送范围，确认后才调用模型。","aiHint");
    const root=el(d,"div","正在读取本机研读记录…");root.id="reviewHistory";
    const entries=await db.aiHistory(target,lib,row.id);
    if(key!==historyToken||pid!==target||!root.isConnected)return;
    root.replaceChildren();
    if(!entries.length){el(root,"p","此文献尚无研读结果。");return;}
    for(const {ai,current} of entries){
      const a=el(root,"section",null,"panel");
      el(a,"h3",(current?"当前研读":"历史研读")+" · "+ai.category);
      el(a,"p",ai.reason);if(ai.evidence)el(a,"p","“"+ai.evidence+"”");
      if(ai.impact)el(a,"p",ai.impact);
      el(a,"small",ai.model+" · "+fmt(ai.time));
      if(ai.visual)plugin.visual.mount(el(a,"div"),ai.visual,lib);
    }
    if(detailTop)$("detail").scrollTop=detailTop;
  }
  function detail(row,preserve={}){
    const d=$("detail"),p=row.data,id=row.id,target=pid;
    d.replaceChildren();d.scrollTop=0;
    el(d,"h2",clean(p.title));
    const authors=(p.authors||[]).join(", ");
    if(authors.length>160){
      const more=el(d,"details",null,"authors");
      el(more,"summary",authors.slice(0,93)+"…  展开作者");
      el(more,"div",authors);
    }else if(authors)el(d,"div",authors,"authors");
    el(d,"div",[p.date,journal(p.journal)].filter(Boolean).join(" · "),"meta");
    const nav=el(d,"nav");nav.id="readerTabs";nav.setAttribute("aria-label","论文内容");
    for(const [key,label] of Object.entries(panes)){
      const b=btn(nav,label,()=>{pane=key;detail(row);queueState();},pane===key?"active":"");
      b.dataset.pane=key;b.setAttribute("aria-pressed",String(pane===key));
      if(key==="ai"&&row.aiCount)el(b,"small",row.aiCount);
    }
    const section=el(d,"div",null,"reading");
    if(pane==="summary")summary(section,row);
    else if(pane==="evidence")evidence(section,row);
    else readings(section,row,preserve.detailTop).catch(fail);
    for(const key of ["authors","sources"]){
      const expander=d.querySelector("details."+key);
      if(expander&&preserve[key])expander.open=true;
    }
    if(preserve.detailTop)d.scrollTop=preserve.detailTop;
    const tools=$("decision");tools.replaceChildren();
    if(row.feedback!=="added"){
      for(const [name,yes,no] of [["star","取消收藏","收藏"],["ignored","恢复","忽略"]]){
        const b=btn(tools,row.feedback===name?yes:no,async()=>{
          await api.feedback(target,id,row.feedback===name?"":name);
          if(pid!==target)return;
          if(name==="star")notice("收藏标记已更新。下次检查或本机重筛时将使用收藏文献辅助匹配。");
          await render();
        });
        b.prepend(Object.assign(document.createElement("i"),{className:"icon "+(name==="star"?"pin":"ignore")}));
      }
    }
    if(p.url||p.doi){
      const b=btn(tools,"查看原文",()=>portal(p.url||"https://doi.org/"+p.doi));
      b.prepend(Object.assign(document.createElement("i"),{className:"icon openLink"}));
    }
    const member=row.feedback==="added"||row.detail.known;
    const b=btn(tools,member?"已加入":"加入项目",async()=>{
      busy=true;b.disabled=true;
      try{
        const {created}=await api.add(lib,target,id);
        info.seeds=(await api.project(lib,pid)).seeds;
        notice(created?"已将题录存入 Zotero 并关联本项目。":"已关联文库中现有的文献，没有重复创建。");
        await render();
      }finally{busy=false;b.disabled=false;controls();}
    },"primary");
    b.disabled=!!member;
  }
  async function showDifferences(target){
    const panel=$("syncDifferences"),list=$("syncDiffList");
    panel.hidden=true;list.replaceChildren();
    const scope=plugin.syncService?.info().scope;
    if(!scope||lib!==Zotero.Libraries.userLibraryID)return;
    const table=await db.rows("name","SELECT name FROM sqlite_master WHERE type='table' AND name='tracker_sync_events'");
    if(!table.length||target!==pid)return;
    const rows=await db.rows("stamp conflict","SELECT stamp,conflict FROM tracker_sync_events WHERE lib=:lib AND pid=:pid AND scope=:scope AND conflict IS NOT NULL ORDER BY stamp DESC",{lib,pid:target,scope});
    if(!rows.length||target!==pid)return;
    panel.hidden=false;
    $("syncDiffCount").textContent="跨设备同步差异 · "+rows.length+" 条";
    for(const item of rows){
      const data=JSON.parse(item.conflict),entry=el(list,"details"),value=data.value;
      const label={profile:"追踪设置",feedback:"文献标记",analysis:"AI 研读",publication:"预印本发表追踪"}[data.kind];
      el(entry,"summary",fmt(item.stamp)+"　"+label+"　"+(data.doc?.title||value?.doi||""));
      const mark={"":"清除标记",star:"收藏",added:"已加入",ignored:"已忽略"};
      el(entry,"pre",data.kind==="feedback"?mark[value]:JSON.stringify(value,null,2));
    }
  }

  async function logs(){
    const current=pid;
    const {n,states,logs}=await api.inspect(lib,pid);
    if(current!==pid)return;
    await showDifferences(current);
    if(current!==pid)return;
    $("libraryCount").textContent="同一文库的项目共享 "+n+" 篇候选。记录数包含跨来源重复和旧文更新。RSS 只反映当前快照，数据库按各自的索引或发表时间返回。";
    $("states").replaceChildren();$("logs").replaceChildren();
    if(!states.length)el($("states"),"p","未保存在线来源。");
    for(const s of states){
      const row=el($("states"),"div",null,"line");
      const name=el(row,"div",s.name.replace(/^Crossref · (.+)$/,(_,v)=>"Crossref · "+pubs.journalName(v)));
      el(name,"small","上次成功 "+fmt(s.ok));
      const r=el(row,"div",s.error||(s.range?"待续页":s.ok?"已完成":"尚未运行"),s.error?"error":s.range?"warn":"ok");
      if(s.from)el(r,"small",s.from+" – "+s.until+" · "+s.count+(s.total!=null?" / "+s.total:"")+" 条");
      if(s.retry)el(r,"small","自动重试最早 "+fmt(s.retry));
    }
    for(const l of logs){
      const row=el($("logs"),"div",null,"line");
      el(el(row,"div",l.source),"small",fmt(l.stamp));el(row,"div",l.msg);
    }
  }
  async function backtest(){
    busy=true;controls();notice("正在按已知论文核对候选库并做交叉留出测试…");
    try{
      const r=await api.test(lib,pid),res=$("results");res.replaceChildren();
      const stats=el(res,"div",null,"grid");
      el(el(stats,"div","项目文献已在候选库","metric"),"strong",(r.seeds-r.absent.length)+" / "+r.seeds);
      el(el(stats,"div","留出后仍能推荐","metric"),"strong",r.total?r.found+" / "+r.total:"至少需两篇");
      el(res,"p","左侧只核对已采集的题录。右侧按同一工作合并版本，最多分五组轮流留出，不使用手填规则、向量或联网数据。这些数字无法代表全网召回率。");
      if(r.absent.length){
        el(res,"h3","未在本机候选库找到 · "+r.absent.length+" 篇");
        el(res,"p","可能早于回查时段，或来源未收录、标识不一致。可增加回查天数、追踪学科和期刊，再检查采集记录。");
        const ul=el(res,"ol");for(const t of r.absent)el(ul,"li",t);
      }
      el(res,"h3","本机规则留出结果");
      for(const p of r.results){
        const row=el(res,"div",null,"line");
        el(row,"div",p.title);
        el(el(row,"div",(p.found?"找到":"未推荐")+" · "+p.score+" 分",p.found?"ok":"warn"),"small",p.reasons.join(" · "));
      }
      notice("本机回测完成，未调用大模型。");
    }finally{busy=false;controls();}
  }
  async function previewAI(){
    const e=++aiEpoch;
    $("sendAI").disabled=true;plan=null;
    $("reviewVisual").textContent="正在核对本机图文设置及附件…";
    const p=await api.preview(lib,pid,selected,$("private").checked);
    if(e!==aiEpoch)return;
    plan=p;
    $("destination").textContent=p.task.modelLabel+" · "+p.task.profile.baseUrl;
    $("payload").textContent=JSON.stringify(JSON.parse(p.preview.user),null,2);
    const mode=p.visualMode;
    $("reviewVisual").textContent=!JSON.parse(p.preview.user).paper.abstract?"缺少摘要，本次不会调用模型。":
      !mode?"纯文字研读。":mode.capable!=="yes"?"当前模型未确认支持图片，本次仅发送文字。":
      !p.visualDocs.length?"未找到编号唯一匹配的本地 PDF，本次仅发送文字。":
      (mode.mode==="full"?"全文图文精读":"智能图文")+" · "+
      (mode.preview?"确认后将另行预览 PDF 图页。":"图页预览已关闭，确认后可能直接发送 PDF 图页和相关图注。")+
      "图文解读可能产生额外请求，原句仍以摘要核实。";
    $("sendAI").disabled=false;
  }
  async function sendAI(){
    const id=selected,project=pid;
    $("aiDialog").close();aiCtrl=new AbortController();
    $("cancelAI").hidden=false;
    controls();plugin.projects.busy?.(lib,project,window,true);
    notice("正在研读这篇文献…");
    try{
      const bill=await api.evaluate(lib,project,id,plan,aiCtrl.signal);
      if(project===pid){await render();notice("研读结果已保存 · "+(bill||"请查看核对提示"));}
    }finally{plugin.projects.busy?.(lib,project,window,false);aiCtrl=null;$("cancelAI").hidden=true;controls();}
  }
  for(const b of document.querySelectorAll("[data-tab]"))click(b,()=>show(b.dataset.tab));
  for(const id of ["create","createFirst"])click(id,()=>{
    remember();
    $("newTitle").value="";$("newError").textContent="";$("newProject").showModal();$("newTitle").focus();
  });
  click("backup",()=>{remember();return plugin.backup.open();});
  click("removeProject",async()=>{
    if(!info||busy||aiCtrl)return;
    // 添加项目文献或关联研究会改变项目时间戳。确认框应绑定最新项目，
    // 确认期间再次变更的，交由后端拒绝，不允许删除一份过期快照。
    const target=pid;
    const {title,updatedAt}=await plugin.projects.load(lib,target);
    if(target!==pid||busy||aiCtrl||window.closed)return;
    if(!window.confirm("将「"+title+"」（"+(info.project.selection?.length||0)+" 篇）移入项目回收站？\n\n自动追踪将停止。原文、批注、问答和研读结果都会保留，可在项目回收站恢复。"+
      "\n启用文库问答同步的新版设备在同步后也会将该项目移入回收站。"+(hasKeys()?"\n未保存的访问密钥需重新输入。":"")))return;
    remember();
    busy=true;controls();
    try{await plugin.projects.remove(lib,target,updatedAt);}
    finally{busy=false;controls();}
    await select(null,true,true);
    notice("「"+title+"」已移入项目回收站。");
  });
  async function openTrash(){
    if(busy)return;
    const list=$("trashList"),dialog=$("trashDialog");
    const rows=await plugin.projects.trash(lib);
    if(window.closed||dialog.open)return;
    $("trashError").textContent="";
    list.replaceChildren();
    if(!rows.length)el(list,"p","当前文库的项目回收站为空。");
    for(const p of rows){
      const row=el(list,"div",null,"row"),body=el(row,"div");
      el(body,"strong",projectLabel(p));el(body,"small","移入时间 "+fmt(p.deletedAt));
      const restore=btn(row,"恢复",async()=>{
        if(busy||dialog.inert)return;
        if(hasKeys()&&!window.confirm("切换到恢复的项目后，未保存的访问密钥需重新输入。继续吗？"))return;
        dialog.inert=true;busy=true;controls();
        try{
          const next=await plugin.projects.restore(lib,p.id,p.updatedAt);
          dialog.close();busy=false;
          await select(next.id,true,true);
          notice("已恢复「"+next.title+"」。请核对追踪设置。");
        }catch(e){
          if(dialog.open)$("trashError").textContent=e.message||"恢复未完成。";
          else fail(e);
        }finally{dialog.inert=false;busy=false;controls();}
      });
      restore.dataset.id=p.id;
      restore.setAttribute("aria-label","恢复项目 "+p.title);
    }
    dialog.showModal();$("closeTrash").focus();
  }
  for(const id of ["projectTrash","trashFirst"])click(id,openTrash);
  click("closeTrash",()=>$("trashDialog").close());
  // 其他窗口或跨设备同步更改项目时，就地刷新目录，避免覆盖当前追踪草稿。
  let projectTimer;
  const projectChange=(_subject,_topic,data)=>{
    if(window.closed||data!==String(lib))return;
    clearTimeout(projectTimer);
    projectTimer=setTimeout(async()=>{
      if(window.closed)return;
      if(busy||aiCtrl)return projectChange(null,null,data);
      const current=pid;
      try{
        const list=await plugin.projects.list(lib);
        if(window.closed||current!==pid||busy)return;
        const row=list.find(p=>p.id===pid);
        if(!row&&(pid||list.length)){
          if(pid){
            const trash=await plugin.projects.trash(lib);
            if(window.closed||current!==pid||busy||!trash.some(p=>p.id===pid))return;
          }
          const prior=info?.project.title,keys=hasKeys();
          await select(null,true,true);
          if(prior)notice("「"+prior+"」已移入项目回收站。"+(keys?"未保存的访问密钥需重新输入。":""));
        }else{
          projectMenu(list);
          if(row&&info){
            info.project.title=row.title;
            $("title").textContent=projectLabel(row);
            $("projectToggle").title=row.title+" · 切换科研项目";
          }
        }
      }catch(e){fail(e);}
    },300);
  };
  if(typeof Services!=="undefined")Services.obs.addObserver(projectChange,"zds-project-change");
  window.addEventListener("unload",()=>{
    clearTimeout(projectTimer);
    if(typeof Services!=="undefined")Services.obs.removeObserver(projectChange,"zds-project-change");
  },{once:true});
  click("cancelNew",()=>$("newProject").close());
  click("createNow",async()=>{
    $("createNow").disabled=true;
    try{
      const p=await plugin.projects.save(lib,{title:$("newTitle").value,selection:[]});
      $("newProject").close();await select(p.id);
    }catch(e){$("newError").textContent=e.message;}finally{$("createNow").disabled=false;}
  });
  $("newTitle").addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.isComposing)$("createNow").click();});
  $("settings").addEventListener("input",()=>changed());
  for(const key of ["forceRecent","forceHideKnown"])click(key,()=>{offset=0;selected=0;return render();});
  click("forceEdit",async()=>{await show("settings");$("settings").scrollTop=0;$("forceTerms").focus();});
  click("suggest",async()=>{
    const next=await api.project(lib,pid);
    for(const id of ["materials","topics","methods","authors","queries"])append(id,next.draft[id]);
    info.seeds=next.seeds;
    notice("根据 "+info.seeds.length+" 篇项目文献补充了本机规则及建议检索词，请核对后保存。");
  });
  click("seedDOI",()=>{const ids=info.seeds.map(s=>s.doi).filter(Boolean);append("cites",ids.join("\n"));notice("已填入 "+ids.length+" 个 DOI，请核对公开范围。");});
  click("journalAdd",()=>{
    const current=new Set($("issns").value.split(/\r?\n/).map(v=>v.split("|")[0].trim()));
    const term=$("queries").value.split(/\r?\n/).map(t=>t.trim()).find(Boolean);
    const add=Object.keys(pubs.names).filter(k=>!current.has(k)).map(k=>k+(term?" | "+term:""));
    if(add.length)append("issns",add.join("\n"));
    notice(add.length?"已补充 "+add.length+" 种期刊"+(term?"，按首个公开检索词补查":"，将抓取整刊题录")+"。核对后保存。":"已包含全部预设期刊。");
  });
  click("physics",()=>{
    append("arxiv","cond-mat.supr-con\ncond-mat.mes-hall\ncond-mat.str-el\ncond-mat.mtrl-sci");
    append("rss","https://feeds.aps.org/rss/recent/prl.xml\nhttps://feeds.aps.org/rss/recent/prb.xml\nhttps://feeds.aps.org/rss/recent/prx.xml");
    notice("已补充 4 个 arXiv 学科与 3 个 APS 期刊订阅。可用 cond-mat 替换学科列表以覆盖整个凝聚态分类。");
  });
  click("discard",()=>{api.drafts.delete(pid);fill();remember();notice("已还原上次保存的档案。");});
  click("save",()=>save(false));click("saveRun",()=>save(true));
  click("supplement",async()=>{
    ensureSaved();
    const {FilePicker}=ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");
    const picker=new FilePicker();
    picker.init(window,"补充到本机候选库 · 不写入 Zotero 正式文库",picker.modeOpen);
    picker.appendFilter("RIS / Web of Science / CSL JSON / BibTeX","*.ris;*.txt;*.json;*.bib");
    if(await picker.show()!==picker.returnOK)return;
    const target=pid;
    const file=await IOUtils.stat(picker.file);
    if(file.size>32*1024*1024)throw Error("文件超过 32 MB，请分批导出。");
    const text=await IOUtils.readUTF8(picker.file);
    if(!window.confirm("将文件中的题录补充到本机候选库，同一文库的其他项目也可匹配。不会上传文件或自动调用 AI。继续吗？"))return;
    busy=true;controls();
    try{
      const n=await api.fromFile(lib,target,text);
      notice("已读取 "+n+" 条本地题录，重复项自动合并。");
      await logs();
    }finally{busy=false;controls();}
  });
  click("historyRun",()=>start("history"));click("local",()=>start("local"));
  click("check",()=>start("sync"));click("stop",()=>api.stop(pid));click("test",backtest);
  click("prev",()=>jumpPage(Math.floor(offset/pageSize)-1));
  click("next",()=>jumpPage(Math.floor(offset/pageSize)+1));
  click("prevPaper",()=>step(-1));click("nextPaper",()=>step(1));
  $("search").addEventListener("input",()=>{
    clearTimeout(searchTimer);
    offset=0;selected=0;
    queueState();
    searchTimer=setTimeout(()=>{if(tab==="papers")render().catch(fail);},180);
  });
  for(const key of ["list","detail","versions","settings","activity","coverage"])$(key).addEventListener("scroll",queueState,{passive:true});
  $("pubSearch").addEventListener("input",queueState);
  $("pubFilters").addEventListener("click",queueState);
  $("pubList").addEventListener("click",queueState);
  $("detail").addEventListener("toggle",queueState,true);
  $("private").addEventListener("change",()=>previewAI().catch(fail));
  click("closeAI",()=>$("aiDialog").close());
  click("sendAI",sendAI);
  click("cancelAI",()=>aiCtrl?.abort());
  const watcher=(...args)=>update(...args).catch(fail);
  api.watchers.add(watcher);
  window.addEventListener("unload",()=>{api.watchers.delete(watcher);pubs.stop();aiCtrl?.abort();clearTimeout(searchTimer);},{once:true});
  window.addEventListener("unload",()=>{
    clearTimeout(noticeTimer);remember();
    clearTimeout(saveTimer);
  },{once:true});
  window.__trackSelect=id=>select(id).catch(fail);
  $("library").textContent=Zotero.Libraries.get(lib).name;
  select(initial.id,true).catch(fail);
})();
