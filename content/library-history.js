/* 文献库问答历史。一段会话一个文件，和 PDF 索引、单篇聊天分别保存。 */
var DeepSeekLibraryHistory = (function () {
  const validID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
  const positive = n => Number.isSafeInteger(n) && n > 0;
  const itemKey = key => typeof key === "string" && /^[a-zA-Z0-9]+$/.test(key);
  function check(ok) {
    if (!ok) throw new Error("文献库问答历史格式异常，已保留原文件。");
  }

  function numbers(data, keys) {
    const result = {};
    for (const key of keys) if (Number.isFinite(data?.[key]) && data[key] >= 0) result[key] = data[key];
    return result;
  }

  function usage(data) {
    if (!data) return null;
    const sum = numbers(data, ["input", "output", "total", "cached", "requests", "estimates", "unpriced", "interrupted"]);
    check(positive(sum.requests) && Number.isFinite(sum.input) && Number.isFinite(sum.output) && Number.isFinite(sum.total));
    sum.costs = numbers(data.costs, ["CNY", "USD"]);
    return sum;
  }

  function mode(value) {
    return ["keyword", "hybrid", "semantic"].includes(value) ? value : undefined;
  }

  // 只保留本轮实际展示的来源，不把检索对象、模型配置或其他临时字段写入文件。
  function source(hit, libraryID) {
    check(hit?.libraryID === libraryID && positive(hit.itemID) && itemKey(hit.key) &&
      positive(hit.number) && Array.isArray(hit.passages) && hit.passages.length <= 12);
    const { number, itemID, key } = hit;
    const result = { number, itemID, key, libraryID, match: mode(hit.match) };
    for (const field of ["title", "creators", "date", "doi", "sourceLabel"]) {
      if (typeof hit[field] === "string") result[field] = hit[field];
    }
    if (Number.isFinite(hit.relevance)) result.relevance = hit.relevance;
    if (hit.opening === true) result.opening = true;
    if (hit.score === 0) result.score = 0;
    result.abstract = typeof hit.abstract === "string" ? hit.abstract.slice(0, 1200) : "";
    result.passages = Array.from(hit.passages, (p, i) => {
      const { sourceID, key, stamp, id, marker, text, page } = p;
      check(positive(sourceID) && typeof key === "string" && key.startsWith(libraryID + "-") &&
        itemKey(key.slice(key.indexOf("-") + 1)) && Number.isFinite(stamp) && stamp > 0 &&
        typeof id === "string" && /^P[1-9]\d{0,5}\.[1-9]\d{0,5}$/.test(id) &&
        page === Number(id.slice(1).split(".")[0]) && marker === "D" + number + "S" + (i + 1) &&
        typeof text === "string" && text.trim() && text.length <= 520);
      const name = typeof p.name === "string" ? p.name : "";
      return { sourceID, key, stamp, id, marker, text, page, name };
    });
    return result;
  }

  // 在进入异步写入队列前完成快照，避免关窗或切换会话造成数据变化。
  function snapshot(turns, libraryID) {
    check(Array.isArray(turns) && turns.length);
    return Array.from(turns, ({ question, response }) => {
      const { answer, modelLabel, result, cited, citations } = response;
      check(typeof question === "string" && question.trim() && !response.partial &&
        typeof answer === "string" && answer.trim() && Array.isArray(result.hits) &&
        Array.isArray(cited) && Array.isArray(citations));
      const hits = Array.from(result.hits, hit => source(hit, libraryID));
      const manual = result.manual === true;
      let checked;
      if (manual && result.checked) {
        check(Array.isArray(result.checked));
        checked = Array.from(result.checked, hit => source(hit, libraryID));
        const byNumber = new Map(checked.map(hit => [hit.number, hit]));
        check(byNumber.size === checked.length && hits.every(hit => {
          const original = byNumber.get(hit.number);
          return original?.key === hit.key && original.itemID === hit.itemID;
        }));
      }
      const ids = new Set(hits.map(hit => hit.number));
      const refs = new Set(hits.flatMap(hit => ["D" + hit.number, ...hit.passages.map(p => p.marker)]));
      check(ids.size === hits.length && cited.every(n => ids.has(n)) && citations.every(id => refs.has(id)));
      const stats = numbers(result.stats, ["done", "total", "full", "metadata", "missing", "reused", "updated",
        "vectorReused", "vectorUpdated"]);
      return { question, response: {
        ...(response.visual && typeof DSVisualRecord!=="undefined" && DSVisualRecord.clean(response.visual) ?
          {visual:DSVisualRecord.clean(response.visual)} : {}),
        answer, modelLabel: typeof modelLabel === "string" ? modelLabel : "", usage: usage(response.usage),
        ...(typeof response.modelKey === "string" && /^[a-f0-9]{64}$/.test(response.modelKey) ? { modelKey: response.modelKey } : {}),
        ...(Number.isSafeInteger(response.generatedAt) && response.generatedAt > 0 &&
          response.generatedAt < 8640000000000000 ? { generatedAt: response.generatedAt } : {}),
        cited: Array.from(cited), citations: Array.from(citations), sourceID: hits.map(hit => hit.itemID),
        result: { stats, hits, ...(manual ? { manual } : {}), ...(checked ? { checked } : {}),
          ...(result.projectBatch ? { projectBatch: true } : {}),
          ...(result.allFiltered ? { allFiltered: true } : {}),
          matched: Number.isSafeInteger(result.matched) && result.matched >= 0 ? result.matched : hits.length,
          ...numbers(result, ["eligible", "cacheReused", "cacheUpdated", "cacheFailed"]),
          threshold: Number.isFinite(result.threshold) ? result.threshold : undefined,
          mode: mode(result.mode), enhanced: ["embeddings", "rerank"].includes(result.enhanced) ? result.enhanced : undefined, focused: !!result.focused,
          searchQuery: typeof result.searchQuery === "string" ? result.searchQuery : question },
      } };
    });
  }

  function summary({ id, updatedAt, turns, customTitle, pinned, projectID }) {
    const question = turns[0].question.trim().replace(/\s+/g, " ");
    const chars = Array.from(question);
    const title = chars.length > 52 ? chars.slice(0, 52).join("") + "…" : question;
    return { id, ...(projectID && validID.test(projectID) ? { projectID } : {}), title: customTitle || title, customTitle: customTitle || "", pinned: !!pinned,
      updatedAt, count: turns.length };
  }

  return class DeepSeekLibraryHistory {
    constructor() {
      this.directory = PathUtils.join(Zotero.DataDirectory.dir, "zotero-deepseek", "library-history");
      this.pending = Promise.resolve();
      this.summaries = new Map();
      this.lastTime = 0;
    }

    enqueue(operation) {
      const result = this.pending.then(operation);
      this.pending = result.then(() => {}, () => {});
      return result;
    }

    copy(turns, libraryID) {
      return snapshot(turns, libraryID);
    }

    // 同一组文献共用原来的存储位置，项目内按归属过滤。删除项目后仍可通过原范围查看历史。
    sessionKey(config, scope) {
      return this.key(config, scope) + (config.projectID ? "/" + config.projectID : "");
    }

    key(config, scope) {
      const { libraryID, collectionKey, selection } = config;
      check(positive(libraryID) && (config.projectID == null || validID.test(config.projectID)));
      let target = null;
      if (scope === "collection") {
        check(itemKey(collectionKey));
        target = collectionKey;
      } else if (scope === "selection" || scope === "current") {
        check(Array.isArray(selection) && selection.length && selection.every(item => itemKey(item.key)));
        target = [...new Set(selection.map(item => item.key))].sort();
      } else check(scope === "library");
      return JSON.stringify([libraryID, scope, target]);
    }

    location(config, scope) {
      const key = this.key(config, scope);
      // 目录名长度固定，避免选中大量文献时路径过长。读取时另核对完整范围键。
      let hash = 0;
      for (let i = 0; i < key.length; i++) hash = Math.imul(31, hash) + key.charCodeAt(i) | 0;
      const libraryID = config.libraryID;
      const dir = PathUtils.join(this.directory, libraryID + "-" + scope + "-" + (hash >>> 0).toString(36));
      return { key, libraryID, dir };
    }

    path(loc, id) {
      check(typeof id === "string" && validID.test(id));
      return PathUtils.join(loc.dir, id + ".json");
    }

    async read(loc, id) {
      const path = this.path(loc, id);
      if (!await IOUtils.exists(path)) return null;
      try {
        const record = await IOUtils.readJSON(path);
        check(record.version === 1 && record.key === loc.key && record.id === id && positive(record.updatedAt));
        const turns = snapshot(record.turns, loc.libraryID);
        const customTitle = typeof record.customTitle === "string" ? record.customTitle.slice(0, 160) : "";
        const info = summary({ id, updatedAt: record.updatedAt, turns, customTitle, projectID: record.projectID, pinned: record.pinned === true });
        this.summaries.set(path, { key: loc.key, info });
        this.lastTime = Math.max(this.lastTime, info.updatedAt);
        return { ...info, turns };
      } catch {
        this.summaries.delete(path);
        throw new Error("无法读取这条文献库问答历史，已保留原文件。");
      }
    }

    async list(config, scope, query = "") {
      const loc = this.location(config, scope);
      return this.enqueue(async () => {
        const entries = [];
        const needle = query.trim().toLowerCase();
        let skipped = 0;
        if (await IOUtils.exists(loc.dir)) {
          for (const child of await IOUtils.getChildren(loc.dir)) {
            const file = PathUtils.filename(child);
            if (!file.endsWith(".json")) continue;
            const id = file.slice(0, -5);
            if (!validID.test(id)) continue;
            const path = this.path(loc, id);
            // 只在内存里缓存标题和时间，不需要维护另一个可能与会话文件不同步的索引。
            try {
              const cached = this.summaries.get(path);
              if (cached?.key !== loc.key && !await this.read(loc, id)) continue;
              const info = this.summaries.get(path).info;
              if (config.projectID && info.projectID !== config.projectID) continue;
              if (needle && !info.title.toLowerCase().includes(needle)) {
                const item = await this.read(loc, id);
                if (!item?.turns.some(t => (t.question + "\n" + t.response.answer).toLowerCase().includes(needle))) continue;
              }
              entries.push({ ...info });
            } catch { skipped++; }
          }
        }
        Object.defineProperty(entries, "skipped", { value: skipped });
        return entries.sort((a, b) => b.updatedAt - a.updatedAt);
      });
    }

    async load(config, scope, id) {
      const loc = this.location(config, scope);
      return this.enqueue(async () => {
        const item = await this.read(loc, id);
        if (item && config.projectID && item.projectID !== config.projectID) throw new Error("该会话不属于当前项目。");
        return item;
      });
    }

    async save(config, scope, { id, updatedAt, turns, customTitle, pinned }) {
      const loc = this.location(config, scope);
      const copy = snapshot(turns, loc.libraryID);
      const fresh = !id;
      const title = typeof customTitle === "string" ? customTitle.trim().slice(0, 160) : undefined;
      if (fresh) id = Zotero.getMainWindow().crypto.randomUUID();
      const path = this.path(loc, id);
      return this.enqueue(async () => {
        let old;
        if (fresh) {
          check(!await IOUtils.exists(path));
        } else {
          old = await this.read(loc, id);
          // 允许追加或重新生成最后一轮，拒绝迟到的旧请求和删除后的重新写入。
          if (!old || (config.projectID && config.projectID !== old.projectID) || (updatedAt != null && updatedAt !== old.updatedAt) || copy.length < old.count ||
              old.turns.some((t, i) => t.question !== copy[i].question)) {
            throw new Error("会话已被删除或更新，请重新打开历史记录。");
          }
        }
        const time = Math.max(Date.now(), this.lastTime + 1);
        const record = { version: 1, key: loc.key, id, updatedAt: time, turns: copy, customTitle: title ?? old?.customTitle ?? "",
          projectID: old?.projectID || config.projectID, pinned: pinned ?? old?.pinned ?? false };
        try {
          await IOUtils.makeDirectory(loc.dir, { createAncestors: true, ignoreExisting: true });
          await IOUtils.writeJSON(path, record, { tmpPath: path + ".tmp" });
        } catch {
          throw new Error("保存文献库问答失败，请检查 Zotero 数据目录的写入权限和可用空间。");
        }
        const info = summary(record);
        this.summaries.set(path, { key: loc.key, info });
        this.lastTime = time;
        return { ...info };
      });
    }

    async remove(config, scope, id) {
      const loc = this.location(config, scope);
      const path = this.path(loc, id);
      return this.enqueue(async () => {
        const item = await this.read(loc, id);
        if (!item) return false;
        if (config.projectID && item.projectID !== config.projectID) throw new Error("该会话不属于当前项目。");
        await IOUtils.remove(path);
        this.summaries.delete(path);
        return true;
      });
    }
  };
})();
