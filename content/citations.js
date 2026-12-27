/* 段落 ID 只在本轮提供给模型的原文表中解析，不从回答读取 URL、附件 ID 或坐标。 */
var DeepSeekCitations = (function () {
  const marker = /\[((?:D[1-9]\d*)?P[0-9]{1,6}\.[0-9]{1,6})\]/g;
  const pageOf = id => Number(id.split("P")[1].split(".")[0]);
  const paperOf = id => Number(id.match(/^D([1-9]\d*)P/)?.[1] || 0);
  const label = id => (paperOf(id) ? "文献 " + paperOf(id) + " · " : "") + "第 " + pageOf(id) + " 页";
  const invalid = "〔未匹配原文〕";

  // 只展开同一附件、同一页（或同一文献）的明确连续段号，仍逐个检查当轮白名单。
  // 页与页之间没有连续段号关系，禁止猜测跨页范围。限定展开量避免异常长输入。
  function expand(text, family = "pdf") {
    const allowed = family === "library" ? /^(D[1-9]\d*S|D)([1-9]\d*)$/ :
      family === "vision" ? /^(I\dT|I)([1-9]\d?)$/ : /^((?:D[1-9]\d*)?P[1-9]\d{0,5}\.)([1-9]\d{0,5})$/;
    const bad = family === "library" ? "〔未匹配来源〕" : family === "vision" ? "〔未匹配选区〕" : invalid;
    // 仅限制区间自动展开的工作量，高位文献号本身不受限。
    const maxExpansion = family === "library" ? 10000 : 50;
    let remaining = 10000;
    return text.replace(/\[\s*((?:D|P|I)\d[DPIST0-9.,，、;；\t \u00a0~～至–—−‐‑-]{1,200})\s*\]/g, (token, body) => {
      let prefix = "";
      const output = new Set();
      const resolve = raw => {
        if (/^\d+$/.test(raw) && prefix) raw = prefix + raw;
        if (/^D\d+P/.test(prefix) && /^P/.test(raw)) raw = prefix.split("P")[0] + raw;
        if (/^D\d+S$/.test(prefix) && /^S/.test(raw)) raw = prefix.slice(0, -1) + raw;
        if (/^I\dT$/.test(prefix) && /^T/.test(raw)) raw = prefix.slice(0, -1) + raw;
        return allowed.exec(raw);
      };
      for (const part of body.trim().replace(/\s*([-~～至–—−‐‑])\s*/g, "$1").split(/\s*[,，、;；]\s*|\s+(?=[DPI])/)) {
        const endpoints = part.split(/\s*[-~～至–—−‐‑]\s*/);
        const first = resolve(endpoints[0]);
        if (!first) return prefix ? bad : token;
        prefix = first[1];
        const last = endpoints.length === 1 ? first : resolve(endpoints[1]);
        if (endpoints.length > 2 || !last || prefix !== last[1] || +last[2] < +first[2] ||
            !Number.isSafeInteger(+last[2])) return bad;
        const extra = +last[2] - +first[2];
        if (extra >= maxExpansion || extra > remaining) return bad;
        remaining -= extra;
        for (let i = +first[2]; i <= +last[2]; i++) {
          output.add("[" + prefix + i + "]");
          if (output.size > maxExpansion) return bad;
        }
      }
      return [...output].join("");
    });
  }

  function collect(content, source, prefix = "") {
    if (!source.blocks.length) return [];
    const ids = new Set();
    for (const match of expand(content).matchAll(marker)) ids.add(match[1]);
    return source.blocks.filter(block => ids.has(prefix + block.id)).map(({id, text}) =>
      ({ id: prefix + id, text, key: source.key, stamp: source.stamp }));
  }

  function table(citations, itemID) {
    const records = new Map();
    if (!itemID || !Array.isArray(citations) || !citations.length) return records;
    for (const ref of citations) {
      if (!ref || typeof ref.id !== "string") continue;
      const paper = paperOf(ref.id);
      const targetID = Array.isArray(itemID) ? itemID[paper - 1] : !paper && itemID;
      if (!targetID) continue;
      const item = Zotero.Items.get(targetID);
      if (item?.isPDFAttachment() && ref.key === DeepSeekSources.keyOf(item) &&
          /^(?:D[1-9]\d*)?P[1-9]\d{0,5}\.[1-9]\d{0,5}$/.test(ref.id) &&
          typeof ref.text === "string" && ref.text.trim() && ref.text.length <= 520) {
        records.set(ref.id, { ...ref, targetID });
      }
    }
    return records;
  }

  // 对齐 PDFWorker 和阅读器的字符序列，保留每个字符的原始坐标索引。
  const compact = s => s.normalize("NFKD").replace(/[\s\u00ad\u200b]/g, "");
  function positionFor(chars, text, pageIndex) {
    const needle = compact(text);
    if (!needle) return null;
    const offsets = [];
    let raw = "";
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (ch.ignorable) continue;
      const value = compact(ch.c || ch.u || "");
      raw += value;
      for (let j = 0; j < value.length; j++) offsets.push(i);
    }
    const start = raw.indexOf(needle);
    // 页面内有多处相同的短句时只定位到页面。
    if (start < 0 || raw.indexOf(needle, start + 1) >= 0) return null;
    const rects = [];
    let line = null;
    for (let i = offsets[start]; i <= offsets[start + needle.length - 1]; i++) {
      const ch = chars[i];
      const rect = ch.rect || ch.inlineRect;
      if (!rect || rect.length !== 4 || !Array.from(rect).every(Number.isFinite)) continue;
      const [x1, y1, x2, y2] = rect;
      if (!line) line = [x1, y1, x2, y2];
      line[0] = Math.min(line[0], x1, x2);
      line[1] = Math.min(line[1], y1, y2);
      line[2] = Math.max(line[2], x1, x2);
      line[3] = Math.max(line[3], y1, y2);
      if (ch.lineBreakAfter || ch.paragraphBreakAfter) {
        rects.push(line);
        line = null;
      }
    }
    if (line) rects.push(line);
    return rects.length ? { pageIndex, rects } : null;
  }

  async function open(itemID, ref, win) {
    const item = Zotero.Items.get(itemID);
    if (!item?.isPDFAttachment() || DeepSeekSources.keyOf(item) !== ref.key || item.deleted) {
      throw new Error("未找到引用的 PDF 附件。");
    }
    if (ref.stamp && await item.attachmentModificationTime !== ref.stamp) {
      throw new Error("PDF 已修改，原页码可能失效。请重新生成回答。");
    }
    const pageIndex = pageOf(ref.id) - 1;
    const owner = win?.Zotero_Tabs ? win : Zotero.getMainWindow();
    const reader = await Zotero.Reader.open(itemID, { pageIndex }, { window: owner });
    if (!reader) return false;
    // 使用 Zotero 原生的临时定位高亮。旧阅读器、重复文本或坐标不全时保留页级跳转。
    try {
      await reader._initPromise;
      const view = reader._internalReader?._lastView;
      await view?.initializedPromise;
      const pdfWin = view?._iframeWindow;
      const pdf = pdfWin?.PDFViewerApplication?.pdfDocument;
      if (!pdf?.getPageData) return false;
      const args = owner.Cu.cloneInto({ pageIndex }, pdfWin);
      const page = await pdf.getPageData(args);
      const position = positionFor(page.chars, ref.text, pageIndex);
      if (position) {
        await reader.navigate({ position });
        return true;
      }
    } catch (error) {
      Zotero.debug("[zotero-deepseek] 已定位页码，无法高亮 " + error);
    }
    return false;
  }

  function decorate(el, citations, itemID, notice) {
    if (!Array.isArray(citations)) return;
    const records = table(citations, itemID);
    const byPage = new Map();
    for (const id of records.keys()) {
      const key = id.split(".")[0];
      byPage.set(key, (byPage.get(key) || 0) + 1);
    }
    const doc = el.ownerDocument;
    const walker = doc.createTreeWalker(el, 4); // SHOW_TEXT
    const nodes = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (/\[\s*[DP]/.test(node.data) && !node.parentElement.closest("code, pre, math, button, a")) nodes.push(node);
    }
    for (const node of nodes) {
      const fragment = doc.createDocumentFragment();
      let offset = 0;
      const expanded = expand(node.data);
      if (expanded !== node.data) node.data = expanded;
      for (const match of node.data.matchAll(marker)) {
        const id = match[1];
        const ref = records.get(id);
        fragment.append(node.data.slice(offset, match.index));
        offset = match.index + match[0].length;
        if (!ref) {
          fragment.append(invalid);
          continue;
        }
        const btn = doc.createElementNS("http://www.w3.org/1999/xhtml", "button");
        btn.type = "button";
        btn.className = "zds-cite";
        const [page, paragraph] = id.split(".");
        btn.textContent = label(id) + (byPage.get(page) > 1 ? " · 第 " + paragraph + " 段" : "");
        btn.title = "查看 PDF " + btn.textContent + "\n" + ref.text;
        btn.setAttribute("aria-label", btn.title);
        btn.addEventListener("click", async event => {
          event.stopPropagation();
          btn.disabled = true;
          try {
            const highlighted = await open(ref.targetID, ref, doc.defaultView);
            if (!highlighted) notice?.("已跳转至 PDF " + label(id) + "，未能精确高亮。", false);
          } catch (error) {
            notice?.(error.message || "无法打开原文。", true);
          } finally {
            btn.disabled = false;
          }
        });
        fragment.append(btn);
      }
      if (offset) {
        fragment.append(node.data.slice(offset));
        node.replaceWith(fragment);
      }
    }
  }

  function render(el, message, itemID, notice) {
    DeepSeekMarkdown.render(el, message.content);
    decorate(el, message.citations, itemID, notice);
  }

  function format(text, citations, itemID, asHTML = false) {
    if (!Array.isArray(citations)) return text;
    const records = table(citations, itemID);
    return expand(text).replace(marker, (_, id) => {
      if (!records.has(id)) return invalid;
      const plain = "〔PDF " + label(id) + "〕";
      if (!asHTML) return plain;
      const attachment = Zotero.Items.get(records.get(id).targetID);
      const library = Zotero.Libraries.get(attachment.libraryID);
      const path = library.libraryType === "group" ? "groups/" + library.groupID : "library";
      const url = "zotero://open-pdf/" + path + "/items/" + attachment.key + "?page=" + pageOf(id);
      return '<a href="' + url + '">' + plain + "</a>";
    });
  }
  return { expand, collect, positionFor, render, decorate, format, open };
})();
