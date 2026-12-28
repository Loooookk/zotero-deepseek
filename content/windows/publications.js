/* 窗口只展示题录与候选。所有写入都需核对条目和明确的用户操作。 */
var PublicationPanel=class PublicationPanel{
  constructor(ui){
    Object.assign(this,ui);this.pub=this.api.publications;
    this.names={"2469-9969":"Physical Review B","1079-7114":"Physical Review Letters","2160-3308":"Physical Review X",
      "2643-1564":"Physical Review Research","2475-9953":"Physical Review Materials",
      "1476-4687":"Nature","1745-2481":"Nature Physics","1476-4660":"Nature Materials","2041-1723":"Nature Communications",
      "2397-4648":"npj Quantum Materials","1748-3395":"Nature Nanotechnology","2058-3834":"Chinese Physics B",
      "0256-307X":"Chinese Physics Letters","2095-9273":"Science Bulletin","0036-8075":"Science","2375-2548":"Science Advances","2053-1583":"2D Materials"};
    this.labels={confirmed:"已正式发表",likely:"待核对",linked:"已关联",waiting:"跟踪中",ignored:"已忽略"};
    this.epoch=0;this.reset();
    const {$,click}=ui;
    click("pubNo",()=>$("pubConfirm").close("cancel"));
    click("pubYes",()=>$("pubConfirm").close("ok"));
    click("pubReload",()=>this.refresh());
    click("pubSettings",async()=>{await this.show("settings");$("pubOptions").scrollIntoView({block:"center"});});
    click("pubRun",async()=>{
      this.ensureSaved();
      const all=this.current().info.profile.pubAll;
      if(!await this.confirm("确认联网核查","将通过 arXiv、Crossref 和 OpenAlex 核查"+(all?"本库全部":"本项目")+"尚未关联的预印本，使用公开编号和数据库返回的公开信息。可随时停止，已查结果会保存。不调用模型。继续吗？"))return;
      await this.start("publications");
    });
    $("pubSearch").addEventListener("input",()=>{this.limit=20;this.render();});
    click("pubClose",()=>$("pubDialog").close());
    click("pubCancel",()=>this.stop());
    click("pubCopy",()=>this.copy());
    $("pubDialog").addEventListener("close",()=>this.stop());
    $("pubDialog").addEventListener("cancel",e=>{if(this.saving)e.preventDefault();});
  }
  confirm(title,message){
    const {$}=this,dialog=$("pubConfirm");
    if(dialog.open)return Promise.resolve(false);
    $("pubConfirmTitle").textContent=title;
    $("pubConfirmText").textContent=message;
    $("pubYes").textContent=title;
    dialog.returnValue="";
    dialog.showModal();
    $("pubNo").focus();
    return new Promise(resolve=>dialog.addEventListener("close",()=>resolve(dialog.returnValue==="ok"),{once:true}));
  }
  reset(){
    this.epoch++;this.rows=[];this.filter="all";this.limit=20;
    this.$("pubSearch").value="";
    this.$("pubList").replaceChildren();this.stop();
  }
  stop(){this.abort?.abort();}
  journalName(id){
    const [code,...terms]=id.split("|").map(s=>s.trim());
    const title=this.names[code]||code;
    return terms.length?title+"（"+terms.join("|")+"）":title;
  }
  journals(){
    const list=this.$("issns").value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
    this.$("journals").textContent=list.map(id=>this.journalName(id)).join(" · ")||"可填入 APS、Nature 系列、CPB 等期刊，保留已有设置。";
  }
  async load(){
    const {info,pid}=this.current();if(!info)return;
    const token=++this.epoch;
    const all=info.profile.pubAll;
    this.$("pubHint").textContent="正在核对本机的预印本和期刊版…";
    const project=await this.api.plugin.projects.load(this.lib,pid);
    const rows=await this.pub.list(project,all);
    if(token!==this.epoch||window.closed)return;
    this.rows=rows;
    const total=new Set(rows.map(r=>r.preprint.arxiv)).size;
    this.$("pubHint").textContent=(all?"本库":"本项目")+" · "+total+" 篇 arXiv 预印本 · "+
      (info.profile.pubAuto&&info.profile.enabled?"已开启自动轮查":"仅手动核查")+" · 不受新论文回查天数限制。确认关联前不会更改条目或 PDF。";
    this.render();
  }
  render(){
    const {$,el,btn}=this;
    const query=$("pubSearch").value.trim().toLowerCase(),root=$("pubList");
    const data=this.rows.filter(r=>!query||[r.preprint,r.article].some(p=>p&&[p.title,p.journal,p.doi,p.arxiv,...p.authors].join(" ").toLowerCase().includes(query)));
    $("pubFilters").replaceChildren();root.replaceChildren();
    for(const [id,label] of Object.entries({all:"全部",...this.labels})){
      const n=data.filter(r=>id==="all"||id===r.status).length;
      btn($("pubFilters"),label+"  "+n,()=>{this.filter=id;this.limit=20;this.render();},this.filter===id?"active":"");
    }
    const show=data.filter(r=>this.filter==="all"||this.filter===r.status);
    if(!show.length)el(root,"p",this.rows.length?"此筛选下没有版本记录。":"未找到带 arXiv 编号的预印本。可在「追踪范围」扩大到本库，或核对原条目的存档编号、网址和 DOI。","placeholder");
    for(const row of show.slice(0,this.limit))this.card(root,row);
    if(show.length>this.limit)btn(root,"再显示 20 条",()=>{this.limit+=20;this.render();});
  }
  async open(row,pre=false){
    const {sources,targets}=this.pub.attachments(this.lib,row);
    const a=(pre?sources:targets)[0];
    if(a){
      const win=Zotero.getMainWindow();
      await Zotero.Reader.open(a.id,null,{window:win});win.focus();
    }else this.portal(pre?"https://arxiv.org/abs/"+row.preprint.arxiv:"https://doi.org/"+row.article.doi);
  }
  card(root,row){
    const {el,btn,pub,lib}=this,{preprint:p,article:a}=row;
    const {pid}=this.current();
    const card=el(root,"section",null,"pubCard"),meta=el(card,"div",null,"pubMeta");
    el(meta,"span",this.labels[row.status],"pubPill "+row.status);
    el(meta,"small","arXiv "+p.arxiv+"  →  "+(a?.journal||row.journalRef||"查询期刊版"));
    el(meta,"small","原文 "+row.annCount+" 条批注");
    el(card,"h3",a?.title||p.title);
    if(a&&p.title!==a.title)el(card,"p","预印本　"+p.title);
    el(card,"p",[(a||p).authors.slice(0,4).join(", "),a?.date||p.date,a?.doi].filter(Boolean).join(" · "));
    el(card,"small",[row.reason,row.checked?"上次核查 "+this.fmt(row.checked):"仅核对本机",!row.inProject&&"项目外文献"].filter(Boolean).join(" · "));
    if(row.errors.length){
      const d=el(card,"details");el(d,"summary","部分来源未完成 · 查看原因");el(d,"p",row.errors.join(" / "));
    }
    const tools=el(card,"div",null,"pubTools");
    if(a)btn(tools,"查看正式版",()=>this.open(row),"primary");
    btn(tools,"打开预印本",()=>this.open(row,true));
    if(!a)return;
    if(!row.linked&&!row.ignored&&!row.conflict)btn(tools,"关联版本",async()=>{
      const {busy,dirty,info}=this.current();
      if(busy||dirty)throw Error("请先保存设置或等待当前操作结束。");
      const action=(a.id?"复用库中的正式版":"在 Zotero 新建正式版题录")+"，双向关联两个条目。"+
        (row.inProject?"本项目将优先使用期刊版并按一篇统计。":"不会添加到当前项目。")+"原 PDF 和批注保持不变。";
      if(!await this.confirm("确认关联","请确认两版属于同一项工作。\n\narXiv "+p.arxiv+" · "+p.title+"\n"+p.authors.slice(0,5).join(", ")+"\n\n"+a.doi+" · "+a.title+"\n"+a.authors.slice(0,5).join(", ")+"\n\n"+action))return;
      await pub.link(lib,pid,row);
      if(this.current().pid!==pid)return;
      this.filter="all";await this.refresh();
      this.notice("两个版本已关联。原文仍可从「发表追踪」打开。");
      if(info.saved&&row.inProject){
        const active=this.api.jobs.get(pid);
        if(active){
          this.notice("已关联。当前检查结束后将按期刊版刷新项目统计。");
          const rerank=()=>this.api.run(lib,pid,"local");
          active.promise.then(rerank,rerank).catch(e=>Zotero.logError(e));
        }else if(this.current().pid===pid)await this.start("local");
      }
    });
    btn(tools,"AI 比较差异",()=>this.dialog(row,false));
    if(row.related&&row.annCount)btn(tools,"迁移批注",()=>this.dialog(row,true));
    if(row.related&&a.id&&!pub.attachments(lib,row).targets.length)btn(tools,"查找正式版 PDF",async()=>{
      const target=pub.item(lib,a);
      if(!Zotero.Attachments.canFindFileForItem(target))throw Error("Zotero 无法为此条目查找全文。请手动添加正式版 PDF。");
      this.notice("正在通过 Zotero 查找可用全文…");
      await Zotero.Attachments.addAvailableFile(target);
      await this.load();
      this.notice(pub.attachments(lib,row).targets.length?"已找到正式版 PDF。":"未找到可用 PDF。可手动添加后刷新。");
    });
    btn(tools,"期刊 DOI",()=>this.portal("https://doi.org/"+a.doi));
    if(!row.linked)btn(tools,row.ignored?"恢复":"忽略",async()=>{
      await pub.set(lib,pid,row,"ignored",Number(!row.ignored));await this.load();
    },"more");
  }
  async dialog(row,notes){
    const {$,pub,lib,btn,el}=this;
    if(this.abort)throw Error("正在结束上一次操作，请稍后重试。");
    const {sources,targets,related}=pub.attachments(lib,row);
    const body=$("pubBody"),intro=$("pubIntro"),actions=$("pubActions");
    if(notes&&(!related||!targets.length||!sources.length))throw Error("请先关联版本并为两版添加 PDF，刷新后重试。");
    this.row=row;this.src=sources[0];this.dst=targets[0];this.plan=null;
    $("pubTitle").textContent=notes?"复制批注到期刊版":"两版研究差异";
    $("pubProgress").textContent="";$("pubProgress").className="";
    body.replaceChildren();intro.replaceChildren();actions.replaceChildren();
    $("pubCopy").hidden=true;
    el(intro,"p",row.article.title);
    for(const [list,name,key] of [[sources,"预印本","src"],[targets,"期刊版","dst"]]){
      const d=el(intro,"div",null,"pubMeta");
      el(d,"small",name+" · "+(list.length?list.length+" 份 PDF":"仅题录与摘要"));
      if(list.length>1)for(const pdf of list){
        const b=btn(d,(pdf.attachmentFilename||pdf.getField("title"))+" · "+pdf.getAnnotations().length+" 条批注",()=>{
          if(this.abort)return;
          this[key]=pdf;for(const child of d.querySelectorAll("button"))child.classList.toggle("selected",child===b);
          body.replaceChildren();this.plan=null;$("pubCopy").hidden=true;$("pubProgress").textContent="";
          if(notes)this.preview();
        },pdf===this[key]?"selected":"");
      }
    }
    if(notes){
      el(intro,"p","仅默认勾选唯一、完整匹配的文本。请逐条确认改写或多处匹配的选段。图片、手写和未匹配的批注保留在原文。");
      btn(actions,"AI 辅助定位",()=>this.runAI(true));
      btn(actions,"只选完全匹配",()=>{if(this.plan)this.paint(true);});
      btn(actions,"取消全选",()=>{if(this.plan)this.paint(false);});
    }else{
      el(intro,"p","仅提取两版的摘要和代表性正文片段。比较实验、数据与结论，并附上可核对的证据。无法读取图像中的变化。");
      btn(actions,"开始比较",()=>this.runAI(false),"primary");
    }
    $("pubDialog").showModal();
    if(notes)await this.preview();
  }
  async work(fn,saving=false){
    if(this.abort)return;
    const {$}=this,ctrl=this.abort=new AbortController();
    this.saving=saving;$("pubClose").disabled=saving;$("pubCancel").hidden=saving;
    const update=msg=>{$("pubProgress").textContent=msg;};
    $("pubProgress").className="";
    for(const b of $("pubDialog").querySelectorAll("#pubActions button,#pubBody button,#pubIntro button,#pubBody input,#pubCopy"))b.disabled=true;
    try{await fn({progress:update,signal:ctrl.signal});}
    catch(e){$("pubProgress").className="error";update(ctrl.signal.aborted?"已停止。":e.message||String(e));}
    finally{
      this.abort=null;this.saving=false;$("pubClose").disabled=false;$("pubCancel").hidden=true;
      for(const b of $("pubDialog").querySelectorAll("#pubActions button,#pubBody button,#pubIntro button,#pubBody input,#pubCopy"))b.disabled=false;
    }
  }
  async preview(){
    await this.work(async options=>{
      this.plan=await this.pub.annotations.plan(this.src,this.dst,options);
      this.paint(true);
      options.progress(this.plan.length?"原文 "+this.plan.length+" 条 · 完全匹配 "+this.plan.filter(r=>r.status==="exact").length+" 条 · 待核对 "+this.plan.filter(r=>r.status==="review").length+" 条":"这份 PDF 没有可用批注。");
    });
  }
  async runAI(suggest){
    const {$,api,pub,el}=this;
    if(suggest&&!this.plan?.some(r=>r.status==="review"&&!r.ai)){
      $("pubProgress").textContent="暂无需要 AI 定位的候选。";return;
    }
    await this.work(async options=>{
      const model=api.activeModel();
      const text=suggest?"将发送最多 12 条待核对的原文选段及候选文字，建议结果仍需手动确认。":"将发送两版题名、日期、编号、摘要和所选 PDF 的正文片段。";
      if(!await this.confirm(suggest?"确认辅助定位":"确认比较",text+"\n不发送批注评论、笔记或对话。可能产生费用。\n\n"+model.baseUrl+"\n"+model.model+"\n\n继续吗？"))return;
      if(suggest){
        const selected=this.chosen();
        const n=await pub.compare.suggest({annotations:pub.annotations,rows:this.plan,model,...options});
        this.paint(false,selected.filter(id=>!this.plan.find(r=>r.id===id)?.ai));
        options.progress("AI 提供 "+n+" 条定位建议，请核对后勾选。");
      }else{
        const result=await pub.compare.compare({preprint:this.row.preprint,article:this.row.article,
          sourceAttachment:this.src,targetAttachment:this.dst,model,...options});
        $("pubBody").replaceChildren();el($("pubBody"),"div",result,"pubReport");
        options.progress("比较结果仅在本窗口显示。");
      }
    });
  }
  chosen(){
    return [...this.$("pubBody").querySelectorAll("input:checked")].map(input=>input.value);
  }
  paint(exact,keep=[]){
    const {$,el,btn,pub}=this,body=$("pubBody");
    body.replaceChildren();
    const labels={exact:"完全匹配",review:"待核对",manual:"保留原文",copied:"已复制"};
    for(const r of this.plan){
      const box=el(body,"section",null,"pubNote"),head=el(box,"div",null,"pubMeta");
      el(head,"span",labels[r.status],"pubPill "+r.status);el(head,"small",r.reason);
      const pick=r.status==="review"||r.status==="exact";
      let input;
      if(pick){
        const label=el(head,"label",null,"option");
        input=el(label,"input");input.type="checkbox";input.value=r.id;
        input.checked=(exact&&r.status==="exact")||keep.includes(r.id);
        el(label,"span",r.status==="review"?"已核对，复制":"复制");
      }
      if(r.text)el(box,"blockquote",r.text);
      btn(box,"查看原批注",async()=>{
        const win=Zotero.getMainWindow();await Zotero.Reader.open(this.src.id,{annotationID:r.id},{window:win});win.focus();
      });
      if(!pick)continue;
      const match=el(box,"p","正式版第 "+r.page+" 页　"+r.match);
      if(r.choices.length>1){
        const choices=el(box,"div",null,"pubTools");
        r.choices.forEach((item,i)=>{
          const b=btn(choices,"候选 "+(i+1)+" · 第 "+item.page+" 页",()=>{
            pub.annotations.select(r,i);r.ai=false;r.reason="已手动选择，请核对";input.checked=false;
            head.querySelector("small").textContent=r.reason;
            match.textContent="正式版第 "+r.page+" 页　"+r.match;
            for(const c of choices.children)c.classList.toggle("selected",c===b);
          },r.selected===i?"selected":"");
        });
      }
      btn(box,"在正式版中查看",async()=>{
        const win=Zotero.getMainWindow();await Zotero.Reader.open(this.dst.id,{position:pub.annotations.position(r)},{window:win});win.focus();
      });
    }
    $("pubCopy").hidden=!this.plan.some(r=>["exact","review"].includes(r.status));
  }
  async copy(){
    const ids=this.chosen();
    if(!ids.length){this.$("pubProgress").textContent="请先勾选要复制的批注。";return;}
    if(!await this.confirm("确认复制","将选中的 "+ids.length+" 条批注复制到期刊版 PDF，并保留全部原批注。确认复制吗？"))return;
    await this.work(async options=>{
      const {sources,targets,related}=this.pub.attachments(this.lib,this.row);
      if(!related||!sources.includes(this.src)||!targets.includes(this.dst))throw Error("关联或附件已改变，请刷新。");
      const n=await this.pub.annotations.copy(this.src,this.dst,this.plan,ids);
      this.paint(false);
      options.progress("已复制 "+n+" 条，原批注保持不变。");
    },true);
  }
};
