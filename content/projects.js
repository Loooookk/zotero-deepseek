/* 科研项目只保存条目标识、已分析标记和各记录的定位信息。原会话和研究结果独立保存。 */
var DeepSeekProjects = class DeepSeekProjects {
  constructor(plugin) {
    this.plugin = plugin;
    this.archive = plugin.archive;
    this.pending = Promise.resolve();
  }

  // 同一研究窗口的进度保存和主窗口关联对话可能同时发生，从最新版本合并，避免覆盖。
  enqueue(fn) {
    const work = this.pending.then(fn);
    this.pending = work.then(() => {}, () => {});
    return work;
  }

  list(libraryID) {
    return this.archive.list("project", libraryID);
  }

  async record(libraryID, id) {
    const project = await this.archive.load("project", libraryID, id);
    if (!project) throw new Error("项目已删除。");
    const { selection, analyzed, links } = project.data;
    if (project.libraryID !== libraryID || !Array.isArray(selection) || !Array.isArray(analyzed) ||
        !Array.isArray(links) || !selection.every(p => Number.isSafeInteger(p?.id) && p.id > 0 &&
          typeof p.key === "string" && /^[a-zA-Z0-9]+$/.test(p.key)) ||
        !links.every(link => ["chat", "matrix", "review", "vision", "verify"].includes(link?.kind) &&
          typeof link.id === "string" && typeof link.title === "string" &&
          (link.kind !== "chat" || link.config?.libraryID === libraryID))) {
      throw new Error("项目资料不完整，原文件已保留。");
    }
    return project;
  }

  valid(item, key, libraryID) {
    return item && item.key === key && item.libraryID === libraryID && !item.deleted && !item.parentItemID &&
      (item.isRegularItem() || item.isPDFAttachment());
  }

  async load(libraryID, id) {
    await Zotero.Libraries.get(libraryID).waitForDataLoad("item");
    const row = await this.record(libraryID, id);
    const selection = [];
    for (const ref of row.data.selection) {
      let item = Zotero.Items.get(ref.id);
      if (!item || item.key !== ref.key || item.libraryID !== libraryID) {
        item = Zotero.Items.getByLibraryAndKey(libraryID, ref.key);
      }
      if (this.valid(item, ref.key, libraryID)) selection.push({ id: item.id, key: item.key });
    }
    const analyzed = new Set(row.data.analyzed);
    return { id, libraryID, title: row.title, updatedAt: row.updatedAt, links: row.data.links, selection,
      missing: row.data.selection.length - selection.length, pending: selection.filter(p => !analyzed.has(p.key)) };
  }

  write(libraryID, { id, updatedAt, title, data }) {
    return this.archive.save("project", libraryID, { id, updatedAt, title, data, status: data.selection.length + " 篇" });
  }

  save(libraryID, { id, updatedAt, title, selection }) {
    const input = selection?.map(({ id, key }) => ({ id, key }));
    return this.enqueue(async () => {
      const project = id ? await this.record(libraryID, id) :
        { data: { selection: [], analyzed: [], links: [] } };
      if (id && updatedAt !== project.updatedAt) throw new Error("项目已更新，请刷新后再试。");
      const label = String(title ?? project.title ?? "").trim();
      if (!label || label.length > 80) throw new Error("请填写 1 至 80 字的项目名称。");
      const normalize = s => s.normalize("NFKC").toLowerCase();
      if ((await this.list(libraryID)).some(p => p.id !== id && normalize(p.title) === normalize(label))) {
        throw new Error("当前文库已有同名项目。");
      }
      project.title = label;
      if (input) {
        const members = new Map();
        for (const ref of input) {
          if (!this.valid(Zotero.Items.get(ref.id), ref.key, libraryID)) {
            throw new Error("有文献已变化或不在本库，请重新选择。");
          }
          members.set(ref.key, ref);
        }
        project.data.selection = [...members.values()];
        project.data.analyzed = project.data.analyzed.filter(key => members.has(key));
      }
      const info = await this.write(libraryID, project);
      return this.load(libraryID, info.id);
    });
  }

  remove(libraryID, id, updatedAt) {
    return this.enqueue(() => this.archive.remove("project", libraryID, id, updatedAt));
  }

  mark(libraryID, id, keys) {
    const analyzed = new Set(keys);
    return this.enqueue(async () => {
      const project = await this.record(libraryID, id);
      const before = new Set(project.data.analyzed);
      for (const member of project.data.selection) if (analyzed.has(member.key)) before.add(member.key);
      if (before.size === project.data.analyzed.length) return;
      project.data.analyzed = [...before];
      await this.write(libraryID, project);
    });
  }

  // 保存历史的原检索范围。项目增减成员不能把过往会话改绑到新的检索范围。
  chatConfig(libraryID, config, scope) {
    if (config?.libraryID !== libraryID || !["collection", "selection", "current", "library"].includes(scope)) {
      throw new Error("只能关联本库的对话。");
    }
    const label = config.scopes?.find(s => s.id === scope)?.label || "原对话范围";
    const copy = { libraryID, scopes: [{ id: scope, label }], selected: scope, selection: [] };
    if (config.projectID != null) {
      if (typeof config.projectID !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(config.projectID)) {
        throw new Error("项目对话标识无效。");
      }
      copy.projectID = config.projectID;
      if (typeof config.projectTitle === "string") copy.projectTitle = config.projectTitle.slice(0, 80);
    }
    if (scope === "collection") {
      copy.collectionID = config.collectionID;
      copy.collectionKey = config.collectionKey;
    } else if (scope === "selection" || scope === "current") {
      copy.selection = config.selection.map(({ id, key }) => ({ id, key }));
    }
    return copy;
  }

  link(libraryID, projectID, { kind, id, config, scope }) {
    return this.enqueue(async () => {
      const project = await this.record(libraryID, projectID);
      let entry;
      if (kind === "chat") {
        const range = this.chatConfig(libraryID, config, scope);
        const chat = await this.plugin.library.history.load(range, scope, id);
        if (!chat) throw new Error("这段对话尚未保存或已删除。");
        entry = { kind, id, title: chat.title, config: range, scope };
      } else {
        const vision = kind === "vision";
        if (!vision && !["research", "matrix", "review", "verify"].includes(kind)) throw new Error("记录类型无效。");
        const saved = await this.archive.load(vision ? "vision" : "research", libraryID, id);
        const mode = vision ? "vision" : saved?.data?.mode;
        if (!saved || saved.libraryID !== libraryID || !["vision", "matrix", "review", "verify"].includes(mode) ||
            (!vision && (mode === "vision" || (kind !== "research" && kind !== mode)))) {
          throw new Error("该记录已失效，请刷新后再试。");
        }
        entry = { kind: mode, id, title: saved.title };
      }
      const links = project.data.links;
      const index = links.findIndex(l => l.id === id && l.kind === entry.kind);
      if (index >= 0) {
        if (links[index].title === entry.title) return;
        links.splice(index, 1);
      }
      links.unshift(entry);
      await this.write(libraryID, project);
    });
  }

  unlink(libraryID, projectID, { kind, id }) {
    return this.enqueue(async () => {
      const project = await this.record(libraryID, projectID);
      project.data.links = project.data.links.filter(l => l.id !== id || l.kind !== kind);
      await this.write(libraryID, project);
    });
  }
};
