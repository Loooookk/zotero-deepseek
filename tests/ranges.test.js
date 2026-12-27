const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const source = readFileSync(join(__dirname, "../content/windows/ranges.js"), "utf8");
function setup() {
  const prefs = new Map(), items = new Map(), files = new Map();
  const api = { setPref: (key, val) => prefs.set(key, val), getPref: key => prefs.get(key) };
  let n = 0;
  const archive = {
    async list(kind, libraryID) { return [...files.values()].filter(g => g.libraryID === libraryID); },
    async load(kind, libraryID, id) { return files.get(libraryID + "-" + id); },
    async save(kind, libraryID, { id, title, status, updatedAt, data }) {
      assert.equal(kind, "group");
      if (id) assert.equal((await this.load(kind, libraryID, id)).updatedAt, updatedAt);
      const header = { libraryID, id: id || "g" + n, title, status, updatedAt: ++n };
      files.set(libraryID + "-" + header.id, { ...header, data });
      return header;
    },
    async remove(kind, libraryID, id, updatedAt) {
      const file = await this.load(kind, libraryID, id);
      assert.equal(file.updatedAt, updatedAt);
      files.delete(libraryID + "-" + id);
    },
  };
  const Zotero = {
    Libraries: { get: () => ({ waitForDataLoad: async () => {} }) },
    Items: {
      get: id => items.get(id),
      getByLibraryAndKey: (library, key) => [...items.values()].find(i => i.libraryID === library && i.key === key),
    },
  };
  const ctx = { Zotero };
  runInNewContext(source, ctx);
  const Store = ctx.ZDSRangeStore;
  const group = (library = 1) => new Store({ api, archive }, library);
  const add = (id, libraryID = 1, key = "ID" + id) => {
    items.set(id, { id, key, libraryID, isRegularItem: () => true, isPDFAttachment: () => false });
    return { id, key };
  };
  return { group, items, add, prefs, Store };
}

test("树菜单按深度保留同名分类及含斜杠的名称，路径搜索支持全角和化学式", () => {
  const { Store } = setup();
  const folder = (key, label, depth) => [key, { folder: { key, label, depth } }];
  const rows = Store.tree(new Map([
    ["pick", { label: "选择多篇" }], folder("A", "区域 / 森林", 0),
    folder("B", "区域 / 森林 / CaCl₂", 1), folder("C", "区域 / 森林 / CaCl₂ / GIS", 2),
    folder("D", "高山", 0), folder("E", "高山 / GIS", 1),
  ]));
  assert.deepEqual(Array.from(rows, r => r.name), ["区域 / 森林", "CaCl₂", "GIS", "高山", "GIS"]);
  assert.deepEqual([...rows[2].ancestors], ["A", "B"]);
  assert.deepEqual([...rows[4].ancestors], ["D"]);
  assert.ok(rows[0].hasChildren && rows[1].hasChildren && !rows[2].hasChildren);
  assert.ok(Store.matches(rows[2].label, "  ＧＩＳ cacl2  "));
  assert.ok(!Store.matches(rows[4].label, "区域 gis"));
});

test("收藏与最近使用按文库保存，去重、限制最近十个，偏好损坏时仍能打开", () => {
  const { group, prefs } = setup();
  const s = group();
  for (let i = 0; i < 15; i++) s.remember("A" + i);
  s.remember("A10");
  s.remember("B", true);
  assert.equal(group().recent.length, 10);
  assert.deepEqual([...group().recent].slice(0, 2), ["A10", "A14"]);
  assert.equal(group().recent.filter(k => k === "A10").length, 1);
  assert.deepEqual([...group().favorites], ["B"]);
  assert.equal(group(2).recent.length + group(2).favorites.length, 0);
  s.remember("B", true);
  assert.equal(group().favorites.length, 0);
  prefs.set("ranges.1.recent", "{");
  assert.equal(group().recent.length, 0);
});

test("文献组持久化只存条目键和本机 ID，重命名及编辑仍用原组 ID", async () => {
  const { group, add } = setup();
  const a = add(1), b = add(2);
  const saved = await group().save("  土壤  ", [{ ...a, title: "不应保存" }, b]);
  assert.equal(saved.title, "土壤");
  assert.equal(saved.status, "2 篇");
  assert.equal((await group(2).list()).length, 0);
  const restored = await group().load(saved.id);
  assert.equal(restored.missing, 0);
  assert.deepEqual(Object.keys(restored.data.selection[0]).sort(), ["id", "key"]);
  assert.deepEqual(Array.from(restored.selection, i => i.key), ["ID1", "ID2"]);
  await assert.rejects(group().save("土壤", [b]), /同名/);
  const updated = await group().save("森林", [b], restored);
  assert.equal(updated.id, saved.id);
  assert.equal(updated.status, "1 篇");
  assert.equal((await group().list()).length, 1);
  await group().remove(updated.id, updated.updatedAt);
  assert.equal((await group().list()).length, 0);
  await assert.rejects(group().load(updated.id), /不可用/);
});

test("按稳定键找回本机编号变化的文献，提示已删除成员，禁止跨文库复用同名键", async () => {
  const { group, add, items } = setup();
  const a = add(1), b = add(2), c = add(3);
  const saved = await group().save("实验", [a, b, c]);
  items.delete(1);
  const replacement = add(4, 1, a.key);
  add(1, 1, "DIFFERENT");
  items.get(2).deleted = true;
  items.delete(3);
  const other = add(3, 2, c.key);
  const restored = await group().load(saved.id);
  assert.equal(restored.missing, 2);
  assert.deepEqual(Array.from(restored.selection, i => i.id), [replacement.id]);
  await assert.rejects(group().save("测试", [other]), /失效/);
  await assert.rejects(group().save("测试", [a]), /失效/);
  await assert.rejects(group().save("测试", [b]), /失效/);
  await assert.rejects(group().save(" ", [replacement]), /名称/);
  await assert.rejects(group(2).save("测试", [other], restored), /同一文库/);
});
