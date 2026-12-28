const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const source = ["tracker-feeds", "publication-lookup"].map(name =>
  readFileSync(join(__dirname, "../content/" + name + ".js"), "utf8")).join("\n");
const title = "Topography of Fermi Arcs in t-PtBi$_2$ Using High Resolution Angle-resolved Photoemission Spectroscopy";
const journalTitle = "Topography of Fermi arcs in t − PtBi 2 using high-resolution angle-resolved photoemission spectroscopy";
const authors = ["Evan O'Leary", "Zhuoqi Li", "Lin-Lin Wang"];
const pre = { title, authors, date: "2025-03-11", doi: "10.48550/arXiv.2503.08841v2" };
const paper = { title: journalTitle, doi: "10.1103/n5pz-j2sl", date: "2025-08-28", journal: "Physical Review B",
  authors: ["O’Leary, E.", "Z. Li", "L.-L. Wang"] };
const formal = { type: "journal-article", title: ["Topography of Fermi arcs in <mml:math><mml:mi>t</mml:mi><mml:mtext>−</mml:mtext>" +
  "<mml:msub><mml:mi>PtBi</mml:mi><mml:mn>2</mml:mn></mml:msub></mml:math> using high-resolution angle-resolved photoemission spectroscopy"],
  DOI: paper.doi, "container-title": ["Physical Review B"], published: { "date-parts": [[2025, 8, 28]] },
  volume: "112", issue: "8", "article-number": "085154", ISSN: ["2469-9950", "2469-9969"],
  author: [{ given: "Evan", family: "O'Leary" }, { given: "Zhuoqi", family: "Li" }, { given: "Lin-Lin", family: "Wang" }] };
const alex = { title: journalTitle, type: "article", doi: "https://doi.org/" + paper.doi, publication_date: "2025-08-28",
  primary_location: { raw_source_name: "Physical Review B", source: { issn_l: "2469-9950" } },
  biblio: { volume: "112", issue: "8", first_page: "085154", last_page: null },
  locations: [{ landing_page_url: "http://arxiv.org/abs/2503.08841" }],
  authorships: authors.map(display_name => ({ author: { display_name } })),
  abstract_inverted_index: { "calculation": [2], "a": [0], "precise": [1] } };
function el(localName, body, attrs = {}) {
  return { localName, children: Array.isArray(body) ? body : [], textContent: typeof body === "string" ? body : "",
    getAttribute(k) { return attrs[k]; } };
}
function fixture({ id = "2503.08841", extra = [] } = {}, ...responses) {
  const calls = [];
  const feed = el("feed", [el("entry", [el("id", "http://arxiv.org/abs/" + id + "v1"), el("title", title),
    ...authors.map(name => el("author", [el("name", name)])), ...extra])]);
  const sandbox = { URL, setTimeout };
  runInNewContext(source, sandbox);
  const api = new sandbox.DSPublicationLookup({
    parseXML: () => ({ documentElement: feed }),
    request: async (url, opts) => {
      calls.push({ url: new URL(url), headers: opts?.headers });
      const result = responses.shift();
      if (result instanceof Error) throw result;
      if (result === undefined) throw Error("unexpected request");
      return typeof result === "string" ? result : JSON.stringify(result);
    }
  });
  return { api, calls, Lookup: sandbox.DSPublicationLookup };
}
const { Lookup } = fixture();

test("arXiv 旧号、新号、版本、URL、DOI 互转，含冲突或任意 URL 的输入无效", () => {
  assert.equal(Lookup.arxiv(pre), "2503.08841");
  assert.equal(Lookup.arxiv("https://doi.org/10.48550/arXiv.2503.08841v2"), "2503.08841");
  assert.equal(Lookup.arxiv({ url: "https://arxiv.org/pdf/cond-mat/0701234v3.pdf" }), "cond-mat/0701234");
  assert.equal(Lookup.arxiv({ archiveID: "arXiv:math.GT/0309136v2" }), "math.gt/0309136");
  assert.equal(Lookup.arxiv({ ...pre, arxiv: "2503.08842" }), "");
  assert.equal(Lookup.arxiv({ url: "https://example.org/?arxiv=2503.08841" }), "");
  assert.equal(Lookup.arxiv({ arxiv: "2503.08841&injected=1" }), "");
});

