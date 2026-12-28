/* 从正式版 PDF 的字符坐标重建选区。模型只可推荐已有候选，不能提供页码、坐标或写入内容。 */
var DSPublicationAnnotations = (() => {
  const plain = text => (text || "").replace(/<\/?(?:b|i|em|strong|sub|sup)>/gi, "")
    .replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&amp;/g,"&");
  // 只展开印刷连字，不折叠大小写、正负号、上标或下标等科研信息。
  const norm = s => s.normalize("NFD").replace(/[ﬀ-ﬆ]/gu, c => c.normalize("NFKD"))
    .replace(/[\u00ad\u200b]/gu,"").replace(/\s+/gu," ").trim();
  const compact = s => norm(s).replace(/ /g,"");
  const eligible = a => ["highlight","underline"].includes(a.annotationType);
  const fingerprint = a => JSON.stringify([a.key,a.annotationType,a.annotationText,a.annotationColor,
    a.annotationAuthorName,a.annotationComment,a.getTags(),a.dateModified]);
  const linked = target => new Set(target.getAnnotations().flatMap(a => a.relatedItems));

  async function stamps(source,target) {
    const valid = a => a?.id && a.key && !a.deleted && !a.parentItem?.deleted &&
      a.isPDFAttachment() && Zotero.Items.get(a.id)?.key === a.key;
    if (!valid(source) || !valid(target) || source.libraryID !== target.libraryID || source.id === target.id) {
      throw Error("请在同一文库选择两份不同且有效的 PDF 附件。");
    }
    const times = await Promise.all([source.attachmentModificationTime,target.attachmentModificationTime]);
    if (!times.every(t => Number.isFinite(t) && t > 0)) throw Error("请确认两份 PDF 已下载到本机。");
    return JSON.stringify([source.libraryID,source.key,source.parentID,target.key,target.parentID,...times]);
  }

  async function bounded(work,timeout=45000) {
    let timer;
    try {
      return await Promise.race([work,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error("读取正式版 PDF 超时，请确认文件可正常打开。")),timeout);
      })]);
    }
    finally { clearTimeout(timer); }
  }

  // 使用 Zotero 自带的 PDF.js 读取磁盘原件。临时内容页不打开阅读标签、不导入内嵌批注、
  // 不修改上次阅读位置，也不复用阅读器可能尚未刷新的 PDF 数据。
  async function withDocument(item,run) {
    const win=Zotero.getMainWindow(), doc=win.document;
    const browser=doc.createXULElement("browser");
    const base="resource://zotero/reader/pdf/";
    browser.setAttribute("type","content");
    browser.setAttribute("style","position:fixed;left:-1500px;width:800px;height:800px;visibility:hidden");
    browser.setAttribute("src",base+"web/viewer.html?file=");
    let task;
    try {
      doc.documentElement.appendChild(browser);
      for (let i=0;i<200 && !browser.contentWindow?.wrappedJSObject?.pdfjsLib?.getDocument;i++) {
        await Zotero.Promise.delay(50);
      }
      const frame=browser.contentWindow?.wrappedJSObject, lib=frame?.pdfjsLib;
      if (!lib?.getDocument) throw Error("当前 Zotero 无法加载 PDF 定位组件。");
      lib.GlobalWorkerOptions.workerSrc=base+"build/pdf.worker.mjs";
      const settings=win.Cu.cloneInto({
        data:await IOUtils.read(await item.getFilePathAsync()),isEvalSupported:false,
        cMapUrl:base+"web/cmaps/",cMapPacked:true,standardFontDataUrl:base+"web/standard_fonts/",wasmUrl:base+"web/wasm/"
      },frame);
      task=lib.getDocument(settings);
      const result=await bounded(task.promise);
      const pdf=result.wrappedJSObject||result;
      if (!pdf?.getPageData || !Number.isSafeInteger(pdf.numPages) || pdf.numPages < 1) {
        throw Error("当前 Zotero 无法读取正式版 PDF 字符坐标。");
      }
      const labels=await bounded(pdf.getPageLabels?.());
      return await run({
        count:pdf.numPages,
        async page(index) {
          const page=await bounded(pdf.getPageData(win.Cu.cloneInto({pageIndex:index},frame)));
          if (!page?.chars) throw Error("无法读取正式版第 " + (index+1) + " 页。");
          const chars=page.chars, offsets=[];
          let raw="";
          for (let i=0;i<chars.length;i++) {
            const ch=chars[i];
            if (ch.ignorable) continue;
            const value=compact(ch.c || ch.u || "");
            raw+=value;
            for (let k=0;k<value.length;k++) offsets.push(i);
          }
          return {chars,raw,offsets,index,label:String(labels?.[index] || index+1),height:page.viewBox?.[3]-page.viewBox?.[1]};
        }
      });
    }
    finally {
      try { if (task) await bounded(task.destroy(),3000); } catch (_) {}
      browser.remove();
    }
  }

  function span(page,begin,end) {
    const {chars,offsets} = page;
    if (begin<0 || begin>=end || end>offsets.length ||
        offsets[begin]===offsets[begin-1] || offsets[end-1]===offsets[end]) return null;
    const rects = [], start = offsets[begin], stop = offsets[end-1];
    let line = null, text = "";
    for (let i=start;i<=stop;i++) {
      const ch = chars[i];
      if (!ch.ignorable) {
        text += ch.c || ch.u || "";
        if (ch.spaceAfter || ch.lineBreakAfter || ch.paragraphBreakAfter) text += " ";
      }
      const box = ch.inlineRect || ch.rect;
      if (box?.length!==4) return null;
      const [x,y,u,v] = [box[0],box[1],box[2],box[3]];
      if (![x,y,u,v].every(Number.isFinite) || x>u || y>v) return null;
      if (!line) line = [x,y,u,v];
      else line = [Math.min(line[0],x),Math.min(line[1],y),Math.max(line[2],u),Math.max(line[3],v)];
      if (i===stop || ch.lineBreakAfter || ch.paragraphBreakAfter) {
        line = line.map(value=>+value.toFixed(3));
        if (line[0]>=line[2] || line[1]>=line[3] || rects.length>=500) return null;
        rects.push(line);
        line = null;
      }
    }
    return {text:text.trim(),rects,start};
  }

  function location(page,begin,end,next) {
    const first = span(page,begin,Math.min(end,page.raw.length));
    if (!first) return null;
    const position = {pageIndex:page.index,rects:first.rects};
    let match = first.text;
    if (end>page.raw.length) {
      const tail = next && span(next,0,end-page.raw.length);
      if (!tail) return null;
      position.nextPageRects = tail.rects;
      match += " "+tail.text;
    }
    if (JSON.stringify(position).length>64000 || first.start>999999 || page.index>99999) return null;
    const top = Math.max(0,Math.floor((page.height||0)-Math.max(...first.rects.map(r=>r[3]))));
    const sortIndex = [page.index,first.start,Math.min(top,99999)].map((n,i)=>String(n).padStart(i===1?6:5,"0")).join("|");
    return {page:page.index+1,match,position,sortIndex,pageLabel:page.label};
  }

  // 修改过的句子：用两端的短锚点界定范围，比较三元字符组。仅供核对，不能直接写入。
  function grams(text) {
    const result = new Set();
    for (let i=0;i+3<=text.length;i++) result.add(text.slice(i,i+3));
    return result;
  }
  function alternatives(job,page) {
    const {needle,similar} = job, n = needle.length;
    if (n<14 || n>3000) return;
    const text = page.raw.toLowerCase(), query = needle.toLowerCase();
    if (text.length!==page.raw.length || query.length!==n) return;
    const width = Math.max(4,Math.min(9,Math.floor(n/8))), shift = Math.floor(n*.22);
    const starts=new Set(), ends=new Set();
    for (const offset of [0,shift,n-width-shift,n-width]) {
      const key = query.slice(offset,offset+width);
      let pos=-1;
      for (let i=0;i<10;i++) {
        pos=text.indexOf(key,pos+1);
        if (pos<0) break;
        if (offset<n/2) starts.add(pos-offset);
        else ends.add(pos-offset+n);
      }
    }
    for (const start of starts) {
      if (start<0) continue;
      for (const end of ends) {
        if (end>text.length || Math.abs(end-start-n)>n*.45) continue;
        const found=grams(text.slice(start,end));
        let common=0;
        for (const s of found) if (job.grams.has(s)) common++;
        const score=2*common/(job.grams.size+found.size);
        if (score<.56 || (similar.length>=3 && similar[2].score>=score)) continue;
        const candidate=location(page,start,end);
        if (!candidate) continue;
        const other=similar.findIndex(c=>c.page===candidate.page && Math.abs(c.start-start)<n*.5);
        if (other>=0 && similar[other].score>=score) continue;
        if (other>=0) similar.splice(other,1);
        similar.push({...candidate,start,score});
        similar.sort((a,b)=>b.score-a.score);
        similar.length=Math.min(3,similar.length);
      }
    }
  }

  function scan(job,page,next) {
    const {needle} = job;
    const raw=page.raw+(next?.raw.slice(0,needle.length-1)||"");
    let pos=-1;
    while (job.count<5 && (pos=raw.indexOf(needle,pos+1))!==-1 && pos<page.raw.length) {
      job.count++;
      const candidate=location(page,pos,pos+needle.length,next);
      if (candidate) job.exact.push(candidate);
    }
    if (!job.count) alternatives(job,page);
  }

  return class DSPublicationAnnotations {
    constructor() { this.plans = new WeakMap(); }

    async plan(source,target,{signal,progress}={}) {
      const stamp=await stamps(source,target), copied=linked(target), jobs=[];
      const rows=source.getAnnotations().map(a=>{
        const text=eligible(a)?plain(a.annotationText):"";
        const row={id:a.key,status:"manual",text,match:"",reason:"",page:null,choices:[],selected:-1};
        const needle=compact(text);
        if (copied.has(a.key)) {
          row.status="copied";
          row.reason="正式版已有该批注的副本";
        }
        else if (!eligible(a) || !needle) row.reason="图片、手写、便签或无文本选区，请在原 PDF 查看";
        else if (/[=≈∑∫√≠≤≥∏∂∝]|\\(?:frac|sqrt|sum)\b/u.test(text)) row.reason="公式需手动核对";
        else if (needle.length>8000) row.reason="选段过长，请手动核对";
        else jobs.push({row,needle,stamp,signature:fingerprint(a),count:0,exact:[],similar:[],grams:grams(needle.toLowerCase())});
        return row;
      });
      if (!jobs.length) return rows;
      if (signal?.aborted) throw Error("已停止定位批注。");
      await withDocument(target,async pdf=>{
        let page=await pdf.page(0);
        for (let i=0;i<pdf.count;i++) {
          if (signal?.aborted) throw Error("已停止定位批注。");
          progress?.("核对正式版选段 · 第 "+(i+1)+"/"+pdf.count+" 页");
          const next=i+1<pdf.count?await pdf.page(i+1):null;
          for (const job of jobs) scan(job,page,next);
          page=next;
        }
      });
      if (await stamps(source,target)!==stamp) throw Error("PDF 已变更，请重新定位。");
      for (const {row,needle,signature,count,exact,similar} of jobs) {
        if (count>4) { row.reason="多处出现，无法可靠定位"; continue; }
        const choices=count?exact:similar;
        if (!choices.length) { row.reason=count?"选区坐标不全，请手动核对":"未找到可靠对应选段，保留在原 PDF";continue; }
        const safe=count===1 && needle.length>=14 && norm(choices[0].match)===norm(row.text);
        row.status=safe?"exact":"review";
        row.reason=safe?"正式版中唯一匹配":count>1?"多处匹配，请核对位置":count?"短选段或分词变化，请核对":"文字有变化，请核对";
        row.choices=choices.map(({page,match})=>({page,match}));
        this.plans.set(row,{stamp,signature,id:row.id,choices,index:0,review:!safe});
        row.selected=0;
        Object.assign(row,row.choices[0]);
      }
      return rows;
    }

    select(row,index) {
      const plan=this.plans.get(row);
      if (!plan?.review || !Number.isInteger(index) || !plan.choices[index]) throw Error("请选择有效的候选选段。");
      const {page,match}=plan.choices[index];
      plan.index=index;
      Object.assign(row,{selected:index,page,match});
      return row;
    }

    position(row) {
      const plan=this.plans.get(row);
      const found=plan?.choices[plan.index];
      return found ? JSON.parse(JSON.stringify(found.position)) : null;
    }

    async copy(source,target,rows,selectedIDs) {
      const ids=new Set(selectedIDs);
      if (!ids.size) return 0;
      const chosen=rows.filter(row=>ids.has(row.id));
      if (chosen.length!==ids.size) throw Error("选中的批注已变更，请重新定位。");
      const stamp=await stamps(source,target);
      const saved=[];
      await Zotero.DB.executeTransaction(async ()=>{
        if (!target.isEditable()) throw Error("当前文库不允许在正式版添加批注。");
        const originals=new Map(source.getAnnotations().map(a=>[a.key,a]));
        const copied=linked(target);
        for (const row of chosen) {
          const plan=this.plans.get(row), a=originals.get(row.id);
          if (!plan || stamp!==plan.stamp || plan.id!==row.id || !a || a.deleted || fingerprint(a)!==plan.signature) {
            throw Error("PDF 或原批注已变更，请重新定位。");
          }
          if (copied.has(row.id)) continue;
          const found=plan.choices[plan.index];
          if (found.match!==row.match || found.page!==row.page || plan.index!==row.selected) throw Error("选区已变更，请重新核对。");
          // 每条副本使用 Zotero 新键，单向记录来源以防重复复制。原批注不写入。
          const item=new Zotero.Item("annotation");
          item.libraryID=target.libraryID;
          item.parentID=target.id;
          item.annotationType=a.annotationType;
          item.annotationText=found.match;
          item.annotationAuthorName=a.annotationAuthorName||"";
          item.annotationComment=a.annotationComment||"";
          item.annotationColor=a.annotationColor || "#ffd400";
          item.annotationIsExternal=false;
          item.annotationPageLabel=found.pageLabel;
          item.annotationSortIndex=found.sortIndex;
          item.annotationPosition=JSON.stringify(found.position);
          item.setTags(a.getTags());
          item.addRelatedItem(a);
          await item.save({skipSelect:true});
          copied.add(row.id);
          saved.push(row);
        }
      });
      for (const row of saved) Object.assign(row,{status:"copied",reason:"已复制到正式版"});
      return saved.length;
    }
  };
})();
