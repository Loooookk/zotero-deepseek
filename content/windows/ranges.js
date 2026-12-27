/* 自定义组只保存当前库的条目标识。由 library.js 转回原有 selection/current 范围，
 * 因此同一批文献按不同顺序选择、改名或删除组，都不会迁移或删除问答历史。 */
var ZDSRangeStore = class {
  constructor(plugin, libraryID) {
    this.plugin = plugin;
    this.libraryID = libraryID;
    this.archive = plugin.archive;
    this.favorites = this.read("favorites");
    this.recent = this.read("recent").slice(0, 10);
  }

  read(name) {
    try {
      const list = JSON.parse(this.plugin.api.getPref("ranges." + this.libraryID + "." + name, "[]"));
      if (Array.isArray(list)) return [...new Set(list.filter(k => typeof k === "string"))];
    } catch {}
    return [];
  }

  remember(key, favorite = false) {
    const name = favorite ? "favorites" : "recent";
    const list = this[name].filter(k => k !== key);
    if (!favorite || !this.favorites.includes(key)) list.unshift(key);
    this[name] = favorite ? list : list.slice(0, 10);
    this.plugin.api.setPref("ranges." + this.libraryID + "." + name, JSON.stringify(this[name]));
  }

  static matches(text, query) {
    const norm = s => s.normalize("NFKC").toLowerCase().trim();
    const source = norm(text);
    return norm(query).split(/\s+/).every(token => source.includes(token));
  }

  // 用独立键和深度构建树。分类名允许斜杠，不能拆开路径猜测父级。
  static tree(options) {
    const path = [], rows = [];
    for (const [value, choice] of options) {
      if (!choice.folder) continue;
      const { depth = 0, key, label } = choice.folder;
      path.length = depth;
      const parent = path.at(-1);
      if (parent) parent.hasChildren = true;
      const name = parent ? label.slice(parent.label.length + 3) : label;
      const row = { key, value, name, label, depth, ancestors: path.map(p => p.key) };
      rows.push(row);
      path.push(row);
    }
    return rows;
  }

  async list() {
    return this.archive.list("group", this.libraryID);
  }

  async load(id) {
    await Zotero.Libraries.get(this.libraryID).waitForDataLoad("item");
    const group = await this.archive.load("group", this.libraryID, id);
    const records = group?.data?.selection;
    if (!Array.isArray(records) || !records.length || group.libraryID !== this.libraryID) {
      throw new Error("文献组不可用，请重新打开范围菜单。");
    }
    const selection = [];
    for (const record of records) {
      if (!Number.isSafeInteger(record?.id) || !/^[a-zA-Z0-9]+$/.test(record?.key || "")) continue;
      let item = Zotero.Items.get(record.id);
      if (!item || item.key !== record.key || item.libraryID !== this.libraryID) {
        item = Zotero.Items.getByLibraryAndKey(this.libraryID, record.key);
      }
      if (item && !item.deleted && !item.parentItemID && item.key === record.key &&
          item.libraryID === this.libraryID && (item.isRegularItem() || item.isPDFAttachment())) {
        selection.push({ id: item.id, key: item.key });
      }
    }
    return { ...group, selection, missing: records.length - selection.length };
  }

  async save(title, selection, group) {
    title = title.trim();
    if (!title || title.length > 80) throw new Error("请填写 1 至 80 字的文献组名称。");
    if (!selection.length || (group && group.libraryID !== this.libraryID)) throw new Error("请在同一文库内选择文献。");
    const list = await this.list();
    if (list.some(g => g.id !== group?.id && g.title.toLowerCase() === title.toLowerCase())) {
      throw new Error("此文库已有同名文献组，请换一个名称。");
    }
    const data = { selection: selection.map(({ id, key }) => {
      const item = Zotero.Items.get(id);
      if (!item || item.deleted || item.key !== key || item.libraryID !== this.libraryID ||
          item.parentItemID || (!item.isRegularItem() && !item.isPDFAttachment())) {
        throw new Error("有条目已失效，请重新选择文献。");
      }
      return { id, key };
    }) };
    return this.archive.save("group", this.libraryID, {
      id: group?.id, updatedAt: group?.updatedAt, title, status: selection.length + " 篇", data,
    });
  }

  remove(id, updatedAt) {
    return this.archive.remove("group", this.libraryID, id, updatedAt);
  }
};