test("PtBi₂ 题名、上下标、作者标点、顺序及首字母的差异只给出待核实建议", () => {
  assert.equal(Lookup.match(pre, paper).level, "likely");
  assert.equal(Lookup.match(pre, { ...paper, arxiv: "2503.08841v3" }).level, "confirmed");
  assert.equal(Lookup.match({ ...pre, arxiv: "2503.08841", doi: paper.doi }, paper).level, "confirmed");
  for (const fields of [
    { doi: "" }, { doi: pre.doi }, { doi: "10.1101/2024.01.01.123" }, { arxiv: "2402.00881" },
    { date: "2010" }, { authors: ["Another Researcher"] }, { title: "Correction: " + paper.title },
    { type: "preprint" }, { journal: "arXiv" }, { authors: [] }
  ]) assert.equal(Lookup.match(pre, { ...paper, ...fields }), null, JSON.stringify(fields));
  assert.equal(Lookup.match({ ...pre, arxiv: "2503.08841", doi: "10.1001/a" }, { ...paper, arxiv: "2503.08841" }), null);
});

test("允许论文正式出版改题，须有作者、充分摘要或显式关联证据", () => {
  const summary = "Photoemission spectroscopy reveals an unexpected topological band structure with clean Fermi arcs. " +
    "We compare the observed results to predictions from density functional theory in a trigonal crystal.";
  const source = { ...pre, abstract: summary };
  const renamed = { ...paper, title: "Observing the topological states of a candidate Weyl semimetal",
    abstract: summary.replace("observed", "experimental") };
  assert.equal(Lookup.match(source, renamed).level, "likely");
  assert.equal(Lookup.match(source, { ...renamed, authors: ["Z. Li"] }), null);
  assert.equal(Lookup.match(source, { ...renamed, abstract: "" }), null);
  assert.equal(Lookup.match(source, { ...renamed, arxiv: "2503.08841", abstract: "" }).level, "confirmed");
  assert.equal(Lookup.match(source, { ...renamed, arxiv: "2503.08841", authors: ["Other Group"] }), null);
});

test("优先读取 arXiv 正式 DOI，核实 Crossref 期刊元数据，避免重复查询", async () => {
  const { api, calls } = fixture({ extra: [el("doi", paper.doi), el("journal_ref", "PRB 112, 085154")] },
    "xml", { status: "ok", message: formal });
  const { papers, errors, journalRef } = await api.lookup(pre, { key: "test" });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url.href, "https://export.arxiv.org/api/query?id_list=2503.08841");
  assert.equal(calls[1].url.href, "https://api.crossref.org/works/" + paper.doi);
  assert.equal(calls[1].headers?.Authorization, undefined);
  assert.equal(papers[0].level, "confirmed");
  assert.doesNotMatch(papers[0].title, /mml:/);
  assert.equal(papers[0].date, "2025-08-28");
  assert.equal(papers[0].pages, "085154");
  assert.equal(papers[0].ISSN, "2469-9950");
  assert.equal(journalRef, "PRB 112, 085154");
  assert.equal(errors.length, 0);
});

test("arXiv 只有预印本号时用 OpenAlex 位置关系找出期刊版，保留可核实证据", async () => {
  const { api, calls } = fixture({}, "xml", alex);
  const { papers, errors } = await api.lookup(pre, { key: "oa-example" });
  assert.match(calls[1].url.pathname, /10.48550\/arXiv.2503.08841/);
  assert.equal(calls[1].headers.Authorization, "Bearer oa-example");
  assert.equal(calls.length, 2);
  assert.equal(papers[0].doi, paper.doi);
  assert.equal(papers[0].level, "confirmed");
  assert.equal(papers[0].abstract, "a precise calculation");
  assert.equal(papers[0].pages, "085154");
  assert.equal(papers[0].volume, "112");
  assert.equal(papers[0].issue, "8");
  assert.equal(papers[0].ISSN, "2469-9950");
  assert.equal(errors.length, 0);
});

