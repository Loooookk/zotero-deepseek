const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const phrase="Fermi arcs are measured along the main crystal direction.";
function page(text) {
  const chars=[];
  for (const [line,str] of text.split("\n").entries()) {
    for (const [i,c] of [...str].entries()) {
      const y=700-20*line;
      chars.push({c,inlineRect:[i*4,y,i*4+4,y+11],lineBreakAfter:i+1===str.length});
    }
  }
  return {viewBox:[0,0,600,800],chars};
}

function setup(passages=[phrase],pdfText=["intro",phrase]) {
  const annotations=passages.map((text,i)=>({
    key:"PRE"+i,annotationType:"underline",annotationText:text,annotationColor:"#fe0020",
    annotationComment:"实验备注",annotationAuthorName:"Alex",getTags:()=>[{tag:"光电子谱"}],dateModified:"2026"
  }));
  const pages=pdfText.map(page), saved=[];
  const attachment=(id,items)=>({id,key:"PDF"+id,libraryID:1,parentID:id+10,isPDFAttachment:()=>true,
    getAnnotations:()=>items,isEditable:()=>true,attachmentModificationTime:5000,getFilePathAsync:async()=>"target.pdf"});
  const source=attachment(1,annotations),target=attachment(2,saved);
  const pdf={numPages:pages.length,getPageData:async({pageIndex})=>pages[pageIndex],getPageLabels:async()=>pages.map((_,i)=>"p"+(i+1))};
  const counters={open:0,close:0,destroy:0};
  const pdfjsLib={GlobalWorkerOptions:{},getDocument:({data})=>{
    assert.equal(data,"target.pdf");
    return {promise:Promise.resolve({wrappedJSObject:pdf}),destroy:()=>{counters.destroy++;}};
  }};
  const document={
    createXULElement:()=>({setAttribute(){},contentWindow:{wrappedJSObject:{pdfjsLib}},remove(){counters.close++;}}),
    documentElement:{appendChild(){counters.open++;}}
  };
  class Item {
    constructor(kind) { assert.equal(kind,"annotation"); }
    addRelatedItem(a) { this.relatedItems=[a.key]; }
    setTags(tags) {this.tags=tags;}
    async save(options) {
      assert.ok(options.skipSelect);
      this.key="NEW"+saved.length;
      saved.push(this);
    }
  }
  const Zotero={Item,
    Items:{get:id=>id===1?source:target},
    getMainWindow:()=>({Cu:{cloneInto:o=>o},document}),
    DB:{executeTransaction:async fn=>{
      const n=saved.length;
      try { await fn(); } catch(e){ saved.length=n;throw e; }
    }}
  };
  const env={Zotero,setTimeout,clearTimeout,IOUtils:{read:async path=>path}};
  runInNewContext(readFileSync(join(__dirname,"../content/publication-annotations.js"),"utf8"),env);
  const api=new env.DSPublicationAnnotations();
  return {api,source,target,saved,annotations,pages,counters,
    plan:(options)=>api.plan(source,target,options),
    copy:(rows,ids)=>api.copy(source,target,rows,ids)};
}

test("精确重排、复用原标签与评论、禁止二次复制，保留原批注",async()=>{
  const f=setup([phrase],["intro",phrase.replace(" along ","\nalong ")]);
  const before=JSON.stringify(f.annotations);
  const rows=await f.plan();
  assert.deepEqual(f.counters,{open:1,close:1,destroy:1});
  assert.equal(rows[0].status,"exact");
  assert.equal(rows[0].page,2);
  assert.equal(f.saved.length,0);
  assert.equal(await f.copy(rows,[]),0);
  assert.equal(await f.copy(rows,["PRE0"]),1);
  const a=f.saved[0], position=JSON.parse(a.annotationPosition);
  assert.equal(a.parentID,2);
  assert.equal(a.annotationType,"underline");
  assert.equal(a.annotationText,phrase);
  assert.equal(a.annotationComment,f.annotations[0].annotationComment);
  assert.equal(a.annotationColor,f.annotations[0].annotationColor);
  assert.equal(a.annotationAuthorName,"Alex");
  assert.deepEqual(a.tags,f.annotations[0].getTags());
  assert.equal(position.pageIndex,1);
  assert.equal(position.rects.length,2);
  assert.deepEqual(position.rects[0],[0,700,92,711]);
  assert.equal(a.annotationSortIndex,"00001|000000|00089");
  assert.equal(a.annotationPageLabel,"p2");
  assert.notEqual(a.key,f.annotations[0].key);
  assert.equal(await f.copy(rows,["PRE0"]),0);
  assert.equal((await f.plan())[0].status,"copied");
  assert.equal(JSON.stringify(f.annotations),before);
});

