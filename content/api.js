/*
 * DeepSeek API 客户端（OpenAI 兼容接口）
 *
 * 文档：https://api-docs.deepseek.com/zh-cn/
 * - 基础地址：https://api.deepseek.com（也兼容 /v1 前缀与各类 OpenAI 兼容中转）
 * - deepseek-chat    → 最新版 DeepSeek-V3 系列对话模型（默认，支持 JSON 输出）
 * - deepseek-reasoner → DeepSeek-R1 推理模型（不支持 response_format，输出带思考过程）
 * 新模型发布后可直接在设置里修改模型名。
 *
 * 注意：插件沙箱没有 AbortController，因此用 XMLHttpRequest 的 timeout。
 */

var DeepSeekAPI = (function () {
  const PREFS_BASE = "extensions.zoterodeepseek.";

  function getPref(name, def) {
    let v;
    try {
      v = Zotero.Prefs.get(PREFS_BASE + name, true);
    } catch (e) {
      v = undefined;
    }
    return v === undefined || v === null || v === "" ? def : v;
  }

  function setPref(name, value) {
    Zotero.Prefs.set(PREFS_BASE + name, value, true);
  }

  class DeepSeekError extends Error {
    constructor(message, code) {
      super(message);
      this.name = "DeepSeekError";
      this.code = code || "ERROR";
    }
  }

  function buildError(status, rawMessage) {
    const msg = String(rawMessage || "").slice(0, 500);
    if (status === 401 || status === 403) {
      return new DeepSeekError(
        "API Key 无效或没有权限，请在“工具 → DeepSeek 助手 → 设置”中检查。" +
          (msg ? "（" + msg + "）" : ""),
        "AUTH"
      );
    }
    if (status === 402) {
      return new DeepSeekError(
        "账户余额不足，请前往 platform.deepseek.com 充值。",
        "BALANCE"
      );
    }
    if (status === 429) {
      return new DeepSeekError(
        "请求过于频繁或超出速率限制，请稍后重试。" + (msg ? "（" + msg + "）" : ""),
        "RATE_LIMIT"
      );
    }
    if (status >= 500) {
      return new DeepSeekError(
        "DeepSeek 服务器错误（HTTP " + status + "），请稍后重试。" + (msg ? "（" + msg + "）" : ""),
        "SERVER"
      );
    }
    return new DeepSeekError(
      "API 请求失败（HTTP " + status + "）：" + (msg || "无详细信息"),
      "HTTP"
    );
  }

  function request(method, url, headers, body, timeoutMs, onProgress) {
    return new Promise((resolve, reject) => {
      let xhr;
      try {
        xhr = new XMLHttpRequest();
      } catch (e) {
        reject(new DeepSeekError("无法创建网络请求对象。", "NETWORK"));
        return;
      }
      xhr.open(method, url, true);
      xhr.timeout = timeoutMs || 300000;
      for (const [k, v] of Object.entries(headers || {})) {
        xhr.setRequestHeader(k, v);
      }
      // 响应体到达进度（模型边生成边发送，可反映生成进度）
      xhr.onprogress = (e) => {
        try {
          if (onProgress && e.lengthComputable === false) {
            onProgress(e.loaded);
          } else if (onProgress) {
            onProgress(e.loaded, e.total);
          }
        } catch (e2) {}
      };
      xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText });
      xhr.onerror = () =>
        reject(
          new DeepSeekError(
            "网络错误：无法连接 " + url.replace(/\/chat\/completions|\/models.*$/, "") +
              "，请检查网络或代理设置。",
            "NETWORK"
          )
        );
      xhr.ontimeout = () =>
        reject(
          new DeepSeekError(
            "请求超时（超过 " + Math.round((timeoutMs || 300000) / 1000) +
              " 秒）。可尝试在设置中更换模型或缩短输入文本。",
            "TIMEOUT"
          )
        );
      xhr.send(body || null);
    });
  }

  async function chat(opts) {
    opts = opts || {};
    const apiKey = getPref("apiKey", "");
    if (!apiKey) {
      throw new DeepSeekError(
        "尚未配置 DeepSeek API Key。请在“工具 → DeepSeek 助手 → 设置”中填写后重试。",
        "NO_API_KEY"
      );
    }
    const model = opts.model || getPref("model", "deepseek-chat");
    const baseUrl = (opts.baseUrl || getPref("baseUrl", "https://api.deepseek.com")).replace(/\/+$/, "");
    const temperature =
      opts.temperature !== undefined ? opts.temperature : parseFloat(getPref("temperature", "0.3"));
    const maxTokens = opts.maxTokens || parseInt(getPref("maxTokens", "4096"), 10);
    const timeoutMs = opts.timeoutMs || 300000;
    // deepseek-reasoner 不支持 response_format=json_object
    const jsonMode = !!opts.jsonMode && !/reasoner/i.test(model);

    const payload = {
      model: model,
      messages:
        opts.messages && opts.messages.length
          ? opts.messages
          : [
              { role: "system", content: opts.system || "" },
              { role: "user", content: opts.user || "" },
            ],
      temperature: temperature,
      max_tokens: maxTokens,
      stream: false,
    };
    if (jsonMode) {
      payload.response_format = { type: "json_object" };
    }

    const { status, text } = await request(
      "POST",
      baseUrl + "/chat/completions",
      {
        "Content-Type": "application/json",
        Authorization: "Bearer " + apiKey,
      },
      JSON.stringify(payload),
      timeoutMs,
      opts.onProgress
    );

    let data = null;
    try {
      data = JSON.parse(text);
    } catch (e) {}
    if (status < 200 || status >= 300 || !data) {
      throw buildError(status, (data && data.error && data.error.message) || text);
    }
    const content =
      data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!content) {
      throw new DeepSeekError("DeepSeek 返回了空内容，请重试或更换模型。", "EMPTY");
    }
    return content;
  }

  // 供设置窗口“测试连接”使用（可传表单里尚未保存的值）
  async function listModels(apiKey, baseUrl) {
    const key = apiKey || getPref("apiKey", "");
    if (!key) {
      throw new DeepSeekError("尚未配置 API Key。", "NO_API_KEY");
    }
    const base = (baseUrl || getPref("baseUrl", "https://api.deepseek.com")).replace(/\/+$/, "");
    const { status, text } = await request(
      "GET",
      base + "/models",
      { Authorization: "Bearer " + key },
      null,
      30000
    );
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (e) {}
    if (status < 200 || status >= 300 || !data) {
      throw buildError(status, (data && data.error && data.error.message) || text);
    }
    return (data && data.data) || [];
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
    listModels,
    parseJSON,
    isNoKeyError,
    getPref,
    setPref,
    DeepSeekError,
  };
})();
