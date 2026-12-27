/* 模型配置、快捷提问和任务设置共用一组草稿，保存时一起提交。 */
var { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");

(function () {
  const plugin = Zotero.DeepSeek;
  const api = plugin.api;
  const templates = plugin.templates;
  const settings = templates.read();
  const pages = ["models", "templates", "tasks", "usage"];
  const usage = plugin.usage;
  const tasks = {
    qa: ["论文问答", "区分论文直接报告的结果、作者的解释和你据此做出的推断。"],
    summary: ["文献总结", "在主要结果里保留研究对象、样本量和关键指标。"],
    methods: ["试验方法", "区分样本选择、研究条件和数据处理步骤，保留单位。"],
    innovations: ["创新点", "对照文中提及的已有研究，说明各项发现的增量。"],
    compare: ["多篇对比", "优先对比实验条件和直接观测结果，未报告的数据标为未知。"],
    organize: ["阅读笔记", "保留我写下的疑问，区分直接摘录和个人批注。"],
    translate: ["划词翻译", "保留原文的化学式、变量、参考文献编号和缩写。"],
  };
  const $ = id => document.getElementById(id);
  const fields = ["name", "baseUrl", "apiKey", "model", "temperature", "maxTokens", "answerLang"];
  const presets = {
    deepseek: { name: "DeepSeek", baseUrl: "https://api.deepseek.com", model: "deepseek-chat" },
    openai: { name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "" },
    claude: { name: "Claude", baseUrl: "https://api.anthropic.com/v1", model: "" },
    gemini: { name: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "" },
    ollama: { name: "Ollama", baseUrl: "http://localhost:11434/v1", model: "" },
    custom: { name: "自定义接口", baseUrl: "", model: "" },
  };
  const drafts = api.profilesForEditing().map(profile => ({
    ...profile,
    savedUrl: profile.baseUrl,
  }));
  let selected = drafts.find(p => p.id === api.activeProfileID());
  let testController;
  let currentTemplate = settings.items[0];
  let currentMode = "qa";
  let currentPage;

  function option(list, id, name) {
    const element = document.createElement("option");
    element.value = id;
    element.textContent = name;
    list.append(element);
  }

  function entry(list, active, name, detail, onClick) {
    const button = document.createElement("button");
    button.setAttribute("aria-current", String(active));
    button.title = [name, detail].filter(Boolean).join(" · ");
    const title = document.createElement("strong");
    title.textContent = name;
    button.append(title);
    if (detail) {
      const subtitle = document.createElement("span");
      subtitle.textContent = detail;
      button.append(subtitle);
    }
    button.addEventListener("click", onClick);
    list.append(button);
    return button;
  }

  function reveal(id) {
    $(id).querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function status(message = "", error = false) {
    $("status").textContent = message;
    $("status").classList.toggle("error", error);
    $("status").classList.toggle("success", !error && message.startsWith("连接成功"));
  }

  function capture() {
    for (const field of fields) selected[field] = $(field).value.trim();
    selected.maxTokens = Number(selected.maxTokens);
  }

  function renderProfiles() {
    const list = $("profiles");
    list.replaceChildren();
    for (const profile of drafts) {
      entry(list, profile === selected, profile.name || "未命名配置", profile.model || "待选择模型", () => {
        capture();
        select(profile);
      });
    }
    $("btn-delete").disabled = drafts.length === 1;
  }

  function updateEndpoint() {
    const base = $("baseUrl").value.trim().replace(/\/+$/, "");
    const isDeepSeek = /^https:\/\/api\.deepseek\.com(?:\/v1)?$/i.test(base);
    $("temperature").disabled = /^https:\/\/api\.(openai|anthropic)\.com\/v1$/i.test(base);
    $("temperature").title = $("temperature").disabled ? "使用模型默认温度" : "";
    $("link-key").hidden = !isDeepSeek;
    const saved = selected.hasKey && base === selected.savedUrl;
    $("clear-key").hidden = !saved;
    $("clear-key").textContent = selected.clearKey ? "恢复密钥" : "清除密钥";
    let local = false;
    try {
      local = api.isLocal(base);
    } catch (e) {}
    $("apiKey").placeholder = saved && !selected.clearKey
      ? "已保存，留空保留原密钥"
      : local ? "本地服务可留空" : "请输入此接口的密钥";

    const ids = new Set(isDeepSeek
      ? ["deepseek-chat", "deepseek-reasoner", "deepseek-flash", "deepseek-v4-pro"]
      : []);
    if (base === selected.testedUrl) {
      for (const model of selected.models) ids.add(model);
    }
    const list = $("model-list");
    list.replaceChildren();
    list.hidden = !ids.size;
    option(list, "", "选择模型");
    for (const id of ids) option(list, id, id);
    $("model-hint").textContent = isDeepSeek
      ? "deepseek-chat 和 deepseek-reasoner 分别使用 Flash 的非思考和思考模式。"
      : "测试连接可获取可用模型列表。";
  }

  function cancelTest() {
    testController?.abort();
    testController = null;
    $("btn-test").disabled = false;
    status();
  }

  function select(profile) {
    cancelTest();
    selected = profile;
    for (const field of fields) $(field).value = selected[field] ?? "";
    renderProfiles();
    updateEndpoint();
    reveal("profiles");
  }

  function add() {
    const preset = presets[$("add-profile").value];
    if (!preset) return;
    $("add-profile").value = "";
    capture();
    const profile = {
      id: crypto.randomUUID(),
      ...preset,
      temperature: "0.3",
      maxTokens: 4096,
      answerLang: selected.answerLang,
    };
    let number = 2;
    while (drafts.some(p => p.name === profile.name)) {
      profile.name = preset.name + " " + number++;
    }
    drafts.push(profile);
    select(profile);
    $("name").select();
  }

  function remove() {
    if (drafts.length < 2) return;
    const index = drafts.indexOf(selected);
    drafts.splice(index, 1);
    select(drafts[Math.max(0, index - 1)]);
    const used = Object.values(settings.tasks).some(task => task.profileID && !drafts.some(p => p.id === task.profileID));
    status("保存后删除该配置及其密钥。" + (used ? "使用该配置的任务将跟随全局模型。" : "取消可恢复本次更改。"));
  }

  function validate(profile) {
    if (!profile.name) return "请输入配置名称。";
    if (drafts.some(p => p !== profile && p.name === profile.name)) {
      return "请为每个配置使用不同的名称。";
    }
    let baseUrl;
    try {
      baseUrl = api.normalizeURL(profile.baseUrl);
    } catch (error) {
      return error.message;
    }
    if (profile.hasKey && profile.savedUrl !== baseUrl && !profile.apiKey && !api.isLocal(baseUrl)) {
      return "接口地址已变化，请填写对应的密钥，或添加一个新配置。";
    }
    if (!profile.model) return "请填写模型 ID，也可以先测试连接获取模型列表。";
    const temp = Number(profile.temperature);
    if (!profile.temperature || !Number.isFinite(temp) || temp < 0 || temp > 2) {
      return "温度需在 0 到 2 之间。";
    }
    if (!Number.isInteger(profile.maxTokens) || profile.maxTokens < 256 || profile.maxTokens > 131072) {
      return "最大输出长度需为 256 到 131072 之间的整数。";
    }
  }

  // 快捷提问

  function renderTemplates() {
    const list = $("templates");
    list.replaceChildren();
    for (const item of settings.items) {
      entry(list, item === currentTemplate, item.name.trim() || "未命名提问", "", () => selectTemplate(item));
    }
    const index = settings.items.indexOf(currentTemplate);
    $("btn-template-up").disabled = index <= 0;
    $("btn-template-down").disabled = index === settings.items.length - 1;
    $("template-editor").hidden = !currentTemplate;
    $("template-hint").textContent = currentTemplate
      ? "保存后，侧栏和独立问答窗口将按列表顺序显示这些按钮。"
      : "还没有快捷提问。点击「新建提问」创建按钮，也可以恢复默认提问。";
  }

  function selectTemplate(item) {
    status();
    currentTemplate = item;
    $("template-name").value = item?.name || "";
    $("template-prompt").value = item?.prompt || "";
    renderTemplates();
    reveal("templates");
  }

  function moveTemplate(offset) {
    const items = settings.items;
    const index = items.indexOf(currentTemplate);
    if (!items[index + offset]) return;
    items.splice(index, 1);
    items.splice(index + offset, 0, currentTemplate);
    renderTemplates();
    reveal("templates");
  }

  function insertVariable(key) {
    const input = $("template-prompt");
    input.focus();
    input.setRangeText("{{" + key + "}}", input.selectionStart, input.selectionEnd, "end");
    currentTemplate.prompt = input.value;
  }

  // 各任务可跟随当前全局模型，也可指定某个配置。将 ID 存在任务里，不复制密钥。

  function taskFor(mode) {
    return settings.tasks[mode] ??= { profileID: null, instruction: "" };
  }

  function renderTasks() {
    const list = $("tasks");
    list.replaceChildren();
    for (const [mode, [name]] of Object.entries(tasks)) {
      const task = taskFor(mode);
      const profile = drafts.find(p => p.id === task.profileID);
      const subtitle = mode === "qa" ? "使用问答框选择" : profile?.name || "跟随全局";
      const row = entry(list, mode === currentMode, name, subtitle, () => selectTask(mode));
      row.dataset.mode = mode;
    }
    const task = taskFor(currentMode);
    const profile = drafts.find(p => p.id === task.profileID) || selected;
    const useGlobal = currentMode === "qa" || $("task-profile").value === "";
    $("task-hint").textContent = (useGlobal ? "跟随问答框选择，当前为 " : "本任务的内容将发送至 ")
      + (useGlobal ? selected.name + " · " + selected.model : profile.baseUrl) + "。";
  }

  function selectTask(mode) {
    status();
    currentMode = mode;
    const [label, example] = tasks[mode];
    const task = taskFor(mode);
    const list = $("task-profile");
    list.replaceChildren();
    option(list, "", mode === "qa" ? "在问答框中选择" : "跟随全局模型");
    list.disabled = mode === "qa";
    if (!list.disabled) {
      for (const profile of drafts) option(list, profile.id, profile.name + " · " + profile.model);
      if (drafts.some(p => p.id === task.profileID)) list.value = task.profileID;
    }
    $("task-title").textContent = label;
    $("task-instruction").value = task.instruction;
    $("task-instruction").placeholder = "例如，" + example;
    renderTasks();
    reveal("tasks");
  }

  // 估价配置独立于当前正在使用的模型。选择不同的价目表不会切换全局配置。
  const priceFields = ["input", "output", "cached", "currency"];
  let priceProfile;
  function showRates(profile) {
    priceProfile = profile;
    const list = $("usage-profile");
    list.replaceChildren();
    for (const draft of drafts) option(list, draft.id, draft.name + " · " + draft.model);
    list.value = profile.id;
    list.title = list.selectedOptions[0]?.textContent || "";
    for (const key of priceFields) {
      $("price-" + key).value = profile.pricing?.[key] ?? (key === "currency" ? "CNY" : "");
    }
  }

  function usageRow(entry, recent) {
    const el = document.createElement("div");
    el.className = "usage-row";
    const service = document.createElement("strong");
    const cost = document.createElement("span");
    const details = document.createElement("small");
    service.textContent = entry.name === entry.model ? entry.name : entry.name + " · " + entry.model;
    cost.textContent = usage.label(entry);
    const parts = [];
    if (recent) {
      parts.push(new Date(entry.time).toLocaleString("zh-CN", { hour12: false }));
      parts.push(({ library: "文献库问答", matrix: "证据矩阵", review: "深度研究", verify: "引文核查",
        discovery: "AI 选文", explore: "文库管理", vision: "图表问答", embeddings: "向量检索", rerank: "模型精排" })[entry.task] || tasks[entry.task]?.[0] || "模型请求");
      if (entry.partial) parts.push("中断");
    } else {
      parts.push(entry.requests + " 次");
    }
    parts.push(entry.estimated ? "文本估算" : "接口上报");
    parts.push("输入 " + entry.input.toLocaleString("zh-CN"), "输出 " + entry.output.toLocaleString("zh-CN"));
    if (entry.cached) parts.push("缓存 " + entry.cached.toLocaleString("zh-CN"));
    details.textContent = parts.join(" · ");
    el.title = usage.detail(entry);
    el.append(service, cost, details);
    return el;
  }

  function renderUsage() {
    if (currentPage !== "usage") return;
    const summary = $("usage-summary");
    const groups = $("usage-groups");
    const history = $("usage-history");
    summary.replaceChildren();
    groups.replaceChildren();
    history.replaceChildren();
    $("usage-reset").disabled = false;
    try {
      const data = usage.read();
      const sum = usage.combine(data.groups);
      if (!sum) {
        summary.textContent = "暂无用量";
        $("usage-reset").disabled = true;
        groups.textContent = "发起请求后会按模型统计。";
        history.textContent = "仅在本机保留最近 " + usage.limit + " 次请求的用量。";
        return;
      }
      const heading = document.createElement("strong");
      heading.textContent = usage.label(sum);
      summary.append(heading);
      for (const line of usage.detail(sum).split("\n")) {
        if (line === heading.textContent) continue;
        const text = document.createElement("span");
        text.textContent = line;
        summary.append(text);
      }
      for (const group of data.groups) groups.append(usageRow(group, false));
      for (const row of data.recent) history.append(usageRow(row, true));
    } catch {
      summary.textContent = "用量记录无法读取。原记录仍然保留。";
    }
  }

  $("usage-profile").addEventListener("change", () => {
    showRates(drafts.find(p => p.id === $("usage-profile").value) || selected);
  });
  for (const key of priceFields) {
    const input = $("price-" + key);
    input.addEventListener(key === "currency" ? "change" : "input", () => {
      priceProfile.pricing = { ...priceProfile.pricing, [key]: input.value.trim() };
      status();
    });
  }
  $("usage-reset").addEventListener("click", () => {
    $("usage-reset-prompt").hidden = false;
    $("usage-cancel").focus();
  });
  $("usage-cancel").addEventListener("click", () => {
    $("usage-reset-prompt").hidden = true;
    $("usage-reset").focus();
  });
  $("usage-confirm").addEventListener("click", () => {
    try {
      usage.reset();
      $("usage-reset-prompt").hidden = true;
      renderUsage();
      status("已清空本机用量统计。");
    } catch {
      status("清空失败，请重试。", true);
    }
  });
  if (typeof Services !== "undefined") {
    Services.obs.addObserver(renderUsage, "zds-usage-changed");
    window.addEventListener("unload", () => Services.obs.removeObserver(renderUsage, "zds-usage-changed"), { once: true });
  }

  function showPage(page) {
    if (!pages.includes(page)) page = "models";
    if (currentPage === "models") capture();
    cancelTest();
    currentPage = page;
    for (const key of pages) {
      $("page-" + key).hidden = key !== page;
      $("tab-" + key).setAttribute("aria-current", String(key === page));
    }
    $("btn-test").hidden = page !== "models";
    $("usage-reset-prompt").hidden = true;
    if (page === "templates") selectTemplate(currentTemplate);
    else if (page === "tasks") selectTask(currentMode);
    else if (page === "usage") {
      showRates(selected);
      renderUsage();
    }
    else reveal("profiles");
    if (settings.invalid) status("无法读取旧版提示词。请检查后点击「恢复默认提问」以重新设置。", true);
  }

  function save() {
    capture();
    for (const profile of drafts) {
      const message = validate(profile);
      if (message) {
        showPage("models");
        select(profile);
        status(message, true);
        return;
      }
      try {
        usage.pricing(profile.pricing);
      } catch (error) {
        showPage("usage");
        showRates(profile);
        status(error.message, true);
        return;
      }
    }
    if (settings.invalid) {
      showPage("templates");
      return;
    }
    const seen = new Set();
    for (const item of settings.items) {
      const name = item.name.trim();
      if (!name || seen.has(name) || !item.prompt.trim()) {
        showPage("templates");
        selectTemplate(item);
        const field = !name || seen.has(name) ? "template-name" : "template-prompt";
        $(field).focus();
        status(seen.has(name) ? "请为每个快捷提问使用不同的名称。" : "请填写按钮名称和提问内容。", true);
        return;
      }
      seen.add(name);
    }
    try {
      templates.save(settings, drafts, () => api.saveProfiles(drafts, selected.id));
      window.close();
    } catch (error) {
      status(error.message, true);
    }
  }

  async function test() {
    capture();
    const controller = new AbortController();
    testController = controller;
    $("btn-test").disabled = true;
    status("正在测试连接…");
    try {
      const baseUrl = api.normalizeURL(selected.baseUrl);
      const useSaved = !selected.clearKey && selected.savedUrl === baseUrl;
      const result = await api.listModels(selected.apiKey, baseUrl, useSaved ? selected.id : null, controller.signal);
      if (controller.signal.aborted) return;
      selected.models = result.map(m => m.id).filter(Boolean);
      selected.testedUrl = baseUrl;
      updateEndpoint();
      const ids = selected.models;
      if (ids.length === 1 && !$("model").value.trim()) {
        $("model").value = ids[0];
        capture();
        renderProfiles();
      }
      const preview = ids.slice(0, 3).join("、");
      status(ids.length ? "连接成功，共 " + ids.length + " 个模型，包括 " + preview + "。" : "连接成功，模型列表为空。");
    } catch (error) {
      if (!controller.signal.aborted) status(error.message, true);
    } finally {
      if (testController === controller) {
        testController = null;
        $("btn-test").disabled = false;
      }
    }
  }

  for (const page of pages) {
    $("tab-" + page).addEventListener("click", () => showPage(page));
  }
  $("btn-add-template").addEventListener("click", () => {
    const item = { id: crypto.randomUUID(), name: "", prompt: "" };
    settings.items.push(item);
    selectTemplate(item);
    $("template-name").focus();
  });
  $("btn-delete-template").addEventListener("click", () => {
    const index = settings.items.indexOf(currentTemplate);
    settings.items.splice(index, 1);
    selectTemplate(settings.items[index] || settings.items[index - 1]);
    status("保存后删除该提问。取消可恢复本次更改。");
  });
  $("btn-reset-templates").addEventListener("click", () => {
    settings.items = templates.defaults();
    settings.invalid = false;
    selectTemplate(settings.items[0]);
    status("保存后将使用四个默认提问，取消可恢复本次更改。");
  });
  $("template-name").addEventListener("input", () => {
    currentTemplate.name = $("template-name").value;
    renderTemplates();
  });
  $("template-prompt").addEventListener("input", () => {
    currentTemplate.prompt = $("template-prompt").value;
  });
  $("btn-template-up").addEventListener("click", () => moveTemplate(-1));
  $("btn-template-down").addEventListener("click", () => moveTemplate(1));
  $("insert-title").addEventListener("click", () => insertVariable("title"));
  $("insert-input").addEventListener("click", () => insertVariable("input"));
  $("task-profile").addEventListener("change", () => {
    taskFor(currentMode).profileID = $("task-profile").value || null;
    renderTasks();
  });
  $("task-instruction").addEventListener("input", () => {
    taskFor(currentMode).instruction = $("task-instruction").value;
  });
  $("btn-reset-task").addEventListener("click", () => {
    delete settings.tasks[currentMode];
    selectTask(currentMode);
  });

  $("baseUrl").addEventListener("input", () => {
    cancelTest();
    // 改动地址后不把刚输入的密钥带到另一个服务。
    $("apiKey").value = "";
    updateEndpoint();
  });
  $("apiKey").addEventListener("input", cancelTest);
  $("model-list").addEventListener("change", () => {
    if (!$("model-list").value) return;
    $("model").value = $("model-list").value;
    $("model-list").value = "";
    capture();
    renderProfiles();
  });
  $("clear-key").addEventListener("click", () => {
    cancelTest();
    selected.clearKey = !selected.clearKey;
    $("apiKey").value = "";
    updateEndpoint();
  });
  for (const field of ["name", "model"]) {
    $(field).addEventListener("input", () => {
      capture();
      renderProfiles();
    });
  }
  $("add-profile").addEventListener("change", add);
  $("btn-delete").addEventListener("click", remove);
  $("btn-save").addEventListener("click", save);
  $("btn-cancel").addEventListener("click", () => window.close());
  $("btn-sidebar").addEventListener("click", () => plugin.sidebar.openLayout());
  $("btn-test").addEventListener("click", test);
  $("link-key").addEventListener("click", event => {
    event.preventDefault();
    Zotero.launchURL("https://platform.deepseek.com/api_keys");
  });
  $("link-prices").addEventListener("click", event => {
    event.preventDefault();
    Zotero.launchURL("https://api-docs.deepseek.com/zh-cn/quick_start/pricing/");
  });
  window.addEventListener("unload", () => testController?.abort());
  select(selected);
  window.__zdsShowPage = showPage;
  showPage(plugin._prefsPage);
})();
