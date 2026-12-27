const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { basename, dirname, join } = require("node:path");
const { runInNewContext } = require("node:vm");

const code = readFileSync(join(__dirname, "../content/archive.js"), "utf8");

function fixture() {
  const files = new Map(), dirs = new Set();
  const IOUtils = {
    exists: async path => files.has(path) || dirs.has(path),
    readJSON: async path => JSON.parse(files.get(path)),
    getChildren: async path => [...files.keys()].filter(f => dirname(f) === path),
    makeDirectory: async path => dirs.add(path),
    remove: async path => files.delete(path),
    writeJSON: async (path, data, options) => {
      assert.ok(dirs.has(dirname(path)));
      assert.equal(options.tmpPath, path + ".tmp");
      files.set(path, JSON.stringify(data));
    },
  };
  const env = {
    IOUtils, PathUtils: { join, filename: basename },
    Zotero: { DataDirectory: { dir: "/virtual" }, getMainWindow: () => ({ crypto: { randomUUID } }) },
    Date: { now: () => 1000 }, // 同一毫秒内也必须能区分新旧版本。
  };
  runInNewContext(code, env);
  const restart = () => new env.DeepSeekArchive();
  return { archive: restart(), restart, files, IOUtils };
}

function entry(title, old = {}) {
  return { ...old, title, status: "已完成", data: { rows: [{ text: title }] } };
}

test("保存立即截取本机快照，重启后按时间倒序列出摘要，返回值不污染缓存", async () => {
  const { archive, restart } = fixture();
  const work = entry("原始证据");
  const first = archive.save("research", 1, work);
  work.data.rows[0].text = "调用后修改";
  const a = await first;
  const b = await archive.save("research", 1, entry("后续证据"));
  assert.ok(b.updatedAt > a.updatedAt);
  const next = restart();
  const list = await next.list("research", 1);
  assert.deepEqual(Array.from(list, row => row.id), [b.id, a.id]);
  assert.ok(list.every(row => !("data" in row)));
  list[0].title = "误改列表";
  assert.equal((await next.list("research", 1))[0].title, "后续证据");
  const saved = await next.load("research", 1, a.id);
  assert.equal(saved.data.rows[0].text, "原始证据");
  saved.data.rows.length = 0;
  assert.equal((await next.load("research", 1, a.id)).data.rows.length, 1);
});

test("相同记录编号按文库、记录类别分别读取和删除，不允许越界路径", async () => {
  const { archive, restart } = fixture();
  const id = archive.newID();
  for (const [kind, lib, title] of [["vision", 1, "图表"], ["group", 1, "分组"], ["vision", 2, "群组图表"]]) {
    await archive.save(kind, lib, entry(title, { id }));
  }
  await archive.remove("vision", 1, id);
  const next = restart();
  assert.equal(await next.load("vision", 1, id), null);
  assert.equal((await next.load("group", 1, id)).title, "分组");
  assert.equal((await next.load("vision", 2, id)).title, "群组图表");
  assert.equal((await next.list("research", 1)).length, 0);
  await assert.rejects(next.load("group", 1, "../" + id), /编号/);
  await assert.rejects(next.list("../vision", 1), /范围/);
  await assert.rejects(next.save("group", 0, entry("失效文库")), /范围/);
});

test("递归排除 API 凭据、模型配置、原图和全文缓存，同时保留定位及引文", async () => {
  const { archive, restart, files } = fixture();
  const { id } = await archive.save("vision", 1, {
    title: "图表问答", data: {
      apiKey: "DO_NOT_SAVE", encryptedKey: "DO_NOT_SAVE", Authorization: "DO_NOT_SAVE",
      headers: { value: "DO_NOT_SAVE" }, profile: { baseUrl: "DO_NOT_SAVE" }, profileID: "demo",
      clips: [{ page: 7, Image: "data:image/jpeg;base64,DO_NOT_SAVE", blocks: ["DO_NOT_SAVE"],
        quote: "保留原句", credentials: "DO_NOT_SAVE", password: "DO_NOT_SAVE", accessToken: "DO_NOT_SAVE" }],
    },
  });
  assert.doesNotMatch([...files.values()].join(""), /DO_NOT_SAVE|base64/);
  const saved = await restart().load("vision", 1, id);
  assert.deepEqual(saved.data, { profileID: "demo", clips: [{ page: 7, quote: "保留原句" }] });
});

