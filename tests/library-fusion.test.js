const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const ctx = {};
runInNewContext(readFileSync(join(__dirname, "../content/library-rank.js"), "utf8"), ctx);

function paper(itemID, title, ...attachments) {
  const files = attachments.map((texts, index) => ({
    sourceID: itemID * 10 + index, key: "1-ATT" + index, stamp: 100 + index, name: index + ".pdf",
    blocks: texts.map((text, i) => ({ id: "P" + (i + 1) + ".1", text })),
  }));
  return { itemID, libraryID: 1, key: "KEY" + itemID, title, files };
}

// 分数由向量模块提供。这里固定分数，单独验证两路结果的筛选、合并和定位。
function scores(meta, ...files) {
  return { meta, files, threshold: 0.5 };
}

test("相同句意没有字面交集时，语义可独立召回，并保留每份 PDF 的原文与页码", () => {
  const p = paper(1, "Sample",
    ["Summary", "Rainfall ceased."],
    ["No more rain was recorded.", "Conclusion"]);
  for (const mode of ["keyword", "hybrid", "semantic"]) {
    const rank = new ctx.DeepSeekLibraryRank("降水停止", mode);
    rank.add(p, scores(0.3, [0.2, 0.75], [0.95, 0.12]));
    const { matched, hits } = rank.finish();
    if (mode === "keyword") {
      assert.equal(matched, 0);
      continue;
    }
    assert.equal(matched, 1);
    assert.equal(hits[0].match, "semantic");
    assert.deepEqual(Array.from(hits[0].passages, ref => ({ ...ref })), [
      { ...p.files[1].blocks[0], sourceID: 11, key: "1-ATT1", name: "1.pdf", stamp: 101 },
      { ...p.files[0].blocks[1], sourceID: 10, key: "1-ATT0", name: "0.pdf", stamp: 100 },
    ]);
  }
});

test("混合排序保留精确标题，允许强语义段落超过弱字面匹配，纯语义不回退", () => {
  const docs = [
    [paper(1, "Coherence"), scores(0.2)],
    [paper(2, "Consistency"), scores(0.92)],
    [paper(3, "Coherence", ["Consistent styles."]), scores(0.8, [0.79])],
    [paper(4, "Introduction", ["Coherence"]), scores(0.13, [0.1])],
  ];
  function order(mode) {
    const rank = new ctx.DeepSeekLibraryRank("coherence", mode);
    for (const entry of docs) rank.add(...entry);
    return Array.from(rank.finish().hits, h => [h.itemID, h.match]);
  }
  assert.deepEqual(order("hybrid"), [[3, "hybrid"], [1, "keyword"], [2, "semantic"], [4, "keyword"]]);
  assert.deepEqual(order("semantic"), [[2, "semantic"], [3, "semantic"]]);
  assert.deepEqual(order("keyword"), [[1, undefined], [3, undefined], [4, undefined]]);
});

test("向量无法绕开化学式过滤，参考文献相似度被忽略，附录索引不被错位", () => {
  for (const mode of ["hybrid", "semantic"]) {
    const rank = new ctx.DeepSeekLibraryRank("CaCl₂ 的空气质量", mode);
    rank.add(paper(1, "CaCl23", ["References", "CaCl2 air quality"]), scores(1, [1, 1]));
    rank.add(paper(2, "CaCl₂", ["References", "A citation", "Appendix", "Experimental details"]),
      scores(0.1, [0.98, 1, 0.2, 0.75]));
    const { matched, hits } = rank.finish();
    assert.equal(matched, 1);
    assert.equal(hits[0].itemID, 2);
    assert.deepEqual(Array.from(hits[0].passages, p => p.id), ["P4.1"]);
    if (mode === "semantic") assert.equal(hits[0].score, 0.75);
  }
});

