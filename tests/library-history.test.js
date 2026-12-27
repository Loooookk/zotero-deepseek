const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { basename, dirname, join } = require("node:path");
const { runInNewContext } = require("node:vm");

const code = readFileSync(join(__dirname, "../content/library-history.js"), "utf8");
const config = {
  libraryID: 1, collectionID: 3, collectionKey: "COLLECTION",
  selection: [{ id: 4, key: "FIRST" }, { id: 5, key: "SECOND" }],
};

function setup() {
  const files = new Map(), dirs = new Set();
  const IOUtils = {
    exists: async path => files.has(path) || dirs.has(path),
    readJSON: async path => JSON.parse(files.get(path)),
    makeDirectory: async path => dirs.add(path),
    getChildren: async path => Array.from(files.keys()).filter(f => dirname(f) === path),
    remove: async path => files.delete(path),
    writeJSON: async (path, value, options) => {
      assert.equal(options.tmpPath, path + ".tmp");
      assert.ok(dirs.has(dirname(path)));
      files.set(path, JSON.stringify(value));
    },
  };
  const sandbox = {
    PathUtils: { join, filename: basename }, IOUtils,
    Zotero: { DataDirectory: { dir: "/virtual" }, getMainWindow: () => ({ crypto: { randomUUID } }) },
  };
  runInNewContext(code, sandbox);
  const create = () => new sandbox.DeepSeekLibraryHistory();
  return { storage: create(), files, IOUtils, create };
}

function turn(question = "城市的绿地面积？", answer = "文献表明 [D2S1] [D3]") {
  return { question, response: {
    answer, modelLabel: "示例模型", cited: [2, 3], citations: ["D2S1", "D3"],
    usage: { requests: 1, input: 7, output: 3, cached: 0, total: 10, estimates: 0,
      unpriced: 0, interrupted: 0, costs: { CNY: 0.02 } },
    result: {
      focused: true, matched: 2, searchQuery: "绿地面积\n" + question, mode: "hybrid",
      stats: { done: 2, total: 2, full: 1, metadata: 1, vectorReused: 1, vectorUpdated: 2 },
      hits: [
        { itemID: 7, number: 2, libraryID: 1, key: "PAPER", title: "论文一", creators: "作者一",
          date: "2026", doi: "10/demo", sourceLabel: "PDF 原文 · 1 段", match: "semantic",
          passages: [{ sourceID: 8, key: "1-ATTACH", stamp: 100, name: "附件.pdf",
            id: "P3.2", marker: "D2S1", text: "原文证据", page: 3 }] },
        { itemID: 9, number: 3, libraryID: 1, key: "OTHER", title: "论文二", abstract: "摘要",
          sourceLabel: "仅摘要与题录", match: "keyword", passages: [] },
      ],
    },
  } };
}

test("保存时快照，重启恢复来源、文献标记、用量和追问字段，排除模型密钥与整篇缓存", async () => {
  const { storage, create, files } = setup();
  const first = turn();
  first.response.profile = { apiKey: "DO_NOT_SAVE" };
  first.response.result.hits[0].passages[0].blocks = [{ text: "DO_NOT_SAVE" }];
  first.response.result.hits[0].files = ["DO_NOT_SAVE"];
  first.response.result.hits[1].abstract = "文".repeat(1200) + "DO_NOT_SAVE";
  first.response.usage.costs.secret = "DO_NOT_SAVE";
  first.response.result.stats.secret = "DO_NOT_SAVE";
  const save = storage.save(config, "library", { turns: [first] });
  first.response.result.hits[0].passages[0].text = "已替换";
  const info = await save;
  assert.equal(info.count, 1);
  assert.equal(info.title, first.question);
  assert.doesNotMatch([...files.values()][0], /DO_NOT_SAVE/);
  const restarted = create();
  const list = await restarted.list(config, "library");
  assert.deepEqual({ ...list[0] }, { ...info });
  const restored = await restarted.load(config, "library", info.id);
  const { result, usage, citations } = restored.turns[0].response;
  assert.equal(result.mode, "hybrid");
  assert.equal(result.searchQuery, first.response.result.searchQuery);
  assert.deepEqual({ ...result.stats }, turn().response.result.stats);
  assert.deepEqual({ ...result.hits[0].passages[0] }, turn().response.result.hits[0].passages[0]);
  assert.equal(result.hits[0].match, "semantic");
  assert.deepEqual([...citations], ["D2S1", "D3"]);
  assert.deepEqual(JSON.parse(JSON.stringify(usage)), turn().response.usage);
  assert.deepEqual([...restored.turns[0].response.sourceID], [7, 9]);
});

