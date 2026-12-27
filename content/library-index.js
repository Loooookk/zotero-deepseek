/* 文献库问答的本地分页索引。以本次选定的条目为准，不枚举旧缓存作为候选文献。 */
var DeepSeekLibraryIndex = class DeepSeekLibraryIndex {
  constructor(plugin) {
    this.plugin = plugin;
    this.directory = PathUtils.join(Zotero.DataDirectory.dir, "zotero-deepseek", "library-index");
    this.pending = Promise.resolve();
  }

  // 同一索引的写入和清空按顺序执行。中途停止后，已完成的附件可以继续复用。
  enqueue(operation) {
    const result = this.pending.then(operation);
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  clear() {
    this.plugin.ocr?.cancelAll();
    return this.enqueue(async () => {
      await IOUtils.remove(this.directory, { recursive: true, ignoreAbsent: true });
      this.plugin.sources?.clear?.();
    });
  }

  check(signal) {
    if (!signal?.aborted) return;
    const error = new Error("已停止文献库检索。");
    error.name = "AbortError";
    throw error;
  }

  validBlocks(blocks) {
    if (!Array.isArray(blocks) || !blocks.length) return false;
    // 页码可跳过空白页，同页内段号必须从 1 连续递增。
    let page = 0, part = 0;
    for (const block of blocks) {
      const match = typeof block?.id === "string" && /^P([1-9]\d{0,5})\.([1-9]\d{0,5})$/.exec(block.id);
      if (!match || typeof block.text !== "string" || !block.text.trim() || block.text.length > 520) return false;
      const p = Number(match[1]), n = Number(match[2]);
      if (p < page || n !== (page === p ? part + 1 : 1)) return false;
      page = p;
      part = n;
    }
    return true;
  }

  async readFile(paper, id, signal, timeout) {
    const sources = this.plugin.sources;
    let pdf, stamp, path, key, blocks, name;
    let reused = false;
    try {
      pdf = Zotero.Items.get(id);
      if (!pdf || pdf.deleted || !pdf.isPDFAttachment() || pdf.libraryID !== paper.libraryID ||
          (pdf.id !== paper.itemID && pdf.parentItemID !== paper.itemID)) return null;
      key = sources.keyOf(pdf);
      if (!/^\d+-[A-Za-z0-9]+$/.test(key)) return null;
      // Zotero 直接读取磁盘文件的修改时间，文件不存在时返回 undefined。
      stamp = await pdf.attachmentModificationTime;
      if (!Number.isFinite(stamp) || stamp <= 0) return null;
      this.check(signal);
      path = PathUtils.join(this.directory, key + ".json");
      name = pdf.attachmentFilename || "";
      let stored;
      try {
        stored = await IOUtils.readJSON(path);
      } catch {} // 首次提取或 JSON 损坏，重新从 PDF 建立。
      this.check(signal);
      const valid = stored?.ocr ? this.plugin.ocr?.valid(stored, key, stamp) :
        stored?.version === 1 && stored.key === key && stored.stamp === stamp && this.validBlocks(stored.blocks);
      if (valid) {
        blocks = stored.blocks;
        if (stored.ocr?.engine === "vision-1") name += " · 本机 OCR";
        reused = true;
      } else {
        const source = await sources.read(pdf, "full", timeout, signal);
        this.check(signal);
        if (source.sourceID !== id || source.key !== key || source.stamp !== stamp ||
            !this.validBlocks(source.blocks)) return null;
        blocks = source.blocks;
      }
      if (pdf.deleted || sources.keyOf(pdf) !== key || await pdf.attachmentModificationTime !== stamp) return null;
    } catch {
      this.check(signal);
      return null;
    }
    this.check(signal);
    if (!reused) {
      try {
        await IOUtils.writeJSON(path, { version: 1, key, stamp, blocks }, { tmpPath: path + ".tmp" });
      } catch {
        throw new Error("无法保存本地文献索引，请检查 Zotero 数据目录的写入权限和可用空间。");
      }
    }
    return { file: { sourceID: id, key, stamp, blocks, name }, reused };
  }

  scan(papers, { signal, onProgress, onDocument } = {}) {
    return this.enqueue(async () => {
      this.check(signal);
      const stats = { done: 0, total: papers.length, full: 0, metadata: 0, reused: 0, updated: 0, missing: 0 };
      const timeout = Number(this.plugin.api.getPref("fulltextTimeout", 20)) * 1000;
      onProgress?.({ ...stats });
      if (!stats.total) return stats;
      try {
        await IOUtils.makeDirectory(this.directory, { createAncestors: true, ignoreExisting: true });
      } catch {
        throw new Error("无法创建文献索引目录，请检查 Zotero 数据目录的写入权限。");
      }
      let lastYield = Date.now();
      for (const paper of papers) {
        this.check(signal);
        const files = [];
        for (const id of new Set(paper.pdfIDs)) {
          this.check(signal);
          const record = await this.readFile(paper, id, signal, timeout);
          this.check(signal);
          if (record) {
            files.push(record.file);
            stats[record.reused ? "reused" : "updated"]++;
          } else {
            stats.missing++;
          }
        }
        // 排序器逐篇接收，仅由它保留命中内容，不在这里汇集全库正文。
        await onDocument?.({ ...paper, files });
        this.check(signal);
        stats.done++;
        stats[files.length ? "full" : "metadata"]++;
        // 大量无附件条目只产生微任务，需主动让出主线程，保证停止按钮可用。
        const yieldNow = Date.now() - lastYield >= 35;
        if (stats.done === 1 || yieldNow || stats.done === stats.total) onProgress?.({ ...stats });
        if (yieldNow && stats.done < stats.total) {
          await new Promise(resolve => setTimeout(resolve, 0));
          lastYield = Date.now();
        }
      }
      this.check(signal);
      return stats;
    });
  }
};
