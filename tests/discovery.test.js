const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const root = join(__dirname, "../content");
const query = "城市绿地在夏季能降温吗";
function paper(itemID, title, abstract = "") {
  return { itemID, key: "PRIVATE" + itemID, libraryID: 42, title, abstract, creators: "A. Sample",
    publicationTitle: "Urban Parks", date: "2025-03-01", doi: "PRIVATE-DOI", tags: "PRIVATE-TAG",
    url: "PRIVATE-URL", notes: "PRIVATE-NOTE", pdfIDs: [400 + itemID], passages: [], score: 5, level: "local" };
}
function sample(count) {
  return Array.from({ length: count }, (_, i) => paper(i + 1, "Street trees " + i, "Urban green space and cooling."));
}

const ctx = { setTimeout, PathUtils: { join }, Zotero: { DataDirectory: { dir: "/virtual" } },
  XMLHttpRequest: class AssetRequest {
    open(method, url) {
      assert.equal(method, "GET");
      assert.match(url, /^chrome:\/\/zdsfinal\/content\/vendor\/potion-zh-en\.(txt|bin)$/);
      this.path = join(root, "vendor", url.split("/").pop());
    }
    overrideMimeType() {}
    send() {
      const data = readFileSync(this.path);
      this.response = this.responseType === "arraybuffer" ?
        data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data.toString("utf8");
      this.onload();
    }
  },
  IOUtils: { async makeDirectory() {}, async read() { throw Error("missing"); }, async write() {} },
};
for (const file of ["api", "library", "library-index", "library-vectors", "library-rank", "discovery"]) {
  runInNewContext(readFileSync(join(root, file + ".js"), "utf8"), ctx);
}
function setup(count = 1) {
  const library = Object.create(ctx.DeepSeekLibrary.prototype);
  const plugin = { library, api: { getPref: () => 20, parseJSON: ctx.DeepSeekAPI.parseJSON }, registerChrome() {} };
  const engine = new ctx.DeepSeekDiscovery(plugin);
  library.index = new ctx.DeepSeekLibraryIndex(plugin);
  library.index.readFile = () => assert.fail("不应打开 PDF");
  const rows = sample(count);
  const input = { query, rows, config: { libraryID: 42 }, scope: "collection", filters: { from: "2024" } };
  const checked = [], sent = [];
  library.validPapers = async (config, scope, batch, signal, filters) => {
    assert.equal(config, input.config);
    assert.equal(scope, input.scope);
    assert.equal(filters, input.filters);
    checked.push(batch.length);
    return new Map(batch.map(r => [r.itemID, { ...r }]));
  };
  const task = respond => ({ chat: async opts => {
    sent.push(opts);
    return respond(JSON.parse(opts.user));
  } });
  return { engine, library, plugin, checked, sent, input, task };
}

test("扩展只发送课题，兼容 JSON 围栏，去重并剔除链接、异常输出和无效输入", async () => {
  const { engine, sent, task } = setup();
  const terms = await engine.expand({ query, task: task(() => "```json\n" + JSON.stringify({
    terms: ["城市绿地", "Urban green space", "URBAN GREEN SPACE", "street trees", "https://example.org", {}, "", 12],
  }) + "\n```") });
  assert.deepEqual([...terms], ["城市绿地", "Urban green space", "street trees"]);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0].user), { query });
  assert.match(sent[0].system, /^ZDS_DISCOVERY_EXPAND/);
  await assert.rejects(engine.expand({ query, task: task(() => "invalid") }), /扩展词/);
  await assert.rejects(engine.expand({ query: "？", task: task(() => "") }), /研究方向/);
  assert.equal(sent.length, 2);
});

