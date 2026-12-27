/*
 * 文献信息提取：元数据 + PDF 全文
 *
 * 全文读取顺序：
 *   1. Zotero 索引时留下的 .zotero-ft-cache 缓存文件（快）
 *   2. 本插件自建的提取缓存（数据目录/zotero-deepseek-cache，键含附件修改时间）
 *   3. Zotero.PDFWorker.getFullText() 现场提取（慢，首次几十秒，结果写入自建缓存）
 * 提取支持超时降级：超过上限就放弃全文（后台继续提取并写缓存，下次就快）。
 */

var DeepSeekExtract = (function () {
  // 送入模型的最大字符数（总结更短：开头+结尾精华；创新点/方法更长）
  // 问答需要完整检索论文任意位置，截断上限更高且取纯头部
  const MAX_CHARS = { summary: 12000, innovations: 20000, methods: 20000, qa: 80000, default: 20000 };

  function getCacheDir() {
    return PathUtils.join(Zotero.DataDirectory.dir, "zotero-deepseek-cache");
  }

  // attachmentModificationTime 是异步属性（返回 Promise），需要 await
  async function getCachePath(att) {
    let mtime = 0;
    try {
      mtime = Math.floor((await att.attachmentModificationTime) / 1000) || 0;
    } catch (e) {
      try {
        mtime = att.attachmentLastProcessedModificationTime || 0;
      } catch (e2) {}
    }
    return PathUtils.join(getCacheDir(), att.id + "-" + mtime + ".txt");
  }

  async function ensureCacheDir() {
    try {
      await IOUtils.makeDirectory(getCacheDir(), { ignoreExisting: true });
    } catch (e) {}
  }

  // 智能截断：保留开头 60% + 结尾 40%（PDF 开头是摘要/引言，结尾是结论）
  function truncate(text, maxChars) {
    if (!text) {
      return "";
    }
    if (text.length <= maxChars) {
      return text;
    }
    const headLen = Math.floor(maxChars * 0.6);
    const tailLen = maxChars - headLen;
    return (
      text.slice(0, headLen) +
      "\n\n……（中部省略）……\n\n" +
      text.slice(text.length - tailLen)
    );
  }

  function formatCreators(creators) {
    if (!creators || !creators.length) {
      return "";
    }
    return (
      creators
        .slice(0, 12)
        .map((c) => {
          const name = c.lastName || c.name || "";
          return c.firstName ? name + " " + c.firstName : name;
        })
        .join(", ") + (creators.length > 12 ? " 等" : "")
    );
  }

  // 阅读器传入 PDF 附件，元数据和笔记归属父条目，全文仍取当前 PDF。
  function paperItem(item) {
    if (item.isAttachment() && item.parentItemID) {
      return Zotero.Items.get(item.parentItemID) || item;
    }
    return item;
  }

  async function buildItemPayload(source, mode, timeoutMs) {
    const item = paperItem(source);
    const meta = {
      title: item.getField("title") || "",
      creators: formatCreators(item.getCreators()),
      publicationTitle:
        item.getField("publicationTitle") ||
        item.getField("proceedingsTitle") ||
        item.getField("bookTitle") ||
        "",
      date: item.getField("date") || item.getField("year") || "",
      doi: item.getField("DOI") || "",
      url: item.getField("url") || "",
      abstract: item.getField("abstractNote") || "",
      itemType: "",
      tags: "",
    };
    try {
      meta.itemType = Zotero.ItemTypes.getName(item.itemTypeID);
    } catch (e) {}
    try {
      const tags = item.getTags();
      if (tags && tags.length) {
        meta.tags = tags.map((t) => t.tag).join("、");
      }
    } catch (e) {}
    // mode === "meta" 时跳过全文提取（如多篇对比：只需元数据与摘要，保证批量速度）
    const fulltext = mode === "meta" ? "" : await getFulltext(source, mode, timeoutMs);
    return { meta, fulltext };
  }

  function isPDFAttachment(att) {
    try {
      if (typeof att.isPDFAttachment === "function") {
        return att.isPDFAttachment();
      }
    } catch (e) {}
    try {
      if (att.isFileAttachment()) {
        const ct = att.attachmentContentType || att.attachmentMIMEType || "";
        return ct === "application/pdf";
      }
    } catch (e) {}
    return false;
  }

  function maxCharsFor(mode) {
    return MAX_CHARS[mode] || MAX_CHARS.default;
  }

  async function getFulltext(item, mode, timeoutMs, cacheOnly = false) {
    const maxChars = maxCharsFor(mode);
    // 问答模式用纯头部截断（保持连续性），其余模式用头尾截断
    const cut = (text) => (mode === "qa" ? truncateHead(text, maxChars) : truncate(text, maxChars));
    const attachments = item.isAttachment()
      ? [item]
      : await Zotero.Items.getAsync(item.getAttachments());

    for (const att of attachments.filter(isPDFAttachment)) {
      // 手动识别的扫描页经附件和版本核验后优先使用。
      try {
        const row = await Zotero.DeepSeek?.ocr?.cached(att, await att.attachmentModificationTime);
        if (row) return cut(row.blocks.map(b => b.text).join("\n"));
      } catch {}
      // 1) 链接文件的索引缓存也在 Zotero 存储目录中，不能从 PDF 的路径推断。
      try {
        const cachePath = Zotero.FullText.getItemCacheFile(att).path;
        const cached = await IOUtils.readUTF8(cachePath);
        if (cached && cached.length > 300) {
          return cut(cached);
        }
      } catch (e) {}

      // 2) 本插件自建缓存（快）
      try {
        const myCache = await IOUtils.readUTF8(await getCachePath(att));
        if (myCache && myCache.length > 300) {
          return cut(myCache);
        }
      } catch (e) {}

      // 3) 现场提取 PDF 文本（首次几十秒，结果写自建缓存）
      if (cacheOnly) continue;
      const extractPromise = (async () => {
        const result = await Zotero.PDFWorker.getFullText(att.id, null);
        if (result && result.text && result.text.length > 300) {
          try {
            await ensureCacheDir();
            await IOUtils.writeUTF8(await getCachePath(att), result.text);
          } catch (e) {
            Zotero.debug("[zotero-deepseek] 写全文缓存失败: " + e);
          }
          return cut(result.text);
        }
        return "";
      })();

      let timer;
      try {
        const result = timeoutMs > 0
          ? await Promise.race([
              extractPromise,
              new Promise((resolve) => {
                timer = setTimeout(() => resolve(null), timeoutMs);
              }),
            ])
          : await extractPromise;
        if (result === null) {
          // 超时后让提取继续在后台写缓存。
          Zotero.debug("[zotero-deepseek] 全文提取超时（" + timeoutMs + "ms），降级为摘要分析");
          return "";
        }
        if (result) {
          return result;
        }
      } catch (e) {
        Zotero.debug("[zotero-deepseek] PDFWorker.getFullText failed: " + e);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    }
    return "";
  }

  // 简单的 HTML 转纯文本
  function htmlToText(html) {
    return String(html || "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  // 收集一条文献的零散阅读材料：子笔记 + PDF 标注（摘录与批注），全部同步
  function collectReadingMaterials(item) {
    let notesText = "";
    let annotationsText = "";
    try {
      const noteIDs = item.getNotes ? item.getNotes() : [];
      const parts = [];
      for (const nid of noteIDs) {
        try {
          const note = Zotero.Items.get(nid);
          const t = htmlToText(note.getNote());
          if (t) {
            parts.push(t);
          }
        } catch (e) {}
      }
      if (parts.length) {
        notesText = parts.map((t, i) => "【笔记 " + (i + 1) + "】\n" + t).join("\n\n");
      }
    } catch (e) {}

    try {
      const parts = [];
      for (const aid of item.getAttachments()) {
        let att;
        try {
          att = Zotero.Items.get(aid);
        } catch (e) {
          continue;
        }
        let anns = [];
        try {
          anns = att && att.getAnnotations ? att.getAnnotations() : [];
        } catch (e) {
          continue;
        }
        for (const a of anns) {
          try {
            const text = String(a.annotationText || "").trim();
            const comment = String(a.annotationComment || "").trim();
            if (!text && !comment) {
              continue;
            }
            parts.push(
              (text ? "摘录: " + text : "") +
                (comment ? (text ? "\n批注: " : "批注: ") + comment : "")
            );
          } catch (e) {}
        }
      }
      if (parts.length) {
        annotationsText = parts.map((t, i) => i + 1 + ". " + t).join("\n");
      }
    } catch (e) {}
    return { notesText, annotationsText };
  }

  // 同步判断是否有可整理的材料（供菜单可见性控制）
  function hasReadingMaterials(item) {
    try {
      const { notesText, annotationsText } = collectReadingMaterials(item);
      return !!(notesText || annotationsText);
    } catch (e) {
      return false;
    }
  }

  // 纯头部截断（问答场景：不丢中间与结尾的连续性，超出部分提示）
  function truncateHead(text, maxChars) {
    if (!text || text.length <= maxChars) {
      return text;
    }
    return (
      text.slice(0, maxChars) +
      "\n\n……（论文较长，以上为前 " + Math.round((maxChars / text.length) * 100) + "% 内容，其余部分未能提供）"
    );
  }

  return {
    paperItem,
    maxCharsFor,
    buildItemPayload,
    getFulltext,
    truncate,
    truncateHead,
    collectReadingMaterials,
    hasReadingMaterials,
    htmlToText,
  };
})();