// 范围菜单为非持久临时弹层。选择、取消及编辑沿用上层的任务锁和历史切换逻辑。
var ZDSRangeMenu = class {
  constructor(select, onChoose, error) {
    this.select = select;
    this.trigger = document.getElementById("range-open");
    this.onChoose = onChoose;
    this.error = error;
    this.expanded = new Set();
    this.trigger.addEventListener("click", () => this.open());
    new MutationObserver(() => { this.trigger.disabled = select.disabled; })
      .observe(select, { attributes: true, attributeFilter: ["disabled"] });
  }

  set(store, choices, active) {
    if (store !== this.store) this.expanded.clear();
    this.store = store;
    this.choices = choices;
    this.active = active;
    this.trigger.firstElementChild.textContent = this.trigger.title = this.select.title;
    this.trigger.setAttribute("aria-label", "选择检索范围，" + this.select.title);
    this.redraw?.();
  }

  open() {
    if (this.select.disabled || this.dialog?.open) return;
    const add = (parent, tag, cls, text) => {
      const el = document.createElement(tag);
      if (cls) el.className = cls;
      if (text) el.textContent = text;
      parent.append(el);
      return el;
    };
    const button = (parent, cls, text, fn, title) => {
      const b = add(parent, "button", cls, text);
      b.type = "button";
      b.addEventListener("click", fn);
      if (title) b.title = title;
      return b;
    };
    const dialog = this.dialog = add(document.body, "dialog");
    dialog.id = "range-dialog";
    dialog.setAttribute("aria-label", "选择检索范围");
    const head = add(dialog, "header");
    const search = add(head, "input");
    search.id = "range-search";
    search.type = "search";
    search.placeholder = "搜索分类路径或文献组";
    search.setAttribute("aria-label", search.placeholder);
    button(head, "rg-close", "×", () => dialog.close(), "关闭范围菜单").setAttribute("aria-label", "关闭范围菜单");
    const tabs = add(dialog, "div", "rg-tabs");
    const list = add(dialog, "section", "rg-list");
    const foot = add(dialog, "footer");
    const answer = (value, action = "select") => {
      dialog.close();
      this.onChoose(value, action);
    };
    const openGroup = () => answer("pick");
    let tab = "all", deleting;
    for (const [id, label] of [["all", "全部"], ["favorites", "收藏"], ["recent", "最近"], ["groups", "文献组"]]) {
      const b = button(tabs, "", label, () => {
        tab = id;
        deleting = null;
        render(true);
        search.focus();
      });
      b.id = "rg-" + id;
    }
    const pick = button(foot, "rg-pick", "＋ 选择多篇文献", openGroup);
    pick.id = "rg-pick";
    button(foot, "rg-new", "新建文献组", () => answer("pick", "new")).id = "rg-new";
    const render = this.redraw = reset => {
      const oldTop = list.scrollTop;
      list.replaceChildren();
      const query = search.value.trim();
      const match = text => ZDSRangeStore.matches(text, query);
      const { favorites, recent } = this.store;
      const rows = ZDSRangeStore.tree(this.choices);
      const byKey = new Map(rows.map(r => [r.key, r]));
      const selected = byKey.get(this.choices.get(this.active)?.folder?.key);
      for (const key of selected?.ancestors || []) if (!dialog.open) this.expanded.add(key);
      for (const b of tabs.children) b.setAttribute("aria-pressed", String(b.id === "rg-" + tab));
      const item = (value, label, row) => {
        const current = value === this.active;
        const cls = current ? "rg-row active" : "rg-row";
        const line = row || add(list, "div", cls);
        line.className = cls;
        line.dataset.value = value;
        const b = button(line, "rg-choice", label, () => answer(value), this.choices.get(value).label);
        if (current) b.setAttribute("aria-current", "true");
        return line;
      };
      if (tab === "all" && !query) {
        for (const [value, choice] of this.choices) {
          if (choice.scope && !choice.folder && !choice.group) item(value, choice.label);
        }
      }
      if (tab === "all" || tab === "groups") {
        const groups = Array.from(this.choices).filter(([, c]) => c.group && match(c.label));
        if (groups.length) add(list, "h3", "", "我的文献组");
        for (const [value, choice] of groups) {
          if (deleting === value) {
            const line = add(list, "div", "rg-row");
            add(line, "span", "rg-ask", "删除「" + choice.group.title + "」？保留文献和问答记录。");
            button(line, "", "取消", () => { deleting = null; render(); });
            button(line, "rg-remove", "确认删除", () => answer(value, "delete"));
          } else {
            const line = item(value, choice.label);
            button(line, "rg-edit", "编辑", () => answer(value, "edit"));
            button(line, "rg-delete", "删除", () => { deleting = value; render(); });
          }
        }
      }
      if (tab !== "groups") {
        const order = tab === "all" ? rows : (tab === "favorites" ? favorites : recent).map(k => byKey.get(k)).filter(Boolean);
        const visible = order.filter(r => match(r.label));
        const tree = tab === "all" && !query;
        if (visible.length) {
          const header = add(list, "h3", "", ({ all: "分类", favorites: "收藏分类", recent: "最近使用" })[tab] + " · 含子分类");
          if (tree && rows.some(r => r.hasChildren)) {
            const expand = rows.some(r => r.hasChildren && !this.expanded.has(r.key));
            button(header, "", expand ? "展开全部" : "收起全部", () => {
              this.expanded = new Set(expand ? rows.filter(r => r.hasChildren).map(r => r.key) : []);
              render();
            });
          }
        }
        for (const row of visible) {
          if (tree && row.ancestors.some(k => !this.expanded.has(k))) continue;
          const line = add(list, "div");
          line.dataset.key = row.key;
          if (tree) {
            line.style.paddingLeft = Math.min(row.depth, 10) * 14 + "px";
            if (row.hasChildren) {
              const expanded = this.expanded.has(row.key);
              const b = button(line, "rg-expand", expanded ? "⌄" : "›", () => {
                if (expanded) this.expanded.delete(row.key);
                else this.expanded.add(row.key);
                render();
                list.querySelector('[data-key="' + row.key + '"] .rg-expand')?.focus();
              });
              b.setAttribute("aria-expanded", String(expanded));
              b.setAttribute("aria-label", (expanded ? "收起 " : "展开 ") + row.label);
            } else add(line, "span", "rg-indent");
          }
          item(row.value, tree ? row.name : row.label, line);
          const saved = favorites.includes(row.key);
          const star = button(line, "rg-star", saved ? "★" : "☆", () => {
            try { this.store.remember(row.key, true); render(); }
            catch (e) { dialog.close(); this.error(e.message); }
          }, saved ? "取消收藏" : "收藏分类");
          star.setAttribute("aria-pressed", String(saved));
          star.setAttribute("aria-label", star.title + " " + row.label);
        }
      }
      if (!list.children.length) {
        const hint = { favorites: "点分类旁的 ☆ 收藏它", recent: "最近选择的分类会显示在这里",
          groups: "点击下方「新建文献组」，保存一组常用文献。", all: "暂无可用范围" };
        add(list, "p", "rg-empty", query ? "没有匹配的结果" : hint[tab]);
      }
      list.scrollTop = reset ? 0 : oldTop;
    };
    search.addEventListener("input", () => { deleting = null; render(true); });
    dialog.addEventListener("keydown", event => {
      event.stopPropagation();
      if (event.isComposing) return;
      if (event.key === "Enter" && event.target === search) {
        event.preventDefault();
        list.querySelector(".rg-choice")?.click();
      } else if (["ArrowDown", "ArrowUp"].includes(event.key)) {
        const buttons = Array.from(list.querySelectorAll(".rg-choice"));
        const i = buttons.indexOf(document.activeElement);
        const next = event.key === "ArrowDown" ? i + 1 : i - 1;
        event.preventDefault();
        if (next < 0) search.focus();
        else buttons[next]?.focus();
      }
    });
    dialog.addEventListener("click", e => {
      if (e.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (this.dialog === dialog) {
        this.dialog = null;
        this.redraw = null;
        this.trigger.setAttribute("aria-expanded", "false");
      }
    }, { once: true });
    render();
    const anchor = this.trigger.getBoundingClientRect();
    dialog.style.left = Math.max(8, Math.min(anchor.left, window.innerWidth - 435)) + "px";
    dialog.style.top = Math.min(anchor.bottom + 5, Math.max(8, window.innerHeight - 325)) + "px";
    dialog.style.maxHeight = "calc(100vh - " + (parseInt(dialog.style.top) + 10) + "px)";
    dialog.showModal();
    this.trigger.setAttribute("aria-expanded", "true");
    search.focus();
  }
};
