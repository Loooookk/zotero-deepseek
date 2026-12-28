/* 个人文库的已保存资料。远端只追加快照；本机工作现场和未发送草稿留在设备上。 */
var DSLibrarySync = (function () {
  const kinds = ["project", "research", "vision", "favorite", "group"];
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  const digest = /^[a-f0-9]{64}$/;
  const fileName = /^zdl1-(chat|project|research|vision|favorite|group)-([0-9a-f-]{36})-(0|[0-9a-f]{64})-([0-9a-f]{64})\.json$/;
  const positive = n => Number.isSafeInteger(n) && n > 0;
  const validKey = k => typeof k === "string" && /^[A-Za-z0-9]{1,64}$/.test(k);
  const batch = 2 * 1024 * 1024; // 分片以字符数计，JSON 编码后仍小于客户端字节上限。
  function verify(ok) {
    if (!ok) throw new Error("同步记录不完整、身份不符或所需文献尚未同步。");
  }
  function safe(value) {
    return JSON.stringify(value, (key, v) => {
      verify(!/^(?:__proto__|constructor|prototype)$/.test(key));
      return /^(?:keys|api[-_]?key|(?:client|api)?secret(?:key)?|oaKey|ssKey|encryptedKey|authorization|headers?|(?:access|refresh|auth|api|bearer)?[-_]?token|(?:app)?password|profiles?|credentials|cookies?|blocks|image|baseURL)$/i.test(key) ? undefined : v;
    });
  }
  function scopeOf(record) {
    const key = JSON.parse(record.key);
    verify(Array.isArray(key) && key.length === 3 && positive(key[0]));
    const [libraryID, scope, target] = key;
    const config = { libraryID };
    if (scope === "collection") {
      verify(validKey(target));
      config.collectionKey = target;
    } else if (scope === "current" || scope === "selection") {
      verify(Array.isArray(target) && target.length && target.every(validKey));
      config.selection = target.map(key => ({ key }));
    } else verify(scope === "library" && target === null);
    return { config, scope };
  }

  return class DSLibrarySync {
    constructor(plugin) {
      this.plugin = plugin;
      this.history = plugin.library.history;
      this.archive = plugin.archive;
    }

    check() {
      const d = this.dav;
      d.check?.();
      verify(d.lib === Zotero.Libraries.userLibraryID && String(Zotero.Users.getCurrentUserID()) === d.account);
    }

    item(key) {
      verify(validKey(key));
      const item = Zotero.Items.getByLibraryAndKey(this.lib, key);
      verify(item && !item.deleted && item.libraryID === this.lib && item.key === key && positive(item.id));
      return item;
    }

    // 所有数字 ID 只在原设备有效。没有完全一致的 key 时推迟整条导入，不猜测或切到全库。
    translate(value, from, importing, depth = 0) {
      if (!value || typeof value !== "object") return;
      verify(depth < 48);
      if (Array.isArray(value)) {
        for (const item of value) this.translate(item, from, importing, depth + 1);
        return;
      }
      if ("libraryID" in value) {
        verify(value.libraryID === from);
        value.libraryID = this.lib;
      }
      if ("projectID" in value && value.projectID != null) verify(uuid.test(value.projectID));
      if ("itemID" in value || typeof value.id === "number") {
        const field = "itemID" in value ? "itemID" : "id";
        verify(positive(value[field]) && validKey(value.key));
        if (importing) value[field] = this.item(value.key).id;
      }
      if ("sourceID" in value && !Array.isArray(value.sourceID)) {
        const prefix = from + "-";
        verify(typeof value.key === "string" && value.key.startsWith(prefix) && positive(value.sourceID));
        const key = value.key.slice(prefix.length);
        verify(validKey(key));
        if (importing) {
          const pdf = this.item(key);
          verify(pdf.isPDFAttachment());
          value.sourceID = pdf.id;
          value.key = this.lib + "-" + key;
        }
      }
      if (value.collectionID != null || value.collectionKey != null) {
        verify(validKey(value.collectionKey));
        if (importing) {
          const c = Zotero.Collections.getByLibraryAndKey(this.lib, value.collectionKey);
          verify(c && !c.deleted && c.key === value.collectionKey && c.libraryID === this.lib);
          value.collectionID = c.id;
        }
      }
      for (const child of Object.values(value)) this.translate(child, from, importing, depth + 1);
    }

    normalize(kind, raw, importing) {
      const row = JSON.parse(safe(raw));
      verify(row.version === 1 && typeof row.id === "string" && uuid.test(row.id) && positive(row.updatedAt));
      if (kind === "chat") {
        const { config, scope } = scopeOf(row);
        const from = config.libraryID;
        verify(importing || from === this.lib);
        verify(this.history.key(config, scope) === row.key);
        this.translate(row, from, importing);
        config.libraryID = this.lib;
        if (importing) {
          for (const ref of config.selection || []) this.item(ref.key);
          if (config.collectionKey) this.translate(config, this.lib, true);
        }
        row.key = this.history.key(config, scope);
        row.turns = this.history.copy(row.turns, this.lib);
        verify(row.customTitle == null || typeof row.customTitle === "string");
        return row;
      }
      verify(kinds.includes(kind) && row.kind === kind && positive(row.libraryID) &&
        (importing || row.libraryID === this.lib) && typeof row.title === "string" && row.title.trim() &&
        typeof row.status === "string" && row.data && !Array.isArray(row.data) && typeof row.data === "object");
      this.translate(row, row.libraryID, importing);
      const d = row.data;
      if (kind === "project" || kind === "group") {
        verify(Array.isArray(d.selection) && d.selection.every(v => validKey(v.key) && positive(v.id)));
        if (kind === "project") {
          verify(row.title.length <= 80 && Array.isArray(d.analyzed) && d.analyzed.every(validKey) && Array.isArray(d.links));
          for (const k of ["deletedAt","restoredFrom"]) {
            if (Object.hasOwn(d,k)) verify(positive(d[k]) && d[k] < 8640000000000000);
          }
          if (d.deletedAt && d.restoredFrom) verify(d.deletedAt > d.restoredFrom);
          for (const l of d.links) {
            verify(["chat","vision","matrix","review","verify"].includes(l.kind) && uuid.test(l.id) && typeof l.title === "string");
            if (l.kind === "chat") {
              l.config = this.plugin.projects.chatConfig(this.lib, l.config, l.scope);
              this.history.key(l.config, l.scope);
            }
          }
          if (d.publicationPairs != null) verify(Array.isArray(d.publicationPairs) &&
            d.publicationPairs.every(v => validKey(v.source) && validKey(v.target)));
        }
      } else if (kind === "research") {
        verify(!d.parts);
        this.plugin.research.restore(row, this.lib);
      } else if (kind === "vision") this.plugin.vision.restore(row);
      else if (kind === "favorite") d.turn = this.history.copy([d.turn], this.lib)[0];
      return row;
    }

    async *local() {
      const { history, archive, lib } = this;
      for (const kind of kinds) {
        const folder = archive.folder(kind, lib);
        if (!await IOUtils.exists(folder)) continue;
        for (const file of await IOUtils.getChildren(folder)) {
          const name = PathUtils.filename(file);
          if (!name.endsWith(".json")) continue;
          const id = name.slice(0, -5);
          this.check();
          try {
            verify(uuid.test(id));
            const row = await archive.load(kind, lib, id); // 从清单重组已提交的研究分片。
            if (row) yield { kind, row: this.normalize(kind, row, false) };
          } catch { this.stats.skipped++; }
        }
      }
      if (!await IOUtils.exists(history.directory)) return;
      for (const dir of await IOUtils.getChildren(history.directory)) {
        if (!new RegExp("^" + lib + "-(library|collection|current|selection)-[a-z0-9]+$").test(PathUtils.filename(dir))) continue;
        for (const file of await IOUtils.getChildren(dir)) {
          if (!file.endsWith(".json")) continue;
          this.check();
          try {
            const row = this.normalize("chat", await history.enqueue(() => IOUtils.readJSON(file)), false);
            const { config, scope } = scopeOf(row);
            verify(history.path(history.location(config, scope), row.id) === file);
            yield { kind:"chat", row };
          } catch { this.stats.skipped++; }
        }
      }
    }

    async upload(kind, row, parent) {
      const dav = this.dav;
      const payload = safe(row);
      if (payload.length > 128 * batch) {
        this.stats.skipped++;
        return null;
      }
      const manifest = { version:1, kind, id:row.id, account:dav.account, parent };
      if (payload.length <= batch) manifest.row = row;
      else {
        manifest.parts = [];
        for (let offset = 0; offset < payload.length; offset += batch) {
          this.check();
          const part = JSON.stringify(payload.slice(offset, offset + batch));
          const hash = await dav.hash(part);
          const name = "zdlpart-" + hash + ".json";
          if (!this.names.has(name)) {
            await dav.put(name, part);
            this.names.add(name);
          }
          manifest.parts.push(hash);
        }
      }
      const text = safe(manifest);
      const hash = await dav.hash(text);
      const name = "zdl1-" + kind + "-" + row.id + "-" + parent + "-" + hash + ".json";
      this.check();
      if (await dav.put(name, text)) this.stats.uploaded++;
      this.names.add(name);
      return hash;
    }

    async download(ref) {
      const dav = this.dav;
      const text = await dav.get(ref.name);
      verify((await dav.hash(text)) === ref.hash);
      const m = JSON.parse(text);
      verify(m?.version === 1 && m.account === dav.account && m.kind === ref.kind &&
        m.id === ref.id && m.parent === ref.parent);
      if (m.parts) {
        verify(!m.row && Array.isArray(m.parts) && m.parts.length && m.parts.length <= 128);
        const segments = [];
        for (const h of m.parts) {
          this.check();
          verify(typeof h === "string" && digest.test(h));
          const part = await dav.get("zdlpart-" + h + ".json");
          verify((await dav.hash(part)) === h);
          const slice = JSON.parse(part);
          verify(typeof slice === "string" && slice.length <= batch);
          segments.push(slice);
        }
        m.row = JSON.parse(segments.join(""));
      }
      verify(m.row?.id === ref.id);
      return this.normalize(ref.kind, m.row, true);
    }

    async retain(folder, hash, row) {
      this.check();
      verify(digest.test(hash));
      const dest = PathUtils.join(this.dir, folder);
      const path = PathUtils.join(dest, hash + ".json");
      await IOUtils.makeDirectory(dest, { createAncestors:true, ignoreExisting:true });
      if (!await IOUtils.exists(path)) await IOUtils.writeJSON(path, row, { tmpPath:path + ".tmp" });
    }

    async install(kind, row, prior, fp) {
      this.check();
      const { history, lib, archive } = this;
      if (prior) await this.retain("previous", fp, prior);
      this.check();
      if (kind === "chat") {
        const { config, scope } = scopeOf(row);
        const loc = history.location(config, scope);
        const path = history.path(loc, row.id);
        return history.enqueue(async () => {
          const old = await IOUtils.exists(path) ? this.normalize(kind, await IOUtils.readJSON(path), false) : null;
          verify(prior ? old && (await this.fingerprint(old)) === fp : !old);
          if (old) verify(old.projectID === row.projectID && old.key === row.key);
          // 使用本机递增时间戳，避免已打开的旧窗口写回覆盖同步后的历史。
          row.updatedAt = Math.max(Math.min(row.updatedAt, Date.now()), history.lastTime + 1, (old?.updatedAt || 0) + 1);
          await IOUtils.makeDirectory(loc.dir, { createAncestors:true, ignoreExisting:true });
          this.check();
          await IOUtils.writeJSON(path, row, { tmpPath:path + ".tmp" });
          history.lastTime = row.updatedAt;
          history.summaries.delete(path);
          return row;
        });
      }
      // 复用归档的乐观锁、原子写入和大任务分片逻辑。若本机在传输期间发生修改会拒绝写入。
      const save = () => {
        this.check();
        return archive.save(kind, lib, { id:row.id, title:row.title, status:row.status,
          updatedAt:prior?.updatedAt, expectMissing:!prior, data:row.data });
      };
      const projects = this.plugin.projects;
      const saved = kind !== "project" ? await save() : await projects.enqueue(async () => {
        const old = await archive.load(kind, lib, row.id);
        verify(prior ? old?.updatedAt === prior.updatedAt : !old);
        const visibility = !!row.data.deletedAt !== !!old?.data.deletedAt ||
          row.data.restoredFrom !== old?.data.restoredFrom;
        return visibility ? projects.transition(lib, row.id, save) : save();
      });
      return { ...row, updatedAt:saved.updatedAt, title:saved.title, status:saved.status };
    }

    fingerprint(row) {
      // updatedAt 在两端可不同，仅正文变化需要新版本。稳定排序避免不同设备字段顺序导致再上传。
      const { updatedAt, ...body } = row;
      return this.dav.hash(JSON.stringify(body, (key, v) => v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map(k => [k,v[k]])) : v));
    }

    async readLocal(kind, id, path) {
      if (kind !== "chat") {
        const row = await this.archive.load(kind, this.lib, id);
        return row && this.normalize(kind, row, false);
      }
      if (!path) return null;
      return this.history.enqueue(async () => {
        if (!await IOUtils.exists(path)) return null;
        return this.normalize("chat", await IOUtils.readJSON(path), false);
      });
    }

    async applyRemote(key, ref, chain, paths) {
      const { kind, id, hash } = ref;
      const prev = this.state.records[key];
      if (prev?.head === hash || this.state.conflicts[hash]) return;
      const incoming = await this.download(ref);
      this.check();
      const original = await this.readLocal(kind, id, paths.get(key));
      const local = original ? await this.fingerprint(original) : "";
      const remote = await this.fingerprint(incoming);
      const concurrent = prev ? !chain.has(prev.head) || prev.local !== local : !!original;
      // 旧客户端或分支上的普通编辑不能让已删除的项目重新出现。
      const staleRestore = kind === "project" && original?.data.deletedAt && !incoming.data.deletedAt &&
        !(incoming.data.restoredFrom >= original.data.deletedAt);
      if ((concurrent || staleRestore) && local !== remote) {
        // 两端同时改动或本机主动删除，保留完整远端副本，绝不把冲突副本当成新项目。
        await this.retain("conflicts", hash, incoming);
        this.state.conflicts[hash] = key;
        this.stats.conflicts++;
        return;
      }
      let saved = original;
      if (local !== remote) {
        saved = await this.install(kind, incoming, original, local);
        if (kind === "chat") {
          const { config, scope } = scopeOf(saved);
          paths.set(key, this.history.path(this.history.location(config, scope), id));
        }
        this.stats.downloaded++;
      }
      this.state.records[key] = { head:hash, local:await this.fingerprint(saved) };
    }

    async run(dav) {
      this.dav = dav;
      this.lib = dav.lib;
      this.stats = { uploaded:0, downloaded:0, conflicts:0, skipped:0 };
      verify(positive(this.lib) && /^[1-9]\d*$/.test(dav.account) && digest.test(dav.stateKey));
      this.check();
      this.dir = PathUtils.join(Zotero.DataDirectory.dir, "zotero-deepseek", "sync-library", dav.stateKey);
      const stateFile = PathUtils.join(this.dir, "state.json");
      this.state = await IOUtils.exists(stateFile) ? await IOUtils.readJSON(stateFile)
        : { version:1, account:dav.account, records:{}, conflicts:{} };
      const { state } = this;
      verify(state.version === 1 && state.account === dav.account && [state.conflicts,state.records]
        .every(map => map && typeof map === "object" && !Array.isArray(map)));
      for (const item of Object.values(state.records)) verify(digest.test(item?.head) && digest.test(item?.local));
      this.names = new Set(await dav.list());
      const paths = new Map();
      await Promise.all(["item", "collection"].map(k => Zotero.Libraries.get(this.lib).waitForDataLoad(k)));
      const save = async () => {
        this.check();
        await IOUtils.makeDirectory(this.dir, { createAncestors:true, ignoreExisting:true });
        await IOUtils.writeJSON(stateFile, state, { tmpPath:stateFile + ".tmp" });
      };
      try {
        for await (const {kind,row} of this.local()) {
          this.check();
          const key = kind + "-" + row.id;
          if (kind === "chat") {
            const { config,scope } = scopeOf(row);
            paths.set(key, this.history.path(this.history.location(config, scope), row.id));
          }
          const local = await this.fingerprint(row);
          const previous = state.records[key];
          if (previous?.local === local) continue;
          const head = await this.upload(kind, row, previous?.head || "0");
          if (head) state.records[key] = { head, local };
        }
        const groups = new Map();
        for (const name of this.names) {
          const parts = fileName.exec(name);
          if (!parts || !uuid.test(parts[2])) continue;
          const [, kind,id,parent,hash] = parts;
          const key = kind + "-" + id;
          if (!groups.has(key)) groups.set(key, new Map());
          groups.get(key).set(hash, { name,kind,id,parent,hash });
        }
        for (const [key, graph] of groups) {
          const parents = new Set(Array.from(graph.values(), v => v.parent));
          const heads = [...graph.values()].filter(ref => !parents.has(ref.hash));
          for (const ref of heads) {
            this.check();
            try {
              const chain = new Set();
              let ptr = ref;
              while (ptr) {
                verify(!chain.has(ptr.hash));
                chain.add(ptr.hash);
                ptr = graph.get(ptr.parent);
              }
              await this.applyRemote(key, ref, chain, paths);
            } catch (e) {
              this.check();
              if (e?.constructor?.name === "SyncIssue") throw e;
              this.stats.skipped++;
            }
          }
        }
      } finally { await save(); }
      if (this.stats.downloaded) {
        try { Services.obs.notifyObservers(null, "zds-project-change", String(this.lib)); } catch {}
      }
      return this.stats;
    }
  };
})();
