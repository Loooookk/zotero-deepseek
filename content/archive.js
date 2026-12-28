/* 本机任务、图表问答及自选文献组。预先拍快照，串行原子写入。 */
var DeepSeekArchive = class DeepSeekArchive {
  constructor() {
    this.directory = PathUtils.join(Zotero.DataDirectory.dir, "zotero-deepseek", "archive");
    this.pending = Promise.resolve();
    this.lastTime = 0;
    this.partSize = 25;
    this.cache = new Map();
  }

  newID() { return Zotero.getMainWindow().crypto.randomUUID(); }

  enqueue(fn) {
    const work = this.pending.then(fn);
    this.pending = work.then(() => {}, () => {});
    return work;
  }

  folder(kind, libraryID) {
    if (!["research", "vision", "group", "project", "favorite"].includes(kind) || !Number.isSafeInteger(libraryID) || libraryID < 1) {
      throw new Error("本地记录范围无效。");
    }
    return PathUtils.join(this.directory, String(libraryID), kind);
  }

  file(kind, libraryID, id) {
    if (typeof id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
      throw new Error("本地记录编号无效。");
    }
    return PathUtils.join(this.folder(kind, libraryID), id + ".json");
  }

  info(record) {
    const { libraryID, id, updatedAt, title, status } = record;
    const info = { libraryID, id, updatedAt, title, status };
    if (record.kind === "project" && record.data?.deletedAt) info.deletedAt = record.data.deletedAt;
    return info;
  }

  copy(data) {
    // 不要序列化模型配置、回调对象、完整 PDF 索引或图片。
    return JSON.parse(JSON.stringify(data, (key, value) => {
      if (/^(apiKey|encryptedKey|authorization|headers|accessToken|password|profile|credentials|blocks|image)$/i.test(key)) return undefined;
      return value;
    }));
  }

  // 大任务保留一份只读的初始快照。每完成一篇或一个汇总，先原子更新最多 25 条的分片，
  // 再提交小型清单。若中间中断，恢复时仅取清单已确认的前缀。最终完成时合成普通记录。
  verifyParts(row) {
    const parts = row.data.parts;
    if (!Number.isSafeInteger(parts.base) || parts.base <= 0 || parts.base > row.updatedAt ||
        !Number.isSafeInteger(parts.size) || parts.size <= 50 ||
        !["rows", "summaries"].every(field => {
          const spec = parts[field];
          return Number.isSafeInteger(spec?.offset) && spec.offset >= 0 &&
            Number.isSafeInteger(spec.count) && spec.count >= 0 && spec.offset + spec.count <= parts.size;
        })) throw new Error("任务进度清单有误，原文件已保留。");
  }

  async unpack(path, row) {
    const { parts, usage } = row.data;
    const prefix = path + "." + parts.base + ".";
    const base = await IOUtils.readJSON(prefix + "source");
    if (base?.id !== row.id || base.libraryID !== row.libraryID || base.updatedAt !== parts.base ||
        base.data?.hits?.length !== parts.size) throw new Error("研究资料与进度不匹配，已保留原文件。");
    const data = base.data;
    for (const field of ["rows", "summaries"]) {
      const { offset, count } = parts[field];
      const list = data[field] || [];
      if (!Array.isArray(list) || list.length !== offset) throw new Error("研究进度不完整。");
      for (let start = 0; start < count; start += this.partSize) {
        const block = await IOUtils.readJSON(prefix + field + "." + start);
        const size = Math.min(this.partSize, count - start);
        if (!Array.isArray(block) || block.length < size) throw new Error("缺少已完成的研究记录。");
        list.push(...block.slice(0, size));
      }
      if (list.length) data[field] = list;
    }
    row.data = { ...data, usage };
  }

  async clearParts(row) {
    if (!row?.data?.parts || row.kind !== "research") return;
    const prefix = this.file(row.kind, row.libraryID, row.id) + "." + row.data.parts.base + ".";
    try {
      for (const path of await IOUtils.getChildren(this.folder(row.kind, row.libraryID))) {
        if (path.startsWith(prefix) && /^(?:source|(?:rows|summaries)\.\d+)$/.test(path.slice(prefix.length))) {
          await IOUtils.remove(path, { ignoreAbsent: true });
        }
      }
    } catch (error) {
      // 主文件已更新，不因旧分片清理失败回滚。
      Zotero.logError?.(error);
    }
  }

  async appendResearch(libraryID, { id, updatedAt, field, index, value, status, usage }) {
    const path = this.file("research", libraryID, id);
    if (!["rows", "summaries"].includes(field) || !Array.isArray(value)) throw new Error("研究进度有误。");
    const copy = this.copy({ value, usage });
    return this.enqueue(async () => {
      const row = await this.read("research", libraryID, id, false);
      const parts = row?.data?.parts;
      if (!parts || row.updatedAt !== updatedAt) throw new Error("此记录已被修改或删除，请重新打开。");
      const spec = parts[field];
      if (index !== spec.offset + spec.count || index >= parts.size) throw new Error("研究进度已变化，请重新打开。");
      const start = spec.count - spec.count % this.partSize;
      const part = path + "." + parts.base + "." + field + "." + start;
      const entries = start === spec.count ? [] : await IOUtils.readJSON(part);
      if (!Array.isArray(entries) || entries.length < spec.count - start) throw new Error("缺少已完成的研究记录。");
      entries.length = spec.count - start;
      entries.push(copy.value);
      await IOUtils.writeJSON(part, entries, { tmpPath: part + ".tmp" });
      spec.count++;
      row.updatedAt = this.lastTime = Math.max(Date.now(), this.lastTime + 1);
      row.status = String(status || "").slice(0, 100);
      row.data.usage = copy.usage;
      await IOUtils.writeJSON(path, row, { tmpPath: path + ".tmp" });
      this.cache.set(path, this.info(row));
      return this.info(row);
    });
  }

  async read(kind, libraryID, id, expand = true) {
    const path = this.file(kind, libraryID, id);
    if (!await IOUtils.exists(path)) return null;
    const row = await IOUtils.readJSON(path);
    if (row?.version !== 1 || row.kind !== kind || row.id !== id || row.libraryID !== libraryID ||
        !Number.isSafeInteger(row.updatedAt) || row.updatedAt <= 0 || typeof row.title !== "string" ||
        typeof row.status !== "string" || !row.data || typeof row.data !== "object") {
      throw new Error("记录不完整或与所属文库不符，原文件已保留。");
    }
    if (kind === "research" && row.data.parts) {
      this.verifyParts(row);
      if (expand) await this.unpack(path, row);
    }
    this.lastTime = Math.max(this.lastTime, row.updatedAt);
    this.cache.set(path, this.info(row));
    return row;
  }

  load(kind, libraryID, id) {
    return this.enqueue(() => this.read(kind, libraryID, id));
  }

  list(kind, libraryID) {
    return this.enqueue(async () => {
      const folder = this.folder(kind, libraryID), rows = [];
      let skipped = 0;
      if (await IOUtils.exists(folder)) {
        for (const path of await IOUtils.getChildren(folder)) {
          const name = PathUtils.filename(path);
          if (!name.endsWith(".json")) continue;
          try {
            const id = name.slice(0, -5);
            this.file(kind, libraryID, id);
            if (!this.cache.has(path) && !await this.read(kind, libraryID, id, false)) continue;
            rows.push({ ...this.cache.get(path) });
          } catch { skipped++; }
        }
      }
      Object.defineProperty(rows, "skipped", { value: skipped });
      return rows.sort((a, b) => b.updatedAt - a.updatedAt);
    });
  }

  async save(kind, libraryID, { id, title, status, data, updatedAt, expectMissing = false }) {
    id = id || this.newID();
    const path = this.file(kind, libraryID, id);
    const label = String(title || "").trim().slice(0, 160);
    if (!label || !data || typeof data !== "object") throw new Error("无法保存空白记录。");
    const copy = this.copy(data);
    return this.enqueue(async () => {
      const old = await this.read(kind, libraryID, id, false);
      if ((expectMissing && old) || (updatedAt != null && updatedAt !== old?.updatedAt)) {
        throw new Error("此记录已被修改或删除，请重新打开。");
      }
      const time = this.lastTime = Math.max(Date.now(), this.lastTime + 1);
      const row = { version: 1, id, kind, libraryID, updatedAt: time, title: label,
        status: String(status || "").slice(0, 100), data: copy };
      await IOUtils.makeDirectory(this.folder(kind, libraryID), { createAncestors: true, ignoreExisting: true });
      const large = kind === "research" && copy.state === "partial" && copy.hits?.length > 50;
      const source = path + "." + time + ".source";
      if (large) {
        const parts = { base: time, size: copy.hits.length,
          rows: { offset: copy.rows.length, count: 0 }, summaries: { offset: copy.summaries?.length || 0, count: 0 } };
        row.data = { parts, usage: copy.usage };
        this.verifyParts(row);
        await IOUtils.writeJSON(source, { id, libraryID, updatedAt: time, data: copy }, { tmpPath: source + ".tmp" });
      }
      try { await IOUtils.writeJSON(path, row, { tmpPath: path + ".tmp" }); }
      catch (e) {
        if (large) await IOUtils.remove(source, { ignoreAbsent: true });
        throw e;
      }
      await this.clearParts(old);
      const info = this.info(row);
      this.cache.set(path, info);
      return { ...info };
    });
  }

  remove(kind, libraryID, id, updatedAt) {
    return this.enqueue(async () => {
      if (kind === "project") throw new Error("请通过项目列表移入项目回收站，保留已删除项目和研究记录。");
      const path = this.file(kind, libraryID, id);
      const row = await this.read(kind, libraryID, id, false);
      if (updatedAt != null && row?.updatedAt !== updatedAt) throw new Error("此记录已被修改或删除，请重新打开。");
      await IOUtils.remove(path, { ignoreAbsent: true });
      this.cache.delete(path);
      await this.clearParts(row);
    });
  }
};
