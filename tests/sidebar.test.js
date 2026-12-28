const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

function setup() {
  const prefs = new Map();
  const Zotero = {
    Prefs: { get: key => prefs.get(key), set: (key, value) => prefs.set(key, value) },
    getMainWindows: () => { throw Error("不应尝试显示隐藏的问答栏"); },
  };
  const sandbox = { Zotero };
  runInNewContext(readFileSync(join(__dirname, "../content/sidebar.js"), "utf8"), sandbox);
  const create = () => {
    const sidebar = new sandbox.DeepSeekSidebar({});
    sidebar.paneID = "test\\@example\\.com-paper-chat";
    return sidebar;
  };
  return { create, prefs, Zotero };
}

test("侧栏按阅读器和文献库分别记住显隐，恢复默认只作用于当前范围", () => {
  const { create } = setup();
  const layout = create();
  assert.equal(layout.options("reader").length, 7);
  assert.equal(layout.options("library").length, 8);
  assert.equal(layout.hidden("reader").length, 0);
  layout.setHidden("reader", ["abstract", "notes", "info", "info", "unknown"]);
  layout.setHidden("library", ["notes"]);
  const next = create();
  assert.deepEqual([...next.hidden("reader")], ["info", "abstract"]);
  assert.deepEqual([...next.hidden("library")], ["notes"]);
  next.setHidden("reader", []);
  assert.equal(create().hidden("reader").length, 0);
  assert.deepEqual([...create().hidden("library")], ["notes"]);
});

test("拒绝隐藏全部栏目，损坏的偏好回退到初始布局且不改写原值", () => {
  const { create, prefs } = setup();
  const layout = create();
  const all = layout.options("reader").map(row => row.id);
  assert.throws(() => layout.setHidden("reader", all), /保留/);
  assert.throws(() => layout.setHidden("other", ["info"]), /无效/);
  assert.equal(prefs.size, 0);
  for (const raw of ["{", "null", JSON.stringify(all)]) {
    prefs.set(layout.pref("reader"), raw);
    assert.equal(create().hidden("reader").length, 0);
    assert.equal(prefs.get(layout.pref("reader")), raw);
  }
});

test("所有窗口同步隐藏栏目及导航图标，隐藏插件后通过独立窗口提问", () => {
  const { create } = setup();
  const layout = create();
  const styles = [{}, {}];
  for (const style of styles) layout.documents.set({}, { layout: style });
  layout.setHidden("reader", ["chat", "abstract"]);
  for (const style of styles) {
    assert.match(style.textContent, /zotero-context-pane-sidenav/);
    assert.match(style.textContent, /item-details\[tabType="reader"\]/);
    assert.match(style.textContent, /data-pane="abstract"/);
    assert.doesNotMatch(style.textContent, /zotero-view-item-sidenav|context-notes/);
  }
  assert.equal(layout.show("tab", 18), null);
  layout.setHidden("reader", []);
  for (const style of styles) assert.equal(style.textContent, "");
});

test("偏好写入失败时保留正在使用的布局", () => {
  const { create, Zotero } = setup();
  const layout = create();
  layout.setHidden("reader", ["info"]);
  Zotero.Prefs.set = () => { throw Error("不可写"); };
  assert.throws(() => layout.setHidden("reader", ["chat"]), /不可写/);
  assert.deepEqual([...layout.hidden("reader")], ["info"]);
});

test("阅读器问答按容器及标题高度伸缩，不跟随外层滚动或内容变化，卸载后移除监听", () => {
  const sidebar = setup().create();
  const details = { tabType: "reader" }, viewport = { clientHeight: 1210 }, header = {};
  const position = { top: 300, inset: 41.25, width: 402 };
  const pane = { parentElement: viewport, getBoundingClientRect: () => position };
  const section = { parentElement: pane, querySelector: sel => sel === ".head" ? header : null };
  const observed = new Set();
  let refresh, destroyed = false;
  const win = {
    ResizeObserver: class {
      constructor(callback) { refresh = callback; }
      observe(element) { observed.add(element); }
      disconnect() { observed.clear(); }
    },
    getComputedStyle: () => ({ paddingBottom: "4px", borderBottomWidth: "1px" }),
  };
  const writes = [];
  const panel = {
    isConnected: true,
    getBoundingClientRect: () => ({ top: position.top + position.inset, width: position.width }),
    style: {
      getPropertyValue: () => writes.at(-1),
      setProperty(name, val) {
        assert.equal(name, "--zds-reader-height");
        writes.push(val);
      },
    },
  };
  const body = {
    ownerDocument: { defaultView: win },
    closest: sel => ({ "item-details": details, ".zotero-view-item": viewport, "collapsible-section": section })[sel],
    querySelector: sel => sel === ".zds-panel" ? panel : null,
  };
  sidebar.plugin.chatUI = { mount: () => ({ destroy() { destroyed = true; } }) };
  const ui = sidebar.mount(body, 17);
  assert.equal(sidebar.mount(body, 17), ui);
  assert.deepEqual([...observed], [viewport, header]);
  refresh();
  assert.deepEqual(writes, ["1163px"]);
  position.top = -350;
  refresh();
  assert.equal(writes.length, 1);
  position.width = 0;
  viewport.clientHeight = 620;
  refresh();
  assert.equal(writes.length, 1);
  position.width = 350;
  position.inset = 50;
  refresh();
  assert.equal(writes.at(-1), "565px");
  viewport.clientHeight = 180;
  refresh();
  assert.equal(writes.at(-1), "280px");
  sidebar.unmount(body);
  assert.equal(observed.size, 0);
  assert.ok(destroyed);
});

test("文库、无宿主窗口、未知容器继续使用原布局", () => {
  const sidebar = setup().create();
  for (const details of [null, { tabType: "library" }, { tabType: "reader" }]) {
    const body = { closest: sel => sel === "item-details" ? details : null, querySelector: () => null };
    assert.equal(sidebar.fitReader(body), undefined);
  }
});
