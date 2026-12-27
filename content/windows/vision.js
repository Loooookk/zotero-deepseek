var { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");
(function () {
  const plugin = Zotero.DeepSeek;
  const vision = plugin.vision;
  const $ = id => document.getElementById(id);
  const canvas = $("canvas"), sheet = $("sheet"), box = $("box");
  const question = $("question"), model = $("model"), answer = $("answer");
  const clips = [];
  let readers, active, source, number, figures, drag, pageJob, textJob, sending, rendered;
  let closed = false, zoom = 100;

  function node(tag, text, cls) {
    const element = document.createElement(tag);
    if (cls) element.className = cls;
    if (text != null) element.textContent = text;
    return element;
  }
  function button(text, title, action, cls) {
    const b = node("button", text, cls);
    b.title = title;
    b.addEventListener("click", action);
    return b;
  }
  function option(label, value) {
    const el = node("option", label);
    el.value = value;
    return el;
  }
  function status(message = "", error = false) {
    if (closed) return;
    $("status").textContent = message;
    $("status").classList.toggle("error", error);
  }
  function fail(e) { status(e.message || "无法读取 PDF，请重新打开文献。", true); }
  function controls() {
    const locked = !!sending;
    const ready = source && !pageJob && !sheet.hidden;
    $("prev").disabled = !ready || number <= 1;
    $("next").disabled = !ready || number >= source.count;
    $("page").disabled = !ready;
    $("whole").disabled = locked || !ready || clips.length >= 4;
    $("history").disabled = locked;
    $("clear").disabled = locked || !clips.length;
    $("zoom-out").disabled = zoom <= 50;
    $("zoom-in").disabled = zoom >= 250;
    $("document").disabled = $("refresh").disabled = model.disabled =
      $("settings").disabled = question.disabled = locked;
    $("send").disabled = locked || !model.value || !clips.length || !question.value.trim();
    $("send").hidden = locked;
    $("stop").hidden = !locked;
    for (const el of $("clips").querySelectorAll("input, select, .remove")) el.disabled = locked;
  }
  function privacy() {
    model.title = model.selectedOptions[0]?.textContent || "";
    let host = "";
    try { host = new URL(plugin.api.profileInfo(model.value).baseUrl).host; } catch {}
    $("privacy").textContent = "请选支持图片的模型。仅点击发送后，选区图像、页码、选定图号、勾选原文和问题才会发至 " +
      (host || "当前服务") + "。回答和选区位置按首张图所属文库保存到本机，不保存图片。";
    controls();
  }
  function profiles() {
    const previous = model.value;
    model.replaceChildren(...plugin.api.listProfiles().map(p => option(p.name === p.model ? p.name : p.name + " · " + p.model, p.id)));
    model.value = Array.from(model.options).some(o => o.value === previous) ? previous : plugin.api.activeProfileID();
    privacy();
  }

  function stopDrag() {
    drag = null;
    box.hidden = true;
  }
  function setZoom(value) {
    stopDrag();
    zoom = Math.max(50, Math.min(250, value));
    $("zoom").textContent = zoom + "%";
    sheet.style.width = zoom + "%";
    controls();
  }
  async function page(n, prepared) {
    if (!source || !Number.isInteger(n) || n < 1 || n > source.count) {
      $("page").value = number || 1;
      return;
    }
    stopDrag();
    pageJob?.abort();
    const job = pageJob = new AbortController();
    sheet.hidden = true;
    $("tip").textContent = "正在本机渲染 PDF 第 " + n + " 页…";
    $("page").value = n;
    controls();
    try {
      const image = prepared || await vision.renderPage(source, n, job.signal);
      if (job.signal.aborted || !image) return;
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.getContext("2d").drawImage(image, 0, 0);
      image.width = image.height = 0;
      number = n;
      sheet.hidden = false;
      $("paper").scrollTop = $("paper").scrollLeft = 0;
      $("tip").textContent = "拖动框选，松开后添加选区。可跨页或跨 PDF 对比，最多 4 张。";
    } catch (error) {
      if (!job.signal.aborted) $("tip").textContent = "页面渲染失败，请重新同步阅读器。" + error.message;
    } finally {
      if (!job.signal.aborted) {
        pageJob = null;
        controls();
      }
    }
  }
  async function open(reader, restored) {
    if (sending) return status("请先完成或停止当前问答。");
    textJob?.abort();
    pageJob?.abort();
    stopDrag();
    sheet.hidden = true;
    source = null;
    figures = [];
    controls();
    const job = textJob = new AbortController();
    try {
      readers = vision.readers(reader);
      $("document").replaceChildren(...readers.map(({ title }, i) => option(title, i)));
      active = readers[0];
      if (!active || active.reader !== reader) throw new Error("请在阅读器中重新打开这篇 PDF。");
      $("document").title = active.title;
      $("tip").textContent = "正在读取 PDF…";
      const next = await vision.document(reader);
      if (job.signal.aborted) return;
      source = next;
      $("page").max = source.count;
      $("pages").textContent = "/ " + source.count;
      setZoom(100);
      status();
      // 文字提取和首屏绘制并行。即使全文无可靠分页，仍然可以发送手动选区。
      const loadText = vision.readBlocks(next, job.signal).catch(() => []);
      figures = null;
      await page(restored?.page || next.page, restored?.image);
      const blocks = await loadText;
      if (job.signal.aborted) return;
      figures = blocks;
      for (const clip of clips) {
        if (!clip.figures && clip.key === next.key && clip.stamp === next.stamp) assign(clip);
      }
      if (!sending) preview();
    } catch (e) {
      if (!job.signal.aborted) { $("tip").textContent = "请重新同步阅读器。"; fail(e); }
    }
  }

  function position(e) {
    const area = canvas.getBoundingClientRect();
    return { x: (e.clientX - area.left) / area.width * canvas.width,
      y: (e.clientY - area.top) / area.height * canvas.height };
  }
  canvas.addEventListener("pointerdown", e => {
    if (sending || pageJob || e.button !== 0 || drag) return;
    if (clips.length >= 4) return status("最多添加 4 个选区。请先移除不需要的选区。", true);
    e.preventDefault();
    drag = { id: e.pointerId, start: position(e) };
    try { canvas.setPointerCapture(e.pointerId); }
    catch {} // 触控笔抬起或窗口失焦时目标可能已失去捕获权。
  });
  canvas.addEventListener("pointermove", e => {
    if (drag?.id !== e.pointerId) return;
    const rect = vision.rect(drag.start, position(e), canvas.width, canvas.height);
    box.hidden = !rect;
    if (!rect) return;
    box.style.left = 100 * rect.x / canvas.width + "%";
    box.style.top = 100 * rect.y / canvas.height + "%";
    box.style.width = 100 * rect.w / canvas.width + "%";
    box.style.height = 100 * rect.h / canvas.height + "%";
  });
  canvas.addEventListener("pointerup", e => {
    if (drag?.id !== e.pointerId) return;
    const rect = vision.rect(drag.start, position(e), canvas.width, canvas.height);
    stopDrag();
    if (rect) add(rect);
    else status("请拖动框选更大的区域。");
  });
  canvas.addEventListener("lostpointercapture", stopDrag);
  canvas.addEventListener("pointercancel", stopDrag);
  window.addEventListener("blur", stopDrag);
  window.addEventListener("keydown", e => { if (e.key === "Escape") stopDrag(); });

  function choose(clip, selected) {
    clip.label = selected?.label || "";
    clip.excerpts = (selected?.excerpts || []).map(excerpt => ({ ...excerpt, include: false }));
  }
  function assign(clip) {
    clip.figures = vision.figures(figures, clip.page);
    const local = clip.figures.filter(f => f.localCaption);
    if (local.length === 1) choose(clip, local[0]);
  }
  function add(rect) {
    if (sending || !source || pageJob || sheet.hidden || clips.length >= 4) return;
    const image = crop(canvas, rect);
    const { key, sourceID, stamp } = source;
    const clip = { title: active.title, key, sourceID, stamp, page: number,
      area: { ...rect, width: canvas.width, height: canvas.height }, image, excerpts: [], label: "" };
    if (figures) assign(clip);
    clips.push(clip);
    preview();
    $("preview").scrollTop = clips.length > 2 ? $("preview").scrollHeight : 0;
    status("已添加选区 " + clips.length + "。请核对图号，按需勾选原文。");
  }
  function crop(image, rect) {
    const img = node("canvas");
    img.width = rect.w;
    img.height = rect.h;
    img.getContext("2d").drawImage(image, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h);
    return img.toDataURL("image/jpeg", 0.94);
  }
  function jump(ref) { vision.jump(ref).catch(fail); }
  function preview() {
    $("count").textContent = clips.length + " / 4";
    $("empty").hidden = !!clips.length;
    $("clips").replaceChildren(...clips.map((clip, i) => {
      const card = node("article", null, "clip");
      const row = node("div", null, "row");
      const info = node("div", null, "info");
      const name = "选区 " + (i + 1) + " · 第 " + clip.page + " 页";
      const thumb = button("", "放大查看" + name, () => {
        $("caption").textContent = name;
        $("picture").src = clip.image;
        $("enlarge").showModal();
      }, "thumb");
      const img = node("img");
      img.alt = name;
      img.src = clip.image;
      thumb.append(img);
      const title = node("p", clip.title);
      title.title = clip.title;
      info.append(button(name + " ↗", "回到 PDF", () => jump(clip)), title);
      if (clip.figures?.length) {
        const select = node("select");
        select.setAttribute("aria-label", "选择图号，" + name);
        select.append(option("不附图号和原文", ""), ...clip.figures.map(f =>
          option(f.label + (f.localCaption ? " · 本页说明候选" : " · 文中提及"), f.label)));
        select.value = clip.label;
        select.addEventListener("change", () => {
          choose(clip, clip.figures.find(f => f.label === select.value));
          preview();
        });
        info.append(select);
      } else {
        info.append(node("p", clip.label || (clip.figures ? "未识别到图号，仅发送图像和页码" :
          "暂未附原文，可同步此 PDF 更新图号")));
      }
      const remove = button("×", "移除" + name, () => { clips.splice(i, 1); preview(); status(); }, "remove");
      remove.setAttribute("aria-label", remove.title);
      row.append(thumb, info, remove);
      card.append(row);
      if (clip.excerpts.length) {
        const details = node("details");
        details.open = !!clip.expanded;
        details.addEventListener("toggle", () => { clip.expanded = details.open; });
        const summary = node("summary");
        const tally = () => {
          summary.textContent = "图注与相关原文 · 已勾选 " + clip.excerpts.filter(e => e.include).length + " / " +
            clip.excerpts.length + " 段";
        };
        tally();
        details.append(summary);
        for (const excerpt of clip.excerpts) {
          const label = node("label");
          const tick = node("input");
          tick.type = "checkbox";
          tick.checked = excerpt.include;
          tick.addEventListener("change", () => { excerpt.include = tick.checked; tally(); });
          const text = node("span");
          text.append(node("strong", (excerpt.caption ? "说明候选" : "相关原文") + " · 第 " + excerpt.page + " 页"), excerpt.text);
          label.append(tick, text);
          details.append(label);
        }
        card.append(details);
      }
      return card;
    }));
    controls();
  }
  function render(result) {
    rendered = result;
    answer.className = "zds-md";
    $("tools").hidden = !result;
    $("placeholder").hidden = !!result;
    answer.replaceChildren();
    $("references").replaceChildren();
    if (!result) return;
    const { refs, usage } = result;
    $("meta").textContent = [result.modelLabel, plugin.usage.label(usage),
      usage?.estimates && "估算可能不含图片用量"].filter(Boolean).join(" · ");
    displayAnswer(result, answer, $("references"));
  }

  function displayAnswer(result, answer, links) {
    const { refs } = result;
    links.replaceChildren();
    plugin.markdown.render(answer, result.answer);
    const makeLink = (ref, cls) => button(vision.label(ref), ref.title + (ref.text ? "\n" + ref.text : ""), () => jump(ref), cls);
    const walker = document.createTreeWalker(answer, 4);
    const nodes = [];
    while (walker.nextNode()) {
      const item = walker.currentNode;
      if (item.data.includes("[I") && !item.parentElement.closest("code,pre,button,a,math")) nodes.push(item);
    }
    for (const text of nodes) {
      const pieces = text.data.split(/(\[I\d+(?:T\d+)?\])/);
      if (pieces.length < 3) continue;
      text.replaceWith(...pieces.map((str, index) => {
        if (!(index % 2)) return str;
        const ref = refs.get(str.slice(1, -1));
        return ref ? makeLink(ref, "zds-cite") : "〔未匹配选区〕";
      }));
    }
    for (const ref of refs.values()) if (!ref.text) links.append(makeLink(ref));
  }
  async function send() {
    if (sending || $("send").disabled) return;
    stopDrag();
    const controller = sending = new AbortController();
    controls();
    answer.className = "stream";
    answer.replaceChildren();
    $("tools").hidden = $("placeholder").hidden = true;
    $("references").replaceChildren();
    status("正在请求所选视觉模型…");
    try {
      const result = await vision.ask({ clips, question: question.value, profileID: model.value,
        signal: controller.signal, onDelta: part => {
          if (!controller.signal.aborted) {
            answer.append(part);
            $("reading").scrollTop = $("reading").scrollHeight;
          }
        } });
      if (controller.signal.aborted) throw new Error("已停止。");
      render(result);
      $("reading").scrollTop = 0;
      try {
        const saved = vision.snapshot(clips, question.value, result);
        await plugin.archive.save("vision", libraryOf(clips[0].sourceID), saved);
        status("已保存至「图表记录」。请核对图中读数、图号和对应原文。");
      } catch (e) { status("回答未能保存到本机，请在关闭前复制。" + e.message, true); }
    } catch (error) {
      if (closed) return;
      render(rendered);
      if (controller.signal.aborted) status("已停止。" + (rendered ? "上次回答已保留。" : ""));
      else if (error.code === "HTTP") status("请求失败，请确认所选模型支持 OpenAI 兼容的图片输入及当前图片大小。", true);
      else fail(error);
    } finally {
      sending = null;
      if (!closed) preview();
    }
  }

  const dialog = $("vision-history");
  let historyJob, historyLibrary;
  function historyStatus(text, error = false) {
    $("vh-status").textContent = text;
    $("vh-status").classList.toggle("error", error);
  }
  function libraryOf(id) { return id ? Zotero.Items.get(id)?.libraryID : null; }

  async function restoreClips(saved) {
    if (historyJob || sending) return;
    const job = historyJob = new AbortController();
    const recovered = [], documents = new Map();
    let firstPage;
    try {
      $("vh-resume").disabled = $("vh-delete").disabled = true;
      historyStatus("从本机原始 PDF 恢复选区…");
      for (const clip of saved.selections) {
        const pdf = await vision.validate(clip);
        if (job.signal.aborted) return;
        if (!documents.has(pdf.id)) {
          const reader = vision.readers().find(r => r.reader.itemID === pdf.id)?.reader ||
            await Zotero.Reader.open(pdf.id, { pageIndex: clip.page - 1 }, { background: true });
          const doc = await vision.document(reader);
          if (doc.key !== clip.key || doc.stamp !== clip.stamp) throw new Error("原 PDF 已更改，请重新框选。");
          documents.set(pdf.id, { doc, reader });
        }
        if (job.signal.aborted) return;
        const { doc } = documents.get(pdf.id);
        const image = await vision.renderPage(doc, clip.page, job.signal);
        if (!image || job.signal.aborted) return;
        const area = clip.area;
        if (area.width !== image.width || area.height !== image.height) throw new Error("页面尺寸已变化，请重新框选。");
        firstPage ||= { page: clip.page, image };
        recovered.push({ ...clip, image: crop(image, area), figures: [],
          excerpts: clip.excerpts.map(e => ({ ...e, include: true })) });
      }
      if (closed || job.signal.aborted) return;
      clips.splice(0, clips.length, ...recovered);
      question.value = saved.question;
      render(saved);
      preview();
      const first = documents.get(recovered[0].sourceID);
      historyJob = null;
      dialog.close();
      await open(first.reader, firstPage);
      if (!closed && source?.sourceID === first.doc.sourceID) {
        status("已从原 PDF 恢复。请核对选区后再发送。");
        window.focus();
      }
    } catch (e) {
      if (!job.signal.aborted) historyStatus(e.message || "原文已无法读取，历史回答仍可查看。", true);
    } finally {
      if (historyJob === job) historyJob = null;
      if (!closed) $("vh-resume").disabled = $("vh-delete").disabled = false;
    }
  }

  async function viewHistory(libraryID, recordID) {
    if (sending || historyJob) return;
    historyLibrary = libraryID;
    $("vh-title").textContent = "图表记录 · " + (Zotero.Libraries.get(libraryID)?.name || "本机");
    $("vh-list").replaceChildren();
    $("vh-view").hidden = true;
    if (!dialog.open) dialog.showModal();
    historyStatus("正在读取本机记录…");
    try {
      const records = await plugin.archive.list("vision", libraryID);
      if (closed || !dialog.open || historyLibrary !== libraryID) return;
      const show = async info => {
        if (historyJob) return;
        $("vh-view").hidden = true;
        for (const b of $("vh-list").children) b.setAttribute("aria-current", String(b.dataset.id === info.id));
        try {
          const saved = vision.restore(await plugin.archive.load("vision", libraryID, info.id));
          if (closed || !dialog.open || $("vh-list").querySelector('[aria-current="true"]')?.dataset.id !== info.id) return;
          $("vh-question").textContent = saved.question;
          $("vh-model").textContent = [saved.modelLabel, plugin.usage.label(saved.usage)].filter(Boolean).join(" · ");
          displayAnswer(saved, $("vh-answer"), $("vh-refs"));
          $("vh-view").hidden = false;
          $("vh-copy").onclick = () => {
            Zotero.Utilities.Internal.copyTextToClipboard(saved.question + "\n\n" + vision.format(saved));
            historyStatus("已复制问题、回答和来源。");
          };
          $("vh-resume").onclick = () => {
            if ((clips.length || question.value.trim()) && !window.confirm("用这条记录替换窗口中的问题和选区？已保存的回答会保留。")) return;
            restoreClips(saved);
          };
          $("vh-delete").onclick = async () => {
            if (!window.confirm("删除这条本机图表问答记录？原 PDF 不受影响。")) return;
            try {
              await plugin.archive.remove("vision", libraryID, info.id, info.updatedAt);
              if (!closed && dialog.open) await viewHistory(libraryID);
            } catch (e) { historyStatus(e.message, true); }
          };
          $("vh-view").scrollTop = 0;
          historyStatus("记录保存在本机。恢复选区会打开原 PDF，不会调用模型。" + (records.skipped ? "部分记录不可用。" : ""));
        } catch (e) { historyStatus(e.message, true); }
      };
      for (const info of records) {
        const entry = button("", info.title, () => show(info), "vh-entry");
        entry.dataset.id = info.id;
        entry.append(node("strong", info.title), node("small", new Date(info.updatedAt).toLocaleString("zh-CN") + " · " + info.status));
        $("vh-list").append(entry);
      }
      if (recordID) {
        const target = records.find(r => r.id === recordID);
        if (!target) return historyStatus("这条图表记录已删除或无法读取。", true);
        await show(target);
        $("vh-list").querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
      } else if (records.length) await show(records[0]);
      else historyStatus(records.skipped ? "部分记录无法读取，原文件已保留。" : "此文库暂无图表记录。完成一次图表问答后会自动保存。");
    } catch (e) { historyStatus(e.message, true); }
  }

  $("history").addEventListener("click", () => viewHistory(libraryOf(clips[0]?.sourceID || source?.sourceID) ||
    historyLibrary || Zotero.Libraries.userLibraryID));
  $("vh-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => historyJob?.abort());
  window.__zdsVisionHistory = viewHistory;

  $("prev").addEventListener("click", () => page(number - 1));
  $("next").addEventListener("click", () => page(number + 1));
  $("page").addEventListener("change", () => page($("page").valueAsNumber));
  $("page").addEventListener("keydown", e => { if (e.key === "Enter") $("page").blur(); });
  $("zoom-in").addEventListener("click", () => setZoom(zoom + 25));
  $("zoom-out").addEventListener("click", () => setZoom(zoom - 25));
  $("zoom").addEventListener("click", () => setZoom(100));
  $("whole").addEventListener("click", () => add({ x: 0, y: 0, w: canvas.width, h: canvas.height }));
  $("document").addEventListener("change", () => open(readers[$("document").value]?.reader));
  $("refresh").addEventListener("click", () => {
    const main = Zotero.getMainWindow();
    open(Zotero.Reader.getByTabID(main.Zotero_Tabs.selectedID) || active?.reader);
  });
  $("clear").addEventListener("click", () => { clips.length = 0; preview(); status(); });
  $("close").addEventListener("click", () => $("enlarge").close());
  $("enlarge").addEventListener("close", () => $("picture").removeAttribute("src"));
  $("copy").addEventListener("click", () => {
    if (!rendered) return;
    Zotero.Utilities.Internal.copyTextToClipboard(vision.format(rendered));
    status("已复制回答和各选区来源。");
  });
  $("settings").addEventListener("click", () => plugin.openPrefs());
  $("send").addEventListener("click", send);
  $("stop").addEventListener("click", () => sending?.abort());
  model.addEventListener("change", privacy);
  question.addEventListener("input", controls);
  window.__zdsVision = open;
  Services.obs.addObserver(profiles, "zds-profiles-changed");
  window.addEventListener("unload", () => {
    closed = true;
    pageJob?.abort();
    textJob?.abort();
    sending?.abort();
    historyJob?.abort();
    clips.length = 0;
    Services.obs.removeObserver(profiles, "zds-profiles-changed");
  }, { once: true });
  profiles();
  if (vision.pending) open(vision.pending);
  else {
    $("sheet").hidden = true;
    $("tip").textContent = "可从图表记录恢复选区，或打开 PDF 后同步阅读器。";
    controls();
  }
  if (vision.pendingHistory) viewHistory(vision.pendingHistory.libraryID, vision.pendingHistory.recordID);
  vision.pendingHistory = vision.pending = null;
})();
