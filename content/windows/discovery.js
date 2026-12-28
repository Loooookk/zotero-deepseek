/* 课题检索、模型筛选和更改项目分开确认。每次打开只在当前文库中操作。 */
var ZDSDiscovery = (() => {
  const $ = key => document.getElementById("ds-" + key);
  const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  const labels = { all: "全部文献", match: "本机匹配", core: "核心相关", possible: "可能相关",
    review: "待核对", exclude: "不相关", local: "未精筛" };
  const order = ["core", "possible", "review", "local", "exclude"];
  const option = (value, name) => {
    const node = el("option", name);
    node.value = value;
    return node;
  };

  const dateIDs = ["added", "addedCount", "addedFrom", "addedTo"];
  function dateControls(prefix) {
    const field = id => document.getElementById(prefix + id);
    const mode = field("added").value;
    field("addedCount").parentNode.hidden = mode !== "last";
    field("addedFrom").parentNode.hidden = mode !== "custom";
    if (mode !== "last") field("addedCount").value = "";
    if (mode !== "custom") field("addedFrom").value = field("addedTo").value = "";
  }

  // 只对当前查看的分组操作。翻页、切换分组和精筛范围均不改变勾选集合。
  function selectGroup(selected, group, checked) {
    for (const { itemID } of group) {
      if (checked) selected.add(itemID);
      else selected.delete(itemID);
    }
  }

  function groupState(selected, group) {
    let any = false, all = group.length > 0;
    for (const { itemID } of group) {
      if (selected.has(itemID)) any = true;
      else all = false;
      if (any && !all) break;
    }
    return { checked: all, indeterminate: any && !all };
  }

  async function open({ plugin, config, origin, scope, title, filters, project,
      profileID, query, use, added }) {
    const modal = document.getElementById("discovery");
    if (modal.open) return;
    const lifetime = new AbortController();
    const api = plugin.discovery, lib = plugin.library, store = plugin.projects;
    const libraryID = origin.libraryID;
    const selected = new Set(), visiblePicks = new Map(), pageSize = 40;
    let rows = [], matches = [], group = [], page = 0, job, preview, screened = false;
    let membership = store.membership(null);
    const keys = new Map();
    const topic = () => $("query").value.trim();
    const otherFilters = Object.fromEntries(Object.entries(filters).filter(([key]) => !dateIDs.includes(key)));
    const activeFilters = () => ({ ...otherFilters, ...Object.fromEntries(dateIDs.map(id => [id, $(id).value.trim()])) });
    const range = () => $("scope").value === "library" ? { config: origin, scope: "library", filters: activeFilters() } :
      { config, scope, filters: activeFilters() };
    const status = (text, error = false) => {
      $("status").textContent = text;
      $("status").classList.toggle("error", error);
    };
    const listen = (target, event, fn) => {
      const node = typeof target === "string" ? $(target) : target;
      node.addEventListener(event, fn, { signal: lifetime.signal });
    };
    const targetRows = () => $("picked").checked ? rows.filter(row => selected.has(row.itemID)) :
      $("all").checked ? rows : matches;
    const sync = () => {
      let repeated = 0, paired = 0;
      for (const id of selected) {
        const key = keys.get(id);
        if (membership.all.has(key)) {
          repeated++;
          if (!membership.primary.has(key)) paired++;
        }
      }
      const fresh = selected.size - repeated;
      $("total").textContent = "已勾选 " + selected.size + " 篇" +
        (repeated ? " · 可新增 " + fresh + " 篇 · 已有 " + repeated + " 条" +
          (paired ? "（含 " + paired + " 个关联预印本）" : "") : "");
      $("name").hidden = $("project").value !== "new";
      $("use").disabled = $("picked").disabled = !!job || !selected.size;
      $("add").disabled = !!job || !fresh;
      $("add").textContent = job?.saving ? "正在加入…" : !selected.size ? "加入项目" :
        fresh ? "加入项目 · " + fresh + " 篇" : "已全部在项目中";
      if (!selected.size && $("picked").checked) $("match").checked = true;
      $("clear").disabled = !!job || !selected.size;
      $("select").disabled = !!job || !group.length;
      Object.assign($("select"), groupState(selected, group));
      $("select-text").textContent = "全选 " + group.length + " 篇";
      const size = $("picked").checked ? selected.size : $("all").checked ? rows.length : matches.length;
      $("screen").disabled = !!job || !size;
      $("screen").textContent = "预览精筛 " + size + " 篇";
      $("core").hidden = !screened;
      $("stop").hidden = !job;
      $("stop").disabled = !!job?.saving;
      $("actions").hidden = $("footer").hidden = !rows.length || !!preview;
      $("preview").hidden = !preview;
      $("rows").hidden = !!preview;
      for (const field of modal.querySelectorAll(".ds-form input,.ds-form textarea,.ds-form select,.ds-form button,#ds-scope")) {
        field.disabled = !!job || !!preview;
      }
      $("close").disabled = !!job?.saving;
    };
    const work = async (fn, saving = false) => {
      if (job || !modal.open) return;
      job = new AbortController();
      job.saving = saving;
      for (const field of modal.querySelectorAll("button,input,select,textarea")) field.disabled = true;
      sync();
      try { await fn(job.signal); }
      catch (error) {
        if (!lifetime.signal.aborted) status(job.signal.aborted || error.name === "AbortError" ?
          "已停止。尚未提交的批次不会发送。" : error.message || "操作失败，请重试。", true);
      } finally {
        job = null;
        if (!lifetime.signal.aborted) {
          for (const field of modal.querySelectorAll("button,input,select,textarea")) field.disabled = false;
          sync();
        }
      }
    };
    const dispose = () => { job?.abort(); lifetime.abort(); };
    listen(window, "unload", dispose);
    listen(modal, "cancel", e => { if (job?.saving) e.preventDefault(); });
    listen(modal, "close", dispose);
    listen("close", "click", () => { if (!job?.saving) { job?.abort(); modal.close(); } });
    listen("stop", "click", () => { if (!job?.saving) job?.abort(); });

    function reset() {
      rows = matches = group = [];
      screened = false;
      preview = null;
      selected.clear();
      keys.clear();
      visiblePicks.clear();
      $("match").checked = true;
      $("rows").replaceChildren();
      const hint = el("div", null, "ds-empty");
      hint.append(el("h3", "从一个大致的方向开始"),
        el("p", "本机先在筛选范围内查找相关标题、摘要和标签，不受问答篇数上限限制。"),
        el("p", "再按需请 AI 判断相关性。核对理由后，勾选文献加入项目，或直接用于问答。"));
      $("rows").append(hint);
      status("");
      sync();
    }

    function renderGroup() {
      const level = $("level").value;
      group = level === "all" ? rows : level === "match" ? matches : rows.filter(r => r.level === level);
      page = 0;
      renderPage();
    }
    function renderList() {
      matches = rows.filter(r => r.score > 0);
      const noNew = !screened && !matches.length && $("skip").checked;
      const counts = { all: rows.length, match: matches.length };
      for (const row of rows) counts[row.level] = (counts[row.level] || 0) + 1;
      $("level").replaceChildren(...["all", "match", ...(screened ? order : [])]
        .filter(key => counts[key] || (key === "match" && noNew)).map(key => option(key, labels[key] + " · " + counts[key])));
      $("level").value = noNew || (!screened && matches.length) ? "match" : "all";
      renderGroup();
    }
    function renderPage() {
      const list = $("rows"), frag = document.createDocumentFragment();
      visiblePicks.clear();
      if (!group.length && rows.length && $("level").value === "match") {
        const hint = el("div", null, "ds-empty");
        const showAll = el("button", "查看筛选后全部 " + rows.length + " 篇");
        showAll.onclick = () => { $("level").value = "all"; renderGroup(); };
        hint.append(el("h3", "没有新的匹配文献"),
          el("p", "项目已有文献和已关联正式版的预印本均已跳过。取消勾选「跳过项目已有文献」后重新查找，可查看已有版本。"),
          showAll);
        frag.append(hint);
      }
      if (group.length > pageSize) {
        const pager = el("div", null, "ds-line ds-pages");
        const turn = (delta, text) => {
          const btn = el("button", text);
          btn.onclick = () => { page += delta; renderPage(); };
          return btn;
        };
        if (page > 0) pager.append(turn(-1, "上一页"));
        pager.append(el("span", (page + 1) + " / " + Math.ceil(group.length / pageSize)));
        if ((page + 1) * pageSize < group.length) pager.append(turn(1, "下一页"));
        frag.append(pager);
      }
      for (const row of group.slice(page * pageSize, (page + 1) * pageSize)) {
        const line = el("article", null, "ds-row");
        line.dataset.level = row.level;
        const pick = el("input"), body = el("div");
        pick.type = "checkbox";
        pick.checked = selected.has(row.itemID);
        visiblePicks.set(row.itemID, pick);
        pick.setAttribute("aria-label", "勾选 " + row.title);
        pick.onchange = () => {
          if (pick.checked) selected.add(row.itemID);
          else selected.delete(row.itemID);
          if (selected.size) $("picked").checked = true;
          sync();
        };
        const link = el("button", row.title, "ds-paper");
        link.title = "在 Zotero 中定位文献";
        link.onclick = () => lib.openItem(row).catch(e => status(e.message, true));
        const addedTime = lib.addedTime(row.dateAdded);
        const displayDate = $("added").value && Number.isFinite(addedTime) ?
          new Date(addedTime).toLocaleDateString("zh-CN") + " 导入" : "";
        const info = [row.date, row.creators, row.publicationTitle, displayDate,
          row.pdfIDs.length ? "PDF" : "", !row.abstract?.trim() ? "无摘要" : ""].filter(Boolean);
        body.append(link, el("p", info.join(" · "), "ds-meta"), el("p", row.reason, "ds-reason"));
        if (membership.all.has(row.key)) {
          body.append(el("p", membership.primary.has(row.key) ? "已在项目中" :
            "已在项目中 · 预印本与正式版合并计为一篇", "ds-membership"));
        }
        if (row.abstract?.trim()) {
          const details = el("details");
          details.append(el("summary", "查看摘要"), el("p", row.abstract));
          body.append(details);
        }
        const badge = row.level === "local" && !screened ? (row.score > 0 ? "本机匹配" : "未匹配") : labels[row.level];
        line.append(pick, body, el("span", badge, "ds-badge"));
        frag.append(line);
      }
      list.replaceChildren(frag);
      list.scrollTop = 0;
      sync();
    }

    const getTask = () => plugin.task("discovery", profileID);
    const destination = task => task.modelLabel + " · " + new URL(task.profile.baseUrl).host;
    let expansionTask;
    try { expansionTask = getTask(); } catch { /* 仍然可以离线查找 */ }
    $("service").textContent = expansionTask ?
      "扩展仅发送课题至 " + destination(expansionTask) + "。精筛前可预览和确认。" :
      "本机查找无需密钥。若要扩展或精筛，请先在设置中配置模型。";
    $("query").value = query;
    $("terms").value = "";
    $("scope").options[0].textContent = "当前范围 · " + title;
    $("scope").options[0].hidden = scope === "library";
    $("scope").options[1].textContent = origin.scopes.find(s => s.id === "library")?.label || "整个文献库";
    $("scope").value = project || scope === "library" ? "library" : "current";
    const label = ZDSWorkspace.filters(otherFilters).join(" · ");
    $("filters").textContent = label ? "已筛选 · " + label : "无其他筛选条件";
    $("filters").title = $("filters").textContent;
    $("project").replaceChildren(option("new", "新建项目"));
    $("name").value = "";
    for (const id of dateIDs) {
      $(id).value = filters[id] || "";
      listen(id, id === "added" ? "change" : "input", () => {
        dateControls("ds-");
        reset();
      });
    }
    dateControls("ds-");
    window.zdsMenus?.sync();
    function preferences() {
      const id = $("project").value;
      const existing = id !== "new";
      const same = $("scope").value === "current" && config.projectID === id;
      $("skip-label").hidden = !existing || same;
      $("skip").checked = existing && !same;
      $("seed-label").hidden = !existing;
      $("seed").checked = existing;
      $("add").title = existing ? "加入「" + $("project").selectedOptions[0].textContent + "」" : "新建项目并加入";
    }
    preferences();
    listen("scope", "change", () => { preferences(); reset(); });
    listen("skip", "change", reset);
    listen("seed", "change", reset);
    listen("query", "input", () => { $("terms").value = ""; reset(); });
    listen("terms", "input", reset);
    listen("expand", "click", () => work(async signal => {
      if (!expansionTask) throw new Error("请先配置模型，再重新打开 AI 选文。");
      status("正在扩展中英文检索词…");
      const terms = await api.expand({ query: topic(), task: expansionTask, signal });
      if (signal.aborted) return;
      $("terms").value = terms.join("，");
      reset();
      status("已生成 " + terms.length + " 个检索词。可修改后点击「本机找文献」。");
    }));
    listen("rank", "click", () => work(async signal => {
      if (!topic()) throw new Error("请先描述研究方向。");
      const params = range();
      status("正在本机读取题录…");
      const target = $("project").value;
      const existing = target !== "new" ? await store.load(libraryID, target) : null;
      membership = store.membership(existing);
      const catalog = await lib.papers(params.config, params.scope, signal);
      const filtered = lib.filter(catalog, params.filters);
      // 先确定本次导入的范围，再排除已加入项目的条目，避免从更早批次补足 N 篇。
      const skip = $("skip").checked;
      const papers = skip ? filtered.filter(p => !membership.all.has(p.key)) : filtered;
      const skipped = filtered.length - papers.length;
      const paired = skip ? filtered.filter(p => membership.all.has(p.key) && !membership.primary.has(p.key)).length : 0;
      const summary = "筛选后 " + filtered.length + " 篇" + (skipped ? " · 跳过项目已有 " + skipped + " 条" +
        (paired ? "（含 " + paired + " 个关联预印本）" : "") : "");
      let seeds = [];
      if (existing?.selection.length && $("seed").checked) {
        seeds = params.scope === "library" ? catalog.filter(p => membership.primary.has(p.key)) :
          await lib.papers(lib.rangeConfig(origin, { scope: "selection", selection: existing.selection,
            label: existing.title }), "selection", signal);
      }
      const terms = $("terms").value.split(/[,，、;；\n]+/).map(t => t.trim()).filter(Boolean);
      if (terms.length > 16 || terms.some(t => t.length > 64)) throw new Error("最多使用 16 个扩展词，每个不超过 64 字。");
      const results = await api.rank({ query: topic(), papers, terms, seeds, signal,
        onProgress: (done, total) => status("正在本机检索 " + done + " / " + total + " 篇…") });
      if (signal.aborted) return;
      reset();
      if (!results.length) {
        if (skipped) {
          const hint = el("div", null, "ds-empty");
          hint.append(el("h3", "已全部在项目中"), el("p", "想查看原有文献，请取消勾选「跳过项目已有文献」后重新查找。"));
          $("rows").replaceChildren(hint);
        }
        return status(skipped ? summary + "。没有可新增的文献。" : "筛选后没有文献。请调整范围或筛选条件。");
      }
      rows = results;
      for (const r of rows) keys.set(r.itemID, r.key);
      renderList();
      if (!matches.length && !skip) $("all").checked = true;
      if ($("project").value === "new" && !$("name").value) $("name").value = topic().slice(0, 80);
      status(summary + " · 本机匹配 " + matches.length + " 篇。" +
        (matches.length ? "可以直接勾选，或预览 AI 精筛。" : skip ? "可更换课题或扩展检索词。" :
          "已列出全部文献，可扩展检索词或预览精筛。"));
    }));
    listen("level", "change", renderGroup);
    for (const id of ["all", "match", "picked"]) listen(id, "change", sync);
    function refreshPicks() {
      // 只刷新复选框，保留当前页、滚动位置和已展开的摘要。
      for (const [id, box] of visiblePicks) box.checked = selected.has(id);
      $(selected.size ? "picked" : "match").checked = true;
      sync();
    }
    listen("select", "change", () => {
      selectGroup(selected, group, $("select").checked);
      refreshPicks();
    });
    for (const id of ["core", "clear"]) listen(id, "click", () => {
      selected.clear();
      if (id === "core") selectGroup(selected, rows.filter(row => row.level === "core"), true);
      refreshPicks();
    });
    listen("screen", "click", () => {
      try {
        const batch = targetRows(), task = getTask();
        const info = api.preview({ query: topic(), rows: batch });
        const price = task.profile.pricing;
        const inputCost = Number.isFinite(price?.input) ?
          "，输入约 " + (price.currency || "CNY") + " " + (price.input * info.inputTokens / 1e6).toFixed(4) : "";
        $("amount").textContent = batch.length + " 篇 · " + info.requests + " 次请求 · 预计输入 " +
          info.inputTokens.toLocaleString() + " Token" + inputCost + "。输出另计，可能产生费用。";
        $("notice").textContent = "发送至 " + destination(task) +
          "。仅发送课题、临时编号、标题、作者、年份、期刊和摘要节选，最多 1,200 字。无摘要 " +
          info.missing + " 篇，摘要截短 " + info.truncated + " 篇。不会发送 PDF、笔记、标签或对话历史。";
        $("list").replaceChildren(...batch.slice(0, 100).map(row => el("li", row.title)));
        if (batch.length > 100) $("list").append(el("li", "另有 " + (batch.length - 100) + " 篇，可返回列表核对。"));
        $("list").parentNode.open = false;
        $("confirm").textContent = "确认精筛 " + batch.length + " 篇";
        preview = { task, rows: batch, query: topic(), ...range() };
        sync();
      } catch (e) { status(e.message, true); }
    });
    listen("back", "click", () => { preview = null; sync(); });
    listen("confirm", "click", () => work(async signal => {
      if (!preview) return;
      const current = preview;
      preview = null;
      sync();
      status("正在精筛 " + current.rows.length + " 篇…");
      const result = await api.screen({ ...current, signal,
        onProgress: (done, total) => status("已精筛 " + done + " / " + total + " 篇") });
      if (signal.aborted) return;
      const byID = new Map(result.map(r => [r.itemID, r]));
      rows = rows.map(r => byID.get(r.itemID) || r).sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level));
      screened = true;
      renderList();
      status(order.map(k => [k, rows.filter(r => r.level === k).length]).filter(([, n]) => n)
        .map(([k, n]) => labels[k] + " " + n).join(" · ") + "。请核对理由后勾选。");
    }));
    listen("project", "change", () => {
      preferences();
      if (rows.length) {
        // 从已核对的候选切换保存目标，保留现有选择，不悄悄换掉候选。
        $("skip").checked = $("seed").checked = false;
        const id = $("project").value;
        return work(async signal => {
          const target = id !== "new" ? await store.load(libraryID, id) : null;
          if (signal.aborted) return;
          membership = store.membership(target);
          renderPage();
          status("保存目标已切换，已保留勾选并核对项目已有版本。按新项目筛选请重新查找。");
        });
      } else if (!topic() && $("project").value !== "new") {
        $("query").value = $("project").selectedOptions[0].textContent;
      }
      sync();
    });

    async function selection(signal, forChat) {
      const items = rows.filter(row => selected.has(row.itemID));
      const params = range();
      await lib.validPapers(params.config, params.scope, items, signal, params.filters);
      // 单个 PDF 或已有自选范围可能只授权部分附件。临时问答沿用原选择。
      if (forChat && ["current", "selection"].includes(params.scope)) {
        const ids = new Set(items.flatMap(r => [r.itemID, ...r.pdfIDs]));
        return params.config.selection.filter(ref => ids.has(ref.id));
      }
      return items.map(row => ({ id: row.itemID, key: row.key }));
    }
    listen("use", "click", () => work(async signal => {
      const items = await selection(signal, true);
      if (signal.aborted) return;
      use(items, activeFilters());
      modal.close();
    }));
    listen("add", "click", () => work(async signal => {
      const items = await selection(signal, false);
      const id = $("project").value;
      if (signal.aborted) return;
      const result = await store.addPapers(libraryID, id === "new" ? { title: $("name").value } : { id }, items);
      if (!result.added) {
        membership = store.membership(result.project);
        renderPage();
        return status(ZDSProjectsView.additionMessage(result));
      }
      modal.close();
      await added(result);
    }, true));

    reset();
    modal.showModal();
    await work(async signal => {
      const list = await store.list(libraryID);
      if (signal.aborted) return;
      for (const entry of list) $("project").append(option(entry.id, entry.title));
      const target = project?.id || config.projectID;
      if (target && list.some(entry => entry.id === target)) $("project").value = target;
      preferences();
    });
    if (modal.open) $("query").focus();
  }

  return { open, dateControls, selectGroup, groupState };
})();
