var { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");
(function () {
  const plugin = Zotero.DeepSeek;
  const api = plugin.explore;
  const lib = plugin.library;
  const $ = id => document.getElementById(id);
  const tabs = ["graph", "timeline", "similar", "manage", "duplicates"];
  const size = 40;
  let dataset, context, mode, focus, work, closed, request;
  let selection, plans, citations, page, filtered, timer;
  const labels = { tags: "新增标签", collection: "加入分类", status: "修改阅读状态", notes: "新建子笔记" };
  function create(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function button(text, handler, cls = "") {
    const b = create("button", cls, text);
    b.addEventListener("click", async () => {
      if (work) return;
      try { await handler(); }
      catch (e) { notify(e.message || String(e), true); }
    });
    return b;
  }
  function option(id, value, label) {
    const el = create("option", "", label);
    el.value = value;
    $(id).append(el);
  }
  function notify(msg, error = false) {
    if (closed) return;
    $("status").textContent = msg;
    $("status").classList.toggle("error", error);
  }
  function controls() {
    $("stop").hidden = !work || work.saving;
    for (const id of [...tabs, "prev", "next", "select", "none", "op", "category", "stage", "new-name", "engine",
      "filter", "back", "preview", "commit"]) $(id).disabled = !!work || !dataset;
    if (dataset && !work) {
      $("prev").disabled = page <= 0;
      $("next").disabled = (page + 1) * size >= filtered.length;
      $("preview").disabled = !selection.size;
      $("commit").disabled = !plans.some(p => p.included);
    }
    for (const el of document.querySelectorAll(".pick")) el.disabled = !!work;
  }
  async function task(fn, saving = false) {
    if (work) return;
    work = { controller: new AbortController(), saving };
    controls();
    try { await fn(work.controller.signal); }
    catch (e) { notify(work.controller.signal.aborted ? "已停止，本次操作未写入文库。" : e.message || String(e), true); }
    finally { work = null; if (!closed) controls(); }
  }
  function metadata(paper) {
    return [paper.year || "年份不详", paper.creators?.split(",")[0], paper.publicationTitle, paper.status].filter(Boolean).join(" · ");
  }
  function view(id) {
    const p = dataset.byID.get(id);
    focus = p;
    page = Math.max(0, Math.floor(filtered.indexOf(p) / size));
    entries();
    render();
    $("list").querySelector(".active")?.scrollIntoView({ block: "nearest" });
  }
  function subset() { return filtered.slice(page * size, (page + 1) * size); }
  function entries() {
    const manage = mode === "manage";
    $("total").textContent = filtered.length + " 篇" + (manage ? " · 已选 " + selection.size : "");
    $("select").hidden = $("none").hidden = !manage;
    $("page").textContent = (page + 1) + " / " + Math.max(1, Math.ceil(filtered.length / size));
    $("pager").hidden = filtered.length <= size;
    const nodes = subset().map(p => {
      const active = manage ? selection.has(p.itemID) : p === focus;
      const node = manage ? create("label") : button("", () => {
        if (["timeline", "duplicates"].includes(mode)) return lib.openItem(p);
        view(p.itemID);
      });
      node.className = "entry" + (active ? " active" : "");
      node.title = p.title;
      if (manage) {
        const box = create("input", p.writable ? "pick" : "");
        box.type = "checkbox";
        box.checked = active;
        box.disabled = !p.writable;
        if (!p.writable) node.title = "只读条目或独立附件不能批量写入";
        box.addEventListener("change", () => {
          if (work) return;
          if (box.checked && selection.size >= 50) { box.checked = false; notify("每次最多处理 50 篇。", true); return; }
          if (box.checked) selection.add(p.itemID); else selection.delete(p.itemID);
          node.classList.toggle("active", box.checked);
          $("total").textContent = filtered.length + " 篇 · 已选 " + selection.size;
          invalidate();
          settings();
        });
        node.append(box);
      }
      node.append(create("span", "", p.title), create("small", "", metadata(p)));
      return node;
    });
    $("list").replaceChildren(...nodes);
    controls();
  }
  function filter() {
    const term = $("filter").value.toLowerCase().trim();
    filtered = dataset.papers.filter(p => !term || [p.title, p.creators, p.year, p.tags]
      .some(t => t?.toLowerCase().includes(term)));
    if (!filtered.includes(focus)) focus = filtered[0];
    page = 0;
    entries();
    render();
  }

  function card(p, details, passage) {
    const el = create("article", "record");
    const heading = button(p.title, () => lib.openItem(p), "title");
    heading.title = "在 Zotero 中定位";
    el.append(heading, create("small", "", [metadata(p), p.doi].filter(Boolean).join(" · ")));
    if (details) el.append(create("p", "", details));
    const tools = create("div", "row");
    if (passage) {
      tools.append(sourceButton(passage.paper, passage.ref));
      el.append(create("blockquote", "", passage.ref.text));
    }
    tools.append(button("以此为中心查看图谱", () => { focus = p; return change("graph"); }));
    if (mode !== "duplicates") tools.append(button("查看相似文献", () => { focus = p; return change("similar"); }));
    el.append(tools);
    return el;
  }
  function sourceButton(p, ref) {
    const b = button((ref.name || "PDF") + " · 第 " + ref.page + " 页 ↗", async () => {
      if (!await lib.openPassage(p, ref)) notify("已打开原文页，未能精确高亮。");
    });
    b.title = ref.text;
    return b;
  }
  function heading(name, subtitle) {
    const text = create("div");
    const title = create("h2", "", name);
    title.title = name;
    text.append(title, create("small", "", subtitle));
    $("header").replaceChildren(text);
  }
  function timeline() {
    const groups = new Map();
    for (const p of filtered) {
      const y = p.year || "未知";
      if (!groups.has(y)) groups.set(y, []);
      groups.get(y).push(p);
    }
    heading("研究时间线", "按 Zotero 题录年份统计，点击柱形查看当年文献。");
    const bars = create("div", "bars");
    const rows = create("div");
    const keys = [...groups.keys()].sort();
    let largest = 1;
    for (const docs of groups.values()) largest = Math.max(largest, docs.length);
    function draw(y, limit = size) {
      const items = groups.get(y);
      rows.replaceChildren(create("h3", "group", y + " · " + items.length + " 篇"));
      for (const p of items.slice(0, limit)) rows.append(card(p, p.abstract?.slice(0, 170)));
      if (items.length > limit) {
        rows.append(button("再显示 " + Math.min(size, items.length - limit) + " 篇", () => draw(y, limit + size)));
      }
      for (const b of bars.children) b.setAttribute("aria-current", String(b.dataset.year === y));
    }
    for (const y of keys) {
      const n = groups.get(y).length;
      const b = button(String(n), () => draw(y));
      b.dataset.year = y;
      const bar = create("i");
      bar.style.height = Math.max(5, n * 104 / largest) + "px";
      b.append(bar, create("span", "", y));
      bars.append(b);
    }
    $("results").append(bars, rows);
    draw(focus.year || "未知");
    const active = bars.querySelector('[aria-current="true"]');
    bars.scrollLeft = active.offsetLeft - bars.offsetLeft - bars.clientWidth / 2;
  }
  function graph(center, ranked, edges) {
    const chart = create("div", "chart");
    const positions = [
      [], [[50,16]], [[17,50],[83,50]], [[50,16],[83,73],[17,73]],
      [[17,24],[83,24],[83,76],[17,76]], [[50,16],[83,34],[75,82],[25,82],[17,34]],
      [[50,16],[83,32],[83,68],[50,84],[17,68],[17,32]],
    ];
    const nodes = [center], connected = new Set();
    for (const edge of edges) {
      const id = edge.from === center.itemID ? edge.to : edge.from;
      connected.add(id);
      if (nodes.length < positions.length && !nodes.includes(dataset.byID.get(id))) nodes.push(dataset.byID.get(id));
    }
    for (const { paper } of ranked) {
      if (nodes.length >= positions.length) break;
      if (!nodes.includes(paper)) nodes.push(paper);
    }
    const coords = [[50,50], ...positions[nodes.length - 1]];
    const lines = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    lines.setAttribute("aria-hidden", "true");
    chart.append(lines);
    function edge(a, b, cls) {
      const line = document.createElementNS(lines.namespaceURI, "line");
      line.setAttribute("class", cls);
      for (const [n, i] of [[1, a], [2, b]]) {
        line.setAttribute("x" + n, coords[i][0] + "%");
        line.setAttribute("y" + n, coords[i][1] + "%");
      }
      lines.append(line);
    }
    const scoreMap = new Map(ranked.map(r => [r.paper.itemID, r.score]));
    for (const [i, paper] of nodes.entries()) {
      const linked = connected.has(paper.itemID);
      const node = button("", () => i ? view(paper.itemID) : lib.openItem(paper),
        "vertex" + (!i ? " center" : linked ? " link" : ""));
      const detail = !i ? "中心文献" : linked ? "引文 DOI" : Math.round(scoreMap.get(paper.itemID) * 100) + " 分";
      node.append(create("span", "", paper.title), create("small", "", [paper.year, detail].filter(Boolean).join(" · ")));
      node.title = paper.title;
      node.style.left = coords[i][0] + "%";
      node.style.top = coords[i][1] + "%";
      chart.append(node);
      if (i) edge(0, i, linked ? "ref-edge" : "theme-edge");
    }
    const legend = create("div", "row legend");
    legend.append(create("b", "", "┄┄ 主题相似"), create("b", "", "━━ 引文 DOI"),
      create("small", "", "点击外围文献切换中心，最多显示 6 条邻边。"));
    $("results").append(chart, legend);
    if (!citations) {
      $("results").append(create("p", "muted", "图谱先按题名、标签与摘要推荐。点击「核对引文」可在本机读取范围内 PDF 的参考文献并匹配 DOI。"));
    } else {
      $("results").append(create("p", "muted", "当前中心有 " + edges.length + " 条引文关联。读取 " + citations.stats.full +
        " 篇全文，仅匹配参考文献区中可唯一对应的 DOI。建议打开原文核对。"));
      for (const ref of edges) {
        const outgoing = ref.from === center.itemID;
        $("results").append(card(dataset.byID.get(outgoing ? ref.to : ref.from), outgoing ? "中心文献引用了此文" : "此文引用了中心文献",
          { paper: dataset.byID.get(ref.from), ref: ref.passage }));
      }
    }
  }

  function render() {
    const manage = mode === "manage";
    for (const tab of tabs) $(tab).setAttribute("aria-current", String(tab === mode));
    $("editor").hidden = !manage;
    $("reading").hidden = manage;
    if (manage) { settings(); return; }
    const area = $("results");
    area.replaceChildren();
    area.scrollTop = 0;
    if (!filtered.length) {
      heading("当前范围没有匹配文献", "尝试更换筛选词或扩大范围。");
      return;
    }
    if (mode === "timeline") { timeline(); return; }
    const ids = new Set(filtered.map(p => p.itemID));
    if (mode === "duplicates") {
      const groups = dataset.duplicates.map(g => ({ ...g, rows: g.rows.filter(p => ids.has(p.itemID)) })).filter(g => g.rows.length > 1);
      heading("疑似重复 · " + groups.length + " 组", "按规范化 DOI、题名或题名与摘要相似度提示。请在 Zotero 核实版本，插件不会自动合并或删除。");
      if (!groups.length) area.append(create("p", "empty", "当前筛选范围内未发现相同 DOI 或题名。"));
      const pageGroups = n => {
        groups.slice(n, n + 15).forEach((g, i) => {
          area.append(create("h3", "group", "第 " + (n + i + 1) + " 组 · " + g.reason + " · " + g.rows.length + " 篇"));
          for (const p of g.rows) area.append(card(p));
        });
        if (n + 15 < groups.length) {
          const next = button("加载更多", () => { next.remove(); pageGroups(n + 15); });
          area.append(next);
        }
      };
      pageGroups(0);
      return;
    }
    heading(focus.title, metadata(focus));
    $("header").append(button("定位条目", () => lib.openItem(focus)));
    const ranked = api.similar(focus, filtered);
    if (mode === "graph") {
      $("header").append(button(citations ? "重新核对引文" : "核对引文", () => task(async signal => {
        citations = await api.citations(dataset.papers, signal, notify);
        notify("已核对范围内 " + citations.stats.total + " 篇，匹配 " + citations.links.length + " 处引文关系。");
        render();
      }), "primary"));
      const edges = (citations?.links || []).filter(e => ids.has(e.from) && ids.has(e.to) &&
        (e.from === focus.itemID || e.to === focus.itemID));
      graph(focus, ranked, edges);
    } else {
      area.append(create("p", "muted", "使用本机向量和题名关键词，按相似度显示前 30 篇。分数仅用于排序，不表示存在引用。"));
      if (!ranked.length) area.append(create("p", "empty", "当前范围没有足够相似的其他文献，试试扩大范围。"));
      for (const { paper, score, common } of ranked.slice(0, 30)) {
        area.append(card(paper, Math.round(score * 100) + " 分" + (common.length ? " · 共有词 " + common.join("、") : " · 语义相近")));
      }
    }
  }

  function invalidate() {
    request = null;
    plans = [];
    $("plans").replaceChildren(create("p", "empty", "从左侧勾选文献，生成并核对预览后再写入。每批最多 50 篇。"));
    $("approval").hidden = true;
    controls();
  }
  function settings() {
    const op = $("op").value;
    $("stage").hidden = op !== "status";
    $("category").hidden = op !== "collection";
    $("new-name").hidden = op !== "collection" || !!$("category").value;
    $("engine").hidden = !["tags","notes"].includes(op);
    let message = {
      tags: "从题名和摘要建议研究标签，只添加勾选的标签，保留原标签。",
      collection: "根据选中的首篇文献推荐目标分类，可手动更换或新建顶层分类，保留已有归属。",
      status: "阅读进度使用「阅读进度/」开头的四个专用标签。只替换这些状态标签。",
      notes: "按篇创建子笔记。使用题录摘要和可读 PDF 的部分原文，已有笔记保持不变。",
    }[op];
    $("preview").textContent = "生成预览";
    if (op === "collection" && !$("category").dataset.user) {
      const first = dataset.byID.get([...selection][0]);
      const choice = first ? api.suggestCollection(first, dataset.collections) : {};
      $("category").value = choice.collection?.id || "";
      window.zdsMenus?.sync();
      $("new-name").value = choice.newName || "";
      $("new-name").hidden = !!$("category").value;
    }
    if (!$("engine").hidden && $("engine").value) {
      try {
        request = plugin.task("explore", $("engine").value);
        const host = new URL(request.profile.baseUrl).host;
        message += " 确认发送后，向 " + host + " 发送每篇题名、摘要节选" +
          (op === "notes" ? "与 PDF 原文节选" : "") + "，最多 " + selection.size + " 次请求，可能收费。";
        $("preview").textContent = "确认发送并预览";
      } catch { request = null; message = "请重新打开窗口选择有效模型。"; }
    }
    $("hint").textContent = message;
    controls();
  }
  function approval() {
    const count = plans.filter(p => p.included).length;
    $("approval-text").textContent = "将向「" + Zotero.Libraries.get(dataset.libraryID).name + "」中 " + count + " 篇文献" +
      labels[$("op").value] + "。修改可能由 Zotero 同步。";
    $("commit").textContent = "确认写入 " + count + " 篇";
    controls();
  }
  function previewPlan(plan) {
    const row = create("article", "record");
    const label = create("label");
    const pick = create("input", "pick");
    pick.type = "checkbox";
    pick.checked = plan.included = true;
    pick.addEventListener("change", () => { plan.included = pick.checked; approval(); });
    label.append(pick, plan.p.title);
    row.append(label, create("small", "", metadata(plan.p)));
    if (plan.operation === "tags") {
      const chips = create("div", "row");
      const original = [...plan.tags];
      for (const tag of original) {
        const l = create("label", "chip");
        const box = create("input", "pick");
        box.type = "checkbox";
        box.checked = true;
        box.addEventListener("change", () => {
          plan.tags = original.filter((_, i) => chips.children[i].firstChild.checked);
          if (!plan.tags.length) pick.checked = plan.included = false;
          else if (!pick.checked) pick.checked = plan.included = true;
          approval();
        });
        l.append(box, tag);
        chips.append(l);
      }
      row.append(chips);
    } else if (plan.operation === "collection") {
      row.append(create("p", "", plan.collection ? "加入已有分类「" + plan.collection.name + "」" :
        "新建并加入「" + plan.newName + "」"));
    } else if (plan.operation === "status") {
      row.append(create("p", "", (plan.prior.join("、") || "未设置") + " → " + plan.tag));
    } else {
      for (const { category, summary, source } of plan.rows) {
        const heading = create("p", "row");
        heading.append(create("strong", "", category),
          source.passage ? sourceButton(plan.p, source.passage) : create("small", "", "题录摘要"));
        row.append(heading);
        if (summary) row.append(create("p", "", summary));
        row.append(create("blockquote", "", source.text));
      }
    }
    return row;
  }
  function preview() {
    if (!selection.size || work) return;
    const taskModel = !$("engine").hidden && $("engine").value ? request : null;
    if (!$("engine").hidden && $("engine").value && !taskModel) {
      notify("模型配置无效，请选择其他服务。", true);
      return;
    }
    return task(async signal => {
      invalidate();
      const papers = [...selection].map(id => dataset.byID.get(id));
      $("plans").replaceChildren(create("p", "empty", "正在整理待核对的内容…"));
      try {
        const list = await api.preview({ papers, operation: $("op").value, status: $("stage").value,
          collection: dataset.collections.find(c => String(c.id) === $("category").value),
          newName: $("new-name").value, task: taskModel, signal, progress: notify });
        lib.check(signal);
        plans = list;
        $("plans").replaceChildren(...plans.map(previewPlan));
        if (!plans.length) $("plans").append(create("p", "empty", "没有可新增的内容。请核对题录、PDF 或当前阅读状态。"));
        $("plans").scrollTop = 0;
        $("approval").hidden = !plans.length;
        approval();
        const usage = taskModel?.usage();
        notify("已预览 " + plans.length + " / " + papers.length + " 篇，跳过已有或缺少依据的内容。尚未写入。" +
          (usage ? " " + plugin.usage.label(usage) : ""));
      } catch (e) { invalidate(); throw e; }
      finally { settings(); }
    });
  }
  function commit() {
    return task(async () => {
      const selected = plans.filter(p => p.included);
      if (selected.some(p => p.tags && !p.tags.length)) throw new Error("请为每篇勾选至少一个标签，或取消该篇。");
      notify("正在写入已确认的内容…");
      const count = await api.commit(selected);
      if (closed) return;
      for (const plan of selected) {
        const p = plan.p;
        if (plan.operation === "status") p.status = plan.tag.split("/")[1];
        if (["tags","status"].includes(plan.operation)) {
          api.refreshTags(p);
          dataset.encoded = false;
        }
      }
      if ($("op").value === "collection") {
        dataset.collections = Zotero.Collections.getByLibrary(dataset.libraryID, true)
          .filter(c => !c.deleted).map(c => ({ id: c.id, key: c.key, name: c.name }));
        categories();
      }
      invalidate();
      entries();
      settings();
      notify("已写入 " + count + " 篇文献。");
    }, true);
  }
  function categories() {
    $("category").replaceChildren();
    delete $("category").dataset.user;
    option("category", "", "新建分类…");
    for (const c of dataset.collections) option("category", c.id, c.name);
  }

  async function activate(next, signal) {
    notify("仅在本机读取。选择模型并确认发送后才会请求外部服务。");
    if (["graph", "similar"].includes(next) && dataset.papers.length) {
      try { await api.encode(dataset, signal, notify); }
      catch (error) { if (signal.aborted) throw error; notify("本机向量不可用，已切换到题名和标签匹配。", true); }
      if (dataset.encoded) notify("主题关联来自本机向量和题名关键词，仅供查找相近文献。");
    }
    lib.check(signal);
    mode = next;
    entries();
    render();
    if (focus && mode !== "manage") $("list").querySelector(".active")?.scrollIntoView({ block: "nearest" });
  }

  function change(next) {
    if (work || !dataset) return;
    if (mode === "manage" && plans.length && next !== mode) {
      notify("请先取消当前预览，或核对并确认写入。", true); return;
    }
    return task(signal => activate(next, signal));
  }

  function start(options) {
    if (work || plans?.length) { notify("请先完成或取消当前操作，再切换文献范围。", true); return; }
    clearTimeout(timer);
    context = options;
    dataset = null;
    plans = [];
    citations = null;
    page = 0;
    filtered = [];
    selection = new Set();
    $("filter").value = "";
    $("results").replaceChildren();
    $("list").replaceChildren();
    $("header").replaceChildren();
    $("scope-name").textContent = "";
    $("total").textContent = "";
    $("reading").hidden = false;
    $("editor").hidden = true;
    $("pager").hidden = true;
    return task(async signal => {
      notify("正在本机读取题录…");
      const loaded = await api.load(context, signal);
      lib.check(signal);
      dataset = loaded;
      $("scope-name").textContent = dataset.label;
      $("scope-name").title = dataset.label;
      categories();
      $("engine").replaceChildren();
      option("engine", "", "本机整理");
      for (const p of plugin.api.listProfiles()) option("engine", p.id, "AI · " + p.name + " · " + p.model);
      $("engine").value = "";
      $("op").value = "tags";
      window.zdsMenus?.sync();
      filtered = dataset.papers;
      focus = dataset.byID.get(options.anchorID) || dataset.byID.get(options.hits[0]?.itemID) || filtered[0];
      if (options.hits.length || ["current", "selection"].includes(options.scope)) {
        for (const p of filtered.filter(p => p.writable).slice(0, 50)) selection.add(p.itemID);
      }
      page = Math.max(0, Math.floor(filtered.indexOf(focus) / size));
      invalidate();
      try { await activate(options.mode, signal); }
      catch (e) {
        if (!signal.aborted || closed) throw e;
        mode = "timeline";
        entries();
        render();
        notify("已停止向量计算，仍可浏览时间线。");
      }
    });
  }

  for (const tab of tabs) $(tab).addEventListener("click", () => change(tab));
  for (const value of api.statuses) option("stage", value, value);
  for (const id of ["op","stage","engine","category","new-name"]) {
    $(id).addEventListener(id === "new-name" ? "input" : "change", () => {
      if (id === "category" || id === "new-name") $("category").dataset.user = "true";
      invalidate();
      settings();
    });
  }
  $("filter").addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (!work && dataset) filter(); }, 120);
  });
  $("select").addEventListener("click", () => {
    for (const p of subset()) if (p.writable && selection.size < 50) selection.add(p.itemID);
    invalidate(); settings(); entries();
  });
  $("none").addEventListener("click", () => { selection.clear(); invalidate(); settings(); entries(); });
  for (const key of ["prev","next"]) $(key).addEventListener("click", () => {
    page += key === "next" ? 1 : -1;
    entries();
    $("list").scrollTop = 0;
  });
  $("preview").addEventListener("click", preview);
  $("back").addEventListener("click", () => { invalidate(); settings(); notify("已取消预览，未修改文献库。"); });
  $("commit").addEventListener("click", commit);
  $("stop").addEventListener("click", () => work?.controller.abort());
  window.addEventListener("unload", () => {
    closed = true;
    if (!work?.saving) work?.controller.abort();
    clearTimeout(timer);
    lib.vectors.release();
  });
  window.__zdsExplore = start;
  start(api.initial);
  api.initial = null;
})();
