const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const ctx = {};
runInNewContext(readFileSync(join(__dirname, "../content/library-rank.js"), "utf8"), ctx);

function file(id, ...texts) {
  return {
    sourceID: id, key: "1-FILE" + id, stamp: 101, name: id + ".pdf",
    blocks: texts.map((text, i) => ({ id: "P" + (i + 1) + ".1", text })),
  };
}
function paper(itemID, title, ...files) {
  return {
    itemID, libraryID: 1, key: "KEY" + itemID, title, creators: "", date: "", doi: "", abstract: "",
    tags: "", pdfIDs: files.map(f => f.sourceID), files,
  };
}
function search(query, ...papers) {
  const engine = new ctx.DeepSeekLibraryRank(query);
  papers.forEach(p => engine.add(p));
  return engine.finish();
}

test("化学式兼容上下标、分隔空格和 TeX，排除编号不同的材料及单独的参考文献匹配", () => {
  const a = paper(1, "Material A", file(12, "Air quality of Ca Cl 2"));
  const b = paper(2, "Air quality of CaCl23");
  const c = paper(3, "Air quality of NaCl", file(13, "References", "CaCl2"));
  const d = paper(4, "Air quality of CaCl₂");
  const e = paper(5, "Material B", file(14, "Air quality of CaCl$_{2}$"));
  const { matched, hits } = search("在我的文献库中，哪些文章研究过 CaCl₂ 的空气质量？", a, b, c, d, e);
  assert.equal(matched, 3);
  assert.equal(hits[0].itemID, 4);
  assert.deepEqual(Array.from(hits, h => h.itemID).sort(), [1, 4, 5]);
  assert.equal(hits.find(h => h.itemID === 5).passages[0].text, e.files[0].blocks[0].text);
});

test("碳排放和 GIS 扩展英文关键词，保留跨 PDF 的附件键和原始定位信息", () => {
  const a = paper(1, "Na 2 S O 4", file(12, "Carbon emissions in Na₂SO₄"),
    file(13, "Geographic information systems"));
  const b = paper(2, "Carbon emissions from GIS on another material");
  const { hits } = search("Na₂SO₄ 碳排放及地理信息系统证据", a, b);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].passages.length, 2);
  for (const [index, ref] of hits[0].passages.entries()) {
    const f = a.files[index];
    assert.deepEqual({ ...ref }, { ...f.blocks[0], sourceID: f.sourceID, key: f.key, name: f.name, stamp: f.stamp });
  }
  assert.equal(search("GIS Na 2 S O 4", a, b).matched, 1);
  assert.equal(search("Na2SO4 AND CaCl2", a, b, paper(5, "CaCl2")).matched, 2);
});

test("元数据匹配保留题录摘要，不能生成虚假页码", () => {
  const p = { ...paper(1, "Sample"), creators: "Watson", date: "2021", abstract: "地理信息系统" };
  for (const query of ["Watson", "GIS", "2021"]) {
    const { hits } = search(query, p);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].abstract, p.abstract);
    assert.equal(hits[0].passages.length, 0);
  }
});

test("高频材料名不会把只有研究主题的具体结果挤出前四段", () => {
  const p = paper(1, "CaCl2", file(2, "CaCl2 was prepared.", "CaCl2 was grown.", "CaCl2 was cut.",
    "CaCl2 was cooled.", "Air quality was measured."));
  const { hits } = search("CaCl₂ 的空气质量", p);
  assert.equal(hits[0].passages[0].id, "P5.1");
});

test("不对无关键词的问句或无关问题编造匹配项", () => {
  const p = paper(1, "Research article published 2023", file(12, "文献库中的论文显示了实验结果。"));
  for (const query of ["", "请汇总这些论文的实验结果", "Which papers are in my library?", "生物多样性"]) {
    assert.equal(search(query, p).matched, 0);
  }
});

test("简单检索每篇最多保留四段，整库只保留最高分的十二篇，匹配总数不受限", () => {
  const papers = Array.from({ length: 60 }, (_, i) => paper(i, "Sample", file(i + 100,
    "Geographic information system", "GIS A", "GIS B", "GIS C", "GIS D",
    "GIS F", "GIS A", "GIS on Na₂SO₄")));
  const best = paper(90, "GIS", file(999, "GIS C", "GIS C"));
  const { matched, hits } = search("GIS", ...papers, best);
  assert.equal(matched, 61);
  assert.equal(hits.length, 12);
  assert.equal(hits[0].itemID, best.itemID);
  assert.equal(hits[0].passages.length, 1);
  assert.equal(hits[1].passages.length, 4);
  assert.ok(hits.every((h, i) => !("files" in h) && (!i || h.score <= hits[i - 1].score)));
});

test("复杂问题为每篇提供更多正文，最多八段，二次检索去重且排除参考文献", () => {
  const texts = Array.from({ length: 15 }, (_, i) => "CaCl2 air quality measured by GIS at " + (i + 1) + " h");
  const p = paper(1, "CaCl2", file(11, ...texts, "References", "GIS Methods - cited work"));
  const query = "对比 CaCl2 空气质量的 GIS 测量条件和样本量及其证据";
  const simple = search("CaCl2", p).hits[0];
  const detailed = search(query, p).hits[0];
  assert.equal(simple.passages.length, 4);
  assert.equal(detailed.passages.length, 8);
  const added = new ctx.DeepSeekLibraryRank("GIS").extra(p, detailed.passages, 10);
  assert.equal(added.length, 7);
  assert.equal(new Set([...detailed.passages, ...added].map(item => item.text)).size, 15);
  assert.ok(added.every(item => texts.includes(item.text)));
});
