/* 只保存在这台设备的 Zotero 偏好中。判断能力不访问服务，也不读取密钥。 */
var DSVisualPrefs = class DSVisualPrefs {
  constructor(plugin) {
    this.api = plugin.api;
    this.pref = "visualAnalysis";
  }

  options(row) {
    const bool = (k, fallback = true) => typeof row?.[k] === "boolean" ? row[k] : fallback;
    const scopes = {};
    for (const name of ["qa", "analysis", "library", "research", "tracker", "automatic"]) {
      const value = row?.scopes?.[name];
      scopes[name] = typeof value === "boolean" ? value : name !== "automatic";
    }
    return {
      enabled: bool("enabled"), mode: ["smart", "text", "full"].includes(row?.mode) ? row.mode : "smart",
      scopes, quality: ["auto", "low", "high"].includes(row?.quality) ? row.quality : "auto",
      limit: [1, 2, 4, 8].includes(row?.limit) ? row.limit : 0, cache: bool("cache"), captions: bool("captions"),
      preview: bool("preview"), estimate: bool("estimate"), warn: bool("warn"),
    };
  }

  edit() {
    let saved;
    try {
      const raw = this.api.getPref(this.pref, "");
      if (raw) {
        saved = JSON.parse(raw);
        if (saved?.version !== 1) throw Error("version");
      }
    } catch {
      // 受损或高版本偏好不应导致意外发送图片。
      return { ...this.options({ enabled: false }), overrides: {}, invalid: true };
    }
    return { ...this.options(saved), overrides: { ...saved?.overrides } };
  }

  read() { return this.options(this.edit()); }

  // 与 api.profileInfo 使用相同的实际模型 ID。API 与订阅即使地址、模型相同也单独授权。
  modelKey(profile) {
    if (!profile?.baseUrl || !profile.model) return "";
    try {
      const base = this.api.normalizeURL(profile.baseUrl);
      const { model } = this.api.modelOptions(profile.model, base);
      return JSON.stringify([profile.provider || "", base, model]);
    } catch { return ""; }
  }

  infer(profile) {
    const model = String(profile?.model || "").trim().toLowerCase();
    const base = String(profile?.baseUrl || "").trim().replace(/\/+$/, "").toLowerCase();
    if (!model) return "unknown";
    if (profile.provider === "chatgpt" || base === "https://api.openai.com/v1") {
      if (/^(?:gpt-3|text-|o1-mini|o1-preview|o3-mini|dall-e|whisper|tts-)/.test(model)) return "no";
      // 只将符合聊天模型命名规则的配置作为候选；实际支持情况以服务响应为准。
      if (/^(?:(?:chat)?gpt-(?:4o|4\.1|4\.5|4-turbo|[56](?:\.\d+)?)|o1|o3|o4-mini)(?:-(?:mini|nano|pro|chat|latest|preview|codex|max|astra|\d+))*$/.test(model)) return "yes";
    }
    if (/^https:\/\/api\.deepseek\.com(?:\/v1)?$/.test(base) &&
        /^deepseek-(?:chat|reasoner|flash|v4-(?:flash|pro))$/.test(model)) return "no";
    if (base === "https://api.anthropic.com/v1" && /^claude-(?:3-|(?:haiku|sonnet|opus)-[34](?:-|$))/.test(model)) return "yes";
    if (/^https:\/\/generativelanguage\.googleapis\.com\/v1(?:beta)?\/openai$/.test(base) &&
        /^gemini-(?:[23](?:\.\d+)?)-(?:flash|pro)(?:-(?:lite|preview|latest|\d+))*$/.test(model)) return "yes";
    return "unknown";
  }

  capability(profile, draft = this.edit()) {
    const key = this.modelKey(profile);
    const override = key && draft.overrides?.[key];
    return ["yes", "no"].includes(override) ? override : this.infer(profile);
  }

  // 这里仅核对本机偏好。研究动态仍需核对项目授权及其绑定的模型、服务、用量上限。
  allowsAutomatic(profile) {
    const row = this.edit();
    return row.enabled && row.mode !== "text" && row.scopes.automatic && this.capability(profile, row) === "yes";
  }

  save(row, profiles, commit) {
    const overrides = {};
    for (const profile of profiles) {
      const key = this.modelKey(profile);
      if (key && ["yes", "no"].includes(row.overrides?.[key])) overrides[key] = row.overrides[key];
    }
    const previous = this.api.getPref(this.pref, "");
    const next = JSON.stringify({ version: 1, ...this.options(row), overrides });
    if (next === previous) return commit?.();
    this.api.setPref(this.pref, next);
    try { return commit?.(); }
    catch (e) {
      // 同一次保存的模型或任务配置失败时，关闭预览和允许后台发送也必须回退。
      this.api.setPref(this.pref, previous || "");
      throw e;
    }
  }
};
