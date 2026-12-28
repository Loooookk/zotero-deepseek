/* 用 Zotero 自己的条目面板承载问答，每个阅读器标签页有独立的面板。 */
var DeepSeekSidebar = class DeepSeekSidebar {
  constructor(plugin) {
    this.plugin = plugin;
    this.views = new Map();
    this.documents = new Map();
    this.layoutScope = "reader";
    this.layouts = new Map();
    for (const scope of ["reader", "library"]) {
      let stored;
      try {
        stored = JSON.parse(Zotero.Prefs.get(this.pref(scope), true) || "[]");
      } catch {}
      this.layouts.set(scope, this.normalize(scope, stored));
    }
  }

  options(scope) {
    const fields = [
      ["chat", "DeepSeek 论文问答"], ["info", "信息"], ["abstract", "摘要"],
      ["attachments", "附件"], ["notes", "笔记"], ["libraries-collections", "文库和分类"],
      ["tags", "标签"], ["related", "相关"],
    ];
    return fields.filter(([id]) => id !== "notes" || scope === "library")
      .map(([id, label]) => ({ id, label }));
  }

  pref(scope) {
    return "extensions.zoterodeepseek.sidebar.hidden." + scope;
  }

  normalize(scope, ids) {
    if (!Array.isArray(ids)) return [];
    const keys = this.options(scope).map(row => row.id);
    const hidden = keys.filter(key => ids.includes(key));
    return hidden.length === keys.length ? [] : hidden;
  }

  hidden(scope) {
    return [...this.layouts.get(scope)];
  }

  setHidden(scope, ids) {
    if (!this.layouts.has(scope) || !Array.isArray(ids)) throw new Error("无效的侧边栏设置。");
    if (this.options(scope).every(row => ids.includes(row.id))) {
      throw new Error("至少保留一个栏目。");
    }
    const hidden = this.normalize(scope, ids);
    Zotero.Prefs.set(this.pref(scope), JSON.stringify(hidden), true);
    this.layouts.set(scope, hidden);
    for (const { layout } of this.documents.values()) this.applyLayout(layout);
  }

  // 只覆盖显示样式，不写 Zotero 的 hidden、折叠、排序或固定状态。
  // 以原生可用的问答栏为条件，避免隐藏批量编辑、重复条目合并等专用面板。
  applyLayout(style) {
    if (!this.paneID) return;
    const pane = id => '[data-pane=' + JSON.stringify(id) + ']';
    const chat = pane(this.paneID);
    const rules = [];
    for (const [scope, hidden] of this.layouts) {
      if (!hidden.length) continue;
      const ids = hidden.map(key => key === "chat" ? this.paneID : key);
      if (hidden.includes("info")) ids.push("attachment-info");
      if (hidden.includes("attachments")) ids.push("attachment-annotations");
      const selected = ":is(" + ids.map(pane).join(",") + ")";
      const nav = scope === "reader" ? "#zotero-context-pane-sidenav" : "#zotero-view-item-sidenav";
      const container = 'item-details[tabType="' + scope + '"] .zotero-view-item';
      const list = nav + " .highlight-notes-inactive";
      // 附件等特殊条目可能没有摘要、相关等栏目。仅剩不可用的选项时保留原布局。
      const hasSection = ":has(> " + chat + ":not([hidden]))";
      const hasButton = ":has(> .pin-wrapper:not([hidden]) > .btn" + chat + ")";
      const fallback = hidden.includes("chat") ? ":has(> [data-pane]:not([hidden]," + selected + "))" : "";
      const fallbackNav = hidden.includes("chat") ?
        ":has(> .pin-wrapper:not([hidden]) > .btn[data-pane]:not(" + selected + "))" : "";
      rules.push(container + hasSection + fallback + " > " + selected + ",\n" +
        list + hasButton + fallbackNav + " > .pin-wrapper:has(> .btn" + selected + ") { display: none !important; }");
    }
    style.textContent = rules.join("\n");
  }

  openLayout(scope) {
    this.plugin.registerChrome();
    if (!scope) scope = Zotero.getMainWindow()?.Zotero_Tabs?.selectedType;
    this.layoutScope = scope?.startsWith("library") ? "library" : "reader";
    const name = "zoterodeepseek-sidebar";
    const existing = Services.ww.getWindowByName(name, null);
    if (existing && !existing.closed) {
      existing.__zdsShowScope?.(this.layoutScope);
      existing.focus();
      return;
    }
    Services.ww.openWindow(null, "chrome://zdsfinal/content/windows/sidebar.xhtml", name,
      "chrome,alwaysRaised,centerscreen,resizable=yes,width=464,height=610", null);
  }

  register() {
    const icon = "chrome://zotero/skin/20/universal/magic-wand.svg";
    this.paneID = Zotero.ItemPaneManager.registerSection({
      paneID: "paper-chat",
      pluginID: this.plugin.id,
      header: { l10nID: "zoterodeepseek-chat-header", icon },
      sidenav: { l10nID: "zoterodeepseek-chat-nav", icon, l10nArgs: "{}" },
      sectionButtons: [{
        type: "zds-layout",
        icon: "chrome://zotero/skin/16/universal/citation-dialog-settings.svg",
        l10nID: "zoterodeepseek-sidebar-settings",
        onClick: props => this.openLayout(props.tabType),
      }],
      onInit: ({ doc }) => this.attach(doc),
      onItemChange: props => {
        const source = this.source(props);
        props.setEnabled(!!source);
        const view = this.views.get(props.body);
        if (view && view.itemID !== source?.id) {
          this.unmount(props.body);
        }
      },
      onRender: props => {
        const source = this.source(props);
        if (source) this.mount(props.body, source.id);
      },
      onDestroy: ({ body }) => this.unmount(body),
    });
    if (!this.paneID) {
      throw new Error("无法注册 DeepSeek 问答侧栏");
    }
    for (const { layout } of this.documents.values()) this.applyLayout(layout);
  }

  source({ item, tabType, body, doc }) {
    if (tabType === "reader") {
      // Zotero 给侧栏的是父条目，需按所在标签页找回准确的 PDF。
      const tabID = body.closest("item-details")?.tabID;
      if (tabID) {
        const id = doc.defaultView.Zotero_Tabs?.getTabInfo?.(tabID)?.data?.itemID
          || Zotero.Reader.getByTabID(tabID)?.itemID;
        if (id) item = Zotero.Items.get(id);
      }
    }
    return item && (item.isRegularItem() || item.isPDFAttachment()) ? item : null;
  }

  attach(doc) {
    if (this.documents.has(doc)) return;
    this.plugin.registerChrome();
    doc.l10n.addResourceIds(["zoterodeepseek.ftl"]);
    // 热更新后 Zotero 主窗口仍会复用上个版本的样式缓存。按版本加载侧栏及菜单。
    const styles = ["select-menu.css", "edit-menu.css", "chat.css", "markdown.css"].map(file => {
      const link = doc.createElementNS("http://www.w3.org/1999/xhtml", "link");
      link.rel = "stylesheet";
      link.href = "chrome://zdsfinal/content/" + file + "?v=" + encodeURIComponent(this.plugin.version);
      (doc.head || doc.documentElement).appendChild(link);
      return link;
    });
    const layout = doc.createElementNS("http://www.w3.org/1999/xhtml", "style");
    layout.setAttribute("data-zds-layout", "");
    this.applyLayout(layout);
    (doc.head || doc.documentElement).appendChild(layout);
    this.documents.set(doc, { styles, layout });
  }

  detach(doc) {
    for (const body of this.views.keys()) {
      if (body.ownerDocument === doc) this.unmount(body);
    }
    const entry = this.documents.get(doc);
    if (entry) {
      this.documents.delete(doc);
      entry.layout.remove();
      for (const link of entry.styles) link.remove();
      doc.l10n?.removeResourceIds(["zoterodeepseek.ftl"]);
    }
  }

  // Zotero 把右侧各栏目放在同一个滚动容器里。问答栏滚到顶部时应恰好占满
  // 一屏。用栏内相对坐标测量标题，翻阅其他栏目时不改变高度或滚动位置。
  fitReader(body) {
    const details = body.closest("item-details");
    if (details?.tabType !== "reader") return;
    const viewport = body.closest(".zotero-view-item");
    const section = body.closest("collapsible-section");
    const panel = body.querySelector(".zds-panel");
    const pane = section?.parentElement;
    if (!viewport || !panel || pane?.parentElement !== viewport) return;
    const win = body.ownerDocument.defaultView;
    const update = () => {
      if (!panel.isConnected || !viewport.clientHeight) return;
      const box = panel.getBoundingClientRect();
      if (!box.width) return;
      const paneTop = pane.getBoundingClientRect().top;
      // 拖窄分栏时，上方字段可能折行，在标题前多占一行。仅扣除贴近顶部的这点偏移。
      const inset = paneTop - viewport.getBoundingClientRect?.().top;
      const top = box.top - paneTop + (inset > 1 && inset <= 48 ? inset : 0);
      const style = win.getComputedStyle(section);
      const bottom = (parseFloat(style.paddingBottom) || 0) + (parseFloat(style.borderBottomWidth) || 0);
      const size = Math.max(280, Math.floor(viewport.clientHeight - top - bottom)) + "px";
      if (panel.style.getPropertyValue("--zds-reader-height") !== size) {
        panel.style.setProperty("--zds-reader-height", size);
      }
    };
    // 只观察宿主可用区域和折叠栏标题。侧栏自身、输入框和回答增长都不触发重新测量。
    const observer = new win.ResizeObserver(update);
    observer.observe(viewport);
    const header = section.querySelector(".head");
    if (header) observer.observe(header);
    return observer;
  }

  mount(body, itemID) {
    const current = this.views.get(body);
    if (current?.itemID === itemID) return current.ui;
    this.unmount(body);
    const ui = this.plugin.chatUI.mount(body, itemID, { standalone: false });
    this.views.set(body, { itemID, ui, sizeObserver: this.fitReader(body) });
    return ui;
  }

  unmount(body) {
    const current = this.views.get(body);
    if (current) {
      this.views.delete(body);
      current.sizeObserver?.disconnect();
      current.ui.destroy();
    }
  }

  // 从阅读器划词或工具菜单进入时，使用当前标签页自己的侧栏。
  show(tabID, itemID) {
    // 隐藏问答栏时，工具菜单和划词提问改用独立窗口。
    if (!this.paneID || !tabID || this.layouts.get("reader").includes("chat")) return null;
    for (const win of Zotero.getMainWindows()) {
      if (win.Zotero_Tabs?.selectedID !== tabID) continue;
      const details = win.document.getElementById(tabID + "-context");
      const pane = details?.getEnabledPane(this.paneID);
      const body = pane?.querySelector('[data-type="body"]');
      if (!body || !details.sidenav) continue;
      pane.querySelector("collapsible-section").open = true;
      const button = Array.from(details.sidenav.querySelectorAll(".btn[data-pane]"))
        .find(node => node.dataset.pane === this.paneID);
      if (!button) continue;
      button.dispatchEvent(new win.MouseEvent("click", { bubbles: true, detail: 1 }));
      return this.mount(body, itemID);
    }
    return null;
  }

  unregister() {
    if (this.paneID) {
      Zotero.ItemPaneManager.unregisterSection(this.paneID);
      this.paneID = null;
    }
    for (const doc of this.documents.keys()) this.detach(doc);
  }
};
