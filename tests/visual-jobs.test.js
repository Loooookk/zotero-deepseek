/* 图文分析与研究任务的接口测试。仅使用虚构条目和模拟响应，不连接 Zotero 或模型。 */
const test=require("node:test");
const assert=require("node:assert/strict");
const {readFileSync}=require("node:fs");
const {join}=require("node:path");
const {runInNewContext}=require("node:vm");

function setup(){
  const items=new Map(),sent=[],records=[],previews=[];
  const settings={version:1,cache:false,scopes:{automatic:false}};
  const profile={model:"gpt-4o",baseUrl:"https://api.openai.com/v1"};
  const cfg={modified:12,automaticAI:true,queries:"Fermi arc",goal:"private plan",model:{...profile,id:"test"}};
  const paper={title:"Fermi arc sample",abstract:"Fermi arc observations in sample.",doi:"10.5555/example.1"};
  const env={URL,setTimeout,DeepSeekAPI:{parseJSON:JSON.parse},Zotero:{Items:{
    get:id=>items.get(id), getAll:async()=>Array.from(items.values()),
  }}};
  for(const mod of ["visual-prefs","visual","tracker-ai","tracker-import","tracker","library","research"]){
    runInNewContext(readFileSync(join(__dirname,"../content",mod+".js"),"utf8"),env);
  }
  const article={id:1,libraryID:1,key:"PAPER1",isRegularItem:()=>true,isPDFAttachment:()=>false,
    getField:name=>name==="DOI"?paper.doi:"",getAttachments:()=>[2]};
  const pdf={id:2,libraryID:1,key:"ATTACH1",parentItemID:1,attachmentModificationTime:22,
    isPDFAttachment:()=>true,isRegularItem:()=>false};
  items.set(1,article);items.set(2,pdf);
  const plugin={
    api:{getPref:()=>JSON.stringify(settings),activeProfileID:()=>"test",profileInfo:()=>profile,
      profilesForEditing:()=>[],parseJSON:JSON.parse},
    task:()=>({id:"test",profile,modelLabel:"Demo",usage:()=>null,chat:async opts=>{
      sent.push(opts);
      if((opts.system||opts.messages?.[0].content).includes("ZDS_TRACKER_REVIEW")){
        return JSON.stringify({category:"方法参考",reason:"同一实验",impact:"核实条件",evidence:paper.abstract});
      }
      if(opts.messages)return "Visual insight";
      if(opts.user.includes("ZDS_RESEARCH_SYNTHESIS"))return JSON.stringify({sections:[]});
      return JSON.stringify({cells:[{index:1,value:"观测",refs:["D8S1"]}]});
    }}),
    usage:{label:()=>"用量"},sources:{keyOf:item=>item.libraryID+"-"+item.key,attachmentFor:item=>item===article?pdf:null},
    vision:{validate:async ref=>assert.equal(ref.stamp,22)},
  };
  plugin.visualPrefs=new env.DSVisualPrefs(plugin);
  plugin.visual=Object.assign(Object.create(env.DSVisual.prototype),{plugin,
    preview:async plan=>{previews.push(plan);return plan.rows;},
    pdf:{open:async()=>({count:8,render:async()=>"data:image/jpeg;base64,YWJj",close:async()=>{}})},
  });
  const library=plugin.library=Object.assign(Object.create(env.DeepSeekLibrary.prototype),{plugin,
    index:{readFile:async()=>({file:{stamp:22,key:"1-ATTACH1",blocks:[
      {id:"P2.1",text:"Fig. 2 Fermi arc data"},{id:"P3.1",text:"Fig. 3 Fermi arc map"}]}})},
  });
  const tracker=Object.assign(Object.create(env.DSTracker.prototype),{plugin,
    paper:async()=>({revision:3,generation:"A",data:paper}),
    store:{config:async()=>cfg,saveAI:async(...args)=>{records.push(args.at(-1));return true;}},
  });
  const hit=library.numberHit({...paper,key:article.key,itemID:1,libraryID:1,passages:[{
    sourceID:2,key:"1-ATTACH1",stamp:22,id:"P2.1",text:paper.abstract,
  }]},7);
  const engine=new env.DeepSeekResearch(plugin);
  const manual=()=>tracker.preview(1,"pid",5,false);
  const automatic=()=>tracker.evaluate(1,"pid",5,{automatic:true,task:plugin.task(),
    preview:env.DSTrackerAI.preview(cfg,paper),revision:3,generation:"A",modified:cfg.modified});
  return {plugin,settings,cfg,paper,items,pdf,article,sent,records,previews,tracker,hit,engine,manual,automatic};
}

test("逐篇图文只附加到当篇，综合沿用矩阵，来源可保存和恢复",async()=>{
  const {engine,hit,sent,previews}=setup();
  const plan=engine.plan({mode:"review",question:"Fermi arc",hits:[hit]});
  const result=await engine.run(plan);
  assert.equal(previews.length,1);
  assert.equal(sent.length,3);
  assert.equal(sent[0].messages[1].content.filter(p=>p.type==="image_url").length,2);
  assert.match(sent[1].user,/Visual insight/);
  assert.match(sent[2].user,/ZDS_RESEARCH_SYNTHESIS/);
  assert.doesNotMatch(sent[2].user,/Visual insight|data:image/);
  const report={...result,plan,state:"complete"};
  const first=result.rows[0];
  assert.deepEqual(Array.from(first.visual.pages,p=>p.doc),[8,8]);
  first.visual.image="private pixels";
  const saved=engine.snapshot(report);
  assert.equal(JSON.stringify(engine.progress(report,"rows").value),JSON.stringify(saved.data.rows[0]));
  assert.doesNotMatch(JSON.stringify(saved),/Visual insight|private pixels|data:image/);
  assert.equal(engine.restore(saved,1).rows[0].visual.pages[0].key,"ATTACH1");
  assert.equal(sent.length,3);
});

