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
    hasPDF: "yes", hasAbstract: "no", readingStatus: "none" };
  const labels = env.ZDSWorkspace.filters(filters).join(" ");
  assert.match(labels, /绿地.*遮阴，降温.*综述.*预印本.*有 PDF 附件.*无摘要.*未标记阅读状态/);
  const engine = new env.DeepSeekResearch({ library });
  const plan = { mode: "matrix", fields: ["方法"], task: {}, question: "绿地",
    filters: { ...filters, extra: "ignore" }, hits: [{ number: 1, libraryID: 1, itemID: 1, passages: [] }] };
  const record = engine.snapshot({ plan, rows: [], sections: [], state: "partial" });
  assert.deepEqual({ ...engine.restore(record, 1).plan.filters }, filters);
});
