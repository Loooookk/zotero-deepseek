/*
 * Windows 下 Gecko 的 chrome 窗口偶尔会把原生下拉弹层绘制两次。
 * select 保留数据和业务事件。每个插件窗口或侧栏只绘制一份文档内菜单。
 */
var ZDSSelect = class {
  static serial = 0;

  constructor(root) {
    this.root = root;
    const doc = this.doc = root.ownerDocument || root;
    const win = doc.defaultView;
    this.abort = new win.AbortController();
    const signal = this.abort.signal;
    const menu = this.menu = this.create("div");
    menu.id = "zds-select-menu-" + ++ZDSSelect.serial;
    menu.className = "zds-select-menu";
    menu.setAttribute("role", "listbox");
    menu.hidden = true;
    this.triggers = new Map();
    this.displays = new WeakMap();
    const outside = e => {
      if (this.current && !menu.contains(e.target) && e.target !== this.triggers.get(this.current)) this.close();
    };
    doc.addEventListener("pointerdown", outside, { signal, capture: true });
    doc.addEventListener("focusin", outside, { signal, capture: true });
    doc.addEventListener("scroll", e => {
      if (e.target !== menu) this.close();
    }, { signal, capture: true });
    doc.addEventListener("close", e => {
      if (e.target.contains?.(menu)) this.close();
    }, { signal, capture: true });
    for (const name of ["blur", "resize"]) win.addEventListener(name, () => this.close(), { signal });
    root.addEventListener("change", e => {
      if (this.triggers.has(e.target)) this.update(e.target);
    }, { signal });
    this.sync();
    // 只查看变化的子树，避免在流式回答、长题录列表每次追加时遍历整个页面。
    this.observer = new win.MutationObserver(records => this.mutations(records));
    this.observer.observe(root, { subtree: true, childList: true, attributes: true,
      attributeFilter: ["hidden", "disabled", "title", "aria-label", "selected", "label", "value", "open", "data-bulk"] });
  }

  create(tag) {
    return this.doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
  }

  mutations(records) {
    let prune = false;
    const changed = new Set();
    for (const record of records) {
      const el = record.target;
      if (el === this.menu || this.menu.contains(el)) continue;
      const source = el.closest?.("select");
      if (source) {
        changed.add(source);
        if (this.current === source && (record.type === "childList" || el !== source)) this.close();
        continue;
      }
      if (record.type !== "childList") continue;
      for (const node of record.addedNodes) {
        if (node.localName === "select") changed.add(node);
        else if (node.nodeType === 1 && node !== this.menu) {
          for (const field of node.querySelectorAll("select")) changed.add(field);
        }
      }
      if (record.removedNodes.length) prune = true;
    }
    if (prune) {
      for (const source of this.triggers.keys()) {
        if (!this.root.contains(source)) this.detach(source);
      }
    }
    for (const source of changed) if (this.root.contains(source)) this.update(source);
    if (this.current && (this.current.closest("[hidden], dialog:not([open]), [inert]") ||
        !this.triggers.get(this.current).isConnected)) this.close();
  }

  attach(source) {
    const button = this.create("button");
    button.type = "button";
    button.id = source.id ? source.id + "-trigger" : "zds-select-" + ++ZDSSelect.serial;
    button.className = ("zds-select " + source.className).trim();
    button.setAttribute("role", "combobox");
    button.setAttribute("aria-haspopup", "listbox");
    button.setAttribute("aria-expanded", "false");
    const label = source.labels?.[0];
    if (label) label.htmlFor = button.id;
    // 热更新期间即使旧窗口仍在加载样式，也不能同时露出原生选择框和按钮。
    this.displays.set(source, source.style.display);
    source.style.display = "none";
    source.classList.add("zds-select-source");
    source.after(button);
    this.triggers.set(source, button);
    button.addEventListener("click", () => this.current === source ? this.close() : this.open(source));
    button.addEventListener("keydown", event => this.key(event, source));
    return button;
  }

  update(source) {
    const button = this.triggers.get(source) || this.attach(source);
    if (source.nextElementSibling !== button) source.after(button);
    const opt = source.selectedOptions[0];
    const label = opt?.label || opt?.textContent || "";
    if (button.textContent !== label) button.textContent = label;
    const title = source.title || opt?.title || label;
    if (button.title !== title) button.title = title;
    const name = source.getAttribute("aria-label");
    if (name) button.setAttribute("aria-label", name);
    else button.removeAttribute("aria-label");
    button.disabled = source.disabled;
    button.hidden = source.hidden;
    if (this.current === source && (button.disabled || button.hidden)) this.close();
    return button;
  }

  sync() {
    for (const source of this.root.querySelectorAll("select")) this.update(source);
  }

  detach(source) {
    if (this.current === source) this.close();
    const button = this.triggers.get(source);
    const label = button.labels?.[0];
    if (label?.htmlFor === button.id) {
      if (source.id) label.htmlFor = source.id;
      else label.removeAttribute("for");
    }
    button.remove();
    source.style.display = this.displays.get(source) || "";
    this.displays.delete(source);
    source.classList.remove("zds-select-source");
    this.triggers.delete(source);
  }

  destroy() {
    this.observer.disconnect();
    this.abort.abort();
    for (const source of this.triggers.keys()) this.detach(source);
    this.menu.remove();
  }

  close() {
    if (!this.current) return;
    const button = this.triggers.get(this.current);
    button.setAttribute("aria-expanded", "false");
    button.removeAttribute("aria-activedescendant");
    button.removeAttribute("aria-controls");
    this.menu.hidden = true;
    this.menu.replaceChildren();
    this.menu.remove();
    this.current = null;
    this.options = [];
    this.prefix = "";
  }

  open(source) {
    this.close();
    const button = this.update(source);
    const menu = this.menu;
    const options = Array.from(source.options).filter(option =>
      !option.hidden && !option.disabled && !option.closest("optgroup[disabled],optgroup[hidden]") &&
      (!source.dataset.action || option.value));
    if (button.disabled || button.hidden || !options.length || !button.isConnected) return;
    this.options = options;
    this.current = source;
    button.focus({ preventScroll: true });
    button.setAttribute("aria-expanded", "true");
    button.setAttribute("aria-controls", menu.id);
    menu.setAttribute("aria-label", button.getAttribute("aria-label") || button.labels?.[0]?.textContent || button.title);
    for (const [index, option] of options.entries()) {
      const row = this.create("div");
      row.id = menu.id + "-option-" + index;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(option.selected));
      row.textContent = option.label || option.textContent;
      row.title = option.title || row.textContent;
      row.addEventListener("mousemove", () => this.highlight(index, false));
      row.addEventListener("mousedown", event => event.preventDefault());
      row.addEventListener("click", () => this.commit(index));
      menu.append(row);
    }
    // 原生模态框外的节点处于 inert 状态，筛选浮窗还会拦截外部指针事件。
    const host = source.closest("dialog,[role=dialog]") || this.doc.body || this.doc.documentElement;
    host.append(menu);
    const rect = button.getBoundingClientRect();
    const { clientWidth: width, clientHeight: height } = this.doc.documentElement;
    const maxWidth = Math.max(0, width - 16);
    const below = height - rect.bottom - 12;
    const above = rect.top - 12;
    Object.assign(menu.style, {
      left: "0px", top: "0px",
      minWidth: Math.min(maxWidth, Math.max(rect.width, 196)) + "px",
      maxWidth: Math.min(maxWidth, Math.max(rect.width, 540)) + "px",
      maxHeight: Math.max(0, Math.min(320, Math.max(above, below))) + "px",
    });
    menu.hidden = false;
    const size = menu.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(rect.left, width - size.width - 8)) + "px";
    menu.style.top = (size.height <= below + 0.5 ? rect.bottom + 4 : Math.max(8, rect.top - size.height - 4)) + "px";
    this.highlight(Math.max(0, options.findIndex(option => option.selected)));
  }

  highlight(index, reveal = true) {
    if (!this.current) return;
    const menu = this.menu;
    const rows = menu.children;
    rows[this.active]?.classList.remove("active");
    this.active = index;
    const row = rows[index];
    row.classList.add("active");
    this.triggers.get(this.current).setAttribute("aria-activedescendant", row.id);
    if (reveal) {
      const bottom = row.offsetTop + row.offsetHeight;
      if (row.offsetTop < menu.scrollTop) menu.scrollTop = row.offsetTop;
      else if (bottom > menu.scrollTop + menu.clientHeight) menu.scrollTop = bottom - menu.clientHeight;
    }
  }

  commit(index) {
    const source = this.current;
    const option = this.options[index];
    this.close();
    if (!source || source.disabled || source.hidden || !option || option.selected || option.disabled ||
        option.hidden || option.closest("select") !== source || !this.root.contains(source)) return;
    source.selectedIndex = option.index;
    for (const type of ["input", "change"]) {
      source.dispatchEvent(new this.doc.defaultView.Event(type, { bubbles: true }));
    }
    if (this.root.contains(source)) this.update(source);
  }

  key(event, source) {
    const key = event.key;
    if (event.ctrlKey || event.metaKey || event.isComposing) return;
    if (key === "Tab") return this.close();
    if (key === "Escape" && !this.current) return;
    if (!["ArrowDown", "ArrowUp", " ", "Enter", "Escape", "Home", "End", "PageUp", "PageDown", "F4"].includes(key) && key.length !== 1) return;
    if (key === "F4" && event.altKey) return;
    event.preventDefault();
    event.stopPropagation();
    if (key === "Escape" || (key === "ArrowUp" && event.altKey)) return this.close();
    const opened = this.current === source;
    if (!opened) this.open(source);
    if (!this.current) return;
    if (key === "F4") return opened ? this.close() : undefined;
    if (key === " " || key === "Enter") {
      if (opened) this.commit(this.active);
      return;
    }
    if (key === "Home") return this.highlight(0);
    if (key === "End") return this.highlight(this.options.length - 1);
    if (["ArrowUp", "ArrowDown", "PageUp", "PageDown"].includes(key)) {
      const step = key.startsWith("Page") ? 8 : 1;
      if (opened) this.highlight(Math.min(this.options.length - 1,
        Math.max(0, this.active + (key.endsWith("Down") ? step : -step))));
      return;
    }
    const now = Date.now();
    this.prefix = (now - this.typed < 750 ? this.prefix : "") + key.toLowerCase();
    this.typed = now;
    const i = this.options.findIndex(o => (o.label || o.textContent).toLowerCase().startsWith(this.prefix));
    if (i >= 0) this.highlight(i);
  }
};
