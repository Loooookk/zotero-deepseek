/* 在本机保存未发送草稿和阅读位置。绝不序列化完整任务、已生成问答或模型连接。 */
var DSWorkspaceState = class DSWorkspaceState {
  constructor() {
    this.directory = PathUtils.join(Zotero.DataDirectory.dir, "zotero-deepseek");
    this.path = PathUtils.join(this.directory, "workspace.json");
    this.values = new Map();
    this.revision = this.written = 0;
    this.pending = Promise.resolve();
    this.readOnly = false;
  }

  static serialize(value) {
    return JSON.stringify(value, (name, v) =>
      /^(?:__proto__|constructor|prototype|profile[s]?|model|headers?|keys|api[-_]?key|oaKey|ssKey|encryptedKey|authorization|(?:access[-_]?)?token|secret|password|credentials|apiSecret|refreshToken|cookie)$/i.test(name)
        ? undefined : v);
  }

  async init() {
    try {
      const next = new Map();
      if (await IOUtils.exists(this.path)) {
        const state = await IOUtils.readJSON(this.path);
        if (!state || state.version !== 1 || !Array.isArray(state.entries)) throw new Error();
        for (const pair of state.entries) {
          const [key, value] = Array.isArray(pair) ? pair : [];
          if (typeof key !== "string" || !key || next.has(key) || value == null) throw new Error();
          next.set(key, DSWorkspaceState.serialize(value));
        }
      }
      this.values = next;
      this.readOnly = false;
      this.revision = this.written = 0;
    } catch {
      // 老版本回退或文件损坏时保留原文件，主体功能仍可在内存中工作。
      this.readOnly = true;
      Zotero.logError(new Error("未能读取上次工作现场，已原样保留 workspace.json。"));
    }
    return this;
  }

  get(key, fallback) {
    return this.values.has(key) ? JSON.parse(this.values.get(key)) : fallback;
  }

  set(key, value) {
    if (!key || typeof key !== "string") return;
    if (value == null) {
      if (!this.values.delete(key)) return;
    } else {
      let encoded;
      try { encoded = DSWorkspaceState.serialize(value); }
      catch { return; }
      if (!encoded || encoded === this.values.get(key)) return;
      this.values.set(key, encoded);
    }
    this.revision++;
    if (!this.readOnly && !this.timer) {
      this.timer = setTimeout(() => {
        this.flush().catch(e => Zotero.logError(e));
      }, 420);
    }
  }

  // 只在普通打开文库问答时恢复。来源失效或项目缩小后，不把原对话带到其他范围。
  saveRange(config, scope) {
    const { libraryID, projectID, collectionKey, selection } = config;
    const key = "library-range/" + libraryID;
    if (scope === "library") return this.set(key, null);
    const items = ["selection", "current"].includes(scope) ? selection.map(p => p.key) : [];
    this.set(key, { libraryID, projectID, collectionKey, scope, items });
  }

  async resumeRange(base, plugin) {
    const { libraryID } = base;
    if (base.selected !== "library") return;
    const last = this.get("library-range/" + libraryID);
    if (!last) return;
    const { scope, collectionKey, projectID, items } = last;
    if (last.libraryID !== libraryID) throw new Error("工作现场所属文库已变化。");
    const lib = plugin.library;
    if (scope === "collection" && !projectID) {
      const folder = (await lib.collectionRanges(libraryID)).find(c => c.key === collectionKey);
      if (!folder) throw new Error("原分类已移除。");
      const config = lib.rangeConfig(base, { scope, folder, label: folder.label });
      return { config, scope, value: base.collectionKey === collectionKey ? "collection" : "collection:" + collectionKey };
    }
    if (!Array.isArray(items) || !items.length || !items.every(k => typeof k === "string" && /^[a-zA-Z0-9]+$/.test(k)) ||
        !["current", "selection"].includes(scope) || (scope === "current" && items.length !== 1)) {
      throw new Error("工作现场范围无效。");
    }
    await Zotero.Libraries.get(libraryID).waitForDataLoad("item");
    const project = projectID ? await plugin.projects.load(libraryID, projectID) : null;
    if (projectID && (!project || project.libraryID !== libraryID || project.id !== projectID)) throw new Error("项目已变化。");
    const allowed = project && new Set(project.selection.map(row => row.key));
    const selection = items.map(key => {
      const item = Zotero.Items.getByLibraryAndKey(libraryID, key);
      if (!item || item.deleted || item.libraryID !== libraryID || item.key !== key || (allowed && !allowed.has(key))) {
        throw new Error("所选文献或所属项目已变化。");
      }
      return { id: item.id, key };
    });
    const label = (project ? project.title : "上次自选文献") + " · " + selection.length + " 篇";
    const config = lib.rangeConfig(base, { selection, scope, label });
    if (project) Object.assign(config, { projectID, projectTitle: project.title });
    return { config, scope, value: project ? "project:" + projectID : "custom" };
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    const task = this.pending.then(async () => {
      if (this.readOnly || this.revision === this.written) return;
      const revision = this.revision;
      // 不让已关闭窗口中的对象或后续输入影响本次写入。
      const entries = Array.from(this.values, ([key, text]) => [key, JSON.parse(text)]);
      await IOUtils.makeDirectory(this.directory, { ignoreExisting: true });
      await IOUtils.writeJSON(this.path, { version: 1, entries }, { tmpPath: this.path + ".tmp" });
      this.written = revision;
    });
    this.pending = task.catch(() => {});
    return task;
  }
};
