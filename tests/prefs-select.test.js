const test = require("node:test");
const assert = require("node:assert/strict");
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const content = join(__dirname, "../content");
const read = file => readFileSync(join(content, file), "utf8");
const sandbox = {};
for (const file of ["select-menu.js", "edit-menu.js"]) runInNewContext(read(file), sandbox, { filename: file });

// 使用 Node 的事件、AbortSignal 和真实菜单脚本。DOM 变动由测试显式投递，坐标均为 CSS 像素。
class Observer {
  constructor(receive) { this.receive = receive; }
  observe(root) { this.root = root; }
  disconnect() { this.root = null; }
  change(target, addedNodes = [], removedNodes = []) {
    this.receive([{ type: "childList", target, addedNodes, removedNodes }]);
  }
}

class Element extends EventTarget {
  constructor(ownerDocument, localName) {
    super();
    Object.assign(this, { ownerDocument, localName, nodeType: 1, value: "", className: "",
      children: [], dataset: {}, style: {}, attrs: {}, hidden: false, disabled: false, scrollTop: 0 });
  }
  classList = {
    add: name => { this.className += " " + name; },
    remove: name => { this.className = this.className.split(" ").filter(x => x !== name).join(" "); },
  };
  get options() { return this.children; }
  get selectedOptions() { return this.options.filter(o => o.selected); }
  get selected() { return this.value === this.parentElement.value; }
  get index() { return this.parentElement.children.indexOf(this); }
  set selectedIndex(index) { this.value = this.options[index].value; }
  get nextElementSibling() { return this.parentElement.children[this.index + 1]; }
  get isConnected() { return this.ownerDocument.contains(this); }
  get offsetTop() { return this.index * 30; }
  get offsetHeight() { return 30; }
  get clientHeight() { return 202; }
  getBoundingClientRect() { return this.rect || { left: 12, top: 50, bottom: 84, width: 196, height: 202 }; }
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return this.attrs[k]; }
  removeAttribute(k) { delete this.attrs[k]; }
  matches(selectors) {
    return selectors.split(",").some(s => s === this.localName || (s === ":disabled" && this.disabled) ||
      (s === "dialog[open]" && this.localName === "dialog" && this.open) || (s === "[inert]" && this.inert));
  }
  closest(s) { return this.matches(s) ? this : this.parentElement?.closest(s); }
  contains(node) { return this === node || this.children.some(c => c.contains(node)); }
  querySelectorAll(s) { return this.children.flatMap(c => [...(c.matches(s) ? [c] : []), ...c.querySelectorAll(s)]); }
  append(...nodes) {
    for (const node of nodes) {
      if (typeof node === "string") { this.textContent = node; continue; }
      node.parentElement = this;
      this.children.push(node);
    }
  }
  after(node) {
    node.remove();
    node.parentElement = this.parentElement;
    this.parentElement.children.splice(this.index + 1, 0, node);
  }
  remove() {
    if (this.parentElement) this.parentElement.children.splice(this.index, 1);
    this.parentElement = null;
  }
  replaceChildren(...nodes) { for (const child of [...this.children]) child.remove(); this.append(...nodes); }
  focus() { this.ownerDocument.activeElement = this; }
  click() { this.dispatchEvent(new Event("click")); }
  key(key) { fire(this, this, "keydown", { key }); }
}

function fire(root, target, type, props = {}) {
  const event = Object.assign(new Event(type, { cancelable: true }), props);
  // EventTarget 没有 DOM 祖先，直接在注册监听的根节点模拟捕获到的目标。
  Object.defineProperty(event, "target", { value: target });
  root.dispatchEvent(event);
  return event.defaultPrevented;
}

function setup() {
  const doc = new Element(null, "document");
  const win = doc.defaultView = Object.assign(new EventTarget(), {
    Event, AbortController, MutationObserver: Observer, innerWidth: 790, innerHeight: 690,
    navigator: { platform: "Win32" },
  });
  doc.createElementNS = (_, tag) => new Element(doc, tag);
  doc.documentElement = { clientWidth: win.innerWidth, clientHeight: win.innerHeight };
  function add(parent, tag, data = {}) {
    const node = Object.assign(new Element(doc, tag), data);
    parent.append(node);
    return node;
  }
  doc.body = add(doc, "body");
  const panel = add(doc.body, "section");
  return { doc, win, panel, add };
}

