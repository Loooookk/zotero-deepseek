const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const { randomUUID } = require("node:crypto");

const candidate = {
  title: "Superconducting arcs in PtBi₂", abstract: "ARPES study", date: "2025-06-24",
  authors: ["Jane Xu", "Lee, Alice", "Example Team"], arxiv: "2305.02900v3", journal: "arXiv",
};

function setup() {
  const pid = randomUUID();
  const row = { id: pid, libraryID: 2, title: "研究", updatedAt: 1, data: {
    selection: [{ id: 90, key: "MISSING" }], analyzed: ["MISSING"],
    links: [{ id: "research-id", kind: "review", title: "先前研究" }],
  } };
  const lib = { libraryID: 2, libraryType: "group", editable: true, async waitForDataLoad() {} };
  const items = new Map();
  class Item {
    constructor(type) { this.type = type; this.fields = {}; this.creators = []; }
    getField(name) { return this.fields[name] || ""; }
    setField(name, value) { this.fields[name] = value; }
    getCreators() { return this.creators; }
    setCreators(creators) { this.creators = creators; }
    isRegularItem() { return true; }
    async saveTx() {
      assert.ok(!this.id && this.libraryID === 2);
      this.id = items.size + 1;
      this.key = "ITEM" + this.id;
      items.set(this.id, this);
    }
  }
  const existing = (fields, data) => {
    const id = items.size + 1;
    const item = Object.assign(new Item("journalArticle"), { fields, id, key: "ITEM" + id, libraryID: 2 }, data);
    items.set(id, item);
    return item;
  };
  const Zotero = {
    Item, Libraries: { get: id => id === 2 ? lib : null },
    Items: {
      get: id => items.get(id),
      getByLibraryAndKey: (id, key) => [...items.values()].find(i => i.key === key && i.libraryID === id),
      async getAll(id, top, deleted) {
        assert.deepEqual([id, top, deleted], [2, true, false]);
        // 故意包含不合格条目，校验导入器不会复用。
        return [...items.values()];
      },
    },
    Utilities: { cleanAuthor(name, creatorType, inverted) {
      const [firstName, lastName] = inverted ? name.split(", ").reverse() : name.split(" ");
      return { firstName, lastName, creatorType };
    } },
  };
  const archive = {
    load: async (_, id, uuid) => uuid === pid && id === 2 ? structuredClone(row) : null,
    save: async (_, id, data) => {
      assert.equal(id, 2);
      assert.equal(data.updatedAt, row.updatedAt);
      Object.assign(row, structuredClone(data), { updatedAt: row.updatedAt + 1 });
    },
  };
  const env = { Zotero, URL, setTimeout };
  for (const name of ["projects", "tracker-import"]) {
    runInNewContext(readFileSync(join(__dirname, "../content/" + name + ".js"), "utf8"), env);
  }
  const projects = new env.DeepSeekProjects({ archive });
  const importer = new env.DSTrackerImport({ projects });
  const add = paper => importer.add(2, pid, paper);
  return { importer, lib, pid, row, projects, items, existing, add, seed: i => env.DSTrackerImport.seed(i) };
}

test("并发加入只创建一篇预印本，保留失效条目、分析标记和项目链接", async () => {
  const { add, items, row, projects, pid, seed } = setup();
  const [first, again] = await Promise.all([add(candidate), add(candidate)]);
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.equal(again.key, first.key);
  assert.equal(items.size, 1);
  const item = items.get(first.id);
  assert.equal(item.type, "preprint");
  assert.equal(item.fields.archiveID, "2305.02900v3");
  assert.equal(item.fields.repository, "arXiv");
  const paper = seed(item);
  assert.equal(paper.arxiv, "2305.02900");
  assert.equal(paper.version, "3");
  assert.deepEqual([...paper.authors], ["Jane Xu", "Alice Lee", "Example Team"]);
  assert.equal(paper.abstract, candidate.abstract);
  assert.deepEqual(row.data.selection, [{ id: 90, key: "MISSING" }, { id: first.id, key: first.key }]);
  assert.deepEqual(row.data.analyzed, ["MISSING"]);
  assert.equal(row.data.links[0].title, "先前研究");
  assert.equal(row.updatedAt, 2);
  const loaded = await projects.load(2, pid);
  assert.equal(loaded.missing, 1);
  assert.equal(loaded.pending[0].key, first.key);
  await projects.mark(2, pid, [first.key]);
  const pub = await add({ title: "Different journal title", arxiv: "2305.02900", doi: "10.1038/test" });
  assert.equal(pub.id, first.id);
  assert.equal((await projects.load(2, pid)).pending.length, 0);
});

