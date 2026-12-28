const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const code = readFileSync(join(__dirname, "../content/tracker-feeds.js"), "utf8");
const dates = { from: "2026-01-02", until: "2026-01-05", limit: 1 };
function setup(...responses) {
  const calls = [];
  let now = 1e6;
  const sandbox = { URL, Date: class extends Date { static now() { return now; } },
    setTimeout(fn, delay) { now += delay; fn(); } };
  runInNewContext(code, sandbox);
  const api = new sandbox.DSTrackerFeeds({
    async request(url, options) {
      calls.push({ url: new URL(url), headers: options?.headers, now });
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return typeof response === "string" ? response : JSON.stringify(response);
    },
    // Zotero 注入 DOMParser。离线测试直接提供普通、带命名空间的 localName DOM。
    parseXML(source) { return { documentElement: JSON.parse(source, (_, obj) => {
      if (obj?.localName) obj.getAttribute = key => obj.attrs?.[key];
      return obj;
    }) }; },
  });
  return { api, calls };
}
function el(localName, content = "", attrs = {}) {
  return { localName, attrs, textContent: Array.isArray(content) ? "" : content,
    children: Array.isArray(content) ? content : [] };
}

test("arXiv 分类按 OAI 更新时间增量，跨页保留原始发表时间、最新版本和正式版 DOI", async () => {
  const record = el("record", [el("header", [el("datestamp", "2026-01-04")]),
    el("metadata", [el("arXivRaw", [
      el("version", [el("date", "Thu, 04 May 2023 15:09:55 GMT")], { version: "v1" }),
      el("version", [el("date", "Fri, 02 Jan 2026 10:00:00 GMT")], { version: "v2" }),
      el("id", "2305.02900"), el("authors", "First, Second and Third"), el("title", "Superconducting Arcs"),
      el("doi", "10.1038/S41586-023-06977-7"), el("abstract", "A  B"),
    ])])]);
  const marker = el("resumptionToken", "next++/=", { completeListSize: "2" });
  const oai = entries => el("OAI-PMH", [el("ListRecords", entries)]);
  const { api, calls } = setup(oai([record, marker]), oai([el("record", [el("header", "", { status: "deleted" })])]));
  const source = { kind: "arxiv", value: "cond-mat.supr-con" };
  const { papers: [p], next, total } = await api.pull(source, dates);
  assert.equal(calls[0].url.searchParams.get("set"), "physics:cond-mat:supr-con");
  assert.equal(calls[0].url.searchParams.get("from"), dates.from);
  assert.equal(p.arxiv, "2305.02900");
  assert.equal(p.doi, "10.1038/s41586-023-06977-7");
  assert.equal(p.version, "2");
  assert.equal(p.date, "2023-05-04");
  assert.equal(p.updated, "2026-01-04");
  assert.deepEqual(Array.from(p.authors), ["First", "Second", "Third"]);
  assert.equal(total, 2);
  const result = await api.pull(source, { ...dates, cursor: JSON.parse(JSON.stringify(next)) });
  assert.equal(result.next, null);
  assert.equal(result.papers.length, 0);
  assert.ok(calls[1].now >= calls[0].now + 3000);
  assert.deepEqual(Object.fromEntries(calls[1].url.searchParams), { verb: "ListRecords", resumptionToken: "next++/=" });
});

test("arXiv 空窗口、失效令牌、截断 XML 不混淆", async () => {
  const error = code => el("OAI-PMH", [el("error", "error", { code })]);
  const { api } = setup(error("noRecordsMatch"), error("badResumptionToken"), el("parsererror"));
  const source = { kind: "arxiv", value: "cond-mat" };
  assert.equal((await api.pull(source, dates)).total, 0);
  await assert.rejects(api.pull(source, { ...dates, cursor: { token: "bad" } }), /badResumptionToken/);
  await assert.rejects(api.pull(source, dates), /截断/);
});