test("设置窗口只有一份菜单，越过底边向上展开，靠右收进窗口，操作型选择后回到提示文字", () => {
  const { doc, panel, add } = setup();
  function action(id, values) {
    const source = add(panel, "select", { id });
    source.dataset.action = "true";
    add(source, "option", { textContent: id });
    for (const value of values) add(source, "option", { value, textContent: value });
    return source;
  }
  const profile = action("add-profile", ["DeepSeek", "Ollama 本地模型", "自定义兼容接口"]);
  const model = action("model-list", ["deepseek-chat", "deepseek-reasoner", "deepseek-v4-pro"]);
  const picker = new sandbox.ZDSSelect(doc);
  const menu = picker.menu;
  assert.match(profile.className, /zds-select-source/);
  assert.match(model.className, /zds-select-source/);
  const first = profile.nextElementSibling, second = model.nextElementSibling;
  first.rect = { left: 12, top: 570, bottom: 604, width: 195 };
  second.rect = { left: 658, top: 285, bottom: 319, width: 100 };
  first.click();
  assert.equal(menu.style.top, "364px");
  assert.deepEqual(menu.children.map(e => e.textContent), ["DeepSeek", "Ollama 本地模型", "自定义兼容接口"]);
  second.click();
  assert.equal(doc.body.children.filter(e => e.getAttribute("role") === "listbox").length, 1);
  assert.deepEqual(menu.children.map(e => e.textContent), ["deepseek-chat", "deepseek-reasoner", "deepseek-v4-pro"]);
  assert.equal(menu.style.left, "586px");
  assert.equal(menu.style.top, "323px");
  assert.equal(first.getAttribute("aria-expanded"), "false");
  const changes = [];
  model.addEventListener("input", () => changes.push(model.value));
  model.addEventListener("change", () => { changes.push(model.value); model.value = ""; });
  menu.children[1].click();
  assert.deepEqual(changes, ["deepseek-reasoner", "deepseek-reasoner"]);
  assert.equal(second.textContent, "model-list");
  assert.equal(menu.isConnected, false);
  assert.equal(menu.children.length, 0);
});

test("文献选择弹窗动态插入长分类列表，单列菜单在对话框内滚动，移除弹窗时注销", () => {
  const { doc, panel, add } = setup();
  const other = add(doc.body, "select");
  const picker = new sandbox.ZDSSelect(panel);
  const dialog = add(panel, "dialog", { open: true });
  const folder = add(dialog, "select", { id: "pp-folder" });
  add(folder, "option", { textContent: "全部分类" });
  for (let i = 1; i <= 80; i++) add(folder, "option", { value: String(i), textContent: "材料体系 / 超导体系 / " + i });
  picker.observer.change(panel, [dialog]);
  picker.sync();
  const button = folder.nextElementSibling;
  assert.equal(button.id, "pp-folder-trigger");
  assert.equal(dialog.querySelectorAll("button").length, 1);
  assert.equal(other.nextElementSibling, undefined);
  button.key("Enter");
  assert.equal(picker.menu.parentElement, dialog);
  assert.equal(picker.menu.children.length, 81);
  assert.equal(picker.menu.style.maxHeight, "320px");
  button.key("End");
  assert.ok(picker.menu.scrollTop > 0);
  fire(doc, picker.menu, "scroll");
  button.key("Enter");
  assert.equal(folder.value, "80");
  button.click();
  button.key("Home");
  button.key("Escape");
  assert.equal(folder.value, "80");
  button.click();
  picker.menu.children[0].click();
  assert.equal(folder.value, "");
  assert.equal(button.textContent, "全部分类");
  button.click();
  dialog.remove();
  picker.observer.change(panel, [], [dialog]);
  assert.equal(picker.menu.parentElement, null);
  assert.equal(button.parentElement, null);
  assert.equal(picker.triggers.size, 0);
});

