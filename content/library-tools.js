/* 所有检索增强共用来源白名单。后台增量任务只读取本机数据。 */
var DeepSeekLibraryTools = class DeepSeekLibraryTools {
  constructor(lib) {
    this.lib = lib;
    this.api = lib.plugin.api;
    this.changed = new Set();
    this.directory = lib.index.directory;
    this.rerankBatch = 50;
  }

  // 通过开关在每个文库内单独启用。仅追踪变更，不在启动时遍历库。
  auto(id) {
    return this.api.getPref("autoIndex." + id, false) === true;
  }

  setAuto(id, value) {
    this.api.setPref("autoIndex." + id, !!value);
    if (!value) this.background?.abort();
  }

  register() {
    this.observer = Zotero.Notifier.registerObserver(this, ["item"], "zds-library");
  }

  notify(event, type, ids) {
    if (type !== "item" || !["add", "modify"].includes(event) || this.closed) return;
    for (const id of ids) this.changed.add(id);
    this.schedule();
  }

  schedule() {
    if (!this.changed.size || this.closed || this.background) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush().catch(e => Zotero.logError(e)), 5000);
  }

  async flush() {
    if (this.closed || this.background) return;
    const controller = this.background = new (Zotero.getMainWindow().AbortController)();
    const { signal } = controller;
    try {
      const groups = new Map();
      for (const id of this.changed) {
        this.changed.delete(id);
        const item = Zotero.Items.get(Number(id));
        if (!item || item.deleted || !this.auto(item.libraryID) ||
            (!item.isRegularItem() && !item.isPDFAttachment())) continue;
        const parent = this.lib.plugin.extract.paperItem(item);
        if (!parent || parent.deleted) continue;
        if (!groups.has(item.libraryID)) groups.set(item.libraryID, new Map());
        groups.get(item.libraryID).set(parent.id, { id: parent.id, key: parent.key });
      }
      for (const [libraryID, items] of groups) {
        // 小批次间允许前台查询进入索引队列。
        const selected = [...items.values()];
        for (let i = 0; i < selected.length; i += 6) {
          if (!this.auto(libraryID) || signal.aborted) break;
          const config = { libraryID, scopes: [{ id: "selection" }], selection: selected.slice(i, i + 6) };
          try { await this.lib.scan({ config, scope: "selection", signal, mode: "hybrid" }); }
          catch (e) { if (!signal.aborted) Zotero.logError(e); }
        }
      }
    } finally {
      this.background = null;
      this.schedule();
    }
  }

  stop() {
    clearTimeout(this.timer);
    this.changed.clear();
    this.background?.abort();
  }

  shutdown() {
    this.closed = true;
    this.stop();
    if (this.observer != null) Zotero.Notifier.unregisterObserver(this.observer);
  }

  async coverage(config, scope, signal, progress) {
    const papers = await this.lib.papers(config, scope, signal);
    const stats = { papers: papers.length, meta: 0, pdf: 0, indexed: 0, vectors: 0, absent: 0, bytes: 0 };
    const files = new Set();
    if (await IOUtils.exists(this.directory)) {
      for (const path of await IOUtils.getChildren(this.directory)) {
        this.lib.check(signal);
        const name = PathUtils.filename(path);
        if (!name.startsWith(config.libraryID + "-")) continue;
        try {
          const info = await IOUtils.stat(path);
          if (info.type === "regular") {
            files.add(name);
            stats.bytes += info.size;
          }
        } catch {}
      }
    }
    const external = PathUtils.join(this.directory, "custom-vectors", String(config.libraryID));
    if (await IOUtils.exists(external)) {
      for (const path of await IOUtils.getChildren(external)) {
        this.lib.check(signal);
        try {
          const info = await IOUtils.stat(path);
          if (info.type === "regular") stats.bytes += info.size;
        } catch {}
      }
    }
    let count = 0;
    for (const paper of papers) {
      this.lib.check(signal);
      if (files.has(paper.libraryID + "-" + paper.key + "-meta.vec")) stats.meta++;
      for (const id of paper.pdfIDs) {
        stats.pdf++;
        const file = Zotero.Items.get(id);
        const key = this.lib.plugin.sources.keyOf(file);
        const stamp = await file.attachmentModificationTime;
        if (!stamp) { stats.absent++; continue; }
        if (!files.has(key + ".json")) continue;
        try {
          const data = await IOUtils.readJSON(PathUtils.join(this.directory, key + ".json"));
          if (data.key === key && data.stamp === stamp && this.lib.index.validBlocks(data.blocks)) {
            stats.indexed++;
            if (files.has(key + ".vec")) stats.vectors++;
          }
        } catch {}
      }
      if (++count % 50 === 0) {
        progress?.("检查本地索引 " + count + " / " + papers.length);
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    return stats;
  }

  async context(hit, passage) {
    try {
      const pdf = this.lib.requireFile(hit, passage);
      if (await pdf.attachmentModificationTime !== passage.stamp) return null;
      const data = await IOUtils.readJSON(PathUtils.join(this.directory, passage.key + ".json"));
      if (data.key !== passage.key || data.stamp !== passage.stamp) return null;
      const i = data.blocks.findIndex(b => b.id === passage.id && b.text === passage.text);
      if (i < 0) return null;
      return [data.blocks[i - 1]?.text.slice(-200), data.blocks[i].text, data.blocks[i + 1]?.text.slice(0, 200)];
    } catch { return null; }
  }

  // 原始余弦相似度和精排服务的分值不能混作同一种概率。
  defaultThreshold(method) {
    return method === "rerank" ? 0.1 : 0.35;
  }

  vectorInput(paper, all) {
    return [paper.title, paper.abstract?.slice(0, 1000),
      ...(all ? [] : paper.passages.map(b => b.text))].filter(Boolean).join("\n");
  }

  async validateSelection(config, scope, hits, signal, filters) {
    const available = await this.lib.validPapers(config, scope, hits, signal, filters);
    for (const hit of hits) {
      const current = available.get(hit.itemID);
      if (this.vectorInput({ ...current, passages: hit.passages }, false) !== this.vectorInput(hit, false)) {
        throw new Error("已选文献题录有变化，请先重新检索并核对发送内容。");
      }
    }
  }

  // 缓存只保存浮点向量及绑定输入与向量内容的校验值。每个模型仅留最近一个问题向量。
  async digest(text, vectorBytes) {
    const win = Zotero.getMainWindow();
    const prefix = new win.TextEncoder().encode(text);
    const bytes = new Uint8Array(prefix.length + (vectorBytes?.length || 0));
    bytes.set(prefix);
    if (vectorBytes) bytes.set(vectorBytes, prefix.length);
    return new Uint8Array(await win.crypto.subtle.digest("SHA-256", bytes));
  }

  async readVector(entry) {
    try {
      const bytes = await IOUtils.read(entry.path, { maxBytes: 32 + 32768 * 4 + 1 });
      if (bytes.length <= 32 || bytes.length % 4) return null;
      const data = bytes.subarray(32);
      const hash = await this.digest(entry.binding, data);
      if (!hash.every((b, i) => b === bytes[i])) return null;
      const v = new Float32Array(data.buffer, data.byteOffset, data.length / 4);
      if (Math.abs(this.cosine(v, v) - 1) > 0.0001 || !v.every(Number.isFinite)) return null;
      return v;
    } catch { return null; }
  }

  async writeVector(entry, vector) {
    const bytes = new Uint8Array(32 + vector.byteLength);
    bytes.set(new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength), 32);
    bytes.set(await this.digest(entry.binding, bytes.subarray(32)));
    await IOUtils.write(entry.path, bytes, { tmpPath: entry.path + ".tmp" });
  }

  async prepareVectors(plan, rebuild, signal) {
    const { papers, texts, query, model, expectedBase, profileID, config, all } = plan;
    const libraryID = config.libraryID;
    if (!Number.isSafeInteger(libraryID) || libraryID <= 0 ||
        papers.some(p => p.libraryID !== libraryID || typeof p.key !== "string" || !/^[A-Za-z0-9]+$/.test(p.key))) {
      throw new Error("文献不属于当前文库，请重新检索。");
    }
    const endpoint = await this.digest(JSON.stringify([1, libraryID, expectedBase, profileID, model]));
    const signature = Array.from(endpoint, b => b.toString(16).padStart(2, "0")).join("");
    const directory = PathUtils.join(this.directory, "custom-vectors", String(libraryID));
    const entries = [query, ...texts].map((text, i) => {
      const name = (i ? (all ? "meta-" : "text-") + papers[i - 1].key : "query") + "-" + signature;
      return { i, text, binding: JSON.stringify([name, text]), path: PathUtils.join(directory, name + ".vec") };
    });
    let bytes = 0;
    if (!rebuild) await this.lib.index.enqueue(async () => {
      if (!await IOUtils.exists(directory)) return;
      for (let i = 0; i < entries.length; i += 32) {
        this.lib.check(signal);
        await Promise.all(entries.slice(i, i + 32).map(async entry => {
          const vector = await this.readVector(entry);
          if (!vector) return;
          entry.dimension = vector.length;
          // 大文库分批读回，不把所有向量长期留在预览窗口。
          bytes += vector.byteLength;
          if (bytes <= 24 * 1024 * 1024) entry.vector = vector;
        }));
      }
    });
    this.lib.check(signal);
    const dims = new Set(entries.map(e => e.dimension).filter(Boolean));
    if (dims.size > 1) {
      for (const e of entries) { delete e.dimension; delete e.vector; }
    }
    const pending = entries.filter(e => !e.dimension);
    const queryCached = !!entries[0].dimension;
    const cacheReused = entries.length - pending.length - Number(queryCached);
    return { directory, entries, pending, queryCached, cacheReused, requests: Math.ceil(pending.length / 16) };
  }

  // 自定义向量检索对筛选范围的题录建模，精排则只用用户选中的候选记录。
  async plan({ config, scope, filters, query, limit = 12, hits, method, profileID, model, target, signal,
      threshold = this.defaultThreshold(method), rebuild = false }) {
    if (limit === 0) throw new Error("增强检索会排除低于阈值的文献。分析筛选后全部时请使用本地检索。");
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("请填写有效的检索篇数。");
    if (!(method === "embeddings" && ["hits", "scope"].includes(target)) &&
        !(method === "rerank" && target === "hits")) throw new Error("请选择有效的检索方式和范围。");
    if (!Number.isFinite(threshold) || (method === "embeddings" && Math.abs(threshold) > 1)) {
      throw new Error(method === "embeddings" ? "余弦阈值须在 −1 到 1 之间。" : "请输入有效的精排阈值。");
    }
    const profile = this.api.profileInfo(profileID);
    const base = profile.baseUrl;
    if (!this.api.isLocal(base) && !base.startsWith("https://")) throw new Error("请使用 HTTPS 或本机检索服务。");
    if (!query.trim() || !model.trim()) throw new Error("请先填写问题和检索模型 ID。");
    const all = method === "embeddings" && target === "scope";
    if (!all) await this.validateSelection(config, scope, hits, signal, filters);
    const papers = all ? this.lib.filter(await this.lib.papers(config, scope, signal), filters) : hits;
    if (!papers.length) throw new Error("当前范围没有可用文献。");
    const texts = papers.map(p => this.vectorInput(p, all));
    const plan = { config, scope, filters, query: query.trim(), limit, all, papers, method, profileID, model: model.trim(),
      expectedBase: base, texts, threshold, requests: Math.ceil(texts.length / this.rerankBatch) };
    if (method === "embeddings") Object.assign(plan, await this.prepareVectors(plan, rebuild, signal));
    return plan;
  }

  cosine(a, b) {
    if (a.length !== b.length) throw new Error("向量维度不一致，请检查模型或重新预览并重建缓存。");
    let score = 0;
    for (let i = 0; i < a.length; i++) score += a[i] * b[i];
    return score;
  }

  parseVectors(data, count) {
    if (!Array.isArray(data) || data.length !== count) throw new Error("向量接口返回的记录数量不匹配。");
    const ordered = [];
    for (const row of data) {
      const e = row?.embedding;
      if (!Number.isInteger(row?.index) || row.index < 0 || row.index >= count || ordered[row.index] ||
          !Array.isArray(e) || !e.length || e.length > 32768 || !e.every(Number.isFinite)) {
        throw new Error("向量格式或索引无效，请使用兼容 /embeddings 的接口。");
      }
      const norm = Math.sqrt(e.reduce((n, x) => n + x * x, 0));
      if (!norm || !Number.isFinite(norm)) throw new Error("向量长度无效。");
      ordered[row.index] = Float32Array.from(e, x => x / norm);
    }
    return ordered;
  }

  async scoreVectors(plan, signal, onProgress, send, scores) {
    const { entries, pending, directory } = plan;
    let queryVector, cacheFailed = 0;
    const score = (entry, vector) => {
      if (!entry.i) { queryVector = vector; return; }
      const value = this.cosine(queryVector, vector);
      scores[entry.i - 1] = Math.min(1, Math.max(-1, value));
    };
    const read = async entry => {
      const v = entry.vector || await this.readVector(entry);
      if (!v) throw new Error("预览后的缓存已变化，请重新预览。");
      score(entry, v);
    };
    if (plan.queryCached) await read(entries[0]);
    for (let i = 0; i < pending.length; i += 16) {
      this.lib.check(signal);
      onProgress?.("自定义向量检索 · 第 " + (1 + i / 16) + " / " + plan.requests + " 批");
      const batch = pending.slice(i, i + 16);
      const result = await send(batch.map(e => e.text));
      this.lib.check(signal);
      const vectors = this.parseVectors(result?.data, batch.length);
      batch.forEach((entry, k) => score(entry, vectors[k]));
      if (!i && entries.some(e => e.dimension && e.dimension !== queryVector.length)) {
        throw new Error("模型向量维度与缓存不一致，请勾选重建缓存并重新预览。");
      }
      await this.lib.index.enqueue(async () => {
        this.lib.check(signal);
        try { await IOUtils.makeDirectory(directory, { createAncestors: true, ignoreExisting: true }); }
        catch { cacheFailed += batch.length; return; }
        for (let k = 0; k < batch.length; k++) {
          this.lib.check(signal);
          try { await this.writeVector(batch[k], vectors[k]); }
          catch { cacheFailed++; }
        }
      });
    }
    for (let j = 1; j < entries.length; j += 32) {
      this.lib.check(signal);
      await Promise.all(entries.slice(j, j + 32).filter(e => e.dimension).map(read));
    }
    return { cacheReused: plan.cacheReused, cacheUpdated: plan.texts.length - plan.cacheReused, cacheFailed };
  }

  async enhance(plan, signal, onProgress) {
    const { config, scope, papers, query, texts, all, method, limit, filters, threshold,
      profileID, expectedBase, model } = plan;
    this.lib.check(signal);
    if (this.api.profileInfo(profileID).baseUrl !== expectedBase) throw new Error("检索服务地址已变化，请重新预览。");
    let records = papers;
    if (all) {
      const fresh = this.lib.filter(await this.lib.papers(config, scope, signal), filters);
      const byID = new Map(fresh.map(p => [p.itemID, p]));
      records = papers.map(p => byID.get(p.itemID));
      if (fresh.length !== papers.length || records.some((p, i) => p?.key !== papers[i].key)) {
        throw new Error("检索范围已变化，请重新预览。");
      }
    } else await this.validateSelection(config, scope, papers, signal, filters);
    if (records.some((p, i) => this.vectorInput(p, all) !== texts[i])) throw new Error("文献内容已变化，请重新预览。");
    const send = batch => this.api.retrieve({ profileID, expectedBase, model, method, signal, texts: batch,
      query: method === "rerank" ? query : undefined });
    const scores = [];
    let cache;
    if (method === "rerank") {
      // 接口每批从 0 编号。映射回全局位置后再做统一的阈值筛选，保留旧来源号。
      for (let start = 0; start < texts.length; start += this.rerankBatch) {
        this.lib.check(signal);
        const batch = texts.slice(start, start + this.rerankBatch);
        onProgress?.("精排 · 第 " + (start / this.rerankBatch + 1) + " / " + plan.requests + " 批");
        const result = await send(batch);
        this.lib.check(signal);
        const rows = result?.results || result?.data;
        if (!Array.isArray(rows) || rows.length !== batch.length) throw new Error("精排结果数量与候选不一致。");
        for (const row of rows) {
          const score = row?.relevance_score ?? row?.score;
          if (!Number.isFinite(score) || !Number.isInteger(row.index) || row.index < 0 ||
              row.index >= batch.length || scores[start + row.index] != null) throw new Error("精排接口返回了无效的序号或分值。");
          scores[start + row.index] = score;
        }
      }
    } else cache = await this.scoreVectors(plan, signal, onProgress, send, scores);
    this.lib.check(signal);
    const ordered = records.map((paper, i) => ({ paper, score: scores[i] }))
      .filter(row => row.score >= threshold).sort((a, b) => b.score - a.score);
    const summary = { enhanced: method, eligible: records.length, matched: ordered.length, threshold,
      searchQuery: query, ...cache };
    if (!all) return { ...summary, hits: ordered.map(({ paper, score }) => ({ ...paper, relevance: score })) };
    const chosen = ordered.slice(0, limit), hits = [];
    const rank = new DeepSeekLibraryRank(query, "keyword");
    const stats = await this.lib.index.scan(chosen.map(p => p.paper), { signal, onProgress, onDocument: paper => {
      const { itemID, libraryID, key, title, creators, date, doi, abstract } = paper;
      const passages = rank.score(paper)?.passages || [];
      const relevance = chosen[hits.length].score;
      hits.push(this.lib.numberHit({ itemID, libraryID, key, title, creators, date, doi, abstract, passages, match: "semantic", relevance }, hits.length));
    } });
    return { ...summary, stats, hits, mode: "semantic" };
  }

  markdown(turns, title) {
    if (!turns?.length) throw new Error("没有可导出的对话。");
    return "# " + (title || "文献库问答") + "\n\n" + turns.map(({ question, response }, i) =>
      "## " + (i + 1) + ". " + question + "\n\n" +
      (response.generatedAt ? (response.modelLabel || "模型未记录") + " · " + this.lib.answerContext.time(response.generatedAt) + "\n\n" : "") +
      this.lib.format(response)).join("\n\n---\n\n") + "\n";
  }

  async export(win, turns, title) {
    const text = this.markdown(turns, title);
    const { FilePicker } = ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");
    const picker = new FilePicker();
    picker.init(win, "导出 Markdown", picker.modeSave);
    picker.appendFilter("Markdown", "*.md");
    picker.defaultExtension = "md";
    picker.defaultString = (title || "文献库问答").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 56) + ".md";
    const result = await picker.show();
    if (result !== picker.returnOK && result !== picker.returnReplace) return false;
    await IOUtils.writeUTF8(picker.file, text);
    return true;
  }

  async saveNote(libraryID, turn) {
    const library = Zotero.Libraries.get(libraryID);
    if (!library?.editable) throw new Error("当前文库不可写，请改用导出。");
    const esc = text => Zotero.Utilities.htmlSpecialChars(text);
    const root = library.libraryType === "group" ? "groups/" + library.groupID : "library";
    const { question, response } = turn;
    const refs = this.lib.references(response.result);
    const links = new Map();
    for (const id of response.citations) {
      const ref = refs.get(id);
      if (!ref || ref.hit.libraryID !== libraryID) continue;
      try {
        const { hit, passage } = ref;
        if (passage) {
          const pdf = this.lib.requireFile(hit, passage);
          if (await pdf.attachmentModificationTime !== passage.stamp) continue;
          links.set(id, "zotero://open-pdf/" + root + "/items/" + pdf.key + "?page=" + passage.page);
        } else links.set(id, "zotero://select/" + root + "/items/" + this.lib.requireItem(hit).key);
      } catch {} // 已失效的来源保留旧页码文字，不建立跳转。
    }
    const body = esc(response.answer).replace(/\n/g, "<br/>").replace(/\[(D\d+(?:S\d+)?)\]/g, (_, id) => {
      const label = "〔" + (refs.get(id)?.label || "无法核对") + "〕";
      return links.has(id) ? '<a href="' + esc(links.get(id)) + '">' + label + '</a>' : label;
    });
    const citations = response.result.hits.filter(h => response.cited.includes(h.number)).map(hit =>
      "<p>[" + hit.number + "] " + esc([hit.title, hit.creators, hit.date, hit.doi].filter(Boolean).join(" · ")) + "</p>");
    const note = new Zotero.Item("note");
    note.libraryID = libraryID;
    note.setNote("<h1>" + esc(question) + "</h1><p>" + body + "</p>" + citations.join("") +
      "<p><em>文献库问答 · " + esc(response.modelLabel || "模型未记录") +
      (response.generatedAt ? " · " + this.lib.answerContext.time(response.generatedAt) : "") + " · 请核对原文</em></p>");
    await note.saveTx();
    return note.id;
  }
};
