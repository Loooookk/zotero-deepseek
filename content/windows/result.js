/* Zotero DeepSeek 助手 · 分析结果 */
var { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");

(function () {
  const plugin = Zotero.DeepSeek;
  const args = plugin._windowArgs.get(window.name) || {};
  plugin._windowArgs.delete(window.name);
  const { mode = "summary", itemID = null, text = "", ids = null } = args;
  const $ = id => document.getElementById(id);
  const titles = {
    summary: "文献总结", innovations: "创新点提取", methods: "试验方法提取",
    translate: "划词翻译", compare: "多篇对比", organize: "阅读笔记整理",
  };
  const sections = [
    ["overview", "一句话概括"], ["summary", "详细摘要"], ["innovations", "创新点"],
    ["methods", "试验方法"], ["results", "主要结果"], ["limitations", "局限与展望"],
  ];
  const columns = [
    ["ref", "序号"], ["title", "文献"], ["question", "研究问题"], ["method", "方法"],
    ["dataset", "数据集"], ["metrics", "评估指标"], ["findings", "主要结论"], ["innovations", "创新点"],
  ];
  const structured = mode === "summary" || mode === "compare";
  const results = new Map();
  let deep = structured && !!args.deep;
  let plan;
  let payload;
  let request;
  let saving = false;
  let currentTab = "overview";

  function node(tag, value, className) {
    const el = document.createElement(tag);
    if (value != null) el.textContent = String(value);
    if (className) el.className = className;
    return el;
  }

  function setStatus(msg) {
    $("status").textContent = msg;
  }

  function updateActions() {
    const busy = !!request;
    $("btn-quick").disabled = $("btn-deep").disabled = busy || saving;
    $("btn-deep").setAttribute("aria-pressed", String(deep));
    $("btn-quick").setAttribute("aria-pressed", String(!deep));
    $("btn-rerun").disabled = busy || saving || !!plan;
    $("btn-save").disabled = busy || !payload || saving || !!plan;
    $("btn-copy").disabled = busy || !payload || !!plan;
    $("btn-stop").hidden = !busy;
    $("btn-rerun").hidden = busy || !!plan;
    $("btn-rerun").textContent = deep ? "重新准备" : "重新生成";
    $("btn-start-deep").hidden = !plan;
    $("btn-back-deep").hidden = !plan || !payload;
    $("btn-save").hidden = !!plan || mode === "translate";
    $("btn-copy").hidden = !!plan;
    $("content").setAttribute("aria-busy", String(busy));
  }

  function facts() {
    const parts = [payload.sourceLabel];
    if (!payload.sourceLabel && payload.fulltextChars) {
      parts.push("正文约 " + payload.fulltextChars.toLocaleString() + " 字符");
    }
    if (payload.elapsedMs) parts.push((payload.elapsedMs / 1000).toFixed(1) + " 秒");
    return parts.filter(Boolean);
  }

  function renderMeta() {
    const meta = payload.meta || {};
    const header = $("meta");
    header.replaceChildren();
    if (mode === "translate") {
      const original = node("details");
      original.open = true;
      original.append(node("summary", "原文 · " + text.length + " 字符"), node("div", text, "srcbox"));
      header.append(original);
    } else if (mode === "compare") {
      header.append(node("h2", "共 " + meta.compareCount + " 篇文献"));
      if (meta.titles?.length) {
        const details = node("details");
        const list = node("ol");
        for (const title of meta.titles) list.append(node("li", title || "未命名文献"));
        details.append(node("summary", "查看文献列表"), list);
        header.append(details);
      }
    } else {
      header.append(node("h2", meta.title || "未命名文献"));
      const byline = [meta.creators, meta.publicationTitle, meta.date, meta.doi && "DOI " + meta.doi];
      if (byline.some(Boolean)) header.append(node("div", byline.filter(Boolean).join(" · "), "sub"));
    }
    const line = node("div", null, "facts");
    if (payload.modelLabel) line.append(node("span", payload.modelLabel, "model"));
    for (const fact of facts()) line.append(node("span", fact));
    if (payload.usage) {
      const usage = node("button", plugin.usage.label(payload.usage));
      usage.id = "btn-usage";
      usage.title = plugin.usage.detail(payload.usage);
      usage.addEventListener("click", () => plugin.openPrefs("usage"));
      line.append(usage);
    }
    if (line.children.length) header.append(line);
    if (payload.visual) plugin.visual?.mount(header,payload.visual,Zotero.Items.get(itemID || ids?.[0])?.libraryID);
  }

  function comparisonRows(result) {
    return Array.isArray(result.rows) ? result.rows.map((row, index) =>
      columns.map(([field]) => String(row?.[field] || (field === "ref" ? index + 1 : "—")))
    ) : [];
  }

  function renderComparison(container, result, preview = false) {
    if (result.overview) container.append(node("p", result.overview));
    const rows = comparisonRows(result);
    if (!rows.length) {
      if (!preview) container.append(node("p", "未生成对比行。"));
      return;
    }
    const wrapper = node("div", null, "table-wrap");
    wrapper.tabIndex = 0;
    wrapper.setAttribute("role", "region");
    wrapper.setAttribute("aria-label", "文献对比表，可横向滚动");
    const table = node("table");
    const head = node("thead");
    const heading = node("tr");
    head.append(heading);
    for (const [, label] of columns) {
      const th = node("th", label);
      th.scope = "col";
      heading.append(th);
    }
    const body = node("tbody");
    for (const values of rows) {
      const row = node("tr");
      for (const value of values) row.append(node("td", value));
      body.append(row);
    }
    table.append(head, body);
    wrapper.append(table);
    container.append(wrapper);
  }

  function summaryTabs() {
    return mode === "summary" && !payload.result.invalid;
  }

  function asList(value) {
    return (Array.isArray(value) ? value : [value]).filter(Boolean);
  }

  function sectionText(id) {
    const result = payload.result;
    if (result.invalid) return String(result.raw || "");
    if (mode !== "summary") return String(result.translation || result.markdown || "");
    if (id === "overview") return String(result.oneSentence || "未生成概括");
    if (id === "innovations") {
      return asList(result.innovations).map((t, i) => (i + 1) + ". " + t).join("\n") || "未提取到创新点";
    }
    return String(result[id] || (id === "limitations" ? "论文未提及" : "未生成该部分内容"));
  }

  // 正文只经受限的 Markdown 渲染器或 textContent 写入，引用另行绑定点击行为。
  function renderSection(container, id) {
    const result = payload.result;
    container.replaceChildren();
    if (mode === "compare" && !result.invalid) {
      renderComparison(container, result);
    } else if (summaryTabs() && id === "overview") {
      const lead = node("div", null, "callout");
      plugin.markdown.render(lead, sectionText(id));
      container.append(lead);
      const keywords = asList(result.keywords);
      if (keywords.length) {
        const list = node("div", null, "keywords");
        list.append(node("span", "关键词"));
        for (const kw of keywords) list.append(node("span", kw, "kw"));
        container.append(list);
      }
    } else if (summaryTabs() && id === "innovations" && asList(result.innovations).length) {
      const list = node("ol", null, "innovations");
      for (const entry of asList(result.innovations)) {
        const li = node("li");
        plugin.markdown.render(li, entry);
        list.append(li);
      }
      container.append(list);
    } else {
      plugin.markdown.render(container, sectionText(id));
    }
  }

  function canCite() {
    return deep || ["summary", "innovations", "methods"].includes(mode);
  }

  function showTab(id) {
    currentTab = id;
    const content = $("content");
    for (const tab of $("tabs").children) {
      const active = tab.dataset.tab === id;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    }
    renderSection(content, id);
    if (canCite()) {
      plugin.citations.decorate(content, payload.citations, payload.sourceID, setStatus);
    }
    if (summaryTabs()) {
      content.setAttribute("role", "tabpanel");
      content.setAttribute("aria-labelledby", "tab-" + id);
    }
  }

  function chapterTitle(chapter) {
    const name = chapter.title || "未命名章节";
    return mode === "compare" ? "文献 " + (chapter.paperIndex + 1) + " · " + name : name;
  }

  function renderChapters() {
    const area = $("sections");
    area.replaceChildren();
    area.hidden = !payload.sections?.length;
    if (area.hidden) return;
    area.append(node("h2", "章节摘要 · " + payload.sections.length));
    for (const chapter of payload.sections) {
      const details = node("details");
      const summary = node("summary", chapterTitle(chapter));
      const body = node("div", null, "zds-md");
      plugin.markdown.render(body, chapter.text);
      plugin.citations.decorate(body, payload.citations, payload.sourceID, setStatus);
      details.append(summary, body);
      area.append(details);
    }
  }

  function render() {
    renderMeta();
    $("tabs").replaceChildren();
    if (summaryTabs()) {
      for (const [id, label] of sections) {
        const tab = node("button", label, "tab");
        tab.dataset.tab = id;
        tab.id = "tab-" + id;
        tab.setAttribute("role", "tab");
        tab.setAttribute("aria-controls", "content");
        tab.addEventListener("click", () => showTab(id));
        $("tabs").append(tab);
      }
    }
    showTab(summaryTabs() ? currentTab : "overview");
    renderChapters();
  }

  $("tabs").addEventListener("keydown", event => {
    const index = sections.findIndex(([id]) => id === currentTab);
    const count = sections.length;
    const next = {
      ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count,
      Home: 0, End: count - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    showTab(sections[next][0]);
    $("tabs").children[next].focus();
  });

  function reportError(error) {
    const notice = $("notice");
    notice.replaceChildren(node("div", error.message || String(error)));
    if (error.code === "NO_API_KEY" || error.code === "AUTH") {
      const settings = node("button", "检查模型设置");
      settings.addEventListener("click", () => plugin.openPrefs("models"));
      notice.append(settings);
    }
    notice.hidden = false;
  }

  function showPlan() {
    const preview = node("section");
    preview.id = "deep-plan";
    preview.append(node("h2", mode === "compare" ? "全文深度对比" : "分章节总结"));
    const info = node("div", null, "plan-info");
    info.append(node("strong", plan.papers.length + " 篇文献 · " + plan.sections.length
      + " 个章节或分段 · 预计 " + plan.requestCount + " 次请求"));
    info.append(node("div", "开始后会将可提取的正文分批发送给 " + plan.modelLabel
      + "，先提取各节证据，再综合分析。请求可能产生费用，停止后已提交的请求仍可能计费。"));
    const visual = plugin.visualPrefs?.read();
    if (visual?.enabled && visual.scopes.analysis && visual.mode!=="text" &&
        plugin.visualPrefs.capability(plugin.api.profileInfo(plan.profileID))==="yes") {
      info.append(node("div", "图像请求另计。" + (visual.preview ? "开始后先核对图页，再发送。" : "图页预览已关闭，可能直接发送 PDF 整页。")));
    }
    preview.append(info);
    for (const [index, paper] of plan.papers.entries()) {
      const entries = plan.sections.filter(chapter => chapter.paperIndex === index);
      const detail = node("details");
      const summary = node("summary", (index + 1) + ". " + (paper.meta.title || "未命名文献"));
      summary.append(node("span", [paper.sourceLabel, entries.length + " 节"].filter(Boolean).join(" · "), "sub"));
      const list = node("ol");
      for (const section of entries) list.append(node("li", section.title));
      detail.open = plan.papers.length === 1;
      detail.append(summary, list);
      preview.append(detail);
    }
    $("content").replaceChildren(preview);
    setStatus("已在本机完成分段，尚未发送正文");
  }

  // 仅从增量解码得到的已知字段中取文本。模型标记待最终校验后才变为链接。
  function renderPreview(data) {
    if (!data) return;
    const clean = value => typeof value === "string" || typeof value === "number" ? String(value) : "";
    const card = node("div");
    card.id = "stream-preview";
    if (mode === "summary") {
      for (const [id, title] of [...sections, ["keywords", "关键词"]]) {
        const value = data[id === "overview" ? "oneSentence" : id];
        const text = asList(value).map(clean).filter(Boolean).join(id === "keywords" ? " · " : "\n");
        if (text) card.append(node("h3", title), node("div", text, "value"));
      }
    } else {
      const rows = Array.isArray(data.rows) ? data.rows.map(row =>
        Object.fromEntries(columns.map(([field]) => [field, clean(row?.[field])]))
      ) : [];
      renderComparison(card, { overview: clean(data.overview), rows }, true);
    }
    if (!card.childElementCount) return;
    card.prepend(node("div", "正在生成 · 引用将在完成后核对", "draft"));
    const old = $("content").querySelector(".table-wrap");
    const scrollLeft = old?.scrollLeft;
    const scrollTop = old?.scrollTop;
    const next = card.querySelector(".table-wrap");
    $("content").replaceChildren(card);
    if (old && next) {
      next.scrollLeft = scrollLeft;
      next.scrollTop = scrollTop;
    }
  }

  function resetView() {
    plan = null;
    $("notice").hidden = true;
    $("tabs").replaceChildren();
    $("meta").replaceChildren();
    $("sections").replaceChildren();
    $("sections").hidden = true;
    $("content").removeAttribute("role");
    $("content").removeAttribute("aria-labelledby");
    $("content").replaceChildren();
    $("body").parentNode.scrollTop = 0;
  }

  function restore() {
    resetView();
    render();
    setStatus("已显示之前的结果");
    updateActions();
  }

  function switchMode(next) {
    if (request || saving || !structured || next === deep) return;
    deep = next;
    currentTab = "overview";
    payload = results.get(deep);
    if (payload) restore();
    else run();
  }

  async function run(deepPlan) {
    if (request || saving) return;
    const preparing = deep && !deepPlan;
    const controller = new AbortController();
    const { signal } = controller;
    const previous = payload;
    request = controller;
    resetView();
    $("btn-stop").textContent = preparing ? "停止准备" : "停止生成";
    updateActions();
    const initial = preparing ? "正在本机提取正文并分段…" : "正在生成" + titles[mode] + "…";
    setStatus(initial);
    $("content").append(node("div", initial, "loading-box"));
    let preview = "";
    const feed = structured ? plugin.preview.create() : null;
    let repaint;
    const onProgress = message => {
      if (signal.aborted) return;
      setStatus(message);
      const loading = $("content").querySelector(".loading-box");
      if (loading && (preparing || deep)) loading.textContent = message;
    };
    const onDelta = chunk => {
      if (signal.aborted) return;
      if (structured) preview = feed(chunk);
      else preview += chunk;
      repaint ??= setTimeout(() => {
        repaint = null;
        if (signal.aborted) return;
        if (structured) renderPreview(preview);
        else plugin.markdown.render($("content"), preview);
      }, 65);
    };
    try {
      if (preparing) {
        const prepared = await plugin.prepareDeep({ mode, itemID, ids, signal, onProgress });
        if (signal.aborted) return;
        plan = prepared;
        showPlan();
        return;
      }
      const result = await plugin.runAnalysis({
        mode, itemID, text, ids, signal, deepPlan, onDelta, onProgress,
      });
      if (signal.aborted) return;
      if (structured && result.result.invalid && /^(?:\x60{3}(?:json)?\s*)?[\[{]/i.test(result.result.raw?.trim())) {
        throw new Error("模型未返回完整的结构化结果，请检查输出长度或更换模型后重试。");
      }
      payload = result;
      render();
      results.set(deep, payload);
      setStatus(result.result.invalid ? "未能解析结构，已显示正文" : "已完成");
    } catch (error) {
      if (signal.aborted) return;
      payload = previous;
      resetView();
      if (payload) render();
      setStatus((preparing ? "准备失败" : "生成失败") + (payload ? "，保留上次结果" : ""));
      reportError(error);
    } finally {
      clearTimeout(repaint);
      if (request === controller) {
        request = null;
        updateActions();
      }
    }
  }

  function stop() {
    request?.abort();
    request = null;
    if (payload) restore();
    else if ($("content").querySelector(".loading-box")) {
      $("content").textContent = "已停止，可以重新开始。";
    } else {
      const draft = $("content").querySelector(".draft");
      if (draft) draft.textContent = "未完成 · 以下内容仅供预览";
    }
    updateActions();
    setStatus(payload ? "已停止，保留上次结果" : "已停止");
  }

  function resolveCitations(value, asHTML = false) {
    return canCite()
      ? plugin.citations.format(value, payload.citations, payload.sourceID, asHTML)
      : value;
  }

  function compareMarkdown(result) {
    if (result.invalid) return String(result.raw || "");
    const row = values => "| " + values.map(value =>
      value.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ")).join(" | ") + " |";
    return [
      "# 多篇文献对比", "", result.overview || "", "", "## 对比表", "",
      row(columns.map(([, label]) => label)), row(columns.map(() => "---")),
      ...comparisonRows(result).map(row),
    ].join("\n");
  }

  function copyAll() {
    if (!payload || request) return;
    try {
      let value;
      if (mode === "compare") value = compareMarkdown(payload.result);
      else if (!summaryTabs()) value = sectionText("overview");
      else {
        const keywords = asList(payload.result.keywords);
        value = sections.map(([id, label]) => {
          const extra = id === "overview" && keywords.length ? "\n关键词  " + keywords.join("、") : "";
          return "【" + label + "】\n" + sectionText(id) + extra;
        }).join("\n\n");
      }
      if (payload.sections?.length) {
        value += "\n\n## 章节摘要\n";
        for (const chapter of payload.sections) {
          value += "\n### " + chapterTitle(chapter) + "\n\n" + chapter.text + "\n";
        }
      }
      Zotero.Utilities.Internal.copyTextToClipboard(resolveCitations(value));
      setStatus("已复制到剪贴板");
    } catch (error) {
      setStatus("复制失败，请重试。" + error);
    }
  }

  function noteHTML() {
    const title = node("h1", "DeepSeek · " + titles[mode]);
    const info = node("p", [payload.modelLabel, payload.sourceLabel].filter(Boolean).join(" · "));
    const container = node("div");
    const paper = node("p");
    if (mode === "compare") {
      const markdown = node("div");
      for (const line of compareMarkdown(payload.result).split("\n")) markdown.append(line, node("br"));
      container.append(markdown);
    } else {
      paper.append(node("em", payload.meta.title || "未命名文献"));
      for (const [id, label] of summaryTabs() ? sections : [["overview"]]) {
        if (label) container.append(node("h2", label));
        const body = node("div");
        renderSection(body, id);
        if (summaryTabs() && id === "overview") {
          const keywords = asList(payload.result.keywords);
          if (keywords.length) body.querySelector(".keywords").replaceWith(node("p", "关键词  " + keywords.join("、")));
        }
        container.append(body);
      }
    }
    if (payload.sections?.length) {
      container.append(node("h2", "章节摘要"));
      for (const chapter of payload.sections) {
        const body = node("div");
        plugin.markdown.render(body, chapter.text);
        container.append(node("h3", chapterTitle(chapter)), body);
      }
    }
    // 仅在已安全序列化的分析正文里生成 zotero:// 链接，避免修改标题等元数据。
    return title.outerHTML + paper.outerHTML + info.outerHTML + resolveCitations(container.innerHTML, true);
  }

  async function saveAsNote() {
    if (!payload || request || saving || mode === "translate") return;
    saving = true;
    updateActions();
    setStatus("正在保存为笔记…");
    try {
      const note = new Zotero.Item("note");
      if (mode !== "compare") {
        const item = plugin.extract.paperItem(Zotero.Items.get(itemID));
        note.libraryID = item.libraryID;
        if (item.isRegularItem()) note.parentID = item.id;
      }
      note.setNote(noteHTML());
      await note.saveTx();
      setStatus(note.parentID ? "已保存到条目子笔记" : "已保存为独立笔记");
    } catch (error) {
      setStatus("笔记保存失败。" + error);
    } finally {
      saving = false;
      updateActions();
    }
  }

  document.title = titles[mode] + " · DeepSeek 助手";
  document.body.dataset.mode = mode;
  $("title").textContent = titles[mode];
  $("btn-settings").addEventListener("click", () => plugin.openPrefs("tasks"));
  $("btn-stop").addEventListener("click", stop);
  window.addEventListener("unload", () => request?.abort(), { once: true });
  $("btn-rerun").addEventListener("click", () => run());
  $("depth").hidden = !structured;
  if (mode === "compare") {
    $("btn-quick").textContent = "摘要对比";
    $("btn-deep").textContent = "全文深度对比";
  }
  $("btn-quick").addEventListener("click", () => switchMode(false));
  $("btn-deep").addEventListener("click", () => switchMode(true));
  $("btn-start-deep").addEventListener("click", () => { if (plan) run(plan); });
  $("btn-back-deep").addEventListener("click", restore);
  window.__zdsShowDepth = switchMode;
  $("btn-save").addEventListener("click", saveAsNote);
  $("btn-copy").addEventListener("click", copyAll);
  $("btn-close").addEventListener("click", () => window.close());
  $("btn-save").hidden = mode === "translate";
  if (mode === "compare") $("btn-copy").textContent = "复制 Markdown";
  run();
})();