test("题录本地初选可按扩展短语找跨语言候选，原始附件保留，不读取正文或调用模型", async () => {
  const { engine, library, sent } = setup();
  library.vectors = { async prepare() { throw Error("内置模型不可用"); } };
  const papers = [paper(1, "Soil moisture"), paper(2, "Summer cooling through street trees"),
    paper(3, "Parks", "Effects of urban green spaces and canopy cover."), paper(4, "城区", "行道树与人行道")];
  const terms = ["street trees", "urban green spaces", "行道树", ".*", "(a+)+"];
  const rows = await engine.rank({ query: "树冠遮荫能否缓解夏季高温", papers, terms });
  assert.deepEqual(Array.from(rows, r => r.itemID), [2, 3, 4, 1]);
  assert.ok(rows.slice(0, 3).every(r => r.level === "local" && r.score > 0));
  assert.equal(rows.at(-1).score, 0);
  assert.match(rows[0].reason, /标题.*street trees/);
  assert.match(rows[1].reason, /摘要.*urban green space/);
  assert.deepEqual(rows[0].pdfIDs, [402]);
  assert.equal(sent.length, 0);
  assert.equal(papers[0].score, 5);
});

test("真实内置向量可找出没有字面重合的跨语言条目，低相似条目不计匹配", async () => {
  const { engine, library } = setup();
  library.vectors = new ctx.DeepSeekLibraryVectors(library.index);
  const papers = [paper(1, "Rapid climate change and increasing global temperatures."), paper(2, "Driving in tunnels")];
  const rows = await engine.rank({ query: "气候变暖", papers });
  assert.equal(rows[0].itemID, 1);
  assert.ok(rows[0].score > 0);
  assert.match(rows[0].reason, /语义/);
  assert.equal(rows[1].score, 0);
});

test("明确的化学式不能被相似向量或扩展词绕过", async () => {
  const { engine, library } = setup();
  library.vectors = { async prepare() { return { score: async () => ({ meta: 0.96, threshold: 0.38 }) }; } };
  const papers = [paper(1, "CO₂ uptake"), paper(2, "CO23 uptake"), paper(3, "CO 2 uptake")];
  const rows = await engine.rank({ query: "CO₂", papers, terms: ["uptake"] });
  assert.deepEqual(Array.from(rows.filter(r => r.score > 0), r => r.itemID), [1, 3]);
});

test("精筛预览与实际发送的批数、篇数、缺摘要和截断一致，仅发送白名单字段", async () => {
  const { engine, input, checked, sent, task } = setup(17);
  input.rows[0].abstract = "";
  input.rows[1].abstract = "树".repeat(1200) + "PRIVATE-TAIL";
  const estimate = engine.preview(input);
  assert.equal(estimate.requests, 3);
  assert.equal(estimate.missing, 1);
  assert.equal(estimate.truncated, 1);
  assert.ok(estimate.inputTokens > 1200);
  assert.equal(sent.length, 0);
  const progress = [];
  const output = await engine.screen({ ...input, onProgress: (...p) => progress.push(p), task: task(({ papers }) =>
    JSON.stringify({ results: papers.reverse().map(({ id }) => ({ id, level: "possible", reason: "涉及城市绿地 " + id })) })) });
  assert.equal(sent.length, 3);
  assert.deepEqual(checked, [8, 8, 1]);
  assert.deepEqual(progress, [[8, 17], [16, 17], [17, 17]]);
  assert.ok(sent.every(s => s.system.startsWith("ZDS_DISCOVERY_SCREEN") && s.jsonMode && !s.user.includes("PRIVATE")));
  const papers = sent.flatMap(s => JSON.parse(s.user).papers);
  assert.deepEqual(papers[0], { id: 1, title: "Street trees 0", authors: "A. Sample", year: "2025",
    journal: "Urban Parks", abstract: "" });
  assert.equal(papers[1].abstract.length, 1200);
  assert.equal(papers.at(-1).id, 17);
  assert.ok(output.every((r, i) => r.itemID === i + 1 && r.reason.endsWith(" " + (i + 1))));
  assert.ok(input.rows.every(r => r.level === "local"));
});

