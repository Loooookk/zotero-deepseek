/* 快捷提问只做字面替换。任务指令作为补充，保留原任务的输出约束。 */
var DeepSeekTemplates = (function () {
  const pref = "extensions.zoterodeepseek.templates";
  const modes = ["qa", "summary", "methods", "innovations", "compare", "organize", "translate"];

  function defaults() {
    return [
      ["question", "这篇论文解决了什么问题？"],
      ["methods", "研究方法和实验设计是什么？"],
      ["evidence", "哪些数据支持主要结论？"],
      ["limits", "有哪些创新点和局限性？"],
    ].map(([id, prompt]) => ({ id, name: prompt, prompt }));
  }

  function clean({ items, tasks }) {
    const ids = new Set();
    const names = new Set();
    const result = { version: 1, items: [], tasks: {} };
    for (const entry of items) {
      const id = entry.id;
      const name = entry.name.trim();
      const prompt = entry.prompt.trim();
      if (!id || typeof id !== "string" || ids.has(id)) {
        throw new Error("快捷提问编号异常，请重新添加。");
      }
      if (!name || !prompt) throw new Error("请填写按钮名称和提问内容。");
      if (names.has(name)) throw new Error("请为每个快捷提问使用不同的按钮名称。");
      ids.add(id);
      names.add(name);
      result.items.push({ id, name, prompt });
    }
    for (const mode of modes) {
      const task = tasks?.[mode];
      if (!task) continue;
      const instruction = task.instruction?.trim() || "";
      const profileID = mode !== "qa" && typeof task.profileID === "string" && task.profileID || null;
      if (instruction || profileID) result.tasks[mode] = { instruction, profileID };
    }
    return result;
  }

  function read() {
    const saved = Zotero.Prefs.get(pref, true);
    if (saved) {
      try {
        const data = JSON.parse(saved);
        if (data.version === 1) return clean(data);
      } catch {}
      // 不因单条损坏的偏好中断问答。设置页显示恢复提示，防止静默覆盖。
      return { items: defaults(), tasks: {}, invalid: true };
    }
    return { items: defaults(), tasks: {} };
  }

  function save(settings, profiles, saveProfiles) {
    const data = clean(settings);
    for (const task of Object.values(data.tasks)) {
      if (task.profileID && !profiles.some(p => p.id === task.profileID)) task.profileID = null;
    }
    const previous = Zotero.Prefs.get(pref, true);
    const next = JSON.stringify(data);
    if (previous !== next) Zotero.Prefs.set(pref, next, true);
    try {
      saveProfiles?.();
    } catch (error) {
      // 模型密钥加密等失败时，保留此前的配置和快捷提问。
      if (previous !== next) {
        if (previous) Zotero.Prefs.set(pref, previous, true);
        else Zotero.Prefs.clear(pref, true);
      }
      throw error;
    }
    if (previous !== next) Services.obs.notifyObservers(null, "zds-templates-changed");
  }

  function expand(template, { title = "", input = "" } = {}) {
    const extra = String(input ?? "").trim();
    let usedInput = false;
    const result = template.prompt.replace(/\{\{\s*(title|input)\s*\}\}/g, (_, key) => {
      if (key === "title") return String(title ?? "");
      if (!extra) throw new Error("请先在问答框中输入要处理的文字，再点击这个快捷提问。");
      usedInput = true;
      return extra;
    });
    return !usedInput && extra ? result.trim() + "\n\n" + extra : result.trim();
  }

  function profileID(mode) {
    if (mode === "qa" || !modes.includes(mode)) return null;
    const id = read().tasks[mode]?.profileID;
    return id && Zotero.DeepSeek.api.listProfiles().some(p => p.id === id) ? id : null;
  }

  return {
    defaults, read, save, expand, profileID,
    list: () => read().items,
    instruction: mode => modes.includes(mode) ? read().tasks[mode]?.instruction || "" : "",
  };
})();
