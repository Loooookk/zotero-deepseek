const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { webcrypto } = require("node:crypto");
const { runInNewContext } = require("node:vm");

const code = readFileSync(join(__dirname, "../content/library-tools.js"), "utf8");
function fixture(disk = new Map()) {
  const calls = [], prefs = new Map();
  const IOUtils = {
    exists: async () => true, makeDirectory: async () => {},
    read: async path => {
      if (!disk.has(path)) throw new Error("missing");
      return disk.get(path).slice();
    },
    write: async (path, bytes, options) => {
      assert.equal(options.tmpPath, path + ".tmp");
      disk.set(path, bytes.slice());
    },
  };
  const sandbox = { IOUtils, PathUtils: { join },
    Zotero: { getMainWindow: () => ({ TextEncoder, crypto: webcrypto }) },
  };
  runInNewContext(readFileSync(join(__dirname, "../content/library-rank.js"), "utf8") + "\n" + code, sandbox);
  const api = {
    profileInfo: () => ({ baseUrl: "https://example.invalid/v1" }),
    isLocal: () => false,
    getPref: key => prefs.get(key),
    setPref: (key, value) => prefs.set(key, value),
    retrieve: async opts => {
      calls.push(opts.texts);
      return { data: opts.texts.map((text, index) => ({
        index, embedding: text === "question" || text.startsWith("Paper 19\n") ? [1,0] : [0,1],
      })).reverse() };
    },
  };
  const hits = Array.from({ length: 19 }, (_, i) => ({
    libraryID: 1, itemID: i + 1, key: "KEY" + i, number: i + 1, title: "Paper " + (i + 1), abstract: "abstract",
    passages: [{ text: "test passage " + (i + 1) }],
  }));
  const lib = {
    plugin: { api }, index: { directory: "/virtual", enqueue: fn => fn(),
      async scan(rows, { onDocument }) {
        for (const row of rows) onDocument({ ...row, files: [] });
        return { total: rows.length };
      },
    },
    numberHit: (p, i) => ({ ...p, number: i + 1 }),
    check(signal) { if (signal?.aborted) throw new Error("已停止"); },
    validPapers: async (cfg, scope, selection) => {
      assert.ok(selection?.length);
      return new Map(selection.map(p => [p.itemID, p]));
    },
    papers: async () => hits.slice(), filter: rows => rows,
  };
  const opts = { config: {libraryID: 1}, hits, query: "question", method: "embeddings", model: "demo", target: "hits", limit: 5 };
  return { api, lib, disk, IOUtils, tools: new sandbox.DeepSeekLibraryTools(lib), calls, opts, hits };
}

test("自定义向量按批提交且乱序返回不改变编号，预览不发请求", async () => {
  const { tools, opts, calls } = fixture();
  const plan = await tools.plan(opts);
  assert.equal(plan.requests, 2);
  assert.equal(calls.length, 0);
  const result = await tools.enhance(plan);
  assert.deepEqual(calls.map(batch => batch.length), [16, 4]);
  assert.equal(calls[0][0], opts.query);
  assert.equal(result.hits[0].number, 19);
  assert.equal(result.eligible, 19);
  assert.equal(result.hits.length, 1);
  assert.equal(result.matched, 1);
  assert.equal(result.hits[0].relevance, 1);
});

test("范围模式不带正文，文献撤出当前范围后拒绝提交，非法目标或不安全地址拒绝预览", async () => {
  const { tools, opts, api, hits, calls } = fixture();
  const plan = await tools.plan({ ...opts, target: "scope" });
  assert.doesNotMatch(plan.texts.join("\n"), /passage/);
  hits.pop();
  await assert.rejects(tools.enhance(plan), /重新预览/);
  await assert.rejects(tools.plan({ ...opts, method: "rerank", target: "scope" }), /检索方式/);
  api.profileInfo = () => ({ baseUrl: "http://remote.invalid" });
  await assert.rejects(tools.plan(opts), /HTTPS/);
  assert.equal(calls.length, 0);
});

test("精排只允许已选来源，拒绝重复序号、空结果和无效分数", async () => {
  const { tools, opts, api, hits } = fixture();
  const plan = await tools.plan({ ...opts, method: "rerank", hits: [hits[2], hits[6]] });
  assert.equal(plan.requests, 1);
  assert.match(plan.texts.join(" "), /test passage 3/);
  assert.doesNotMatch(plan.texts.join(" "), /test passage 4/);
  const row = { index: 0, score: 0.9 };
  for (const results of [[row, row], [], [row, { index: 1, score: NaN }]]) {
    api.retrieve = async () => ({ results });
    await assert.rejects(tools.enhance(plan), /精排/);
  }
  api.retrieve = async () => ({ results: [{ index: 1, relevance_score: 1 }, row] });
  assert.deepEqual(Array.from((await tools.enhance(plan)).hits, h => h.number), [7, 3]);
});

