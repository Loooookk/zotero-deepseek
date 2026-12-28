// 以临时文库、可重新启动的工作区和真实窗口脚本核对读写范围。测试不访问文库或外网。
const test=require("node:test");
const assert=require("node:assert/strict");
const {readFileSync}=require("node:fs");
const {join}=require("node:path");
const {runInNewContext}=require("node:vm");
const read=path=>readFileSync(join(__dirname,"../content/windows",path),"utf8");
const layout=read("tracker.xhtml"),script=read("tracker.js");
const settle=()=>new Promise(r=>setImmediate(r));
class Element extends EventTarget {
  constructor(tag){
    super();
    Object.assign(this,{tag,children:[],className:"",style:{},value:"",hidden:false,checked:false,
      dataset:{},disabled:false,scrollTop:0,isConnected:true,attrs:{},text:""});
  }
  get textContent(){return this.text+this.children.map(b=>b.textContent??b).join("");}
  set textContent(v){this.text=String(v);this.children=[];}
  classList={
    toggle:(key,set)=>{
      const keys=new Set(this.className.split(" ").filter(Boolean));
      if(set)keys.add(key);else keys.delete(key);
      this.className=[...keys].join(" ");
    },
  };
  setAttribute(k,v){this.attrs[k]=v;}
  showModal(){this.open=true;}
  close(){this.open=false;this.dispatchEvent(new Event("close"));}
  append(...nodes){this.children.push(...nodes);}
  prepend(...nodes){this.children.unshift(...nodes);}
  replaceChildren(){this.textContent="";}
  querySelectorAll(sel){
    const result=[];
    for(const n of this.children){
      if(typeof n==="string")continue;
      if(n.tag+"."+n.className===sel||sel==="#"+n.id||sel===n.tag)result.push(n);
      result.push(...n.querySelectorAll(sel));
    }
    return result;
  }
  querySelector(sel){return this.querySelectorAll(sel)[0]||null;}
  focus(){}
  scrollIntoView(){}
  async click(){
    this.dispatchEvent(new Event("click"));
    await settle();
  }
}
function setup(storage=new Map(),project,lib=1){
  const nodes=new Map();
  for(const [,tag,props] of layout.matchAll(/<(\w+)\s+([^>]*\bid="[^"]+"[^>]*)>/g)){
    const e=new Element(tag);
    for(const [,name,value] of props.matchAll(/(\w+)="([^"]+)"/g))e[name]=value;
    nodes.set(e.id,e);
  }
  const $=id=>nodes.get(id);
  const tabs=[...layout.matchAll(/data-tab="(\w+)"/g)].map(([,tab])=>{
    const b=new Element("button");b.dataset.tab=tab;return b;
  });
  const win=Object.assign(new EventTarget(),{name:"test",confirm:()=>true});
  const doc=Object.assign(new EventTarget(),{createElement:tag=>new Element(tag),getElementById:$,
    querySelectorAll:q=>q==="[data-tab]"?tabs:[]});
  const rows=Array.from({length:44},(_,i)=>({
    id:i+1,level:"high",feedback:"",seen:1,aiCount:i===0?1:0,score:96,
    detail:{force:{confirmed:true,terms:["PtBi2"],hits:[{field:"标题",term:"PtBi2"}]},category:"关键词命中",reasons:["强制追踪"]},
    data:{title:"Sample PtBi<sub>2</sub> "+(i+1),abstract:"Sample PtBi2",authors:["User"],date:"2026-02-01",sources:[]},
  }));
  const plugin={
    workspace:{set:(k,v)=>storage.set(k,structuredClone(v)), get:(k,fallback)=>structuredClone(storage.get(k)??fallback)},
    projects:{async list(){return [{id:"A",title:"First"},{id:"B",title:"Second"}];}},
    _windowArgs:new Map([["test",{lib,id:project}]]),backup:{open(){plugin.beganBackup=true;}},
    tracker:{
      store:{
        async counts(){return {force:rows.length,ai:1,all:rows.length};},
        async list(pid,lib,filter,q,offset,range){
          const result=filter==="ai"?rows.filter(r=>r.aiCount):rows;
          const found=result.findIndex(r=>r.id===range.anchor);
          if(found>=0)offset=Math.floor(found/40)*40;
          return {n:result.length,rows:result.slice(offset,offset+40),offset};
        },
        async aiHistory(){return [{ai:{category:"备份恢复",reason:"保留旧结论",time:1,model:"mock"},current:false}];},
        async config(){return null;},
      },
      async project(lib,pid){
        return {project:{title:pid==="A"?"First":"Second"},profile:{forceEnabled:true,days:700,keys:{openalex:"secret"},model:{apiKey:"do-not-persist"}},saved:true,seeds:[],research:[]};
      },
      sources(){return [];},jobs:new Map(),watchers:new Set(),drafts:new Map(),
    },
  };
  const Zotero={DeepSeek:plugin,Libraries:{get:()=>({name:"Demo"})}};
  const timer=(fn,ms)=>{const t=setTimeout(fn,ms);t.unref();return t;};
  runInNewContext(script,{window:win,document:doc,ChromeUtils:{importESModule:()=>({Zotero})},
    PublicationPanel:class {labels={};reset(){this.filter="all";this.limit=20;}journals(){}stop(){}async load(){}},
    clearTimeout,setTimeout:timer});
  return {storage,plugin,$,rows,win,tab:t=>tabs.find(b=>b.dataset.tab===t).click(),close:()=>win.dispatchEvent(new Event("unload"))};
}

test("新论文跨页前后切换，重启恢复搜索、筛选、选中、滚动位置和证据页",async()=>{
  const a=setup();await settle();
  assert.equal(a.$("list").children.length,40);
  assert.equal(a.$("currentCount").textContent,"44 条");
  assert.equal(a.$("prevPaper").disabled,true);
  await a.$("list").children[39].click();
  await a.$("nextPaper").click();
  assert.equal(a.$("list").children.length,4);
  assert.equal(a.$("detail").querySelector("h2").textContent,"Sample PtBi₂ 41");
  await a.$("prevPaper").click();
  assert.equal(a.$("detail").querySelector("h2").textContent,"Sample PtBi₂ 40");
  await a.$("detail").querySelector("#readerTabs").children[1].click();
  a.$("search").value="PtBi2";a.$("forceRecent").checked=true;a.$("forceHideKnown").checked=true;
  a.$("detail").scrollTop=79.88;a.$("list").scrollTop=701;
  a.close();
  const b=setup(a.storage);await settle();
  assert.match(b.$("detail").textContent,/本机匹配依据/);
  assert.equal(b.$("search").value,"PtBi2");
  assert.ok(b.$("forceRecent").checked&&b.$("forceHideKnown").checked);
  assert.equal(b.$("list").scrollTop,701);
  assert.equal(b.$("detail").scrollTop,80);
  b.rows.unshift({...b.rows[0],id:700});
  for(const fn of b.plugin.tracker.watchers)await fn("A","已完成",true);
  assert.equal(b.$("detail").querySelector("h2").textContent,"Sample PtBi₂ 40");
  assert.match(b.$("page").textContent,/41 条/);
  b.close();
});

test("项目与文库隔离，草稿仅在本机，切换与关闭时不持久化密钥和模型",async()=>{
  const a=setup();await settle();
  await a.$("projects").children[1].click();
  await a.tab("settings");
  a.$("oaKey").value="private-token";a.$("ssKey").value="private-key";a.$("plan").value="实验草稿";
  a.$("settings").dispatchEvent(new Event("input"));
  a.$("settings").scrollTop=107;
  a.close();
  assert.doesNotMatch(JSON.stringify([...a.storage]),/secret|private-|do-not-persist|oaKey|ssKey/);
  const b=setup(a.storage);await settle();
  assert.equal(b.$("title").textContent,"Second");
  assert.equal(b.$("settings").hidden,false);
  assert.equal(b.$("plan").value,"实验草稿");
  assert.equal(b.$("settings").scrollTop,107);
  assert.equal(b.$("oaKey").value,"");
  b.close();
  const c=setup(a.storage,"A");await settle();
  assert.equal(c.$("title").textContent,"First");
  assert.equal(c.$("plan").value,"");
  c.close();
  const d=setup(a.storage,"B",2);await settle();
  assert.equal(d.$("plan").value,"");
  d.close();
  const e=setup(a.storage,"B");await settle();
  await e.$("discard").click();
  e.close();
  assert.equal(a.storage.get("tracker:1:B").draft,null);
});

test("恢复历史研读不请求 AI，备份入口可直接打开",async()=>{
  const a=setup();await settle();
  await a.$("filters").children.find(b=>b.dataset.filter==="ai").click();
  assert.equal(a.$("currentCount").textContent,"1 条");
  assert.match(a.$("detail").querySelector("#reviewHistory").textContent,/历史研读.*保留旧结论/);
  await a.$("backup").click();
  assert.equal(a.plugin.beganBackup,true);
  a.close();
});

function recycle(){
  const entries=[{id:"A",libraryID:1,title:"First",updatedAt:123,selection:[],pending:[],links:[]}];
  const deleted=[],calls=[];
  return {
    calls,entries,deleted,
    async list(){return entries;},async load(lib,id){return entries.find(p=>p.id===id);},
    async remove(lib,id,stamp){
      calls.push(["remove",lib,id,stamp]);const row=entries.shift();
      deleted.push({...row,updatedAt:234,deletedAt:234});
    },
    async trash(){return deleted;},
    async restore(lib,id,stamp){
      calls.push(["restore",lib,id,stamp]);const row=deleted.shift();entries.push(row);return row;
    }
  };
}
test("研究动态删除确认、末个项目进入空状态并从回收站还原",async()=>{
  const {$,plugin,win,storage,close}=setup();await settle();
  const store=plugin.projects=recycle();
  plugin.tracker.project=async(lib,id)=>({project:await store.load(lib,id),profile:{},saved:true,seeds:[],research:[]});
  // 首次打开窗口后，关联问答会更新项目时间戳。删除前需重新加载项目。
  let prompt;
  win.confirm=msg=>{prompt=msg;return false;};
  await $("removeProject").click();
  assert.match(prompt,/First.*项目回收站/);assert.match(prompt,/研读结果都会保留/);
  assert.equal(store.calls.length,0);
  win.confirm=()=>true;
  await $("removeProject").click();
  assert.deepEqual(store.calls,[["remove",1,"A",123]]);
  assert.equal($("empty").hidden,false);assert.equal($("removeProject").hidden,true);
  assert.equal(storage.get("tracker:1"),"");
  await $("trashFirst").click();assert.ok($("trashDialog").open);
  const restore=$("trashList").querySelector("button");
  assert.equal(restore.dataset.id,"A");await restore.click();
  assert.deepEqual(store.calls.at(-1),["restore",1,"A",234]);
  assert.equal($("empty").hidden,true);assert.equal($("title").textContent,"First");
  assert.equal(storage.get("tracker:1"),"A");assert.equal($("trashDialog").open,false);
  close();
});

test("文库问答侧栏可删除项目，保留研读并从空列表恢复",async()=>{
  class Node extends Element{
    constructor(tag){super(tag);this.classList.add=()=>{};}
    get firstElementChild(){return this.children[0];}
    append(...nodes){for(const n of nodes)if(typeof n==="object")n.parent=this;super.append(...nodes);}
    closest(tag){return this.tag===tag?this:this.parent?.closest(tag);}
    remove(){this.parent.children=this.parent.children.filter(n=>n!==this);}
  }
  const body=new Node("body"),root=new Node("aside"),store=recycle();body.append(root);
  const doc={body,createElement:t=>new Node(t),createElementNS:(_,t)=>new Node(t)};
  const env={document:doc,window:{}};
  runInNewContext(read("projects.js"),env);
  const updates=[];
  const view=new env.ZDSProjectsView({projects:store},root,{onChange:(next,old)=>updates.push([next?.id,old?.id])});
  await view.setLibrary(1);await view.refresh("A");
  const button=selector=>body.querySelector(selector);
  await button("#pj-remove").click();await button("#pj-cancel").click();assert.equal(store.calls.length,0);
  await button("#pj-remove").click();await button("#pj-confirm-delete").click();
  assert.deepEqual(store.calls,[["remove",1,"A",123]]);
  assert.equal(view.foot.hidden,false);assert.equal(view.entries.length,0);
  assert.deepEqual(updates,[[undefined,"A"]]);
  await button("#pj-trash").click();await button("button.pj-restore").click();
  assert.deepEqual(store.calls.at(-1),["restore",1,"A",234]);
  assert.equal(view.active.id,"A");assert.deepEqual(updates.at(-1),["A",undefined]);
});
