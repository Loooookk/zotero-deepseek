/* 离线补充研究动态。只解析文本，不访问 Zotero、不打开题录里的链接。整份文件成功后才返回。 */
var DSTrackerFile = (() => {
  const clean = s => typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "";
  const plain = value => clean(clean(value)
    .replace(/<\/?(?:sub|sup)>/gi, "").replace(/<\/?(?:[a-z]+:)?[a-z][\w-]*\b[^>]*>/gi, " ")
    .replace(/&(amp|quot|apos|nbsp|lt|gt);/gi, (_, k) =>
      ({ amp: "&", quot: '"', apos: "'", nbsp: " ", lt: "<", gt: ">" })[k.toLowerCase()]));
  const dx = s => clean(s).match(/\b(10\.\d{4,9}\/[^\s"<>]+)/i)?.[1]?.toLowerCase() || "";
  const ax = s => clean(s).match(/(?:^|arxiv[:.]\s*|arxiv\.org\/(?:abs|pdf|html)\/)(\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v(\d+))?(?:\.pdf)?(?:$|[?#\s])/i);
  function link(raw) {
    try {
      const u = new URL(raw);
      if (/^https?:$/.test(u.protocol) && !u.username && !u.password) return u.href;
    } catch {}
    return "";
  }
  function date(raw) {
    const parts = clean(raw).match(/\b(\d{4})(?:[./-](\d{1,2})(?:[./-](\d{1,2}))?)?/);
    return parts ? parts.slice(1).filter(s => Number(s)).map(s => s.padStart(2, "0")).join("-") : "";
  }
  function paper(p, n) {
    const title = plain(p.title);
    if (!title) throw Error("第 " + n + " 条缺少标题，请重新导出完整记录。");
    const url = link(p.url);
    const doi = dx(p.doi) || dx(url.split(/[?#]/)[0]);
    const arxiv = ax(p.arxiv) || ax(url) || ax(doi);
    // 一条记录可含多行作者关键词和索引词。仅解析文件的公开题录字段。
    const keywords = [...new Set((p.keywords || []).flatMap(v =>
      clean(v).split(/[,;，；]/).map(plain).filter(Boolean)))];
    const references = (p.refs || []).flatMap(v => (clean(v).match(/\b10\.\d{4,9}\/[^\s"<>,]+/gi) || [])
      .map(id => id.replace(/[.;]+$/, "").toLowerCase()));
    return {
      title, abstract: plain(p.abstract), keywords, authors: p.authors.map(clean).filter(Boolean),
      doi, arxiv: arxiv?.[1]?.toLowerCase() || "", version: arxiv?.[2] || "",
      url: url || (doi ? "https://doi.org/" + doi : arxiv ? "https://arxiv.org/abs/" + arxiv[1] : ""),
      date: date(p.date), journal: plain(p.journal), updated: "", references: [...new Set(references)],
    };
  }

  function tagged(text, ris) {
    const records = [];
    let fields, last, ended = false;
    for (const [i, line] of text.split("\n").entries()) {
      if (!line.trim()) continue;
      const fail = () => { throw Error("第 " + (i + 1) + " 行格式错误，检查是否混合了多种格式或缺少 ER 结束标记。"); };
      if (ended) fail();
      if (!ris && !fields && !records.length && /^(?:FN|VR)\s+/.test(line)) continue;
      if (!ris && !fields && line.trim() === "EF") { ended = true; continue; }
      const match = ris ? line.match(/^([A-Z][A-Z0-9])\s*-\s*(.*)$/) : line.match(/^([A-Z0-9]{2})(?:\s+(.*))?$/);
      if (!match) {
        if (!last || !/^\s/.test(line)) fail();
        // WoS 的 AU、AF、CR 续行分别为下一位作者或下一条参考文献。
        const list = fields[last];
        if (!ris && ["AU", "AF", "CR"].includes(last)) list.push(line.trim());
        else list[list.length - 1] += " " + line.trim();
        continue;
      }
      const [, tag, value] = match;
      if (tag === (ris ? "TY" : "PT")) {
        if (fields) fail();
        fields = Object.create(null);
      }
      if (!fields) fail();
      if (tag !== "ER") {
        if (tag === "TI" && fields.TI) fail();
        (fields[tag] ??= []).push(clean(value));
        last = tag;
        continue;
      }
      if (clean(value)) fail();
      const f = fields, first = (...names) => names.map(k => f[k]?.[0]).find(Boolean);
      const urls = [...(f.UR || []), ...(f.L1 || [])].map(link).filter(Boolean);
      records.push(paper({
        title: ris ? first("TI", "T1", "CT") : first("TI"), authors: f.AF || f.AU || f.A1 || [],
        keywords: ris ? f.KW : [...(f.DE || []), ...(f.ID || [])],
        // WoS 的 DA 是导出日期，不能覆盖出版年。
        abstract: first("AB", "N2"), date: ris ? first("DA", "Y1", "PY") : first("PY", "EA"),
        journal: first("SO", "JF", "JO", "T2", "JA", "J2"),
        doi: first("DI", "DO", "D2"), url: urls[0],
        arxiv: [first("AN", "ID"), ...urls, ...(f.N1 || [])].find(ax), refs: f.CR,
      }, records.length + 1));
      fields = last = null;
    }
    if (fields) throw Error("第 " + (records.length + 1) + " 条缺少 ER 结束标记，请检查文件是否完整。");
    return records;
  }

  function csl(text) {
    let data;
    try { data = JSON.parse(text); } catch { throw Error("CSL JSON 格式有误，请检查文件是否完整。"); }
    const entries = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [data];
    return entries.map((entry, i) => {
      const fail = () => { throw Error("第 " + (i + 1) + " 条不是有效的 CSL JSON 题录。"); };
      if (!entry || typeof entry !== "object" || (entry.author != null && !Array.isArray(entry.author))) fail();
      const authors = (entry.author || []).map(a => {
        const name = typeof a === "string" ? a : a?.literal || [a?.given, a?.["non-dropping-particle"], a?.family].map(clean).filter(Boolean).join(" ");
        if (!clean(name)) fail();
        return name;
      });
      const published = entry.issued || entry.published;
      const parts = published?.["date-parts"]?.[0];
      return paper({
        title: entry.title, authors, abstract: entry.abstract, journal: entry["container-title"] || entry["collection-title"] || entry.archive,
        keywords: [entry.keyword, entry.keywords].flat(),
        date: Array.isArray(parts) ? parts.join("-") : published?.raw || published?.literal || published || entry.date,
        doi: entry.DOI || entry.doi || dx(entry.id), url: entry.URL || entry.url,
        arxiv: [entry.arxiv, entry.archive_location, entry.archiveID, entry.number, entry.id].find(ax),
        refs: Array.isArray(entry.references) ? entry.references.map(r => r?.DOI || r?.doi || r) : [],
      }, i + 1);
    });
  }

  // 常规 BibTeX/BibLaTeX，按括号深度扫描，不执行宏、拼接或跨记录继承。
  function bib(text) {
    let pos = 0;
    const results = [];
    function fail() { throw Error("第 " + (results.length + 1) + " 条 BibTeX 记录不完整或使用了不支持的宏，请改用 RIS 或 CSL JSON。"); }
    function skip() {
      while (pos < text.length) {
        if (/\s/.test(text[pos])) pos++;
        else if (text[pos] === "%") {
          const end = text.indexOf("\n", pos);
          pos = end < 0 ? text.length : end + 1;
        } else break;
      }
    }
    function take(pattern) {
      skip();
      pattern.lastIndex = pos;
      const hit = pattern.exec(text);
      if (!hit) fail();
      pos = pattern.lastIndex;
      return hit[0];
    }
    function value(key) {
      skip();
      if (!['"', "{"].includes(text[pos])) return take(key === "month" ? /[a-z]+|\d+/iy : /\d+/y);
      const quoted = text[pos++] === '"', start = pos;
      let depth = 0;
      while (pos < text.length) {
        const c = text[pos++];
        if (c === "\\") { pos++; continue; }
        if (!depth && c === (quoted ? '"' : "}")) return text.slice(start, pos - 1);
        if (c === "{") depth++;
        if (c === "}" && --depth < 0) fail();
      }
      fail();
    }
    const decode = s => clean(s).replace(/[{}]/g, "").replace(/\\([%&#_$])/g, "$1").replace(/~/g, " ");
    skip();
    while (pos < text.length) {
      if (/^@(string|preamble|comment)$/i.test(take(/@[a-z]+/iy))) fail();
      const close = take(/[({]/y) === "(" ? ")" : "}";
      take(/[^,\s{}()]+/y);
      take(/,/y);
      const f = Object.create(null);
      skip();
      while (text[pos] !== close) {
        const key = take(/[\w:-]+/y).toLowerCase();
        if (key in f || ["crossref", "xdata"].includes(key)) fail();
        take(/=/y);
        f[key] = value(key);
        skip();
        if (text[pos] !== close) { take(/,/y); skip(); }
      }
      pos++;
      const authors = [];
      let depth = 0, start = 0;
      const author = clean(f.author);
      for (let i = 0; i < author.length; i++) {
        if (author[i] === "{") depth++;
        if (author[i] === "}") depth--;
        if (!depth && author.slice(i, i + 5).toLowerCase() === " and ") {
          authors.push(decode(author.slice(start, i)));
          start = i + 5;
        }
      }
      if (author) authors.push(decode(author.slice(start)));
      results.push(paper({
        title: decode(f.title), abstract: decode(f.abstract), authors, doi: decode(f.doi), url: decode(f.url),
        journal: decode(f.journal || f.journaltitle || f.booktitle || f.archiveprefix),
        keywords: [decode(f.keywords), decode(f.keyword)],
        date: f.date || f.year, arxiv: f.eprint || f.arxiv,
      }, results.length + 1));
      skip();
    }
    return results;
  }

  return class DSTrackerFile {
    static parse(input) {
      if (typeof input !== "string" || !input.trim()) throw Error("文件为空，请选择题录文本。");
      if (/[\u0000\ufffd]/.test(input)) throw Error("文件编码不正确，请以 UTF-8 格式导出。");
      const text = input.replace(/\r\n?/g, "\n").trim();
      let records;
      if (/^[\[{]/.test(text)) records = csl(text);
      else if (/^TY\s*-/.test(text)) records = tagged(text, true);
      else if (/^(FN|VR|PT)\s/.test(text)) records = tagged(text, false);
      else if (/^[@%]/.test(text)) records = bib(text);
      else throw Error("无法识别格式。支持 RIS、Web of Science 纯文本、CSL JSON 和常规 BibTeX。");
      if (!records.length) throw Error("文件中没有完整的题录。");
      return records;
    }
  };
})();
