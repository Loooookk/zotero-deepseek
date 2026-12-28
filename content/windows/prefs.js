/* 模型配置、快捷提问和任务设置共用一组草稿，保存时一起提交。 */
var { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");

(function () {
  const plugin = Zotero.DeepSeek;
  const api = plugin.api;
  const templates = plugin.templates;
  const settings = templates.read();
  const pages = ["models", "templates", "tasks", "visual", "usage"];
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
    chatgpt: { name: "ChatGPT 订阅", provider: "chatgpt", baseUrl: "https://api.openai.com/v1", model: "" },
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
  const isPlan = profile => profile.provider === "chatgpt";
  const newPlans = new Set();
  let planJob;
  let currentTemplate = settings.items[0];
  let currentMode = "qa";
  let currentPage;
  const menus = window.zdsMenus;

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
    if (isPlan(selected)) {
      selected.name = $("name").value.trim();
      selected.answerLang = $("answerLang").value;
      selected.model = $("plan-model").value;
      return;
    }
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
    const plan = isPlan(selected);
    $("connection-title").textContent = plan ? "ChatGPT 订阅登录" : "连接设置";
    $("plan-panel").hidden = !plan;
    for (const id of ["url-field", "key-field", "model-field", "temp-field", "limit-field"]) $(id).hidden = plan;
    $("btn-test").hidden = plan || currentPage !== "models";
    if (plan) {
      renderPlan();
      return;
    }
    $("plan-email").textContent = "";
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
    menus?.sync();
    $("model-hint").textContent = isDeepSeek
      ? "deepseek-chat 和 deepseek-reasoner 分别使用 Flash 的非思考和思考模式。"
      : "测试连接可获取可用模型列表。";
  }

  // 登录只作用于这台设备上的这份配置。授权结果与模型列表分开处理，刷新失败时保留登录。
  function renderPlan() {
    const state = api.planStatus(selected.id);
    const connected = state.connected && !state.needsConsent;
    const action = planJob?.action;
    $("plan-state").dataset.connected = String(connected);
    $("plan-state").textContent = action === "login" ? "等待浏览器授权…" :
      action === "logout" ? "正在退出…" : action === "models" ? "正在获取模型…" :
      state.error ? "本机凭据不可用" : state.needsConsent ? "需要授权订阅用量" :
      connected ? "已登录" : state.registered ? "请重新登录" : "未登录";
    $("plan-email").textContent = state.email || "";
    $("plan-email").hidden = !state.email;
    $("plan-explanation").textContent = state.error || (state.needsConsent
      ? "登录时请允许此插件使用 ChatGPT 套餐额度。仅登录账号还不能调用模型。"
      : connected
      ? "当前配置使用 ChatGPT 套餐额度或获准使用的积分。凭据只保存在本机。"
      : "在浏览器中登录并授权使用套餐额度。可用模型取决于账号权限。额度用尽时不会自动切换到付费 API。");
    $("plan-login").hidden = connected || !!action;
    $("plan-reauth").hidden = !connected || !!action;
    $("plan-logout").hidden = !(state.connected || state.needsConsent) || !!action;
    $("plan-cancel").hidden = !["login", "models"].includes(action);
    $("plan-cancel").textContent = action === "login" ? "取消登录" : "停止获取";
    $("plan-refresh").disabled = !connected || !!action;
    const list = $("plan-model");
    list.replaceChildren();
    const models = selected.planModels;
    // 已保存但离线的配置可继续显示原模型，不在打开设置时自动联网。
    const missing = selected.model && !models?.some(m => m.id === selected.model);
    if (missing) option(list, selected.model, selected.model);
    else if (!selected.model) option(list, "", connected ? "选择订阅模型" : "登录后选择模型");
    for (const m of models || []) option(list, m.id, m.display_name || m.name || m.id);
    list.value = selected.model;
    list.disabled = !!action || !connected || !models?.length;
    $("plan-model-hint").textContent = !connected ? "如需使用另一个账号，请另加一份订阅配置。" :
      !models ? "点「刷新模型」获取本账号可用的模型。" :
      !models.length ? "没有可用模型。请核对账号和套餐权限。" :
      missing ? "原模型已不在可用列表中。请选择其他模型。" :
      selected.model ? selected.model + " · 保存后仅在本机使用。" : "请选择一个模型，再点「保存并使用」。";
    menus?.sync();
  }

  function welcome() {
    if (api.getPref("planWelcomeSeen", false)) return;
    $("plan-welcome").showModal();
    api.setPref("planWelcomeSeen", true);
  }

  async function planAction(action) {
    if (!isPlan(selected) || planJob) return;
    const draft = selected;
    const id = draft.id;
    if (action === "logout" && !window.confirm("立即退出这一配置的 ChatGPT 登录？退出后需重新授权，取消设置无法撤销退出。已保存的问答和其他 API 配置会保留。")) return;
    const job = planJob = { action, controller: new AbortController() };
    const signal = job.controller.signal;
    const active = () => planJob === job && selected === draft && !signal.aborted && !window.closed;
    $("btn-save").disabled = true;
    status();
    renderPlan();
    try {
      if (action === "logout") {
        const result = await api.planLogout(id);
        delete draft.planModels;
        if (active()) status(result?.revoked ? "已退出 ChatGPT。" :
          "本机已退出，远端撤销未确认，可到 ChatGPT 设置中断开连接。", !result?.revoked);
        return;
      }
      if (action === "login") {
        await api.planLogin(id, signal);
        if (!active()) return;
        const state = api.planStatus(id);
        if (!state.connected || state.needsConsent) {
          status("请重新登录并授权使用 ChatGPT 套餐额度。", true);
          return;
        }
        window.focus?.();
        window.focus?.();
        job.action = "models";
        renderPlan();
        welcome();
      }
      const models = await api.planModels(id, signal);
      if (!active()) return;
      draft.planModels = models;
      if (!draft.model && models.length === 1) draft.model = models[0].id;
      renderProfiles();
      status(models.length ? "连接成功，已获取 " + models.length + " 个模型。" : "当前账号未返回可用模型。", !models.length);
    } catch (error) {
      if (active()) status(error.code === "PLAN_CONSENT" ? "请允许插件使用 ChatGPT 套餐额度后重试。" :
        error.message || "ChatGPT 连接失败，请重试。", true);
    } finally {
      if (active()) {
        planJob = null;
        $("btn-save").disabled = false;
        renderPlan();
      }
    }
  }

  function cancelPlan() {
    planJob?.controller.abort();
    planJob = null;
    $("btn-save").disabled = false;
  }

  async function discardPlan(id) {
    if (!newPlans.delete(id)) return;
    try { await api.planForget(id); }
    catch { Zotero.debug?.("[zotero-deepseek] 未能清除未保存的订阅登录"); }
  }

  function cancelTest() {
    cancelPlan();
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
    if (isPlan(profile)) newPlans.add(profile.id);
    select(profile);
    $("name").select();
  }

  function remove() {
    if (drafts.length < 2) return;
    const removed = selected;
    const index = drafts.indexOf(selected);
    drafts.splice(index, 1);
    select(drafts[Math.max(0, index - 1)]);
    if (newPlans.has(removed.id)) {
      discardPlan(removed.id);
      status("已移除未保存的订阅配置。");
      return;
    }
    const used = Object.values(settings.tasks).some(task => task.profileID && !drafts.some(p => p.id === task.profileID));
    status((isPlan(removed) ? "保存后删除该配置和本机登录信息。" : "保存后删除该配置及其密钥。")
      + (used ? "使用该配置的任务将跟随全局模型。" : "取消可恢复本次更改。"));
  }

  function validate(profile, profiles) {
    if (!profile.name) return "请输入配置名称。";
    if (profiles.some(p => p !== profile && p.name === profile.name)) {
      return "请为每个配置使用不同的名称。";
    }
    if (isPlan(profile)) {
      if (newPlans.has(profile.id) && !planReady(profile)) return "请先登录 ChatGPT 并授权使用套餐额度。";
      if (!profile.model) return "请刷新并选择一个 ChatGPT 订阅模型。";
      if (profile === selected && profile.planModels && !profile.planModels.some(m => m.id === profile.model)) {
        return "原模型不在可用列表中，请刷新并重新选择。";
      }
      return;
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
    menus?.sync();
  }

  // 图文偏好不和模型档案一起存储。单独修改本页时也能保留旧配置的原始格式。
  const visualPrefs = plugin.visualPrefs;
  const visual = visualPrefs?.edit();
  const modes = ["text", "smart", "full"];
  const flags = ["enabled", "cache", "captions", "preview", "estimate", "warn"];
  let visualDirty = false, visualProfile;
  const field = key => $("visual-" + key);

  function renderVisualModel() {
    const key = visualPrefs.modelKey(visualProfile);
    const capability = visualPrefs.capability(visualProfile, visual);
    const override = key && visual.overrides[key];
    const list = field("profile");
    list.value = visualProfile.id;
    list.title = list.selectedOptions[0]?.textContent || "";
    field("capability").disabled = !key;
    field("capability").value = override || "auto";
    const summary = field("state");
    summary.dataset.capability = capability;
    summary.textContent = capability === "yes" ? (override ? "已指定支持图片" : "预计支持图片") :
      capability === "no" ? "仅使用文字" : "能力未知，将使用文字";
    let host = "";
    try { host = new URL(visualProfile.baseUrl).host; } catch {}
    field("service").textContent = isPlan(visualProfile) ? "ChatGPT 订阅" : host;
  }

  function renderVisual() {
    const active = visual.enabled && visual.mode !== "text";
    for (const key of modes) {
      const radio = field(key);
      radio.checked = visual.mode === key;
      radio.disabled = !visual.enabled;
      radio.parentElement.dataset.selected = String(radio.checked && visual.enabled);
    }
    for (const key of [...flags, ...Object.keys(visual.scopes)]) {
      const input = field(key);
      input.checked = visual.scopes[key] ?? visual[key];
      input.disabled = key !== "enabled" && !active;
      input.parentElement.setAttribute("aria-disabled", String(input.disabled));
    }
    for (const key of ["quality", "limit"]) {
      field(key).value = String(visual[key]);
      field(key).disabled = !active || (key === "limit" && visual.mode !== "smart");
    }
    field("description").textContent = !visual.enabled ? "自动配图已关闭。仍可使用手动「图表问答」。" :
      visual.mode === "text" ? "仅使用论文文字，保留以下图文偏好。" :
      visual.mode === "smart" ? "根据问题和论文文字选择相关页面。多篇问答优先选取最多 16 页。" :
      "逐页分批解读本地 PDF，可能需要多次模型请求。后台自动研读仍限 1 页。";
    field("privacy").dataset.auto = String(active && !visual.preview);
    field("privacy").textContent = !active ? "" : !visual.preview ?
      "已关闭预览，完整 PDF 页面可直接发送至任务所选的模型服务。单次超过 16 页仍需确认。" :
      "手动任务发送前可核对完整页面和目标服务。已授权的后台任务不显示预览。";
    menus?.sync();
  }

  function showVisual() {
    if (!drafts.includes(visualProfile)) visualProfile = selected;
    const list = field("profile");
    list.replaceChildren();
    for (const p of drafts) option(list, p.id, p.name + " · " + (p.model || "待选择模型"));
    renderVisualModel();
    renderVisual();
    if (visual.invalid) status("图文偏好无法读取，图片分析已暂时停用。修改本页并保存后可重设。", true);
  }

  if (visual) {
    field("profile").addEventListener("change", () => {
      visualProfile = drafts.find(p => p.id === field("profile").value) || selected;
      renderVisualModel();
      menus?.sync();
    });
    field("capability").addEventListener("change", () => {
      const key = visualPrefs.modelKey(visualProfile);
      if (!key) return;
      const value = field("capability").value;
      if (value === "auto") delete visual.overrides[key];
      else visual.overrides[key] = value;
      visualDirty = true;
      renderVisualModel();
      menus?.sync();
    });
    for (const mode of modes) field(mode).addEventListener("change", () => {
      if (!field(mode).checked) return;
      visual.mode = mode;
      visualDirty = true;
      renderVisual();
    });
    for (const key of [...flags, ...Object.keys(visual.scopes)]) {
      field(key).addEventListener("change", () => {
        const checked = field(key).checked;
        if (key === "preview" && !checked && !window.confirm(
          "关闭图片预览？\n\n发起图文任务时，完整 PDF 页面及关联文字可能直接发送到该任务选用的模型服务。全文图文精读可能发送整篇论文并多次调用模型。")) {
          field(key).checked = true;
          return;
        }
        if (key === "automatic" && checked && !window.confirm(
          "允许后台自动研读使用图片？\n\n还需在各项目的「追踪设置」中保存并确认授权。本地 PDF 的 DOI 或 arXiv 编号匹配后，已授权项目的研读服务每篇最多接收 1 页，可附图注。不会逐次预览，可能额外消耗额度。")) {
          field(key).checked = false;
          return;
        }
        const group = key in visual.scopes ? visual.scopes : visual;
        group[key] = checked;
        visualDirty = true;
        renderVisual();
      });
    }
    for (const key of ["limit", "quality"]) field(key).addEventListener("change", () => {
      visual[key] = key === "limit" ? Number(field(key).value) : field(key).value;
      visualDirty = true;
      renderVisual();
    });
    field("clear").addEventListener("click", async () => {
      if (!window.confirm("立即清空本机图片解读缓存？已保存的回答和原 PDF 会保留。")) return;
      field("clear").disabled = true;
      try {
        const count = await plugin.visual.clearCache();
        status(count ? "已清空 " + count + " 条本机图片解读缓存。" : "本机暂无图片解读缓存。");
      } catch { status("未能清空本机缓存，请稍后重试。", true); }
      finally { field("clear").disabled = false; }
    });
  } else $("tab-visual").hidden = true;

  function otherOptions() {
    return JSON.stringify([selected.id, drafts.map(p => [p.id, p.name, p.model, p.baseUrl,
      p.temperature, p.maxTokens, p.answerLang, p.pricing, !!p.apiKey, !!p.clearKey]),
      settings.items, Object.entries(settings.tasks).filter(([, task]) => task.profileID || task.instruction)]);
  }

  // 估价配置独立于当前正在使用的模型。选择不同的价目表不会切换全局配置。
  const priceFields = ["input", "output", "cached", "currency"];
  let priceProfile;
  function showRates(profile) {
    priceProfile = profile;
    $("usage-rates").hidden = $("price-guide").hidden = isPlan(profile);
    $("plan-price-guide").hidden = !isPlan(profile);
    $("usage-plan-link").hidden = !drafts.some(isPlan);
    const list = $("usage-profile");
    list.replaceChildren();
    for (const draft of drafts) option(list, draft.id, draft.name + " · " + draft.model);
    list.value = profile.id;
    list.title = list.selectedOptions[0]?.textContent || "";
    for (const key of priceFields) {
      $("price-" + key).value = profile.pricing?.[key] ?? (key === "currency" ? "CNY" : "");
    }
    menus?.sync();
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
    menus?.close();
    if (!pages.includes(page) || (page === "visual" && !visual)) page = "models";
    if (currentPage === "models") capture();
    cancelTest();
    currentPage = page;
    for (const key of pages) {
      $("page-" + key).hidden = key !== page;
      $("tab-" + key).setAttribute("aria-current", String(key === page));
    }
    $("btn-test").hidden = page !== "models" || isPlan(selected);
    $("usage-reset-prompt").hidden = true;
    if (page === "templates") selectTemplate(currentTemplate);
    else if (page === "tasks") selectTask(currentMode);
    else if (page === "visual") showVisual();
    else if (page === "usage") {
      showRates(selected);
      renderUsage();
    }
    else {
      if (isPlan(selected)) renderPlan();
      reveal("profiles");
    }
    if (settings.invalid) status("无法读取旧版提示词。请检查后点击「恢复默认提问」以重新设置。", true);
  }

  function planReady(profile) {
    const state = api.planStatus(profile.id);
    return state.connected && !state.needsConsent;
  }

  function save() {
    if (planJob) return;
    capture();
    if (visualDirty && otherOptions() === initialOptions) {
      try {
        visualPrefs.save(visual, drafts);
        window.close();
      } catch (error) { status(error.message, true); }
      return;
    }
    // 未完成登录的新增草稿不妨碍切回已有 API 配置保存其他设置。
    const kept = drafts.filter(p => p === selected || !newPlans.has(p.id) ||
      (p.model && planReady(p)));
    for (const profile of kept) {
      const message = validate(profile, kept);
      if (message) {
        showPage("models");
        select(profile);
        status(message, true);
        return;
      }
      try {
        if (!isPlan(profile)) usage.pricing(profile.pricing);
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
      const commit = () => templates.save(settings, kept, () => api.saveProfiles(kept, selected.id));
      if (visualDirty) visualPrefs.save(visual, kept, commit);
      else commit();
      for (const p of kept) newPlans.delete(p.id);
      window.close();
    } catch (error) {
      status(error.message, true);
    }
  }

  async function test() {
    if (isPlan(selected)) return planAction("models");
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

  for (const id of ["plan-usage", "usage-plan-link", "welcome-usage"]) {
    $(id).addEventListener("click", event => {
      event.preventDefault();
      Zotero.launchURL("https://chatgpt.com/settings/usage");
    });
  }
  $("welcome-close").addEventListener("click", () => $("plan-welcome").close());
  $("plan-login").addEventListener("click", () => planAction("login"));
  $("plan-reauth").addEventListener("click", () => planAction("login"));
  $("plan-logout").addEventListener("click", () => planAction("logout"));
  $("plan-refresh").addEventListener("click", () => planAction("models"));
  $("plan-cancel").addEventListener("click", () => {
    const login = planJob?.action === "login";
    cancelPlan();
    renderPlan();
    status(login ? "已取消登录。可关闭浏览器中的授权页。" : "已停止获取模型。");
  });
  $("plan-model").addEventListener("change", () => {
    capture();
    renderPlan();
    renderProfiles();
    status();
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
  window.addEventListener("unload", () => {
    testController?.abort();
    planJob?.controller.abort();
    for (const id of newPlans) discardPlan(id);
  });
  select(selected);
  if (visual) capture();
  const initialOptions = visual && otherOptions();
  window.__zdsShowPage = showPage;
  showPage(plugin._prefsPage);
})();
