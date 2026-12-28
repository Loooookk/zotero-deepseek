const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

function setup() {
  const events = [], drawings = [];
  const item = { id: 82, key: "1-AAA", isPDFAttachment: () => true, attachmentModificationTime: 88,
    getFilePathAsync: async () => "local.pdf" };
  const ref = { sourceID: item.id, key: item.key, stamp: 88 };
  const page = {
    getViewport({ scale }) { return { width: 480 * scale, height: 640 * scale }; },
    render(options) {
      drawings.push(options);
      return { promise: Promise.resolve(), cancel() { events.push("cancel"); } };
    },
    cleanup() { events.push("cleanup"); },
  };
  const pdf = { numPages: 2, async getPage(number) { events.push("page " + number); return page; } };
  const lib = { GlobalWorkerOptions: {}, getDocument(options) {
    assert.equal(options.isEvalSupported, false);
    assert.equal(options.enableXfa, false);
    assert.equal(options.data[0], 37);
    assert.equal(options.url, undefined);
    return { promise: Promise.resolve(pdf), async destroy() { events.push("destroy"); } };
  } };
  const browser = {
    contentWindow: { location: {}, pdfjsLib: lib, document: { createElement(tag) {
      assert.equal(tag, "canvas");
      return { getContext(type) { return { type }; }, toDataURL(mime) {
        events.push([mime, this.width, this.height]);
        return "data:image/jpeg;base64,YQ==";
      } };
    } } },
    setAttribute(key, value) {
      this[key] = value;
      if (key === "src") this.contentWindow.location.href = value;
    },
    remove() { events.push("remove"); this.isConnected = false; },
  };
  const main = { Cu: { cloneInto: x => x, waiveXrays: x => x },
    document: { createXULElement(tag) { assert.equal(tag, "browser"); return browser; },
      documentElement: { appendChild(b) { assert.equal(b, browser); b.isConnected = true; } } } };
  const ctx = { setTimeout, clearTimeout,
    Zotero: { getMainWindow: () => main, Items: { get: id => id === item.id ? item : null } },
    IOUtils: { async read(name) { assert.equal(name, "local.pdf"); events.push("read"); return Uint8Array.of(37); } } };
  for (const script of ["vision", "visual-pdf"]) {
    runInNewContext(readFileSync(join(__dirname, "../content", script + ".js"), "utf8"), ctx);
  }
  const plugin = { sources: { keyOf: i => i.key } };
  plugin.vision = new ctx.DeepSeekVision(plugin);
  return { engine: new ctx.DSVisualPDF(plugin), ref, item, events, drawings, browser, lib, page, pdf };
}

test("图文分析只用本地附件和内置 PDF.js，禁用注释并按长边输出 JPEG", async () => {
  const { engine, ref, browser, lib, events, drawings } = setup();
  const doc = await engine.open(ref);
  assert.equal(doc.count, 2);
  assert.equal(browser.type, "content");
  assert.equal(browser.hidden, "true");
  assert.match(browser.src, /^resource:\/\/zotero\/reader\/pdf\/web\/viewer\.html\?file=$/);
  assert.match(lib.GlobalWorkerOptions.workerSrc, /^resource:\/\/zotero\//);
  for (const [quality, edge] of [["auto", 1560], ["low", 1050], ["high", 2200]]) {
    assert.match(await doc.render(2, quality), /^data:image\/jpeg;/);
    assert.deepEqual(events.at(-2), ["image/jpeg", Math.round(edge * .75), edge]);
    assert.equal(drawings.at(-1).annotationMode, 0);
    assert.equal(drawings.at(-1).intent, "print");
  }
  await doc.close();
  await doc.close();
  assert.equal(events.filter(name => name === "destroy").length, 1);
  assert.equal(browser.isConnected, false);
  await assert.rejects(doc.render(1), /关闭/);
});

test("无本地文件、附件已替换、无效页码或渲染时 PDF 发生变化均不得交付页面", async () => {
  const { engine, ref, item, page, events } = setup();
  await assert.rejects(engine.open({ ...ref, key: "1-OTHER" }), /移动/);
  await assert.rejects(engine.open({ ...ref, stamp: 45 }), /移动/);
  const path = item.getFilePathAsync;
  item.getFilePathAsync = async () => false;
  await assert.rejects(engine.open(ref), /本地/);
  item.getFilePathAsync = path;
  assert.deepEqual(events, []);
  const doc = await engine.open(ref);
  for (const i of [0, 3, 1.5, NaN]) await assert.rejects(doc.render(i), /页码/);
  const render = page.render;
  page.render = options => { item.attachmentModificationTime++; return render(options); };
  await assert.rejects(doc.render(2), /移动/);
  await doc.close();
});

test("读取中取消或 PDF 页面异常均释放文档与隐藏窗口", async () => {
  const { engine, ref, lib, events, page } = setup();
  const init = lib.getDocument;
  const stop = new AbortController();
  lib.getDocument = options => {
    const loader = init(options);
    queueMicrotask(() => stop.abort());
    return { ...loader, promise: new Promise(() => {}) };
  };
  await assert.rejects(engine.open(ref, stop.signal), /停止/);
  assert.deepEqual(events, ["read", "destroy", "remove"]);
  lib.getDocument = init;
  const doc = await engine.open(ref);
  page.getViewport = () => ({ width: NaN, height: 600 });
  await assert.rejects(doc.render(1), /尺寸/);
  await doc.close();
  assert.deepEqual(events.slice(-2), ["destroy", "remove"]);
});

test("单页渲染可独立停止并回收画布，其余页面仍可正常生成", async () => {
  const { engine, ref, page, events } = setup();
  const stop = new AbortController();
  const doc = await engine.open(ref);
  const render = page.render;
  page.render = () => {
    queueMicrotask(() => stop.abort());
    return { promise: new Promise(() => {}), cancel() { events.push("cancel"); } };
  };
  await assert.rejects(doc.render(1, "auto", stop.signal), /停止/);
  assert.deepEqual(events.slice(-2), ["cancel", "cleanup"]);
  page.render = render;
  assert.match(await doc.render(2), /^data:image\/jpeg;/);
  await doc.close();
});
