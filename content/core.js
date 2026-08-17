/*
 * Zotero DeepSeek 助手 —— 主逻辑（Zotero 9）
 *
 * 负责：菜单注入（工具菜单 + 条目右键菜单）、分析调度、
 * 结果窗口/设置窗口的打开、偏好管理、chrome 内容注册。
 */

var ZDS_Services = {};
(function () {
  const { XPCOMUtils } = ChromeUtils.importESModule(
    "resource://gre/modules/XPCOMUtils.sys.mjs"
  );
  XPCOMUtils.defineLazyServiceGetter(
    ZDS_Services,
    "aomStartup",
    "@mozilla.org/addons/addon-manager-startup;1",
    "amIAddonManagerStartup"
  );
  XPCOMUtils.defineLazyServiceGetter(
    ZDS_Services,
    "clipboardHelper",
    "@mozilla.org/widget/clipboardhelper;1",
    "nsIClipboardHelper"
  );
  XPCOMUtils.defineLazyServiceGetter(
    ZDS_Services,
    "chromeRegistry",
    "@mozilla.org/chrome/chrome-registry;1",
    "nsIChromeRegistry"
  );
})();

var ZoteroDeepSeek = class ZoteroDeepSeek {
  constructor(data) {
    this.id = data.id;
    this.version = data.version;
    this.rootURI = data.rootURI;
    this.api = DeepSeekAPI;
    this.prompts = DeepSeekPrompts;
    this.extract = DeepSeekExtract;
    this.readerPopup = DeepSeekReaderPopup;
  }

  async startup() {
    try {
      this.ensureDefaultPrefs();
      this.readerPopup.register();
      // 菜单：使用 Zotero 9 官方 MenuManager API（直接改 DOM 会被打开菜单时重建掉）
      this.registerMenus();
      // 暴露给结果/设置窗口使用
      Zotero.DeepSeek = this;
      Zotero.debug(
        "[zotero-deepseek] 已就绪 · model=" + this.api.getPref("model", "deepseek-chat")
      );
      // chrome 资源注册必须等主窗口就绪后执行（启动早期注册会失效，
      // 已实测验证）；打开窗口前还会再次确保注册（见 openPrefs/openResultWindow）
      this.registerChromeWhenReady();
    } catch (e) {
      Zotero.logError(e);
    }
  }

  // chrome 资源注册必须在 uiReady 之后执行，且启动晚期会被重建覆盖，
  // 因此持续重注册直到生效（打开窗口前还会再注册一次，双保险）
  registerChromeWhenReady() {
    if (this._chromePolling) {
      return;
    }
    this._chromePolling = true;
    const attempt = async () => {
      try {
        await Zotero.uiReadyPromise;
        const testOK = () => {
          try {
            const u = Services.io.newURI("chrome://zdsfinal/content/windows/prefs.xhtml", null, null);
            ZDS_Services.chromeRegistry.convertChromeURL(u);
            return true;
          } catch (e) {
            return false;
          }
        };
        for (let i = 0; i < 60; i++) {
          this.registerChrome();
          if (testOK()) {
            Zotero.debug("[zotero-deepseek] chrome 资源注册已生效");
            return;
          }
          await Zotero.Promise.delay(2000);
        }
        Zotero.debug("[zotero-deepseek] chrome 注册暂未生效（打开窗口前会再次注册）");
      } catch (e) {
        Zotero.logError("[zotero-deepseek] registerChromeWhenReady 异常: " + e);
      }
    };
    attempt();
  }

  shutdown() {
    try {
      this.readerPopup.unregister();
    } catch (e) {}
    try {
      this.unregisterMenus();
    } catch (e) {}
    try {
      Zotero.DeepSeek = undefined;
    } catch (e) {}
  }

  onMainWindowLoad() {
    // 菜单由 Zotero.MenuManager 在菜单打开时自动渲染，无需在此挂载
  }

  onMainWindowUnload() {}

  registerChrome() {
    try {
      // Zotero 9（file:// 源插件）必须用绝对路径注册 chrome 内容
      const manifestURI = Services.io.newURI("manifest.json", null, Services.io.newURI(this.rootURI));
      ZDS_Services.aomStartup.registerChrome(manifestURI, [
        ["content", "zdsfinal", this.rootURI + "content/"],
      ]);
    } catch (e) {
      Zotero.logError("[zotero-deepseek] registerChrome failed: " + e);
    }
  }

  ensureDefaultPrefs() {
    const defaults = {
      apiKey: "",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
      temperature: "0.3",
      maxTokens: 4096,
      answerLang: "zh",
      fulltextTimeout: 20, // PDF 全文提取等待上限（秒），0 = 不限制
    };
    for (const [key, value] of Object.entries(defaults)) {
      let v;
      try {
        v = Zotero.Prefs.get("extensions.zoterodeepseek." + key, true);
      } catch (e) {
        v = undefined;
      }
      if (v === undefined || v === null) {
        try {
          Zotero.Prefs.set("extensions.zoterodeepseek." + key, value, true);
        } catch (e) {}
      }
    }
  }

  /* ================= 菜单（Zotero 9 MenuManager API） ================= */

  // 菜单项在菜单每次打开时由 Zotero.MenuManager 渲染（直接改 DOM 会被重建掉）。
  // 文字不依赖 l10n（本机 Zotero 9.0.6 的 onMainWindowLoad 钩子对插件不触发，
  // 插件翻译文件注入不了，BBT 同样受影响），而是在渲染钩子里直接设置 label。
  // 命令执行同时挂两条链：MenuManager 官方 onCommand + 元素上的自定义
  // command 监听器（用事件对象上的标记去重），任何一条通都能生效。
  registerMenus() {
    this._menuIDs = [];
    const self = this;
    const execCmd = (name, fn) => {
      return (ev) => {
        try {
          Zotero.debug("[zotero-deepseek] 菜单命令触发: " + name);
        } catch (e) {}
        // 去重：官方 onCommand 与自定义监听器可能都收到同一事件
        try {
          if (ev.__zdsHandled) {
            Zotero.debug("[zotero-deepseek] 菜单命令已处理过（去重跳过）: " + name);
            return;
          }
          ev.__zdsHandled = true;
        } catch (e) {}
        try {
          fn();
        } catch (e) {
          Zotero.logError("[zotero-deepseek] 菜单命令异常 " + name + ": " + e);
          Zotero.debug("[zotero-deepseek] 菜单命令异常详情: " + (e && e.stack ? e.stack : e));
        }
      };
    };
    // 组合菜单项：保留既有钩子的同时追加可见性控制
    const withVisibility = (item, checkFn) => {
      const origShowing = item.onShowing;
      const origShown = item.onShown;
      item.onShowing = (ev, ctx) => {
        if (origShowing) {
          origShowing(ev, ctx);
        }
        checkFn(ev, ctx);
      };
      item.onShown = (ev, ctx) => {
        if (origShown) {
          origShown(ev, ctx);
        }
        checkFn(ev, ctx);
      };
      return item;
    };
    const setLabel = (text, cmdFn) => {
      const apply = (ctx) => {
        try {
          if (ctx && ctx.menuElem) {
            const el = ctx.menuElem;
            el.setAttribute("label", text);
            // 自定义 command 监听器兜底（元素跨菜单打开复用，用标记保证只绑一次）
            if (cmdFn && !el.__zdsCmdBound) {
              el.__zdsCmdBound = true;
              el.addEventListener("command", (ev) => {
                if (ev.target === ev.currentTarget) {
                  cmdFn(ev);
                }
              });
            }
          }
        } catch (e) {
          Zotero.logError("[zotero-deepseek] setLabel 异常: " + e);
        }
      };
      return { onShowing: (_ev, ctx) => apply(ctx), onShown: (_ev, ctx) => apply(ctx) };
    };
    const buildSubmenu = (prefix) => {
      const isItemMenu = prefix === "zoterodeepseek-item-";
      const menus = [
        { menuType: "menuitem", ...setLabel(isItemMenu ? "总结这篇文献" : "总结选中文献", execCmd("总结", () => self.analyzeSelected("summary"))), onCommand: execCmd("总结", () => self.analyzeSelected("summary")) },
        { menuType: "menuitem", ...setLabel("论文问答", execCmd("问答", () => self.openQaSelected())), onCommand: execCmd("问答", () => self.openQaSelected()) },
        withVisibility(
          { menuType: "menuitem", ...setLabel("多篇对比", execCmd("对比", () => self.compareSelected())), onCommand: execCmd("对比", () => self.compareSelected()) },
          (ev, ctx) => {
            // 仅选中 2 篇及以上文献时显示
            try {
              const n = (ctx.items || []).filter(
                (i) => i && typeof i.isRegularItem === "function" && i.isRegularItem()
              ).length;
              ctx.setVisible(n >= 2);
            } catch (e) {}
          }
        ),
        { menuType: "menuitem", ...setLabel("提取创新点", execCmd("创新点", () => self.analyzeSelected("innovations"))), onCommand: execCmd("创新点", () => self.analyzeSelected("innovations")) },
        { menuType: "menuitem", ...setLabel("提取试验方法", execCmd("试验方法", () => self.analyzeSelected("methods"))), onCommand: execCmd("试验方法", () => self.analyzeSelected("methods")) },
        withVisibility(
          { menuType: "menuitem", ...setLabel("整理阅读笔记", execCmd("整理笔记", () => self.organizeSelected())), onCommand: execCmd("整理笔记", () => self.organizeSelected()) },
          (ev, ctx) => {
            // 仅恰好选中 1 篇且有子笔记/PDF 标注时显示
            try {
              const regs = (ctx.items || []).filter(
                (i) => i && typeof i.isRegularItem === "function" && i.isRegularItem()
              );
              ctx.setVisible(regs.length === 1 && self.extract.hasReadingMaterials(regs[0]));
            } catch (e) {}
          }
        ),
      ];
      // 条目右键菜单不提供「翻译选中文本」（整篇文献无法划词选中）
      if (!isItemMenu) {
        menus.push({ menuType: "separator" });
        menus.push({ menuType: "menuitem", ...setLabel("翻译选中文本", execCmd("翻译", () => self.translateFocusedSelection())), onCommand: execCmd("翻译", () => self.translateFocusedSelection()) });
      }
      menus.push({ menuType: "separator" });
      menus.push({ menuType: "menuitem", ...setLabel("设置…", execCmd("设置", () => self.openPrefs())), onCommand: execCmd("设置", () => self.openPrefs()) });
      return {
        menuType: "submenu",
        ...setLabel("DeepSeek 助手"),
        menus,
      };
    };

    const regs = [
      {
        menuID: "zoterodeepseek-tools",
        target: "main/menubar/tools",
        menus: [buildSubmenu("zoterodeepseek-tools-")],
      },
      {
        menuID: "zoterodeepseek-item",
        target: "main/library/item",
        menus: [buildSubmenu("zoterodeepseek-item-")],
      },
    ];

    for (const r of regs) {
      try {
        const res = Zotero.MenuManager.registerMenu({
          menuID: r.menuID,
          pluginID: this.id,
          target: r.target,
          menus: r.menus,
        });
        if (res) {
          this._menuIDs.push(r.menuID);
          Zotero.debug("[zotero-deepseek] MenuManager 注册成功: " + r.target);
        } else {
          Zotero.debug("[zotero-deepseek] MenuManager 注册失败: " + r.target);
        }
      } catch (e) {
        Zotero.logError("[zotero-deepseek] MenuManager 注册异常 " + r.target + ": " + e);
      }
    }
  }

  unregisterMenus() {
    for (const menuID of this._menuIDs || []) {
      try {
        Zotero.MenuManager.unregisterMenu(menuID);
      } catch (e) {}
    }
    this._menuIDs = [];
  }

  /* ================= 选中条目 ================= */

  selectedRegularItems() {
    try {
      const pane = Zotero.getActiveZoteroPane();
      if (!pane) {
        return [];
      }
      const items = pane.getSelectedItems() || [];
      return items.filter((i) => i && typeof i.isRegularItem === "function" && i.isRegularItem());
    } catch (e) {
      return [];
    }
  }

  // 常规条目；若选中的是 PDF 附件则回退到其父条目
  selectedTargetItems() {
    const regulars = this.selectedRegularItems();
    if (regulars.length) {
      return regulars;
    }
    try {
      const pane = Zotero.getActiveZoteroPane();
      if (!pane) {
        return [];
      }
      const selected = pane.getSelectedItems() || [];
      const parents = [];
      for (const it of selected) {
        if (!it || !it.parentItemID) {
          continue;
        }
        let parent;
        try {
          parent = Zotero.Items.get(it.parentItemID);
        } catch (e) {
          continue;
        }
        if (
          parent &&
          typeof parent.isRegularItem === "function" &&
          parent.isRegularItem() &&
          !parents.find((p) => p.id === parent.id)
        ) {
          parents.push(parent);
        }
      }
      return parents;
    } catch (e) {
      return [];
    }
  }

  /* ================= 动作 ================= */

  summarizeSelected() {
    this.analyzeSelected("summary");
  }

  analyzeSelected(mode) {
    const items = this.selectedTargetItems();
    if (!items.length) {
      this.alert("请先在文献库中选中一篇文献（或它的 PDF 附件）。");
      return;
    }
    this.openResultWindow(mode, items[0].id, null);
  }

  organizeSelected() {
    const items = this.selectedRegularItems();
    if (items.length !== 1) {
      this.alert("请选中一篇文献（其下需有子笔记或 PDF 标注）。");
      return;
    }
    this.openResultWindow("organize", items[0].id, null);
  }

  compareSelected() {
    const items = this.selectedRegularItems();
    if (items.length < 2) {
      this.alert("请至少选中两篇文献（按住 Cmd/Ctrl 或 Shift 多选）。");
      return;
    }
    if (items.length > 15) {
      this.alert("一次最多对比 15 篇文献，请减少选择。");
      return;
    }
    this.openResultWindow("compare", null, null, { ids: items.map((i) => i.id) });
  }

  openQaSelected() {
    const items = this.selectedTargetItems();
    if (!items.length) {
      this.alert("请先在文献库中选中一篇文献。");
      return;
    }
    this.openQaWindow(items[0].id);
  }

  openQaWindow(itemID, extra) {
    this.registerChrome(); // 确保 chrome 资源已注册（幂等重注册）
    const name = "zoterodeepseek-qa-" + itemID;
    if (!Zotero.DeepSeek._windowArgs) {
      Zotero.DeepSeek._windowArgs = new Map();
    }
    Zotero.DeepSeek._windowArgs.set(name, Object.assign({ itemID: itemID }, extra || {}));
    try {
      Services.ww.openWindow(
        null,
        "chrome://zdsfinal/content/windows/qa.xhtml",
        name,
        "chrome,alwaysRaised,centerscreen,resizable=yes,width=920,height=740",
        null
      );
    } catch (e) {
      Zotero.logError("[zotero-deepseek] openQaWindow 异常: " + e);
    }
  }

  // 把问题发送到指定条目的问答窗口（存在则聚焦发送，不存在则打开并自动提问）
  sendToQaWindow(itemID, question) {
    const name = "zoterodeepseek-qa-" + itemID;
    try {
      const enumerator = Services.wm.getEnumerator("");
      while (enumerator.hasMoreElements()) {
        const win = enumerator.getNext();
        try {
          if (win.name === name && typeof win.__zdsSend === "function") {
            win.focus();
            win.__zdsSend(question);
            return;
          }
        } catch (e) {}
      }
    } catch (e) {}
    this.openQaWindow(itemID, { initialQuestion: question });
  }

  // 论文问答：history 为窗口维护的对话历史（不含论文块），
  // 论文全文只注入到第一条用户消息，后续轮次复用上下文缓存
  async runQa({ itemID, history, onProgress }) {
    const say = (m) => {
      try {
        if (onProgress) {
          onProgress(m);
        }
      } catch (e) {}
    };
    const lang = this.api.getPref("answerLang", "zh");

    if (!this._qaContexts) {
      this._qaContexts = new Map();
    }
    let ctx = this._qaContexts.get(itemID);
    if (!ctx) {
      let item;
      try {
        item = Zotero.Items.get(itemID);
      } catch (e) {
        throw new Error("未找到该文献条目，可能已被删除。");
      }
      say("正在加载论文全文（首次约 10~20 秒，之后复用缓存）…");
      const timeoutMs = parseInt(this.api.getPref("fulltextTimeout", "20"), 10) * 1000;
      const { meta, fulltext } = await this.extract.buildItemPayload(item, "qa", timeoutMs);
      ctx = { meta, fulltext };
      this._qaContexts.set(itemID, ctx);
    }

    const paperBlock = this.prompts.qaPaperBlock(ctx.meta, ctx.fulltext);
    const apiMessages = [{ role: "system", content: this.prompts.qaSystem(lang) }];
    const hist = (history && history.length ? history : [{ role: "user", content: "请概括这篇论文" }]);
    apiMessages.push({
      role: "user",
      content: paperBlock + "\n\n请先阅读以上论文内容。\n\n问题：" + (hist[0].content || ""),
    });
    for (let i = 1; i < hist.length; i++) {
      apiMessages.push(hist[i]);
    }
    // 防超长：保留系统提示 + 论文块首条 + 最近 40 条
    if (apiMessages.length > 42) {
      apiMessages.splice(2, apiMessages.length - 42);
    }

    say("正在生成回答…");
    const answer = await this.api.chat({
      messages: apiMessages,
      temperature: 0.3,
      maxTokens: 2048,
      timeoutMs: 180000,
      onProgress: (bytes) => say("正在生成…（已接收 " + (bytes / 1024).toFixed(0) + " KB）"),
    });
    return { answer };
  }

  openResultWindow(mode, itemID, text, extra) {
    this.registerChrome(); // 确保 chrome 资源已注册（幂等重注册）
    // Firefox 140 的 openWindow 第 5 个参数不接受 JS 字符串（会抛
    // NS_ERROR_XPC_BAD_CONVERT_JS），改用窗口名 + 全局 Map 传参
    const name = itemID
      ? "zoterodeepseek-result-" + itemID + "-" + mode
      : "zoterodeepseek-" + mode + "-" + Date.now();
    if (!Zotero.DeepSeek._windowArgs) {
      Zotero.DeepSeek._windowArgs = new Map();
    }
    Zotero.DeepSeek._windowArgs.set(
      name,
      Object.assign({ mode: mode, itemID: itemID || null, text: text || "" }, extra || {})
    );
    try {
      Services.ww.openWindow(
        null,
        "chrome://zdsfinal/content/windows/result.xhtml",
        name,
        "chrome,alwaysRaised,centerscreen,resizable=yes,width=960,height=740",
        null
      );
    } catch (e) {
      Zotero.logError("[zotero-deepseek] openResultWindow 异常: " + e);
    }
  }

  openPrefs() {
    this.registerChrome(); // 确保 chrome 资源已注册（幂等重注册）
    Services.ww.openWindow(
      null,
      "chrome://zdsfinal/content/windows/prefs.xhtml",
      "zoterodeepseek-prefs",
      "chrome,alwaysRaised,centerscreen,resizable=yes,width=600,height=640",
      null
    );
  }

  translateFocusedSelection() {
    const win = Services.focus.focusedWindow;
    let text = "";
    try {
      text = win && win.getSelection ? win.getSelection().toString() : "";
    } catch (e) {}
    text = (text || "").trim();
    if (!text) {
      this.alert(
        "未检测到选中文本。\n\n• 在 PDF 阅读器中选中文字后，可直接点击划词弹窗里的“DeepSeek 翻译”按钮；\n• 本菜单项用于翻译阅读器之外窗口里选中的文本。"
      );
      return;
    }
    this.openResultWindow("translate", null, text);
  }

  /* ================= 核心分析 ================= */

  async runAnalysis({ mode, itemID, text, ids, onProgress }) {
    const extraIds = ids || null;
    const say = (msg) => {
      try {
        if (onProgress) {
          onProgress(msg);
        }
      } catch (e) {}
    };
    const lang = this.api.getPref("answerLang", "zh");

    // 划词翻译
    if (mode === "translate") {
      say("正在调用 DeepSeek（" + this.api.getPref("model", "deepseek-chat") + "）翻译…");
      const t0 = Date.now();
      const translation = await this.api.chat({
        system: this.prompts.translateSystem(),
        user: this.prompts.translateUser(text),
        temperature: 0.2,
        maxTokens: 4096,
        timeoutMs: 120000,
        onProgress: (bytes) => say("正在翻译…（已接收 " + (bytes / 1024).toFixed(0) + " KB）"),
      });
      return {
        kind: "translate",
        meta: {},
        fulltextChars: 0,
        elapsedMs: Date.now() - t0,
        result: { translation },
      };
    }

    // 阅读笔记整理：收集子笔记与 PDF 标注（背景用元数据+摘要，不提取全文）
    if (mode === "organize") {
      let itemO;
      try {
        itemO = Zotero.Items.get(itemID);
      } catch (e) {
        throw new Error("未找到该文献条目，可能已被删除。");
      }
      say("正在收集该文献的子笔记与 PDF 标注…");
      const { notesText, annotationsText } = this.extract.collectReadingMaterials(itemO);
      if (!notesText && !annotationsText) {
        throw new Error("该文献没有可整理的子笔记或 PDF 标注。");
      }
      const { meta: metaO } = await this.extract.buildItemPayload(itemO, "meta");
      say("已收集材料，正在调用 DeepSeek 整理…");
      const t0o = Date.now();
      const contentO = await this.api.chat({
        system: this.prompts.organizeSystem(lang),
        user: this.prompts.organizeUser(metaO, notesText, annotationsText, lang),
        maxTokens: 4000,
        timeoutMs: 300000,
        onProgress: (bytes) => say("正在生成…（已接收 " + (bytes / 1024).toFixed(0) + " KB）"),
      });
      return {
        kind: "organize",
        meta: metaO,
        fulltextChars: 0,
        elapsedMs: Date.now() - t0o,
        result: { markdown: contentO },
      };
    }

    // 多篇对比：基于元数据与摘要，不逐篇提取全文（保证批量速度）
    if (mode === "compare") {
      const ids = extraIds || [];
      if (ids.length < 2) {
        throw new Error("对比至少需要两篇文献。");
      }
      say("正在读取 " + ids.length + " 篇文献信息…");
      const entries = [];
      for (const id of ids) {
        let item;
        try {
          item = Zotero.Items.get(id);
        } catch (e) {
          continue;
        }
        const { meta } = await this.extract.buildItemPayload(item, "meta");
        entries.push({ id, meta });
      }
      if (entries.length < 2) {
        throw new Error("有效的文献条目不足两篇。");
      }
      say("已读取 " + entries.length + " 篇文献，正在调用 DeepSeek 生成对比表…");
      const t0c = Date.now();
      const content = await this.api.chat({
        system: this.prompts.compareSystem(lang),
        user: this.prompts.compareUser(entries, lang),
        jsonMode: true,
        maxTokens: 8000,
        timeoutMs: 300000,
        onProgress: (bytes) => say("正在生成…（已接收 " + (bytes / 1024).toFixed(0) + " KB）"),
      });
      let result = this.api.parseJSON(content);
      if (!result || typeof result !== "object" || Array.isArray(result)) {
        result = { invalid: true, raw: content };
      }
      return {
        kind: "compare",
        meta: {
          compareCount: entries.length,
          titles: entries.map((e) => e.meta.title),
        },
        fulltextChars: 0,
        elapsedMs: Date.now() - t0c,
        result,
      };
    }

    let item;
    try {
      item = Zotero.Items.get(itemID);
    } catch (e) {
      throw new Error("未找到该文献条目，可能已被删除。");
    }

    say("正在读取文献全文…");
    const fulltextTimeout = parseInt(this.api.getPref("fulltextTimeout", "20"), 10);
    const { meta, fulltext } = await this.extract.buildItemPayload(item, mode, fulltextTimeout * 1000);
    if (fulltext) {
      say("已获取全文约 " + fulltext.length.toLocaleString() + " 字符，正在调用 DeepSeek…");
    } else {
      say("未获取全文（将基于元数据与摘要分析），正在调用 DeepSeek…");
    }

    // 模型边生成边返回，实时显示接收进度（提升等待体验）
    const progress = (bytes) => {
      say("正在生成…（已接收 " + (bytes / 1024).toFixed(0) + " KB）");
    };

    const t0 = Date.now();
    let content = "";
    switch (mode) {
      case "summary":
        content = await this.api.chat({
          system: this.prompts.summarizeSystem(lang),
          user: this.prompts.summarizeUser(meta, fulltext, lang),
          jsonMode: true,
          timeoutMs: 300000,
          onProgress: progress,
        });
        break;
      case "innovations":
        content = await this.api.chat({
          system: this.prompts.innovationsSystem(lang),
          user: this.prompts.innovationsUser(meta, fulltext, lang),
          timeoutMs: 300000,
          onProgress: progress,
        });
        break;
      case "methods":
        content = await this.api.chat({
          system: this.prompts.methodsSystem(lang),
          user: this.prompts.methodsUser(meta, fulltext, lang),
          timeoutMs: 300000,
          onProgress: progress,
        });
        break;
      default:
        throw new Error("未知分析模式：" + mode);
    }

    let result;
    if (mode === "summary") {
      result = this.api.parseJSON(content);
      if (!result || typeof result !== "object" || Array.isArray(result)) {
        result = { invalid: true, raw: content, oneSentence: "", summary: content };
      }
    } else {
      result = { markdown: content };
    }

    return {
      kind: mode,
      meta,
      fulltextChars: fulltext.length,
      elapsedMs: Date.now() - t0,
      result,
    };
  }

  alert(msg) {
    try {
      Services.prompt.alert(null, "Zotero DeepSeek 助手", msg);
    } catch (e) {}
  }
};
