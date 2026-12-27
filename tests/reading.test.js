const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

function setup() {
  const item = { id: 5, libraryID: 1, key: "TEST", isPDFAttachment: () => true,
    isEditable: () => true, attachmentModificationTime: 22 };
  const full = { key: "1-TEST", stamp: 22, sourceID: 5,
    blocks: Array.from({ length: 100 }, (_, i) => ({ id: "P" + (i + 1) + ".1",
      text: i === 60 ? "Relation I/I₀ using this reference" : "PDF line " + i })) };
  const plugin = {
    sources: { keyOf: () => full.key, read: async () => full },
    citations: { format: content => content },
  };
  const saved = [];
  const Zotero = {
    DeepSeek: plugin,
    Annotations: { saveFromJSON: async (pdf, data) => saved.push({ pdf, data }) },
    DataObjectUtilities: { generateKey: () => "NEW" },
    Items: { get: () => item, getByLibraryAndKey: () => null },
  };
  const env = { Zotero };
  runInNewContext(readFileSync(join(__dirname, "../content/reading.js"), "utf8"), env);
  const read = env.DeepSeekReading;
  const annotation = { position: { pageIndex: 60, rects: [[10, 20, 70, 50]] },
    pageLabel: "61", sortIndex: "00060|000001|00001" };
  return { plugin, read, annotation, saved, item, full, Zotero };
}

test("术语和公式提示不同，展示简洁，引用选段坐标为只读快照", async () => {
  const { read, annotation } = setup();
  const term = await read.question(5, "term", "GIS", annotation);
  const formula = await read.question(5, "formula", "I/I₀", annotation);
  assert.match(term.content, /定义/);
  assert.match(formula.content, /变量.*物理意义.*推导步骤/);
  assert.equal(read.display(formula), "公式解析 · 第 61 页\nI/I₀");
  annotation.position.rects[0][0] = 60;
  assert.equal(formula.selection.position.rects[0][0], 10);
  assert.equal((await read.question(5, "passage", "文本", {})).selection, undefined);
});

test("长篇论文补入选段前后文，禁止重复段落，文件变化拒绝沿用", async () => {
  const { read, annotation, plugin, item, full } = setup();
  const { selection } = await read.question(5, "formula", "I/I₀", annotation);
  const excerpt = { blocks: [full.blocks[1], full.blocks[59]], sourceLabel: "正文节选" };
  const context = await read.withSelection(plugin, item, excerpt, selection, 5000);
  assert.match(context.fulltext, /\[P61.1\] Relation I\/I₀/);
  assert.match(context.fulltext, /\[P62.1\]/);
  assert.equal(context.blocks.filter(b => b.id === "P60.1").length, 1);
  assert.ok(context.blocks.length < 12);
  item.attachmentModificationTime++;
  await assert.rejects(read.withSelection(plugin, item, excerpt, selection), /已改变/);
});

test("批注使用原页与位置，新建高亮并保留原文，禁止损坏坐标、过期附件与同键覆盖", async () => {
  const { read, annotation, plugin, item, saved, Zotero } = setup();
  const { selection } = await read.question(5, "formula", "I/I₀", annotation);
  const answer = { role: "assistant", content: "相对强度" };
  const save = () => read.annotate(plugin, 5, selection, answer);
  assert.equal(saved.length, 0);
  await save();
  assert.equal(saved[0].pdf, item);
  assert.equal(saved[0].data.type, "highlight");
  assert.equal(saved[0].data.position.pageIndex, 60);
  assert.equal(saved[0].data.text, "I/I₀");
  assert.match(saved[0].data.comment, /相对强度/);
  Zotero.Items.getByLibraryAndKey = () => ({});
  await assert.rejects(save(), /新的批注/);
  item.attachmentModificationTime++;
  await assert.rejects(save(), /选区/);
  item.attachmentModificationTime--;
  selection.position.rects[0][0] = NaN;
  await assert.rejects(save(), /选区/);
  assert.equal(saved.length, 1);
});

test("选区从阅读器隔离窗口复制，无须调用页面数组的高阶方法", () => {
  const { read, annotation } = setup();
  const raw = annotation.position;
  raw.rects.map = raw.rects.every = raw.rects[0].every = () => { throw Error("privileged callback"); };
  const copy = read.position(raw);
  assert.equal(copy.rects[0][0], 10);
  assert.notEqual(copy.rects, raw.rects);
});
