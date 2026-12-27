/* 划词的定位只取自阅读器。模型只能提供批注内容，不能指定文件、页码或写入行为。 */
var DeepSeekReading = {
  position(raw) {
    if (!Number.isSafeInteger(raw?.pageIndex) || raw.pageIndex < 0 || raw.pageIndex > 99999) return null;
    const position = { pageIndex: raw.pageIndex };
    for (const field of ["rects", "nextPageRects"]) {
      const rects = raw[field];
      if (field === "nextPageRects" && !rects?.length) continue;
      if (!Array.isArray(rects) || !rects.length || rects.length > 500) return null;
      // 坐标来自阅读器 iframe。逐个复制数字，不将特权对象传给页面自己的 Array 方法。
      position[field] = [];
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (!Array.isArray(r) || r.length !== 4) return null;
        const rect = [r[0], r[1], r[2], r[3]];
        if (!rect.every(Number.isFinite) || rect[0] >= rect[2] || rect[1] >= rect[3]) return null;
        position[field].push(rect);
      }
    }
    return position;
  },

  async question(itemID, mode, text, annotation) {
    const prompts = {
      term: "请结合本文解释选中的术语或概念。先用一句话概括，再说明定义、在本文中的具体含义、对应的实验或理论背景及易混淆的概念。标明哪些是论文陈述，哪些是通用背景。",
      formula: "请结合本文解析选中的公式。核对上下标、正负号与断行，用 LaTeX 重写可辨认的部分。逐个解释变量和单位、物理意义、推导步骤、假设与适用条件。若符号提取不完整，指出不确定项，不要自行补造公式或推导。",
      passage: "请结合论文上下文解释以下选段。先给出中文释义，再说明这段在论文中的作用，以及它与论文主要结论的关系。",
    };
    const item = Zotero.Items.get(itemID);
    if (!item || item.deleted || !prompts[mode]) throw new Error("请重新打开原文再选择。");
    const position = this.position(annotation?.position);
    const page = position ? "（PDF 第 " + (position.pageIndex + 1) + " 页）" : "";
    const content = prompts[mode] + "\n\n选段" + page + "\n\"\"\"\n" + text + "\n\"\"\"";
    if (!position || !item.isPDFAttachment()) return { content };
    const key = Zotero.DeepSeek.sources.keyOf(item);
    const pageLabel = String(annotation.pageLabel || position.pageIndex + 1);
    const sortIndex = String(annotation.sortIndex || "");
    const stamp = await item.attachmentModificationTime;
    return { content, selection: stamp ? { key, stamp, position, pageLabel, sortIndex, text, mode } : undefined };
  },

  // 用简短的问题和原文代替内部说明，保留可核对的选段和页码。
  display(message) {
    const selection = message?.selection;
    const label = { term: "划词解释", formula: "公式解析", passage: "解读选段" }[selection?.mode];
    if (!label || !Number.isSafeInteger(selection.position?.pageIndex)) return message?.content || "";
    return label + " · 第 " + (selection.position.pageIndex + 1) + " 页\n" + selection.text;
  },

  // 长文或语义检索可能遗漏公式附近的定义。仅为这次回答补入选段前后文。
  async withSelection(plugin, item, source, selection, timeout, signal) {
    if (!item?.isPDFAttachment() || item.deleted || !selection.stamp ||
        plugin.sources.keyOf(item) !== selection.key || await item.attachmentModificationTime !== selection.stamp) {
      throw new Error("原 PDF 已改变，请重新选择要解释的内容。");
    }
    const position = this.position(selection.position);
    if (!position || signal?.aborted || / · 可提取正文$/.test(source.sourceLabel)) return source;
    const full = await plugin.sources.read(item, "full", timeout, signal);
    if (full.stamp !== selection.stamp || full.key !== selection.key || !full.blocks?.length || signal?.aborted) return source;
    const page = position.pageIndex + 1;
    if (!full.blocks.some(b => b.id.startsWith("P" + page + "."))) return source;
    const normalize = s => s.normalize("NFKC").toLowerCase().replace(/\s/g, "");
    const needle = normalize(selection.text).slice(0, 48);
    const at = full.blocks.findIndex(b => b.id.startsWith("P" + page + ".") && normalize(b.text).includes(needle));
    const near = at >= 0 ? full.blocks.slice(Math.max(0, at - 3), at + 5) :
      full.blocks.filter(b => b.id.startsWith("P" + page + ".") ||
        (position.nextPageRects && b.id.startsWith("P" + (page + 1) + "."))).slice(0, 18);
    const ids = new Set(source.blocks.map(b => b.id));
    const add = near.filter(b => !ids.has(b.id));
    if (!add.length) return source;
    const blocks = [...add, ...source.blocks];
    return { ...source, key: full.key, sourceID: full.sourceID, stamp: full.stamp, blocks,
      fulltext: blocks.map(b => "[" + b.id + "] " + b.text).join("\n"),
      sourceLabel: (source.blocks.length ? source.sourceLabel + " · " : "") + "选段附近 " + add.length + " 段" };
  },

  async annotate(plugin, itemID, selection, answer) {
    const pdf = Zotero.Items.get(itemID);
    const position = this.position(selection?.position);
    if (!pdf?.isPDFAttachment() || pdf.deleted || !position || !selection.text?.trim() ||
        plugin.sources.keyOf(pdf) !== selection.key || !selection.stamp ||
        await pdf.attachmentModificationTime !== selection.stamp) {
      throw new Error("未能确认原 PDF 选区，请重新划词或保存为笔记。");
    }
    if (!pdf.isEditable() || pdf.parentItem?.deleted) throw new Error("当前文库不允许添加批注。");
    if (answer.partial || answer.role !== "assistant" || !answer.content?.trim()) throw new Error("请先完成回答。");
    if (JSON.stringify(position).length > 64000) throw new Error("选区过长，请改为保存笔记。");
    const sortIndex = /^\d{5}\|\d{6}\|\d{5}$/.test(selection.sortIndex) ? selection.sortIndex :
      String(position.pageIndex).padStart(5, "0") + "|000000|00000";
    const comment = "AI 解读 · " + (answer.modelLabel || "DeepSeek") + "\n" +
      plugin.citations.format(answer.content, answer.citations, itemID);
    const key = Zotero.DataObjectUtilities.generateKey();
    if (Zotero.Items.getByLibraryAndKey(pdf.libraryID, key)) throw new Error("请重试以创建新的批注。");
    await Zotero.Annotations.saveFromJSON(pdf, {
      type: "highlight", key, text: selection.text, position, pageLabel: selection.pageLabel,
      sortIndex, comment, color: "#2ea8e5",
    });
    return "已保存为第 " + (position.pageIndex + 1) + " 页的 Zotero 高亮批注。";
  },
};