test("重新加载选项和隐藏禁用时同步，失焦、外部点击、滚动和卸载时关闭", () => {
  const { doc, win, panel, add } = setup();
  const picker = new sandbox.ZDSSelect(panel);
  const model = add(panel, "select");
  const old = add(model, "option", { value: "old" });
  picker.observer.change(panel, [model]);
  const button = model.nextElementSibling;
  button.click();
  old.remove();
  const fresh = add(model, "option", { value: "fresh", textContent: "新模型" });
  picker.observer.change(model, [fresh], [old]);
  assert.equal(picker.menu.hidden, true);
  for (const prop of ["hidden", "disabled"]) {
    model[prop] = true;
    picker.observer.receive([{ type: "attributes", target: model }]);
    assert.equal(button[prop], true);
    model[prop] = false;
    picker.sync();
  }
  button.key(" ");
  button.key("Enter");
  assert.equal(model.value, "fresh");
  for (const [node, event] of [[win, "resize"], [win, "blur"], [doc, "pointerdown"], [doc, "scroll"]]) {
    button.click();
    assert.equal(picker.menu.children.length, 1);
    node.dispatchEvent(new Event(event));
    assert.equal(picker.menu.hidden, true);
    assert.equal(button.getAttribute("aria-expanded"), "false");
  }
  button.click();
  picker.destroy();
  assert.equal(picker.observer.root, null);
  assert.equal(picker.menu.isConnected, false);
  assert.doesNotMatch(model.className, /zds-select-source/);
});

function editor() {
  const { doc, panel, add } = setup();
  const editing = new sandbox.ZDSEditMenu(panel);
  const dialog = add(panel, "dialog", { open: true });
  const field = add(dialog, "textarea", { value: "研究进度", selectionStart: 0, selectionEnd: 2 });
  const commands = [];
  field.focus();
  field.controllers = { getControllerForCommand: () => ({
    isCommandEnabled: () => true, doCommand: command => commands.push(command),
  }) };
  field.select = () => commands.push("selectAll");
  const key = (key, props) => fire(panel, field, "keydown", { key, ...props });
  return { doc, panel, add, dialog, field, editing, commands, key };
}

test("编辑快捷键只交给当前编辑器，输入法和已失焦、禁用、只读或已移除的控件不接收粘贴", () => {
  const { field, panel, commands, key, editing } = editor();
  for (const letter of "acxv") assert.ok(key(letter, { ctrlKey: true }));
  key("Insert", { shiftKey: true });
  assert.deepEqual(commands, ["selectAll", "cmd_copy", "cmd_cut", "cmd_paste", "cmd_paste"]);
  assert.equal(key("v", { ctrlKey: true, isComposing: true }), false);
  panel.focus();
  key("v", { ctrlKey: true });
  field.focus();
  field.disabled = true;
  key("v", { ctrlKey: true });
  field.disabled = false;
  field.readOnly = true;
  key("v", { ctrlKey: true });
  field.readOnly = false;
  field.remove();
  key("v", { ctrlKey: true });
  assert.equal(commands.length, 5);
  editing.destroy();
  assert.equal(key("v", { ctrlKey: true }), false);
});

test("右键保留选区，菜单挂在模态框内，点击、键盘和关闭各执行一次", () => {
  const { doc, field, panel, dialog, commands, key, editing } = editor();
  assert.ok(fire(panel, field, "mousedown", { button: 2 }));
  assert.ok(fire(panel, field, "contextmenu", { clientX: 780, clientY: 680 }));
  assert.equal(editing.menu.parentElement, dialog);
  assert.equal(editing.menu.style.left, "588px");
  assert.equal(editing.menu.style.top, "482px");
  editing.items.find(el => el.dataset.command === "copy").click();
  assert.deepEqual(commands, ["cmd_copy"]);
  assert.equal(editing.menu, null);
  key("F10", { shiftKey: true });
  key("End");
  key("ArrowUp");
  key("Enter");
  assert.deepEqual(commands, ["cmd_copy", "cmd_paste"]);
  for (const [node, event] of [[doc, "pointerdown"], [field, "blur"], [dialog, "close"]]) {
    key("ContextMenu");
    assert.ok(editing.menu.isConnected);
    node.dispatchEvent(new Event(event));
    assert.equal(editing.menu, null);
  }
});

