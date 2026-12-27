/* 在当前文库本机选择整篇文献。所有勾选只在确认后才返回给范围菜单。 */
window.zdsPickPapers = function ({ libraryID, initial = [], collections = [], group, naming, saveGroup }) {
  const { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");
  const size = 40;
  const rows = [], chosen = new Map();
  let matches = [], page = 0, timer, allowed = null, ready = false, result = null;
  const normalize = text => text.normalize("NFKC").toLowerCase();
  function add(parent, tag, id, text) {
    const el = document.createElement(tag);
    if (id) el.id = "pp-" + id;
    if (text) el.textContent = text;
    parent.append(el);
    return el;
  }
  function button(parent, id, text, action) {
    const el = add(parent, "button", id, text);
    el.type = "button";
    el.addEventListener("click", action);
    return el;
  }

  const dialog = document.createElement("dialog");
  dialog.id = "paper-picker";
  dialog.setAttribute("aria-labelledby", "pp-title");
  const header = add(dialog, "header");
  add(header, "h2", "title", group ? "编辑文献组" : naming ? "新建文献组" : "选择文献");
  const help = add(header, "p", "help", "按整篇文献选择，包含其 PDF 附件。可跨分类或搜索结果勾选。");
  const name = add(header, "input", "name");
  name.hidden = !saveGroup;
  name.type = "text";
  name.maxLength = 80;
  name.value = group?.title || "";
  name.placeholder = naming || group ? "文献组名称" : "可选 · 填写名称，将此次选择保存为文献组";
  name.setAttribute("aria-label", name.placeholder);
  const warning = add(header, "p", "warning");
  warning.setAttribute("role", "alert");
  if (group?.missing) warning.textContent = "有 " + group.missing + " 篇文献已失效，已取消勾选。保存后将从组中移除。";
  const filters = add(header, "div", "filters");
  const folder = add(filters, "select", "folder");
  folder.setAttribute("aria-label", "筛选分类，包含子分类");
  folder.hidden = !collections.length;
  add(folder, "option", "", "全部分类").value = "";
  for (const { id, label } of collections) add(folder, "option", "", label).value = id;
  const search = add(filters, "input", "search");
  search.type = "search";
  search.placeholder = "搜索标题、作者、年份或 DOI";
  search.setAttribute("aria-label", search.placeholder);
  const tools = add(header, "div", "tools");
  const selectedLabel = add(tools, "label");
  const selected = add(selectedLabel, "input", "selected");
  selected.type = "checkbox";
  selectedLabel.append("仅看已选");
  const count = add(tools, "strong", "count");
  count.setAttribute("aria-live", "polite");
  const all = button(tools, "page-all", "全选本页", () => {
    for (const row of matches.slice(page * size, (page + 1) * size)) chosen.set(row.id, row.key);
    render();
  });
  const clear = button(tools, "clear", "清空选择", () => {
    chosen.clear();
    selected.checked = false;
    filter();
  });
  const list = add(dialog, "section", "list");
  list.setAttribute("aria-label", "文献列表");
  const footer = add(dialog, "footer");
  const status = add(footer, "span", "status", "正在读取本机题录…");
  status.setAttribute("role", "status");
  const prev = button(footer, "prev", "上一页", () => { page--; render(); });
  const next = button(footer, "next", "下一页", () => { page++; render(); });
  button(footer, "cancel", "取消", () => dialog.close());
  let saving = false;
  dialog.addEventListener("cancel", e => { if (saving) e.preventDefault(); });
  const ok = button(footer, "ok", "确定范围", async () => {
    const items = [];
    for (const [id, key] of chosen) {
      const item = Zotero.Items.get(id);
      if (!available(item) || item.key !== key) {
        status.textContent = "条目已变化，请重新打开选择窗口。";
        return;
      }
      items.push({ id, key });
    }
    if (!items.length) return;
    if (saveGroup && (group || naming || name.value.trim())) {
      saving = true;
      dialog.inert = true;
      try {
        await saveGroup(name.value, items);
      } catch (error) {
        warning.textContent = error.message || "无法保存文献组，请重试。";
        return;
      } finally {
        dialog.inert = false;
        saving = false;
      }
    }
    result = items;
    dialog.close();
  });

  function available(item) {
    return item && !item.deleted && !item.parentItemID && item.libraryID === libraryID &&
      (item.isRegularItem() || item.isPDFAttachment());
  }
  function update() {
    count.textContent = "已选 " + chosen.size + " 篇";
    clear.disabled = !ready || !chosen.size;
    ok.disabled = clear.disabled || (!!(naming || group) && !name.value.trim());
    ok.textContent = group || naming || name.value.trim() ? "保存并使用" : "确定范围";
    all.disabled = !matches.length || selected.checked;
    prev.disabled = !page;
    next.disabled = (page + 1) * size >= matches.length;
  }
  function render() {
    const start = page * size;
    const subset = matches.slice(start, start + size);
    status.textContent = matches.length ? (start + 1) + "–" + (start + subset.length) + " / " + matches.length + " 篇" : "0 篇";
    const frag = document.createDocumentFragment();
    if (!subset.length) add(frag, "p", "empty", !rows.length ? "此文库没有可选的文献。" :
      selected.checked ? "当前筛选中没有已选文献。" : "没有匹配的文献，请调整搜索词或分类。");
    for (const row of subset) {
      const label = add(frag, "label");
      label.className = "pp-row";
      label.dataset.id = row.id;
      const box = add(label, "input");
      box.type = "checkbox";
      box.checked = chosen.has(row.id);
      box.addEventListener("change", () => {
        if (box.checked) chosen.set(row.id, row.key);
        else chosen.delete(row.id);
        if (selected.checked) filter(false);
        else update();
      });
      const text = add(label, "span");
      add(text, "strong", "", row.title);
      if (row.meta) add(text, "small", "", row.meta);
      label.title = [row.title, row.meta].filter(Boolean).join("\n");
    }
    list.replaceChildren(frag);
    list.scrollTop = 0;
    update();
  }
  function filter(reset = true) {
    clearTimeout(timer);
    if (!ready) return;
    const terms = normalize(search.value).trim().split(/\s+/).filter(Boolean);
    matches = rows.filter(row => (!allowed || allowed.has(row.id)) && (!selected.checked || chosen.has(row.id)) &&
      terms.every(term => row.search.includes(term)));
    page = reset ? 0 : Math.max(0, Math.min(page, Math.ceil(matches.length / size) - 1));
    render();
  }
  folder.addEventListener("change", () => {
    allowed = null;
    if (folder.value) {
      const root = Zotero.Collections.get(Number(folder.value));
      const target = collections.find(entry => entry.id === Number(folder.value));
      allowed = new Set();
      const stack = root && root.key === target?.key ? [root] : [];
      const seen = new Set();
      while (stack.length) {
        const c = stack.pop();
        if (!c || c.deleted || c.libraryID !== libraryID || seen.has(c.id)) continue;
        seen.add(c.id);
        for (const id of c.getChildItems(true)) allowed.add(id);
        stack.push(...c.getChildCollections());
      }
    }
    filter();
  });
  name.addEventListener("input", update);
  selected.addEventListener("change", () => filter());
  search.addEventListener("input", () => {
    clearTimeout(timer);
    all.disabled = true;
    timer = setTimeout(filter, 100);
  });
  dialog.addEventListener("keydown", e => {
    e.stopPropagation();
    if (e.key === "Enter" && e.target === search && !e.isComposing) filter();
  });

  async function load() {
    const library = Zotero.Libraries.get(libraryID);
    if (!library || !["user", "group"].includes(library.libraryType)) throw new Error("文库不可用。");
    await library.waitForDataLoad("item");
    if (!dialog.open) return;
    const items = await Zotero.Items.getAll(libraryID, true, false);
    if (!dialog.open) return;
    const preselect = new Set();
    for (const { id, key } of initial) {
      const item = Zotero.Items.get(id);
      if (item && !item.deleted && item.libraryID === libraryID && item.key === key) {
        preselect.add(item.parentItemID || item.id);
      }
    }
    let last = Date.now();
    for (const item of items) {
      if (!available(item)) continue;
      const { id, key } = item;
      const title = item.getField("title") || (item.isPDFAttachment() && item.attachmentFilename) || "未命名文献";
      const authors = item.getCreators().map(c => [c.lastName || c.name, c.firstName].filter(Boolean).join(" ")).join(", ");
      const year = String(item.getField("year") || item.getField("date")).match(/\d{4}/)?.[0] || "";
      const meta = [year, authors, item.getField("DOI")].filter(Boolean).join(" · ");
      rows.push({ id, key, title, meta, search: normalize(title + " " + meta) });
      if (preselect.has(id)) chosen.set(id, key);
      if (Date.now() - last > 30) {
        status.textContent = "已读取 " + rows.length + " 篇题录…";
        await new Promise(resolve => setTimeout(resolve, 0));
        if (!dialog.open) return;
        last = Date.now();
      }
    }
    help.title = library.name;
    ready = true;
    filter();
  }

  update();
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.addEventListener("close", () => {
      clearTimeout(timer);
      dialog.remove();
      resolve(result);
    }, { once: true });
    dialog.showModal();
    (naming ? name : search).focus();
    load().catch(error => {
      if (!dialog.open) return;
      status.textContent = "无法读取文献";
      add(list, "p", "empty", error.message || "请关闭窗口重试。");
    });
  });
};