test("全库、群组、分类、当前文献、多选相互隔离，范围不依赖临时行号和选择顺序", async () => {
  const { storage } = setup();
  const group = { ...config, libraryID: 2 };
  const reordered = { ...config, selection: [{ id: 50, key: "SECOND" }, { id: 40, key: "FIRST" }] };
  const narrowed = { ...config, selection: [config.selection[0]] };
  const { id } = await storage.save(config, "selection", { turns: [turn()] });
  assert.equal((await storage.list(reordered, "selection"))[0].id, id);
  assert.equal(await storage.load(group, "selection", id), null);
  assert.equal(await storage.remove(group, "selection", id), false);
  assert.equal((await storage.list(narrowed, "selection")).length, 0);
  for (const scope of ["current", "collection", "library"]) {
    assert.equal((await storage.list(narrowed, scope)).length, 0);
  }
  assert.equal(storage.key(config, "library"), storage.key(narrowed, "library"));
  assert.equal(storage.key(config, "collection"), storage.key({ ...config, collectionID: 8 }, "collection"));
  assert.notEqual(storage.key(config, "collection"), storage.key({ ...config, collectionKey: "OTHER" }, "collection"));
  await assert.rejects(storage.load(config, "library", "../other"));
  await assert.rejects(storage.list(config, "unknown"));
  await assert.rejects(storage.save(group, "library", { turns: [turn()] }));
});

test("多会话最近优先，追问追加，重试只替换末轮，旧版本不能覆盖，单条删除不回生", async () => {
  const { storage, create } = setup();
  const scope = "collection";
  const a = await storage.save(config, scope, { turns: [turn()] });
  const b = await storage.save(config, scope, { turns: [turn("另一段会话")] });
  const follow = turn("文献 2 呢？");
  const c = await storage.save(config, scope, { ...a, turns: [turn(), follow] });
  assert.equal(c.count, 2);
  assert.deepEqual(Array.from(await storage.list(config, scope), h => h.id), [a.id, b.id]);
  const retry = await storage.save(config, scope, { ...c, turns: [turn(), turn(follow.question, "新回答")] });
  assert.equal(retry.id, a.id);
  await assert.rejects(storage.save(config, scope, { ...c, turns: [turn(), follow] }), /更新/);
  await assert.rejects(storage.save(config, scope, { id: a.id, turns: [turn()] }), /更新/);
  assert.equal((await create().load(config, scope, a.id)).turns[1].response.answer, "新回答");
  await storage.remove(config, scope, a.id);
  await assert.rejects(storage.save(config, scope, { id: a.id, turns: [turn()] }), /删除/);
  assert.equal((await create().list(config, scope)).length, 1);
  assert.equal(await storage.load(config, scope, a.id), null);
});

test("损坏记录被隔离，不被覆盖或删除，不影响其他会话和范围", async () => {
  const { storage, create, files } = setup();
  const a = await storage.save(config, "library", { turns: [turn()] });
  const b = await storage.save(config, "library", { turns: [turn()] });
  const [path] = files.keys();
  const value = JSON.parse(files.get(path));
  value.turns[0].response.result.hits[0].passages[0].page = 20;
  for (const invalid of ["{", JSON.stringify(value), [...files.values()][1]]) {
    files.set(path, invalid);
    const list = await create().list(config, "library");
    assert.equal(list.skipped, 1);
    assert.equal(list[0].id, b.id);
    await assert.rejects(storage.load(config, "library", a.id), /保留/);
    await assert.rejects(storage.save(config, "library", { id: a.id, turns: [turn()] }), /保留/);
    await assert.rejects(storage.remove(config, "library", a.id), /保留/);
    assert.equal(files.get(path), invalid);
  }
});

