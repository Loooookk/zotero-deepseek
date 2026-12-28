/* 预印本发表追踪。只把公开标识和来源返回的公开题录用于在线检索。
 * 关联证据与题名相似度分开处理，不用模糊结果推断 arXiv 号，不覆盖本地题录。 */
var DSPublicationLookup = (function () {
  const OA = "https://api.openalex.org/works";
  const CR = "https://api.crossref.org/works";
  // 多个项目共享配额。即使其他来源仍成功，也不要继续请求刚返回 429 的服务。
  const cooldown = new Map();
  const FIELDS = "doi,type,title,abstract_inverted_index,authorships,publication_date,primary_location,locations,biblio";
  const clean = s => String(s || "").replace(/\s+/g, " ").trim();
  const plain = s => clean(clean(s).replace(/<\/?(?:\w+:)?(?:p|br|div|title|section)\b[^>]*>/gi, " ")
    .replace(/<\/?[\w:-]+(?:\s[^<>]*)?>/g, "").replace(/&amp;/gi, "&").replace(/&nbsp;/gi, " "));
  const normalize = s => plain(s).normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "")
    .replace(/\\(?:mathrm|text|rm|textrm|textsubscript|textsuperscript|it|mathbf)\b/g, "");
  const token = s => normalize(s).replace(/[^\p{L}\p{N}]/gu, "");
  const words = s => normalize(s).match(/\p{Script=Han}|[\p{L}\p{N}]+/gu) || [];
  const list = a => Array.isArray(a) ? a : [];
  const bare = v => clean(v).replace(/^(?:doi\s*:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i, "");
  function doi(s) {
    const id = bare(s).toLowerCase();
    return /^10\.\d{4,9}\/[^\s<>"?#]{1,400}$/i.test(id) && !/(^|\/)\.\.?(\/|$)/.test(id)
      && !/^10\.(?:48550\/arxiv\.|1101\/|21203\/rs\.|26434\/chemrxiv|20944\/preprints)/i.test(id) ? id : "";
  }
  function ax(value) {
    const v = bare(value).replace(/^(?:https?:\/\/(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf|html)\/|arxiv\s*:\s*|10\.48550\/arxiv\.)/i, "");
    return v.match(/^(\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z-]+)?\/\d{7})(?:v\d+)?(?:\.pdf)?\/?(?:[?#].*)?$/i)?.[1].toLowerCase() || "";
  }
  const ids = p => [...new Set([p?.arxiv, p?.archiveID, p?.doi, p?.url].map(ax).filter(Boolean))];
  const formal = p => doi(p?.doi) || (/^https?:\/\/(?:dx\.)?doi\.org\//i.test(p?.url) ? doi(p.url) : "");
  const firstYear = s => Number(clean(s).match(/\b(?:19|20)\d\d\b/)?.[0]);
  function authorKeys(p) {
    const result = new Map();
    for (const a of list(p.authors).slice(0, 80)) {
      const text = clean(a).replace(/(?:,?\s+)(?:jr\.?|sr\.?|III|IV)$/i, "");
      const parts = text.split(/\s*,\s*/);
      const last = token(parts.length > 1 ? parts[0] : text.split(/\s+/).pop());
      const given = token(parts.length > 1 ? parts[1] : text.replace(/(^|\s+)\S+$/, ""));
      if (last && !result.has(last)) result.set(last, given[0] || "");
    }
    return result;
  }
  function authors(a, b) {
    const l = authorKeys(a), r = authorKeys(b);
    let count = 0;
    for (const [name, initial] of l) {
      if (r.has(name) && (!initial || !r.get(name) || r.get(name) === initial)) count++;
    }
    return { count, total: Math.max(l.size, r.size), both: l.size > 0 && r.size > 0 };
  }
  function dice(a, b) {
    if (!a.size || !b.size) return 0;
    let common = 0;
    for (const v of a) if (b.has(v)) common++;
    return 2 * common / (a.size + b.size);
  }
  function grams(value, n) {
    const result = new Set();
    for (let i = 0; i <= value.length - n; i++) result.add(value.slice(i, i + n));
    return result;
  }
  function abstractScore(a, b) {
    if (!a.abstract || !b.abstract) return 0;
    const l = token(a.abstract.slice(0, 6500)), r = token(b.abstract.slice(0, 6500));
    return Math.min(l.length, r.length) >= 90 ? dice(grams(l, 9), grams(r, 9)) : 0;
  }

  function match(pre, article) {
    const key = ids(pre), other = ids(article), id = formal(article), source = formal(pre);
    if (key.length !== 1 || other.length > 1 || (other.length && other[0] !== key[0])) return null;
    if (!id || (source && source !== id) || !article?.title ||
        /^(?:arxiv|biorxiv|medrxiv|chemrxiv|preprints?)(?:$|\b)/i.test(clean(article.journal)) ||
        /^(?:preprint|posted-content|dataset|supplementary-material|retraction|correction)$/i.test(article.itemType || article.type)) return null;
    if (/^(?:erratum|corrigendum|(?:author |publisher )?correction|retraction|comment on|reply to|supplement(?:ary material)? (?:for|to))\b/i.test(plain(article.title))) return null;
    const direct = other.length || source;
    const a = token(pre.title), b = token(article.title);
    const same = !!a && a === b;
    const by = authors(pre, article);
    if (direct) {
      // 外部索引偶尔将不同论文错误合并。两边作者完全不同且题目也变了时，不据此报喜。
      if (!same && by.both && !by.count) return null;
      return { level: "confirmed", score: 100, reason: source ? "正式 DOI 一致" : "期刊题录指向同一 arXiv 编号" };
    }
    if (!a || !b || (by.both && !by.count) || firstYear(pre.date) - firstYear(article.date) > 2) return null;
    const overlap = by.count / Math.max(1, by.total);
    const team = by.count > 0 && (overlap >= 0.45 || by.count >= 4);
    if (!team && !same) return null;
    const summary = abstractScore(pre, article);
    if (pre.abstract?.length >= 150 && article.abstract?.length >= 150 && summary < 0.08) return null;
    if (same && a.length >= 16 && team) return { level: "likely", score: 94, reason: "题名一致，作者相符，待核实" };
    if (same && summary >= 0.58) return { level: "likely", score: 91, reason: "题名一致，摘要高度相似，待核实" };
    if (!team) return null;
    const title = same ? 1 : Math.max(dice(new Set(words(pre.title)), new Set(words(article.title))),
      dice(grams(a, 4), grams(b, 4)));
    if (summary >= 0.54 || (title >= 0.55 && summary >= 0.32)) {
      return { level: "likely", score: Math.min(93, Math.round(58 + 22 * summary + 9 * title + 8 * overlap)),
        reason: "作者与摘要高度吻合，题名可能已修改，待核实" };
    }
    if (!same && title >= 0.82 && by.count >= 2 && Math.min(a.length, b.length) >= 22) {
      return { level: "likely", score: Math.round(60 + 22 * title + 5 * overlap), reason: "题名相近，多名作者吻合，待核实" };
    }
    return null;
  }

  const elements = (node, tag) => Array.from(node?.children || node?.childNodes || []).filter(n => n.localName === tag);
  const field = (node, tag) => clean(elements(node, tag)[0]?.textContent);
  function arxivRecord(root, id) {
    const entry = elements(root, "entry").find(e => ax(field(e, "id")) === id);
    if (root.localName !== "feed" || !entry || !field(entry, "title")) throw Error("未返回对应的 arXiv 记录");
    const link = elements(entry, "link").find(el => el.getAttribute("title") === "doi");
    return { arxiv: id, title: field(entry, "title"), authors: elements(entry, "author").map(a => field(a, "name")),
      abstract: field(entry, "summary"), date: field(entry, "published").slice(0, 10), journalRef: field(entry, "journal_ref"),
      doi: doi(field(entry, "doi")) || doi(link?.getAttribute("href")) };
  }
  function related(values) {
    const keys = [...new Set(values.map(ax).filter(Boolean))];
    if (keys.length > 1) throw Error("来源列出了多个不同 arXiv 编号，需人工确认");
    return keys[0] || "";
  }
  function crossref(row) {
    if (!["journal-article", "proceedings-article"].includes(row?.type) || !doi(row.DOI)) return null;
    const parts = (row.published || row.issued)?.["date-parts"]?.[0] || [];
    return { title: plain(row.title?.[0]), authors: list(row.author).map(a => clean(a.name || [a.given, a.family].filter(Boolean).join(" "))).filter(Boolean),
      abstract: plain(row.abstract), date: parts.map(v => String(v).padStart(2, "0")).join("-"),
      journal: plain(row["container-title"]?.[0]), doi: doi(row.DOI), url: "https://doi.org/" + doi(row.DOI),
      volume: clean(row.volume), issue: clean(row.issue), pages: clean(row.page || row["article-number"]), ISSN: clean(row.ISSN?.[0]),
      arxiv: related(list(row.relation?.["has-preprint"]).map(e => e.id)), source: "Crossref" };
  }
  function openalex(row) {
    if (!row || !["article", "proceedings-article", "preprint"].includes(row.type)) return null;
    const loc = row.primary_location;
    const positions = [];
    for (const [word, at] of Object.entries(row.abstract_inverted_index || {})) {
      for (const i of list(at)) if (Number.isSafeInteger(i) && i >= 0) positions.push([i, word]);
    }
    const id = doi(row.doi);
    const first = clean(row.biblio?.first_page), last = clean(row.biblio?.last_page);
    return { title: plain(row.title), authors: list(row.authorships).map(a => clean(a.author?.display_name || a.raw_author_name)).filter(Boolean),
      abstract: positions.sort((a, b) => a[0] - b[0]).map(p => p[1]).join(" "), date: clean(row.publication_date),
      journal: clean(loc?.raw_source_name || loc?.source?.display_name), doi: id, url: id ? "https://doi.org/" + id : "",
      volume: clean(row.biblio?.volume), issue: clean(row.biblio?.issue), pages: first && last && last !== first ? first + "-" + last : first,
      ISSN: clean(loc?.source?.issn_l || loc?.source?.issn?.[0]),
      arxiv: related([row.doi, ...list(row.locations).flatMap(l => [l?.landing_page_url, l?.pdf_url, l?.doi])]),
      source: "OpenAlex", type: row.type };
  }
  const path = id => id.split("/").map(encodeURIComponent).join("/");
  const query = s => encodeURIComponent(clean(s).slice(0, 440));

  return class DSPublicationLookup {
    constructor({ request, parseXML }) {
      // 共用原来的 XML 解析防护、arXiv 请求队列和限速。
      this.feeds = new DSTrackerFeeds({ request, parseXML });
    }
    static arxiv(paper) {
      if (typeof paper === "string") return ax(paper);
      const keys = ids(paper);
      return keys.length === 1 ? keys[0] : "";
    }
    static match(preprint, article) { return match(preprint, article); }

    async lookup(preprint, { key, check = () => {} } = {}) {
      const id = DSPublicationLookup.arxiv(preprint);
      if (!id) throw Error("arXiv 编号无效或存在冲突。");
      const papers = new Map(), errors = [];
      const report = msg => { if (!errors.includes(msg)) errors.push(msg); };
      const headers = key ? { Authorization: "Bearer " + key } : {};
      const attempt = async (source, fn, optional404 = false) => {
        check();
        if (cooldown.get(source) > Date.now()) return report(source + " · HTTP 429，已暂停请求该来源。");
        try { return await fn(); }
        catch (e) {
          check();
          const message = clean(e.message).slice(0, 180);
          if (e.name === "AbortError" || /已停止/.test(message)) throw e;
          if (/HTTP 429\b/.test(message)) {
            cooldown.set(source, Date.now() + 5 * 60 * 1000);
            report(source + " · HTTP 429，已暂停请求该来源。");
          }
          else if (!optional404 || !/HTTP 404\b/.test(message)) report(source + " · " + message);
        }
      };
      const record = await attempt("arXiv", async () =>
        arxivRecord(await this.feeds.xml("https://export.arxiv.org/api/query?id_list=" + path(id)), id));
      let publicData = record;
      const from = { ...preprint, arxiv: id };
      for (const k of ["title", "abstract", "date"]) if (!from[k]) from[k] = record?.[k] || "";
      if (!list(from.authors).length) from.authors = record?.authors || [];
      const result = () => {
        check();
        const found = [...papers.values()].sort((a, b) => b.score - a.score);
        const direct = found.filter(p => p.level === "confirmed");
        if (direct.length > 1) {
          for (const hit of direct) {
            hit.level = "likely";
            hit.reason += "。同一 arXiv 编号出现多个正式 DOI，请核实。";
          }
        }
        return { papers: (direct.length ? direct : found).slice(0, 5), errors, journalRef: record?.journalRef || "" };
      };
      if (record?.doi && formal(from) && record.doi !== formal(from)) {
        errors.push("arXiv 与本地题录提供了不同的正式 DOI，请人工核查。");
        return result();
      }
      if (record?.doi) from.doi = record.doi;
      const add = (row, expected = "") => {
        if (!row || !row.doi || (expected && row.doi !== expected)) return false;
        const evidence = match(from, row);
        if (!evidence) return false;
        const old = papers.get(row.doi);
        if (!old || evidence.score > old.score) {
          const reason = (record?.doi ? "arXiv → " : "") + row.source + " · " + evidence.reason;
          papers.set(row.doi, { ...row, ...evidence, reason });
        }
        return evidence.level === "confirmed";
      };
      const byDOI = async doi => {
        const row = await this.feeds.json(CR + "/" + path(doi));
        if (row.status !== "ok" || !row.message) throw Error("未返回 DOI 元数据");
        return crossref(row.message);
      };
      const byAlex = async doi => openalex(await this.feeds.json(OA + "/https://doi.org/" + path(doi) + "?select=" + FIELDS, headers));

      if (record?.doi) {
        // 作者明示发表 DOI 时，只认该 DOI，不能用主题相近的论文顶替。
        if (!add(await attempt("Crossref", () => byDOI(record.doi), true), record.doi)) {
          add(await attempt("OpenAlex", () => byAlex(record.doi), true), record.doi);
        }
        if (!papers.size) errors.push("arXiv 已给出 DOI " + record.doi + "，尚未核实对应期刊记录。");
        return result();
      }

      // OpenAlex 将同一工作的预印本和正式版收在 locations 中，可以借此发现完全改题的论文。
      const oa = await attempt("OpenAlex", () => byAlex("10.48550/arXiv." + id), true);
      if (oa?.arxiv === id) {
        if (add(oa)) return result();
        if (!publicData) publicData = oa;
      }
      if (!publicData?.title) return result();
      // 只检索公开服务返回的题名和作者，不转发用户本地修改过的文本。
      const title = clean(plain(publicData.title).replace(/\\(?:mathrm|text|rm)\b/g, "").replace(/[$_{}]/g, ""));
      const names = publicData.authors.slice(0, 2).join(" ");
      const rows = await attempt("Crossref", async () => {
        const data = await this.feeds.json(CR + "?query.bibliographic=" + query(title + " " + names) +
          "&rows=16&select=type,DOI,title,author,abstract,published,issued,container-title,relation,volume,issue,page,ISSN,article-number");
        if (data.status !== "ok" || !Array.isArray(data.message?.items)) throw Error("未返回候选记录");
        return data.message.items;
      });
      let confirmed = false;
      for (const item of rows || []) {
        try { if (add(crossref(item))) confirmed = true; } catch (_) { /* 不采纳有冲突的检索结果 */ }
      }
      if (!confirmed) {
        const hits = await attempt("OpenAlex", async () => {
          const data = await this.feeds.json(OA + "?filter=type:article&search=" + query(title) + "&per_page=16&select=" + FIELDS, headers);
          if (!Array.isArray(data.results)) throw Error("未返回候选记录");
          return data.results;
        });
        for (const hit of hits || []) {
          try { add(openalex(hit)); } catch (_) { /* 一个模糊结果有冲突时继续核实其余候选 */ }
        }
      }
      return result();
    }
  };
})();
