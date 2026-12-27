const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const env = {};
for (const name of ["library", "library-rank", "research", "windows/workspace"]) {
  runInNewContext(readFileSync(join(__dirname, "../content", name + ".js"), "utf8"), env);
}
const library = Object.create(env.DeepSeekLibrary.prototype);

test("标题和摘要组合匹配，保留短语，排除任一词，标签不作为标题关键词", () => {
  const doc = { title: "城市绿地", abstract: "夏季降温与 urban   parks", date: "2023" };
  const other = [
    { ...doc, title: "城市绿地综述" }, { ...doc, abstract: "夏季降温与 urban national parks" },
    { ...doc, abstract: "", tags: "urban parks、降温" }, { ...doc, date: "2021" },
    { ...doc, title: "城市绿地 Review" }, { ...doc, title: "降温" },
  ];
  assert.deepEqual(library.filter([doc, ...other], {
    keywordsAll: "城市绿地，降温", keywordsAny: "ＵＲＢＡＮ parks;行道树", keywordsNot: "review、综述", from: "2022",
  }), [doc]);
  assert.deepEqual(library.filter([doc, {}], { keywordsNot: "公园；绿地" }), [{}]);
  assert.throws(() => library.filter([], { keywordsAll: "，、" }), /关键词/);
});

test("化学式支持上下标、数字与空格，区分不同化学计量，其他关键词按字面匹配", () => {
  const good = ["CO₂", "co2", "城市 CO_{2} 排放", "C O 2", "CO<sub>2</sub>"].map(title => ({ title }));
  const bad = ["CO23", "XCO2", "CO2x", "CO"].map(title => ({ title }));
  assert.deepEqual(library.filter([...good, ...bad], { keywordsAll: "CO₂" }), good);
  assert.deepEqual(library.filter([{ title: "C++" }, { title: "C" }], { keywordsAny: "C++" }), [{ title: "C++" }]);
});

test("类型、附件、摘要、阅读进度联合筛选，区分未读和未标记", () => {
  const doc = { itemType: "journalArticle", pdfIDs: [11], abstract: "数据", tags: "绿化、阅读进度/未读" };
  const others = [{ itemType: "preprint" }, { pdfIDs: [] }, { abstract: " " },
    { tags: "阅读进度/精读" }, { tags: "未读" }].map(p => ({ ...doc, ...p }));
  assert.deepEqual(library.filter([doc, ...others], {
    itemType: "journalArticle", hasPDF: "yes", hasAbstract: "yes", readingStatus: "未读",
  }), [doc]);
  assert.deepEqual(library.filter(others, { readingStatus: "none" }), [others.at(-1)]);
  assert.deepEqual(library.filter([...others, {}], { hasPDF: "no", hasAbstract: "no" }), [{}]);
  assert.throws(() => library.filter([], { hasPDF: "unknown" }), /附件/);
});

test("筛选后全部先过滤再检索，提交前重检摘要与附件，变化后阻止发送", async () => {
  const lib = Object.create(library);
  const first = { itemID: 1, libraryID: 1, key: "A", title: "城市", abstract: "绿地", pdfIDs: [11] };
  lib.papers = async () => [first, { ...first, itemID: 2, key: "B", title: "城市综述" }];
  lib.index = { async scan(papers, { onDocument }) {
    assert.deepEqual(papers, [first]);
    papers.forEach(p => onDocument({ ...p, files: [] }));
    return { total: papers.length };
  } };
  lib.requireItem = hit => hit;
  const filters = { keywordsAll: "绿地", keywordsNot: "综述", hasPDF: "yes" };
  const { hits } = await lib.scan({ scope: "library", filters, limit: 0, allFiltered: true });
  assert.equal(hits.length, 1);
  const check = () => lib.validate({}, "library", hits, undefined, filters);
  await check();
  first.abstract = "";
  await assert.rejects(check(), /筛选条件/);
  first.abstract = "绿地";
  first.pdfIDs = [];
  await assert.rejects(check(), /筛选条件/);
});

test("范围说明与研究任务快照保留新筛选条件，排除未知字段", () => {
  const filters = { keywordsAll: "绿地", keywordsAny: "遮阴，降温", keywordsNot: "综述", itemType: "preprint",
    hasPDF: "yes", hasAbstract: "no", readingStatus: "none", added: "custom", addedFrom: "2025-03-02" };
  const labels = env.ZDSWorkspace.filters(filters).join(" ");
  assert.match(labels, /绿地.*遮阴，降温.*综述.*预印本.*有 PDF 附件.*无摘要.*未标记阅读状态/);
  const engine = new env.DeepSeekResearch({ library });
  const plan = { mode: "matrix", fields: ["方法"], task: {}, question: "绿地",
    filters: { ...filters, extra: "ignore" }, hits: [{ number: 1, libraryID: 1, itemID: 1, passages: [] }] };
  const record = engine.snapshot({ plan, rows: [], sections: [], state: "partial" });
  assert.deepEqual({ ...engine.restore(record, 1).plan.filters }, filters);
});

