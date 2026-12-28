/* 在内存 SQLite 与模拟 Zotero 条目上运行真实的追踪、项目队列和项目折叠逻辑。 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const { randomUUID } = require("node:crypto");

const DAY = 86400000;
const arxiv = n => "2503." + (10000 + n);
const title = n => "Fermi arcs and spectroscopy of trigonal PtBi₂ " + n;
const doi = n => "10.1234/test." + n;
const ref = item => ({ id: item.id, key: item.key });
function online(n, overrides = {}) {
  return { title: title(n), arxiv: arxiv(n), doi: doi(n), date: "2025-09-15", journal: "Test Journal",
    authors: ["Alice Taylor", "J. Li"], abstract: "Public paper", volume: "112", issue: "8", pages: "085154",
    ISSN: "2469-9950", level: "confirmed", reason: "正式 DOI 一致", score: 100, ...overrides };
}
async function setup(t) {
  let now = Date.UTC(2026, 0, 1);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const connection = {
    async execute(sql, args) {
      const statement = db.prepare(sql);
      const rows = (Array.isArray(args) ? args : [args]).flatMap(p => p == null ? statement.all() : statement.all(p));
      return rows.map(r => ({ getResultByName: k => r[k] }));
    },
    executeCached(sql, args) { return this.execute(sql, args); }
  };
  const pid = randomUUID(), items = new Map(), notices = [], calls = [];
  const lib = { libraryID: 1, editable: true, libraryType: "user", async waitForDataLoad() {} };
  const record = { id: pid, title: "PtBi₂", libraryID: 1, updatedAt: 1,
    data: { selection: [], analyzed: [], links: [{ kind: "review", id: "r1", title: "已有研究记录" }] } };
  const archive = {
    load: async (_, id, project) => id === 1 && project === pid ? structuredClone(record) : null,
    list: async () => [structuredClone(record)],
    save: async (_, id, value) => {
      assert.equal(id, 1);
      assert.equal(value.updatedAt, record.updatedAt);
      Object.assign(record, structuredClone(value), { updatedAt: record.updatedAt + 1 });
      return structuredClone(record);
    }
  };
  class Item {
    constructor(type) {
      this.itemTypeID = type;
      this.libraryID = 1;
      this.fields = {};
      this.creators = [];
      this.relatedItems = [];
      this.attachments = [];
      this.annotations = [];
    }
    isRegularItem() { return this.itemTypeID !== "attachment"; }
    isPDFAttachment() { return !this.isRegularItem(); }
    getField(k) { return this.fields[k] || ""; }
    setField(k, v) { this.fields[k] = v; }
    getCreators() { return this.creators; }
    setCreators(v) { this.creators = v; }
    getAttachments() { return this.attachments; }
    getAnnotations() { return this.annotations; }
    addRelatedItem(item) {
      assert.equal(item.libraryID, this.libraryID);
      assert.ok(item.key);
      if (this.relatedItems.includes(item.key)) return false;
      this.relatedItems.push(item.key);
      return true;
    }
    async save() {
      if (!this.id) insert(this);
      assert.ok(!this.deleted);
    }
  }
  function insert(item) {
    item.id = items.size + 1;
    item.key = "KEY" + item.id;
    items.set(item.id, item);
    return item;
  }
  function add(n, type, member, fields) {
    const item = insert(new Item(type));
    item.creators = [{ firstName: "Alice", lastName: "Taylor" }, { firstName: "J.", lastName: "Li" }];
    item.fields = { title: title(n), ...fields };
    if (member) record.data.selection.push(ref(item));
    return item;
  }
  const pre = (n, member = true) => add(n, "preprint", member, {
    archiveID: "arXiv:" + arxiv(n) + "v2", DOI: "10.48550/arXiv." + arxiv(n), repository: "arXiv"
  });
  const pub = (n, member = false) => add(n, "journalArticle", member, { DOI: doi(n), publicationTitle: "Test Journal" });
  function pdf(parent, count) {
    const item = insert(new Item("attachment"));
    item.parentItemID = parent.id;
    item.annotations = Array.from({ length: count }, (_, i) => ({ key: "A" + i, text: "原始批注 " + i }));
    parent.attachments.push(item.id);
    return item;
  }
  const Zotero = {
    Item, ItemTypes: { getName: type => type }, Libraries: { get: id => id === 1 ? lib : null },
    DataDirectory: { dir: "/temporary" },
    Items: {
      get: id => items.get(id),
      getByLibraryAndKey: (id, key) => [...items.values()].find(i => i.key === key && i.libraryID === id),
      async getAll(id, top, deleted) {
        assert.deepEqual([id, top, deleted], [1, true, false]);
        // 包括被删除、其他库和附件条目，以检验过滤逻辑。
        return [...items.values()];
      }
    },
    DB: { executeTransaction: fn => fn() },
    Utilities: { cleanAuthor: name => ({ name }) },
    ProgressWindow: class {
      changeHeadline(v) { this.headline = v; }
      addDescription(v) { this.message = v; }
      show() { notices.push(this.message); }
      startCloseTimer() {}
    },
    logError(e) { throw e; }
  };
  const env = {
    Zotero, URL, setTimeout, Date: class extends Date { static now() { return now; } },
    IOUtils: { async makeDirectory() {} }, PathUtils: { join },
    ChromeUtils: { importESModule: () => ({ Sqlite: { openConnection: async () => connection } }) },
    DSPublicationCompare: class {}, DSPublicationAnnotations: class {}
  };
  for (const f of ["projects", "tracker-import", "tracker-store", "tracker-feeds", "publication-lookup", "publications", "tracker-match", "tracker"]) {
    runInNewContext(readFileSync(join(__dirname, "../content", f + ".js"), "utf8"), env);
  }
  const projects = new env.DeepSeekProjects({ archive }), store = new env.DSTrackerStore();
  await store.init();
  const api = Object.assign(Object.create(env.DSTracker.prototype), {
    store, plugin: { projects }, progress() {}, check() {}, async ready() {}
  });
  const service = new env.DSPublications(api);
  service.lookup.lookup = async (p, options) => {
    options.check();
    calls.push(p.arxiv);
    return { papers: [], errors: [] };
  };
  const load = () => projects.load(1, pid);
  const list = async (all = false) => service.list(await load(), all);
  const poll = async (mode = "auto", options = {}) => service.poll(
    { lib: 1, pid, mode }, await load(), { notify: true, ...options });
  const link = row => service.link(1, pid, row);
  return { db, pid, api, lib, projects, service, items, calls, notices, archive, record, load, list, poll, link,
    pre, pub, pdf, advance: days => { now += days * DAY; } };
}

test("项目及全库去重时优先保留项目条目，批注计数覆盖不同 PDF，预览不修改条目", async t => {
  const { pre, pub, pdf, list, service, record } = await setup(t);
  const stray = pre(1, false);
  pdf(stray, 50);
  const source = pre(1), a = pdf(source, 2), b = pdf(source, 8);
  pdf(source, 6).deleted = true;
  const other = pub(1);
  pdf(other, 1);
  const article = pub(1, true);
  pre(2, false);
  pre(3, false).libraryID = 2;
  pre(4, false).deleted = true;
  const before = structuredClone(record);
  const rows = await list();
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.status, "likely");
  assert.equal(row.preprint.key, source.key);
  assert.equal(row.article.key, article.key);
  assert.equal(row.annCount, 10);
  assert.deepEqual(Array.from(service.attachments(1, row).sources, p => p.id), [b.id, a.id]);
  assert.equal((await list(true)).length, 2);
  assert.deepEqual(record, before);
  assert.deepEqual(source.relatedItems, []);
});

test("自动检查每轮限五篇，优先查询尚未检查的论文，成功七天后更新，手动回查跳过缓存", async t => {
  const { pre, calls, db, poll, advance } = await setup(t);
  for (let i = 0; i < 7; i++) pre(i);
  await poll();
  assert.equal(calls.length, 5);
  await poll();
  assert.equal(new Set(calls).size, 7);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM publication_cache WHERE lib=1").get().n, 7);
  advance(6);
  await poll();
  assert.equal(calls.length, 7);
  advance(1);
  await poll();
  assert.equal(calls.length, 12);
  await poll("publications");
  assert.equal(calls.length, 19);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM audit").get().n, 5);
});

test("同一 DOI 的本地和网络证据只显示一次，忽略状态按项目隔离，失败后次日重试并保留证据", async t => {
  const { pre, pub, service, list, poll, notices, db, pid, advance, load } = await setup(t);
  pre(1);
  const target = pub(1);
  await poll();
  assert.equal(notices.length, 1);
  await poll();
  assert.equal(notices.length, 1);
  const [likely] = await list();
  await service.set(1, pid, likely, "ignored", 1);
  service.lookup.lookup = async () => ({ papers: [online(1)], errors: [] });
  await poll("publications");
  const rows = await list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "ignored");
  assert.equal(rows[0].level, "confirmed");
  assert.equal(rows[0].article.id, target.id);
  assert.equal(notices.length, 1);
  const alternate = { ...await load(), id: randomUUID() };
  assert.equal((await service.list(alternate, false))[0].status, "confirmed");
  await service.set(1, pid, rows[0], "ignored", 0);
  await poll();
  await poll();
  assert.equal(notices.length, 2);
  assert.equal(db.prepare("SELECT notice FROM publication_feedback").get().notice, "confirmed");
  let retries = 0;
  service.lookup.lookup = async () => { retries++; throw Error("offline"); };
  await poll("publications");
  assert.equal((await list())[0].level, "confirmed");
  advance(0.9);
  await poll();
  assert.equal(retries, 1);
  advance(0.1);
  await poll();
  assert.equal(retries, 2);
  assert.equal(notices.length, 2);
});

test("关联已有正式版，项目只展示正式版，编辑项目保留原文、批注和既有进度，取消关联立即恢复", async t => {
  const { pre, pub, pdf, list, link, record, projects, load, poll, calls } = await setup(t);
  const source = pre(1), target = pub(1), sourcePDF = pdf(source, 10), targetPDF = pdf(target, 0);
  record.data.analyzed = [source.key];
  const backup = structuredClone([sourcePDF.annotations, targetPDF.annotations, source.fields, target.fields, record.data.links]);
  const [row] = await list();
  await Promise.all([link(row), link(row)]);
  assert.deepEqual(source.relatedItems, [target.key]);
  assert.deepEqual(target.relatedItems, [source.key]);
  assert.deepEqual(record.data.publicationPairs, [{ source: source.key, target: target.key }]);
  assert.equal(record.status, "1 篇");
  assert.equal((await list())[0].status, "linked");
  assert.deepEqual(structuredClone((await load()).selection), [ref(target)]);
  await poll("publications");
  assert.equal(calls.length, 0);
  const current = await load();
  await projects.save(1, { ...current, title: "Edited" });
  assert.equal((await load()).allVersions.length, 2);
  assert.deepEqual(record.data.analyzed, [source.key]);
  assert.deepEqual([sourcePDF.annotations, targetPDF.annotations, source.fields, target.fields, record.data.links], backup);
  source.relatedItems = [];
  assert.equal((await load()).selection.length, 2);
  assert.equal((await list())[0].linked, false);
  target.deleted = true;
  assert.deepEqual(structuredClone((await load()).selection), [ref(source)]);
});

test("远端正式版在确认后新建，项目文件写入失败时可重试，不重复入库", async t => {
  const { pre, service, poll, items, list, link, archive, record } = await setup(t);
  const source = pre(1);
  service.lookup.lookup = async () => ({ papers: [online(1)], errors: [] });
  await poll();
  const [row] = await list();
  assert.equal(items.size, 1);
  assert.equal(row.article.id, undefined);
  const save = archive.save;
  archive.save = async () => { throw Error("disk full"); };
  await assert.rejects(link(row), /项目保存失败/);
  assert.equal(items.size, 2);
  assert.equal(record.data.selection.length, 1);
  archive.save = save;
  const added = await link(row);
  assert.equal(items.size, 2);
  const target = items.get(added.id);
  assert.equal(target.itemTypeID, "journalArticle");
  assert.equal(target.fields.DOI, doi(1));
  assert.equal(target.fields.pages, "085154");
  assert.equal(target.fields.extra, "arXiv: " + arxiv(1));
  assert.equal(target.fields.url, "https://doi.org/" + doi(1));
  assert.deepEqual(target.relatedItems, [source.key]);
  assert.deepEqual(record.data.selection, [ref(source), ref(target)]);
});

test("全库回查可以关联项目外的两条记录，不把它们加入当前项目", async t => {
  const { pre, pub, list, link, record } = await setup(t);
  const source = pre(1, false), target = pub(1);
  const [row] = await list(true);
  await link(row);
  assert.deepEqual(source.relatedItems, [target.key]);
  assert.deepEqual(target.relatedItems, [source.key]);
  assert.equal((await list(true))[0].status, "linked");
  assert.equal((await list()).length, 0);
  assert.equal(record.data.selection.length, 0);
});

test("关联前验证项目成员、文库权限、条目标识和 DOI，拒绝跨库或陈旧操作", async t => {
  const { pre, pub, list, lib, link, record, items } = await setup(t);
  const source = pre(1), target = pub(1);
  const [row] = await list();
  target.libraryID = 2;
  await assert.rejects(link(row), /条目已更改/);
  target.libraryID = 1;
  target.fields.DOI = doi(2);
  await assert.rejects(link(row), /标识已变化/);
  target.fields.DOI = doi(1);
  source.deleted = true;
  await assert.rejects(link(row), /条目已更改/);
  source.deleted = false;
  lib.editable = false;
  await assert.rejects(link(row), /不可编辑/);
  lib.editable = true;
  record.data.selection = [];
  await assert.rejects(link(row), /项目成员已更改/);
  assert.deepEqual(source.relatedItems, []);
  assert.deepEqual(target.relatedItems, []);
  assert.equal(items.size, 2);
});

test("远端 DOI 命中本地其他 arXiv 号时降为待核对，拒绝关联", async t => {
  const { pre, pub, service, poll, list, link, record } = await setup(t);
  const source = pre(1);
  service.lookup.lookup = async () => ({ papers: [online(1)], errors: [] });
  await poll();
  const [before] = await list();
  assert.equal(before.status, "confirmed");
  const target = pub(1);
  target.fields.extra = "arXiv: " + arxiv(2);
  // 打开面板后、点击确认前，Zotero 同步进来一条 DOI 相同但预印本号不同的记录。
  await assert.rejects(link(before), /编号冲突/);
  const [row] = await list();
  assert.equal(row.status, "likely");
  assert.equal(row.conflict, true);
  await assert.rejects(link(row), /编号冲突/);
  assert.deepEqual(source.relatedItems, []);
  assert.deepEqual(target.relatedItems, []);
  assert.deepEqual(record.data.selection, [ref(source)]);
});

test("缓存曾确认的 DOI 在来源出现歧义时不能覆盖新的待核实状态", async t => {
  const { pre, service, poll, list } = await setup(t);
  pre(1);
  service.lookup.lookup = async () => ({ papers: [online(1)], errors: [] });
  await poll();
  assert.equal((await list())[0].status, "confirmed");
  service.lookup.lookup = async () => ({ papers: [
    online(1, { level: "likely" }), online(1, { doi: doi(2), level: "likely" })
  ], errors: [] });
  await poll("publications");
  const rows = await list();
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.status === "likely"));
});

test("改题预印本和期刊版原有两条候选，关联后不再重复推荐或计数，解除后两条恢复", async t => {
  const { pre, pub, list, link, api, pid } = await setup(t);
  const source = pre(1), target = pub(1);
  const rank = async () => {
    const { seeds } = await api.project(1, pid);
    return api.rank({ lib: 1, pid }, { modified: 1, materials: "PtBi2", topics: "Fermi arc", vectors: false }, seeds);
  };
  await api.store.upsert(1, online(1, { doi: "", title: "Previous title of an arXiv manuscript" }), "arXiv");
  await api.store.upsert(1, online(1, { arxiv: "" }), "Crossref");
  await rank();
  assert.equal((await api.store.counts(pid, 1)).all, 2);
  await link((await list())[0]);
  assert.equal((await rank()).high, 0);
  const counts = await api.store.counts(pid, 1);
  assert.equal(counts.all, 1);
  assert.equal(counts.inbox, 0);
  const results = await api.store.list(pid, 1, "all");
  assert.equal(results.n, 1);
  assert.equal(results.rows[0].data.doi, target.fields.DOI);
  source.relatedItems = [];
  await rank();
  assert.equal((await api.store.counts(pid, 1)).all, 2);
});
