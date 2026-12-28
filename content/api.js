/*
 * DeepSeek 及 OpenAI 兼容接口。用 XHR 同时支持普通 JSON 和聊天流。
 */
var DeepSeekAPI = (function () {
  const PREFS_BASE = "extensions.zoterodeepseek.";
  const DEFAULT_URL = "https://api.deepseek.com";

  class DeepSeekError extends Error {
    constructor(message, code) {
      super(message);
      this.name = "DeepSeekError";
      this.code = code;
    }
  }

  let planClient;
  const plan = () => planClient ||= new DSPlanClient();
  const isPlan = p => p?.provider === "chatgpt";
  const planURL = "https://api.openai.com/v1";
  const planStatus = id => plan().auth.status(id);
  const planLogin = (id,signal) => plan().auth.login(id,signal);
  const planModels = (id,signal) => plan().models(id,signal);
  async function planLogout(id) {
    const client = plan();
    client.cancel(id);
    return client.auth.logout(id);
  }
  async function planForget(id) {
    const client = plan();
    client.cancel(id);
    return client.auth.forget(id);
  }
  function shutdownPlan() {
    planClient?.shutdown();
    planClient = null;
  }

  function readPref(name, fallback) {
    const value = Zotero.Prefs.get(PREFS_BASE + name, true);
    return value == null || value === "" ? fallback : value;
  }

  function setPref(name, value) {
    Zotero.Prefs.set(PREFS_BASE + name, value, true);
  }

  // 首次保存设置前直接读取旧版偏好。新配置及当前选择由一次写入共同提交。
  function settings() {
    const saved = readPref("profiles", "");
    if (saved) {
      const config = JSON.parse(saved);
      if (!config.profiles?.some(p => p.id === config.active)) {
        throw new DeepSeekError("模型配置异常，请检查插件设置。", "PROFILE");
      }
      return config;
    }
    const baseUrl = readPref("baseUrl", DEFAULT_URL).replace(/\/+$/, "");
    return {
      active: "default",
      profiles: [{
        id: "default",
        name: /^https:\/\/api\.deepseek\.com(?:\/v1)?$/i.test(baseUrl) ? "DeepSeek" : "默认配置",
        baseUrl,
        model: readPref("model", "deepseek-chat"),
        temperature: readPref("temperature", "0.3"),
        maxTokens: readPref("maxTokens", 4096),
        answerLang: readPref("answerLang", "zh"),
        legacy: true,
      }],
    };
  }

  function findProfile(id) {
    const config = settings();
    const profile = config.profiles.find(p => p.id === (id || config.active));
    if (!profile) {
      throw new DeepSeekError("该模型配置已删除，请重新选择。", "PROFILE");
    }
    return profile;
  }

  function getPref(name, fallback) {
    if (["model", "baseUrl", "temperature", "maxTokens", "answerLang"].includes(name)) {
      return findProfile()[name] ?? fallback;
    }
    return readPref(name, fallback);
  }

  function activeProfileID() {
    return settings().active;
  }

  function listProfiles() {
    return settings().profiles.map(({ id, name, model, provider }) => ({ id, name, model, ...(provider ? {provider} : {}) }));
  }

  function profileInfo(id) {
    const { name, baseUrl, model, answerLang, maxTokens, provider } = findProfile(id);
    const {model:actual,thinking} = modelOptions(model, baseUrl);
    return { baseUrl, model:actual, answerLang, maxTokens,
      ...(provider ? {provider} : {}), ...(thinking ? {thinking} : {}),
      label: name === actual ? name : name + " · " + actual };
  }

  function profilesForEditing() {
    return settings().profiles.map(({ encryptedKey, legacy, ...profile }) => ({
      ...profile,
      hasKey: legacy ? !!readPref("apiKey", "") : !!encryptedKey,
    }));
  }

  function commit(config) {
    setPref("profiles", JSON.stringify(config));
    Services.obs.notifyObservers(null, "zds-profiles-changed");
  }

  function setActiveProfile(id) {
    const config = settings();
    if (config.active === id) {
      return;
    }
    if (!config.profiles.some(p => p.id === id)) {
      throw new DeepSeekError("找不到该模型配置。", "PROFILE");
    }
    config.active = id;
    commit(config);
  }

  function normalizeURL(input) {
    const base = input.trim().replace(/\/+$/, "");
    let url;
    try {
      url = new URL(base);
    } catch (e) {}
    if (!url || !["https:", "http:"].includes(url.protocol)
        || url.username || url.password || url.search || url.hash) {
      throw new DeepSeekError("请输入完整的 HTTP 或 HTTPS 接口地址，不含凭据或查询参数。", "URL");
    }
    return base;
  }

  function isLocal(base) {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(base).hostname);
  }

  // 使用 Gecko 的本机凭据加密服务，密文只在当前 Zotero 配置中可解。
  function keyService() {
    const scope = typeof Cc === "undefined" ? Zotero.getMainWindow() : globalThis;
    return scope.Cc["@mozilla.org/security/sdr;1"].getService(scope.Ci.nsISecretDecoderRing);
  }

  function getKey(profile) {
    if (profile.legacy) {
      return readPref("apiKey", "");
    }
    if (!profile.encryptedKey) {
      return "";
    }
    try {
      return decodeURIComponent(keyService().decryptString(profile.encryptedKey));
    } catch (e) {
      throw new DeepSeekError("无法读取此配置的 API Key，请在设置中重新填写。", "NO_API_KEY");
    }
  }

  function saveProfiles(drafts, active) {
    const current = settings();
    const profiles = drafts.map(draft => {
      const { id, name, model, temperature, maxTokens, answerLang } = draft;
      const previous = current.profiles.find(p => p.id === id);
      if (previous && isPlan(previous) !== isPlan(draft)) {
        throw new DeepSeekError("请为不同的登录方式分别添加配置。", "PROFILE");
      }
      if (isPlan(draft)) {
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || !model || typeof model !== "string" ||
            draft.baseUrl !== planURL || draft.apiKey) {
          throw new DeepSeekError("请在 ChatGPT 订阅配置中登录并选择模型。","PROFILE");
        }
        return {id,name,model,baseUrl:planURL,provider:"chatgpt",answerLang,maxTokens:4096,temperature:"0.3"};
      }
      const baseUrl = normalizeURL(draft.baseUrl);
      const profile = { id, name, baseUrl, model, temperature, maxTokens, answerLang };
      if (draft.pricing) profile.pricing = DeepSeekUsage.pricing(draft.pricing);
      const old = previous;
      const keep = old && !draft.clearKey && !draft.apiKey && old.baseUrl === baseUrl;
      if (keep && old.encryptedKey) {
        profile.encryptedKey = old.encryptedKey;
      } else {
        const key = draft.apiKey || (keep && old.legacy ? getKey(old) : "");
        if (key) {
          try {
            profile.encryptedKey = keyService().encryptString(encodeURIComponent(key));
          } catch (e) {
            throw new DeepSeekError("本机凭据加密失败，原配置已保留。", "KEY_STORE");
          }
        }
      }
      return profile;
    });
    if (!profiles.some(p => p.id === active) || new Set(profiles.map(p => p.id)).size !== profiles.length) {
      throw new DeepSeekError("请选择有效的模型配置。", "PROFILE");
    }
    commit({ active, profiles });
    for (const old of current.profiles) {
      if (isPlan(old) && !profiles.some(p => p.id === old.id)) {
        planForget(old.id).catch(() => Zotero.debug?.("[zoterodeepseek] 请到 ChatGPT 设置核对已移除配置的授权"));
      }
    }
    if (readPref("apiKey", "")) {
      Zotero.Prefs.clear(PREFS_BASE + "apiKey", true);
    }
  }

  function modelOptions(
    model = getPref("model", "deepseek-chat"),
    baseUrl = getPref("baseUrl", DEFAULT_URL)
  ) {
    // 仅对官方接口适配停用的旧模型名，第三方服务按原值发送。
    if (/^https:\/\/api\.deepseek\.com(?:\/v1)?\/*$/i.test(baseUrl)
        && (model === "deepseek-chat" || model === "deepseek-reasoner")) {
      return {
        model: "deepseek-flash",
        thinking: { type: model === "deepseek-reasoner" ? "enabled" : "disabled" },
      };
    }
    return { model };
  }

  function headersFor(baseUrl, key) {
    if (!key && !isLocal(baseUrl)) {
      throw new DeepSeekError("请在“工具 → DeepSeek 助手 → 设置”中填写当前模型的 API Key。", "NO_API_KEY");
    }
    return key ? { Authorization: "Bearer " + key } : {};
  }

  function buildError(status, message = "") {
    if (status === 401 || status === 403) {
      return new DeepSeekError("API Key 无效或权限不足，请检查当前模型配置。", "AUTH");
    }
    if (status === 402) {
      return new DeepSeekError("当前接口账户余额不足。", "BALANCE");
    }
    if (status === 429) {
      return new DeepSeekError("请求过于频繁或超出配额，请稍后重试。", "RATE_LIMIT");
    }
    if (status >= 500) {
      return new DeepSeekError("模型服务异常（HTTP " + status + "），请稍后重试。", "SERVER");
    }
    return new DeepSeekError("请求失败（HTTP " + status + "） " + message, "HTTP");
  }

  function abortError() {
    const error = new DeepSeekError("已停止生成。", "ABORTED");
    error.name = "AbortError";
    return error;
  }

  // XHR 的 responseText 是累积缓冲区。仅处理完整的 SSE 事件，保留未到齐的行。
  function chatStream(onDelta, signal, meter) {
    let offset = 0;
    let answer = "";
    let finished = false;
    let seenData = false;
    function read(text, end) {
      const rest = text.slice(offset);
      const separator = /\r?\n\r?\n/g;
      let start = 0;
      let match;
      while ((match = separator.exec(rest)) !== null) {
        event(rest.slice(start, match.index));
        start = separator.lastIndex;
      }
      offset += start;
      if (end && offset < text.length) {
        event(text.slice(offset));
      }
      if (end && seenData && !finished) {
        throw new DeepSeekError("回答在传输途中中断，请重试。", "INCOMPLETE");
      }
      return seenData ? answer : null;
    }
    function event(block) {
      if (signal?.aborted) throw abortError();
      const data = block.split(/\r?\n/)
        .filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trimStart()).join("\n");
      if (!data) return;
      seenData = true;
      if (data.trim() === "[DONE]") {
        finished = true;
        return;
      }
      let chunk;
      try {
        chunk = JSON.parse(data);
      } catch (e) {
        throw new DeepSeekError("无法解析接口返回的流式数据。", "STREAM");
      }
      if (chunk.error) {
        throw new DeepSeekError("模型服务中断了回答，请检查接口配置后重试。", "STREAM");
      }
      // 有些服务最后一个 SSE 事件只带 usage，choices 为空。
      if (chunk.usage) meter.usage = { ...meter.usage, ...chunk.usage };
      const choice = chunk.choices?.[0];
      if (choice?.finish_reason) finished = true;
      const text = choice?.delta?.content ?? choice?.message?.content;
      if (typeof text === "string" && text) {
        answer += text;
        meter.answer = answer;
        onDelta(text);
      }
    }
    return read;
  }

  function request(method, url, headers, body, { timeoutMs = 300000, onProgress, onDelta, signal, meter } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const xhr = new XMLHttpRequest();
      const stream = onDelta ? chatStream(onDelta, signal, meter) : null;
      xhr.open(method, url, true);
      xhr.timeout = timeoutMs;
      for (const [name, value] of Object.entries(headers)) {
        xhr.setRequestHeader(name, value);
      }
      const cancel = () => {
        reject(abortError());
        xhr.abort();
      };
      const cleanup = () => signal?.removeEventListener("abort", cancel);
      xhr.onloadend = cleanup;
      xhr.onabort = () => reject(abortError());
      xhr.onerror = () => reject(new DeepSeekError("无法连接模型服务，请检查接口地址和网络。", "NETWORK"));
      xhr.ontimeout = () => reject(new DeepSeekError("生成超时，请重试或缩短输入。", "TIMEOUT"));
      xhr.onprogress = e => {
        if (stream && xhr.status >= 200 && xhr.status < 300) {
          try {
            stream(xhr.responseText, false);
          } catch (error) {
            reject(error);
            xhr.abort();
            return;
          }
        }
        try {
          onProgress?.(e.loaded, e.lengthComputable ? e.total : undefined);
        } catch (e) {}
      };
      xhr.onload = () => {
        try {
          const { status, responseText } = xhr;
          const ok = status >= 200 && status < 300;
          if (stream && ok) {
            const answer = stream(responseText, true);
            if (answer !== null) {
              resolve({ answer });
              return;
            }
          }
          // 某些兼容服务忽略 stream 参数，直接返回完整的 JSON。
          let data;
          try {
            data = JSON.parse(responseText);
          } catch (e) {}
          if (!ok || !data || data.error) {
            const message = String(data?.error?.message || "");
            const key = headers.Authorization?.slice(7);
            const detail = key ? message.replaceAll(key, "***") : message;
            throw buildError(status, detail.slice(0, 300));
          }
          resolve({ data });
        } catch (error) {
          reject(error);
        }
      };
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        xhr.send(body);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  // 仅从“增强检索”的确认步骤调用，绑定预览时的服务和凭据，不能把聊天密钥转交其他主机。
  async function retrieve({ profileID, expectedBase, model, method, texts, query, signal }) {
    const profile = findProfile(profileID);
    if (isPlan(profile)) throw new DeepSeekError("订阅不含向量和重排接口，请选择本地检索或独立的 API 配置。", "PROFILE");
    const base = normalizeURL(profile.baseUrl);
    if (!expectedBase || base !== expectedBase || (!isLocal(base) && !base.startsWith("https://"))) {
      throw new DeepSeekError("检索服务地址已变更或不安全，请用 HTTPS 或本机地址重新预览。", "PROFILE");
    }
    if (!["embeddings", "rerank"].includes(method) || !model?.trim() || !texts?.length) {
      throw new DeepSeekError("检索服务参数不完整。", "PROFILE");
    }
    const payload = method === "embeddings" ? { model, input: texts } :
      { model, query, documents: texts, top_n: texts.length, return_documents: false };
    const { data } = await request("POST", base + "/" + method,
      { "Content-Type": "application/json", ...headersFor(base, getKey(profile)) },
      JSON.stringify(payload), { signal, timeoutMs: 120000 });
    try {
      const input = data.usage?.total_tokens ?? data.usage?.prompt_tokens;
      const meter = DeepSeekUsage.measure({
        profile: { ...profile, pricing: profile.model === model ? profile.pricing : null },
        payload: { model, messages: [{ content: (method === "rerank" ? [query, ...texts] : texts).join("\n") }] },
        usage: Number.isSafeInteger(input) ? { prompt_tokens: input, completion_tokens: 0 } : null,
        answer: "", taskMode: method,
      });
      DeepSeekUsage.record(meter);
    } catch { Zotero.debug?.("[zoterodeepseek] 未能保存检索用量"); }
    return data;
  }

  async function chat(opts = {}) {
    if (opts.signal?.aborted) throw abortError();
    const profile = findProfile(opts.profileID);
    if (opts.expectedBase && opts.expectedBase !== profile.baseUrl) {
      throw new DeepSeekError("本次请求的接口地址已更改，请检查模型设置后重试。", "PROFILE");
    }
    const baseUrl = normalizeURL(opts.baseUrl || profile.baseUrl);
    const subscription = isPlan(profile);
    if (subscription && (baseUrl !== planURL || profile.baseUrl !== planURL ||
        (opts.model && opts.model !== profile.model))) {
      throw new DeepSeekError("订阅的模型或服务地址已变更，请重新选择。", "PROFILE");
    }
    const key = !subscription && baseUrl === profile.baseUrl ? getKey(profile) : "";
    const payload = {
      ...modelOptions(opts.model || profile.model, baseUrl),
      messages: opts.messages?.length ? opts.messages : [
        { role: "system", content: opts.system || "" },
        { role: "user", content: opts.user || "" },
      ],
      stream: !!opts.onDelta,
    };
    const limit = opts.maxTokens || profile.maxTokens;
    const isClaude = /^https:\/\/api\.anthropic\.com\/v1$/i.test(baseUrl);
    if (/^https:\/\/api\.openai\.com\/v1$/i.test(baseUrl)) {
      payload.max_completion_tokens = limit;
    } else {
      payload.max_tokens = limit;
      if (!isClaude) payload.temperature = opts.temperature ?? Number(profile.temperature);
    }
    // Claude 的兼容接口拒绝 json_object，由提示词指定格式并在本地解析。
    if (opts.jsonMode && !isClaude && !/reasoner/i.test(payload.model)) {
      payload.response_format = { type: "json_object" };
    }
    if (payload.stream && /^https:\/\/api\.(?:openai\.com\/v1|deepseek\.com(?:\/v1)?)$/i.test(baseUrl)) {
      payload.stream_options = { include_usage: true };
    }
    const meter = { profile, payload, taskMode: opts.taskMode, partial: true };
    try {
      if (subscription) {
        const answer = await plan().chat(profile.id, meter, opts);
        meter.partial = false;
        return answer;
      }
      const { data, answer } = await request(
        "POST",
        baseUrl + "/chat/completions",
        { "Content-Type": "application/json", ...headersFor(baseUrl, key) },
        JSON.stringify(payload),
        { ...opts, meter }
      );
      meter.usage ??= data?.usage;
      meter.answer = answer ?? data?.choices?.[0]?.message?.content;
      if (!meter.answer) {
        throw new DeepSeekError("模型返回了空内容，请重试或更换模型。", "EMPTY");
      }
      meter.partial = false;
      if (data) opts.onDelta?.(meter.answer);
      return meter.answer;
    } finally {
      // 统计或视图回调失败不能覆盖原始模型结果，也不能引发重复请求。
      if (meter.answer || meter.usage) {
        let usage;
        try {
          usage = DeepSeekUsage.measure(meter);
          DeepSeekUsage.record(usage);
        } catch {
          Zotero.debug?.("[zotero-deepseek] 未能保存本次用量");
        }
        try {
          if (usage) opts.onUsage?.(usage);
        } catch {
          Zotero.debug?.("[zotero-deepseek] 未能显示本次用量");
        }
      }
    }
  }

  // 测试新地址时绝不复用其他接口的凭据。
  async function listModels(apiKey, baseUrl, profileID = activeProfileID(), signal) {
    const profile = settings().profiles.find(p => p.id === profileID);
    if (isPlan(profile)) {
      if (apiKey || (baseUrl && baseUrl !== planURL)) throw new DeepSeekError("订阅不接受自定义地址和密钥。","PROFILE");
      return planModels(profileID, signal);
    }
    const base = normalizeURL(baseUrl || profile?.baseUrl || DEFAULT_URL);
    const key = apiKey || (profile?.baseUrl === base ? getKey(profile) : "");
    const headers = headersFor(base, key);
    if (/^https:\/\/api\.anthropic\.com\/v1$/i.test(base)) {
      headers["anthropic-version"] = "2026-10-21";
    }
    const { data } = await request("GET", base + "/models", headers, null,
      { timeoutMs: 30000, signal });
    if (!Array.isArray(data.data)) {
      throw new DeepSeekError("接口未返回模型列表，请确认支持 /models。", "MODELS");
    }
    return data.data;
  }

  // 从模型输出中稳健地解析 JSON（容忍 markdown 代码块等杂质）
  function parseJSON(content) {
    if (!content) {
      return null;
    }
    let s = String(content).trim();
    s = s.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
    const start = s.indexOf("{");
    const end = s.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(s.slice(start, end + 1));
      } catch (e) {}
    }
    const as = s.indexOf("[");
    const ae = s.lastIndexOf("]");
    if (as !== -1 && ae > as) {
      try {
        return { raw: JSON.parse(s.slice(as, ae + 1)) };
      } catch (e) {}
    }
    return null;
  }

  function isNoKeyError(e) {
    return !!(e && e.code === "NO_API_KEY");
  }

  return {
    chat,
    planStatus, planLogin, planModels, planLogout, planForget, shutdownPlan,
    retrieve,
    listProfiles,
    profileInfo,
    activeProfileID,
    setActiveProfile,
    profilesForEditing,
    saveProfiles,
    normalizeURL,
    isLocal,
    modelOptions,
    listModels,
    parseJSON,
    isNoKeyError,
    getPref,
    setPref,
    DeepSeekError,
  };
})();
