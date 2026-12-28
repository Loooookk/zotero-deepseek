/* 本机授权与用户、目标、同步范围绑定，兼容 2.9 时代的默认授权。 */
var DSSyncService=class DSSyncService {
  constructor(plugin,engine){
    this.plugin=plugin;
    this.engine=engine||new DSChatSync(plugin);
    this.path=PathUtils.join(plugin.backup.root,"sync.json");
    this.state={};
    this.engine.options=()=>this.state.target||{};
    this.closed=false;
    this.running=null;
    this.listeners=new Set();
    this.pending=Promise.resolve();
  }
  config(){return DSSyncTargets.view(this.state.target);}
  async configure(input){
    if(this.running||this.setting||this.testing||this.closed)throw Error("请等待当前操作完成。");
    this.setting=true;
    try{
      const target=DSSyncTargets.prepare(input,this.state.target);
      const previous=this.info();
      const changed=JSON.stringify(this.config())!==JSON.stringify(DSSyncTargets.view(target))||!!input.password;
      const reset=changed||previous.changed||target.mode==="off";
      await this.store({target,...(reset?{automatic:false,scope:"",protectedScope:"",last:null,warning:"",failures:0,retry:0}:{})});
    }finally{this.setting=false;}
  }
  async probe(){
    if(this.running||this.testing||this.setting||this.closed)throw Error("请等待当前操作完成。");
    this.testing=true;
    try{return await this.engine.probe();}finally{this.testing=false;}
  }
  diagnose(){return DSSyncDiagnostics.inspect(this.plugin);}
  async compare(){
    const failed=(detail,action)=>[{level:"warn",label:"云端分类未核实",detail,action}];
    const runner=Zotero.Sync.Runner;
    if(!runner?.enabled||!Zotero.Users.getCurrentUserID())return failed("当前没有已登录的 Zotero 账号。","请先登录并完成文库同步。");
    if(runner.syncInProgress)return failed("Zotero 正在同步。","请在同步完成后重新对照。");
    // 与原生文件下载使用同一 Zotero 客户端。凭据仅用于当前用户的官方只读请求。
    try{
      const uid=Zotero.Users.getCurrentUserID();
      if(new URL(runner.baseURL).origin!=="https://api.zotero.org")return failed("当前使用自定义 Zotero 服务。","请改用网页版核对。");
      const client=runner.getAPIClient({apiKey:await Zotero.Sync.Data.Local.getAPIKey()});
      if(!client.apiKey||uid!==Zotero.Users.getCurrentUserID()||this.closed)throw Error();
      const result=await DSSyncDiagnostics.compare(client);
      if(uid!==Zotero.Users.getCurrentUserID()||this.closed)throw Error();
      return result;
    }catch{return failed("无法读取完整的云端分类，未改动文库。","请检查网络和账号，或登录 Zotero 网页文库核对。");}
  }
  history(record){
    return [{mode:this.state.target?.mode||"follow",...record},...(this.state.history||[])].slice(0,20);
  }
  info(){
    const info=this.engine.info();
    const same=!!(info.scope&&this.state.scope===info.scope);
    return {...info,mode:this.state.target?.mode||"follow",history:this.state.history||[],interval:this.minutes(),automatic:same&&!!this.state.automatic,changed:!same&&!!this.state.automatic,
      active:!!this.running,last:same?this.state.last:null,warning:same?this.state.warning:""};
  }
  notify(){
    for(const cb of this.listeners)try{cb();}catch{}
  }
  async start(){
    if(await IOUtils.exists(this.path)){
      try{this.state=await IOUtils.readJSON(this.path)||{};}catch{this.state={};}
    }
    Zotero.uiReadyPromise.then(()=>{
      if(this.closed)return;
      this.first=setTimeout(()=>this.tick(),45000);
      this.reschedule();
    });
  }
  minutes(){
    const n=this.state.interval;
    return Number.isInteger(n)&&n>=1&&n<=10080?n:5;
  }
  reschedule(){
    clearInterval(this.loop);
    if(!this.closed)this.loop=setInterval(()=>this.tick(),this.minutes()*60000);
  }
  async interval(minutes){
    if(!Number.isInteger(minutes)||minutes<1||minutes>10080)throw Error("同步间隔请输入 1 到 10080 之间的整数分钟数。");
    await this.store({interval:minutes});
    clearTimeout(this.first);
    this.reschedule();
  }
  store(values){
    const writing=this.pending.then(async()=>{
      const payload={...this.state,...values};
      await IOUtils.writeJSON(this.path,payload,{tmpPath:this.path+".tmp"});
      this.state=payload;
    });
    this.pending=writing.catch(()=>{});
    return writing.then(()=>this.notify());
  }
  async automatic(enable,scope){
    if(!enable){await this.store({automatic:false});return;}
    const info=this.info();
    if(!info.available||!scope||scope!==info.scope)throw Error("同步账户或服务器发生变化，请重新确认。");
    const reset=this.state.scope!==scope;
    await this.store({scope,automatic:true,...(reset?{last:null,warning:""}:{})});
  }
  async tick(){
    try{
      if(this.closed||this.running||this.testing||this.setting||!this.state.automatic)return;
      const i=this.info();
      if(!i.automatic||!i.available||this.state.retry>Date.now())return;
      await this.run(i.scope);
    }catch{ /* 失败信息保存在本机数据与备份页 */ }
  }
  async sync(scope){
    const info=this.info();
    if(!info.available||scope!==info.scope||!scope)throw Error("账号或同步目标不匹配，同步已暂停。");
    if(await IOUtils.exists(this.plugin.backup.queue))throw Error("已有恢复计划。请先完成或取消恢复。");
    if(this.state.scope!==scope)await this.store({scope,last:null,automatic:false,warning:"",failures:0});
    try{
      await this.plugin.backup.flush();
      if(this.state.protectedScope!==scope){
        const b=this.plugin.backup;
        if(Object.values(await b.stats()).some(Boolean))await b.snapshot("firstSync");
        await this.store({protectedScope:scope});
      }
      if(this.closed)throw Error("插件正在关闭。");
      const result=await this.engine.run(scope);
      const last={time:Date.now(),uploaded:result.uploaded,downloaded:result.downloaded,
        conflicts:result.conflicts,skipped:result.skipped};
      const warning=(result.errors||[]).join(" · ").slice(0,280);
      await this.store({last,warning,history:this.history({...last,warning}),failures:0,retry:0});
      return result;
    }catch(e){
      if(!this.closed){
        const n=Math.min(6,1+(this.state.failures||0));
        const warning=String(e.message||"同步失败").slice(0,240);
        await this.store({warning,history:this.history({time:Date.now(),warning}),failures:n,retry:Date.now()+Math.min(120,5*2**(n-1))*60000});
      }
      throw e;
    }
  }
  run(scope){
    if(this.closed||this.setting||this.testing)return Promise.reject(Error("目标正在调整、检测或插件正在关闭。"));
    if(this.running)return this.running;
    this.running=this.plugin.backup.serial(()=>this.sync(scope)).finally(()=>{this.running=null;this.notify();});
    this.notify();
    return this.running;
  }
  async shutdown(){
    this.closed=true;clearTimeout(this.first);clearInterval(this.loop);
    await this.engine.shutdown();
    await this.running?.catch(()=>{});await this.pending;
  }
};