test("密码框仅显示粘贴及全选，普通文本编辑器在无 controller 时采用 Gecko 编辑接口", () => {
  const { add, panel, dialog, field, commands, editing } = editor();
  const password = add(dialog, "input", { type: "password", selectionStart: 0, selectionEnd: 3, controllers: field.controllers });
  password.focus();
  fire(panel, password, "keydown", { key: "c", ctrlKey: true });
  fire(panel, password, "contextmenu");
  assert.deepEqual(editing.menu.children.map(e => e.dataset.command), ["paste", "selectAll"]);
  editing.items[0].click();
  assert.deepEqual(commands, ["cmd_paste"]);
  const search = add(dialog, "input", { type: "search", selectionStart: 0, selectionEnd: 1, editor: { copy: () => commands.push("editor.copy") } });
  search.focus();
  fire(panel, search, "keydown", { key: "c", ctrlKey: true });
  assert.equal(commands.at(-1), "editor.copy");
  const checkbox = add(dialog, "input", { type: "checkbox" });
  assert.equal(fire(panel, checkbox, "contextmenu"), false);
});

test("逐个检查插件窗口的脚本及样式接入，包含动态控件、侧栏、独立问答和阅读器", () => {
  const windows = readdirSync(join(content, "windows")).filter(name => name.endsWith(".xhtml"));
  for (const name of windows) {
    const page = read("windows/" + name);
    const scripts = Array.from(page.matchAll(/<script src="chrome:\/\/zdsfinal\/content\/([^"]+)"/g), m => m[1]);
    const sources = scripts.map(read).join("\n");
    assert.doesNotMatch(page + sources, /<datalist\b|createElement\("datalist"\)/, name);
    if (name === "qa.xhtml") {
      assert.match(page, /content\/chat\.css/);
      assert.match(sources, /chatUI\.mount\(/);
      continue;
    }
    // 纯展示窗口和只有布局复选框的窗口不需要编辑菜单。
    const code = sources.replace(/const (\w+) = document\.createElement\("input"\);\s*\1\.type = "checkbox";/g, "");
    if (!/<(select|input|textarea)\b/.test(page) && !/["'](select|input|textarea)["']/.test(code)) continue;
    for (const type of ["select", "edit"]) {
      assert.ok(page.includes("content/" + type + "-menu.css"), name);
      assert.ok(scripts.includes(type + "-menu.js"), name);
      assert.ok(scripts.indexOf(type + "-menu.js") < scripts.indexOf("windows/controls.js"), name);
    }
  }
  const chat = read("chat-ui.js");
  for (const type of ["select", "edit"]) {
    assert.ok(read("../bootstrap.js").includes("content/" + type + "-menu.js"));
    assert.ok(read("windows/qa.xhtml").includes("content/" + type + "-menu.css"));
    assert.ok(read("sidebar.js").includes('"' + type + '-menu.css"'));
  }
  for (const type of ["ZDSSelect", "ZDSEditMenu"]) {
    assert.ok(read("windows/controls.js").includes("new " + type + "(document)"));
    assert.ok(chat.includes("new " + type + "(root)"));
  }
  assert.doesNotMatch(read("reader-popup.js"), /["']select["']/);
  assert.match(read("sidebar.js"), /\?v=.*this\.plugin\.version/);
});

test("热更新或样式尚未加载时原始下拉框不可见，卸载时恢复", () => {
  const { doc, add } = setup();
  const field = add(doc.body, "select");
  field.style.display = "inline-block";
  const picker = new sandbox.ZDSSelect(doc);
  assert.equal(field.style.display, "none");
  picker.destroy();
  assert.equal(field.style.display, "inline-block");
});
