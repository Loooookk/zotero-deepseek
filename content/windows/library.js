/* 按范围自动保存和恢复已完成的问答，原文与引用始终绑定到对应一轮的检索结果。 */
var { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");

(function () {
  const plugin = Zotero.DeepSeek;
  const lib = plugin.library;
  const $ = id => document.getElementById(id);
  const input = $("input"), model = $("model"), scroll = $("scroll");
  const narrow = window.matchMedia("(max-width: 820px)");
  const sessions = new Map();
  let config, scope, session, current, confirming, destroyed = false;
  let follow = true;

  function node(tag, cls, value) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (value != null) el.textContent = value;
    return el;
  }

  function action(label, cls, handler) {
    const button = node("button", cls, label);
    button.addEventListener("click", async () => {
      try { await handler(); }
      catch (error) { notice(error.message || String(error), true); }
    });
    return button;
  }

  const planUse = node("div", "plan-use", "使用 ChatGPT 套餐");
  planUse.hidden = true;
  planUse.append(action("管理用量 ↗", "", () => Zotero.launchURL(lib.answerContext.usageURL)));
  input.before(planUse);

  function notice(message = "", error = false) {
    if (destroyed) return;
    $("status").textContent = message;
    $("status").classList.toggle("error", error);
  }

  const tools = lib.tools;
  const panel = $("panel"), body = $("panel-body");
  const fieldIDs = lib.filterFields;
  for (const [key, label] of Object.entries(ZDSWorkspace.itemTypes)) {
    const option = node("option", "", label);
    option.value = key;
    $("itemType").append(option);
  }
  const filters = () => Object.fromEntries(fieldIDs.map(id => [id, $(id).value.trim()]));
  // 项目默认全选，沿用本机全量检索。普通文库的固定上限单独保留。
  const projectScope = () => !!config?.projectID && activeValue?.startsWith("project:");
  const projectQA = () => projectScope() && $("limit").value === "project";
  const limit = () => projectQA() ? 0 : ZDSWorkspace.limit($("limit").value, $("custom-limit").value);
  const fullRange = () => limit() === 0;
  const researchMode = () => fullRange() || limit() > 50;
  const signatureOf = () => JSON.stringify([filters(), projectQA() ? "project" : limit()]);
  let tally, tallyTimer, tallyController;

  function countScope() {
    clearTimeout(tallyTimer);
    tallyController?.abort();
    tally = null;
    if (!config) return;
    filterLabel();
    if (!fullRange() && $("filters").hidden && !ZDSWorkspace.filters(filters()).length) return;
    const output = $("filter-tally");
    output.textContent = "正在统计…";
    output.classList.remove("error");
    const { signal } = tallyController = new AbortController();
    const target = config, range = scope, active = filters();
    tallyTimer = setTimeout(async () => {
      try {
        const papers = await lib.papers(target, range, signal);
        if (!destroyed && !signal.aborted) {
          tally = lib.filter(papers, active).length;
          filterLabel();
          output.textContent = "筛选后 " + tally + " / " + papers.length + " 篇";
          describeObject();
        }
      } catch (e) {
        if (!destroyed && !signal.aborted) {
          tally = e.message;
          filterLabel();
          output.textContent = tally;
          output.classList.add("error");
          describeObject();
        }
      }
    }, 280);
  }

  function setLimit(save) {
    const custom = $("limit").value === "custom";
    $("custom-count").hidden = !custom;
    const count = limit();
    $("limit").dataset.bulk = String(researchMode());
    $("custom-limit").setAttribute("aria-invalid", String(count == null));
    if (save && count != null && !projectScope()) {
      plugin.api.setPref("libraryLimit", count);
      plugin.api.setPref("libraryCustomMode", custom);
      if (custom) plugin.api.setPref("libraryCustomLimit", count);
    }
    if (save) {
      session.locks.clear();
      updateFilters();
    }
  }

  function restoreLimit() {
    $("project-limit").hidden = !projectScope();
    const saved = ZDSWorkspace.limit(String(plugin.api.getPref("libraryLimit", 12))) ?? 12;
    const custom = saved > 0 && (plugin.api.getPref("libraryCustomMode", false) ||
      !Array.from($("limit").options).some(o => o.value === String(saved)));
    $("limit").value = projectScope() ? "project" : custom ? "custom" : String(saved);
    $("custom-limit").value = custom ? String(saved) : String(plugin.api.getPref("libraryCustomLimit", ""));
    setLimit(false);
  }
  function initLimit() {
    restoreLimit();
    $("limit").addEventListener("change", () => {
      setLimit(true);
      if ($("limit").value === "custom") {
        $("custom-limit").focus();
        $("custom-limit").select();
      }
    });
    $("custom-limit").addEventListener("input", () => setLimit(true));
    $("custom-limit").addEventListener("keydown", event => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        if (limit() != null) { closeFilters(); input.focus(); }
      }
    });
  }

  const choices = () => session.preview?.result?.hits || [];
  const picked = () => choices().filter(hit => !session.excluded?.has(hit.itemID));
  const lastQuestion = () => input.value.trim() || session.turns.at(-1)?.question || "";
  let panelAction, operation, historyGeneration = 0;
  function bind(id, handler) {
    $(id).addEventListener("click", async () => {
      try { await handler(); }
      catch (e) { notice(e.message || String(e), true); }
    });
  }

  function openPanel(title, ok, handler) {
    if (panel.open) panel.close();
    $("panel-title").textContent = title;
    $("panel-ok").textContent = ok;
    $("panel-cancel").textContent = "取消";
    $("panel-status").textContent = "";
    body.replaceChildren();
    panelAction = handler;
    panel.showModal();
  }
  function field(text, type, options = []) {
    const label = node("label", "", text), el = node(type);
    for (const [value, name] of options) {
      const opt = node("option", "", name);
      opt.value = value;
      el.append(opt);
    }
    label.append(el);
    body.append(label);
    return el;
  }
  function checkBox(text, value) {
    const label = node("label", "check"), el = node("input");
    el.type = "checkbox";
    el.checked = value;
    label.append(el, text);
    body.append(label);
    return el;
  }
  function dismiss() {
    if (operation) operation.abort();
    else panel.close();
  }
  panel.addEventListener("cancel", e => { e.preventDefault(); dismiss(); });
  bind("btn-dismiss", dismiss);
  bind("panel-cancel", dismiss);
  bind("panel-ok", async () => {
    if (operation) return;
    const controller = operation = new AbortController();
    $("panel-status").textContent = "";
    $("panel-ok").disabled = true;
    $("panel-cancel").textContent = "停止";
    for (const el of body.querySelectorAll("input, select")) el.disabled = true;
    try {
      const stay = await panelAction(controller.signal);
      if (!destroyed && !stay) panel.close();
    } catch (e) {
      if (!destroyed) $("panel-status").textContent = controller.signal.aborted ? "已停止。" : e.message;
    } finally {
      operation = null;
      if (!destroyed) {
        $("panel-ok").disabled = false;
        $("panel-cancel").textContent = "取消";
        for (const el of body.querySelectorAll("input, select")) el.disabled = false;
      }
    }
  });

  bind("btn-coverage", () => {
    const library = Zotero.Libraries.get(config.libraryID);
    let examined = false;
    openPanel("索引管理", "检查覆盖率", async signal => {
      if (examined) {
        tools.setAuto(config.libraryID, auto.checked);
        notice(auto.checked ? "已启用此文库的本地自动更新。" : "已关闭此文库的自动更新。");
        return;
      }
      area.textContent = "正在检查索引…";
      const info = await tools.coverage(config, scope, signal, text => { area.textContent = text; });
      lib.check(signal);
      area.textContent = [info.papers + " 篇文献 · " + info.pdf + " 份 PDF（本地缺失 " + info.absent + " 份）",
        "有效文本索引 " + info.indexed + " 份" + (info.pdf ? " · 覆盖率 " + Math.round(info.indexed * 100 / info.pdf) + "%" : ""),
        "PDF 向量缓存 " + info.vectors + " 份 · 题录向量缓存 " + info.meta + " 份",
        "此文库全部索引文件占用 " + (info.bytes / 1048576).toFixed(2) + " MB"].join("\n");
      examined = true;
      $("panel-ok").textContent = "保存设置";
      return true;
    });
    const area = node("p", "summary-block", $("scope").title + "\n检查只统计本地文件，不提取新正文。");
    body.append(area);
    const auto = checkBox("自动更新「" + library.name + "」新增和修改的条目", tools.auto(config.libraryID));
    body.append(node("p", "", "点击「检查覆盖率」后可保存设置。自动更新使用内置本机模型，按整个文库生效。已有条目可通过「研究工具 → 更新索引」补齐。"));
  });

  function filterLabel() {
    const btn = $("btn-filter");
    const names = ZDSWorkspace.filters(filters());
    const amount = Number.isInteger(tally) ? " · " + tally + " 篇" : typeof tally === "string" ? " · 请检查" : "";
    const caption = names.length ? "筛选 " + names.length + amount : "筛选";
    btn.querySelector("span").textContent = caption;
    btn.classList.toggle("active", !!names.length);
    btn.setAttribute("aria-label", caption);
    btn.title = names.length ? [caption, ...names].join("\n") : "设置筛选条件和问答篇数上限";
    if (!$("filters").hidden) positionFilters();
    return names.length;
  }
  function updateFilters() {
    if (session) locationState?.set(historyPlace() + "/filters", filters());
    const active = filterLabel();
    const signature = signatureOf();
    if (signature !== session.filterKey) {
      session.filterKey = signature;
      countScope();
      // 重置全部筛选会扩大范围，已核对的锁定来源仍然有效。
      if (active) session.locks.clear();
      if (session.preview) {
        sources(null);
        notice("筛选条件已变化。下一次提问将重新检索，历史回答保留。");
      }
    } else if (session.preview?.mode === "search" && !session.manual) session.preview.stale = true;
    controls();
  }
  function positionFilters() {
    const panel = $("filters");
    if (panel.hidden) return;
    const anchor = $("btn-filter").getBoundingClientRect();
    panel.style.top = anchor.bottom + 7 + "px";
    panel.style.maxHeight = Math.max(140, innerHeight - anchor.bottom - 18) + "px";
    panel.style.left = Math.max(10, Math.min(innerWidth - panel.offsetWidth - 10,
      anchor.right - panel.offsetWidth * 0.75)) + "px";
  }
  function closeFilters(focus = false) {
    if ($("filters").hidden) return;
    $("filters").hidden = true;
    $("btn-filter").setAttribute("aria-expanded", "false");
    if (focus) $("btn-filter").focus();
  }
  bind("btn-filter", () => {
    if (!$("filters").hidden) return closeFilters(true);
    $("filters").hidden = false;
    $("btn-filter").setAttribute("aria-expanded", "true");
    $("filter-fields").scrollTop = 0;
    positionFilters();
    (window.zdsMenus?.triggers.get($("limit")) || $("limit")).focus();
    countScope();
  });
  bind("filter-close", () => closeFilters(true));
  bind("filter-done", () => closeFilters(true));
  window.addEventListener("resize", positionFilters);
  document.addEventListener("pointerdown", e => {
    if (!e.target.closest?.("#filters,#btn-filter")) closeFilters();
  }, true);
  $("filters").addEventListener("keydown", e => {
    if (e.key !== "Enter" || e.isComposing || e.target.localName !== "input") return;
    e.preventDefault();
    if (limit() != null) closeFilters(true);
  });
  bind("btn-reset", () => {
    for (const id of fieldIDs) $(id).value = "";
    window.zdsMenus?.sync();
    ZDSDiscovery.dateControls("");
    updateFilters();
  });
  $("added").addEventListener("change", () => ZDSDiscovery.dateControls(""));
  for (const id of fieldIDs) $(id).addEventListener($(id).localName === "select" ? "change" : "input", updateFilters);
  initLimit();
  window.zdsMenus?.sync();
  $("method").addEventListener("change", updateFilters);
  $("long-context").addEventListener("change", privacy);

  function syncPicks() {
    $("pick").hidden = !choices().length && !session.locks.size;
    const selected = picked().length, fixed = session.locks.size;
    $("pick-all").textContent = choices().length > 50 ? "跨页全选" : "全选";
    $("pick-unlock").hidden = !fixed;
    $("pick-count").textContent = "已选 " + selected + " 篇" + (fixed ? " · 锁定 " + fixed : "");
    for (const card of $("sources").children) {
      const id = Number(card.dataset.item);
      card.classList.toggle("excluded", session.excluded.has(id));
      card.querySelector("input").checked = !session.excluded.has(id);
      const lock = card.querySelector(".lock");
      lock.setAttribute("aria-pressed", String(session.locks.has(id)));
      lock.textContent = session.locks.has(id) ? "已锁定" : "锁定";
    }
    controls();
  }
  function pickLine(card, hit) {
    card.dataset.item = hit.itemID;
    const line = node("div", "pick-line"), label = node("label"), box = node("input");
    box.type = "checkbox";
    box.setAttribute("aria-label", "选中文献 " + hit.number);
    box.addEventListener("change", () => {
      session.manual = true;
      if (box.checked) session.excluded.delete(hit.itemID);
      else { session.excluded.add(hit.itemID); session.locks.delete(hit.itemID); }
      syncPicks();
    });
    label.append(box, "用于提问");
    const lock = action("锁定", "lock", () => {
      if (session.locks.has(hit.itemID)) session.locks.delete(hit.itemID);
      else {
        session.locks.set(hit.itemID, hit);
        session.excluded.delete(hit.itemID);
      }
      syncPicks();
    });
    lock.title = "保留在此对话的下一次检索中。可单独取消勾选。";
    lock.hidden = fullRange();
    line.append(label, action("相似文献", "similar", () => plugin.explore.open({
      config, scope, mode: "similar", anchorID: hit.itemID, profileID: model.value,
    })), lock);
    card.append(line);
  }
  bind("pick-all", () => { session.manual = true; session.excluded.clear(); syncPicks(); });
  bind("pick-none", () => {
    session.manual = true;
    session.excluded = new Set(choices().map(h => h.itemID));
    session.locks.clear();
    syncPicks();
  });
  bind("pick-unlock", () => { session.locks.clear(); syncPicks(); });

  const noEnhancedMatch = text => {
    const preview = session.preview;
    return preview?.result?.enhanced && !choices().length && preview.mode === "search" &&
      !preview.stale && preview.query === text.trim();
  };

  function supplementPanel(hit) {
    const before = session.preview;
    const original = before.result;
    const query = lastQuestion() || before.query || original.searchQuery || "";
    openPanel("补检文献 " + hit.number + " 的原文", "仅在本机补检", async signal => {
      const more = await lib.supplement({ hit, query: term.value, config, scope, filters: filters(), signal });
      lib.check(signal);
      if (destroyed || before !== session.preview) return;
      const added = more.passages.length - hit.passages.length;
      if (!added) {
        $("panel-status").textContent = "没有找到可追加的原文。请换用具体参数、英文关键词或检查附件。";
        return true;
      }
      const excluded = new Set(session.excluded);
      const result = { ...original, hits: original.hits.map(item => item === hit ? more : item) };
      sources({ result, mode: "search", query, citations: before.citations, cited: before.cited }, true, true, sourcesPage);
      session.excluded = excluded;
      session.manual = true;
      if (session.locks.has(hit.itemID)) session.locks.set(hit.itemID, more);
      syncPicks();
      const card = $("sources").querySelector('[data-item="' + hit.itemID + '"]');
      const details = card?.querySelector("details");
      if (details) details.open = true;
      card?.scrollIntoView({ block: "nearest" });
      notice("文献 " + hit.number + " 已追加 " + added + " 段，原编号不变。核对后可再提问，旧回答保持原样。");
    });
    body.append(node("p", "summary-block", hit.title));
    const term = field("要补查的研究条件、术语或问题", "input");
    term.value = query.slice(0, 600);
    term.maxLength = 600;
    body.append(node("p", "", "仅查这篇文献在当前范围内的 PDF，含允许的补充附件。优先查找方法、图注及相邻片段，每篇最多保留 12 段。"));
    term.select();
  }

  function selection(question) {
    if (noEnhancedMatch(question)) throw new Error("本次增强检索没有匹配项，请先调整阈值或点击「仅本地检索」。");
    const preview = session.preview;
    if (!usesSelection(question)) return null;
    const hits = picked();
    if (!hits.length) throw new Error("尚未选择文献，请先勾选来源。");
    return { ...preview.result, hits, checked: undefined, manual: !!session.manual };
  }

  async function launch(mode) {
    const question = lastQuestion() || config.projectTitle || "";
    if (mode === "vision") return plugin.vision.open(Zotero.getMainWindow(), null, config.libraryID);
    const discover = mode === "graph" || mode === "manage";
    if (!discover && researchMode()) return run("study", false, mode);
    if (!discover && !choices().length) {
      if (!input.value.trim()) return setHint(mode);
      if (noEnhancedMatch(input.value)) return notice("没有候选达到阈值，请先调整阈值或点击「仅本地检索」。", true);
      await run("search");
      if (!choices().length || destroyed) return;
      notice("请核对并勾选候选文献，再点一次对应研究工具。");
      return;
    }
    const hits = picked();
    if (!hits.length && choices().length) throw new Error("请先勾选要使用的文献。");
    const params = { mode, config, scope, filters: filters(), question, hits, profileID: model.value };
    await historyTask(async () => {
      if (hits.length) await lib.validate(config, scope, hits, undefined, filters());
      if (destroyed) return;
      if (discover) plugin.explore.open(params);
      else plugin.research.open(params);
    });
  }

  function setHint(mode) {
    input.focus();
    notice(mode === "verify" ? "请先粘贴待核查的论断，点击「仅本地检索」，勾选文献后再点「引文核查」。" :
      "先在输入框填写研究主题并检索，勾选来源后再启动研究。");
  }
  for (const mode of ["matrix", "review", "verify", "graph", "manage", "vision"]) bind("btn-" + mode, () => launch(mode));

  for (const id of ["btn-research-history", "history-research"]) {
    bind(id, () => plugin.research.openHistory(config.libraryID));
  }
  bind("history-vision", () => plugin.vision.openHistory(config.libraryID));

  function enhancePanel() {
    if (fullRange()) return notice("筛选后全部会逐篇保留文献。要按相关性阈值排除文献，请先选择固定或自定义篇数。", true);
    if (limit() == null) return notice("请先输入有效的篇数上限。", true);
    let plan;
    const query = lastQuestion();
    if (!query) throw new Error("请先在输入框中填写要检索的问题。");
    const services = plugin.api.listProfiles().filter(p => plugin.api.profileInfo(p.id).provider !== "chatgpt");
    if (!services.length) return notice("ChatGPT 套餐不提供向量和精排接口。请添加支持这些接口的 API 配置，或使用本地检索。", true);
    openPanel("增强检索", "预览请求", async signal => {
      if (!plan) {
        const [methodName, target] = method.value.split("-");
        if (target === "scope" && session.locks.size) throw new Error("全范围向量检索会重新排序，请先解除锁定或改用所选来源。");
        const next = await tools.plan({ config, scope, filters: filters(), query, limit: limit(), hits: picked(),
          method: methodName, profileID: profile.value, model: code.value, target, signal,
          threshold: threshold.valueAsNumber, rebuild: rebuild.checked });
        lib.check(signal);
        plan = next;
        body.replaceChildren();
        const embed = plan.method === "embeddings";
        const outgoing = embed ? plan.pending.map(entry => entry.text) : [plan.query, ...plan.texts];
        const chars = outgoing.reduce((n, s) => n + s.length, 0) + (embed ? 0 : Math.max(0, plan.requests - 1) * plan.query.length);
        body.append(node("p", "summary-block", "服务地址  " + plan.expectedBase + "/" + plan.method +
          "\n模型  " + plan.model + "\n候选 " + plan.texts.length + " 篇 · " + (embed ? "余弦相似度" : "精排分数") +
          " ≥ " + plan.threshold + (embed ? "\n文献向量复用 " + plan.cacheReused + " 篇 · 需计算 " +
            (plan.texts.length - plan.cacheReused) + " 篇 · 问题向量" + (plan.queryCached ? "复用" : "需计算") : "") +
          "\n预计 " + plan.requests + " 次请求 · 发送 " + chars.toLocaleString() + " 字符"));
        if (outgoing.length) {
          const what = [];
          if (!plan.queryCached) what.push(!embed && plan.requests > 1 ? "每批相同的问题" : "问题");
          if (!embed || plan.cacheReused < plan.texts.length) {
            what.push(plan.all ? "需计算的标题和摘要节选" : "所选文献中需计算的标题、摘要节选和候选原文片段");
          }
          body.append(node("p", "", "将发送" + what.join("及") + "。请求可能产生费用，不会改变默认的离线检索。"));
          const details = node("details");
          details.append(node("summary", "", "展开查看发送内容"), node("p", "compact", outgoing.join("\n\n")));
          body.append(details);
        } else body.append(node("p", "", "全部命中本机缓存，本次检索无需发送数据。"));
        if (embed) body.append(node("p", "", "文献与最近一个问题的向量缓存在本机，可通过「清除索引」删除。"));
        $("panel-ok").textContent = outgoing.length ? "确认发送并检索" : "使用本机缓存检索";
        return true;
      }
      const area = node("p", "summary-block", plan.requests ? "等待模型返回…" : "读取本机缓存…");
      body.prepend(area);
      let result;
      try {
        result = await tools.enhance(plan, signal, state => {
          area.textContent = typeof state === "string" ? state : "本地查找片段 " + state.done + " / " + state.total;
        });
      } finally { area.remove(); }
      lib.check(signal);
      if (destroyed) return;
      const prior = session.preview?.result;
      const chosen = plan.all ? result : { mode: prior.mode, stats: prior.stats, ...result };
      sources({ result: chosen, mode: "search", query }, true);
      notice((result.hits.length ? "增强检索完成。请核对来源后再提问。" : "没有候选达到相关性阈值。请调整阈值或重新检索。") +
        (result.cacheFailed ? "有 " + result.cacheFailed + " 条向量未能缓存。" : ""));
    });
    // 释放预览期间暂存的题录和向量，避免常驻窗口长期占用内存。
    panel.addEventListener("close", () => {
      plan = null;
      if (!panel.open) body.replaceChildren();
    }, { once: true });
    body.append(node("p", "", "请使用支持 /embeddings 或 /rerank 的服务。地址和密钥跟随所选配置。"));
    const method = field("处理范围", "select", [
      ["embeddings-scope", "自定义向量 · 当前筛选范围的题录与摘要"],
      ["embeddings-hits", "自定义向量 · 仅已勾选的来源及片段"],
      ["rerank-hits", "Reranker 精排 · 仅已勾选的来源及片段"],
    ]);
    if (choices().length) method.value = "rerank-hits";
    const profile = field("检索服务", "select", services.map(p =>
      [p.id, p.name + " · " + plugin.api.profileInfo(p.id).baseUrl]));
    profile.value = services.find(p => p.id === model.value)?.id || services[0].id;
    const code = field("模型 ID", "input");
    const fill = () => { code.value = plugin.api.profileInfo(profile.value).model; };
    profile.addEventListener("change", fill);
    fill();
    const threshold = field("最低相关性阈值", "input");
    threshold.id = "enhance-threshold";
    threshold.type = "number";
    threshold.step = "any";
    const help = node("p");
    body.append(help);
    const rebuild = checkBox("忽略已有缓存，重新计算并替换本次向量", false);
    rebuild.id = "enhance-rebuild";
    const describe = () => {
      const key = method.value.split("-")[0];
      const embed = key === "embeddings";
      threshold.value = String(tools.defaultThreshold(key));
      help.textContent = embed ? "余弦相似度范围为 −1 到 1。提高阈值可排除弱匹配。" :
        "使用精排服务返回的原始分数，取值范围因模型而异。";
      rebuild.checked = false;
      rebuild.parentNode.hidden = !embed;
    };
    method.addEventListener("change", describe);
    describe();
    body.append(node("p", "summary-block", query.slice(0, 500)));
  }
  bind("btn-enhance", enhancePanel);

  function notePanel(turn) {
    const libraryID = config.libraryID;
    const name = Zotero.Libraries.get(libraryID).name;
    openPanel("保存为独立笔记", "确认保存", async () => {
      await tools.saveNote(libraryID, turn);
      notice("已在「" + name + "」保存独立笔记。");
    });
    body.append(node("p", "", "将本轮问题、回答和题录写入「" + name + "」。若启用同步，笔记会随该库同步。"),
      node("p", "summary-block compact", turn.question + "\n\n" + lib.format(turn.response)));
  }

  async function changeInfo(fields) {
    const info = await lib.history.save(config, scope, { ...session, ...fields });
    if (destroyed) return;
    Object.assign(session, info);
    await associateChat();
    await refreshHistory();
    controls();
  }
  bind("btn-pin", () => historyTask(() => changeInfo({ pinned: !session.pinned })));
  bind("btn-rename", () => {
    openPanel("重命名会话", "保存", async () => {
      if (!name.value.trim()) throw new Error("请输入会话标题。");
      await changeInfo({ customTitle: name.value.trim() });
    });
    const name = field("会话标题", "input");
    name.maxLength = 160;
    name.value = session.title;
    name.select();
  });
  bind("btn-export", async () => {
    if (await tools.export(window, session.turns, session.title)) notice("已导出当前对话和来源。");
  });
  async function refreshHistory() {
    const token = ++historyGeneration;
    const list = await lib.history.list(config, scope, $("history-filter").value);
    if (destroyed || token !== historyGeneration || $("history").hidden) return;
    entries = list;
    listHistory();
  }

  let tooltipToken = 0;
  function hideContext() {
    tooltipToken++;
    $("context-preview").hidden = true;
  }
  function previewPassage(button, hit, passage) {
    button.removeAttribute("title");
    const show = async () => {
      const token = ++tooltipToken;
      await new Promise(resolve => setTimeout(resolve, 260));
      if (destroyed || tooltipToken !== token) return;
      const nearby = await tools.context(hit, passage);
      if (destroyed || tooltipToken !== token || !button.isConnected) return;
      const tip = $("context-preview");
      tip.replaceChildren(node("strong", "", "第 " + passage.page + " 页 · " + (passage.name || hit.title)));
      if (nearby?.[0]) tip.append(node("p", "", "…" + nearby[0]));
      tip.append(node("p", "selected-text", passage.text));
      if (nearby?.[2]) tip.append(node("p", "", nearby[2] + "…"));
      if (!nearby) tip.append(node("p", "", "仅显示本轮保存的原文片段。"));
      tip.hidden = false;
      const rect = button.getBoundingClientRect();
      tip.style.left = Math.max(8, Math.min(innerWidth - tip.offsetWidth - 10, rect.left)) + "px";
      tip.style.top = Math.max(8, rect.bottom + tip.offsetHeight + 12 < innerHeight ?
        rect.bottom + 6 : rect.top - tip.offsetHeight - 6) + "px";
    };
    button.addEventListener("mouseenter", show);
    button.addEventListener("focus", show);
    for (const type of ["mouseleave", "blur", "click"]) button.addEventListener(type, hideContext);
  }
  window.addEventListener("scroll", hideContext, true);
  window.addEventListener("blur", hideContext);

  for (const id of ["history", "evidence"]) {
    const divider = $(id + "-divider"), side = $(id);
    const key = "width." + id;
    const setWidth = width => {
      const px = Math.max(180, Math.min(550, Math.round(width)));
      document.documentElement.style.setProperty("--" + id + "-width", px + "px");
      divider.setAttribute("aria-valuenow", String(px));
    };
    const move = event => setWidth(id === "history" ? event.clientX : innerWidth - event.clientX);
    const save = () => plugin.api.setPref(key, side.offsetWidth);
    const previous = Number(plugin.api.getPref(key, 0));
    if (previous) setWidth(previous);
    divider.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      event.preventDefault();
      divider.setPointerCapture(event.pointerId);
      divider.addEventListener("pointermove", move);
    });
    divider.addEventListener("lostpointercapture", () => {
      divider.removeEventListener("pointermove", move);
      save();
      fitInput();
    });
    divider.addEventListener("keydown", e => {
      if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
      e.preventDefault();
      setWidth(side.offsetWidth + ((e.key === "ArrowRight") === (id === "history") ? 12 : -12));
      save();
    });
  }

  function controls() {
    const locked = !!current || !!confirming || busy;
    for (const id of ["btn-projects", "btn-tools", "btn-filter", "limit", "object-summary", "object-reset", "scope", "method", "model", "btn-index", "btn-new", "btn-history", "btn-clear-index", "btn-settings"]) {
      $(id).disabled = locked;
    }
    for (const el of document.querySelectorAll("#research-bar button,#research-bar select,#filters input,#filters select,#filters button,#pick button,.pick-line input,.pick-line button,.note-save,.supplement,#archive-links button,#long-context")) el.disabled = locked;
    for (const id of ["btn-pin", "btn-rename", "btn-export"]) $(id).disabled = locked || !session.id || !!session.unsaved;
    $("btn-pin").textContent = session.pinned ? "取消置顶" : "置顶";
    input.disabled = busy || current?.kind === "study";
    $("btn-save").hidden = locked || !session.unsaved;
    $("btn-clear").disabled = locked || !(session.turns.length || session.preview);
    $("btn-stop").hidden = !current || ["clear", "save"].includes(current.kind);
    $("btn-search").hidden = $("btn-send").hidden = !!current;
    const study = researchMode() && !projectQA(), invalid = limit() == null;
    $("project-mode").disabled = locked;
    $("btn-send").disabled = locked || invalid || !input.value.trim() || !model.value || noEnhancedMatch(input.value) || (session.manual && !picked().length);
    $("send-label").textContent = projectQA() ? "预览提问" : study ? "预览分析" : "提问";
    $("btn-send").dataset.bulk = String(study);
    $("btn-send").title = invalid ? "请输入正整数上限" : noEnhancedMatch(input.value) ? "没有候选达到阈值，请先重新检索" :
      projectQA() ? "先在本机检索范围内的每篇文献，确认后一次提问，保留问答历史" :
      study ? "先在本机准备文献，再预览逐篇分析任务，确认前不调用模型" :
      session.manual ? "仅使用勾选的 " + picked().length + " 篇文献" : "Enter 提问，Shift + Enter 换行";
    $("btn-search").disabled = locked || invalid || (!fullRange() && !input.value.trim());
    $("btn-retry").hidden = locked || study || invalid || !session.turns.length;
    $("long-context").parentNode.hidden = study;
    $("btn-enhance").title = fullRange() ? "分析全部文献时不按增强检索阈值排除来源" : "使用外部向量模型或精排服务";
    for (const id of ["btn-review", "btn-matrix", "btn-verify"]) $(id).disabled = invalid || locked;
    privacy();
    $("btn-retry").title = session.manual ? "用当前勾选的来源重新回答上个问题" : "沿用上一轮的来源重新回答，不重新检索";
    $("confirm").hidden = !confirming;
    $("feedback").hidden = !!confirming;
    $("messages").setAttribute("aria-busy", String(!!current));
    for (const button of document.querySelectorAll(".answer-sources, #examples button, #project-start button, .history-open, .branch, .star-answer")) button.disabled = locked;
    describeObject();
  }

  function profiles() {
    const before = model.value;
    model.replaceChildren();
    for (const { id, name, model: code } of plugin.api.listProfiles()) {
      const opt = node("option", "", name === code ? name : name + " · " + code);
      opt.value = id;
      model.append(opt);
    }
    model.value = Array.from(model.options).some(opt => opt.value === before) ? before : plugin.api.activeProfileID();
    privacy();
    if (session) controls();
  }

  function privacy() {
    model.title = model.selectedOptions[0]?.textContent || "选择模型";
    planUse.hidden = !model.value || plugin.api.profileInfo(model.value).provider !== "chatgpt";
    if (researchMode() && !projectQA()) {
      $("privacy").textContent = "先在本机准备，再核对资料和请求量。确认后逐篇分析，不附带旧对话。";
      return;
    }
    let host;
    try { host = new URL(plugin.api.profileInfo(model.value).baseUrl).host; } catch {}
    $("privacy").textContent = (projectQA() ? "确认后发送问题、" : "本地检索离线运行。提问将问题、") + ($("long-context").checked ? "早期话题及最近四轮问答节选" : "最近两次问题节选") + (projectQA() ? "和每篇证据节选至" : "和候选证据发送至") +
      (host ? " " + host : "所选服务") + "。";
    const p = plugin.visualPrefs?.read();
    if (p?.enabled && p.mode !== "text" && p.scopes.library && model.value &&
        plugin.visualPrefs.capability(plugin.api.profileInfo(model.value))==="yes") {
      $("privacy").textContent += p.preview ? "图页另行预览。" : "图页可直接发送。";
    }
  }

  function showSources(show) {
    if (show && narrow.matches && !$("projects").hidden) toggleProjects(false);
    $("evidence").hidden = !show;
    $("btn-toggle-sources").setAttribute("aria-expanded", String(show));
    $("btn-toggle-sources").title = show ? "收起来源栏" : "展开来源栏";
  }

  function sourceCard(hit, cited, citations = []) {
    const card = node("article", "source-card");
    const meta = node("div", "source-meta");
    const used = cited?.includes(hit.number);
    const citedMeta = citations.includes("D" + hit.number);
    const badge = node("span", used ? "used" : "", citedMeta ? "引用题录或摘要" : used ? "已引用" :
      hit.score === 0 && session.preview?.result?.allFiltered ? "按范围纳入" : "候选");
    meta.append(node("strong", "", "文献 " + hit.number), badge, node("span", "", hit.sourceLabel));
    if (hit.match) meta.append(node("span", "match", { hybrid: "混合", semantic: "语义", keyword: "关键词" }[hit.match]));
    const title = action(hit.title || "无标题文献", "source-title", () => lib.openItem(hit));
    title.title = "在 Zotero 中查看条目";
    pickLine(card, hit);
    if (Number.isFinite(hit.relevance)) {
      const score = node("span", "score", "相关度 " + hit.relevance.toFixed(3));
      score.title = "当前检索服务给出的分数，仅用于本次筛选和排序";
      meta.append(score);
    }
    card.append(meta, title);
    const authors = [hit.creators, hit.date].filter(Boolean).join(" · ");
    if (authors) {
      const details = node("div", "authors", authors);
      details.title = authors;
      card.append(details);
    }
    const passages = hit.passages || [];
    if ((!passages.length || citedMeta) && hit.abstract) {
      const abstract = node("p", "abstract", hit.abstract);
      abstract.title = hit.abstract;
      card.append(abstract);
    }
    let more;
    // 先显示本轮引用的片段，各片段始终保留原编号和附件定位。
    const severalFiles = new Set(passages.map(p => p.sourceID)).size > 1;
    const ordered = [...passages].sort((a, b) => Number(citations.includes(b.marker)) - Number(citations.includes(a.marker)));
    ordered.forEach((passage, i) => {
      if (i === 1) {
        more = node("details");
        more.append(node("summary", "", "另有 " + (passages.length - 1) + " 段原文"));
        card.append(more);
      }
      const button = action("", "passage", async () => {
        if (!await lib.openPassage(hit, passage)) notice("已打开对应 PDF 页，未能精确高亮。");
      });
      button.title = [passage.name, passage.text].filter(Boolean).join("\n");
      button.append(node("strong", "", "第 " + passage.page + " 页 ↗"), node("span", "", passage.text));
      if (severalFiles && passage.name) button.append(node("small", "", passage.name));
      if (citations.includes(passage.marker)) button.firstChild.append(node("em", "used", "已引用"));
      previewPassage(button, hit, passage);
      (more || card).append(button);
    });
    if (passages.length < 12) card.append(action("补检原文…", "supplement", () => supplementPanel(hit)));
    return card;
  }

  // 回答只记录本轮引用范围，继续追问时恢复当初勾选的整组文献。
  function continued(response) {
    const result = response?.result;
    if (!result?.manual || !result.checked) return response;
    const { checked, ...rest } = result;
    return { ...response, result: { ...rest, hits: checked, focused: false } };
  }

  // 分页只影响当前渲染的卡片，勾选、全选和分析始终针对完整列表。
  let sourcesPage = 1;
  function renderPage(next) {
    const hits = choices(), preview = session.preview;
    const size = 50;
    const pages = Math.max(1, Math.ceil(hits.length / size));
    sourcesPage = Math.max(1, Math.min(pages, Math.floor(next) || 1));
    if (session.id && hits.length && !current) {
      locationState?.set(historyPlace() + "/" + session.id + "/evidence", sourcesPage);
    }
    $("source-pages").hidden = pages <= 1;
    $("source-page").value = String(sourcesPage);
    $("source-page").max = String(pages);
    $("source-total").textContent = String(pages);
    $("prev-sources").disabled = sourcesPage === 1;
    $("next-sources").disabled = sourcesPage === pages;
    const start = (sourcesPage - 1) * size;
    $("sources").replaceChildren(...hits.slice(start, start + size)
      .map(hit => sourceCard(hit, preview.cited, preview.citations)));
    $("sources").scrollTop = 0;
    syncPicks();
  }
  bind("prev-sources", () => renderPage(sourcesPage - 1));
  bind("next-sources", () => renderPage(sourcesPage + 1));
  $("source-page").addEventListener("change", () => renderPage($("source-page").valueAsNumber || sourcesPage));
  $("source-page").addEventListener("keydown", e => {
    if (e.key === "Enter") {
      e.preventDefault();
      renderPage($("source-page").valueAsNumber || sourcesPage);
    }
  });

  function sources(preview, reveal = false, manual = false, page = 1) {
    if (session.preview !== preview) {
      session.excluded.clear();
      session.manual = manual;
    }
    session.preview = preview;
    const { result, cited, mode } = preview || {};
    const stats = result?.stats;
    const hits = result?.hits || [];
    const lines = [];
    if (stats) {
      if (result.enhanced) lines.push(result.enhanced === "rerank" ? "已按模型精排" : "自定义向量排序");
      if (result.mode && !result.enhanced) lines.push(labels[result.mode] + (stats.vectorUpdated != null ?
        " · 向量索引复用 " + stats.vectorReused + " 份，更新 " + stats.vectorUpdated + " 份" : ""));
      if (result.enhanced && Number.isFinite(result.threshold)) {
        lines.push("参与排序 " + result.eligible + " 篇 · 阈值 ≥ " + result.threshold + " · 达标 " + result.matched + " 篇");
        if (result.cacheReused != null) lines.push("文献向量复用 " + result.cacheReused + " 篇 · 新算 " + result.cacheUpdated + " 篇");
      }
      if (result.allFiltered) {
        lines.push("筛选后全部 " + hits.length + " 篇" + (result.searchQuery ? " · 相关匹配 " + result.matched + " 篇" : ""));
      } else if (result.projectBatch) lines.push("项目待分析 " + result.eligible + " 篇 · 本批 " + hits.length + " 篇");
      if (result.focused) lines.push("按上一轮文献编号检索");
      lines.push((result.enhanced ? "本地扫描 " : "扫描 ") + stats.done + " / " + stats.total + " 篇 · 全文 " + stats.full + " · 仅题录或摘要 " + stats.metadata);
      if (stats.missing) lines.push(stats.missing + " 份 PDF 缺失或无法按页读取");
      if (mode === "index") lines.push("复用 " + stats.reused + " 份 · 更新 " + stats.updated + " 份 PDF");
      else if (!result.allFiltered) lines.push((result.enhanced || result.projectBatch ? "" : "匹配 " + result.matched + " 篇 · ") + "展示 " + hits.length + " 篇" +
        (cited ? " · 引用 " + cited.length + " 篇" : ""));
    }
    $("source-stats").textContent = lines.join("\n");
    $("count").textContent = hits.length || "";
    $("sources").hidden = !hits.length;
    $("empty-sources").hidden = !!hits.length;
    const [title, tip] = !result ?
      ["等待检索", "匹配的论文和原文片段会显示在这里。点击标题查看条目，点击页码回到 PDF。"] :
      mode === "index" ? ["索引已更新", "输入问题开始检索。再次检索会复用未变化的 PDF 索引。"] :
      result.enhanced ? ["没有候选达到阈值", "可调整阈值后重新检索，或主动切换到仅本地检索。"] :
      ["没有匹配的文献", "试试研究对象、英文术语或更大的检索范围。未命中不代表没有相关研究。"];
    $("source-title").textContent = title;
    $("source-tip").textContent = tip;
    renderPage(page);
    if (reveal) showSources(true);
  }

  function fitInput() {
    input.style.height = "auto";
    input.style.height = input.scrollHeight + "px";
  }
  function setInput(value) {
    input.value = value;
    fitInput();
    controls();
    input.focus();
  }
  function bottom() {
    if (follow) scroll.scrollTop = scroll.scrollHeight;
  }

  function newTurn(question) {
    const row = node("article", "turn");
    const answer = node("div", "answer");
    const meta = node("div", "answer-meta");
    const content = node("div", "answer-content streaming");
    answer.append(meta, content);
    row.append(node("div", "question", question), answer);
    return { row, answer, meta, content };
  }

  function renderTurn(turn) {
    const { question, response } = turn;
    const { row, answer, meta, content } = newTurn(question);
    content.classList.remove("streaming");
    content.classList.add("zds-md");
    meta.append(node("span", "", response.modelLabel || "模型未记录"),
      node("span", "answer-time", lib.answerContext.time(response.generatedAt)));
    if (response.usage) {
      const usage = action(plugin.usage.label(response.usage), "usage", () => plugin.openPrefs("usage"));
      usage.title = plugin.usage.detail(response.usage);
      meta.append(usage);
    }
    lib.render(content, response, notice, previewPassage);
    plugin.visual?.mount(answer,response.visual,config.libraryID);
    const tools = node("div", "answer-tools");
    tools.append(action("复制回答", "copy", () => {
      Zotero.Utilities.Internal.copyTextToClipboard(lib.format(response));
      notice("已复制回答和来源。");
    }), action("查看来源 · 引用 " + (response.cited?.length || 0) + " 篇", "answer-sources", () => {
      sources(response, true, !!response.result.manual);
      notice(response.result.manual ? "已选中这条回答实际使用的来源。可点击「改为自动」重新检索。" : "已显示这条回答的来源。");
    }));
    tools.append(action("保存笔记", "note-save", () => notePanel(turn)),
      action("导出 Markdown", "export-one", () => lib.tools.export(window, [turn], turn.question)));
    tools.append(action("从这里分支", "branch", () => branch(turn)),
      action("收藏", "star-answer", () => workspace.favorites(config.libraryID, turn)));
    answer.append(tools);
    return row;
  }

  const labels = { hybrid: "混合检索", semantic: "向量语义", keyword: "关键词" };
  const locationState = plugin.workspace;
  const historyPlace = () => "library/" + lib.history.sessionKey(config, scope);
  const draftKey = id => historyPlace() + "/" + (id || "new") + "/draft";
  const storedDraft = id => {
    const text = locationState?.get(draftKey(id), "");
    return typeof text === "string" ? text : "";
  };
  function rememberChat() {
    locationState?.set(historyPlace(), session.id || "");
  }
  function saveInput() {
    if (!session || !locationState) return;
    session.draft = input.value;
    locationState.set(draftKey(session.id), input.value || null);
    rememberChat();
  }
  function newChat() {
    // 新会话只清除本范围新建窗口里的草稿，保留已保存历史下的独立输入。
    locationState?.set(draftKey(), null);
    display(blank());
  }
  let busy = false, entries = [];
  const blank = () => ({ draft: "", preview: null, turns: [] });

  function toggleHistory(open) {
    if (open) toggleProjects(false);
    $("history").hidden = !open;
    $("btn-history").setAttribute("aria-expanded", String(open));
    if (!open) $("history-list").replaceChildren();
    if (open) {
      if (narrow.matches) showSources(false);
      $("history-filter").value = "";
      listHistory();
      $("history-filter").focus();
    }
    fitInput();
  }

  function listHistory() {
    const filter = $("history-filter").value.trim();
    const rows = [...entries].sort((a, b) => Number(b.pinned) - Number(a.pinned)).map(info => {
      const button = action("", "history-open", () => loadSession(info.id));
      const time = new Date(info.updatedAt).toLocaleString("zh-CN", {
        month: "numeric", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
      });
      button.append(node("span", "", info.title), node("small", "", time + " · " + info.count + " 轮"));
      button.title = info.title;
      button.classList.toggle("pinned", info.pinned);
      button.setAttribute("aria-current", String(session.id === info.id));
      return button;
    });
    if (!rows.length) rows.push(node("p", "no-history", filter ? "没有匹配的会话。" : "完成首次问答后，会话会显示在这里。"));
    if (entries.skipped) rows.push(node("p", "no-history", entries.skipped + " 条记录无法读取，已保留原文件。"));
    $("history-list").replaceChildren(...rows);
  }

  function display(next, remember = true) {
    session = next;
    if (remember) rememberChat();
    // 历史回答可以查看，不让旧记录的来源取代新的上限或全量模式。
    if (session.manual == null && (researchMode() || session.preview?.result?.hits?.length > limit() ||
        session.preview?.result?.checked?.length > limit())) session.preview = null;
    if (session.manual == null) {
      session.preview = continued(session.preview);
      session.manual = !!session.preview?.result?.manual;
    }
    session.locks ??= new Map();
    session.excluded ??= new Set();
    const signature = signatureOf();
    if (session.filterKey && signature !== session.filterKey) {
      session.preview = null;
      session.manual = false;
      session.locks.clear();
    }
    session.filterKey = signature;
    countScope();
    sessions.set(lib.history.sessionKey(config, scope), session);
    toggleHistory(false);
    follow = true;
    $("welcome").hidden = !!session.turns.length;
    $("messages").replaceChildren(...session.turns.map(renderTurn));
    const sourcePage = session.id && locationState?.get(historyPlace() + "/" + session.id + "/evidence");
    sources(session.preview, false, false, Number.isSafeInteger(sourcePage) ? sourcePage : 1);
    if (narrow.matches) showSources(false);
    notice(session.unsaved ? "当前对话尚未保存，请重试。" : "", !!session.unsaved);
    setInput(session.draft);
    const top = session.id && locationState?.get(historyPlace() + "/" + session.id + "/top");
    if (Number.isFinite(top) && top >= 0) {
      follow = false;
      scroll.scrollTop = top;
    } else bottom();
  }

  async function historyTask(fn) {
    if (busy || current || destroyed) return;
    busy = true;
    controls();
    try { await fn(); }
    catch (error) { notice(error.message || "处理问答历史失败，请检查本机目录。", true); }
    finally {
      busy = false;
      if (!destroyed) {
        controls();
        if ($("history").hidden) input.focus();
      }
    }
  }

  async function restore(id) {
    const stored = await lib.history.load(config, scope, id);
    if (destroyed) return;
    if (!stored) throw new Error("找不到这段对话，请刷新历史记录。");
    display({ ...stored, draft: storedDraft(id), preview: stored.turns.at(-1).response });
  }

  function loadSession(id) {
    if (session.unsaved) return notice("请先重试保存当前对话。", true);
    if (session.id === id) { toggleHistory(false); input.focus(); return; }
    saveInput();
    return historyTask(() => restore(id));
  }

  async function saveSession() {
    session.unsaved = true;
    try {
      const oldID = session.id;
      const info = await lib.history.save(config, scope, session);
      Object.assign(session, info, { unsaved: false });
      if (oldID !== session.id) locationState?.set(draftKey(oldID), null);
      saveInput();
      await associateChat();
    } catch (error) {
      notice("本次回答暂未保存。请在关窗前重试。" + (error.message || ""), true);
    }
  }

  // 只将基本范围交给检索和历史模块，菜单另外保存每个分类与自选文献的快照。
  let origin, activeValue, folders = [], menuChoices = new Map(), libraryItems = [];
  let refreshID = 0;
  const custom = new Map();
  const rangeMenu = $("scope");
  const rangeUI = new ZDSRangeMenu(rangeMenu, chooseRange, message => notice(message, true));
  let store, groups = [];

  const workspace = new ZDSWorkspace(plugin, notice);
  const compact = window.matchMedia("(max-width: 1079px)");
  const projects = new ZDSProjectsView(plugin, $("projects"), {
    notice, locked: () => !!(current || busy || confirming || destroyed),
    currentProject: () => config?.projectID, picked,
    beforeRemove: id => {
      if (config?.projectID === id && session?.unsaved) throw Error("请先保存当前会话。");
    },
    close: () => toggleProjects(false, true),
    currentChat: () => session?.id && !session.unsaved ? { id: session.id, title: session.title, config, scope } : null,
    select: selectProject, discover: project => discover(project),
    openRecord: (kind, id) => plugin[kind].openHistory(config.libraryID, id),
    openChat: async (project, link) => {
      if (session.unsaved) throw new Error("请先保存当前会话。");
      if (link.config.libraryID !== origin.libraryID || project.libraryID !== origin.libraryID) throw new Error("请核对所属文库。");
      const copy = plugin.projects.chatConfig(origin.libraryID, link.config, link.scope);
      const old = await lib.history.load(copy, link.scope, link.id);
      if (!old || copy.libraryID !== origin.libraryID || current || busy) throw new Error("无法打开原记录，请刷新后重试。");
      // 保留原来的条目/附件限制，项目成员变更不扩充已有对话。
      if (copy.projectID === project.id) copy.projectTitle = project.title;
      if (link.scope === "library") showScope(origin, "library", "library", old);
      else showScope(copy, link.scope, "linked:" + link.id, old);
      if (compact.matches) toggleProjects(false);
    },
    onChange: async (next, previous) => {
      if (!previous || config?.projectID !== previous.id) return;
      if (!next || !next.selection.length || config.selection.some(p => !next.selection.some(q => p.key === q.key))) {
        // 保留原阅读位置与来源快照，不自动扩大到整库或带入新增文献。
        custom.set(config.libraryID, config.selection);
        // 原项目的历史、草稿不能挂到新范围下，保留旧会话指针供原项目恢复。
        showScope({ ...config, projectID: undefined, projectTitle: undefined }, scope, "custom", blank());
        notice(next ? "项目成员已变化。已保留原文献范围和历史，请重新选择需要的文献。" :
          "项目已移入回收站。当前保留原文献范围，恢复项目后可查看原问答。");
      } else {
        config.projectTitle = next.title;
        drawRanges();
        describeObject();
        if (next.selection.length !== previous.selection.length) notice("项目成员已更新。点击「用于问答」可切到新的范围。");
      }
    },
  });
  function discover(project) {
    if (!config || current || busy || confirming || destroyed) return notice("请先完成或停止当前任务。", true);
    closeFilters();
    if ($("research-bar").open) $("research-bar").close();
    const { title } = objectText();
    return ZDSDiscovery.open({
      plugin, config, origin, scope, title, filters: filters(), project,
      query: project?.title || input.value.trim() || config.projectTitle || "", profileID: model.value,
      use(selection, chosenFilters) {
        if (session.unsaved) throw new Error("请先保存当前对话。");
        const target = { scope: selection.length === 1 ? "current" : "selection",
          label: "自选文献 · " + selection.length + " 篇", selection };
        const next = lib.rangeConfig(origin, target);
        custom.set(origin.libraryID, selection);
        // 选文窗口内可单独调整导入时间。切换临时范围时，避免旧日期误排已确认的文献。
        showScope(next, target.scope, "custom", blank(), chosenFilters);
        notice("已切换到勾选的文献。若要逐篇处理，请在筛选中选择「筛选后全部」。");
      },
      async added(result) {
        if (destroyed) return;
        const next = result.project;
        projects.search.value = "";
        projects.section = "papers";
        toggleProjects(true);
        await projects.refresh(next.id);
        const message = ZDSProjectsView.additionMessage(result);
        projects.message(message);
        notice(message + "原问答范围保持不变，点击「用于问答」可切换到项目。");
      },
    });
  }
  bind("btn-discover", () => discover());
  bind("discovery-tool", () => discover());
  function toggleProjects(open, remember = false) {
    if (open && !$("history").hidden) toggleHistory(false);
    $("projects").hidden = !open;
    $("btn-projects").setAttribute("aria-expanded", String(open));
    if (remember && !compact.matches) plugin.api.setPref("projectsOpen", open);
    if (open) {
      if (narrow.matches) showSources(false);
      if (!projects.restoring) projects.refresh();
    }
    fitInput();
  }
  bind("btn-projects", () => toggleProjects($("projects").hidden, true));
  compact.addEventListener("change", () => toggleProjects(!compact.matches && $("history").hidden &&
    plugin.api.getPref("projectsOpen", true)));
  const projectObserver = (_subject, _topic, data) => {
    if (destroyed || String(config?.libraryID) !== data) return;
    const previous = config;
    projects.refresh().then(async () => {
      if (destroyed || previous !== config || !config?.projectID || current || busy || session?.unsaved) return;
      // 仅在回收站确认有对应项目时切换范围，读取失败或项目尚未同步时保留原会话。
      if (projects.entries.some(p => p.id === config.projectID)) return;
      const deleted = await plugin.projects.trash(config.libraryID);
      if (destroyed || previous !== config || current || busy || session?.unsaved) return;
      const match = deleted.find(p => p.id === config.projectID);
      if (match) await projects.cb.onChange(null, match);
    }).catch(e => { if (!destroyed) notice(e.message || "项目状态未更新。", true); });
  };
  Services.obs.addObserver(projectObserver, "zds-project-change");

  async function selectProject(project, selection, onlyNew) {
    if (current || busy || destroyed || project.libraryID !== origin.libraryID) return;
    if (session.unsaved) throw new Error("请先保存当前会话。");
    const target = { scope: selection.length === 1 ? "current" : "selection", selection,
      label: project.title + " · " + selection.length + " 篇" };
    const next = lib.rangeConfig(origin, target);
    Object.assign(next, { projectID: project.id, projectTitle: project.title, onlyNew });
    if (compact.matches) toggleProjects(false);
    if (onlyNew) {
      showScope(next, target.scope, "project:" + project.id, blank());
      await run("batch");
    } else showScope(next, target.scope, "project:" + project.id);
  }

  async function associateChat() {
    if (!config.projectID || !session.id || session.unsaved) return;
    try {
      await plugin.projects.link(config.libraryID, config.projectID, { kind: "chat", id: session.id, config, scope });
      if (!destroyed) await projects.refresh();
    } catch {
      notice("对话已保存到本机历史，但未关联到项目。请刷新项目后重新关联。", true);
    }
  }

  bind("btn-vision-history", () => plugin.vision.openHistory(config.libraryID));
  bind("btn-ocr", () => {
    const main = Zotero.getMainWindow();
    const reader = Zotero.Reader.getByTabID(main.Zotero_Tabs.selectedID);
    const id = scope === "current" ? config.selection[0]?.id : reader?.itemID;
    const item = id && Zotero.Items.get(id);
    if (!item || item.libraryID !== config.libraryID) throw new Error("请先打开需要识别的 PDF，或切换到单篇范围。");
    plugin.ocr.open(id);
  });
  for (const id of ["btn-favorites", "history-favorites"]) bind(id, () => workspace.favorites(config.libraryID));
  bind("project-matrix", () => launch("matrix"));
  bind("project-review", () => launch("review"));

  async function branch(turn) {
    if (session.unsaved) return notice("请先保存当前对话。", true);
    const index = session.turns.indexOf(turn);
    if (index < 0) return;
    await historyTask(async () => {
      const turns = lib.history.copy(session.turns.slice(0, index + 1), config.libraryID);
      const customTitle = ("分支 · " + turn.question).slice(0, 150);
      const saved = await lib.history.save(config, scope, { turns, customTitle });
      if (destroyed) return;
      saveInput();
      display({ ...saved, turns, draft: "", preview: turns.at(-1).response });
      notice("已从这条回答建立独立分支。继续提问不会改变原对话。");
      await associateChat();
    });
  }

  // 与 selection() 共用相同的预览及手动勾选条件，输入变更时立即更新，不触发重建索引。
  function usesSelection(text) {
    const p = session.preview;
    return choices().length && (session.manual || (p.mode === "search" && !p.stale && p.query === text.trim()));
  }
  function objectText() {
    const labels = ZDSWorkspace.filters(filters());
    const title = rangeMenu.title || "当前范围";
    const label = labels.length ? labels.join(" · ") : "";
    return { title, label, range: [title, label].filter(Boolean).join(" › ") };
  }
  function describeObject() {
    if (!config || !session) return;
    const { range, label } = objectText();
    const button = $("object-summary");
    const fixed = usesSelection(input.value);
    const manual = fixed && session.manual;
    const selected = fixed ? picked().length : 0;
    let mode = fullRange() ? "筛选后全部" + (Number.isInteger(tally) ? " " + tally + " 篇" : "") :
      (label ? "筛选后检索" : "自动检索") + " · 最多 " + limit() + " 篇";
    if (limit() == null) mode = "请在筛选中填写正整数上限";
    else if (fixed) mode = (manual ? "仅用已勾选 " : fullRange() ? "筛选后全部 " : "使用候选 ") + selected + " 篇";
    else if (noEnhancedMatch(input.value)) mode = "达标 0 篇 · 暂不可提问";
    if (manual && selected && input.value.trim() && !researchMode()) {
      try {
        const { focus } = lib.retrieval(input.value.trim(), [{ role: "assistant", sources: picked() }]);
        if (focus.length) mode = "本次仅问文献 " + focus.map(hit => hit.number).join("、") + " · 已勾选 " + selected + " 篇";
      } catch { mode = "编号不在已勾选来源中 · 请核对"; }
    }
    if (projectQA() && !manual) {
      const count = Number.isInteger(tally) ? tally : label ? "…" : config.selection.length;
      mode = (label ? "筛选后全部 " : config.onlyNew ? "全部待分析 " : "全项目问答 · ") + count + " 篇";
    } else if (researchMode() && !projectQA()) mode += " · 逐篇分析";
    if (!fixed && fullRange() && !projectQA() && !label) mode += " · 未设筛选";
    if (typeof tally === "string" && !fixed) mode = tally;
    if (!manual && !fixed && session.locks.size) mode += " · 已锁定 " + session.locks.size + " 篇";
    button.querySelector("span").textContent = mode + "  ·  " +
      (projectQA() && !manual && !label ? config.projectTitle : range);
    button.title = mode + "\n" + range + "\n点击查看提问范围和实际来源";
    button.classList.toggle("checked", !!fixed || researchMode());
    button.classList.toggle("invalid", limit() == null || (typeof tally === "string" && !fixed));
    $("project-mode").hidden = !projectScope();
    $("project-mode").textContent = projectQA() ? "快速问答" : "范围全部";
    $("project-mode").title = projectQA() ? "按相关性选择候选，可在筛选里修改上限" : "保留范围内所有符合筛选条件的文献";
    $("object-reset").textContent = fullRange() ? "恢复全部" : "改为自动";
    $("object-reset").hidden = !manual;
    const batch = session.preview?.result?.projectBatch && config.projectID;
    $("project-start").hidden = !batch;
    $("examples").hidden = !!batch;
    $("intro").querySelector("h2").textContent = batch ? config.projectTitle :
      projectQA() ? config.projectTitle : researchMode() ? "逐篇分析文献" : "从文献中查找证据";
    $("intro").querySelector("p").textContent = batch ?
      "已在本机准备 " + choices().length + " 篇待分析文献。核对来源后可直接提问，或选择研究工具。" :
      projectQA() ? "对范围内所有文献提问，每篇保留题录及可用的证据节选。确认前不会发送。需要逐篇精读时，可在筛选中选择逐篇分析。" :
      fullRange() ? "逐篇处理筛选结果。输入问题后，可先核对文献和预估费用。" :
      researchMode() ? "按相关性最多选取 " + limit() + " 篇。核对后逐篇提取证据，再综合回答。" :
      "直接提问，或先在本机检索，看看哪些文献值得读。";
  }

  bind("project-mode", () => {
    if (!projectScope() || current || confirming || busy) return;
    const quick = projectQA();
    const pref = Number(plugin.api.getPref("libraryLimit", 12));
    const cap = pref > 0 && pref <= 50 && Number.isInteger(pref) ? String(pref) : "12";
    $("limit").value = !quick ? "project" : Array.from($("limit").options).some(o => o.value === cap) ? cap : "custom";
    if ($("limit").value === "custom") $("custom-limit").value = cap;
    setLimit(true);
    window.zdsMenus?.sync();
    notice(quick ? "快速问答会在当前范围中按相关性选择最多 " + cap + " 篇。" : "已切回项目范围内全部符合筛选条件的文献。");
  });
  bind("object-reset", () => {
    session.locks.clear();
    sources(null);
    countScope();
    notice(fullRange() ? "已恢复筛选后全部。预览时会重新核对篇数。" :
      "已恢复自动检索。将从当前范围内符合筛选条件的文献中找证据。");
  });
  bind("object-summary", async () => {
    if (limit() == null) {
      if ($("filters").hidden) $("btn-filter").click();
      $("custom-limit").focus();
      return;
    }
    const { title, label } = objectText();
    const fixed = usesSelection(input.value);
    let selected = fixed ? picked() : [];
    if (fixed && session.manual && selected.length && !researchMode()) {
      try {
        const { focus } = lib.retrieval(input.value.trim(), [{ role: "assistant", sources: selected }]);
        if (focus.length) selected = focus;
      } catch (error) { return notice(error.message, true); }
    }
    const target = config, activeScope = scope;
    openPanel("本次提问范围", "知道了", () => {});
    $("panel-cancel").textContent = "关闭";
    const summary = node("p", "summary-block", "起始范围  " + title + "\n筛选条件  " + (label || "未设置") +
      "\n" + (fixed ? "本次使用  " + selected.length + " 篇来源" : fullRange() ? "筛选后全部  不设篇数上限" : "自动检索  最多 " + limit() + " 篇候选"));
    body.append(summary);
    if (projectQA()) body.append(node("p", "", "每篇保留题录及可用的摘要和 PDF 节选，核对后一次提问。可在来源栏缩小范围，或切换到快速问答。"));
    else if (researchMode()) body.append(node("p", "", "先逐篇提取证据，再分批综合。核对模型、费用和来源后才开始。没有可用 PDF 正文的文献只能提供题录或摘要。"));
    if (fixed) {
      if (!researchMode()) body.append(node("p", "", "仅使用右侧选中的来源。按文献编号追问时，还会缩小到你指定的文献。"));
      let next = 0;
      const more = action("查看更多", "", () => append());
      function append() {
        more.remove();
        for (const h of selected.slice(next, next + 50)) body.append(node("div", "summary-block", "文献 " + h.number + "  " + h.title + "\n" + h.sourceLabel));
        next += 50;
        if (next < selected.length) body.append(more);
      }
      append();
    } else {
      const count = node("p", "", "正在本机统计题录…");
      body.append(count, node("p", "", fullRange() ?
        "所有符合筛选条件的文献都会进入分析。提问中的关键词只用来定位片段，没有匹配片段的论文仍保留。可在右侧手动取消勾选。" :
        researchMode() ? "本地检索按相关性选择候选。要保留所有文献，请选择「筛选后全部」。" :
        "先确定范围，再按标题、摘要、年份、作者、期刊、标签、文献类型、PDF 或阅读状态筛选。提问时只发送相关候选的题录、摘要和证据片段，以及问题和对话上下文。点「仅本地检索」可以先查看候选、手动勾选。"));
      try {
        const papers = await lib.papers(target, activeScope);
        if (panel.open && count.isConnected) count.textContent = "范围内 " + papers.length + " 篇，筛选后 " +
          lib.filter(papers, filters()).length + (fullRange() ? " 篇，全部纳入。" : " 篇。命中数取决于你的问题。");
      } catch (e) { if (count.isConnected) count.textContent = e.message; }
    }
  });

  function groupLabel(group) {
    return group.title + " · " + group.status;
  }

  function drawRanges() {
    const choices = new Map(), fragment = document.createDocumentFragment();
    const add = (parent, value, choice, text = choice.label) => {
      choices.set(value, choice);
      const option = node("option", "", text);
      option.value = value;
      option.title = choice.label;
      parent.append(option);
    };
    for (const entry of origin.scopes) {
      if (entry.id === "collection") continue;
      add(fragment, entry.id, { scope: entry.id, label: entry.label, selection: origin.selection });
    }
    if (config.projectID || activeValue?.startsWith("linked:")) {
      const label = config.projectTitle ? "项目 · " + config.projectTitle + (config.onlyNew ? " · 待分析 " : " · ") +
        config.selection.length + " 篇" : config.scopes.find(s => s.id === scope)?.label || "会话原范围";
      add(fragment, activeValue, { scope, label, selection: config.selection, linked: true });
    }
    if (libraryItems.length && !choices.has("selection")) {
      add(fragment, "selection", { scope: "selection", label: "文库已选 · " + libraryItems.length + " 项",
        selection: libraryItems });
    }
    const saved = custom.get(origin.libraryID);
    if (saved?.length) {
      add(fragment, "custom", { scope: saved.length > 1 ? "selection" : "current",
        label: "自选文献 · " + saved.length + " 篇", selection: saved });
    }
    add(fragment, "pick", { label: saved ? "重新选择文献…" : "选择多篇文献…" });
    for (const group of groups) {
      add(fragment, "group:" + group.id, { group, label: groupLabel(group) });
    }
    if (folders.length) {
      const group = node("optgroup");
      group.label = "分类（含子分类）";
      for (const folder of folders) {
        const value = origin.collectionKey === folder.key ? "collection" : "collection:" + folder.key;
        add(group, value, { scope: "collection", label: folder.label, folder },
          (folder.depth ? "\u00a0\u00a0".repeat(Math.min(folder.depth, 5)) + "↳ " : "") + folder.label);
      }
      fragment.append(group);
    }
    // 某个分类恰好被移除时保留原范围，绝不静默切回整库。
    if (!choices.has(activeValue) && scope === "collection") {
      const original = config.scopes.find(c => c.id === "collection");
      add(fragment, activeValue, { scope, label: original.label,
        folder: { id: config.collectionID, key: config.collectionKey } });
    }
    menuChoices = choices;
    rangeMenu.replaceChildren(fragment);
    rangeMenu.value = activeValue;
    $("history-scope").textContent = rangeMenu.title = choices.get(activeValue)?.label || "";
    rangeUI.set(store, choices, activeValue);
    describeObject();
  }

  async function refreshRanges() {
    const id = ++refreshID;
    const base = origin;
    try {
      const [tree, saved] = await Promise.allSettled([lib.collectionRanges(base.libraryID), store.list()]);
      if (destroyed || id !== refreshID || base !== origin) return;
      if (tree.status === "fulfilled") folders = tree.value;
      if (saved.status === "fulfilled") groups = saved.value;
      drawRanges();
      if (tree.status === "rejected") notice("读取分类失败。" + tree.reason.message, true);
      if (saved.status === "rejected") notice("读取文献组失败。" + saved.reason.message, true);
      else if (groups.skipped) notice("部分文献组无法读取，原文件已保留。", true);
    } catch (e) {
      if (id === refreshID && !destroyed) notice("读取分类失败，请重新打开文献库问答。" + e.message, true);
    }
  }

  async function openRanges(next, initial = false) {
    if (current || busy || document.querySelector("dialog[open]")) {
      notice("仍有任务进行中，请完成或停止后再切换范围。");
      return;
    }
    origin = next;
    folders = [];
    groups = [];
    store = new ZDSRangeStore(plugin, origin.libraryID);
    libraryItems = next.selection.length > 1 ? next.selection : lib.librarySelection(next.libraryID);
    let resume, missing = false;
    if (initial && next.selected === "library" && locationState?.get("library-range/" + next.libraryID)) {
      busy = true;
      document.body.inert = true;
      try { resume = await locationState.resumeRange(next, plugin); }
      catch { missing = true; }
      finally { busy = false; document.body.inert = false; }
      if (destroyed) return;
    }
    if (resume) {
      if (resume.value === "custom") custom.set(next.libraryID, resume.config.selection);
      showScope(resume.config, resume.scope, resume.value);
    } else showScope(next, next.selected, next.selected);
    if (missing) notice("原文献范围已变化，当前为整个文库。请在提问前重新选择范围。", true);
    projects.setLibrary(next.libraryID);
    refreshRanges();
  }

  async function chooseRange(value, action = "select") {
    const choice = menuChoices.get(value);
    rangeMenu.value = activeValue;
    if (!choice || choice.linked || current || busy || confirming || destroyed) return;
    const libraryID = origin.libraryID;
    try {
      if (choice.group && action === "delete") {
        await historyTask(async () => {
          await store.remove(choice.group.id, choice.group.updatedAt);
          if (destroyed) return;
          ++refreshID;
          groups = groups.filter(g => g.id !== choice.group.id);
          if (activeValue === value) {
            // 只去掉组名称，保留原先的检索范围、草稿及问答。
            custom.set(libraryID, config.selection);
            activeValue = "custom";
          }
          drawRanges();
          notice("已删除文献组，文献和问答记录保留。");
        });
      } else if (value === "pick" || choice.group) {
        let selection, selectedGroup;
        await historyTask(async () => {
          const group = choice.group ? await store.load(choice.group.id) : null;
          if (destroyed) return;
          if (group && action === "select" && !group.missing) {
            selectedGroup = group;
            selection = group.selection;
            return;
          }
          const initial = group?.selection || (action === "new" ? [] :
            activeValue === "selection" ? config.selection : custom.get(libraryID) || []);
          selection = await window.zdsPickPapers({
            libraryID, initial, collections: folders, group, naming: action === "new",
            saveGroup: async (name, items) => {
              selectedGroup = await store.save(name, items, group);
            },
          });
        });
        if (destroyed || !selection?.length) return;
        const target = { scope: selection.length > 1 ? "selection" : "current",
          label: selectedGroup ? groupLabel(selectedGroup) : "自选文献 · " + selection.length + " 篇", selection };
        const next = lib.rangeConfig(origin, target);
        if (selectedGroup) {
          ++refreshID;
          groups = [selectedGroup, ...groups.filter(g => g.id !== selectedGroup.id)];
          showScope(next, target.scope, "group:" + selectedGroup.id);
        } else {
          custom.set(libraryID, selection);
          showScope(next, target.scope, "custom");
        }
      } else {
        showScope(lib.rangeConfig(origin, choice), choice.scope, value);
      }
    } catch (e) {
      notice(e.message || "无法切换范围，请重新选择。", true);
      refreshRanges();
    }
  }

  function showScope(nextConfig, nextScope, value, explicit, suppliedFilters) {
    if (session) saveInput();
    confirming = null;
    clearTimeout(historyTimer);
    ++historyGeneration;
    config = nextConfig;
    scope = nextScope;
    const leavingProject = activeValue?.startsWith("project:");
    activeValue = value;
    if (leavingProject || projectScope()) restoreLimit();
    locationState?.saveRange(config, scope);
    // 筛选器跟随实际文库和范围，自选窗口刚确认的筛选优先。
    const filterKey = historyPlace() + "/filters";
    const saved = suppliedFilters || locationState?.get(filterKey);
    if (locationState || suppliedFilters) {
      for (const id of fieldIDs) $(id).value = typeof saved?.[id] === "string" ? saved[id] : "";
      if (suppliedFilters) locationState?.set(filterKey, filters());
      window.zdsMenus?.sync();
      ZDSDiscovery.dateControls("");
    }
    const key = lib.history.sessionKey(config, scope);
    if (scope === "collection") {
      try { store.remember(config.collectionKey); } catch (e) { Zotero.logError(e); }
    }
    drawRanges();
    projects.render();
    const cached = explicit ? { ...explicit, draft: explicit.id ? storedDraft(explicit.id) : "",
      preview: explicit.turns.at(-1)?.response || null } : sessions.get(key);
    const last = locationState?.get(historyPlace());
    // 先填充空白视图。查找已有历史时不要覆盖上次对话的指针。
    display(cached || { ...blank(), draft: storedDraft() }, !!cached);
    if (!cached) historyTask(async () => {
      entries = await lib.history.list(config, scope);
      if (destroyed) return;
      const scoped = entries.filter(row => (row.projectID || "") === (config.projectID || ""));
      const latest = last === "" ? null : scoped.find(row => row.id === last) || scoped[0];
      if (latest) await restore(latest.id);
      if (entries.skipped) notice("部分历史记录无法读取，已保留原文件。", true);
    });
  }

  function progress(stats) {
    if (typeof stats === "string") return notice(stats);
    if (!stats) return;
    if (stats.total) {
      $("progress").max = stats.total;
      $("progress").value = stats.done;
    }
    const details = stats.vectorUpdated == null ? "PDF 复用 " + stats.reused + " 份，更新 " + stats.updated :
      "向量索引复用 " + stats.vectorReused + " 份，更新 " + stats.vectorUpdated;
    notice("本地检索 " + stats.done + " / " + stats.total + " 篇 · " + details + " 份");
  }

  // 在本地确定所有项目来源后，再确认本轮单次请求的范围、目标和大小。
  function confirmProject({ hits, chars, model, host, imageMode }, signal) {
    if (destroyed || signal.aborted) return false;
    $("progress").hidden = true;
    notice("已在本机准备 " + hits.length + " 篇，等待确认，尚未发送。");
    return new Promise(resolve => {
      let accepted = false;
      const cancel = () => { accepted = false; if (panel.open) panel.close(); resolve(false); };
      openPanel("项目问答 · 核对 " + hits.length + " 篇", "确认提问", () => { accepted = true; });
      const pdf = hits.filter(h => h.passages.length).length;
      const metadata = hits.filter(h => !h.passages.length && !h.abstract?.trim()).length;
      body.append(node("p", "summary-block", objectText().range + "\n本次纳入 " + hits.length +
        " 篇，其中 " + pdf + " 篇有 PDF 节选，" + (hits.length - pdf - metadata) +
        " 篇仅有摘要和题录，" + metadata + " 篇仅有题录。"));
      body.append(node("p", "", "将向 " + model + (host ? " · " + host : "") +
        " 发送问题、对话上下文及每篇的题录和可用节选。1 次问答，约 " + chars.toLocaleString() +
        " 字符，可能消耗较多额度。模型上下文不足或需要逐篇精读时，可在筛选中选择逐篇分析。"));
      if (imageMode) body.append(node("p","summary-block",imageMode));
      const list = node("details", "");
      list.append(node("summary", "", "查看本轮文献清单"));
      for (const h of hits) list.append(node("p", "", "D" + h.number + "  " + h.title));
      body.append(list);
      panel.addEventListener("close", () => {
        signal.removeEventListener("abort", cancel);
        if (accepted && !destroyed && !signal.aborted) notice("正在生成回答，完成后核对引用…");
        resolve(accepted && !destroyed && !signal.aborted);
      }, { once: true });
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  // 大范围任务先锁定一份本地来源清单，复用研究窗口的预览、逐篇保存和分层综合。
  async function prepareStudy(opts, question, studyMode, active) {
    if (!question && studyMode !== "matrix") return setHint(studyMode);
    if (question.length > 3000) throw new Error("研究问题请控制在 3,000 字以内。");
    if (noEnhancedMatch(question)) throw new Error("暂无达标文献，请先重新检索。");
    const reuse = usesSelection(question);
    let hits = reuse ? picked() : [];
    if (reuse && !hits.length) throw new Error("请先勾选要分析的文献。");
    // 未输入问题时仅列出的开头片段，不能取代针对研究问题重新定位的证据。
    const refresh = reuse && fullRange() && question && !session.preview.query;
    if (!reuse || refresh) {
      const result = await lib.scan({ ...opts, query: question, allFiltered: fullRange() });
      if (!active()) return;
      if (refresh && session.manual) {
        const ids = new Set(hits.map(h => h.key));
        hits = result.hits.filter(h => ids.has(h.key));
        if (hits.length !== ids.size) throw new Error("已选文献有变化，请重新检索并核对来源。");
        sources({ result, mode: "search", query: question }, !narrow.matches, true);
        session.excluded = new Set(result.hits.filter(h => !ids.has(h.key)).map(h => h.itemID));
        syncPicks();
      } else {
        sources({ result, mode: "search", query: question }, !narrow.matches);
        hits = result.hits;
      }
    }
    if (!hits.length) throw new Error(fullRange() ? "筛选后没有文献，请调整范围或筛选条件。" : "没有匹配的候选。若要逐篇处理范围中的所有文献，请选择「筛选后全部」。");
    notice("正在核对 " + hits.length + " 篇来源…");
    await lib.validate(opts.config, opts.scope, hits, opts.signal, opts.filters);
    if (!active()) return;
    plugin.research.open({ mode: studyMode, question, hits, profileID: model.value,
      config: opts.config, scope: opts.scope, filters: opts.filters });
    notice("已准备 " + hits.length + " 篇，尚未发送。请在研究窗口核对请求量并启动，结果保存在「研究记录」。");
  }

  async function run(kind, retry = false, studyMode = "review") {
    if (current || confirming || busy || destroyed) return;
    toggleHistory(false);
    if (limit() == null && !["index", "clear"].includes(kind)) return notice("请填写正整数上限，或切换为筛选后全部。", true);
    if (kind === "ask" && researchMode() && !projectQA()) kind = "study";
    const question = retry ? session.turns.at(-1)?.question : input.value.trim() || (kind === "study" && config.projectID ? config.projectTitle : "");
    const ask = kind === "ask";
    if ((ask || (kind === "search" && !fullRange())) && !question) return;
    let plan;
    if (ask) {
      const original = session;
      busy = true;
      try {
        plan = lib.answerContext.prepare(plugin.api, model.value, original.turns.at(-1)?.response,
          { owner: window, library: true, retry });
        if (!plan || destroyed) return;
        if (session !== original || model.value !== plan.profileID) return notice("对话或模型已变更，请重新提问。", true);
        if (plan.fresh || (retry && plan.switched)) {
          if (original.unsaved || !original.id) return notice("请先保存原对话，再切换模型。", true);
          // 新会话不继承旧的对话、预览、已锁定证据或勾选范围。跨模型重试保留原会话。
          if (plan.fresh) {
            display({ ...blank(), draft: question }, false);
            retry = false;
          } else {
            display({ ...blank(), turns: lib.history.copy(original.turns, config.libraryID),
              draft: input.value, preview: original.turns.at(-1).response }, false);
          }
        }
      } catch (error) {
        return notice(error.message || "未能核对所选模型，未发送。", true);
      } finally {
        busy = false;
      }
    }
    const turns = session.turns;
    const controller = new AbortController();
    const signal = controller.signal;
    const active = () => !destroyed && !signal.aborted;
    current = { controller, kind };
    const previous = retry ? $("messages").lastElementChild : null;
    const beforeAsk = ask && session.manual ?
      { preview: session.preview, excluded: new Set(session.excluded) } : null;
    let pending;
    $("progress").hidden = kind === "clear";
    $("progress").removeAttribute("value");
    const opts = { config, scope, mode: $("method").value, signal, limit: limit() ?? 12, filters: filters(),
      locked: [...session.locks.values()], longContext: $("long-context").checked,
      onProgress: stats => { if (active()) progress(stats); } };
    const history = (retry ? turns.slice(0, -1) : turns).slice(-12).flatMap(turn => [
      { role: "user", content: turn.question, searchQuery: turn.response.result.searchQuery },
      { role: "assistant", content: turn.response.answer, sources: turn.response.result.hits },
    ]);
    controls();
    notice("正在准备本地检索…");
    const projectID = config.projectID, libraryID = config.libraryID;
    if (projectID) plugin.projects.busy?.(libraryID, projectID, window, true);
    try {
      if (kind === "clear") {
        notice("正在清除本地索引…");
        tools.stop();
        await lib.clearIndex();
        if (!active()) return;
        for (const state of sessions.values()) {
          state.preview = researchMode() ? null : state.turns.at(-1)?.response || null;
          state.manual = false;
          state.excluded.clear();
          state.locks.clear();
        }
        sources(session.preview);
        notice("已清除本地文字、OCR 和向量索引。对话与已引用的原文片段仍保留。");
      } else if (kind === "study") {
        await prepareStudy(opts, question, studyMode, active);
      } else if (kind === "batch") {
        const result = await lib.projectBatch({ ...opts, query: config.projectTitle });
        if (!active()) return;
        sources({ result, mode: "search", query: config.projectTitle }, true);
        session.manual = !projectQA();
        syncPicks();
        notice("已准备 " + result.hits.length + " 篇，尚未发送。" +
          (result.eligible > result.hits.length ? "本批上限 " + limit() + " 篇，完成后可继续。" : "核对来源后可在研究工具中整理矩阵或综述。"));
      } else if (!ask) {
        const result = await lib.scan({ ...opts, query: kind === "index" ? "" : question,
          history: researchMode() ? [] : history, allFiltered: kind === "search" && fullRange() });
        if (!active()) return;
        sources({ result, mode: kind, query: question }, true);
        notice(kind === "index" ? "已更新所选检索方式的本地索引。" :
          researchMode() ? "已在本机准备 " + result.hits.length + " 篇，未请求模型。" +
            (result.hits.length ? (projectQA() ? "请核对来源，再点「预览提问」。" : "请核对来源，再点「预览分析」。") : "请调整筛选条件或问题。") :
          "本地检索匹配 " + result.matched + " 篇，未请求聊天服务。" + (result.hits.length ? "点击「提问」可生成回答。" : ""));
      } else {
        let selected = selection(question) || (retry ? turns.at(-1).response.result : null);
        if (projectQA() && !selected?.manual) selected = null;
        pending = newTurn(question);
        $("welcome").hidden = true;
        if (previous) previous.hidden = true;
        $("messages").append(pending.row);
        follow = true;
        bottom();
        if (!retry) setInput("");
        const response = await lib.ask({
          ...opts, selected, question, history, profileID: plan.profileID, modelKey: plan.modelKey,
          confirmProject: projectQA() ? info => confirmProject(info, signal) : null,
          onSources: result => {
            if (!active()) return;
            sources({ result, mode: "search", query: question }, !narrow.matches, !!beforeAsk);
            $("progress").hidden = true;
            notice(result.hits.length ? (projectQA() ? "正在核对本机来源，尚未发送。" : "正在生成回答，完成后核对引用…") : "未匹配到相关文献。");
          },
          onDelta: delta => {
            if (!active()) return;
            pending.content.append(delta);
            bottom();
          },
        });
        if (!active()) return;
        const turn = { question, response };
        const row = renderTurn(turn);
        sources(continued(response), false, !!response.result.manual);
        if (retry) turns.pop();
        turns.push(turn);
        previous?.remove();
        pending.row.replaceWith(row);
        pending = null;
        current.kind = "save";
        controls();
        notice(response.cited?.length ? "" : "回答中没有可核验的来源标记，请核对候选文献。");
        bottom();
        await saveSession();
      }
    } catch (error) {
      if (active()) notice(error.message || String(error), true);
    } finally {
      if (projectID) plugin.projects.busy?.(libraryID, projectID, window, false);
      if (!destroyed) {
        if (pending) {
          pending.row.remove();
          if (previous) {
            previous.hidden = false;
            sources(turns.at(-1).response);
          } else if (!input.value.trim()) setInput(question);
          if (beforeAsk) {
            sources(beforeAsk.preview, false, true);
            session.excluded = beforeAsk.excluded;
            syncPicks();
          }
          $("welcome").hidden = !!turns.length;
        }
        if (signal.aborted) notice("已停止。" + (previous ? "保留上次回答。" : ""));
        current = null;
        $("progress").hidden = true;
        controls();
        if (kind !== "study" && (!narrow.matches || $("evidence").hidden)) input.focus();
      }
    }
  }

  function confirm(kind) {
    if (current || busy) return;
    toggleHistory(false);
    if (narrow.matches) showSources(false);
    confirming = kind;
    $("confirm-text").textContent = kind === "index" ?
      "清除所有范围的文字、OCR 和向量索引？文献、对话和引用片段会保留。" :
      "删除当前对话及其本地历史记录？其他对话、文献和索引会保留。";
    $("btn-confirm").textContent = kind === "index" ? "确认清除" : "确认删除";
    controls();
    $("btn-cancel").focus();
  }

  $("btn-confirm").addEventListener("click", () => {
    const kind = confirming;
    confirming = null;
    if (kind === "index") run("clear");
    else if (kind === "chat") historyTask(async () => {
      if (session.id) await lib.history.remove(config, scope, session.id);
      if (destroyed) return;
      locationState?.set(draftKey(session.id), null);
      if (session.id) {
        locationState?.set(historyPlace() + "/" + session.id + "/top", null);
        locationState?.set(historyPlace() + "/" + session.id + "/evidence", null);
      }
      newChat();
      notice("已删除当前对话。");
    });
  });
  $("btn-cancel").addEventListener("click", () => {
    confirming = null;
    controls();
    input.focus();
  });
  $("btn-save").addEventListener("click", () => historyTask(async () => {
    await saveSession();
    if (!session.unsaved) notice("对话已保存到本机。");
  }));
  $("btn-new").addEventListener("click", () => {
    if (session.unsaved) return notice("请先重试保存当前对话。", true);
    if (session.id) saveInput();
    newChat();
  });
  $("btn-history").addEventListener("click", () => {
    if (!$("history").hidden) { toggleHistory(false); input.focus(); return; }
    historyTask(async () => {
      entries = await lib.history.list(config, scope);
      if (!destroyed) toggleHistory(true);
    });
  });
  let historyTimer;
  $("history-filter").addEventListener("input", () => {
    clearTimeout(historyTimer);
    ++historyGeneration;
    historyTimer = setTimeout(() => refreshHistory().catch(e => notice(e.message, true)), 180);
  });
  $("btn-hide-history").addEventListener("click", () => { toggleHistory(false); input.focus(); });
  const pref = "extensions.zoterodeepseek.libraryMethod";
  const method = Zotero.Prefs.get(pref, true);
  if (Object.hasOwn(labels, method)) $("method").value = method;
  function describeMethod() {
    $("method").title = {
      hybrid: "结合关键词和语义，适合研究对象与研究主题一起检索",
      semantic: "按本机向量相似度检索，保留化学式筛选",
      keyword: "只做本地文字和术语匹配，不加载向量模型",
    }[$("method").value];
  }
  describeMethod();
  $("method").addEventListener("change", () => {
    describeMethod();
    Zotero.Prefs.set(pref, $("method").value, true);
  });
  rangeMenu.addEventListener("change", () => chooseRange(rangeMenu.value));
  window.addEventListener("focus", event => {
    if (event.target === window && origin && !busy && !current && !panel.open) refreshRanges();
  });
  function rememberSources(show) {
    showSources(show);
    if (!narrow.matches) plugin.api.setPref("sourcesOpen", show);
  }
  $("btn-toggle-sources").addEventListener("click", () => {
    if (narrow.matches) toggleHistory(false);
    rememberSources($("evidence").hidden);
  });
  $("btn-hide-sources").addEventListener("click", () => rememberSources(false));
  $("btn-index").addEventListener("click", () => run("index"));
  $("btn-clear-index").addEventListener("click", () => confirm("index"));
  $("btn-clear").addEventListener("click", () => confirm("chat"));
  $("btn-stop").addEventListener("click", () => {
    if (!current) return;
    notice("正在停止…");
    current.controller.abort();
  });
  $("btn-search").addEventListener("click", () => run("search"));
  $("btn-send").addEventListener("click", () => run("ask"));
  $("btn-retry").addEventListener("click", () => run("ask", true));
  $("btn-settings").addEventListener("click", () => plugin.openPrefs());
  model.addEventListener("change", privacy);
  input.addEventListener("input", () => { saveInput(); fitInput(); controls(); });
  input.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!$("btn-send").disabled) run("ask");
  });
  for (const button of $("examples").querySelectorAll("button")) {
    button.addEventListener("click", () => { setInput(button.querySelector("span").textContent); saveInput(); });
  }
  scroll.addEventListener("scroll", () => {
    follow = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 40;
    if (session?.id && !destroyed && !current && scroll.clientHeight) {
      locationState?.set(historyPlace() + "/" + session.id + "/top", follow ? null : scroll.scrollTop);
    }
  });
  narrow.addEventListener("change", () => showSources(!narrow.matches && plugin.api.getPref("sourcesOpen", true)));
  window.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.isComposing) return;
    if (document.querySelector("dialog[open]")) return;
    if (!$("filters").hidden) return closeFilters(true);
    if (confirming) $("btn-cancel").click();
    else if (!$("history").hidden) $("btn-hide-history").click();
    else if (compact.matches && !$("projects").hidden) toggleProjects(false);
    else if (narrow.matches && !$("evidence").hidden) showSources(false);
  });
  window.addEventListener("unload", () => {
    destroyed = true;
    current?.controller.abort();
    operation?.abort();
    clearTimeout(historyTimer);
    clearTimeout(tallyTimer);
    tallyController?.abort();
    lib.vectors.release();
    Services.obs.removeObserver(projectObserver, "zds-project-change");
    Services.obs.removeObserver(profiles, "zds-profiles-changed");
  }, { once: true });
  window.__zdsShowLibrary = openRanges;
  Services.obs.addObserver(profiles, "zds-profiles-changed");
  profiles();
  showSources(!narrow.matches && plugin.api.getPref("sourcesOpen", true));
  openRanges(lib.config, true).catch(error => notice(error.message, true));
  toggleProjects(!compact.matches && plugin.api.getPref("projectsOpen", true));
})();
