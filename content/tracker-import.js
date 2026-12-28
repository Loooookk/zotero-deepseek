/* 仅由用户点击「加入项目」时调用。复用项目写队列，查重、入库及追加成员串行完成。 */
var DSTrackerImport = class DSTrackerImport {
  constructor(plugin) {
    this.projects = plugin.projects;
  }

  static doi(value) {
    const id = String(value || "").trim().replace(/^(?:doi\s*:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i, "");
    return /^10\.\d{4,9}\/[^\s<>"]+$/i.test(id) ? id.toLowerCase() : "";
  }

  static arxiv(value) {
    const id = String(value || "").trim().replace(/^(?:https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf|html)\/|arxiv\s*:\s*|10\.48550\/arxiv\.)/i, "");
    const hit = id.match(/^(\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v(\d+))?(?:\.pdf)?(?:[?#\s]|$)/i);
    return hit ? { arxiv: hit[1].toLowerCase(), version: hit[2] || "" } : null;
  }

  static titleKey(value) {
    return String(value || "").normalize("NFKC").toLowerCase()
      .replace(/<\/?(?:i|b|sub|sup|em|strong)>|\\(?:textsubscript|textsuperscript|mathrm|textrm|text)\b/g, "")
      .replace(/[\s\p{P}$\u200b]/gu, "");
  }

  static identifiers(item) {
    const extra = item.getField("extra") || "";
    const url = item.getField("url") || "";
    const doi = this.doi(item.getField("DOI")) || this.doi(extra.match(/^doi\s*:\s*(\S+)/im)?.[1]) ||
      this.doi(url.split(/[?#]/)[0]);
    const preprint = this.arxiv(item.getField("archiveID")) ||
      this.arxiv(extra.match(/^arxiv\s*:\s*(\S+)/im)?.[1]) || this.arxiv(url) || this.arxiv(doi);
    return { doi, arxiv: preprint?.arxiv || "", version: preprint?.version || "", url };
  }

  static seed(item) {
    const fields = this.identifiers(item);
    const authors = item.getCreators().map(c => c.name || [c.firstName, c.lastName].filter(Boolean).join(" ")).filter(Boolean);
    return {
      ...fields, authors, title: item.getField("title") || item.attachmentFilename || "",
      abstract: item.getField("abstractNote") || "", date: item.getField("date") || "",
      journal: item.getField("publicationTitle") || item.getField("repository") || "",
    };
  }

  static normalize(paper) {
    const text = value => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
    const title = text(paper?.title);
    if (!title || !this.titleKey(title)) throw new Error("题录缺少标题，未导入。");
    let url = "";
    if (paper.url) {
      try {
        const parsed = new URL(paper.url);
        if (/^https?:$/.test(parsed.protocol) && !parsed.username && !parsed.password) url = parsed.href;
      } catch {}
    }
    const doi = this.doi(paper.doi) || this.doi(url.split(/[?#]/)[0]);
    const preprint = this.arxiv(paper.arxiv) || this.arxiv(url) || this.arxiv(doi);
    const arxiv = preprint?.arxiv || "";
    const version = String(paper.version || "").match(/^v?(\d+)$/i)?.[1] || preprint?.version || "";
    if (!url) url = doi ? "https://doi.org/" + doi : arxiv ? "https://arxiv.org/abs/" + arxiv : "";
    return { title, doi, arxiv, version, url, journal: text(paper.journal), date: text(paper.date),
      abstract: text(paper.abstract), authors: Array.isArray(paper.authors) ? paper.authors.map(text).filter(Boolean) : [] };
  }

  static library(lib) {
    if (!Number.isSafeInteger(lib) || lib <= 0) throw new Error("文库编号无效。");
    const library = Zotero.Libraries.get(lib);
    if (!library || library.libraryID !== lib || !["user", "group"].includes(library.libraryType) ||
        !library.editable || library.archived) throw new Error("目标文库不可编辑或已失效。");
    return library;
  }

  async existing(lib, paper, members) {
    const title = DSTrackerImport.titleKey(paper.title);
    const formal = id => id && !/^10\.48550\/arxiv\./i.test(id);
    const keys = new Set(members.map(p => p.key));
    let best, rank = 0, ambiguous = false, last = Date.now();
    for (const item of await Zotero.Items.getAll(lib, true, false)) {
      if (Date.now() - last > 35) {
        await new Promise(resolve => setTimeout(resolve, 0));
        last = Date.now();
      }
      if (!item || item.deleted || item.parentItemID || item.libraryID !== lib ||
          !(item.isRegularItem() || item.isPDFAttachment())) continue;
      const ref = DSTrackerImport.identifiers(item);
      let score = 0;
      if (paper.doi && paper.doi === ref.doi) score = 3;
      else if (paper.arxiv && paper.arxiv === ref.arxiv) score = 2;
      else {
        // 同名但拥有不同正式 DOI 或预印本号的记录不可直接合并。
        if ((formal(paper.doi) && formal(ref.doi)) || (paper.arxiv && ref.arxiv)) continue;
        if (title !== DSTrackerImport.titleKey(item.getField("title"))) continue;
        score = 1;
      }
      if (score > rank || (score === rank && keys.has(item.key) && !keys.has(best.key))) {
        best = item;
        rank = score;
        ambiguous = false;
      } else if (rank === 1 && !keys.has(best.key)) ambiguous = true;
    }
    if (ambiguous) throw new Error("文库中有多篇同名文献，请在项目中手动关联。");
    return best;
  }

  async add(lib, pid, paper) {
    if (typeof pid !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(pid) ||
        [paper?.libraryID, paper?.lib].some(id => id != null && id !== lib)) {
      throw new Error("项目编号无效或候选来自其他文库。");
    }
    const p = DSTrackerImport.normalize(paper);
    const projects = this.projects;
    return projects.enqueue(async () => {
      await DSTrackerImport.library(lib).waitForDataLoad("item");
      // load() 的 selection 已过滤暂时不可用的条目。直接读取原记录、按 key 追加，保留缺失项及分析进度。
      const row = await projects.record(lib, pid);
      if (row.libraryID !== lib || row.id !== pid) throw new Error("项目与当前文库不匹配。");
      const members = row.data.selection;
      let item = await this.existing(lib, p, members);
      DSTrackerImport.library(lib);
      const created = !item;
      if (created) {
        const preprint = p.arxiv && (!p.doi || /^10\.48550\/arxiv\./i.test(p.doi));
        item = new Zotero.Item(preprint ? "preprint" : "journalArticle");
        item.libraryID = lib;
        const fields = { title: p.title, DOI: p.doi, abstractNote: p.abstract, date: p.date, url: p.url };
        const ax = p.arxiv && p.arxiv + (p.version ? "v" + p.version : "");
        if (preprint) {
          fields.repository = "arXiv";
          fields.archiveID = ax;
        } else {
          fields.publicationTitle = /^arxiv$/i.test(p.journal) ? "" : p.journal;
          if (ax) fields.extra = "arXiv: " + ax;
        }
        for (const [key, value] of Object.entries(fields)) if (value) item.setField(key, value);
        if (p.authors.length) item.setCreators(p.authors.map(name =>
          /(?:collaboration|consortium|group|team)$/i.test(name) ? { name, creatorType: "author" } :
            Zotero.Utilities.cleanAuthor(name, "author", name.includes(","))));
        await item.saveTx();
      }
      const { id, key } = item;
      if (!id || !key || !projects.valid(Zotero.Items.get(id), key, lib)) {
        throw new Error("文献已变更或不在当前文库，请刷新后重试。");
      }
      const old = members.find(member => member.key === key);
      if (old?.id !== id) {
        if (old) old.id = id;
        else members.push({ id, key });
        try {
          await projects.write(lib, row);
        } catch (e) {
          // 项目是独立文件，不能用删除用户条目来回滚。重试会复用本次入库的题录。
          if (created) throw new Error("题录已入库，项目关联未保存。请重试加入项目。 " + e.message);
          throw e;
        }
      }
      return { id, key, created };
    });
  }
};
