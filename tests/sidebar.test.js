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
