/* 左侧科研项目树。展开项目只供浏览，点击“用于问答”才切换本次检索范围。 */
var ZDSProjectsView = (function () {
  const types = { papers: "关联文献", chat: "历史对话", matrix: "证据矩阵", vision: "收藏图表",
    review: "研究综述", verify: "引文核查" };
  const icons = {
    folder: "M3 18V6a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z M3 10h18",
    papers: "M8 3h8l4 4v10H8zM4 7v14h12M15 3v5h5M11 12h6",
    chat: "M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 3v-3a2 2 0 0 1-1-2V6a2 2 0 0 1 2-2ZM7 9h10M7 13h6",
    matrix: "M3 4h18v16H3zM3 10h18M9 10v10m6-10v10",
    vision: "M3 4h18v16H3zM3 16l5-5 6 6 3-3 4 4M17 9a2 2 0 1 0-4 0a2 2 0 1 0 4 0",
    review: "M5 3h14v18H5zM9 8h6m-6 4h6m-6 4h3",
    verify: "M16 9a7 7 0 1 1-14 0a7 7 0 0 1 14 0ZM14 14l7 7M6 9l2 2 4-4",
    arrow: "M9 6l6 6-6 6", edit: "M4 16 16 4l4 4L8 20l-5 1zM13 7l4 4",
    add: "M5 12h14M12 5v14", close: "M6 6l12 12M6 18 18 6",
  };
  function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.classList.add("pj-" + name + "-icon");
    const path = document.createElementNS(svg.namespaceURI, "path");
    path.setAttribute("d", icons[name]);
    svg.append(path);
    return svg;
  }
  function el(parent, tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    parent.append(node);
    return node;
  }

  return class ZDSProjectsView {
    constructor(plugin, root, callbacks) {
      this.plugin = plugin;
      this.store = plugin.projects;
      this.root = root;
      this.cb = callbacks;
      this.generation = 0;
      this.entries = [];
      this.active = null;
      const header = el(root, "header", "pj-head");
      el(header, "h2", "", "研究项目");
      this.btn(header, "#pj-new", "新建项目", () => this.edit(), "add");
      this.btn(header, "#pj-close", "关闭研究项目", () => this.cb.close(), "close");
      this.search = el(root, "input", "pj-search");
      this.search.type = "search";
      this.search.placeholder = "搜索项目";
      this.search.setAttribute("aria-label", this.search.placeholder);
      this.search.addEventListener("input", () => this.render());
      this.tree = el(root, "div", "pj-tree");
      this.status = el(root, "p", "pj-status");
      this.status.setAttribute("role", "status");
      this.foot = el(root, "footer", "pj-footer", "本机保存 · 按文库管理");
    }

    btn(parent, name, text, fn, symbol) {
      const b = el(parent, "button", name.startsWith("#") ? "" : name);
      if (name.startsWith("#")) b.id = name.slice(1);
      b.type = "button";
      if (symbol) {
        b.append(icon(symbol));
        b.setAttribute("aria-label", text);
        b.title = text;
      } else b.textContent = text;
      b.addEventListener("click", async () => {
        if (b.id !== "pj-close" && !b.closest("dialog") && this.cb.locked?.()) return this.message("请先完成或停止当前任务。", true);
        this.message("");
        try { await fn(); }
        catch (e) {
          const error = e.message || "无法更新研究项目。";
          if (b.closest("dialog")?.open) b.closest("dialog").querySelector(".pj-error").textContent = error;
          else this.message(error, true);
        }
      });
      return b;
    }

    message(text, error = false) {
      this.status.textContent = text;
      this.status.classList.toggle("error", error);
      if (text && this.root.hidden) this.cb.notice(text, error);
    }

    async setLibrary(libraryID) {
      const changed = libraryID !== this.libraryID;
      if (changed) {
        this.libraryID = libraryID;
        this.entries = [];
        this.active = null;
        this.section = "";
        this.search.value = "";
        this.tree.replaceChildren();
        this.message("");
        this.dialog?.close();
      }
      await this.refresh(changed ? this.cb.currentProject?.() || undefined : undefined);
    }

    async refresh(id = this.active?.id) {
      const epoch = ++this.generation;
      const libraryID = this.libraryID;
      if (!libraryID) return;
      try {
        const entries = await this.store.list(libraryID);
        const project = id && entries.some(item => item.id === id) ? await this.store.load(libraryID, id) : null;
        if (epoch !== this.generation) return;
        this.entries = entries;
        this.active = project;
        this.render();
        if (entries.skipped) this.message("部分项目无法读取，原文件已保留。", true);
      } catch (e) {
        if (epoch === this.generation) this.message(e.message || "读取项目失败。", true);
      }
    }

    render() {
      const before = this.tree.scrollTop;
      this.tree.replaceChildren();
      this.search.hidden = this.entries.length < 5 && !this.search.value;
      this.foot.hidden = !this.entries.length;
      this.root.querySelector("#pj-new").hidden = !this.entries.length;
      if (!this.entries.length) {
        const empty = el(this.tree, "section", "pj-empty");
        const art = el(empty, "div", "pj-art");
        art.append(icon("review"), icon("folder"));
        el(empty, "h3", "", "创建第一个研究项目");
        el(empty, "p", "", "跨分类整理文献，把对话、图表和研究结果集中在一起。");
        const add = this.btn(empty, "#pj-new-empty", "新建项目", () => this.edit());
        add.prepend(icon("add"));
        return;
      }
      const normalize = s => s.normalize("NFKC").trim().toLowerCase();
      const q = normalize(this.search.value);
      for (const entry of this.entries.filter(p => normalize(p.title).includes(q))) {
        const expanded = entry.id === this.active?.id;
        const current = entry.id === this.cb.currentProject?.();
        const line = el(this.tree, "div", "pj-row");
        const label = this.btn(line, "pj-title", "", async () => {
          this.section = "";
          await this.refresh(expanded ? null : entry.id);
          if (!expanded) this.tree.querySelector('.pj-title[aria-expanded="true"]')?.scrollIntoView({ block: "nearest" });
        });
        label.dataset.id = entry.id;
        label.title = entry.title;
        label.setAttribute("aria-expanded", String(expanded));
        label.setAttribute("aria-current", String(current));
        label.append(icon("arrow"), icon("folder"));
        el(label, "span", "", entry.title);
        if (current) el(label, "small", "pj-current", "当前");
        if (expanded) {
          this.btn(line, "#pj-edit", "管理项目", () => this.edit(this.active), "edit");
          this.branch(this.active);
        }
      }
      if (!this.tree.children.length) el(this.tree, "p", "pj-hint", "没有匹配的项目。");
      this.tree.scrollTop = before;
    }

    branch(project) {
      const { selection, pending, links } = project;
      const div = el(this.tree, "section", "pj-branch");
      if (project.missing) el(div, "p", "pj-hint", project.missing + " 篇文献已失效，请编辑关联文献。");
      for (const [kind, label] of Object.entries(types)) {
        const items = kind === "papers" ? selection : links.filter(link => link.kind === kind);
        const row = el(div, "div", "pj-row");
        const toggle = this.btn(row, "pj-type", "", () => {
          this.section = this.section === kind ? "" : kind;
          this.render();
        });
        toggle.append(icon(kind));
        el(toggle, "span", "", label);
        el(toggle, "small", "", String(items.length));
        toggle.dataset.kind = kind;
        toggle.setAttribute("aria-expanded", String(this.section === kind));
        if (kind === "papers") {
          this.btn(row, "#pj-edit-papers", "编辑关联文献", () => this.pick(project), "add");
        } else if (kind === "chat") {
          this.btn(row, "#pj-add-chat", "关联当前对话", () => this.addChat(project), "add");
        } else {
          const b = this.btn(row, "pj-add", "从本机记录添加" + label, () => this.addRecord(project, kind), "add");
          b.dataset.kind = kind;
        }
        if (kind === this.section) this.details(div, kind, items, project);
      }

      if (selection.length) {
        const progress = el(div, "div", "pj-progress");
        const complete = selection.length - pending.length;
        el(progress, "span", "", "已分析 " + complete + " / " + selection.length + " 篇");
        const meter = el(progress, "progress");
        meter.max = selection.length;
        meter.value = complete;
        meter.setAttribute("aria-label", "研究进度");
      }
      this.btn(div, "#pj-discover", "AI 选文", () => this.cb.discover(project)).title = "从整个文献库查找可加入本项目的文献";
      const buttons = el(div, "div", "pj-actions");
      if (!selection.length) {
        this.btn(buttons, "#pj-start", "选择关联文献", () => this.pick(project)).prepend(icon("add"));
      } else {
        const use = async onlyNew => {
          const fresh = await this.store.load(project.libraryID, project.id);
          if (fresh.updatedAt !== project.updatedAt || fresh.missing !== project.missing) {
            await this.refresh(project.id);
            return this.message("项目有变化，已刷新。请核对后重新选择。");
          }
          await this.cb.select(fresh, onlyNew ? fresh.pending : fresh.selection, onlyNew);
          this.render();
        };
        this.btn(buttons, "#pj-use", "用于问答", () => use(false));
        const next = this.btn(buttons, "#pj-increment", pending.length ? "仅新增 " + pending.length + " 篇" : "无新增", () => use(true));
        next.disabled = !pending.length;
        next.title = "仅选择尚未完成研究的文献，核对后再分析";
      }
    }

    details(parent, kind, items, project) {
      const list = el(parent, "div", "pj-details");
      if (kind === "papers") {
        this.btn(list, "#pj-add-picked", "＋ 导入已勾选来源", () => this.addPicked(project));
        for (const { id, key } of items) {
          const paper = Zotero.Items.get(id);
          const title = paper?.getField("title") || "未命名文献";
          const b = this.btn(list, "pj-paper", title, () => this.plugin.library.openItem({
            itemID: id, libraryID: project.libraryID, key,
          }));
          b.title = title;
        }
        if (items.length) this.btn(list, "#pj-reset", "移除全部关联文献", () => this.confirm(project, true));
      } else if (!items.length) {
        el(list, "p", "pj-hint", kind === "chat" ? "点 ＋ 关联当前已保存的对话。" : "点 ＋ 从本机记录添加。");
      } else for (const link of items) {
        const row = el(list, "div", "pj-row");
        const label = link.title.replace(/^(证据矩阵|深度研究|引文核查) · /, "");
        const b = this.btn(row, "pj-link", label, async () => {
          if (kind === "chat") await this.cb.openChat(project, link);
          else await this.cb.openRecord(kind === "vision" ? "vision" : "research", link.id);
        });
        b.title = link.title;
        b.dataset.id = link.id;
        this.btn(row, "pj-unlink", "解除关联，保留原记录", async () => {
          await this.store.unlink(project.libraryID, project.id, link);
          await this.refresh(project.id);
          this.message("已解除关联，原记录仍保留。");
        }, "close");
      }
    }

    async changed(project, previous) {
      if ((project || previous).libraryID !== this.libraryID) return;
      this.search.value = "";
      if (!previous || !project) this.section = "";
      await this.refresh(project?.id || null);
      await this.cb.onChange?.(project, previous);
      this.render();
    }

    async pick(project) {
      const libraryID = project.libraryID;
      const collections = await this.plugin.library.collectionRanges(libraryID);
      if (libraryID !== this.libraryID) return;
      const selection = await window.zdsPickPapers({ libraryID, collections, initial: project.selection });
      if (!selection || libraryID !== this.libraryID) return;
      const next = await this.store.save(libraryID, { ...project, selection });
      await this.changed(next, project);
    }

    picked(libraryID) {
      return (this.cb.picked?.() || []).filter(h => h.libraryID === libraryID).map(h => ({ id: h.itemID, key: h.key }));
    }

    async addPicked(project) {
      const imported = this.picked(project.libraryID);
      if (!imported.length) return this.message("请先在来源栏勾选文献。", true);
      const next = await this.store.save(project.libraryID, { ...project, selection: [...project.selection, ...imported] });
      await this.changed(next, project);
      this.message("已导入勾选来源，合计 " + next.selection.length + " 篇。");
    }

    async addChat(project) {
      const chat = this.cb.currentChat?.();
      if (!chat) return this.message("请先打开一段已保存的对话。", true);
      await this.store.link(project.libraryID, project.id, { ...chat, kind: "chat" });
      this.section = "chat";
      await this.refresh(project.id);
    }

    modal(title, libraryID) {
      const dialog = this.dialog = el(document.body, "dialog", "pj-dialog");
      dialog.setAttribute("aria-label", title);
      el(dialog, "h2", "", title);
      const content = el(dialog, "section", "pj-content");
      const status = el(dialog, "p", "pj-error");
      status.setAttribute("role", "alert");
      const footer = el(dialog, "footer");
      this.btn(footer, "#pj-cancel", "取消", () => dialog.close());
      dialog.addEventListener("close", () => {
        dialog.remove();
        if (this.dialog === dialog) this.dialog = null;
      }, { once: true });
      const confirm = async action => {
        if (libraryID !== this.libraryID || !dialog.open || dialog.inert) return;
        dialog.inert = true;
        try {
          await action();
          dialog.close();
        } finally { dialog.inert = false; }
      };
      dialog.showModal();
      return { dialog, content, footer, confirm };
    }

    edit(project = null) {
      const libraryID = this.libraryID;
      const { dialog, content, footer, confirm } = this.modal(project ? "管理项目" : "新建研究项目", libraryID);
      const name = el(content, "input");
      name.id = "pj-name";
      name.type = "text";
      name.maxLength = 80;
      name.placeholder = "项目名称，如 城市绿地与夏季降温";
      name.setAttribute("aria-label", "项目名称");
      name.value = project?.title || "";
      let checkbox;
      const hits = this.picked(libraryID);
      if (!project && hits.length) {
        const label = el(content, "label");
        checkbox = el(label, "input");
        checkbox.type = "checkbox";
        label.append("导入来源栏已勾选的 " + hits.length + " 篇文献");
      } else if (!project) el(content, "p", "pj-hint", "创建后可跨分类添加文献，或导入勾选的来源。");
      if (project) {
        const remove = this.btn(footer, "#pj-delete", "删除项目", () => {
          dialog.close();
          dialog.remove();
          this.confirm(project, false);
        });
        footer.prepend(remove);
      }
      const ok = this.btn(footer, "#pj-confirm", project ? "保存" : "创建项目", () => confirm(async () => {
        const next = await this.store.save(libraryID, {
          id: project?.id, updatedAt: project?.updatedAt, title: name.value, selection: checkbox?.checked ? hits : undefined,
        });
        await this.changed(next, project);
      }));
      name.addEventListener("keydown", e => {
        if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); ok.click(); }
      });
      name.focus();
      name.select();
    }

    confirm(project, reset) {
      const { content, footer, confirm } = this.modal(reset ? "移除关联文献？" : "删除项目？", project.libraryID);
      el(content, "p", "", reset ? "清空「" + project.title + "」的关联文献与分析进度，保留原文献和历史记录。" :
        "将删除「" + project.title + "」及其关联关系。文献、对话、研究结果和图表记录仍保留。");
      this.btn(footer, "#pj-confirm-delete", reset ? "确认移除" : "确认删除", () => confirm(async () => {
        if (reset) {
          const next = await this.store.save(project.libraryID, { ...project, selection: [] });
          await this.changed(next, project);
        } else {
          await this.store.remove(project.libraryID, project.id, project.updatedAt);
          await this.changed(null, project);
        }
      }));
    }

    async addRecord(project, kind) {
      const libraryID = project.libraryID;
      const vision = kind === "vision";
      const entries = await this.plugin.archive.list(vision ? "vision" : "research", libraryID);
      if (libraryID !== this.libraryID || this.dialog?.open) return;
      const { content, footer, confirm } = this.modal("添加" + types[kind], libraryID);
      el(content, "p", "pj-hint", "选择本机记录，关联到「" + project.title + "」。");
      const list = el(content, "section", "pj-options");
      const linked = new Set(project.links.filter(link => link.kind === kind).map(link => link.id));
      const prefix = (this.plugin.research.names[kind] || "") + " · ";
      for (const entry of entries) {
        if (!vision && !entry.title.startsWith(prefix)) continue;
        const b = this.btn(list, "pj-attach", "", () => confirm(async () => {
          await this.store.link(libraryID, project.id, { kind, id: entry.id });
          this.section = kind;
          await this.refresh(project.id);
        }));
        b.dataset.id = entry.id;
        b.disabled = linked.has(entry.id);
        el(b, "span", "", vision ? entry.title : entry.title.slice(prefix.length));
        const date = new Date(entry.updatedAt).toLocaleDateString("zh-CN");
        el(b, "small", "", [date, entry.status, b.disabled ? "已关联" : ""].filter(Boolean).join(" · "));
      }
      if (!list.children.length) el(list, "p", "pj-hint", "本库还没有" + (vision ? "图表问答" : types[kind]) + "记录。");
      footer.firstElementChild.textContent = "关闭";
    }
  };
})();