// 用 UTC 格式模拟 Zotero 保存的时间，同时让测试适用于主机的时区和夏令时。
const sqlTime = date => date.toISOString().slice(0, 19).replace("T", " ");
test("导入日期使用本机自然日，含首尾，独立于出版年和条目修改时间", () => {
  const docs = [
    new Date(2024, 2, 9, 23, 59, 59), new Date(2024, 2, 10), new Date(2024, 2, 10, 23, 59, 59),
    new Date(2024, 2, 11),
  ].map((date, index) => ({ dateAdded: sqlTime(date), date: String(2010 + index) }));
  docs.push({ dateModified: docs[1].dateAdded }, { dateAdded: "2024-02-31 11:00:00" });
  const options = { added: "custom", addedFrom: "2024-03-10", addedTo: "2024-03-10" };
  assert.deepEqual(library.filter(docs, options), docs.slice(1, 3));
  assert.deepEqual(library.filter(docs, { ...options, from: "2012" }), [docs[2]]);
  assert.deepEqual(library.filter(docs, { ...options, addedTo: "" }), docs.slice(1, 4));
  assert.deepEqual(library.filter(docs, { ...options, addedFrom: "" }), docs.slice(0, 3));
  assert.deepEqual(library.filter(docs, {}), docs);
  for (const overrides of [{ addedFrom: "", addedTo: "" }, { addedTo: "2024-03-09" }, { addedFrom: "2023-02-29" }]) {
    assert.throws(() => library.filter(docs, { ...options, ...overrides }), /导入/);
  }
  assert.match(env.ZDSWorkspace.filters(options).join(" "), /导入日期 2024-03-10 至 2024-03-10/);
});

test("今天、近七天和近三十天都包括当天，不含明天", () => {
  const fixed = new Date(2024, 2, 11, 13).getTime();
  const clock = { Date: class extends Date {
    constructor(...args) { super(...(args.length ? args : [fixed])); }
  } };
  runInNewContext(readFileSync(join(__dirname, "../content/library.js"), "utf8"), clock);
  const lib = Object.create(clock.DeepSeekLibrary.prototype);
  const docs = Array.from({ length: 32 }, (_, i) => ({ dateAdded: sqlTime(new Date(2024, 2, 12 - i)) }));
  for (const [added, n] of [["today", 1], ["7", 7], ["30", 30]]) {
    assert.deepEqual(lib.filter(docs, { added }), docs.slice(1, n + 1));
  }
});

test("其他条件先过滤，最近 N 篇按导入时间与条目 ID 倒序，不改变输入", () => {
  const docs = [1, 3, 2, 4, 5].map(itemID => ({ itemID, dateAdded: "2024-07-30 16:00:01", title: "降温" }));
  docs[0].dateAdded = "2024-07-30T16:00:02Z";
  docs[3].title = "空气质量";
  docs[4].dateAdded = "";
  const filters = { added: "last", addedCount: "2", keywordsAll: "降温" };
  assert.deepEqual(library.filter(docs, filters).map(p => p.itemID), [1, 3]);
  assert.deepEqual(library.filter(docs, { ...filters, addedCount: "80" }).map(p => p.itemID), [1, 3, 2]);
  assert.deepEqual(docs.map(p => p.itemID), [1, 3, 2, 4, 5]);
  assert.match(env.ZDSWorkspace.filters(filters).join(" "), /最近导入 2 篇/);
  for (const addedCount of ["", 0, "-1", "3.2", "1e3", "9007199254740992"]) {
    assert.throws(() => library.filter([], { added: "last", addedCount }), /正整数/);
  }
});

test("最近 N 篇校验整个文库，新增条目挤出已选旧文献后阻止发送，仅提取入选题录", async () => {
  const lib = Object.create(library);
  const item = id => ({ id, libraryID: 1, key: "P" + id, dateAdded: "2024-07-30 12:30:00",
    isRegularItem: () => true, isPDFAttachment: () => false, getAttachments: () => [] });
  const docs = [item(1), item(2), item(3)];
  const read = [];
  lib.items = async (_, scope, signal, subset) => {
    assert.equal(subset, undefined);
    return docs;
  };
  lib.plugin = { extract: { paperItem: row => row, buildItemPayload: async row => {
    read.push(row.id);
    return { meta: { title: row.id === 4 ? "空气质量" : "降温" } };
  } } };
  lib.requireItem = hit => hit;
  const hit = { itemID: 2, key: "P2", libraryID: 1, passages: [] };
  const check = extra => lib.validate({ libraryID: 1 }, "library", [hit], undefined,
    { added: "last", addedCount: 2, ...extra });
  await check();
  assert.deepEqual(read, [3, 2]);
  docs.push(item(4));
  await assert.rejects(check(), /筛选条件/);
  await check({ keywordsAll: "降温" });
});