test("向量维度、数量或模长无效时停止，用户取消后不再提交下一批", async () => {
  const { tools, opts, api, hits } = fixture();
  const plan = await tools.plan({ ...opts, hits: hits.slice(0, 1) });
  for (const vectors of [[[1], [0,1]], [[1], [0]], [[1]]]) {
    api.retrieve = async () => ({ data: vectors.map((embedding, index) => ({ index, embedding })) });
    await assert.rejects(tools.enhance(plan), /向量/);
  }
  const signal = { aborted: false };
  let n = 0;
  api.retrieve = async ({ texts }) => {
    n++;
    signal.aborted = true;
    return { data: texts.map((_, index) => ({ index, embedding: [1] })) };
  };
  await assert.rejects(tools.enhance(await tools.plan(opts), signal), /停止/);
  assert.equal(n, 1);
});

test("自动增量索引默认关闭，按文库单独保存开关", () => {
  const { tools } = fixture();
  assert.equal(tools.auto(1), false);
  tools.setAuto(1, true);
  assert.equal(tools.auto(1), true);
  assert.equal(tools.auto(4), false);
  tools.setAuto(1, false);
  assert.equal(tools.auto(1), false);
});

test("自定义向量缓存跨启动复用，增量只发送变更条目或新问题", async () => {
  const f = fixture();
  const { disk, tools, opts } = f;
  const first = await tools.enhance(await tools.plan(opts));
  assert.equal(first.cacheUpdated, 19);
  assert.equal(first.cacheFailed, 0);
  assert.equal(disk.size, 20);
  for (const [path, bytes] of disk) {
    assert.doesNotMatch(path + Buffer.from(bytes).toString("utf8"), /question|passage|Paper |https:|demo/);
  }
  const next = fixture(disk);
  const restart = await next.tools.plan(next.opts);
  assert.equal(restart.requests, 0);
  assert.equal(restart.cacheReused, 19);
  assert.equal(restart.queryCached, true);
  const cached = await next.tools.enhance(restart);
  assert.equal(next.calls.length, 0);
  assert.equal(cached.cacheReused, 19);
  assert.equal(cached.hits[0].number, first.hits[0].number);
  next.hits[7].passages[0].text = "new passage";
  const updated = await next.tools.plan(next.opts);
  assert.equal(updated.requests, 1);
  assert.equal(updated.cacheReused, 18);
  assert.equal(updated.pending.length, 1);
  assert.match(updated.pending[0].text, /new passage/);
  await next.tools.enhance(updated);
  assert.deepEqual(Array.from(next.calls[0]), [updated.pending[0].text]);
  await next.tools.enhance(await next.tools.plan({ ...next.opts, query: "other" }));
  assert.deepEqual(Array.from(next.calls[1]), ["other"]);
  assert.equal(disk.size, 20);
});

test("自定义缓存按文库、服务、配置、模型和原文范围隔离，损坏文件按篇重算", async () => {
  const { disk, opts, tools, api } = fixture();
  await tools.enhance(await tools.plan(opts));
  for (const changes of [{ model: "another" }, { profileID: "different" }, { target: "scope" }, { rebuild: true }]) {
    const plan = await tools.plan({ ...opts, ...changes });
    assert.equal(plan.cacheReused, 0);
    assert.equal(plan.queryCached, changes.target === "scope");
  }
  const other = { ...opts, config: { libraryID: 2 } };
  await assert.rejects(tools.plan(other), /文库/);
  const plan2 = await tools.plan({ ...other, hits: opts.hits.map(h => ({ ...h, libraryID: 2 })) });
  assert.equal(plan2.cacheReused, 0);
  assert.equal(plan2.queryCached, false);
  const bytes = [...disk.values()][1];
  bytes[bytes.length - 1] ^= 7;
  const repaired = await tools.plan(opts);
  assert.equal(repaired.cacheReused, 18);
  assert.equal(repaired.pending.length, 1);
  await tools.enhance(repaired);
  assert.equal((await tools.plan(opts)).requests, 0);
  api.profileInfo = () => ({ baseUrl: "https://other.invalid/v2" });
  assert.equal((await tools.plan(opts)).cacheReused, 0);
  await assert.rejects(tools.enhance(repaired), /地址/);
});

