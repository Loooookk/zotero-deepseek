const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const env = { URL };
runInNewContext(readFileSync(join(__dirname, "../content/tracker-file.js"), "utf8"), env);
const parse = text => JSON.parse(JSON.stringify(env.DSTrackerFile.parse(text)));

const ris = [
  "TY  - JOUR", "TI  - PtBi<sub>2</sub> &amp; ARPES", "AU  - Doe, Jane", "AU  - Wang, Li",
  "AB  - Title", "      continued", "DO  - https://doi.org/10.1234/AB", "PY  - 2025/7/5/",
  "JF  - Physical Review B", "ER  -",
].join("\r\n");

test("RIS 多条记录、缩进续行、DOI、预印本版本、日期及转义", () => {
  const rows = parse("\ufeff" + ris + "\r\n\r\nTY  - GEN\r\nT1  - Preprint\r\nUR  - https://arxiv.org/abs/2506.03250v2\r\nER  - ");
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { title: "PtBi2 & ARPES", abstract: "Title continued", authors: ["Doe, Jane", "Wang, Li"],
    doi: "10.1234/ab", date: "2025-07-05", journal: "Physical Review B", arxiv: "", updated: "", version: "",
    references: [], keywords: [], url: "https://doi.org/10.1234/ab" });
  assert.equal(rows[1].arxiv, "2506.03250");
  assert.equal(rows[1].version, "2");
});

test("Web of Science 使用全名，拼接题名和摘要，提取引用 DOI，保留全部记录", () => {
  const records = parse([
    "FN Clarivate Web of Science", "VR 1.0", "PT J", "AU Li, Y", "   Xu, D", "AF Li, Yu", "   Xu, Dan",
    "TI First", "   topic", "SO NATURE", "AB Abstract", "   with details", "PY 2024", "DI 10.1234/Ab",
    "CR Li Y, 2022, DOI 10.1300/Q", "   Li Y, 2023, DOI 10.1300/R", "DA 2026-02-10", "ER", "",
    "PT J", "TI Second", "AU Smith, E", "ER", "EF",
  ].join("\n"));
  assert.equal(records.length, 2);
  assert.deepEqual(records[0].authors, ["Li, Yu", "Xu, Dan"]);
  assert.deepEqual(records[0].references, ["10.1300/q", "10.1300/r"]);
  assert.equal(records[0].title, "First topic");
  assert.equal(records[0].abstract, "Abstract with details");
  assert.equal(records[0].date, "2024");
  assert.equal(records[1].title, "Second");
});

test("CSL JSON 只取公开题录字段，忽略附件、本地笔记和非网页链接", () => {
  const a = { type: "article-journal", title: "Sample", "container-title": "Journal", issued: { "date-parts": [[2023, 9, 1]] },
    author: [{ given: "X", family: "Li" }, { literal: "XYZ Team" }], URL: "file:///private.pdf", note: "PRIVATE", attachment: "secret" };
  for (const input of [a, [a], { items: [a] }]) {
    const [p] = parse(JSON.stringify(input));
    assert.deepEqual(p.authors, ["X Li", "XYZ Team"]);
    assert.equal(p.date, "2023-09-01");
    assert.equal(p.journal, "Journal");
    assert.equal(p.url, "");
    assert.doesNotMatch(JSON.stringify(p), /private|PRIVATE|secret/);
  }
});

test("BibTeX 支持嵌套括号、引号、机构作者和 BibLaTeX 日期", () => {
  const rows = parse([
    "% references", "@article{a,", 'title={Study of {PtBi}$_{2}$}, author={Doe, Joe and {A and B Group}},',
    'year=2024, journal="Nature", doi={10.1234/A}}',
    '@misc(b, title="A {quoted} article", date={2023-08}, eprint={cond-mat/0501234v2},)',
  ].join("\n"));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].title, "Study of PtBi$_2$");
  assert.deepEqual(rows[0].authors, ["Doe, Joe", "A and B Group"]);
  assert.equal(rows[0].doi, "10.1234/a");
  assert.equal(rows[1].date, "2023-08");
  assert.equal(rows[1].arxiv, "cond-mat/0501234");
  assert.equal(rows[1].version, "2");
});

test("文件截断、混合格式、无标题、损坏编码、宏或无效记录都不允许部分导入", () => {
  for (const invalid of ["", "[]", "not a list", "\u0000", "[{", '[{"title":"Valid"},{}]',
    ris + "\nTY  - GEN\nTI  - truncated", ris + "\nTY  - GEN\nER  -", ris + "\nPT J\nTI Mixed\nER",
    "PT J\nTI X\nPT J\nTI Y\nER", "PT J\nTI Only\nER\nEF\nPT J\nTI Also\nER",
    "@article{k,title={X}} @article{f,title={Y}", "@article{x,title=unknownMacro}", "@article{x,title={A},author={B} # {C}}"]) {
    assert.throws(() => parse(invalid), /[\u4e00-\u9fff]/);
  }
});

test("RIS 与 WoS 保留多行作者及索引关键词，处理行折叠、去重和格式标签", () => {
  const [ris] = parse("TY  - JOUR\nTI  - Sample\nKW  - PtBi<sub>2</sub>\nKW  - Fermi\n       arcs\nKW  - PtBi2\nER  -");
  assert.deepEqual(ris.keywords, ["PtBi2", "Fermi arcs"]);
  const [wos] = parse("PT J\nTI Research\nDE PtBi₂; STM;\n   ARPES\nID PtBi₂; physics\nER\nEF");
  assert.deepEqual(wos.keywords, ["PtBi₂", "STM", "ARPES", "physics"]);
});

test("CSL 和 BibTeX 仅保留关键词和题录，不接受离线文件声明的全文索引命中", () => {
  const [csl] = parse(JSON.stringify({ title: "Title", keyword: "PtBi2, STM", keywords: ["Fermi arcs", null],
    fulltextQueries: ["Private"], tags: [{ tag: "Private" }] }));
  assert.deepEqual(csl.keywords, ["PtBi2", "STM", "Fermi arcs"]);
  assert.doesNotMatch(JSON.stringify(csl), /Private/);
  const [bib] = parse("@article{k,title={Paper}, keywords={{PtBi}$_{2}$, Fermi arcs; STM}}");
  assert.deepEqual(bib.keywords, ["PtBi$_2$", "Fermi arcs", "STM"]);
});