test("逐篇任务只允许所选附件，选区外 PDF 与同名文献都不能用于替代",async()=>{
  const {plugin,engine,hit,items,pdf,sent,previews}=setup();
  items.set(3,{...pdf,id:3,key:"SUPP001"});
  plugin.library.validPapers=async()=>new Map([[1,{pdfIDs:[3]}]]);
  plugin.library.index.readFile=async(_,id)=>{
    assert.equal(id,3);
    return {file:{stamp:22,key:"1-SUPP001",blocks:[{id:"P2.1",text:"Fig. 2 Fermi arc data"}]}};
  };
  const input={mode:"matrix",scope:"selection",config:{libraryID:1,selection:[{id:3,key:"SUPP001"}]}};
  // 模拟只有附件范围、但尚无可引用的原文段落。
  const chosen=engine.plan({...input,hits:[{...hit,passages:[]}]});
  const result=await engine.run(chosen);
  assert.equal(result.rows[0].visual.pages[0].key,"SUPP001");
  assert.equal(previews[0].refs[0].sourceID,3);
  assert.equal(sent.length,2);
  // 禁止用另一份附件的文字命中切换到未授权的 PDF。
  const skipped=await engine.run(engine.plan({...input,hits:[hit]}));
  assert.equal(skipped.rows[0].visual.pages.length,0);
  assert.equal(previews.length,1);
});

test("取消图文、预览后变更发送设置、恢复后变更编号均不提交",async()=>{
  const {plugin,settings,engine,hit,sent,tracker,manual}=setup();
  const plan=engine.plan({mode:"matrix",hits:[hit]});
  plugin.visual.preview=async()=>null;
  await assert.rejects(engine.run(plan),/取消/);
  const p=await manual();
  await assert.rejects(tracker.evaluate(1,"pid",5,p),/取消/);
  await assert.rejects(tracker.evaluate(1,"pid",4,p),/更新/);
  settings.preview=false;
  await assert.rejects(tracker.evaluate(1,"pid",5,p),/设置/);
  await assert.rejects(engine.run(plan),/设置/);
  assert.equal(sent.length,0);
});

test("手动研读使用唯一标识对应图页，仍然从原摘要核实引文，不外传私人目标",async()=>{
  const {tracker,manual,records,paper,sent,previews}=setup();
  const plan=await manual();
  assert.equal(plan.visualDocs[0].sourceID,2);
  await tracker.evaluate(1,"pid",5,plan);
  assert.equal(previews.length,1);
  assert.equal(sent.length,2);
  assert.match(sent[1].user,/Visual insight/);
  assert.doesNotMatch(JSON.stringify(sent),/private plan/);
  assert.equal(records[0].evidence,paper.abstract);
  assert.equal(records[0].visual.pages.length,2);
  assert.doesNotMatch(JSON.stringify(records),/data:image/);
});

test("旧项目自动授权不扩展，双重确认后仍仅请求一次和一页，不发送私人进展",async()=>{
  const {cfg,settings,automatic,records,sent,previews}=setup();
  settings.scopes.automatic=true;
  await automatic();
  assert.ok(!sent[0].messages);
  cfg.model.visualConsent={provider:""};
  await automatic();
  assert.equal(sent.length,2);
  assert.equal(previews.length,0);
  assert.equal(sent[1].messages[1].content.filter(p=>p.type==="image_url").length,1);
  assert.doesNotMatch(JSON.stringify(sent),/private plan/);
  assert.equal(records[1].visual.pages.length,1);
  settings.scopes.automatic=false;
  await automatic();
  assert.ok(!sent[2].messages);
});

test("项目保存只有经过确认且全局仍允许图文时，才授予选定模型自动图页权限",async()=>{
  const {tracker,cfg,plugin,settings}=setup();
  plugin.projects={record:async()=>{}};
  tracker.jobs=new Map();
  tracker.writeSnapshots=async()=>{};
  tracker.store.save=async()=>{};
  const request={...cfg,model:{...cfg.model,visualConsent:true},days:7,interval:6,aiLimit:2};
  assert.equal((await tracker.saveProfile(1,"pid",request)).model.visualConsent,undefined);
  settings.scopes.automatic=true;
  assert.equal((await tracker.saveProfile(1,"pid",request)).model.visualConsent.provider,"");
  request.model.visualConsent=false;
  assert.equal((await tracker.saveProfile(1,"pid",request)).model.visualConsent,undefined);
});

test("无唯一编号、重复 PDF、异库或 arXiv 版本冲突不尝试猜测附件",async()=>{
  const {tracker,article,pdf,items,paper}=setup();
  const find=p=>tracker.reviewPDF(1,p);
  assert.equal((await find({title:paper.title})).length,0);
  items.set(3,{...article,id:3,key:"OTHER"});
  assert.equal((await find(paper)).length,0);
  items.set(3,{...article,id:3,libraryID:3});
  assert.equal((await find(paper)).length,1);
  article.getField=name=>name==="archiveID"?"2503.12345v2":"";
  assert.equal((await find({arxiv:"2503.12345v1"})).length,0);
  assert.equal((await find({arxiv:"2503.12345v2"})).length,1);
  items.set(4,{...pdf,id:4,key:"ATTACH2"});
  article.getAttachments=()=>[2,4];
  assert.equal((await find({arxiv:"2503.12345"})).length,0);
});
