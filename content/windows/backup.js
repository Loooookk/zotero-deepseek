var { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");
(function(){
  "use strict";
  const plugin=Zotero.DeepSeek,b=plugin.backup,s=plugin.syncService,$=id=>document.getElementById(id);
  const labels={chats:"单篇会话",messages:"对话消息",history:"文库问答",projects:"科研项目",research:"研究记录",extras:"其他档案",monitors:"追踪配置",ai:"研读历史",papers:"候选题录"};
  const types={upgrade:"升级前",beforeUpdate:"更新前",manual:"手动备份",rollback:"恢复前",import:"导入备份",firstSync:"首次同步前"};
  const fmt=t=>new Date(t).toLocaleString("zh-CN",{hour12:false});
  const bytes=n=>n>=1048576?(n/1048576).toFixed(1)+" MB":Math.max(1,Math.ceil(n/1024))+" KB";
  const el=(tag,parent,text)=>{const node=document.createElementNS("http://www.w3.org/1999/xhtml",tag);parent.appendChild(node);if(text!=null)node.textContent=text;return node;};
  const state=(msg,error=false)=>{$("status").textContent=msg;$("status").classList.toggle("error",error);};
  const modes={
    follow:"跟随 Zotero 的 WebDAV",dav:"独立 WebDAV",zotero:"Zotero 官方存储",folder:"网盘同步文件夹",off:"仅本机"
  };
  const help={
    follow:"使用 Zotero 中已验证的 HTTPS WebDAV 账号和地址。服务端需允许在 zotero 文件夹旁创建专用目录。",
    dav:"填写完整的 HTTPS WebDAV 地址。可与 Zotero 的附件服务分开设置，适合用官方存储保存 PDF 的用户。",
    zotero:"每台设备在个人文库中维护一份「DeepSeek 同步快照」附件，占用官方存储配额。请保留原名和位置，等待两端完成 Zotero 附件同步。",
    folder:"选择两台电脑都在同步的私人文件夹，例如坚果云客户端的同一目录。普通文件夹不会自动联网。请勿选 Zotero 数据目录。",
    off:"对话、项目和研读只存在本机，可手动导出 ZIP。已上传的副本会保留。Zotero 文库和 PDF 仍按原设置同步。"
  };
  const parts={chat:"单篇论文问答与引用",library:"文献库问答、引用、项目、研究记录、矩阵和图表",tracker:"追踪参数、研读成果、反馈和关联题录",prompts:"自定义提示词"};
  const tabs={local:"localTab",remote:"syncTab",health:"healthTab"};
  const modeKeys=Object.keys(modes),partKeys=Object.keys(parts);
  const activeMode=()=>modeKeys.find(k=>$("mode-"+k).checked)||"follow";
  const counts=(r,mode=r.mode)=>(mode==="zotero"||mode==="folder"?"写入 ":"上传 ")+(r.uploaded||0)+
    " · 接收 "+(r.downloaded||0)+" · 冲突 "+(r.conflicts||0)+" · 跳过 "+(r.skipped||0);
  let busy=false,editing=false,dirty=false,saved=null;
  function lock(v){
    busy=v;
    for(const n of document.querySelectorAll("button,input")){
      if(!Object.values(tabs).includes(n.id)&&n.id!=="folder")n.disabled=busy;
    }
    updateSync();
  }
  async function work(msg,fn){
    if(busy)return;
    lock(true);state(msg);
    try{const text=await fn();if(!window.closed)state(text||"");}
    catch(e){if(!window.closed)state(e.message||String(e),true);}
    finally{if(!window.closed)lock(false);}
  }
  function tab(name){
    for(const [panel,button] of Object.entries(tabs)){
      $(panel).hidden=name!==panel;
      $(button).setAttribute("aria-pressed",String(name===panel));
    }
    document.querySelector("main").scrollTop=0;
    if(!busy)state("");
    updateSync();
    if(name==="health"&&!busy)return inspect();
  }
  function fillConfig(){
    saved=s.config();
    for(const k of modeKeys)$("mode-"+k).checked=saved.mode===k;
    for(const k of partKeys)$("part-"+k).checked=!!saved.parts[k];
    $("url").value=saved.url||"";
    $("username").value=saved.username||"";
    $("syncFolder").value=saved.folder||"";
    $("password").value="";
    formChanged();
  }
  function formValues(){
    const mode=activeMode();
    return {
      mode,
      url:mode==="dav"?$("url").value.trim():saved.url,
      username:mode==="dav"?$("username").value.trim():saved.username,
      password:mode==="dav"?$("password").value:"",
      folder:mode==="folder"?$("syncFolder").value:saved.folder,
      parts:Object.fromEntries(partKeys.map(k=>[k,$("part-"+k).checked]))
    };
  }
  function formChanged(){
    if(!saved)return;
    const v=formValues(),mode=v.mode;
    const sameServer=v.url===(saved.url||"")&&v.username===(saved.username||"");
    dirty=mode!==saved.mode||!!v.password||(mode==="dav"&&!sameServer)||
      (mode==="folder"&&v.folder!==saved.folder)||partKeys.some(k=>v.parts[k]!==!!saved.parts[k]);
    $("davFields").hidden=mode!=="dav";
    $("folderFields").hidden=mode!=="folder";
    $("scopeFields").hidden=mode==="off";
    $("modeHelp").textContent=help[mode];
    $("password").placeholder=saved.hasPassword&&sameServer?"留空使用已保存的凭据":"请输入密码或应用授权码";
    $("config").classList.toggle("dirty",dirty);
    $("changeHint").textContent=dirty?"修改尚未生效。更换目标或同步范围后，请重新开启自动同步。":"更改设置会保留现有数据。";
    if(!busy)state("");
    updateSync();
  }
  function updateSync(){
    if(window.closed)return;
    const a=s?.info()||{available:false,reason:"同步模块尚未就绪。"};
    const mode=a.mode||saved?.mode||"follow",off=mode==="off",automatic=a.automatic||a.changed;
    if(!editing)$("interval").value=a.interval||5;
    $("targetName").textContent=modes[mode]||"跨设备同步";
    const dest=mode==="folder"?saved?.folder:a.host;
    $("server").textContent=off?help.off:!a.available?a.reason:mode==="zotero"?"个人文库 · 写入本机附件后请等待 Zotero 原生同步。":"个人文库 · "+dest;
    $("badge").textContent=off?"同步已关":a.active?"同步中…":a.changed?"设置已变化，自动同步暂停":!a.available?"需要配置":a.automatic?"每 "+a.interval+" 分钟":"自动同步已关";
    $("badge").dataset.level=off?"info":a.changed||!a.available||a.warning?"warn":a.automatic||a.active?"ok":"info";
    $("toggle").textContent=automatic?"关闭":"开启";
    $("toggle").setAttribute("aria-pressed",String(!!a.automatic));
    $("toggle").disabled=busy||a.active||(!automatic&&(dirty||!a.available||off));
    $("sync").disabled=$("probe").disabled=busy||a.active||dirty||!a.available||off;
    $("interval").disabled=$("saveInterval").disabled=busy||off;
    $("saveConfig").disabled=busy||a.active||!dirty;
    $("discard").disabled=busy||!dirty;
    const r=a.last;
    $("last").hidden=off;
    $("last").textContent=r?"上次同步 "+fmt(r.time)+" · "+counts(r,mode):"当前目标还没有同步记录。";
    $("syncError").hidden=!a.warning;
    $("syncError").textContent=a.warning||"";
    if(!$("health").hidden)showLog(a.history||[]);
  }
  function showLog(history){
    const list=$("log");list.replaceChildren();
    if(!history.length)el("p",list,"暂无记录。执行一次助手同步后可在这里查看结果。");
    for(const r of [...history].sort((x,y)=>y.time-x.time)){
      const row=el("div",list);row.className="line";
      el("strong",row,fmt(r.time)+" · "+(modes[r.mode]||"助手"));
      const info=el("div",row);
      el("p",info,counts(r));
      if(r.warning)el("p",info,r.warning).className="warning";
    }
  }
  function showChecks(id,rows){
    const list=$(id);list.replaceChildren();
    if(!rows.length)el("p",list,"没有可展示的结果，请稍后重新检查。");
    for(const check of rows){
      const row=el("div",list);row.className="result";row.dataset.level=check.level;
      el("span",row,({ok:"正常",warn:"需检查",error:"异常",info:"提示"})[check.level]||"提示").className="flag";
      el("strong",row,check.label);
      if(check.detail)el("p",row,check.detail);
      if(check.action)el("p",row,check.action).className="action";
    }
  }
  function inspect(){
    return work("正在读取本机同步状态…",async()=>{
      $("checkedAt").textContent="";
      $("healthRows").replaceChildren();
      const rows=await s.diagnose();
      if(window.closed)return;
      showChecks("healthRows",rows);
      $("checkedAt").textContent=fmt(Date.now());
      return "本机检查完成。";
    });
  }
  function compare(){
    return work("正在核对分类…",async()=>{
      $("cloudPanel").hidden=false;
      $("comparedAt").textContent="";
      $("cloudRows").textContent="正在读取云端分类…";
      try{
        const rows=await s.compare();
        if(window.closed)return;
        showChecks("cloudRows",rows);
        $("comparedAt").textContent=fmt(Date.now());
        return rows.some(r=>r.level==="warn"||r.level==="error")?"请查看上方的分类对照提示。":"已更新分类对照结果。";
      }catch(e){
        if(!window.closed)$("cloudRows").textContent="对照未完成，请检查 Zotero 登录和网络后重试。";
        throw e;
      }
    });
  }
  async function refresh(){
    const st=await b.readStatus(),m=await b.stats(),items=await b.list();
    $("summary").replaceChildren();
    for(const k of ["chats","history","projects","research","ai","papers"]){
      const node=el("span",$("summary"));el("b",node,String(m[k]));el("span",node,labels[k]);
    }
    $("summary").title="单篇对话中的消息 "+m.messages+" 条，其他档案 "+m.extras+" 条，追踪配置 "+m.monitors+" 条";
    $("audit").textContent=(st.time?fmt(st.time)+" · ":"")+(b.notice||st.note||"升级前将自动创建本机快照。")+
      (st.diff?.length?" · "+st.diff.map(k=>labels[k]+" "+st.beforeCheck[k]+" → "+st.afterCheck[k]).join("，"):"");
    $("audit").classList.toggle("warning",/变化|失败|回退/.test($("audit").textContent));
    const pending=await IOUtils.exists(b.queue)?await IOUtils.readJSON(b.queue):null;
    $("queued").hidden=!pending;
    if(pending)$("queued").querySelector("span").textContent="下次启动将恢复 "+fmt(items.find(x=>x.id===pending.id)?.time||Date.now())+" 的备份。";
    $("total").textContent=items.length+" 份";
    const list=$("snapshots");list.replaceChildren();
    if(!items.length)el("p",list,"还没有备份，点击「立即备份」保存当前数据。");
    for(const item of items){
      const row=el("div",list);row.className="line";
      const left=el("div",row);
      if(item.invalid){el("strong",left,fmt(item.time)+" · 备份清单损坏，原文件已保留");continue;}
      const c=item.counts;
      el("strong",left,fmt(item.time)+"  ·  "+(types[item.reason]||"本机快照"));
      el("small",left,"版本 "+item.version+" · "+bytes(item.bytes)+" · 单篇 "+c.chats+" · 文库问答 "+c.history+" · 项目 "+c.projects+" · 研究 "+c.research+" · 研读 "+c.ai);
      el("button",row,"校验").onclick=()=>work("正在检查文件和数据库…",async()=>{
        await b.verify(item.id);return "校验通过 · "+item.files.length+" 个文件，记录数量一致。";
      });
      el("button",row,"恢复…").onclick=()=>work("正在检查备份…",()=>restore(item));
    }
    updateSync();
  }
  async function restore(m){
    const result=await b.verify(m.id);
    const a=result.counts;
    if(!window.confirm("将于下次启动时用这份备份替换插件数据，包括未发送草稿。恢复前自动备份当前数据，不改动 Zotero 主文库或 PDF。恢复后自动同步会暂停，核对后可重新开启。\n\n"+
      fmt(result.time)+"\n单篇会话 "+a.chats+" · 文库问答 "+a.history+" · 项目 "+a.projects+" · 研究记录 "+a.research+" · AI 研读 "+a.ai+
      (result.portable?"\n导入的自动联网与自动研读将保持关闭。":"")+"\n\n请核对原文库与账号。确认安排恢复吗？"))return "未安排恢复。";
    await b.schedule(result.id);await refresh();return "已安排恢复，请在方便时正常退出并重新打开 Zotero。";
  }
  async function pick(save){
    const {FilePicker}=ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");
    const p=new FilePicker();p.init(window,save?"导出插件数据":"选择受信任的插件备份",save?p.modeSave:p.modeOpen);
    p.appendFilter("备份 ZIP","*.zip");
    if(save){p.defaultExtension="zip";p.defaultString="Zotero-DeepSeek-"+new Date().toISOString().slice(0,10)+".zip";}
    const code=await p.show();
    return code===p.returnOK||code===p.returnReplace?p.file:null;
  }
  $("create").onclick=()=>work("正在写入本地快照…",async()=>{const m=await b.create();await refresh();return "备份完成 · "+bytes(m.bytes);});
  $("export").onclick=()=>work("导出包含对话和研究内容的 ZIP…",async()=>{
    const file=await pick(true);if(!file)return "";
    await b.exportZip(file);return "已导出 · "+file;
  });
  $("import").onclick=()=>work("正在导入并校验…",async()=>{
    const file=await pick(false);if(!file)return "";
    const m=await b.importZip(file);await refresh();return restore(m);
  });
  $("cancel").onclick=()=>work("正在取消…",async()=>{await b.cancel();await refresh();return "已取消恢复。";});
  $("folder").onclick=()=>Zotero.File.pathToFile(b.root).launch();
  $("refresh").onclick=()=>$("health").hidden?work("正在核对…",refresh):inspect();
  for(const [panel,button] of Object.entries(tabs))$(button).onclick=()=>tab(panel);
  for(const k of modeKeys)$("mode-"+k).onchange=()=>{$("password").value="";formChanged();};
  for(const k of partKeys)$("part-"+k).onchange=formChanged;
  for(const k of ["url","username","password"])$(k).oninput=()=>{
    if(k!=="password")$("password").value="";
    formChanged();
  };
  $("chooseFolder").onclick=()=>work("选择同步文件夹…",async()=>{
    const {FilePicker}=ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");
    const p=new FilePicker();p.init(window,"选择私人同步文件夹",p.modeGetFolder);
    if(await p.show()===p.returnOK&&p.file){
      $("syncFolder").value=p.file;formChanged();
    }
  });
  $("discard").onclick=fillConfig;
  $("saveConfig").onclick=()=>work("正在保存设置…",async()=>{
    const v=formValues();
    if(v.mode!=="off"&&!Object.values(v.parts).some(Boolean))throw Error("请至少选择一类同步内容，或选择「仅本机」。");
    await s.configure(v);
    if(window.closed)return;
    fillConfig();
    document.querySelector("main").scrollTop=0;
    return v.mode==="off"?"已保存，助手跨设备同步已关闭。":s.info().automatic?"已保存，原自动同步仍然有效。":"设置已保存。可测试连接，然后选择立即同步或开启自动同步。";
  });
  $("probe").onclick=()=>work("正在检查已保存的同步目标…",()=>s.probe());
  $("inspect").onclick=inspect;
  $("compare").onclick=compare;
  $("interval").oninput=()=>{editing=true;};
  const saveInterval=async()=>{
    const n=Number($("interval").value);
    await s.interval(n);editing=false;
    return "已保存 · 每 "+n+" 分钟同步一次"+(s.info().automatic?"":"，当前自动同步已关闭");
  };
  $("saveInterval").onclick=()=>{editing=true;return work("正在保存间隔…",saveInterval);};
  $("interval").onkeydown=e=>{if(e.key==="Enter"&&!e.isComposing)$("saveInterval").click();};
  function consent(i,auto){
    const cfg=s.config(),mode=cfg.mode;
    const dest=mode==="folder"?cfg.folder:mode==="dav"?cfg.url:i.host;
    const selected=partKeys.filter(k=>cfg.parts[k]).map(k=>parts[k]).join("、");
    const special=mode==="zotero"?"\n将创建或更新本机专用的 Zotero 附件，会占用官方配额。请等待两端完成附件同步。":
      mode==="folder"?"\n文件传输由你的网盘或文件同步工具完成。":"";
    return window.confirm((auto?"开启每 "+i.interval+" 分钟自动同步并立即同步":"现在同步一次")+"？\n\n"+
      modes[mode]+(dest?" · "+dest:"")+"\n将发送和接收"+selected+"。"+special+
      "\n\n同步内容为明文。请仅使用私人存储，并在每台设备上分别授权。");
  }
  async function run(auto){
    if(editing&&auto&&!s.info().automatic&&!s.info().changed)await saveInterval();
    const i=s.info();
    if(auto&&(i.automatic||i.changed)){await s.automatic(false);return "已关闭自动同步，已有记录会保留。";}
    if(dirty||!i.available||!consent(i,auto))return "未开始同步。";
    if(auto)await s.automatic(true,i.scope);
    const r=await s.run(i.scope);
    if(window.closed)return;
    await refresh();
    if(r.errors?.length)return "部分内容尚未同步，请查看提示。";
    if(r.skipped)return "部分记录已跳过。请先完成文库同步，关闭正在编辑的记录后重试。";
    if(i.mode==="zotero")return "本机处理完成。请等待两端完成 Zotero 附件同步，再在另一台设备同步助手。";
    if(i.mode==="folder")return "本机处理完成。请等待文件夹传输完毕，再在另一台设备同步助手。";
    return "同步完成。重新打开对应页面即可查看。";
  }
  $("toggle").onclick=()=>work("正在更新同步设置…",()=>run(true));
  $("sync").onclick=()=>work("正在同步，请稍候…",()=>run(false));
  s?.listeners.add(updateSync);
  window.addEventListener("unload",()=>{s?.listeners.delete(updateSync);$("password").value="";},{once:true});
  if(s)fillConfig();
  work("正在核对本机数据…",refresh);
})();