test("模型只能判断本批临时编号，缺摘要、重复、漏填和非法判断都保留待核对", async () => {
  const { engine, input, task } = setup(9);
  input.rows[2].abstract = " ";
  const answer = (id, level = "core", reason = "与城市绿地直接相关") => ({ id, level, reason });
  const output = await engine.screen({ ...input, task: task(({ papers }) => JSON.stringify({ results: papers.length === 1 ?
    [answer(1), answer(9, "possible")] :
    [answer(1), answer(2), answer(2, "exclude"), answer(3, "exclude"), answer(4, "unknown"),
      answer(5, "core", "\n"), answer(7, "exclude"), answer(8, "review"), answer(9), answer(999), answer("6")] })) });
  assert.deepEqual(Array.from(output, r => r.level),
    ["core", "review", "review", "review", "review", "review", "exclude", "review", "possible"]);
  assert.match(output[1].reason, /重复/);
  assert.match(output[2].reason, /缺少摘要/);
  assert.match(output[5].reason, /未判断/);
});

test("网络异常不重复计费，不丢失已完成结果，不泄漏异常中的敏感字段", async () => {
  const { engine, input, sent, task } = setup(20);
  const output = await engine.screen({ ...input, task: task(({ papers }) => {
    if (papers[0].id > 8) throw Error("private-example");
    return JSON.stringify({ results: papers.map(({ id }) => ({ id, level: "core", reason: "讨论城市绿地的影响" })) });
  }) });
  assert.equal(sent.length, 2);
  assert.equal(output.length, 20);
  assert.ok(output.slice(0, 8).every(r => r.level === "core"));
  assert.ok(output.slice(8).every(r => r.level === "review" && !r.reason.includes("private-example")));
  assert.match(output.at(-1).reason, /尚未发送/);
});

test("非 JSON、截断或缺字段的模型回答保留所有条目待核对，不丢弃前后批次", async () => {
  const { engine, input, task } = setup(17);
  for (const broken of ["模型无法判断", "{", '{"unexpected":true}', '{"results":null}', ""]) {
    const output = await engine.screen({ ...input, task: task(({ papers }) => papers[0].id === 9 ? broken :
      JSON.stringify({ results: papers.map(({ id }) => ({ id, level: "core", reason: "直接研究城市绿地" })) })) });
    assert.equal(output.length, 17);
    assert.ok(output.slice(8, 16).every(r => r.level === "review" && /格式异常/.test(r.reason)));
    assert.equal(output[0].level, "core");
    assert.equal(output.at(-1).level, "core");
  }
});

test("每批重新核对范围与字段，不发送变更、重复或跨库条目", async () => {
  const { engine, input, library, sent, task } = setup(9);
  const run = opts => engine.screen({ ...input, task: task(() => "{}"), ...opts });
  await assert.rejects(run({ rows: [input.rows[0], input.rows[0]] }), /重复/);
  await assert.rejects(run({ rows: [{ ...input.rows[0], libraryID: 13 }] }), /跨文库/);
  assert.equal(sent.length, 0);
  const valid = library.validPapers;
  library.validPapers = async (...args) => {
    const docs = await valid(...args);
    if (docs.has(9)) docs.get(9).abstract = "changed";
    return docs;
  };
  await assert.rejects(run(), /题录或摘要已变化/);
  assert.equal(sent.length, 1);
});

test("中途停止后不会继续下一批，已停止时不发请求", async () => {
  const { engine, input, sent, task } = setup(9);
  const controller = new AbortController();
  const options = { ...input, signal: controller.signal, task: task(() => {
    controller.abort();
    return "{}";
  }) };
  await assert.rejects(engine.screen(options), { name: "AbortError" });
  await assert.rejects(engine.rank({ ...options, papers: input.rows }), { name: "AbortError" });
  await assert.rejects(engine.expand(options), { name: "AbortError" });
  assert.equal(sent.length, 1);
});