test("全范围区分参与排序、达到阈值与真实展示篇数，零匹配不填充候选", async () => {
  const { tools, api, opts } = fixture();
  api.retrieve = async ({ texts }) => ({ data: texts.map((text, index) => ({
    index, embedding: text === "question" ? [1, 0] : [3, 4],
  })) });
  const run = async threshold => tools.enhance(await tools.plan({ ...opts, target: "scope", threshold }));
  const empty = await run(0.7);
  assert.deepEqual([empty.eligible, empty.matched, empty.hits.length, empty.stats.total], [19, 0, 0, 0]);
  const limited = await run(0.5);
  assert.deepEqual([limited.eligible, limited.matched, limited.hits.length, limited.stats.total], [19, 19, 5, 5]);
  assert.equal(limited.cacheReused, 19);
  for (const threshold of [Infinity, -2, NaN, "abc"]) await assert.rejects(run(threshold), /阈值/);
});

test("精排使用原始分数和下限，保留来源的原始序号", async () => {
  const { tools, api, opts, hits } = fixture();
  const request = { ...opts, method: "rerank", hits: [hits[4], hits[8]] };
  api.retrieve = async () => ({ results: [{ index: 1, score: 0.1 }, { index: 0, score: -0.2 }] });
  const narrow = await tools.enhance(await tools.plan(request));
  assert.equal(narrow.eligible, 2);
  assert.equal(narrow.matched, 1);
  assert.equal(narrow.hits[0].number, 9);
  assert.equal(narrow.hits[0].relevance, 0.1);
  const broad = await tools.enhance(await tools.plan({ ...request, threshold: -0.3 }));
  assert.equal(broad.matched, 2);
});

test("预览后元数据更新或缓存维度异常不得擅自补发其他内容", async () => {
  const { tools, hits, opts, api, calls, IOUtils } = fixture();
  const plan = await tools.plan({ ...opts, target: "scope" });
  hits[0].title = "new title";
  await assert.rejects(tools.enhance(plan), /内容已变化/);
  assert.equal(calls.length, 0);
  await tools.enhance(await tools.plan(opts));
  let sent;
  api.retrieve = async ({ texts }) => {
    sent = texts;
    return { data: [{ index: 0, embedding: [1, 1, 1] }] };
  };
  await assert.rejects(tools.enhance(await tools.plan({ ...opts, query: "changed" })), /维度/);
  assert.deepEqual(Array.from(sent), ["changed"]);
  IOUtils.write = async () => { throw new Error("full"); };
  api.retrieve = async () => ({ data: [{ index: 0, embedding: [1, 0] }] });
  const fallback = await tools.enhance(await tools.plan({ ...opts, query: "changed" }));
  assert.equal(fallback.cacheFailed, 1);
  assert.equal(fallback.cacheReused, 19);
});


test("已选片段摘要与当前题录不一致时禁止提交，即使旧缓存仍存在", async () => {
  const { tools, lib, opts, calls } = fixture();
  const plan = await tools.plan(opts);
  lib.validPapers = async () => new Map(opts.hits.map(p => [p.itemID, { ...p, abstract: "updated" }]));
  await assert.rejects(tools.enhance(plan), /题录有变化/);
  await assert.rejects(tools.plan({ ...opts, method: "rerank" }), /题录有变化/);
  assert.equal(calls.length, 0);
});

test("精排超过 100 篇按批请求，逐批校验本地编号，分值统一排序，取消不再发送", async () => {
  const { tools, api, opts, hits } = fixture();
  const selected = Array.from({ length: 113 }, (_, i) => ({ ...hits[0], itemID: i + 1,
    key: "K" + i, number: 1000 + i, title: "Paper " + (i + 1) }));
  const input = { ...opts, hits: selected, method: "rerank", limit: 200 };
  await assert.rejects(tools.plan({ ...input, limit: 0 }), /筛选后全部/);
  const plan = await tools.plan(input);
  assert.equal(plan.requests, 3);
  const batches = [];
  api.retrieve = async ({ texts }) => {
    batches.push(texts.length);
    return { results: texts.map((t, index) => ({ index, relevance_score: Number(t.match(/Paper (\d+)/)[1]) })).reverse() };
  };
  const result = await tools.enhance(plan);
  assert.deepEqual(batches, [50, 50, 13]);
  assert.equal(result.hits[0].number, 1112);
  assert.equal(result.hits.at(-1).number, 1000);
  assert.equal(result.matched, 113);
  const signal = { aborted: false };
  let sent = 0;
  api.retrieve = async () => { signal.aborted = true; sent++; };
  await assert.rejects(tools.enhance(plan, signal), /停止/);
  assert.equal(sent, 1);
});