test("Crossref 用索引时间与游标，正常化 JATS、部分日期、作者和参考文献", async () => {
  const article = { title: ["Growth of PtBi<sub>2</sub>"], DOI: "10.1000/AAA", author: [{ given: "F.", family: "Name" }],
    abstract: "<jats:p>One</jats:p><jats:p>Two</jats:p>", "container-title": ["Journal"],
    issued: { "date-parts": [[2021, 9]] }, indexed: { "date-time": "2026-01-03T06:00:00Z" },
    reference: [{ DOI: "10.1000/CC" }, { DOI: "10.1000/cc" }] };
  const result = item => ({ status: "ok", message: { "total-results": 2, items: [item], "next-cursor": "token=" } });
  const { api, calls } = setup(result(article), result({ ...article, DOI: "10.1000/BBB" }));
  const source = { kind: "crossref", value: "24699950" };
  const { papers: [p], next } = await api.pull(source, dates);
  assert.equal(calls[0].url.searchParams.get("filter"), "from-index-date:2026-01-02,until-index-date:2026-01-05,issn:2469-9950");
  assert.equal(p.title, "Growth of PtBi2");
  assert.equal(p.abstract, "One Two");
  assert.equal(p.date, "2021-09");
  assert.equal(p.updated, "2026-01-03");
  assert.equal(p.doi, "10.1000/aaa");
  assert.equal(p.authors[0], "F. Name");
  assert.deepEqual(Array.from(p.references), ["10.1000/cc"]);
  assert.equal((await api.pull(source, { ...dates, cursor: next })).next, null);
  assert.equal(calls[1].url.searchParams.get("cursor"), "token=");
});

test("OpenAlex DOI 引用追踪还原摘要、记录被引 DOI，翻页不反复解析 DOI", async () => {
  const work = { id: "https://openalex.org/W333", doi: "https://doi.org/10.1038/XXX", title: "New physics",
    abstract_inverted_index: { arc: [1], Fermi: [0, 2] }, locations: [{ landing_page_url: "https://arxiv.org/abs/2506.03250v2" }] };
  const { api, calls } = setup({ id: "https://openalex.org/W123" },
    { meta: { count: 2, next_cursor: "after==" }, results: [work] },
    { meta: { count: 2 }, results: [{ ...work, doi: "https://doi.org/10.1000/b" }] });
  const src = { kind: "cites", value: "https://doi.org/10.1038/Test", key: "testkey" };
  const { papers: [p], next } = await api.pull(src, dates);
  assert.equal(p.abstract, "Fermi arc Fermi");
  assert.equal(p.arxiv, "2506.03250");
  assert.equal(p.doi, "10.1038/xxx");
  assert.equal(p.references[0], "10.1038/test");
  assert.match(calls[1].url.searchParams.get("filter"), /cites:W123/);
  assert.equal((await api.pull(src, { ...dates, cursor: next })).next, null);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].url.searchParams.get("cursor"), "after==");
  for (const call of calls) {
    assert.equal(call.headers.Authorization, "Bearer testkey");
    assert.doesNotMatch(call.url.href, /testkey/);
  }
});

test("OpenAlex 全文索引补查使用独立检索参数，只返回原始题录，不伪造命中位置", async () => {
  const { api, calls } = setup({ meta: { count: 2, next_cursor: "second" }, results: [{ title: "New physics" }] },
    { meta: { count: 2 }, results: [{ title: "Other paper" }] });
  const source = { kind: "fulltext", value: "PtBi2, Fermi arc", key: "test" };
  const first = await api.pull(source, dates);
  assert.equal(first.papers[0].title, "New physics");
  assert.equal(first.papers[0].abstract, "");
  const last = await api.pull(source, { ...dates, cursor: first.next });
  assert.equal(last.next, null);
  for (const call of calls) {
    assert.equal(call.url.searchParams.get("filter"), "from_publication_date:2026-01-02,to_publication_date:2026-01-05,has_fulltext:true");
    assert.equal(call.url.searchParams.get("search"), source.value);
    assert.equal(call.headers.Authorization, "Bearer test");
  }
  assert.equal(calls[1].url.searchParams.get("cursor"), "second");
});

test("作者追踪用明确的 OpenAlex ID 或 ORCID，支持直接输入主页链接并拒绝模糊姓名", async () => {
  const empty = { meta: { count: 0 }, results: [] };
  const { api, calls } = setup(empty, empty);
  const get = value => api.pull({ kind: "author", value }, dates);
  await get("https://openalex.org/authors/A5030910326");
  await get("https://orcid.org/0000-0002-0791-6519");
  assert.equal(api.constructor.authorFilter("A5030910326"), "authorships.author.id:A5030910326");
  assert.equal(api.constructor.authorFilter("0000-0002-0791-6519"), "authorships.author.orcid:0000-0002-0791-6519");
  assert.match(calls[0].url.searchParams.get("filter"), /,authorships\.author\.id:A5030910326$/);
  assert.match(calls[1].url.searchParams.get("filter"), /,authorships\.author\.orcid:0000-0002-0791-6519$/);
  assert.ok(calls.every(call => !call.url.searchParams.has("search")));
  await assert.rejects(get("Andrii Kuibarov"), /作者 ID/);
  await assert.rejects(get("A5030910326,has_fulltext:true"), /作者 ID/);
  assert.equal(calls.length, 2);
});