test("写入错误不破坏原会话，队列可以继续，未完成回答不写入，删除晚于在途写入", async () => {
  const { storage, IOUtils, files } = setup();
  const a = await storage.save(config, "library", { turns: [turn()] });
  const write = IOUtils.writeJSON;
  IOUtils.writeJSON = () => { throw new Error("disk full"); };
  const save = () => storage.save(config, "library", { ...a, turns: [turn(), turn("追问")] });
  await assert.rejects(save(), /保存/);
  assert.equal((await storage.load(config, "library", a.id)).count, 1);
  IOUtils.writeJSON = write;
  const pending = turn();
  pending.response.partial = true;
  await assert.rejects(storage.save(config, "library", { turns: [pending] }));
  const update = save();
  const remove = storage.remove(config, "library", a.id);
  await storage.pending;
  assert.equal((await update).count, 2);
  assert.equal(await remove, true);
  assert.equal(files.size, 0);
});

test("重启后可沿用旧编号追问，并从回答中定位当轮的原始 PDF 附件和段落", async () => {
  const { storage, create } = setup();
  const { id } = await storage.save(config, "library", { turns: [turn()] });
  const { turns } = await create().load(config, "library", id);
  const sandbox = {};
  runInNewContext(readFileSync(join(__dirname, "../content/library.js"), "utf8"), sandbox);
  const library = sandbox.DeepSeekLibrary.prototype;
  const { question, response } = turns[0];
  const history = [
    { role: "user", content: question, searchQuery: response.result.searchQuery },
    { role: "assistant", sources: response.result.hits },
  ];
  const follow = library.retrieval("文献 2 的实验条件呢？", history);
  assert.equal(follow.focus[0].itemID, 7);
  assert.match(follow.query, /绿地面积/);
  const ref = library.references(response.result).get("D2S1");
  assert.equal(ref.passage.sourceID, 8);
  assert.equal(ref.passage.id, "P3.2");
  assert.match(library.format(response), /文献 2 · 第 3 页/);
});

test("置顶、改名和全文搜索跨启动保留，可续写带第五十篇引用的问答", async () => {
  const { storage, create } = setup();
  const t = turn("Hidden query", "GIS 模拟结果 [D50]");
  const { response } = t;
  response.result.hits = [{ ...response.result.hits[1], number: 50 }];
  response.cited = [50];
  response.citations = ["D50"];
  response.result.enhanced = "rerank";
  const saved = await storage.save(config, "library", { turns: [t], pinned: true, customTitle: "追踪" });
  const next = create();
  for (const term of ["hidden", "gis", "追踪"]) {
    const entries = await next.list(config, "library", term);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].pinned, true);
    assert.equal(entries[0].title, "追踪");
  }
  assert.equal((await next.list(config, "library", "unknown")).length, 0);
  const session = await next.load(config, "library", saved.id);
  assert.equal(session.turns[0].response.result.enhanced, "rerank");
  const last = await next.save(config, "library", { id: saved.id, updatedAt: saved.updatedAt, turns: [t, turn()] });
  assert.equal(last.title, "追踪");
  assert.equal(last.pinned, true);
  assert.equal(last.count, 2);
});