test("损坏、归属错误和非法编号的档案分别跳过并保留原文件，临时文件不入列表", async () => {
  const { archive, restart, files } = fixture();
  const good = await archive.save("research", 1, entry("可读"));
  const bad = archive.newID(), wrong = archive.newID();
  const broken = archive.file("research", 1, bad);
  const mismatched = archive.file("research", 1, wrong);
  const copy = JSON.parse(files.get(archive.file("research", 1, good.id)));
  files.set(broken, "{broken");
  files.set(mismatched, JSON.stringify({ ...copy, id: wrong, libraryID: 2 }));
  files.set(join(archive.folder("research", 1), "bad.json"), "{}");
  files.set(broken + ".tmp", "temporary");
  const before = new Map(files);
  const next = restart();
  const list = await next.list("research", 1);
  assert.deepEqual(Array.from(list, row => row.id), [good.id]);
  assert.equal(list.skipped, 3);
  await assert.rejects(next.load("research", 1, bad));
  await assert.rejects(next.remove("research", 1, wrong), /保留/);
  await assert.rejects(next.save("research", 1, entry("覆盖", { id: bad })));
  assert.deepEqual(files, before);
});

test("两个窗口并发更新时仅第一份能写入，旧版本不能覆盖或删除新版本", async () => {
  const { archive } = fixture();
  const start = await archive.save("group", 3, entry("初始"));
  const results = await Promise.allSettled([
    archive.save("group", 3, entry("先提交", start)),
    archive.save("group", 3, entry("过期覆盖", start)),
    archive.remove("group", 3, start.id, start.updatedAt),
  ]);
  assert.equal(results[0].status, "fulfilled");
  for (const result of results.slice(1)) {
    assert.equal(result.status, "rejected");
    assert.match(result.reason.message, /修改或删除/);
  }
  const current = await archive.load("group", 3, start.id);
  assert.equal(current.title, "先提交");
  assert.ok(current.updatedAt > start.updatedAt);
});

test("删除后排队的旧任务不能复活记录，重启后过期写入仍被拒绝", async () => {
  const { archive, restart } = fixture();
  const start = await archive.save("research", 1, entry("已完成一步"));
  const del = archive.remove("research", 1, start.id, start.updatedAt);
  const late = archive.save("research", 1, entry("迟到结果", start));
  await del;
  await assert.rejects(late, /修改或删除/);
  assert.equal((await archive.list("research", 1)).length, 0);
  const next = restart();
  await assert.rejects(next.save("research", 1, entry("旧窗口重试", start)), /修改或删除/);
  assert.equal(await next.load("research", 1, start.id), null);
});

test("写入失败不覆盖已有文件或缓存，串行队列可继续并使用原版本重试", async () => {
  const { archive, restart, IOUtils } = fixture();
  const start = await archive.save("vision", 2, entry("上次结果"));
  const originalWrite = IOUtils.writeJSON;
  IOUtils.writeJSON = async () => { throw new Error("disk full"); };
  await assert.rejects(archive.save("vision", 2, entry("未写入", start)), /disk full/);
  assert.equal((await archive.list("vision", 2))[0].title, "上次结果");
  assert.equal((await restart().load("vision", 2, start.id)).updatedAt, start.updatedAt);
  IOUtils.writeJSON = originalWrite;
  const saved = await archive.save("vision", 2, entry("已恢复", start));
  assert.ok(saved.updatedAt > start.updatedAt);
  assert.equal((await restart().load("vision", 2, start.id)).title, "已恢复");
  await archive.pending;
});

