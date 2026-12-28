const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

function setup() {
  const disk = new Map(), reads = [];
  const pdf = {
    id: 21, key: "PAPERPDF", libraryID: 1, parentItemID: 20,
    attachmentModificationTime: 100, attachmentFilename: "working.pdf", isPDFAttachment: () => true,
  };
  const second = { ...pdf, id: 22, key: "APPENDIX" };
  const alone = { ...pdf, id: 23, libraryID: 2, parentItemID: false };
  const items = new Map([pdf, second, alone].map(p => [p.id, p]));
  const papers = [
    { libraryID: 1, itemID: 20, title: "Article", pdfIDs: [21, 22] },
    { libraryID: 1, itemID: 34, title: "Metadata", pdfIDs: [] },
    { libraryID: 2, itemID: 23, title: "Standalone", pdfIDs: [23] },
  ];
  const IOUtils = {
    async makeDirectory() {},
    async readJSON(path) { return JSON.parse(disk.get(path)); },
    async writeJSON(path, value, options) {
      assert.equal(options.tmpPath, path + ".tmp");
      disk.set(path, JSON.stringify(value));
    },
    async remove(path, options) {
      assert.ok(options.recursive && options.ignoreAbsent);
      for (const key of disk.keys()) if (key.startsWith(path + "/")) disk.delete(key);
    },
  };
  const ctx = {
    Zotero: { DataDirectory: { dir: "/virtual" }, Items: { get: id => items.get(id) } },
    PathUtils: { join: require("node:path").posix.join }, IOUtils, setTimeout,
  };
  const sources = {
    keyOf: p => p.libraryID + "-" + p.key,
    async read(p, mode, timeout, signal) {
      reads.push([p.id, mode, timeout, signal]);
      return {
        sourceID: p.id, stamp: p.attachmentModificationTime, key: this.keyOf(p),
        blocks: [{ id: "P1.1", text: "page 1" }, { id: "P3.1", text: "page 3" }],
      };
    },
  };
  runInNewContext(readFileSync(join(__dirname, "../content/library-index.js"), "utf8"), ctx);
  const create = () => new ctx.DeepSeekLibraryIndex({ sources, api: { getPref: () => 21 } });
  return { index: create(), create, disk, reads, papers, pdf, second, sources, IOUtils };
}

test("逐篇传递分页块，按篇和附件分别统计，跨资料库同名 key 不碰撞", async () => {
  const { index, create, disk, reads, papers, pdf } = setup();
  const docs = [], progress = [];
  const stats = await index.scan(papers, {
    onDocument: async paper => docs.push(paper),
    onProgress: value => progress.push(value),
  });
  assert.deepEqual({ ...stats }, { total: 3, done: 3, full: 2, metadata: 1, updated: 3, missing: 0, reused: 0 });
  assert.equal(progress[0].done, 0);
  assert.deepEqual(progress.at(-1), stats);
  assert.equal(docs.length, 3);
  assert.equal(docs[0].files[1].sourceID, 22);
  assert.equal(docs[0].files[0].blocks[1].id, "P3.1");
  assert.equal(docs[1].files.length, 0);
  assert.equal(docs[2].files[0].key, "2-PAPERPDF");
  assert.equal(disk.size, 3);
  assert.deepEqual(reads[0].slice(0, 3), [21, "full", 21000]);
  pdf.attachmentFilename = "new name.pdf";
  papers[0].title = "Revised";
  const cached = [];
  const again = await create().scan(papers.slice(0, 1), { onDocument: doc => cached.push(doc) });
  assert.equal(again.reused, 2);
  assert.equal(cached[0].title, "Revised");
  assert.equal(cached[0].files[0].name, "new name.pdf");
  assert.equal(reads.length, 3);
  pdf.attachmentModificationTime++;
  const changed = await index.scan(papers);
  assert.equal(changed.updated, 1);
  assert.equal(changed.reused, 2);
  assert.equal(reads.length, 4);
  assert.equal(disk.size, 3);
});

test("缓存损坏或分页编号失效时重建，找不到附件不返回旧原文", async () => {
  const { index, disk, papers, pdf, second, reads } = setup();
  const scope = papers.slice(0, 1);
  await index.scan(scope);
  const [one, two] = disk.keys();
  disk.set(one, "{");
  const bad = JSON.parse(disk.get(two));
  bad.blocks[1].id = "P1.1";
  disk.set(two, JSON.stringify(bad));
  assert.equal((await index.scan(scope)).updated, 2);
  pdf.attachmentModificationTime = undefined;
  second.deleted = true;
  papers[0].pdfIDs.push(999, 23);
  const result = await index.scan(scope, { onDocument: item => assert.equal(item.files.length, 0) });
  assert.equal(result.metadata, 1);
  assert.equal(result.missing, 4);
  assert.equal(reads.length, 4);
});

test("拒绝提取中修改的文件和无可靠页码的结果", async () => {
  const { index, sources, papers, disk } = setup();
  const read = sources.read.bind(sources);
  sources.read = async p => {
    const doc = await read(p);
    if (p.id === 21) p.attachmentModificationTime++;
    else doc.blocks = [];
    return doc;
  };
  const result = await index.scan(papers);
  assert.equal(result.missing, 3);
  assert.equal(disk.size, 0);
});

test("取消停止后续扫描，已完成的附件可复用，清空不影响其他插件数据", async () => {
  const { index, papers, disk, reads } = setup();
  const ctrl = new AbortController();
  await assert.rejects(index.scan(papers, {
    signal: ctrl.signal, onDocument: () => ctrl.abort(),
  }), { name: "AbortError" });
  assert.equal(reads.length, 2);
  assert.equal(reads[0][3], ctrl.signal);
  await assert.rejects(index.scan(papers, { signal: ctrl.signal }), { name: "AbortError" });
  const next = await index.scan(papers);
  assert.equal(next.reused, 2);
  disk.set("/virtual/zotero-deepseek/chats/test.json", "untouched");
  await index.clear();
  assert.deepEqual([...disk.values()], ["untouched"]);
  assert.equal((await index.scan([])).done, 0);
});

test("停止中的附件不落盘，写入权限或检索回调故障可见，队列能继续工作", async () => {
  const { index, sources, IOUtils, disk, papers } = setup();
  const read = sources.read.bind(sources);
  const ctrl = new AbortController();
  sources.read = async p => {
    ctrl.abort();
    return read(p);
  };
  await assert.rejects(index.scan(papers, { signal: ctrl.signal }), { name: "AbortError" });
  assert.equal(disk.size, 0);
  sources.read = read;
  const write = IOUtils.writeJSON;
  IOUtils.writeJSON = () => { throw Error("disk full"); };
  await assert.rejects(index.scan(papers), /无法保存/);
  IOUtils.writeJSON = write;
  await assert.rejects(index.scan(papers, { onDocument: () => { throw Error("rank failed"); } }), /rank failed/);
  await Promise.all([index.scan(papers), index.clear()]);
  assert.equal(disk.size, 0);
});
