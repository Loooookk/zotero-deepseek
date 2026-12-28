/* Zotero 的独立 XHTML 窗口没有主窗口的编辑命令集。把命令限制在当前控件，
 * 交由 Gecko 处理选区、剪贴板、撤销栈和 input 事件，不在脚本中读取正文或密钥。 */
var ZDSEditMenu = class {
  static actions = [
    ["undo", "撤销", "Z"], ["redo", "重做", "Y"],
    ["cut", "剪切", "X"], ["copy", "复制", "C"], ["paste", "粘贴", "V"],
    ["selectAll", "全选", "A"],
  ];

  constructor(root) {
    this.root = root;
    this.doc = root.ownerDocument || root;
    this.win = this.doc.defaultView;
    this.lifetime = new this.win.AbortController();
    const options = { capture: true, signal: this.lifetime.signal };
    root.addEventListener("mousedown", event => {
      const field = this.field(event);
      // 防止右键按下先折叠已有选区。没有选区时允许浏览器定位插入点。
      if (event.button === 2 && field && this.selected(field)) event.preventDefault();
    }, options);
    root.addEventListener("contextmenu", event => {
      const field = this.field(event);
      if (!field || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      this.open(field, event.clientX, event.clientY);
    }, options);
    root.addEventListener("keydown", event => this.key(event), options);
    this.win.addEventListener("unload", () => this.destroy(), options);
  }

  destroy() {
    this.close();
    this.lifetime.abort();
  }

  field(event) {
    const target = event.target;
    if (!target?.matches?.("textarea,input") || target.matches(":disabled") || target.closest("[inert]")) return null;
    // 日期控件由 Gecko 分段编辑，保留内置日期选择器。复选框等不应显示文本命令。
    return target.localName === "textarea" || /^(text|search|url|email|tel|number|password)$/.test(target.type)
      ? target : null;
  }

  selected(field) {
    if (field.selectionStart != null) return field.selectionStart !== field.selectionEnd;
    // number/email 的标准 selectionStart 为 null。
    try { return field.editor?.selection?.isCollapsed === false; } catch { return false; }
  }

  allowed(field, action) {
    if (field.type === "password" && action !== "selectAll" && action !== "paste") return false;
    if (field.readOnly && action !== "selectAll" && action !== "copy") return false;
    if (action === "cut" || action === "copy") return this.selected(field);
    if (action === "undo" || action === "redo") {
      try {
        const available = action === "undo" ? field.editor?.canUndo : field.editor?.canRedo;
        if (typeof available === "boolean") return available;
        return this.doc.queryCommandEnabled(action);
      } catch { return false; }
    }
    return true;
  }

  run(field, action) {
    this.close();
    if (this.lifetime.signal.aborted || !this.root.contains(field) || this.doc.activeElement !== field || field.matches(":disabled") ||
        field.closest("[inert]") || !this.allowed(field, action)) return;
    if (action === "selectAll") return field.select();
    // 不能调用主窗口的全局命令，否则在焦点切换时可能把操作作用到文库条目。
    const cmd = "cmd_" + action;
    try {
      const controller = field.controllers?.getControllerForCommand(cmd);
      if (controller?.isCommandEnabled(cmd)) return controller.doCommand(cmd);
    } catch { /* 部分宿主窗口不提供控件级 controller。 */ }
    try {
      const editor = field.editor;
      if (editor && action === "paste") {
        const clipboard = this.win.Components?.interfaces?.nsIClipboard;
        if (clipboard) return editor.paste(clipboard.kGlobalClipboard);
      } else if (editor && typeof editor[action] === "function") {
        return editor[action]();
      }
    } catch { /* 旧版 Gecko 的编辑接口可能不同。 */ }
    if (this.doc.activeElement === field) {
      try { this.doc.execCommand(action, false); } catch { /* 宿主禁用该命令 */ }
    }
  }

  key(event) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey) return;
    const field = this.field(event);
    if (!field) return;
    const key = event.key;
    const accel = event.ctrlKey || event.metaKey;
    let action;
    if (accel) {
      const letter = key.toUpperCase();
      if (!event.shiftKey) action = ZDSEditMenu.actions.find(row => row[2] === letter)?.[0];
      else if (letter === "Z") action = "redo";
      else if (letter === "V") action = "paste"; // 文本控件本身只接受纯文本。
      if (key === "Insert" && !event.shiftKey) action = "copy";
    } else if (event.shiftKey && key === "Insert") action = "paste";
    else if (event.shiftKey && key === "Delete") action = "cut";
    const context = !accel && (key === "ContextMenu" || (event.shiftKey && key === "F10"));
    if (!action && !context && (!this.menu ||
        !["Escape", "ArrowUp", "ArrowDown", "Home", "End", "Enter", " "].includes(key))) {
      if (key !== "Control" && key !== "Shift" && key !== "Meta") this.close();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (action) return this.run(field, action);
    if (context) return this.open(field);
    if (key === "Escape") return this.close();
    const items = this.items;
    if (!items.length) return;
    if (key === "Enter" || key === " ") return this.run(field, this.active.dataset.command);
    const next = items.indexOf(this.active) + (key === "ArrowUp" ? -1 : 1);
    this.highlight(items[key === "Home" ? 0 : key === "End" ? items.length - 1 : (next + items.length) % items.length]);
  }

  highlight(item) {
    this.active?.classList.remove("zds-edit-current");
    this.active = item;
    if (!item) return;
    item.classList.add("zds-edit-current");
    const menu = this.menu;
    if (item.offsetTop < menu.scrollTop) menu.scrollTop = item.offsetTop;
    else if (item.offsetTop + item.offsetHeight > menu.scrollTop + menu.clientHeight) {
      menu.scrollTop = item.offsetTop + item.offsetHeight - menu.clientHeight;
    }
  }

  open(field, x, y) {
    this.close();
    field.focus({ preventScroll: true });
    if (this.lifetime.signal.aborted || this.doc.activeElement !== field || !this.root.contains(field)) return;
    const doc = this.doc;
    const create = tag => doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
    this.popup = new this.win.AbortController();
    const { signal } = this.popup;
    const menu = this.menu = create("div");
    menu.className = "zds-edit-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "编辑文本");
    this.items = [];
    const modifier = this.win.navigator.platform?.startsWith("Mac") ? "⌘" : "Ctrl+";
    for (const [action, label, letter] of ZDSEditMenu.actions) {
      if (field.type === "password" && action !== "paste" && action !== "selectAll") continue;
      const item = create("div");
      item.dataset.command = action;
      item.setAttribute("role", "menuitem");
      const shortcut = create("span");
      shortcut.textContent = modifier + letter;
      item.append(label, shortcut);
      if (this.allowed(field, action)) {
        this.items.push(item);
        item.addEventListener("mousemove", () => this.highlight(item), { signal });
        item.addEventListener("click", () => this.run(field, action), { signal });
      } else item.setAttribute("aria-disabled", "true");
      menu.append(item);
    }
    menu.addEventListener("mousedown", e => e.preventDefault(), { signal });
    menu.addEventListener("contextmenu", e => e.preventDefault(), { signal });
    // 模态窗口外的节点会被置为 inert。筛选面板还会在外部 pointerdown 时折叠。
    const host = field.closest("dialog[open],#filters") || doc.body || doc.documentElement;
    host.append(menu);
    if (!x && !y) {
      const rect = field.getBoundingClientRect();
      x = rect.left;
      y = rect.bottom;
    }
    const size = menu.getBoundingClientRect();
    menu.style.left = Math.max(6, Math.min(x, this.win.innerWidth - size.width - 6)) + "px";
    menu.style.top = Math.max(6, Math.min(y, this.win.innerHeight - size.height - 6)) + "px";
    this.highlight(this.items[0]);
    const options = { capture: true, signal };
    const close = () => this.close();
    const outside = event => { if (!menu.contains(event.target)) close(); };
    doc.addEventListener("pointerdown", outside, options);
    doc.addEventListener("scroll", outside, options);
    field.addEventListener("blur", close, options);
    host.addEventListener("close", close, options);
    this.win.addEventListener("blur", close, options);
    this.win.addEventListener("resize", close, options);
  }

  close() {
    if (!this.menu) return;
    this.popup.abort();
    this.menu.remove();
    this.menu = this.popup = this.active = this.items = null;
  }
};