test("OpenAlex 无密钥时走普通分页，重复页、无令牌、无效数据与限流明确失败", async () => {
  const data = { meta: { count: 2 }, results: [{ title: "Physics" }] };
  const { api, calls } = setup(data, data, data, "{", { results: [] }, new Error("HTTP 429"));
  const src = { kind: "openalex", value: "PtBi2 & Fermi arc" };
  const { next } = await api.pull(src, dates);
  assert.equal(calls[0].url.searchParams.get("search"), src.value);
  await assert.rejects(api.pull(src, { ...dates, cursor: next }), /重复/);
  assert.equal(calls[1].url.searchParams.get("page"), "2");
  await assert.rejects(api.pull({ ...src, key: "K" }, dates), /缺少续页/);
  await assert.rejects(api.pull(src, dates), /截断/);
  await assert.rejects(api.pull(src, dates), /格式异常/);
  await assert.rejects(api.pull(src, dates), /429/);
});

test("Semantic Scholar 使用日期区间与独立认证头，普通关键词不得拼接 URL 参数", async () => {
  const row = { title: "A", externalIds: { DOI: "10.1000/xyz", ArXiv: "2601.12345" }, authors: [{ name: "Scientist" }], year: 2026 };
  const { api, calls } = setup({ total: 1, token: "more", data: [row] },
    { total: 8, data: [{ title: "Second" }] });
  const { next, papers } = await api.pull({ kind: "semantic", value: "x&token=fake", key: "key" }, dates);
  assert.equal(calls[0].url.searchParams.get("publicationDateOrYear"), "2026-01-02:2026-01-05");
  assert.equal(calls[0].url.searchParams.has("token"), false);
  assert.equal(calls[0].headers["x-api-key"], "key");
  assert.equal(next.token, "more");
  assert.equal(papers[0].date, "2026");
  assert.equal(papers[0].authors[0], "Scientist");
  assert.equal(papers[0].arxiv, "2601.12345");
  const page = await api.pull({ kind: "semantic", value: "x&token=fake", key: "key" }, { ...dates, cursor: next });
  assert.equal(calls[1].url.searchParams.get("token"), "more");
  assert.equal(page.total, 2);
  assert.equal(page.next, null);
});

test("RSS 1.0、2.0 和 Atom 读取整份快照，忽略不可打开的协议", async () => {
  const feed = el("RDF", [el("channel", [el("title", "APS")]), el("item", [
    el("title", "Arc"), el("link", "https://link.aps.org/doi/10.1103/PRB.1"),
    el("creator", "A, B, and C"), el("publicationDate", "2025-01-01"), el("encoded", "<p>Abstract</p>"),
  ])]);
  const atom = el("feed", [el("title", "Project"), el("entry", [el("title", "Paper"),
    el("author", [el("name", "Scientist")]), el("link", "", { href: "/abc" }), el("summary", "Test")])]);
  const rss = el("rss", [el("channel", [el("item", [el("title", "Paper"), el("link", "javascript:alert(1)")])])]);
  const { api, calls } = setup(feed, atom, rss);
  const source = { kind: "rss", value: "https://feeds.aps.org/rss/recent/prb.xml", key: "never" };
  const { papers: [row] } = await api.pull(source, dates);
  assert.equal(row.doi, "10.1103/prb.1");
  assert.equal(row.date, "2025-01-01");
  assert.equal(row.abstract, "Abstract");
  assert.deepEqual(Array.from(row.authors), ["A", "B", "C"]);
  assert.equal((await api.pull(source, dates)).papers[0].url, "https://feeds.aps.org/abc");
  assert.equal((await api.pull(source, dates)).papers[0].url, "");
  assert.equal(api.parseSnapshot(source.value, JSON.stringify(feed)).papers[0].doi, row.doi);
  assert.equal(calls.length, 3, "本地快照不应发出任何请求");
  assert.ok(calls.every(c => !c.headers));
});

test("拒绝订阅凭据、本地/IP 地址与 XML 外部实体，HTML 错误页不能当成零篇", async () => {
  const { api, calls } = setup("<!DOCTYPE root><rss/>", el("html"));
  const fetch = value => api.pull({ kind: "rss", value }, dates);
  for (const url of ["file:///C:/", "https://user:pw@site.org/", "https://127.0.0.1/", "https://localhost/", "https://[::1]/",
    "https://site.org/?api_key=secret", "https://site.org/?access_token=a", "https://site.org/?k%65y=secret"]) {
    await assert.rejects(fetch(url), /公开 HTTPS/);
  }
  assert.equal(calls.length, 0);
  await assert.rejects(fetch("https://site.org/"), /DTD/);
  await assert.rejects(fetch("https://site.org/"), /RSS 或 Atom/);
});

