/*
 * Zotero DeepSeek 助手 —— 主逻辑
 *
 * 负责：菜单注入（工具菜单 + 条目右键菜单）、分析调度、
 * 结果窗口/设置窗口的打开、偏好管理、chrome 内容注册。
 */

var ZoteroDeepSeek = class ZoteroDeepSeek {
  constructor(data) {
    this.id = data.id;
    this.version = data.version;
    this.rootURI = data.rootURI;
    this.api = DeepSeekAPI;
    this.preview = DeepSeekPreview;
    this.usage = DeepSeekUsage;
    this.prompts = DeepSeekPrompts;
    this.templates = DeepSeekTemplates;
    this.citations = DeepSeekCitations;
    this.sources = DeepSeekSources;
    this.extract = DeepSeekExtract;
    this.readerPopup = DeepSeekReaderPopup;
    this.chatUI = DeepSeekChatUI;
    this.markdown = DeepSeekMarkdown;
    this._windowArgs = new Map();
  }

  async startup() {
    try {
      this.ensureDefaultPrefs();
      this.backup = new DSBackup(this);
      await this.backup.beforeOpen();
      this.workspace = new DSWorkspaceState();
      try { await this.workspace.init(); } catch(e) { Zotero.logError(e); }
      this.archive = new DeepSeekArchive();
      this.chats = new DeepSeekChats(this);
      this.library = new DeepSeekLibrary(this);
      this.discovery = new DeepSeekDiscovery(this);
      this.projects = new DeepSeekProjects(this);
      this.tracker = new DSTracker(this);
      this.ocr = new DeepSeekOCR(this);
      this.library.tools = new DeepSeekLibraryTools(this.library);
      this.research = new DeepSeekResearch(this);
      this.explore = new DeepSeekExplore(this);
      this.vision = new DeepSeekVision(this);
      this.visualPrefs = new DSVisualPrefs(this);
      this.visual = new DSVisual(this);
      this.sidebar = new DeepSeekSidebar(this);
      Zotero.DeepSeek = this;
      this.readerPopup.register();
      this.registerMenus();
      this.sidebar.register();
      this.tracker.start();
      this.backup.afterOpen();
      this.syncService = new DSSyncService(this);
      try { await this.syncService.start(); } catch(e) { Zotero.logError(e); }
      try { this.library.tools.register(); } catch (e) { Zotero.logError(e); }
      try { this.vision.register(); } catch (e) { Zotero.logError(e); }
      Zotero.debug(
        "[zotero-deepseek] 已就绪 · model=" + this.api.modelOptions().model
      );
    } catch (e) {
      Zotero.logError(e);
    }
  }

  async shutdown(reason) {
    this.api.shutdownPlan?.();
    try { await this.syncService?.shutdown(); } catch(e) { Zotero.logError(e); }
    this.library?.tools?.shutdown();
    this.visual?.shutdown();
    this.vision?.unregister();
    this.readerPopup.unregister();
    this.unregisterMenus();
    this.sidebar?.unregister();
    for (const win of Services.wm.getEnumerator(null)) {
      if (win.document.documentURI.startsWith("chrome://zdsfinal/content/windows/")) {
        win.close();
      }
    }
    if (Zotero.DeepSeek === this) {
      delete Zotero.DeepSeek;
    }
    this._chromeHandle?.destruct();
    this._chromeHandle = null;
    try { await this.tracker?.shutdown(); } catch(e) { Zotero.logError(e); }
    await this.chats?.shutdown();
    await this.ocr?.shutdown?.();
    await this.projects?.pending;
    await this.archive?.pending;
    await this.library?.history.pending;
    await this.library?.index.pending;
    await this.workspace?.flush();
    await this.backup?.close(reason);
    this.sources.clear();
  }

  onMainWindowLoad() {
    // 菜单由 Zotero.MenuManager 在菜单打开时自动渲染，无需在此挂载
  }

  onMainWindowUnload(win) {
    this.sidebar?.detach(win.document);
  }

  registerChrome() {
    if (this._chromeHandle) {
      return;
    }
    // 打开首个窗口时注册一次，持有注册句柄，直到插件停用。
    // Gecko 153 的 getService 要求传入 nsIID，旧版沙箱可能没有 Ci。
    const { XPCOMUtils } = ChromeUtils.importESModule("resource://gre/modules/XPCOMUtils.sys.mjs");
    const services = {};
    XPCOMUtils.defineLazyServiceGetter(
      services,
      "aomStartup",
      "@mozilla.org/addons/addon-manager-startup;1",
      typeof Ci === "undefined" ? "amIAddonManagerStartup" : Ci.amIAddonManagerStartup
    );
    const manifestURI = Services.io.newURI(this.rootURI + "manifest.json");
    this._chromeHandle = services.aomStartup.registerChrome(manifestURI, [
      ["content", "zdsfinal", this.rootURI + "content/"],
    ]);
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

  /* ================= 菜单 ================= */

  registerMenus() {
    this._menuIDs = [];
    // Zotero 11 每个窗口和文献库标签页都有自己的选择。菜单上下文中的
    // 空数组也有效，不能改用其他窗口里上一次选中的条目。
    const command = (label, run, visible) => {
      const show = (_event, ctx) => {
        ctx.menuElem.setAttribute("label", label);
        if (visible) {
          ctx.setVisible(visible(ctx.items));
        }
      };
      return {
        menuType: "menuitem",
        onShowing: show,
        onShown: show,
        onCommand: (_event, ctx) => {
          try {
            run(ctx.items, ctx);
          } catch (e) {
            Zotero.logError(e);
          }
        },
      };
    };
    const buildSubmenu = (isItemMenu) => {
      const menus = [
        command(isItemMenu ? "总结这篇文献" : "总结选中文献", items => this.analyzeSelected("summary", items)),
        command("分章节总结…", items => this.analyzeSelected("summary", items, true),
          items => this.selectedDeepItems(items).length < 2),
        command("论文问答", (items, ctx) => this.openQaSelected(items, ctx.tabID)),
        command("扫描件文字识别…", (items, ctx) => {
          const reader = ctx.tabType === "reader" && Zotero.Reader.getByTabID(ctx.tabID);
          const itemID = reader?.itemID || this.selectedTargetItems(items)[0]?.id;
          if (itemID) this.ocr.open(itemID);
          else this.alert("请先选择或打开一篇 PDF。");
        }, items => !isItemMenu || this.selectedTargetItems(items).length === 1),
        command("文献库问答…", (_items, ctx) => this.library.open(ctx, isItemMenu ? "selection" : "library")),
        command("研究动态…", (_items,ctx) => this.tracker.open(this.library.context(ctx, "library").libraryID)),
        command("查找相似文献…", (items, ctx) => {
          const anchorID = this.selectedDeepItems(items)[0]?.id;
          if (anchorID) this.explore.open({ config: this.library.context(ctx, "library"), scope: "library",
            mode: "similar", anchorID, profileID: this.api.activeProfileID() });
        }, items => this.selectedDeepItems(items).length === 1),
        command("多篇对比", items => this.compareSelected(items), items => this.selectedRegularItems(items).length >= 2),
        command("全文深度对比…", items => this.compareSelected(items, true),
          items => this.selectedDeepItems(items).length >= 2),
        command("提取创新点", items => this.analyzeSelected("innovations", items)),
        command("提取试验方法", items => this.analyzeSelected("methods", items)),
        command("整理阅读笔记", items => this.organizeSelected(items), selection => {
          const items = this.selectedRegularItems(selection);
          return items.length === 1 && this.extract.hasReadingMaterials(items[0]);
        }),
      ];
      if (!isItemMenu) {
        menus.push({ menuType: "separator" });
        menus.push(command("图表问答…", (_items, ctx) => this.vision.open(ctx.win || Zotero.getMainWindow())));
        menus.push(command("文献图谱与时间线…", (_items, ctx) => this.explore.open({
          config: this.library.context(ctx, "library"), scope: "library", mode: "graph", profileID: this.api.activeProfileID(),
        })));
        menus.push(command("翻译选中文本", () => this.translateFocusedSelection()));
      }
      menus.push({ menuType: "separator" });
      menus.push(command("管理快捷提问…", () => this.openPrefs("templates")));
      menus.push(command("自定义侧边栏…", (_items, ctx) => this.sidebar.openLayout(ctx.tabType)));
      menus.push(command("用量与费用…", () => this.openPrefs("usage")));
      menus.push(command("数据与备份…", () => this.backup.open()));
      menus.push(command("设置…", () => this.openPrefs()));
      return {
        menuType: "submenu",
        onShowing: (_event, ctx) => ctx.menuElem.setAttribute("label", "DeepSeek 助手"),
        menus,
      };
    };

    const regs = [
      {
        menuID: "zoterodeepseek-tools",
        target: "main/menubar/tools",
        menus: [buildSubmenu(false)],
      },
      {
        menuID: "zoterodeepseek-item",
        target: "main/library/item",
        menus: [buildSubmenu(true)],
      },
      {
        menuID: "zoterodeepseek-collection",
        target: "main/library/collection",
        menus: [{
          menuType: "menuitem",
          onShowing: (_event, ctx) => {
            ctx.menuElem.setAttribute("label", "DeepSeek · 在此分类中提问…");
            const rows = ctx.collectionTreeRows;
            ctx.setVisible(rows?.length === 1 && !!rows[0]?.isCollection?.());
          },
          onCommand: (_event, ctx) => this.library.open(ctx, "collection"),
        }],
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
          this._menuIDs.push(res);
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

  selectedItems() {
    return Zotero.getActiveZoteroPane()?.getSelectedItems() || [];
  }

  selectedRegularItems(items = this.selectedItems()) {
    return items.filter(item => item && item.isRegularItem());
  }

  selectedDeepItems(items = this.selectedItems()) {
    // 同选父条目和附件时，以明确指定的 PDF 为准。保留同一篇下分别选中的附件。
    const selected = items.filter(item => item && (item.isRegularItem() || item.isPDFAttachment()));
    const parents = new Set(selected.filter(item => item.isPDFAttachment()).map(item => item.parentItemID));
    return selected.filter(item => !parents.has(item.id));
  }

  selectedTargetItems(items = this.selectedItems()) {
    const regulars = this.selectedRegularItems(items);
    if (regulars.length) {
      return regulars;
    }
    // 阅读器标签页或直接选中的 PDF 必须保留附件 ID，避免读到同一条目的另一份 PDF。
    const targets = new Map();
    for (const item of items) {
      // 标签页关闭或其条目被删除时，Zotero.Items.get() 可返回 false。
      if (!item) {
        continue;
      }
      const target = item.isPDFAttachment() ? item : item.parentItem;
      if (target && (target.isRegularItem() || target.isPDFAttachment())) {
        targets.set(target.id, target);
      }
    }
    return [...targets.values()];
  }

  /* ================= 动作 ================= */

  summarizeSelected() {
    this.analyzeSelected("summary");
  }

  analyzeSelected(mode, selection, deep = false) {
    const explicit = deep && this.selectedDeepItems(selection);
    const items = explicit?.length ? explicit : this.selectedTargetItems(selection);
    if (!items.length) {
      this.alert("请先在文献库中选中一篇文献（或它的 PDF 附件）。");
      return;
    }
    this.openResultWindow(mode, items[0].id, null, { deep });
  }

  organizeSelected(selection) {
    const items = this.selectedRegularItems(selection);
    if (items.length !== 1) {
      this.alert("请选中一篇文献（其下需有子笔记或 PDF 标注）。");
      return;
    }
    this.openResultWindow("organize", items[0].id, null);
  }

  compareSelected(selection, deep = false) {
    const items = deep ? this.selectedDeepItems(selection) : this.selectedRegularItems(selection);
    if (items.length < 2) {
      this.alert("请至少选中两篇文献（按住 Cmd/Ctrl 或 Shift 多选）。");
      return;
    }
    if (items.length > 15) {
      this.alert("一次最多对比 15 篇文献，请减少选择。");
      return;
    }
    this.openResultWindow("compare", null, null, { deep, ids: items.map((i) => i.id) });
  }

  openQaSelected(selection, tabID) {
    const items = this.selectedTargetItems(selection);
    if (!items.length) {
      this.alert("请先在文献库中选中一篇文献。");
      return;
    }
    const itemID = items[0].id;
    const panel = this.sidebar.show(tabID, itemID);
    if (panel) {
      panel.focus();
    } else {
      this.openQaWindow(itemID);
    }
  }

  openQaWindow(itemID, extra) {
    this.registerChrome();
    const name = "zoterodeepseek-qa-" + itemID;
    const existing = Services.ww.getWindowByName(name, null);
    if (existing && !existing.closed) {
      existing.focus();
      if (extra?.initialQuestion) {
        existing.__zdsSend?.(extra.initialQuestion);
      }
      return;
    }
    this._windowArgs.set(name, { itemID, ...extra });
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

  sendToQaWindow(itemID, question, tabID) {
    const panel = this.sidebar.show(tabID, itemID);
    if (panel) {
      panel.send(question);
    } else {
      this.openQaWindow(itemID, { initialQuestion: question });
    }
  }

  // 在读取文献之前确定本次任务的服务，避免异步提取期间切换配置导致误发。
  task(mode, profileID) {
    const id = profileID || this.templates.profileID(mode) || this.api.activeProfileID();
    const profile = this.api.profileInfo(id);
    let total = null;
    const extra = this.templates.instruction(mode);
    const lang = profile.answerLang || "zh";
    const system = (base, source) => [
      base,
      extra && (lang === "en" ? "Additional preference, preserving output format and citation rules:\n" :
        "用户补充要求（保留任务规定的输出格式和引用要求）\n") + extra,
      source && this.sources.instruction(source, lang, mode),
    ].filter(Boolean).join("\n\n");
    return {
      lang, id, profile, modelLabel: profile.label, system,
      usage: () => total,
      chat: options => {
        const current = this.api.profileInfo(id);
        if (current.model !== profile.model || current.baseUrl !== profile.baseUrl ||
            current.provider !== profile.provider || current.thinking?.type !== profile.thinking?.type) {
          throw new Error("任务执行期间模型已更改，请重新开始。");
        }
        return this.api.chat({
          ...options, profileID: id, expectedBase: profile.baseUrl,
          taskMode: mode, onUsage: record => { total = this.usage.combine(total ? [total, record] : [record]); },
          maxTokens: Math.min(options.maxTokens || Infinity, profile.maxTokens || 4096),
        });
      },
    };
  }

  async runQa({ itemID, history, onProgress, onDelta, signal, profileID, semantic }) {
    const item = Zotero.Items.get(itemID);
    if (!item) throw new Error("未找到该文献条目，可能已被删除。");
    const task = this.task("qa", profileID);
    const timeoutMs = Number(this.api.getPref("fulltextTimeout", 20)) * 1000;
    onProgress?.("正在读取 PDF 与页码…");
    let source = await this.sources.read(item, semantic ? "full" : "qa", timeoutMs, signal, history.at(-1).content);
    if (signal?.aborted) return;
    if (semantic) source = await DeepSeekSemantic.search(source, history, { task, signal, onProgress });
    if (history.at(-1)?.selection) {
      source = await DeepSeekReading.withSelection(this, item, source, history.at(-1).selection, timeoutMs, signal);
    }
    if (signal?.aborted) return;
    const visual = await this.visual?.enrich({ scope:"qa", task, docs:[{...source,itemID}],
      question:history.at(-1).content,signal,onProgress });
    const paper = this.prompts.qaPaperBlock(source.meta, source.fulltext) + (visual?.text || "");
    // 已保存的依据片段只供本地定位。换模型时不会重发旧的引文、密钥或模型配置。
    const recent = history.slice(-41).map(({ role, content }) => ({
      role, content: role === "assistant" ? this.citations.expand(content).replace(/\[P\d+\.\d+\]/g, "") : content,
    }));
    recent[0].content = paper + "\n\n请先阅读以上论文内容。\n\n问题：" + recent[0].content;
    onProgress?.(source.sourceLabel + " · 正在生成回答…");
    const answer = await task.chat({
      messages: [{ role: "system", content: task.system(this.prompts.qaSystem(task.lang), source) }, ...recent],
      signal, onDelta, timeoutMs: 180000,
    });
    return {
      answer, visual:visual?.summary, modelLabel: task.modelLabel, sourceLabel: source.sourceLabel, usage: task.usage(),
      citations: this.citations.collect(answer, source),
    };
  }

  openResultWindow(mode, itemID, text, extra) {
    this.registerChrome();
    // Firefox 140 的 openWindow 第 5 个参数不接受 JS 字符串（会抛
    // NS_ERROR_XPC_BAD_CONVERT_JS），改用窗口名 + 全局 Map 传参
    const name = itemID
      ? "zoterodeepseek-result-" + itemID + "-" + mode
      : "zoterodeepseek-" + mode + "-" + Date.now() + (extra?.deep ? "-deep" : "");
    const existing = Services.ww.getWindowByName(name, null);
    if (existing && !existing.closed) {
      existing.__zdsShowDepth?.(!!extra?.deep);
      existing.focus();
      return;
    }
    this._windowArgs.set(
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

  openPrefs(page = "models") {
    this.registerChrome();
    this._prefsPage = page;
    const existing = Services.ww.getWindowByName("zoterodeepseek-prefs", null);
    if (existing && !existing.closed) {
      existing.__zdsShowPage?.(page);
      existing.focus();
      return;
    }
    Services.ww.openWindow(
      null,
      "chrome://zdsfinal/content/windows/prefs.xhtml",
      "zoterodeepseek-prefs",
      "chrome,centerscreen,resizable=yes,width=790,height=690",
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

  // 准备阶段只在本地读取与分组。确认前不向模型发送文献。
  async prepareDeep({ mode, itemID, ids, signal, onProgress }) {
    const targets = mode === "summary" ? [itemID] : ids;
    if (mode !== "summary" && (mode !== "compare" || !targets || targets.length < 2 || targets.length > 15)) {
      throw new Error("请选择 2 至 15 篇文献进行全文深度对比。");
    }
    const task = this.task(mode);
    const papers = [];
    const timeout = Number(this.api.getPref("fulltextTimeout", 20)) * 1000;
    for (const [i, id] of targets.entries()) {
      if (signal?.aborted) throw new Error("已停止准备。");
      const item = Zotero.Items.get(id);
      if (!item || item.deleted) throw new Error("未找到第 " + (i + 1) + " 篇文献。");
      const title = this.extract.paperItem(item).getField("title") || "文献 " + (i + 1);
      onProgress?.("本地读取 " + (i + 1) + "/" + targets.length + " · " + title);
      const paper = await this.sources.read(item, "full", timeout, signal);
      if (signal?.aborted) throw new Error("已停止准备。");
      if (!paper.blocks.length) {
        throw new Error("《" + title + "》缺少可按页读取的正文。请检查本地 PDF、文本层和提取时间，或使用快速模式。");
      }
      const pdf = Zotero.Items.get(paper.sourceID);
      paper.sourceLabel += pdf.attachmentFilename ? " · " + pdf.attachmentFilename : "";
      papers.push(paper);
    }
    const plan = DeepSeekDeep.plan(mode, papers);
    return { ...plan, profileID: task.id, model: task.profile.model, baseUrl: task.profile.baseUrl,
      modelLabel: task.modelLabel + " · " + new URL(task.profile.baseUrl).host };
  }

  async runDeep(plan, task, { mode, signal, onProgress, onDelta }) {
    if (plan.mode !== mode || plan.profileID !== task.id || plan.model !== task.profile.model ||
        plan.baseUrl !== task.profile.baseUrl) {
      throw new Error("任务设置已更改，请重新预览后再开始。");
    }
    const { papers } = plan;
    for (const paper of papers) {
      const pdf = Zotero.Items.get(paper.sourceID);
      if (!pdf || pdf.deleted || this.sources.keyOf(pdf) !== paper.key ||
          (paper.stamp && paper.stamp !== await pdf.attachmentModificationTime)) {
        throw new Error("PDF 已更改，请重新读取文献。");
      }
    }
    const started = Date.now();
    const visual = await this.visual?.enrich({ scope:"analysis", task, docs:papers,
      question:mode==="compare"?"比较各篇论文的图像、实验条件、结果及局限。":"总结全文图像中的实验方法、主要结果、定量证据与局限。",signal,onProgress });
    const { result, sections } = await DeepSeekDeep.run(plan, { task, signal, onProgress, onDelta, visualText:visual?.text });
    const multi = mode === "compare";
    const content = JSON.stringify([result, sections]);
    return {
      kind: mode, result, sections, visual:visual?.summary, modelLabel: task.modelLabel, elapsedMs: Date.now() - started,
      meta: multi ? { compareCount: papers.length, titles: papers.map(p => p.meta.title) } : papers[0].meta,
      fulltextChars: papers.reduce((n, p) => n + p.fulltext.length, 0),
      sourceID: multi ? papers.map(p => p.sourceID) : papers[0].sourceID,
      sourceLabel: (multi ? "全文深度对比" : "分章节总结") + " · " + sections.length + " 节 · " + plan.requestCount + " 次请求",
      citations: papers.flatMap((paper, i) => this.citations.collect(content, paper, multi ? "D" + (i + 1) : "")),
    };
  }

  async runAnalysis(options) {
    const task = this.task(options.mode);
    const payload = options.deepPlan
      ? await this.runDeep(options.deepPlan, task, options)
      : await this.runQuick(options, task);
    return { ...payload, usage: task.usage() };
  }

  async runQuick({ mode, itemID, text, ids, onProgress, onDelta, signal }, task) {
    const { lang, modelLabel } = task;
    let source, visual;
    const chat = options => task.chat({
      ...options, user:options.user + (visual?.text || ""), system: task.system(options.system, source), onDelta, signal,
    });
    const extraIds = ids || null;
    const say = (msg) => {
      try {
        if (onProgress) {
          onProgress(msg);
        }
      } catch (e) {}
    };

    // 划词翻译
    if (mode === "translate") {
      say("正在使用 " + modelLabel + " 翻译…");
      const t0 = Date.now();
      const translation = await chat({
        system: this.prompts.translateSystem(),
        user: this.prompts.translateUser(text),
        temperature: 0.2,
        maxTokens: 4096,
        timeoutMs: 120000,
        onProgress: (bytes) => say("正在翻译…（已接收 " + (bytes / 1024).toFixed(0) + " KB）"),
      });
      return {
        kind: "translate", modelLabel, sourceLabel: "选中文字",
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
      say("已收集材料，正在整理…");
      const t0o = Date.now();
      const contentO = await chat({
        system: this.prompts.organizeSystem(lang),
        user: this.prompts.organizeUser(metaO, notesText, annotationsText, lang),
        maxTokens: 4000,
        timeoutMs: 300000,
        onProgress: (bytes) => say("正在生成…（已接收 " + (bytes / 1024).toFixed(0) + " KB）"),
      });
      return {
        kind: "organize", modelLabel, sourceLabel: "阅读笔记与标注",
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
      say("已读取 " + entries.length + " 篇文献，正在生成对比表…");
      const t0c = Date.now();
      visual = await this.visual?.enrich({scope:"analysis", task,
        docs:entries.map(e=>({itemID:e.id,meta:e.meta})),question:"比较各篇论文图像中的方法、测量条件、结果及局限。",signal,onProgress});
      const content = await chat({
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
        kind: "compare", visual:visual?.summary, modelLabel, sourceLabel: "摘要与元数据",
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
    source = await this.sources.read(item, mode, fulltextTimeout * 1000, signal);
    const { meta, fulltext } = source;
    visual = await this.visual?.enrich({scope:"analysis", task, docs:[{...source,itemID}],
      question:({summary:"概括实验图表中的主要结果与局限。",methods:"提取图表反映的实验方法、样品、参数与测量条件。",
        innovations:"结合图表找出创新点及其证据和局限。"})[mode],signal,onProgress});
    if (fulltext) {
      say("已获取全文约 " + fulltext.length.toLocaleString() + " 字符，正在分析…");
    } else {
      say(source.sourceLabel + " · 正在分析…");
    }

    // 模型边生成边返回，实时显示接收进度（提升等待体验）
    const progress = (bytes) => {
      say("正在生成…（已接收 " + (bytes / 1024).toFixed(0) + " KB）");
    };

    const t0 = Date.now();
    let content = "";
    switch (mode) {
      case "summary":
        content = await chat({
          system: this.prompts.summarizeSystem(lang),
          user: this.prompts.summarizeUser(meta, fulltext, lang),
          jsonMode: true,
          timeoutMs: 300000,
          onProgress: progress,
        });
        break;
      case "innovations":
        content = await chat({
          system: this.prompts.innovationsSystem(lang),
          user: this.prompts.innovationsUser(meta, fulltext, lang),
          timeoutMs: 300000,
          onProgress: progress,
        });
        break;
      case "methods":
        content = await chat({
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
      kind: mode, modelLabel, visual:visual?.summary,
      sourceLabel: source.sourceLabel,
      sourceID: source.sourceID,
      citations: this.citations.collect(content, source),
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