function largeTask() {
  const hits = Array.from({ length: 101 }, (_, i) => ({ number: i + 1, key: "paper" + i }));
  return { title: "逐篇分析", data: { mode: "review", state: "partial", hits, rows: [], fields: ["实验条件"] } };
}

test("大任务逐行增量保存、跨分片恢复和接续综合，完成后合并旧分片", async () => {
  const { archive, restart, files, IOUtils } = fixture();
  const task = largeTask();
  let saved = await archive.save("research", 1, task);
  let copies = 0;
  const write = IOUtils.writeJSON;
  IOUtils.writeJSON = async (path, value, options) => {
    if (value.data?.hits) copies++;
    await write(path, value, options);
  };
  for (let index = 0; index < task.data.hits.length; index++) {
    const row = [{ value: "条件" + index, refs: ["D" + (index + 1)] }];
    const next = { ...saved, field: "rows", index, value: row, usage: { requests: index + 1 } };
    saved = await archive.appendResearch(1, next);
    if (!index) await assert.rejects(archive.appendResearch(1, next), /修改或删除/);
    task.data.rows.push(row);
  }
  const proposed = { ...saved, field: "summaries", index: 0, value: [{ title: "第一批", points: [] }],
    usage: { requests: 102, apiKey: "DO_NOT_SAVE" } };
  saved = await archive.appendResearch(1, proposed);
  assert.equal(copies, 0);
  assert.doesNotMatch([...files.values()].join(""), /DO_NOT_SAVE/);
  const other = restart();
  assert.equal((await other.list("research", 1)).length, 1);
  const resumed = await other.load("research", 1, saved.id);
  assert.deepEqual(resumed.data.rows, task.data.rows);
  assert.deepEqual(resumed.data.hits, task.data.hits);
  assert.deepEqual([...resumed.data.summaries], [proposed.value]);
  assert.equal(resumed.data.usage.requests, 102);
  const restarted = await other.save("research", 1, resumed);
  assert.equal(files.size, 2);
  await other.appendResearch(1, { ...restarted, field: "summaries", index: 1, value: [], usage: { requests: 103 } });
  const final = await other.load("research", 1, saved.id);
  assert.deepEqual(final.data.summaries, [proposed.value, []]);
  final.data.state = "complete";
  await other.save("research", 1, final);
  assert.equal(files.size, 1);
  assert.deepEqual((await restart().load("research", 1, saved.id)).data.rows, task.data.rows);
});

test("大任务清单写入失败后仍按已提交前缀恢复，补写不重复，删除清理全部分片", async () => {
  const { archive, restart, files, IOUtils } = fixture();
  let saved = await archive.save("research", 1, largeTask());
  saved = await archive.appendResearch(1, { ...saved, field: "rows", index: 0, value: ["已完成"] });
  const write = IOUtils.writeJSON;
  IOUtils.writeJSON = async (path, value, options) => {
    if (path.endsWith(".json")) throw new Error("disk full");
    await write(path, value, options);
  };
  const next = { ...saved, field: "rows", index: 1, value: ["未提交"] };
  await assert.rejects(archive.appendResearch(1, next), /disk full/);
  const second = restart();
  assert.deepEqual((await second.load("research", 1, saved.id)).data.rows, [["已完成"]]);
  IOUtils.writeJSON = write;
  await assert.rejects(second.appendResearch(1, { ...next, field: "../outside" }), /进度/);
  await assert.rejects(second.appendResearch(1, { ...next, index: 2 }), /进度/);
  saved = await second.appendResearch(1, { ...next, value: ["重试"] });
  assert.deepEqual((await second.load("research", 1, saved.id)).data.rows, [["已完成"], ["重试"]]);
  await second.remove("research", 1, saved.id, saved.updatedAt);
  assert.equal(files.size, 0);
  await assert.rejects(second.appendResearch(1, { ...next, ...saved }), /修改或删除/);
});