test("Crossref 模糊题录用标识关系增强，检索词不得来自私有题录，密钥只给 OpenAlex", async () => {
  const { api, calls } = fixture({}, "xml", Error("HTTP 404"), { status: "ok", message: { items: [formal] } }, { results: [alex] });
  const { papers, errors } = await api.lookup({ ...pre, title: "private", authors: ["private"], abstract: "private" }, { key: "token" });
  assert.equal(calls.length, 4);
  assert.ok(calls.every(c => !/private|token/.test(c.url.href)));
  assert.ok(calls.every(c => c.url.hostname === "api.openalex.org" || !c.headers?.Authorization));
  assert.match(calls[2].url.searchParams.get("query.bibliographic"), /Evan/);
  assert.equal(errors.length, 0);
  // 完全矛盾的本地题名和作者不算匹配。
  assert.equal(papers.length, 0);

  const run = fixture({}, "xml", Error("HTTP 404"), { status: "ok", message: { items: [formal] } }, { results: [alex] });
  const confirmed = await run.api.lookup(pre);
  assert.equal(confirmed.papers.length, 1);
  assert.equal(confirmed.papers[0].level, "confirmed");
  assert.equal(confirmed.papers[0].source, "OpenAlex");
});

test("外部来源损坏、缺失和冲突都不会静默确认另一篇论文", async () => {
  const mismatch = fixture({ id: "2503.08842" }, "xml", Error("network"));
  assert.equal((await mismatch.api.lookup(pre)).errors.length, 2);
  assert.equal(mismatch.calls.length, 2);
  const wrong = fixture({ extra: [el("link", "", { title: "doi", href: "https://doi.org/" + paper.doi })] }, "xml",
    { status: "ok", message: { ...formal, DOI: "10.1001/other" } },
    { ...alex, locations: [{ landing_page_url: "https://arxiv.org/abs/2503.08842" }] });
  const result = await wrong.api.lookup(pre);
  assert.equal(result.papers.length, 0);
  assert.match(result.errors[0], /尚未核实/);
  const dtd = fixture({}, "<!DOCTYPE feed>", alex);
  const partial = await dtd.api.lookup(pre);
  assert.equal(partial.errors.length, 1);
  assert.equal(partial.papers[0].level, "confirmed");
  const stopped = fixture({}, Error("已停止"));
  await assert.rejects(stopped.api.lookup(pre), /已停止/);
  assert.equal(stopped.calls.length, 1);
  const cancelled = fixture();
  await assert.rejects(cancelled.api.lookup(pre, { check() { throw Error("abort"); } }), /abort/);
  assert.equal(cancelled.calls.length, 0);
});

test("Crossref has-preprint 明示关系命中后不浪费 OpenAlex 检索配额", async () => {
  const record = { ...formal, relation: { "has-preprint": [{ id: "10.48550/arXiv.2503.08841" }] } };
  const { api, calls } = fixture({}, "xml", Error("HTTP 404"), { status: "ok", message: { items: [record] } });
  const { papers, errors } = await api.lookup(pre);
  assert.equal(papers.length, 1);
  assert.equal(papers[0].level, "confirmed");
  assert.equal(calls.length, 3);
  assert.equal(errors.length, 0);
});

test("同一来源返回 429 时跳过后续请求，保留其他来源候选和错误记录", async () => {
  const { api, calls } = fixture({}, "xml", Error("api.openalex.org · HTTP 429"),
    { status: "ok", message: { items: [formal] } });
  const { papers, errors } = await api.lookup(pre);
  assert.equal(calls.length, 3);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /OpenAlex.*429/);
  assert.equal(papers[0].level, "likely");
  assert.equal(papers[0].arxiv, "");
});

test("同一预印本遇到多个不同正式 DOI，均应等待核实", async () => {
  const a = { ...formal, relation: { "has-preprint": [{ id: "arXiv:2503.08841" }] } };
  const b = { ...a, DOI: "10.1000/other" };
  const { api } = fixture({}, "xml", Error("HTTP 404"), { status: "ok", message: { items: [a, b] } });
  const { papers } = await api.lookup(pre);
  assert.equal(papers.length, 2);
  assert.ok(papers.every(p => p.level === "likely" && /多个正式 DOI/.test(p.reason)));
});
