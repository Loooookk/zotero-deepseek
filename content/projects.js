/* 科研项目只保存条目标识、已分析标记和各记录的定位信息。原会话和研究结果独立保存。 */
var DeepSeekProjects = class DeepSeekProjects {
  constructor(plugin) {
    this.plugin = plugin;
    this.archive = plugin.archive;
    this.pending = Promise.resolve();
    this.activeWindows = new Map();
    this.changing = new Set();
  }

  // 同一研究窗口的进度保存和主窗口关联对话可能同时发生，从最新版本合并，避免覆盖。
  enqueue(fn) {
    const work = this.pending.then(fn);
    this.pending = work.then(() => {}, () => {});
    return work;
  }

  async entries(libraryID, deleted) {
    const rows = await this.archive.list("project", libraryID);
    const result = rows.filter(p => !!p.deletedAt === deleted);
    Object.defineProperty(result, "skipped", { value:rows.skipped });
    return result;
  }

  list(libraryID) { return this.entries(libraryID, false); }
  trash(libraryID) { return this.entries(libraryID, true); }

  busy(libraryID, id, win, value) {
    if (!id || !win) return;
    const key = libraryID + "/" + id;
    const windows = this.activeWindows.get(key) || new Set();
    if (value) windows.add(win);
    else windows.delete(win);
    if (windows.size) this.activeWindows.set(key, windows);
    else this.activeWindows.delete(key);
  }

  async record(libraryID, id, includeDeleted = false) {
    const project = await this.archive.load("project", libraryID, id);
    if (!project || (!includeDeleted && (project.data.deletedAt || this.changing.has(libraryID + "/" + id)))) {
      throw new Error("项目已删除。需要时可在「项目回收站」中恢复。");
    }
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
    // 原始成员完整保留。正式版丢失、或用户解除 Zotero 关联时，预印本立即重新可见。
    const members = new Map(selection.map(ref => [ref.key, ref]));
    const pairs = (row.data.publicationPairs || []).filter(({source,target}) => {
      if (!members.has(source) || !members.has(target)) return false;
      const get = key => Zotero.Items.get(members.get(key).id);
      return get(source).relatedItems?.includes(target) && get(target).relatedItems?.includes(source);
    });
    const hidden = new Set(pairs.map(pair => pair.source));
    const main = selection.filter(ref => !hidden.has(ref.key));
    const analyzed = new Set(row.data.analyzed);
    return { id, libraryID, title: row.title, updatedAt: row.updatedAt, links: row.data.links, selection: main,
      publicationPairs: pairs, allVersions: selection,
      missing: row.data.selection.length - selection.length, pending: main.filter(p => !analyzed.has(p.key)) };
  }

  write(libraryID, { id, updatedAt, title, data }) {
    return this.archive.save("project", libraryID, { id, updatedAt, title, data, status: (data.selection.length - (data.publicationPairs?.length || 0)) + " 篇" });
  }

  // 展示和检索种子只用主版本，判重必须包含已关联、折叠的预印本。
  membership(project) {
    const primary = new Set((project?.selection || []).map(ref => ref.key));
    const all = new Set(primary);
    for (const ref of project?.allVersions || []) all.add(ref.key);
    return { primary, all };
  }

  // 追加时重新读取目标，避免覆盖其他窗口的更新。纯重复不写档案或触发同步。
  async addPapers(libraryID, { id, title }, refs) {
    const unique = new Map(refs.map(ref => [ref.key, { id: ref.id, key: ref.key }]));
    if (!unique.size) throw new Error("请先勾选文献。");
    const before = id ? await this.load(libraryID, id) : null;
    const { primary, all } = this.membership(before);
    const fresh = [];
    let paired = 0;
    for (const ref of unique.values()) {
      if (!this.valid(Zotero.Items.get(ref.id), ref.key, libraryID)) {
        throw new Error("有文献已变化或不在本库，请重新选择。");
      }
      if (!all.has(ref.key)) fresh.push(ref);
      else if (!primary.has(ref.key)) paired++;
    }
    const skipped = unique.size - fresh.length;
    if (!fresh.length) return { project: before, added: 0, skipped, paired };
    if (before?.missing) throw new Error("目标项目有已失效的条目，请先在项目中核对关联文献。");
    const prior = before?.selection || [];
    const project = await this.save(libraryID, { ...(before || { title }), selection: [...prior, ...fresh] });
    return { project, added: project.selection.length - prior.length, skipped, paired };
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
        // 编辑项目时，界面只带回优先版本。仅为仍留在项目内的作品保留伴随版本。
        if (project.data.publicationPairs?.length) {
          const active = (await this.load(libraryID, id)).publicationPairs;
          project.data.publicationPairs = active.filter(({source,target}) => {
            if (!members.has(target)) return false;
            const original = Zotero.Items.getByLibraryAndKey(libraryID, source);
            if (!this.valid(original, source, libraryID)) return false;
            members.set(source, {id:original.id,key:source});
            return true;
          });
        }
        project.data.selection = [...members.values()];
        project.data.analyzed = project.data.analyzed.filter(key => members.has(key));
      }
      const info = await this.write(libraryID, project);
      return this.load(libraryID, info.id);
    });
  }

  // 在项目队列内运行。先暂停联网、研读和后台订阅，归档写入失败时也不自动恢复授权。
  async transition(libraryID, id, apply) {
    const key = libraryID + "/" + id;
    const assertIdle = () => {
      for (const win of this.activeWindows.get(key) || []) {
        if (win.closed) this.busy(libraryID, id, win, false);
        else throw new Error("该项目正在问答或研究中，请先停止或等待完成。");
      }
      const job = this.plugin.tracker?.jobs?.get(id);
      if (job && job.mode !== "auto") throw new Error("该项目正在检查，请先停止或等待完成。");
    };
    assertIdle();
    this.changing.add(key);
    try {
      await this.plugin.tracker?.pauseProject?.(libraryID, id);
      assertIdle();
      return await apply();
    } finally { this.changing.delete(key); }
  }

  notify(libraryID) {
    try { Services.obs.notifyObservers(null, "zds-project-change", String(libraryID)); } catch {}
  }

  remove(libraryID, id, updatedAt) {
    return this.enqueue(async () => {
      const row = await this.record(libraryID, id);
      if (updatedAt !== row.updatedAt) throw new Error("此项目已被修改，请刷新后再试。");
      row.data.deletedAt = Math.max(Date.now(), (row.data.restoredFrom || 0) + 1);
      const saved = await this.transition(libraryID, id, () => this.write(libraryID, row));
      this.notify(libraryID);
      return saved;
    });
  }

  restore(libraryID, id, updatedAt) {
    return this.enqueue(async () => {
      const row = await this.record(libraryID, id, true);
      if (!row.data.deletedAt || (updatedAt != null && row.updatedAt !== updatedAt)) {
        throw new Error("项目已恢复或被修改，请刷新后再试。");
      }
      const normalize = s => s.normalize("NFKC").toLowerCase();
      const titles = new Set((await this.list(libraryID)).map(p => normalize(p.title)));
      const base = row.title;
      for (let n=1; titles.has(normalize(row.title)); n++) {
        const suffix = n===1 ? "（恢复）" : "（恢复 " + n + "）";
        row.title = base.slice(0, 80-suffix.length).replace(/[\uD800-\uDBFF]$/, "") + suffix;
      }
      row.data.restoredFrom = row.data.deletedAt;
      delete row.data.deletedAt;
      await this.transition(libraryID, id, () => this.write(libraryID, row));
      this.notify(libraryID);
      return this.load(libraryID, id);
    });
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