test("重复与短文本必须核对，模型只能选本轮生成的安全坐标",async()=>{
  const f=setup([phrase,"Fermi arcs"],[phrase,phrase]);
  const rows=await f.plan();
  assert.ok(rows.every(row=>row.status==="review"));
  assert.equal(rows[0].choices.length,2);
  assert.throws(()=>f.api.select(rows[0],20));
  f.api.select(rows[0],1);
  assert.equal(rows[0].page,2);
  const selected=f.api.position(rows[0]);
  assert.equal(selected.pageIndex,1);
  selected.pageIndex=999;
  assert.equal(f.api.position(rows[0]).pageIndex,1);
  assert.equal(f.api.position({...rows[0]}),null);
  rows[0].choices[1].position={pageIndex:999};
  assert.equal(await f.copy(rows,["PRE0"]),1);
  assert.equal(JSON.parse(f.saved[0].annotationPosition).pageIndex,1);
  await assert.rejects(f.copy([{...rows[1]}],["PRE1"]),/变更/);
  const single=setup(["arcs"],[phrase]);
  assert.equal((await single.plan())[0].status,"review");
});

test("修改过的正文仅作候选，复制时引用正式版；图片、公式、删除内容手动核对",async()=>{
  const changed=phrase.replace("main","principal");
  const f=setup([phrase,"x = sin(a)","image","The missing paragraph is gone."],[changed]);
  f.annotations[2].annotationType="image";
  f.annotations[0].annotationType="highlight";
  const rows=await f.plan();
  assert.equal(rows[0].status,"review");
  assert.equal(rows[0].match,changed);
  assert.ok(rows.slice(1).every(row=>row.status==="manual"));
  await assert.rejects(f.copy(rows,["PRE0","PRE2"]),/变更/);
  assert.equal(f.saved.length,0);
  assert.equal(await f.copy(rows,new Set(["PRE0"])),1);
  assert.equal(f.saved[0].annotationText,changed);
  assert.equal(f.saved[0].annotationType,"highlight");
  assert.equal(f.annotations[0].annotationText,phrase);
});

test("跨页选段记录两页矩形，缺少字符坐标时拒绝凭空推算",async()=>{
  const f=setup([phrase],["Fermi arcs are measured","along the main crystal direction."]);
  const rows=await f.plan();
  assert.equal(rows[0].status,"exact");
  assert.equal(await f.copy(rows,["PRE0"]),1);
  const position=JSON.parse(f.saved[0].annotationPosition);
  assert.equal(position.rects.length,1);
  assert.equal(position.nextPageRects.length,1);
  const g=setup();
  g.pages[1].chars[0].inlineRect[0]=NaN;
  assert.equal((await g.plan())[0].status,"manual");
});

test("更换 PDF、修改原批注、只读文库及跨库都拒绝写入",async()=>{
  for (const change of [
    f=>f.source.attachmentModificationTime++,
    f=>f.target.attachmentModificationTime++,
    f=>f.target.parentID++,
    f=>f.target.deleted=true,
    f=>f.target.libraryID++,
    f=>f.target.isEditable=()=>false,
    f=>f.annotations[0].annotationComment+="edited"
  ]) {
    const f=setup(), rows=await f.plan();
    change(f);
    await assert.rejects(f.copy(rows,["PRE0"]));
    assert.equal(f.saved.length,0);
  }
  const f=setup();
  await assert.rejects(f.api.plan(f.source,f.source),/不同/);
  await assert.rejects(f.plan({signal:{aborted:true}}),/停止/);
});

test("读页失败或中途取消后，临时 PDF 查看器始终销毁且不写入",async()=>{
  const f=setup();
  f.pages[1]=null;
  await assert.rejects(f.plan(),/无法读取/);
  assert.deepEqual(f.counters,{open:1,close:1,destroy:1});
  assert.equal(f.saved.length,0);
  const g=setup(), signal={aborted:false};
  await assert.rejects(g.plan({signal,progress:()=>{signal.aborted=true;}}),/停止/);
  assert.deepEqual(g.counters,{open:1,close:1,destroy:1});
  assert.equal(g.saved.length,0);
});