test("追问可恢复补检的第十二段及增强检索门槛、命中与缓存计数", async () => {
  const { storage, create } = setup();
  const item = turn(), result = item.response.result;
  Object.assign(result, { eligible: 21, enhanced: "embeddings", threshold: -0.1, cacheUpdated: 1, cacheReused: 20 });
  const source = result.hits[0];
  source.relevance = -0.08;
  source.passages = Array.from({ length: 12 }, (_, i) => ({ ...source.passages[0],
    page: i + 1, id: "P" + (i + 1) + ".1", marker: "D2S" + (i + 1) }));
  item.response.citations.push("D2S12");
  const info = await storage.save(config, "library", { turns: [item] });
  const restored = (await create().load(config, "library", info.id)).turns[0].response.result;
  assert.equal(restored.hits[0].passages[11].marker, "D2S12");
  for (const field of ["eligible", "matched", "enhanced", "threshold", "cacheUpdated", "cacheReused"]) {
    assert.equal(restored[field], result[field]);
  }
  assert.equal(restored.hits[0].relevance, source.relevance);
  source.passages.push({ ...source.passages[0], marker: "D2S13" });
  await assert.rejects(async () => storage.save(config, "library", { turns: [item] }));
});

test("同一批论文分属两个科研项目，恢复、覆盖和删除都检查项目归属", async () => {
  const { storage, create } = setup();
  const a = { ...config, projectID: randomUUID() }, b = { ...config, projectID: randomUUID() };
  const scope = "selection";
  const first = await storage.save(a, scope, { turns: [turn("项目一")] });
  const second = await storage.save(b, scope, { turns: [turn("项目二")] });
  const loaded = create();
  assert.notEqual(loaded.sessionKey(a, scope), loaded.sessionKey(b, scope));
  assert.deepEqual(Array.from(await loaded.list(a, scope), e => e.id), [first.id]);
  assert.deepEqual(Array.from(await loaded.list(b, scope), e => e.id), [second.id]);
  await assert.rejects(loaded.load(a, scope, second.id), /当前项目/);
  await assert.rejects(loaded.remove(b, scope, first.id), /当前项目/);
  await assert.rejects(loaded.save(b, scope, { ...first, turns: [turn("项目一")] }), /更新/);
  assert.equal((await loaded.load(config, scope, first.id)).projectID, a.projectID);
  assert.equal((await loaded.list(config, scope)).length, 2);
});

test("分支和历史保留点名追问前的勾选集合，实际证据与收藏快照互不影响", async () => {
  const { storage, create } = setup();
  const item = turn("文献 3 怎么说？", "回答 [D3]");
  const { result } = item.response;
  result.manual = true;
  result.checked = result.hits;
  result.hits = [result.checked[1]];
  item.response.cited = [3];
  item.response.citations = ["D3"];
  const { id } = await storage.save(config, "library", { turns: [item] });
  const copy = storage.copy([item], 1)[0].response;
  result.checked[0].passages[0].text = "后来的修改";
  assert.equal(copy.result.checked[0].passages[0].text, "原文证据");
  const stored = (await create().load(config, "library", id)).turns[0].response;
  assert.equal(stored.result.manual, true);
  assert.deepEqual(Array.from(stored.result.checked, h => h.number), [2, 3]);
  assert.deepEqual(Array.from(stored.result.hits, h => h.number), [3]);
  assert.deepEqual([...stored.sourceID], [9]);
  result.checked = [result.checked[0]];
  assert.throws(() => storage.copy([item], 1), /格式异常/);
});

test("大批候选中只问高位文献，历史与分支仍能恢复原编号和完整勾选集合", async () => {
  const { storage, create } = setup();
  const item = turn("文献 4569 的数据？", "回答 [D4569S1]");
  const { result } = item.response;
  result.manual = true;
  const paper = { ...result.hits[0], number: 4569,
    passages: [{ ...result.hits[0].passages[0], marker: "D4569S1" }] };
  result.checked = [...Array.from({ length: 135 }, (_, i) =>
    ({ ...result.hits[1], number: i + 1, key: "SRC" + i, itemID: 100 + i })), paper];
  result.hits = [paper];
  item.response.cited = [4569];
  item.response.citations = ["D4569S1"];
  const { id } = await storage.save(config, "library", { turns: [item] });
  const restored = (await create().load(config, "library", id)).turns[0].response;
  assert.equal(restored.result.checked.length, 136);
  assert.equal(restored.result.hits[0].number, 4569);
  assert.equal(restored.result.hits[0].passages[0].marker, "D4569S1");
  assert.deepEqual([...restored.citations], ["D4569S1"]);
});
