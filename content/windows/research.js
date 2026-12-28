var { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");

(function () {
  const plugin = Zotero.DeepSeek;
  const engine = plugin.research;
  const args = plugin._windowArgs.get(window.name);
  plugin._windowArgs.delete(window.name);
  const $ = id => document.getElementById(id);
  const modes = {
    matrix: ["逐篇对照研究证据", "自定义要提取的项目。多篇文献还会比较一致性、潜在矛盾和证据局限。", "研究主题（可选）", "例如，比较研究方法、样本量和主要结论"],
    review: ["逐篇分析并回答问题", "逐篇提取研究手段、条件、观测、解释和局限，分批综合有依据的结果，回答问题并生成综述。", "研究问题", "请输入研究问题与关注点"],
    verify: ["逐条核对论断", "按句号或换行分为最多 12 条论断。逐篇核对支持证据、反证和实验条件，保留可回查的原文。", "待核查的论断", "粘贴需要核对的文字，每行一个论断"],
  };
  const drafts = new Map(), results = new Map();
  let mode, plan, report, request, busy = false, closed = false;
  const place = plugin.workspace;
  const main = document.querySelector("main");
  const lastReportKey = "research/last/" + args.libraryID;
  const reportKey = id => "research/position/" + args.libraryID + "/" + id;
  let recordID = args.recordID, draftKey;
  function saveDraft() {
    if (!draftKey || report || browsing || closed) return;
    const question = $("question").value;
    const fields = mode === "matrix" ? $("fields").value : undefined;
    const empty = !question && !args.question && (!fields || fields === engine.defaults.join("，"));
    place?.set(draftKey, empty ? null : { question, fields, original: args.question || "" });
  }
  function rememberPage() {
    if (!browsing && report?.id && !busy && !closed) {
      place?.set(reportKey(report.id), { page: table.current(), top: main.scrollTop });
    }
  }
  main.addEventListener("scroll", rememberPage);

  function node(name, text, className) {
    const el = document.createElement(name);
    if (text != null) el.textContent = text;
    if (className) el.className = className;
    return el;
  }

  function status(text, error = false) {
    if (closed) return;
    $("status").textContent = text;
    $("status").classList.toggle("error", error);
  }

  function actions() {
    const reviewing = !!report;
    for (const id of Object.keys(modes)) {
      $(id).setAttribute("aria-pressed", String(id === mode));
      $(id).disabled = busy || !mode || browsing;
    }
    $("history").disabled = busy;
    $("history").textContent = !browsing ? "研究记录" : mode ? "返回任务" : "刷新";
    $("history-view").hidden = !browsing;
    $("setup").hidden = browsing || reviewing;
    $("result").hidden = browsing || !reviewing;
    $("resume").hidden = browsing || busy || !reviewing || report.state === "complete";
    $("resume").textContent = report?.state === "stale" ? "重新综合" : "继续研究";
    for (const btn of document.querySelectorAll(".supplement")) btn.disabled = busy;
    $("edit").hidden = browsing || !reviewing || busy;
    for (const id of ["copy", "excel"]) {
      $(id).hidden = browsing || !reviewing || busy;
      $(id).disabled = !report?.rows.length;
    }
    $("start").hidden = browsing || reviewing;
    $("start").disabled = busy || !plan;
    $("stop").hidden = $("progress").hidden = !request;
    $("back").hidden = browsing || reviewing || !results.has(mode);
  }

  function priceLabel({ cost, currency }) {
    return cost == null ? "未设置单价" : "估算 " + currency + (cost > 0 && cost < 0.000001 ? "<0.000001" : Number(cost.toFixed(6)));
  }

  function visualNote(setting) {
    if (!setting) return "本次使用纯文字。";
    if (setting.capable !== "yes") return "模型未确认支持图片，本次使用纯文字。";
    return (setting.mode === "full" ? "全文图文精读" : "智能图文") + " · " +
      (setting.preview ? "逐篇预览图页，确认后发送。" : "已关闭图页预览，可直接发送 PDF 页面及勾选的图注。") +
      "图文解读另计请求与费用，不含在文字估算中。";
  }

  let estimateTimer;
  function refreshEstimate() {
    if (args.hits.length <= 50) return showEstimate();
    clearTimeout(estimateTimer);
    plan = null;
    $("counts").textContent = "正在估算…";
    $("destination").textContent = "";
    actions();
    estimateTimer = setTimeout(showEstimate, 180);
  }

  function showEstimate() {
    clearTimeout(estimateTimer);
    if (report || browsing || closed) return;
    plan = null;
    const fmt = n => n.toLocaleString("zh-CN");
    try {
      plan = engine.plan({ ...args, mode, profileID: $("model").value, question: $("question").value, columns: $("fields").value });
      const { input, output, count, summaries } = plan.estimate;
      const price = priceLabel(plan.estimate);
      const host = new URL(plan.task.profile.baseUrl).host;
      const extra = mode === "verify" ? plan.fields.length + " 条论断 · " : "";
      $("counts").textContent = extra + "文字部分最多 " + count + " 次请求 · 约 " + fmt(input + output) + " Token · " + price;
      $("start").textContent = plan.hits.length > 50 ? "确认分析 " + plan.hits.length + " 篇" : "确认并开始";
      $("destination").classList.toggle("warning", plan.hits.length > 50);
      $("destination").textContent = "逐篇 " + plan.hits.length + " 次" +
        (summaries ? "，分批综合最多 " + summaries + " 次" : "") + "。预计输入 " + fmt(input) + "，输出 " + fmt(output) + "。确认后将问题、所选题录、摘要与原文节选" +
        (plan.synthesize ? "及提取结果" : "") + "发送至 " + host + "。" + visualNote(plan.visualMode) + "实际用量以服务商为准。";
      status(plan.hits.length > 50 ? "尚未发送。大批量分析可能耗时较长、费用较高。可随时停止，从「研究记录」继续。" :
        "尚未发送。请确认文献范围、模型和费用。");
    } catch (error) {
      plan = null;
      $("counts").textContent = $("destination").textContent = "";
      status(error.message, true);
    }
    actions();
  }

  function profiles() {
    const current = $("model").value || args.profileID;
    const list = plugin.api.listProfiles();
    $("model").replaceChildren(...list.map(p => {
      const opt = node("option", p.name === p.model ? p.name : p.name + " · " + p.model);
      opt.value = p.id;
      return opt;
    }));
    $("model").value = list.some(p => p.id === current) ? current : plugin.api.activeProfileID();
    if (mode) showEstimate();
  }

  // 页码只限制渲染数量，任务、导出、引文和进度始终基于完整列表。
  function pages(id, label, size, render) {
    const panel = $(id), span = node("span"), total = node("span");
    const prev = node("button", "上一页"), next = node("button", "下一页");
    const field = node("input");
    field.type = "number";
    field.min = 1;
    field.setAttribute("aria-label", label + "页码");
    panel.append(span, prev, field, total, next);
    let start = 0, length = 0;
    function update(n) {
      length = n;
      panel.hidden = length <= size;
      if (panel.hidden) return;
      const count = Math.ceil(n / size);
      span.textContent = (start + 1) + "–" + Math.min(n, start + size) + " / " + n;
      prev.disabled = start === 0;
      next.disabled = start + size >= n;
      field.max = count;
      if (document.activeElement !== field) field.value = start / size + 1;
      total.textContent = "/ " + count + " 页";
    }
    function show(offset = 0, n = length) {
      const last = Math.max(0, Math.ceil(n / size) - 1);
      start = Math.min(Math.max(0, Math.floor(offset / size)), last) * size;
      field.value = start / size + 1;
      update(n);
      render(start, start + size);
    }
    function turn(offset) {
      show(offset);
      if (id === "row-pages") rememberPage();
    }
    field.onchange = () => turn((Math.floor(Number(field.value) || 1) - 1) * size);
    field.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); field.blur(); } };
    prev.onclick = () => turn(start - size);
    next.onclick = () => turn(start + size);
    return { show, update, current: () => start, visible: i => i >= start && i < start + size };
  }

  const sources = pages("source-pages", "所选文献", 20, (start, end) => {
    $("materials").replaceChildren();
    $("expand").textContent = $("source-pages").hidden ? "展开全部" : "展开本页";
    for (const hit of args.hits.slice(start, end)) {
      const item = node("details"), summary = node("summary"), info = node("div");
      info.append(node("strong", hit.title), node("small", [hit.date, hit.sourceLabel].filter(Boolean).join(" · ")));
      summary.append(node("b", "D" + hit.number), info);
      item.append(summary, node("pre", plugin.library.material(hit)));
      $("materials").append(item);
    }
  });
  const table = pages("row-pages", "证据表", 20, (start, end) => {
    $("rows").replaceChildren(...report.rows.slice(start, end).map(rowNode));
    $("table-area").scrollTop = 0;
  });
  let messages = [];
  const previewPages = pages("preview-pages", "待发送内容", 5, (start, end) => {
    $("preview-data").textContent = messages.slice(start, end).map(build => build()).join("\n\n");
    $("preview-data").scrollTop = 0;
  });

  function materials(page = 0) {
    $("count").textContent = args.hits.length;
    const pdf = args.hits.filter(h => h.passages.length).length;
    const abstract = args.hits.filter(h => !h.passages.length && h.abstract?.trim()).length;
    $("coverage").textContent = "正文节选 " + pdf + " 篇 · 仅摘要 " + abstract + " 篇 · 仅题录 " +
      (args.hits.length - pdf - abstract) + " 篇";
    sources.show(page, args.hits.length);
  }

  function setup(next) {
    if (busy) return;
    if (mode) drafts.set(mode, $("question").value);
    browsing = false;
    report = null;
    mode = next;
    document.title = engine.names[mode] + " · DeepSeek 助手";
    const [objective, description, label, placeholder] = modes[mode];
    $("objective").textContent = objective;
    $("explanation").textContent = description + (args.config?.projectTitle ?
      " 结果将关联到项目「" + args.config.projectTitle + "」。" : "");
    $("topic-title").textContent = label;
    $("question").placeholder = placeholder;
    // 绑定文库、项目、任务类型及题录顺序。新的显式问题优先于其他问题的草稿。
    const identity = recordID || JSON.stringify([args.config?.projectID, args.scope, args.config?.collectionKey,
      args.hits.map(h => h.key || h.itemID)]);
    draftKey = "research/draft/" + libraryID + "/" + mode + "/" + identity;
    const draft = place?.get(draftKey);
    const prior = draft?.original === (args.question || "") && typeof draft.question === "string";
    $("question").value = prior ? draft.question : drafts.get(mode) ?? args.question;
    if (prior && mode === "matrix" && typeof draft.fields === "string") $("fields").value = draft.fields;
    $("fieldset").hidden = mode !== "matrix";
    showEstimate();
    if (prior) status("已恢复本机草稿，尚未发送。请核对问题和文献范围。");
    main.scrollTop = 0;
  }

  function link(text, title, className, open) {
    const button = node("button", text, className);
    button.title = title;
    button.addEventListener("click", async () => {
      button.disabled = true;
      try { await open(); }
      catch (error) { status(error.message, true); }
      finally { button.disabled = false; }
    });
    return button;
  }

  function citations(el, cell) {
    for (const id of cell.refs) {
      const { hit, passage } = report.plan.refs.get(id);
      const text = "D" + hit.number + (passage ? " · 第 " + passage.page + " 页" : " · 摘要");
      const title = [hit.title, passage?.name, passage?.text || hit.abstract].filter(Boolean).join("\n");
      el.append(link(text, title, "cite", async () => {
        if (!passage) await plugin.library.openItem(hit);
        else if (!await plugin.library.openPassage(hit, passage)) status("已打开对应 PDF 页，未能精确高亮。");
      }));
    }
  }

  function rowNode(row) {
    const tr = node("tr"), first = node("td"), { hit } = row;
    first.append(link("D" + hit.number + "  " + hit.title, "在 Zotero 中查看条目", "paper", () => plugin.library.openItem(hit)),
      node("small", [hit.creators, hit.date, hit.sourceLabel].filter(Boolean).join(" · ")));
    if (row.visual) {
      const evidence = node("div");
      first.append(evidence);
      plugin.visual.mount(evidence, row.visual, hit.libraryID);
    }
    tr.append(first);
    for (const [index, cell] of row.cells.entries()) {
      const td = node("td");
      if (cell.verdict) td.append(node("strong", cell.verdict, "verdict v" + engine.verdicts.indexOf(cell.verdict)));
      td.append(node("p", cell.value, cell.refs.length ? "" : "missing"));
      if (cell.quote) td.append(node("small", "“" + cell.quote + "”"));
      citations(td, cell);
      if (cell.visual) {
        const evidence = node("div");
        td.append(evidence);
        plugin.visual.mount(evidence, cell.visual, hit.libraryID);
      }
      const retry = link("补检", "在本篇重新检索“" + report.plan.fields[index] + "”及相关原文", "supplement",
        () => preview(report.rows.indexOf(row), index));
      retry.disabled = busy;
      td.append(retry);
      tr.append(td);
    }
    return tr;
  }

  function summary() {
    const el = $("summary");
    el.replaceChildren();
    for (const section of report.sections) {
      if (!section.points.length) continue;
      el.append(node("h3", section.title));
      for (const point of section.points) {
        const p = node("p", point.value);
        citations(p, point);
        el.append(p);
      }
    }
    if (mode === "review" && el.childElementCount) {
      const used = new Set(report.sections.flatMap(s => s.points.flatMap(p => p.refs.map(id => report.plan.refs.get(id).hit.number))));
      const refs = node("details");
      refs.append(node("summary", "参考文献 · " + used.size + " 篇"));
      for (const { hit } of report.rows) {
        if (used.has(hit.number)) refs.append(node("p", engine.reference(hit)));
      }
      el.append(refs);
    }
    el.hidden = !el.childElementCount;
  }

  function updateUsage() {
    if (closed) return;
    const data = report.usage;
    $("usage").textContent = data ? plugin.usage.label(data) : "";
    $("usage").title = data ? plugin.usage.detail(data) : "";
  }

  function show(next) {
    report = next;
    const { plan, rows } = report;
    $("title").textContent = plan.question || engine.names[mode];
    $("caption").textContent = [engine.names[mode], plan.hits.length + " 篇文献", plan.task.modelLabel].join(" · ");
    $("hint").textContent = mode === "verify" ?
      "判定仅针对所选节选。逐字摘录已在本机匹配，是否支持论断仍需人工核实。仅有摘要时最多标为间接支持。" :
      "片段未找到不代表论文没有报告。点击「补检」可在本篇查找更多原文。悬停查看证据，点击页码跳回 PDF。";
    const head = node("tr");
    head.append(node("th", "文献"), ...plan.fields.map(s => node("th", s)));
    $("head").replaceChildren(head);
    const position = place?.get(reportKey(report.id));
    table.show(Number.isFinite(position?.page) ? position.page : 0, rows.length);
    summary();
    updateUsage();
    actions();
    main.scrollTop = Number.isFinite(position?.top) ? position.top : 0;
    if (report.updatedAt) place?.set(lastReportKey, report.id);
  }

  const libraryID = args.libraryID;
  let browsing = false, pending;
  function collectUsage(task, before) {
    report.usage = plugin.usage.combine([before, task.usage()].filter(Boolean));
    updateUsage();
  }

  async function syncProject(active, saved, from = 0) {
    const projectID = active.plan.config?.projectID;
    if (!projectID) return;
    try {
      if (!active.linked) {
        await plugin.projects.link(libraryID, projectID, { kind: "research", id: saved.id });
        active.linked = true;
      }
      // 以保存下来的有效证据为准，模型漏填或全部无效时保留待分析状态。
      const keys = active.rows.slice(from, active.savedLength)
        .filter(row => row.cells.some(cell => cell.refs.length)).map(row => row.hit.key);
      if (keys.length) await plugin.projects.mark(libraryID, projectID, keys);
      active.markedLength = active.savedLength;
      Services.obs.notifyObservers(null, "zds-project-change", String(libraryID));
    } catch (e) {
      if (!closed) $("usage").title = "结果已保存在研究记录中，项目未同步。" + e.message;
      Zotero.debug("[zotero-deepseek] 研究记录已保存，项目未同步 " + e.message);
    }
  }

  async function saveProgress(field) {
    const active = report;
    try {
      const increment = field && active.plan.hits.length > 50;
      const saved = increment ? await plugin.archive.appendResearch(libraryID, engine.progress(active, field)) :
        await plugin.archive.save("research", libraryID, engine.snapshot(active));
      active.updatedAt = saved.updatedAt;
      active.savedLength = active.rows.length;
      if (!increment || (field === "rows" && (active.rows.length % 25 === 0 || active.rows.length === active.plan.hits.length))) {
        await syncProject(active, saved, increment ? active.markedLength : 0);
      }
    } catch (error) {
      throw new Error("本次进度未保存。请先导出可用结果。" + error.message);
    }
  }

  function projectBusy(active) {
    const cfg = report?.plan?.config;
    if (cfg?.projectID) plugin.projects.busy?.(cfg.libraryID || args.libraryID, cfg.projectID, window, active);
  }
  async function run(resuming = false) {
    if (busy || (!resuming && (report || !plan))) return;
    busy = true;
    request = new AbortController();
    const signal = request.signal;
    $("progress").value = 0;
    $("stop").disabled = false;
    const before = resuming ? report.usage : null;
    if (resuming) {
      report.plan = plan;
      report.state = "partial";
    } else {
      report = { id: plugin.archive.newID(), plan, rows: [], sections: [], state: "partial" };
    }
    show(report);
    status("正在核对文献与附件…");
    projectBusy(true);
    try {
      // 即使第一篇尚未完成，关窗后也能找到任务。每篇写入完成再请求下一篇。
      await saveProgress();
      if (!resuming && draftKey) place?.set(draftKey, null);
      place?.set(lastReportKey, report.id);
      const result = await engine.run(plan, {
        signal, previous: report.rows,
        onProgress(done, count, message) {
          if (closed) return;
          $("progress").max = count;
          $("progress").value = done;
          status((done + 1) + " / " + count + " · " + message);
        },
        async onRow(row) {
          if (closed) return;
          report.rows.push(row);
          table.update(report.rows.length);
          if (table.visible(report.rows.length - 1)) $("rows").append(rowNode(row));
          collectUsage(plan.task, before);
          await saveProgress("rows");
        },
        async onSummary() {
          if (closed) return;
          collectUsage(plan.task, before);
          await saveProgress("summaries");
        },
      });
      if (closed) return;
      report.sections = result.sections;
      report.state = "complete";
      collectUsage(plan.task, before);
      summary();
      await saveProgress();
      if (plan.synthesize && $("summary").hidden) status("已保存逐篇提取结果，未获得带有效来源的综合结论。请核对所选原文。", true);
      else if (mode === "verify" && report.rows.every(r => r.cells.every(c => !c.refs.length))) {
        status("已保存本次结果。没有可逐字匹配的证据，请核查原文或扩大检索范围。");
      } else status("已完成 " + report.rows.length + " 篇。结果已保存到本机「研究记录」。");
    } catch (error) {
      if (report.plan.hits.length > 50 && report.linked && report.savedLength > report.markedLength) {
        await syncProject(report, report, report.markedLength);
      }
      if (!closed) {
        collectUsage(plan.task, before);
        status((signal.aborted ? "已停止。" : (error.message || String(error)) + " ") +
          "已完成 " + report.rows.length + " 篇。" + (report.rows.length ? "可导出当前结果。" : ""), !signal.aborted);
      }
    } finally {
      projectBusy(false);
      busy = false;
      request = null;
      if (!closed) {
        report.status = $("status").textContent;
        results.set(mode, report);
        actions();
      }
    }
  }

  // 补检或续跑前重新取当前模型，并展示本次实际发送的资料和地址。
  async function preview(row, column) {
    if (busy || !report) return;
    busy = true;
    request = new AbortController();
    const signal = request.signal;
    const cell = row != null;
    $("progress").removeAttribute("value");
    $("stop").disabled = false;
    actions();
    try {
      const original = report.plan;
      const next = engine.plan({
        ...original, profileID: $("model").value, columns: original.fields.join("，"), completed: report.rows.length,
      });
      let count, prompt, label;
      if (cell) {
        status("正在本机补检这一篇的正文、图注和补充材料…");
        const prepared = await engine.prepareCell(next, row, column, signal);
        plugin.library.check(signal);
        pending = { next, prepared };
        label = "补检 · 文献 " + next.hits[row].number + " · " + next.fields[column];
        count = 1;
        messages = [() => prepared.job.user];
        prompt = (prepared.added ? "本机补充 " + prepared.added + " 个原文片段。" : "本机没有新的片段，可只重试此格。") +
          "文字范围限于这篇文献的所列资料。已有证据只会被通过原句核验的结果替换。" +
          (next.synthesize ? "修改后原综合结论将清除，可单独重新综合。" : "");
      } else {
        const done = report.rows.length, remaining = next.jobs.length - done;
        count = next.estimate.count - done;
        messages = Array.from({ length: remaining }, (_, i) => () => next.jobs[done + i].user);
        // 仅展开即将使用的已有证据。未完成的批次会在继续研究后才产生新内容。
        for (const step of next.steps.slice(next.summaries.length)) {
          if (step.children) {
            const ready = step.children.filter(i => i < next.summaries.length);
            if (ready.length) messages.push(() => engine.synthesis(next, [], ready.map(i => next.summaries[i])).user);
          } else if (step.start < done) {
            messages.push(() => engine.synthesis(next, report.rows.slice(step.start, step.end)).user);
          }
        }
        label = remaining ? "继续研究" : "重新综合";
        prompt = "保留 " + done + " 篇已提取结果，继续处理 " + remaining + " 篇。" +
          (next.summaries.length ? "复用 " + next.summaries.length + " 批已保存的综合结果。" : "") +
          (next.synthesize ? "综合时会发送所需的已提取结果及新增证据。" : "");
        pending = { next };
      }
      $("preview-heading").textContent = label;
      $("preview-info").textContent = next.task.modelLabel + " · " + next.task.profile.baseUrl +
        " · 文字部分最多 " + count + " 次请求" + (cell ? "" : " · " + priceLabel(next.estimate)) + "，可能产生费用。";
      $("preview-note").textContent = prompt + (cell || next.hits.length > report.rows.length ? visualNote(next.visualMode) : "");
      previewPages.show(0, messages.length);
      $("preview-data").parentElement.open = false;
      $("confirm").textContent = cell ? "确认发送并补检" : "确认发送并继续";
      $("preview").showModal();
      status("请核对待发送的证据和模型。");
    } catch (error) {
      status(signal.aborted ? "已停止。" : error.message, !signal.aborted);
    } finally {
      request = null;
      busy = false;
      if (!closed) actions();
    }
  }

  async function applyPreview() {
    if (!pending || busy) return;
    const { next, prepared } = pending;
    pending = null;
    $("preview").close();
    if (!prepared) {
      plan = next;
      return run(true);
    }
    busy = true;
    request = new AbortController();
    $("stop").disabled = false;
    actions();
    status("正在单独核对所选单元格…");
    const before = report.usage;
    projectBusy(true);
    try {
      const cell = await engine.extractCell(prepared, request.signal);
      if (closed) return;
      collectUsage(next.task, before);
      const changed = engine.replaceCell(report, prepared, cell);
      if (changed) {
        const row = report.rows[prepared.rowIndex];
        if (table.visible(prepared.rowIndex)) {
          $("rows").children[prepared.rowIndex - table.current()].replaceWith(rowNode(row));
        }
        summary();
        args.hits = report.plan.hits;
        materials(sources.current());
      }
      await saveProgress();
      const msg = changed ? (cell.refs.length ? "已核对原文并更新此格。" : "补检结果为“" + cell.value + "”。") +
        (report.state === "stale" ? "原综合结论已清除，可重新综合。" : "已保存。") :
        "补检结果为“" + cell.value + "”，已保留原有证据。";
      status(msg);
    } catch (error) {
      status(request.signal.aborted ? "已停止，保留原有结果。" : error.message, !request.signal.aborted);
    } finally {
      projectBusy(false);
      request = null;
      busy = false;
      if (!closed) {
        report.status = $("status").textContent;
        actions();
      }
    }
  }

  async function history() {
    if (busy) return;
    browsing = busy = true;
    actions();
    const list = $("history-list");
    list.replaceChildren();
    status("正在读取本机研究记录…");
    try {
      const records = await plugin.archive.list("research", libraryID);
      if (closed) return;
      const latest = place?.get(lastReportKey);
      for (const entry of records) {
        const row = node("div", null, "record");
        const open = link(entry.title, "查看已保存的任务", "record-open", () => restore(entry.id));
        open.append(node("small", (latest === entry.id ? "上次查看 · " : "") +
          new Date(entry.updatedAt).toLocaleString("zh-CN") + " · " + entry.status));
        const remove = link("删除", "删除此条本机记录", "record-remove", async () => {
          if (busy || !window.confirm("删除这条研究记录与已保存的结果？不会修改 Zotero 文献。")) return;
          busy = true;
          try {
            await plugin.archive.remove("research", libraryID, entry.id, entry.updatedAt);
            place?.set(reportKey(entry.id), null);
            if (place?.get(lastReportKey) === entry.id) place.set(lastReportKey, null);
            for (const kind of Object.keys(modes)) place?.set("research/draft/" + libraryID + "/" + kind + "/" + entry.id, null);
            for (const [key, item] of results) if (item.id === entry.id) results.delete(key);
            if (report?.id === entry.id) report = null;
          } finally { busy = false; }
          await history();
        });
        row.append(open, remove);
        list.append(row);
      }
      if (!records.length) list.append(node("p", "还没有研究记录。请从文献库问答中勾选来源，再启动研究。", "sub"));
      status(records.skipped ? "部分记录无法读取，已保留原文件。" : "打开历史不会请求模型，只有确认继续或补检后才会发送。", !!records.skipped);
    } catch (error) { status(error.message, true); }
    finally { busy = false; if (!closed) actions(); }
  }

  async function restore(id) {
    if (busy) return;
    busy = true;
    actions();
    try {
      const record = await plugin.archive.load("research", libraryID, id);
      if (!record) throw new Error("记录已移除，请刷新。");
      const saved = engine.restore(record, libraryID);
      if (closed) return;
      recordID = saved.id;
      mode = saved.plan.mode;
      plan = saved.plan;
      drafts.clear();
      results.clear();
      Object.assign(args, { mode, question: plan.question, profileID: plan.task.id, hits: plan.hits,
        config: plan.config, scope: plan.scope, filters: plan.filters });
      report = saved;
      browsing = false;
      $("model").value = args.profileID;
      profiles();
      materials();
      $("fields").value = mode === "matrix" ? plan.fields.join("，") : engine.defaults.join("，");
      $("question").value = plan.question;
      document.title = engine.names[mode] + " · DeepSeek 助手";
      results.set(mode, saved);
      show(saved);
      saved.status = record.status + "。来自本机研究记录。";
      status(saved.status);
    } finally { busy = false; if (!closed) actions(); }
  }

  async function exportExcel() {
    if (busy || !report?.rows.length) return;
    busy = true;
    actions();
    try {
      const { FilePicker } = ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");
      const picker = new FilePicker();
      picker.init(window, "保存 Excel 工作簿", picker.modeSave);
      picker.defaultString = engine.names[mode] + ".xlsx";
      picker.defaultExtension = "xlsx";
      picker.appendFilter("Excel 工作簿", "*.xlsx");
      const result = await picker.show();
      if (closed || result === picker.returnCancel || !picker.file) return;
      const path = /\.xlsx$/i.test(picker.file) ? picker.file : picker.file + ".xlsx";
      await engine.writeExcel(path, engine.workbook(report.plan, report.rows, report.sections),
        path === picker.file && result === picker.returnReplace);
      status("已保存 Excel 工作簿。");
    } catch (error) {
      status("导出失败，请检查文件路径及写入权限。" + error.message, true);
    } finally {
      busy = false;
      if (!closed) actions();
    }
  }

  for (const id of Object.keys(modes)) $(id).addEventListener("click", () => setup(id));
  $("fields").value = engine.defaults.join("，");
  $("reset").addEventListener("click", () => { $("fields").value = engine.defaults.join("，"); saveDraft(); showEstimate(); });
  $("model").addEventListener("change", showEstimate);
  for (const field of ["question", "fields"]) $(field).addEventListener("input", () => {
    saveDraft();
    refreshEstimate();
  });
  $("edit").addEventListener("click", () => setup(mode));
  $("back").addEventListener("click", () => { show(results.get(mode)); status(report.status); });
  $("start").addEventListener("click", () => run());
  $("resume").addEventListener("click", () => preview());
  $("confirm").addEventListener("click", applyPreview);
  $("cancel").addEventListener("click", () => $("preview").close());
  $("preview").addEventListener("close", () => {
    messages = [];
    if (pending) status("已取消，未发送。");
    pending = null;
  });
  $("history").addEventListener("click", () => {
    if (!browsing || !mode) return history();
    browsing = false;
    if (report) { actions(); status(report.status || ""); }
    else setup(mode);
  });
  $("stop").addEventListener("click", () => { $("stop").disabled = true; request?.abort(); });
  $("expand").addEventListener("click", () => {
    const list = [...$("materials").children], open = list.some(el => !el.open);
    list.forEach(el => { el.open = open; });
    $("expand").textContent = (open ? "收起" : "展开") + ($("source-pages").hidden ? "全部" : "本页");
  });
  $("usage").addEventListener("click", () => plugin.openPrefs("usage"));
  $("copy").addEventListener("click", () => {
    Zotero.Utilities.Internal.copyTextToClipboard(engine.markdown(report.plan, report.rows, report.sections));
    status("已复制 Markdown 和来源。");
  });
  $("excel").addEventListener("click", exportExcel);
  window.addEventListener("unload", () => {
    closed = true;
    clearTimeout(estimateTimer);
    request?.abort();
    Services.obs.removeObserver(profiles, "zds-profiles-changed");
  }, { once: true });
  Services.obs.addObserver(profiles, "zds-profiles-changed");
  profiles();
  if (args.mode) { materials(); setup(args.mode); }
  else if (args.recordID) restore(args.recordID).catch(e => history().then(() => status(e.message, true)));
  else history();
})();
