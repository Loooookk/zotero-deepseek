/* 单页采集。只读公开题录；时间窗、同一工作的多版本合并、重试和检查点由调用方管理。
 * arXiv 用 OAI 更新日期，Crossref 用索引日期，OpenAlex / Semantic Scholar 用发表日期。
 * RSS/Atom 是滚动快照，不能把源已移除的文章补回来，因此全量读取当前快照。 */
var DSTrackerFeeds = (function () {
  function clean(value) {
    return String(value ?? "").replace(/\s+/g, " ").trim();
  }
  function plain(value) {
    return clean(String(value ?? "")
      .replace(/<\/?(?:[a-z]+:)?(?:p|br|div|span|b|i|em|strong|title|italic|bold|abstract|section|a|img|math|inline-formula|tex-math)\b[^>]*>/gi, " ")
      .replace(/<\/?(?:[a-z]+:)?(?:sub|sup|subscript|superscript)\b[^>]*>/gi, "")
      .replace(/&(amp|nbsp|lt|gt|quot|apos);/g, (_, k) =>
        ({ amp: "&", nbsp: " ", lt: "<", gt: ">", quot: '"', apos: "'" })[k]));
  }
  function date(value) {
    if (!value) return "";
    const s = clean(value);
    if (/^\d{4}(-\d\d(-\d\d)?)?$/.test(s)) return s;
    const time = Date.parse(s);
    return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : "";
  }
  function doi(value) {
    return clean(value).match(/(?:^|\b)(10\.\d{4,9}\/[^\s<>"]+)/i)?.[1].toLowerCase() || "";
  }
  function arxiv(value) {
    return clean(value).match(/(?:^|arxiv[:.]\s*|arxiv\.org\/(?:abs|pdf)\/)((?:[a-z-]+(?:\.[a-z-]+)?\/\d{7}|\d{4}\.\d{4,5}))(v\d+)?(?:\.pdf)?(?:$|[?#\s])/i);
  }
  // 题录链接只用于打开网页。自定义订阅仅接收 HTTPS 公网域名，不转发任一 API 的密钥。
  function link(value, base) {
    if (!value) return "";
    try {
      const u = new URL(value, base);
      if (/^https?:$/.test(u.protocol) && !u.username && !u.password) return u.href;
    } catch (_) {}
    return "";
  }
  // 来源提供的索引词、学科标签和原始检索条件分开传递。命中全文索引不等同于验证正文。
  const list = value => Array.isArray(value) ? value : [];
  function paper(p) {
    const title = plain(p.title);
    const dx = doi(p.doi);
    const url = link(p.url);
    const ax = arxiv(p.arxiv) || arxiv(url) || arxiv(dx);
    if (!title && !dx && !ax && !url) throw Error("返回题录缺少标题和标识，未完成本页。");
    const data = {
      title: title || dx || ax?.[1] || url,
      abstract: plain(p.abstract),
      keywords: [...new Set(list(p.keywords).filter(k => typeof k === "string").map(plain).filter(Boolean))],
      authors: (p.authors || []).map(clean).filter(Boolean),
      doi: dx, arxiv: ax?.[1] || "",
      url: url || (dx ? "https://doi.org/" + dx : ax ? "https://arxiv.org/abs/" + ax[1] : ""),
      journal: clean(p.journal), date: date(p.date), updated: date(p.updated),
      version: clean(p.version || ax?.[2]).replace(/^v(?=\d)/i, ""),
    };
    if (p.fulltextQuery) data.fulltextQueries = [p.fulltextQuery];
    if (p.references?.length) data.references = [...new Set(p.references.map(doi).filter(Boolean))];
    return data;
  }

  function query(url, args) {
    const params = Object.entries(args).filter(([, v]) => v != null && v !== "")
      .map(([k, v]) => k + "=" + encodeURIComponent(v));
    return url + "?" + params.join("&");
  }
  function child(node, name) {
    return elements(node, name)[0];
  }
  function elements(node, name) {
    return Array.from(node?.children || node?.childNodes || []).filter(el => el.localName === name);
  }
  function field(node, ...names) {
    for (const name of names) {
      const text = clean(child(node, name)?.textContent);
      if (text) return text;
    }
    return "";
  }
  function check(ok, msg = "数据源返回格式异常，未完成本页。") {
    if (!ok) throw Error(msg);
  }
  function splitAuthors(text) {
    return text.replace(/\([^()]*\)/g, "").split(/\s*(?:,\s*(?:and\s+)?|;|\s+and\s+)\s*/i);
  }

  function setSpec(name) {
    check(/^[\w-]+(?:\.[\w-]+)?$/.test(name), "arXiv 请填写学科分类，例如 cond-mat.supr-con。");
    const [archive, sub] = name.split(".");
    const group = ["cs", "math", "q-bio", "q-fin", "stat", "econ", "eess"].includes(archive) ? archive : "physics";
    if (name === "physics") return "physics";
    return [group, archive, sub].filter(Boolean).join(":");
  }
  function arxivPage(root, cursor) {
    check(root.localName === "OAI-PMH", "arXiv 未返回 OAI 题录。");
    const error = child(root, "error");
    if (error) {
      const code = error.getAttribute("code");
      if (code === "noRecordsMatch" && !cursor) return { papers: [], next: null, total: 0 };
      throw Error("arXiv OAI " + code + "，请核对学科或重试该时间段。");
    }
    const list = child(root, "ListRecords");
    check(list);
    const rows = elements(list, "record");
    const papers = [];
    for (const item of rows) {
      const header = child(item, "header");
      if (header?.getAttribute("status") === "deleted") continue;
      const row = child(child(item, "metadata"), "arXivRaw");
      check(row && arxiv(field(row, "id")), "arXiv 记录缺少标识或元数据。");
      const versions = elements(row, "version");
      const id = field(row, "id");
      papers.push(paper({
        title: field(row, "title"), authors: splitAuthors(field(row, "authors")),
        abstract: field(row, "abstract"), doi: field(row, "doi"), arxiv: id,
        keywords: field(row, "categories").split(/\s+/),
        date: field(versions[0], "date"), updated: field(header, "datestamp"),
        version: versions.at(-1)?.getAttribute("version"), url: "https://arxiv.org/abs/" + id,
        journal: field(row, "journal-ref") || "arXiv",
      }));
    }
    const marker = child(list, "resumptionToken");
    const total = Number(marker?.getAttribute("completeListSize") || cursor?.total || 0);
    const seen = (cursor?.seen || 0) + rows.length;
    const token = clean(marker?.textContent);
    check(rows.length > 0 && (!token || token !== cursor?.token) && (token || seen >= total),
      "arXiv 续页异常，未完成本时间段。");
    return { papers, next: token ? { token, seen, total } : null, total: total || (token ? undefined : seen) };
  }

  function rssPage(root, base) {
    const atom = root.localName === "feed";
    const channel = atom ? root : child(root, "channel");
    check((atom || ["rss", "RDF"].includes(root.localName)) && channel, "订阅地址没有返回 RSS 或 Atom。");
    const entries = elements(root.localName === "RDF" ? root : channel, atom ? "entry" : "item");
    const papers = entries.map(item => {
      const rel = elements(item, "link").find(el => ["", "alternate"].includes(el.getAttribute("rel") || ""));
      const id = field(item, "guid", "id", "identifier");
      const url = link(rel?.getAttribute("href") || clean(rel?.textContent), base) || link(id);
      const authors = elements(item, "author").map(el => field(el, "name") || clean(el.textContent));
      for (const author of elements(item, "creator")) authors.push(...splitAuthors(clean(author.textContent)));
      const ownDOI = field(item, "doi");
      const dx = ownDOI || doi(id) || doi(url)?.split(/[?#]/)[0];
      const ax = arxiv(id) || arxiv(url);
      const details = field(item, "abstract", "summary", "encoded", "description", "content");
      return paper({
        title: field(item, "title"), abstract: details, authors, url,
        keywords: [
          ...elements(item, "category").flatMap(el => [el.getAttribute("term") || el.textContent, el.getAttribute("label")]),
          ...elements(item, "subject").map(el => el.textContent),
          ...elements(item, "keywords").flatMap(el => clean(el.textContent).split(/[,;，；]/)),
        ],
        date: field(item, "published", "pubDate", "publicationDate", "date", "updated") || field(channel, "pubDate", "updated"),
        journal: field(item, "publicationName", "journal_ref") || field(channel, "title"),
        doi: dx, arxiv: ax?.[0], updated: field(item, "updated"),
      });
    });
    const listed = child(child(channel, "items"), "Seq");
    check(!listed || elements(listed, "li").length <= papers.length, "RSS 题录数量与目录不符。");
    check(!elements(channel, "link").some(el => el.getAttribute("rel") === "next"),
      "此订阅源包含额外分页，请换用完整 RSS 或数据库来源。");
    return { papers, next: null, total: papers.length };
  }
  function crossrefPaper(p) {
    const parts = (p.published || p.issued)?.["date-parts"]?.[0] || [];
    const aliases = p.relation?.["has-preprint"] || [];
    // Crossref 的旧 subject 字段是期刊分类。只提取出版方实际提交的 JATS 关键词。
    const keywords = [];
    const abstract = String(p.abstract || "").replace(
      /<(?:jats:)?kwd(?:\s+[^>]*)?>([\s\S]*?)<\/(?:jats:)?kwd\s*>/gi,
      (_, text) => { keywords.push(text); return " "; })
      .replace(/<\/?(?:jats:)?kwd-group(?:\s+[^>]*)?>/gi, " ");
    const ax = aliases.map(item => arxiv(item.id)).find(Boolean);
    return paper({
      title: p.title?.[0], authors: p.author?.map(a => a.name || [a.given, a.family].filter(Boolean).join(" ")),
      abstract, keywords, doi: p.DOI, url: p.URL,
      arxiv: ax?.[1], journal: p["container-title"]?.[0],
      date: parts.map(s => String(s).padStart(2, "0")).join("-"), updated: p.indexed?.["date-time"],
      references: p.reference?.map(item => item.DOI),
    });
  }
  function openalexPaper(p, seed, fulltextQuery) {
    // 用有序词位对还原摘要，不将远端给出的下标直接当本地数组大小。
    const words = [];
    for (const [word, positions] of Object.entries(p.abstract_inverted_index || {})) {
      for (const pos of positions) if (Number.isSafeInteger(pos)) words.push([pos, word]);
    }
    const ax = (p.locations || []).map(loc => arxiv(loc?.landing_page_url || loc?.pdf_url)).find(Boolean);
    return paper({
      title: p.title, authors: p.authorships?.map(a => a.author?.display_name || a.raw_author_name),
      abstract: words.sort((a, b) => a[0] - b[0]).map(pair => pair[1]).join(" "),
      date: p.publication_date, doi: p.doi, arxiv: ax?.[1], version: ax?.[2],
      url: p.primary_location?.landing_page_url || p.doi || p.id, journal: p.primary_location?.source?.display_name,
      references: seed ? [seed] : [],
      keywords: list(p.keywords).map(k => k?.display_name), fulltextQuery,
    });
  }
  function semanticPaper(p) {
    return paper({
      title: p.title, authors: p.authors?.map(a => a.name), abstract: p.abstract, doi: p.externalIds?.DOI,
      keywords: list(p.s2FieldsOfStudy).map(k => k?.category),
      arxiv: p.externalIds?.ArXiv, journal: p.journal?.name, date: p.publicationDate || p.year, url: p.url,
    });
  }
  // 返回的总数与数据须可核对。没有结束标记的短页、重复页均不能推进检查点。
  function page(papers, count, cursor, continuation) {
    check(Number.isSafeInteger(count) && count >= 0);
    const seen = (cursor?.seen || 0) + papers.length;
    const first = papers[0];
    const head = first && (first.doi || first.arxiv || first.url || first.title);
    check(!head || head !== cursor?.head, "来源重复返回上一页，待重新检查。");
    check(seen >= count || (papers.length && continuation), "来源缺少续页标记，待重新检查。");
    return { papers, next: seen >= count ? null : { ...continuation, seen, head }, total: count };
  }

  // arXiv 要求 OAI、RSS 等共用一条连接，至少间隔三秒。
  let arxivQueue = Promise.resolve(), arxivReady = 0;
  function serialArxiv(fn) {
    const job = arxivQueue.then(async () => {
      const wait = arxivReady - Date.now();
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      arxivReady = Date.now() + 3100;
      return fn();
    });
    arxivQueue = job.catch(() => {});
    return job;
  }

  function feedURL(value) {
    const url = new URL(value);
    check(url.protocol === "https:" && !url.username && !url.password && !url.hash &&
      /\.[a-z]{2,}$/i.test(url.hostname) && !/\.(?:local|localhost|internal|lan|home|test)$/i.test(url.hostname) &&
      !/[?&;](?:[^=&;]*(?:token|secret|password|signature|credential)|pass|pwd|auth|key|api[-_]?key|sig)=/i.test(decodeURIComponent(url.search)),
      "请填写不含登录信息的公开 HTTPS 订阅网址。");
    return url.href;
  }

  // 同名作者容易误配，要求一个明确的身份标识，不用姓名搜索结果的第一名猜测。
  function authorFilter(value) {
    const text = clean(value);
    const alex = text.match(/^(?:https?:\/\/(?:api\.)?openalex\.org\/(?:authors\/)?|openalex:\s*)?(A\d+)\/?$/i);
    if (alex) return "authorships.author.id:" + alex[1].toUpperCase();
    const orcid = text.match(/^(?:https?:\/\/(?:www\.)?orcid\.org\/|orcid:\s*)?(\d{4})-?(\d{4})-?(\d{4})-?(\d{3}[\dX])\/?$/i);
    if (orcid) return "authorships.author.orcid:" + orcid.slice(1).join("-").toUpperCase();
    throw Error("请填写 OpenAlex 作者 ID（如 A5030910326）、ORCID 或相应的个人主页 URL。");
  }

  return class DSTrackerFeeds {
    constructor({ request, parseXML }) {
      this.request = request;
      this.parseXML = parseXML;
    }
    parse(raw) {
      check(!/<!DOCTYPE|<!ENTITY/i.test(raw), "不接受包含 DTD 的订阅。");
      const root = this.parseXML(raw)?.documentElement;
      check(root && root.localName !== "parsererror", "XML 响应无效或被截断。");
      return root;
    }
    parseSnapshot(url, xml) {
      return rssPage(this.parse(xml), feedURL(url));
    }
    static feedURL(value) { return feedURL(value); }
    static authorFilter(value) { return authorFilter(value); }
    async xml(url) {
      const get = () => this.request(url);
      return this.parse(await (/(?:^|\.)arxiv\.org$/.test(new URL(url).hostname) ? serialArxiv(get) : get()));
    }
    async json(url, headers = {}) {
      const raw = await this.request(url, { headers });
      let result;
      try { result = JSON.parse(raw); } catch (_) { throw Error("JSON 响应无效或被截断。"); }
      check(result && !result.error && !result.message?.error && !result.code, "来源返回错误，请核对访问额度或密钥。");
      return result;
    }

    async pull(source, { from, until, cursor, limit = 100 }) {
      const value = clean(source.value), key = clean(source.key);
      check(value, "请填写来源值。");
      const rows = Math.min(100, Math.max(1, Math.trunc(limit) || 100));
      if (source.kind === "rss") {
        const url = feedURL(value);
        return rssPage(await this.xml(url), url);
      }
      check([from, until].every(s => /^\d{4}-\d\d-\d\d$/.test(s)) && from <= until, "请输入有效的日期范围。");
      if (source.kind === "arxiv") {
        const args = cursor?.token ? { resumptionToken: cursor.token } :
          { metadataPrefix: "arXivRaw", set: setSpec(value), from, until };
        const url = query("https://oaipmh.arxiv.org/oai", { verb: "ListRecords", ...args });
        return arxivPage(await this.xml(url), cursor);
      }
      if (source.kind === "crossref") {
        const issn = value.match(/^(\d{4})-?(\d{3}[0-9X])(?:\s*\|\s*(.+))?$/i);
        const filter = ["from-index-date:" + from, "until-index-date:" + until];
        if (issn) filter.push("issn:" + issn[1] + "-" + issn[2].toUpperCase());
        const data = await this.json(query("https://api.crossref.org/works", {
          filter: filter.join(","), "query.bibliographic": issn ? (issn[3] || null) : value,
          select: "DOI,title,URL,container-title,indexed,published,issued,author,abstract,reference,relation",
          rows, cursor: cursor?.token || "*", mailto: source.email,
        }));
        const body = data.message;
        check(data.status === "ok" && Array.isArray(body?.items));
        const token = body["next-cursor"];
        return page(body.items.map(crossrefPaper), body["total-results"], cursor, token && { token });
      }
      if (["openalex", "cites", "fulltext", "author"].includes(source.kind)) {
        const headers = key ? { Authorization: "Bearer " + key } : {};
        const base = "https://api.openalex.org/works";
        const filters = ["from_publication_date:" + from, "to_publication_date:" + until];
        // OpenAlex 的 fulltext.search 等价于 search，命中可能来自标题、摘要、关键词或正文。
        // 限定有全文索引的文献，不过滤掉标题或摘要中恰好也有该词的论文。
        if (source.kind === "fulltext") filters.push("has_fulltext:true");
        if (source.kind === "author") filters.push(authorFilter(value));
        const seed = source.kind === "cites" ? doi(value) : "";
        let target = cursor?.target;
        if (source.kind === "cites") {
          check(seed, "请填写被引论文的 DOI。");
          if (!target) {
            const path = seed.split("/").map(encodeURIComponent).join("/");
            const record = await this.json(base + "/https://doi.org/" + path + "?select=id", headers);
            target = record.id?.match(/W\d+$/)?.[0];
            check(target, "OpenAlex 尚未收录这篇核心文献。");
          }
          filters.push("cites:" + target);
        }
        const num = cursor?.num || 1;
        check(key || (num - 1) * rows < 10000, "请缩短时间窗或使用 OpenAlex API key 继续翻页。");
        const data = await this.json(query(base, {
          filter: filters.join(","), search: ["openalex", "fulltext"].includes(source.kind) ? value : null, per_page: rows,
          cursor: key ? cursor?.token || "*" : null, page: key ? null : num,
          select: "doi,title,abstract_inverted_index,authorships,publication_date,primary_location,id,locations,keywords",
        }), headers);
        check(Array.isArray(data.results) && data.meta);
        const token = data.meta.next_cursor;
        const next = key ? token && { target, token } : { target, num: num + 1 };
        const fulltextQuery = source.kind === "fulltext" ? value : "";
        return page(data.results.map(p => openalexPaper(p, seed, fulltextQuery)), data.meta.count, cursor, next);
      }
      if (source.kind === "semantic") {
        const url = query("https://api.semanticscholar.org/graph/v1/paper/search/bulk", {
          query: value, fields: "title,abstract,authors,publicationDate,externalIds,journal,url,year,s2FieldsOfStudy",
          publicationDateOrYear: from + ":" + until, token: cursor?.token,
        });
        const data = await this.json(url, key ? { "x-api-key": key } : {});
        check(Array.isArray(data.data));
        const token = data.token;
        // bulk/search 的 total 是估算值，下一页由 token 决定，不能用估算值提前停止。
        const seen = (cursor?.seen || 0) + data.data.length;
        check(!token || (token !== cursor?.token && data.data.length > 0), "Semantic Scholar 续页异常。");
        check(token || seen || data.total === 0, "Semantic Scholar 未返回预期题录。");
        return { papers: data.data.map(semanticPaper), next: token ? { token, seen } : null,
          total: token ? undefined : seen };
      }
      throw Error("未知文献来源。");
    }
  };
})();
