const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

function setup() {
  const collection = { libraryID: 1, id: 5, name: "CaCl₂", key: "C", isEditable: () => true };
  const papers = [1, 2, 3].map(n => ({
    title: n === 3 ? "other survey experiment" : "CaCl₂ GIS study", date: String(2020 + n),
    itemID: n, libraryID: 1, key: "P" + n, tags: "", abstract: n === 2 ? "Measurement" : "Sample",
    doi: n === 2 ? "https://doi.org/10.4000/test" : "", pdfIDs: [10+n],
  }));
  let writes = 0;
  const records = new Map(papers.map(p => {
    const tags = new Set(["保留", "阅读进度/精读"]);
    return [p.itemID, {
      isEditable: () => true, isRegularItem: () => true, getTags: () => Array.from(tags, tag => ({tag})),
      getField: name => name === "title" ? p.title : p.abstract, id: p.itemID, tags,
      hasTag: tag => tags.has(tag), addTag: tag => tags.add(tag), removeTag: tag => tags.delete(tag),
      save() { writes++; },
    }];
  }));
  const library = { libraryType: "user", editable: true, waitForDataLoad() {} };
  const Zotero = {
    Libraries: { get: id => id === 1 ? library : null },
    DB: { executeTransaction: fn => fn() },
    Collections: { getByLibrary: () => [collection], get: () => collection },
  };
  const sandbox = { Zotero, setTimeout };
  runInNewContext(readFileSync(join(__dirname, "../content/explore.js"), "utf8"), sandbox);
  const blocks = [
    "Unrelated DOI in body 10.4000/test",
    "References",
    "[1] Another study https://doi.org/10.4000/Test.",
    "[2] 10.4000/test",
  ].map((text, i) => ({ id: "P2." + (i + 1), text }));
  const file = { key: "1-ATTA", sourceID: 11, name: "A.pdf", stamp: 22, blocks };
  const lib = {
    check(signal) { if (signal?.aborted) throw new Error("停止"); },
    papers: async () => papers, requireItem: p => records.get(p.itemID),
    requireFile: () => ({ attachmentModificationTime: file.stamp }),
    index: { async scan(items, {onDocument}) {
      onDocument({ ...items[0], files: [file] });
      return { full: 1 };
    } },
    vectors: { load: async () => ({ encode: text => text.includes("CaCl") ? [1,0] : [0,1] }) },
  };
  const explore = new sandbox.DeepSeekExplore({ library: lib, api: { parseJSON: JSON.parse } });
  const load = () => explore.load({ config: { libraryID: 1, scopes: [{ id: "library", label: "文库" }] }, scope: "library" });
  return { explore, load, papers, library, records, file, writes: () => writes };
}

test("本机相似推荐不会将语义关联当引文，重复候选只列出相同题名", async () => {
  const { explore, load, papers } = setup();
  const data = await load();
  await explore.encode(data);
  const first = data.byID.get(1);
  const similar = explore.similar(first, [...papers, { ...first, libraryID: 2, itemID: 99 }]);
  assert.deepEqual(Array.from(similar, r => r.paper.itemID), [2]);
  assert.equal(data.duplicates.length, 1);
  assert.equal(data.duplicates[0].reason, "题名相同");
  assert.equal(data.papers[0].year, "2023");
  assert.equal(explore.suggestCollection(first, data.collections).collection.id, 5);
});

test("引文边须匹配参考文献区内唯一 DOI，保留页码与原句，忽略正文、重复 DOI 和库外条目", async () => {
  const { explore, papers, file } = setup();
  const found = await explore.citations(papers);
  assert.equal(found.links.length, 1);
  const [edge] = found.links;
  assert.equal(edge.from, 1);
  assert.equal(edge.to, 2);
  assert.equal(edge.passage.page, 2);
  assert.equal(edge.passage.id, "P2.3");
  papers[2].doi = "10.4000/test";
  assert.equal((await explore.citations(papers)).links.length, 0);
  file.blocks.splice(1);
  assert.equal((await explore.citations(papers.slice(0, 2))).links.length, 0);
});

test("管理预览不写入，进度仅替换四个专用标签，遇到过期状态整批拒绝", async () => {
  const { explore, papers, records, writes } = setup();
  const plan = await explore.preview({ papers, operation: "status", status: "已总结" });
  assert.equal(writes(), 0);
  records.get(3).tags.add("阅读进度/待复查");
  await assert.rejects(explore.commit(plan), /变动/);
  assert.equal(writes(), 0);
  await explore.commit(plan.slice(0,2));
  assert.equal(writes(), 2);
  assert.deepEqual([...records.get(1).tags], ["保留", "阅读进度/已总结"]);
  assert.equal((await explore.preview({ papers: papers.slice(0,2), operation: "status", status: "已总结" })).length, 0);
});

test("本机标签只新增，模型标签排除专用状态、重复和空值，禁止只读和跨库写入", async () => {
  const { explore, papers, records, writes, library } = setup();
  const local = await explore.preview({ papers, operation: "tags" });
  assert.ok(local[0].tags.includes("CaCl2"));
  assert.ok(local[0].tags.includes("GIS"));
  const task = { chat: async () => JSON.stringify({ tags: ["保留","A","A","","阅读进度/已总结"] }) };
  const ai = await explore.preview({ papers, operation: "tags", task, progress() {} });
  assert.deepEqual([...ai[0].tags], ["A"]);
  library.editable = false;
  await assert.rejects(explore.commit(ai), /不可编辑/);
  library.editable = true;
  await assert.rejects(explore.commit([ai[0], { ...ai[1], libraryID: 2 }]), /同库/);
  assert.equal(writes(), 0);
  await explore.commit(ai.slice(0,1));
  assert.equal(records.get(1).hasTag("A"), true);
  assert.equal(records.get(1).hasTag("保留"), true);
});

test("结构化笔记过滤不存在的模型来源，变更 PDF 或取消后不得写入", async () => {
  const { explore, papers, file, writes } = setup();
  const task = { chat: async () => JSON.stringify({ "方法": {text:"依据", id:"E2"}, "结论": {text:"不受支持", id:"E42"} }) };
  const settings = { papers: papers.slice(0,1), operation: "notes", task, progress() {} };
  const [plan] = await explore.preview(settings);
  assert.equal(plan.rows.length, 1);
  assert.equal(plan.rows[0].source.passage.text, file.blocks[0].text);
  file.stamp++;
  await assert.rejects(explore.commit([plan]), /变动/);
  await assert.rejects(explore.preview({ ...settings, signal: { aborted: true } }), /停止/);
  assert.equal(writes(), 0);
});

test("疑似重复同时考虑近似题名和摘要，不会把同系列不同内容的文章直接归并", async () => {
  const { load, papers } = setup();
  papers.forEach((p,i) => {
    p.title = "Cooling effects of street trees in metropolitan parks study " + (i+1);
    p.abstract = (i < 2 ? "Street trees and shade in urban parks." : "Rainfall patterns over coastal forests.").repeat(3);
  });
  const groups = (await load()).duplicates;
  assert.equal(groups.length, 1);
  assert.match(groups[0].reason,/高度相似/);
  assert.deepEqual(Array.from(groups[0].rows, p => p.itemID).sort(), [1,2]);
});