test("期刊内补查同时发送 ISSN 和材料名，保留时间范围及全刊模式",async()=>{
  const empty={status:"ok",message:{"total-results":0,items:[]}};
  const {api,calls}=setup(empty,empty);
  for(const value of ["2058-3834 | PtBi2","2469-9969"])await api.pull({kind:"crossref",value},dates);
  assert.equal(calls[0].url.searchParams.get("filter"),"from-index-date:2026-01-02,until-index-date:2026-01-05,issn:2058-3834");
  assert.equal(calls[0].url.searchParams.get("query.bibliographic"),"PtBi2");
  assert.equal(calls[1].url.searchParams.has("query.bibliographic"),false);
});

test("OpenAlex 作者和索引关键词去重，全文检索条件不得写成摘要或关键词", async () => {
  const response = { meta: { count: 1 }, results: [{ title: "Study", keywords: [
    { display_name: "PtBi2" }, { display_name: " PtBi2 " }, null, { display_name: "Fermi arcs" }, { id: "Private" },
  ], fulltextQueries: ["injected"] }] };
  const { api, calls } = setup(response, response);
  for (const kind of ["openalex", "fulltext"]) {
    const { papers: [p] } = await api.pull({ kind, value: "Bi2Pt" }, dates);
    assert.deepEqual(Array.from(p.keywords), ["PtBi2", "Fermi arcs"]);
    assert.equal(p.abstract, "");
    if (kind === "fulltext") assert.deepEqual(Array.from(p.fulltextQueries), ["Bi2Pt"]);
    else assert.equal(p.fulltextQueries, undefined);
    assert.ok(calls.at(-1).url.searchParams.get("select").split(",").includes("keywords"));
  }
});

test("Crossref 只用条目内 JATS 关键词，忽略旧的整刊分类", async () => {
  const article = { title: ["Example"], subject: ["Not an article keyword"],
    abstract: '<jats:p>Abstract.</jats:p><jats:kwd-group><jats:kwd>PtBi<jats:sub>2</jats:sub></jats:kwd>' +
      '<jats:kwd xml:lang="en">Fermi arcs</jats:kwd></jats:kwd-group>' };
  const { api } = setup({ status: "ok", message: { "total-results": 1, items: [article] } });
  const { papers: [p] } = await api.pull({ kind: "crossref", value: "Search" }, dates);
  assert.deepEqual(Array.from(p.keywords), ["PtBi2", "Fermi arcs"]);
  assert.equal(p.abstract, "Abstract.");
});

test("分类与主题词来自 arXiv、RSS、Atom 和 Semantic Scholar 条目，不从订阅名称推测", async () => {
  const arxiv = el("OAI-PMH", [el("ListRecords", [el("record", [el("metadata", [el("arXivRaw", [
    el("id", "2501.12345"), el("categories", "cond-mat.mes-hall cond-mat.supr-con"),
  ])])])])]);
  const rss = el("rss", [el("channel", [el("category", "Wrong"), el("item", [
    el("title", "Study"), el("category", "PtBi₂"), el("subject", "STM"), el("keywords", "ARPES; STM"),
  ])])]);
  const atom = el("feed", [el("entry", [el("title", "Study"), el("category", "", { term: "PtBi2", label: "PtBi₂" })])]);
  const semantic = { data: [{ title: "Study", s2FieldsOfStudy: [{ category: "Physics" }, { category: "Physics" }] }] };
  const { api, calls } = setup(arxiv, rss, atom, semantic);
  const keywords = async (kind, value) => Array.from((await api.pull({ kind, value }, dates)).papers[0].keywords);
  assert.deepEqual(await keywords("arxiv", "cond-mat"), ["cond-mat.mes-hall", "cond-mat.supr-con"]);
  assert.deepEqual(await keywords("rss", "https://example.org/rss"), ["PtBi₂", "STM", "ARPES"]);
  assert.deepEqual(await keywords("rss", "https://example.org/atom"), ["PtBi2", "PtBi₂"]);
  assert.deepEqual(await keywords("semantic", "PtBi2"), ["Physics"]);
  assert.ok(calls.at(-1).url.searchParams.get("fields").split(",").includes("s2FieldsOfStudy"));
});
