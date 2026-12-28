// 真实窗口逻辑，在隔离的 XHTML 控件和服务中核对授权、配置、诊断与原有备份按钮。
const test=require("node:test");
const assert=require("node:assert/strict");
const {readFileSync}=require("node:fs");
const {join}=require("node:path");
const {runInNewContext}=require("node:vm");
const read=name=>readFileSync(join(__dirname,"..","content","windows","backup."+name),"utf8");
const layout=read("xhtml"),script=read("js");
class Field{
  constructor(tag){Object.assign(this,{tag,children:[],text:"",value:"",dataset:{},hidden:false,checked:false,classList:{toggle(){}}});}
  get textContent(){return this.text+this.children.map(n=>n.textContent).join("");}
  set textContent(v){this.text=String(v);this.children=[];}
  appendChild(n){this.children.push(n);}
  setAttribute(k,v){this[k]=v;}
  replaceChildren(){this.textContent="";}
}
async function setup(){
  const nodes=new Map(),main=new Field("main");
  for(const [,tag,attrs] of layout.matchAll(/<(\w+)\s+([^>]*\bid="[^"]+"[^>]*)>/g)){
    const node=new Field(tag);
    for(const [,key,v] of attrs.matchAll(/(\w+)="([^"]+)"/g))node[key]=v;
    assert.ok(!nodes.has(node.id));nodes.set(node.id,node);
  }
  const $=id=>nodes.get(id);
  const document={createElementNS:(_,t)=>new Field(t),getElementById:$,querySelector:()=>main,
    querySelectorAll:q=>[...nodes.values()].filter(n=>q.split(",").includes(n.tag))};
  const seen=[],window=Object.assign(new EventTarget(),{confirm:msg=>{seen.push(msg);return false;}});
  let cfg={mode:"follow",url:"",username:"",folder:"",parts:{chat:true,library:true,tracker:true,prompts:false}};
  const info={host:"example.invalid",automatic:true,interval:5,scope:"a",active:false,history:[
    {time:3,mode:"follow",uploaded:1,warning:"测试提示"}]};
  const syncService={
    listeners:new Set(),config:()=>structuredClone(cfg),info:()=>({...info,mode:cfg.mode,available:cfg.mode!=="off"}),
    configure:async v=>{seen.push("configure");cfg=structuredClone(v);cfg.hasPassword=!!cfg.password;delete cfg.password;info.automatic=false;},
    automatic:async on=>{seen.push("automatic");info.automatic=on;},
    interval:async n=>{info.interval=n;},
    run:async()=>{seen.push("run");return {};},
    probe:async()=>{seen.push("probe");return "连接成功";},
    diagnose:async()=>{seen.push("diagnose");return [{label:"附件",level:"ok",detail:"本机已验证"}];},
    compare:async()=>{seen.push("compare");return [{label:"文库分类",level:"warn",detail:"<PtBi2> 位置不同",action:"核对另一台电脑"}];}
  };
  const backup={readStatus:async()=>({}),stats:async()=>({projects:2}),list:async()=>[],create:async()=>{seen.push("backup");return {bytes:123};}};
  class FilePicker{modeGetFolder=2;returnOK=0;file="D:/private";init(win,title,mode){assert.equal(mode,2);}async show(){return 0;}}
  runInNewContext(script,{document,window,IOUtils:{exists:async()=>false},ChromeUtils:{importESModule:()=>({Zotero:{DeepSeek:{syncService,backup}},FilePicker})}});
  await new Promise(done=>setImmediate(done));
  return {$,window,seen,syncService,
    input:(id,v)=>{$(id).value=v;$(id).oninput();},
    mode:k=>{for(const n of nodes.values())if(n.name==="mode")n.checked=n.value===k;$("mode-"+k).onchange();}
  };
}
test("既有配置和间隔保留，独立地址修改期间禁止同步，保存不自动上传",async()=>{
  const {$,seen,input,mode,syncService}=await setup();
  assert.ok(!layout.includes("<select"));
  assert.match(layout,/edit-menu\.js/);
  await $("create").onclick();assert.deepEqual(seen,["backup"]);
  $("syncTab").onclick();
  assert.equal($("mode-follow").checked,true);
  assert.equal($("part-prompts").checked,false);
  assert.equal($("toggle").textContent,"关闭");
  assert.equal($("interval").value,5);
  input("interval","12");await $("saveInterval").onclick();assert.equal(syncService.info().interval,12);
  mode("dav");assert.equal($("davFields").hidden,false);
  input("password","temporary");input("url","https://dav.invalid/");
  assert.equal($("password").value,"");
  input("username","demo");input("password","mock-password");
  assert.equal($("sync").disabled,true);assert.equal($("probe").disabled,true);
  $("part-prompts").checked=true;$("part-prompts").onchange();
  await $("saveConfig").onclick();
  assert.deepEqual(seen,["backup","configure"]);
  assert.equal($("password").value,"");assert.equal(syncService.config().parts.prompts,true);
  assert.equal($("toggle").textContent,"开启");
  await $("probe").onclick();assert.equal($("status").textContent,"连接成功");
  await $("sync").onclick();assert.match(seen.at(-1),/自定义提示词/);assert.doesNotMatch(seen.at(-1),/mock-password/);
  assert.ok(!seen.includes("run"));
});
test("官方存储明确提醒附件配额，文件夹使用选择器，仅本机禁用传输",async()=>{
  const {$,seen,mode,syncService,window}=await setup();
  $("syncTab").onclick();mode("zotero");
  await $("saveConfig").onclick();await $("toggle").onclick();
  assert.match(seen.at(-1),/配额/);assert.ok(!seen.includes("automatic"));
  window.confirm=()=>true;await $("toggle").onclick();
  assert.deepEqual(seen.slice(-2),["automatic","run"]);
  assert.match($("status").textContent,/等待两端/);
  mode("folder");await $("chooseFolder").onclick();assert.equal($("syncFolder").value,"D:/private");
  await $("saveConfig").onclick();assert.equal(syncService.config().folder,"D:/private");
  mode("off");$("discard").onclick();assert.equal($("mode-folder").checked,true);
  mode("off");await $("saveConfig").onclick();
  for(const id of ["sync","probe","saveInterval","toggle"])assert.equal($(id).disabled,true);
});
test("诊断页仅按需访问云端，安全渲染层级差异、操作建议及同步记录",async()=>{
  const {$,seen}=await setup();
  await $("healthTab").onclick();assert.deepEqual(seen,["diagnose"]);
  assert.match($("healthRows").textContent,/本机已验证/);
  assert.match($("log").textContent,/测试提示/);
  await $("compare").onclick();assert.deepEqual(seen,["diagnose","compare"]);
  assert.match($("cloudRows").textContent,/<PtBi2> 位置不同核对另一台电脑/);
  $("localTab").onclick();assert.equal($("local").hidden,false);assert.equal($("health").hidden,true);
});
