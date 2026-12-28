var { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");
(() => {
  const plugin=Zotero.DeepSeek;
  const args=plugin?._windowArgs.get(window.name);
  if (!args) { window.close(); return; }
  plugin._windowArgs.delete(window.name);
  const {plan,finish}=args, {refs,settings}=plan;
  const $=id=>document.getElementById(id);
  const make=(tag,text)=>{const el=document.createElement(tag); if(text!=null)el.textContent=text; return el;};
  const rows=plan.rows.slice(), selected=new Set(rows);
  const chunk=8;
  let group=0, loading, closing=false;
  const title=r=>"D"+r.doc+" · "+r.title;
  function end(answer) {
    if (closing) return;
    closing=true;
    loading?.abort();
    finish(answer);
    window.close();
  }
  window.addEventListener("unload",()=>{loading?.abort();finish(null);},{once:true});
  $("target").textContent=plan.model+" · "+plan.service;
  $("mode").textContent=plan.all?"全文图文精读":"智能图文";
  $("question").textContent=plan.question;
  if (!settings.captions) $("privacy").textContent=$("privacy").textContent.replace("、问题及勾选页面的图注候选","及问题");
  refs.forEach((r,i)=>{const op=make("option",title(r));op.value=String(i);$("papers").append(op);});
  function counts() {
    const n=selected.size;
    $("pick").checked=!!n && n===rows.length;
    $("pick").indeterminate=!!n && n!==rows.length;
    $("pick").disabled=!rows.length;
    $("counts").textContent="已选 "+n+" / "+rows.length+" 页 · 文献范围 "+plan.total+" 篇"+
      (plan.skipped?" · "+plan.skipped+" 篇无可用 PDF":"");
    $("confirm").disabled=!n;
    const requests=Math.ceil(n/3);
    const captions = Array.from(selected, r=>r.caption || "").join("\n");
    const tokens = requests * plugin.usage.estimate(plan.question) + plugin.usage.estimate(captions);
    const edge=({low:1050,auto:1560,high:2200})[settings.quality];
    $("estimate").textContent=(settings.estimate && requests ?
      "另需最多 "+requests+" 次图像请求 · "+n+" 页（长边 "+edge+" px）· 问题和图注约 "+tokens.toLocaleString()+
      " 个输入 Token。图片和回答另计，以服务回报为准。":"")+
      (settings.cache?"相同任务可复用本机解读，缓存命中时不重传图片。":"");
  }
  async function show() {
    loading?.abort(); loading=new AbortController();
    const {signal}=loading;
    const list=$("list"),start=group*chunk;
    list.replaceChildren();
    list.scrollTop=0;
    $("nav").hidden=rows.length<=chunk;
    $("range").textContent=(group+1)+" / "+Math.max(1,Math.ceil(rows.length/chunk));
    $("prev").disabled=!group;
    $("next").disabled=start+chunk>=rows.length;
    if (!rows.length) list.append(make("p","未定位到相关图页。可以添加 PDF 页码，或选择仅用文字。"));
    const queue=[];
    for (const row of rows.slice(start,start+chunk)) {
      const card=make("article"), thumb=make("button","加载中…"), info=make("div"), label=make("label");
      thumb.className="thumb"; thumb.disabled=true;
      const box=make("input"); box.type="checkbox"; box.checked=selected.has(row);
      box.onchange=()=>{if(box.checked)selected.add(row);else selected.delete(row); counts();};
      label.append(box,make("span",title(row.ref)));
      info.append(label,make("div","PDF 第 "+row.page+" 页"+(row.figure?" · "+row.figure+" 候选":"")));
      if (row.caption) info.append(make("p",row.caption));
      card.append(thumb,info);list.append(card);
      queue.push({row,thumb,box});
    }
    counts();
    for (const {row,thumb,box} of queue) {
      if (signal.aborted) break;
      try {
        const data=await plugin.visual.render(row,signal,settings.quality);
        if (signal.aborted) break;
        const img=make("img");img.src=data;img.alt="第 "+row.page+" 页预览";
        thumb.replaceChildren(img);thumb.disabled=false;
        thumb.onclick=()=>{$("large").src=data;$("zoom").showModal();};
      } catch {
        if (signal.aborted) break;
        thumb.textContent="无法读取";box.checked=false;box.disabled=true;selected.delete(row);counts();
        $("error").textContent="无法读取的页面已取消勾选，请核对本机 PDF。";
      }
    }
  }
  $("plus").onclick=async()=>{
    $("plus").disabled=true;
    try {
      const row=await plugin.visual.addPage(plan,Number($("papers").value),Number($("page").value));
      if (closing) return;
      const match=rows.find(r=>r.ref===row.ref && r.page===row.page);
      if (!match) rows.push(row);
      selected.add(match||row);group=Math.floor(rows.indexOf(match||row)/chunk);
      $("error").textContent="";show();
    } catch (e) { $("error").textContent=e.message; }
    finally { $("plus").disabled=false; }
  };
  $("prev").onclick=()=>{group--;show();}; $("next").onclick=()=>{group++;show();};
  $("pick").onchange=()=>{selected.clear();if($("pick").checked)for(const r of rows) selected.add(r);show();};
  $("close").onclick=()=>$("zoom").close();
  $("zoom").addEventListener("close",()=>$("large").removeAttribute("src"));
  $("confirm").onclick=()=>end(rows.filter(r=>selected.has(r)));
  $("text").onclick=()=>end([]);
  $("cancel").onclick=()=>end(null);
  document.addEventListener("keydown",e=>{if(e.key==="Escape"&&!$("zoom").open&&!e.defaultPrevented)end(null);});
  show();
})();