test("项目标题补充中英文线索，限制项目加分，通用词、跨库条目和重复标题不能制造命中", async () => {
  const { engine, library, sent } = setup();
  library.vectors = { async prepare() { return null; } };
  const papers = [paper(1, "Analysis of examples and methods"), paper(2, "街区的行道树研究"),
    paper(3, "Street trees and shade"), paper(4, "A study of lichens"), paper(5, "环境监测"),
    paper(6, "Methods in limnology"), paper(7, "城市降温分析")];
  const seeds = [paper(20, "行道树的环境效益研究"), paper(21, "Street trees and canopy cover"),
    paper(22, "Street trees in public gardens"), paper(23, "A study of lichens"), paper(24, "A study of lichens"),
    { ...paper(25, "An introduction to limnology"), libraryID: 13 }];
  const initial = await engine.rank({ query: "环境监测", papers });
  const ranked = await engine.rank({ query: "环境监测", papers, seeds });
  assert.deepEqual(Array.from(initial.filter(r => r.score > 0), r => r.itemID), [5]);
  assert.deepEqual(Array.from(ranked.filter(r => r.score > 0), r => r.itemID), [5, 3, 2]);
  assert.match(ranked[1].reason, /与项目文献同词「street trees」/);
  assert.match(ranked[2].reason, /与项目文献同词「行道树」/);
  assert.ok(ranked[1].score <= 3 && ranked[2].score < ranked[1].score);
  assert.equal(sent.length, 0);
});

test("项目标题命中也需通过课题的明确化学式，项目内容不会混入任何模型请求", async () => {
  const { engine, input, sent, task } = setup();
  const seeds = [paper(20, "Street trees in PRIVATE-SEED-GARDENS", "PRIVATE-SEED-TEXT")];
  const papers = [paper(1, "CO23 and street trees"), paper(2, "Street trees and CO₂")];
  const rows = await engine.rank({ query: "CO2", papers, seeds });
  assert.match(rows[0].reason, /与项目文献同词/);
  assert.equal(rows[1].score, 0);
  assert.doesNotMatch(rows[1].reason, /与项目文献同词/);
  await engine.expand({ query: "CO2", seeds, task: task(() => '{"terms":["CO2"]}') });
  await engine.screen({ ...input, query: "CO2", rows, seeds, task: task(() => '{"results":[]}') });
  for (const call of sent) assert.doesNotMatch(call.user, /PRIVATE|与项目文献同词|score|seeds/);
});

test("大多数候选都含有的孤立词不作项目推荐，重复的稀有术语可以命中摘要", async () => {
  const { engine } = setup();
  const seeds = [paper(20, "Evapotranspiration in landscapes"), paper(21, "Evapotranspiration and shade")];
  const papers = Array.from({ length: 8 }, (_, i) => paper(i + 1, "Landscapes " + i, i ? "" : "Evapotranspiration"));
  const ranked = await engine.rank({ query: "环境监测", papers, seeds });
  assert.equal(ranked.filter(r => r.score > 0).length, 1);
  assert.match(ranked[0].reason, /evapotranspiration/);
});

const view = {};
runInNewContext(readFileSync(join(root, "windows/discovery.js"), "utf8"), view);
const { selectGroup, groupState } = view.ZDSDiscovery;

test("跨页全选限于当前分组，取消时保留其他组的勾选", () => {
  const rows = sample(125), matches = rows.slice(0, 49);
  const selected = new Set([rows[100].itemID]);
  selectGroup(selected, matches, true);
  assert.equal(selected.size, 50);
  assert.ok(matches.every(row => selected.has(row.itemID)));
  assert.equal(groupState(selected, matches).checked, true);
  assert.equal(groupState(selected, rows).indeterminate, true);
  selectGroup(selected, matches, false);
  assert.deepEqual([...selected], [rows[100].itemID]);
  assert.deepEqual({ ...groupState(selected, matches) }, { checked: false, indeterminate: false });
});

test("手动取消一篇后显示半选，重新全选补齐，空分组不会显示已全选", () => {
  const rows = sample(93), selected = new Set();
  selectGroup(selected, rows, true);
  selected.delete(rows.at(-1).itemID);
  assert.deepEqual({ ...groupState(selected, rows) }, { checked: false, indeterminate: true });
  selectGroup(selected, rows, true);
  assert.equal(selected.size, rows.length);
  assert.deepEqual({ ...groupState(selected, rows) }, { checked: true, indeterminate: false });
  assert.deepEqual({ ...groupState(selected, []) }, { checked: false, indeterminate: false });
  selectGroup(selected, rows, false);
  assert.equal(selected.size, 0);
});