test("正式论文保留 arXiv 号与 DOI，不把危险 URL 写入 Zotero", async () => {
  const { add, seed, items } = setup();
  const { id } = await add({ ...candidate, doi: "https://doi.org/10.1038/ABC", journal: "Nature", url: "file:///private" });
  const item = items.get(id);
  assert.equal(item.type, "journalArticle");
  assert.equal(item.fields.publicationTitle, "Nature");
  assert.equal(item.fields.DOI, "10.1038/abc");
  assert.equal(item.fields.url, "https://doi.org/10.1038/abc");
  assert.equal(seed(item).arxiv, "2305.02900");
  assert.equal((await add({ title: "Revision", arxiv: "2305.02900v6" })).id, id);
  assert.equal((await add({ title: "New title", doi: "doi:10.1038/AbC" })).id, id);
  assert.equal(items.size, 1);
});

test("跨库、已删、子条目一律跳过，匹配 DOI 优先于题名，修复原键对应的条目编号", async () => {
  const { existing, row, add } = setup();
  const fields = { title: candidate.title, DOI: "10.2222/a" };
  existing(fields, { libraryID: 1 });
  existing(fields, { deleted: true });
  existing(fields, { parentItemID: 1 });
  existing({ title: candidate.title });
  const original = existing({ title: "Journal", extra: "DOI: 10.2222/A" }, { key: "MISSING" });
  const r = await add({ title: candidate.title, doi: fields.DOI });
  assert.equal(r.id, original.id);
  assert.equal(r.created, false);
  assert.deepEqual(row.data.selection, [{ id: original.id, key: original.key }]);
  assert.deepEqual(row.data.analyzed, ["MISSING"]);
});

test("不同 arXiv 记法和上下标题名可查重，不错误合并同名而不同正式 DOI 的论文", async () => {
  for (const fields of [
    { archiveID: "arXiv:2305.02900v2" }, { extra: "arXiv: 2305.02900 [cond-mat]" },
    { DOI: "10.48550/arXiv.2305.02900" }, { url: "https://arxiv.org/pdf/2305.02900v2.pdf" },
    { title: "Superconducting arcs in PtBi$_2$." }, { title: "Superconducting arcs in PtBi<sub>2</sub>" },
  ]) {
    const { existing, add } = setup();
    existing(fields);
    assert.equal((await add(candidate)).created, false);
  }
  const { existing, add } = setup();
  existing({ title: "A paper", DOI: "10.1103/abc" });
  assert.equal((await add({ title: "A paper", doi: "10.1103/xyz" })).created, true);
  assert.equal((await add({ title: "A paper" })).created, false);
  existing({ title: "Another paper", DOI: "10.1038/a" });
  existing({ title: "Another paper", DOI: "10.1038/b" });
  await assert.rejects(add({ title: "Another paper" }), /同名/);
});

test("无效文库、只读或失效项目、错库候选均不得写入", async () => {
  const { lib, pid, add, items, importer, row } = setup();
  await assert.rejects(importer.add("2", pid, candidate), /文库/);
  await assert.rejects(importer.add(2, "../", candidate), /项目/);
  await assert.rejects(importer.add(2, randomUUID(), candidate), /删除/);
  await assert.rejects(add({ ...candidate, libraryID: 1 }), /其他文库/);
  await assert.rejects(add({ title: " " }), /标题/);
  lib.editable = false;
  await assert.rejects(add(candidate), /文库/);
  lib.editable = true;
  lib.libraryType = "feed";
  await assert.rejects(add(candidate), /文库/);
  assert.equal(items.size, 0);
  assert.equal(row.updatedAt, 1);
});

test("题录已写入而项目保存失败时，重试复用该条目，避免重复或误删", async () => {
  const { projects, add, items, row } = setup();
  const write = projects.write;
  projects.write = async () => { throw Error("模拟文件写入失败"); };
  await assert.rejects(add(candidate), /已入库/);
  assert.equal(items.size, 1);
  assert.equal(row.data.selection.length, 1);
  projects.write = write;
  assert.equal((await add(candidate)).created, false);
  assert.equal(row.data.selection.length, 2);
  assert.equal(items.size, 1);
});