test("题录或摘要单独命中时不生成 PDF 证据，阈值外、缺失和非法分数不能命中", () => {
  for (const mode of ["hybrid", "semantic"]) {
    const rank = new ctx.DeepSeekLibraryRank("季节性变化", mode);
    const p = paper(1, "Seasonal changes", ["a", "b", "c", "d", "e", "f", "g"]);
    p.abstract = "Rainfall varies with the seasons.";
    rank.add(p, scores(0.5, [null, 0.49, -1, NaN, 1.2, Infinity, "0.98"]));
    rank.add(paper(2, "Other", ["x"]), scores(0.49));
    rank.add(paper(3, "Sample"));
    rank.add(paper(4, "Sample"), { meta: 1, threshold: NaN });
    const { matched, hits } = rank.finish();
    assert.equal(matched, 1);
    assert.equal(hits[0].abstract, p.abstract);
    assert.equal(hits[0].passages.length, 0);
  }
});

test("多附件重复段落去重，每篇保留四段，按最高相似度取前十二篇，不累加重复相似度", () => {
  for (const mode of ["hybrid", "semantic"]) {
    const rank = new ctx.DeepSeekLibraryRank("carrier", mode);
    for (let i = 0; i < 20; i++) {
      rank.add(paper(i, "Sample", ["a", "b", "c", "d"], ["a", "e", "f"]),
        scores(0.1, [0.7, 0.52, 0.6, 0.55], [0.7, 0.58, 0.71 + i / 100]));
    }
    rank.add(paper(20, "Sample"), scores(0.91));
    const { matched, hits } = rank.finish();
    assert.equal(matched, 21);
    assert.deepEqual(Array.from(hits, h => h.itemID), Array.from({ length: 12 }, (_, i) => 20 - i));
    assert.deepEqual(Array.from(hits[1].passages, p => p.text), ["f", "a", "c", "e"]);
    assert.ok(hits.every(h => !("files" in h) && !("semantic" in h)));
  }
});

test("没有可解析关键词时仍可使用向量，例如单字术语", () => {
  for (const mode of ["hybrid", "semantic"]) {
    const rank = new ctx.DeepSeekLibraryRank("熵", mode);
    assert.equal(rank.terms.length, 0);
    rank.add(paper(1, "Entropy"), scores(0.85));
    assert.equal(rank.finish().hits[0].match, "semantic");
  }
});

test("弱语义段落不能挤掉明确标有目标材料的补充测量", () => {
  const rank = new ctx.DeepSeekLibraryRank("CaCl₂ 的空气质量", "hybrid");
  const sample = paper(1, "CaCl₂", ["Air quality of CaCl2", "Surface A", "Surface B", "Surface C"],
    ["CaCl2 supplementary measurements at a different temperature"]);
  rank.add(sample, { meta: 0.6, files: [[0.65, 0.42, 0.39, 0.38], [0.36]], threshold: 0.38 });
  const passages = rank.finish().hits[0].passages;
  assert.equal(passages[0].sourceID, 10);
  assert.equal(passages[1].sourceID, 11);
  assert.match(passages[1].text, /supplementary/);
});

test("自定义候选数量超过 50 篇仍保留最相关的结果，默认 12 篇", () => {
  for (const [limit, count] of [[undefined,12],[5,5],[20,20],[63,63],[120,70],[5000,70]]) {
    const rank = new ctx.DeepSeekLibraryRank("GIS", "keyword", limit);
    for (let i = 1; i <= 70; i++) rank.add(paper(i, "GIS study " + i));
    assert.equal(rank.finish().hits.length, count);
  }
});

test("全部保留语义未达标与材料不相符的来源，仅对相关文献计入匹配数", () => {
  for (const mode of ["hybrid","semantic"]) {
    const rank = new ctx.DeepSeekLibraryRank("CaCl2", mode, 0);
    rank.add(paper(11, "Unrelated", ["Intro", "Other"]), scores(0.99, [0.94,0.89]));
    rank.add(paper(12, "CaCl2", ["Intro", "CaCl2 emissions"]), scores(0.7, [0.2,0.9]));
    rank.add(paper(13, "Unrelated"), scores(0.13));
    const { matched, hits } = rank.finish();
    assert.equal(matched, 1);
    assert.deepEqual(Array.from(hits, h => h.itemID), [11,12,13]);
    assert.equal(hits[0].opening, true);
    assert.equal(hits[0].score, 0);
    assert.equal(hits[1].passages[0].id, "P2.1");
    assert.equal(hits[2].passages.length, 0);
  }
});
