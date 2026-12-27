var { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");
(function () {
  const plugin = Zotero.DeepSeek, ocr = plugin.ocr;
  const args = plugin._windowArgs.get(window.name);
  plugin._windowArgs.delete(window.name);
  const $ = id => document.getElementById(id);
  const pdf = args && Zotero.Items.get(args.itemID);
  let job, saved, closed, current = 1;
  const labels = new Map();

  function status(text, error = false) {
    if (closed) return;
    $("status").textContent = text;
    $("status").classList.toggle("error", error);
  }
  function fail(e) {
    status(e.name === "AbortError" ? "已停止。插件保留原有索引。" : e.message || "无法读取 PDF，请检查本机文件。", e.name !== "AbortError");
  }
  function controls() {
    const busy = !!job;
    $("stop").hidden = !busy;
    $("progress").hidden = !busy;
    $("start").hidden = busy;
    $("start").disabled = false;
    $("start").classList.toggle("primary", !saved);
    $("start").textContent = saved ? "重新识别" : "开始识别";
    $("ask").hidden = $("remove").hidden = busy || !saved;
    $("blank").hidden = !!saved;
    $("tools").hidden = $("text").hidden = !saved;
  }
  function page(n) {
    if (!saved) return;
    if (Number.isInteger(n) && n >= 1 && n <= saved.ocr.count) current = n;
    $("page").max = saved.ocr.count;
    $("page").value = current;
    $("prev").disabled = current <= 1;
    $("next").disabled = current >= saved.ocr.count;
    $("total").textContent = "共 " + saved.ocr.count + " 页";
    $("text").textContent = labels.get(current) || "本页未识别到文字。";
    $("copy").disabled = !labels.has(current);
    $("text").scrollTop = 0;
  }
  function display(row) {
    if (closed) return;
    saved = row;
    labels.clear();
    controls();
    if (!row) {
      $("text").textContent = "";
      return status("适用于无法直接提取文字的 PDF。首次加载识别引擎可能需要几十秒。");
    }
    for (const block of row.blocks) {
      const n = Number(block.id.slice(1).split(".")[0]);
      labels.set(n, [labels.get(n), block.text].filter(Boolean).join("\n\n"));
    }
    page(row.ocr.pages[0]);
    status("已识别 " + row.ocr.pages.length + " / " + row.ocr.count + " 页文字，已保存至本机。可直接提问或重新检索。");
  }

  if (!pdf?.isPDFAttachment() || pdf.deleted) return status("未找到对应的 PDF。", true);
  $("name").textContent = $("name").title = pdf.attachmentFilename || "PDF";
  $("prev").onclick = () => page(current - 1);
  $("next").onclick = () => page(current + 1);
  $("page").onchange = () => page($("page").valueAsNumber);
  $("page").onkeydown = e => { if (e.key === "Enter") $("page").blur(); };
  $("copy").onclick = () => {
    Zotero.Utilities.Internal.copyTextToClipboard(labels.get(current));
    status("已复制第 " + current + " 页的识别文字。");
  };
  $("jump").onclick = async () => {
    try {
      if (pdf.deleted || await pdf.attachmentModificationTime !== saved.stamp) throw new Error("PDF 已改变，请重新识别。");
      await Zotero.Reader.open(pdf.id, { pageIndex: current - 1 });
    } catch (e) { fail(e); }
  };
  $("ask").onclick = () => plugin.openQaWindow(pdf.id);
  $("remove").onclick = async () => {
    if (!window.confirm("清除此 PDF 的本机识别结果和对应向量？原文件和已保存的问答将保留。")) return;
    try { await ocr.clear(pdf); display(null); } catch (e) { fail(e); }
  };
  $("stop").onclick = () => job?.controller.abort();
  $("start").onclick = async () => {
    if (job) return;
    try {
      status("正在加载本机识别引擎，首次使用可能需要几十秒…");
      $("progress").removeAttribute("value");
      job = ocr.recognize(pdf, ({ page, count, recognized }) => {
        if (closed) return;
        $("progress").max = count;
        $("progress").value = page;
        status("已处理 " + page + " / " + count + " 页，识别到 " + recognized + " 页文字。");
      });
      controls();
      display(await job.promise);
    } catch (e) { fail(e); }
    finally {
      job = null;
      if (!closed) controls();
    }
  };
  window.addEventListener("unload", () => { closed = true; job?.controller.abort(); }, { once: true });
  (async () => {
    const stamp = await pdf.attachmentModificationTime;
    if (!stamp) throw new Error("请先将此 PDF 下载至本机。");
    display(await ocr.cached(pdf, stamp));
  })().catch(fail);
})();
