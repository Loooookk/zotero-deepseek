// 真正加载发布包的向量数据。所有题录和 PDF 文本均为测试样例。
const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const root = join(__dirname, "../content");
const requests = [];
let fail = false;
class AssetRequest {
  open(method, url) {
    assert.equal(method, "GET");
    assert.match(url, /^chrome:\/\/zdsfinal\/content\/vendor\/potion-zh-en\.(txt|bin)$/);
    this.file = url.split("/").pop();
    requests.push(url);
  }
  overrideMimeType() {}
  send() {
    if (fail) return this.onerror();
    const data = readFileSync(join(root, "vendor", this.file));
    this.response = this.responseType === "arraybuffer" ?
      data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data.toString("utf8");
    this.onload();
  }
}
const disk = new Map();
const IOUtils = {
  async read(key) {
    if (!disk.has(key)) throw new Error("missing");
    return disk.get(key);
  },
  async write(key, value, options) {
    assert.equal(options.tmpPath, key + ".tmp");
    disk.set(key, value.slice());
  },
  async makeDirectory() {},
  async remove() { disk.clear(); },
};
const ctx = {
  IOUtils, setTimeout, XMLHttpRequest: AssetRequest, PathUtils: { join },
  Zotero: { logError() {}, DataDirectory: { dir: "/virtual" } },
};
for (const file of ["library-vectors", "library-index", "library-history", "library-rank", "library"]) {
  runInNewContext(readFileSync(join(root, file + ".js"), "utf8"), ctx);
}
const plugin = { registerChrome() {}, api: { getPref: () => 20 } };
const library = new ctx.DeepSeekLibrary(plugin);
function paper() {
  return { itemID: 1, key: "EXAMPLE", libraryID: 1, title: "Experimental results", pdfIDs: [2],
    files: [{ key: "1-FILE", sourceID: 2, stamp: 111, name: "Test.pdf", blocks: [
      { id: "P1.1", text: "Rapid climate change and increasing global temperatures." },
      { id: "P2.1", text: "Machine learning, deep learning and image recognition." },
      { id: "P3.1", text: "Forest conservation and habitat restoration protect woodland wildlife." },
    ] }] };
}
const example = paper();
library.papers = async () => [example, { itemID: 3, key: "EXAMPLE2", libraryID: 1, pdfIDs: [],
  title: "Solar panels and wind turbines", abstract: "Green energy" }];
library.index.readFile = async () => ({ file: example.files[0], reused: true });

test("不含相同词的中英文问题和原文也能关联，保留真实附件页码", async () => {
  const query = "保护森林";
  assert.equal((await library.scan({ query, mode: "keyword" })).matched, 0);
  assert.equal(requests.length, 0);
  for (const mode of ["semantic", "hybrid"]) {
    const result = await library.scan({ query, mode });
    const hit = result.hits[0];
    assert.equal(hit.match, "semantic");
    assert.equal(hit.passages[0].page, 3);
    assert.equal(hit.passages[0].sourceID, 2);
    assert.equal(hit.passages[0].marker, "D1S1");
    assert.equal(result.stats[mode === "semantic" ? "vectorUpdated" : "vectorReused"], 3);
    assert.doesNotMatch(JSON.stringify(hit), /vectorUpdated|vectorReused|embeddings/);
  }
  const climate = await library.scan({ query: "气候变暖", mode: "semantic" });
  assert.equal(climate.hits[0].passages[0].page, 1);
  assert.equal(requests.length, 2);
});

test("增量更新题录与 PDF，重建损坏缓存，清除所有向量，保留纯文本检索", async () => {
  const vectors = library.vectors;
  const doc = paper();
  disk.clear();
  async function check(updated) {
    const job = await vectors.prepare("机器学习与深度学习");
    const scores = await job.score(doc);
    assert.ok(scores.files[0][1] >= scores.threshold);
    assert.equal(job.stats.vectorUpdated, updated);
    assert.equal(job.stats.vectorReused, 2 - updated);
    assert.equal(disk.size, 2);
  }
  await check(2); await check(0);
  doc.title = "New metadata"; await check(1);
  doc.files[0].stamp++; await check(1);
  doc.files[0].blocks[0].text = "New text"; await check(1);
  for (const data of disk.values()) data[data.length - 1] ^= 7;
  await check(2); await check(0);
  await library.clearIndex();
  assert.equal(disk.size, 0);
  const stats = (await library.scan({ mode: "hybrid" })).stats;
  assert.equal(stats.vectorUpdated, 3);
  assert.equal((await library.scan({ query: "climate", mode: "keyword" })).matched, 1);
});

test("停止、无效问题和未知模式不写缓存，损坏的模型明确报错", async () => {
  disk.clear();
  const controller = new AbortController();
  const run = await library.vectors.prepare("测试", controller.signal);
  controller.abort();
  await assert.rejects(run.score(paper()), { name: "AbortError" });
  await assert.rejects(library.scan({ query: "??", mode: "semantic" }), /研究术语/);
  await assert.rejects(library.scan({ query: "x", mode: "external" }), /检索方式/);
  fail = true;
  try {
    const bad = new ctx.DeepSeekLibrary(plugin);
    bad.papers = library.papers;
    await assert.rejects(bad.scan({ query: "climate", mode: "semantic" }), /内置向量模型/);
    assert.equal((await library.scan({ query: "climate", mode: "keyword" })).matched, 1);
  } finally { fail = false; }
  assert.equal(disk.size, 0);
});
