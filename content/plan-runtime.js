/* 仅供订阅登录使用。回调临时监听本机随机端口；授权和推理不走用户自定义地址。 */
var DSPlanRuntime = (function () {
  const issuer = "https://auth.openai.com";
  const base = "https://api.openai.com/v1";
  const prefix = "extensions.zoterodeepseek.planVault.";
  const routes = new Set([
    "GET " + issuer + "/.well-known/openid-configuration",
    "GET " + issuer + "/.well-known/jwks.json",
    "POST " + issuer + "/api/accounts/oauth/token",
    "POST " + issuer + "/api/accounts/oauth/revoke",
    "GET " + base + "/models", "POST " + base + "/responses",
  ]);
  const abort = () => Object.assign(new Error("操作已取消。"), { name: "AbortError", code: "ABORT" });
  function failure(status, code) {
    const message = status === 401 ? "ChatGPT 登录已过期，请重新登录。"
      : status === 403 ? "该账号未授权套餐用量或无法使用这个模型，请检查授权并刷新模型列表。"
      : status === 429 || status === 402 || /quota|usage_limit|insufficient_credit/.test(code)
      ? "ChatGPT 套餐用量受限或请求过于频繁。请点「管理用量」查看限制，或稍后重试。"
      : /context_length/.test(code) ? "超过模型上下文长度，请缩小文献范围或不带历史重试。"
      : status === 404 || /model_not_found/.test(code) ? "订阅模型不可用，请刷新可用模型后重新选择。"
      : "ChatGPT 未能完成请求" + (status ? "（HTTP " + status + "）" : "") + "，请检查网络与授权。";
    const safe = /^[a-z0-9_-]{1,60}$/i.test(code || "") ? code : "PLAN_FAILED";
    return Object.assign(new Error(message), { code:safe, status });
  }

  async function listen(handler) {
    const { HttpServer } = ChromeUtils.importESModule("chrome://remote/content/server/httpd.sys.mjs");
    const server = new HttpServer();
    let stopped = false, port;
    const close = () => {
      if (stopped) return;
      stopped = true;
      try { server.stop(() => {}); } catch {}
    };
    try {
      server.registerPathHandler("/auth/callback", (req, res) => {
        let accepted = false;
        try {
          const host = "127.0.0.1:" + port;
          if (!stopped && req.method === "GET" && req.getHeader("Host") === host &&
              req.path === "/auth/callback" && req.queryString.length <= 16384) {
            accepted = handler(new URL("http://" + host + "/auth/callback?" + req.queryString)) === true;
          }
        } catch {}
        res.setStatusLine("1.1", accepted ? 200 : 400, accepted ? "OK" : "Bad Request");
        res.setHeader("Content-Type", "text/html; charset=utf-8", false);
        res.setHeader("Cache-Control", "no-store", false);
        res.setHeader("Referrer-Policy", "no-referrer", false);
        res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'", false);
        res.setHeader("X-Content-Type-Options", "nosniff", false);
        // httpd.write 需要单字节，避免在浏览器中显示或重放回调参数。
        const text = accepted ? "已收到登录结果。请返回 Zotero 查看授权状态，可以关闭本页。" :
          "链接已失效或与本次登录不匹配，请返回 Zotero 重试。";
        res.write("<!doctype html><html lang=zh><meta charset=utf-8><title>Zotero DeepSeek</title>" +
          "<h2>Zotero DeepSeek</h2><p>" + Array.from(text, c => "&#" + c.codePointAt(0) + ";").join("") + "</p></html>");
      });
      server.start(-1);
      port = server.identity.primaryPort;
      return {redirectURI:"http://127.0.0.1:" + port + "/auth/callback", close};
    } catch {
      close();
      throw Error("无法启动本机登录回调，请检查 Zotero 的本机网络权限后重试。");
    }
  }

  function open(address) {
    const url = new URL(address);
    if (url.origin !== issuer || url.pathname !== "/api/accounts/authorize" || url.username || url.password)
      throw Error("无法打开登录地址。");
    // Zotero 的 HTTP(S) 启动器负责调用系统默认浏览器及平台备用启动器。
    // 直接调用 Gecko loadURI(uri) 在 Zotero 11 / Windows 会因缺少 principal 而失败。
    return Zotero.launchURL(url.href);
  }

  function create() {
    const win = Zotero.getMainWindow();
    const decoder = () => win.Cc["@mozilla.org/security/sdr;1"].getService(win.Ci.nsISecretDecoderRing);
    const pending = new Set();
    // 不在错误文本、历史记录或调试输出中包含响应体、请求参数和凭据。
    function request({url, method, body, signal, bearer, read, timeoutMs, onProgress}) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(abort());
        const api = url === base + "/models" || url === base + "/responses";
        if (!routes.has(method + " " + url) || api !== !!bearer) return reject(failure(0));
        const xhr = new XMLHttpRequest({mozAnon:true});
        let ended = false;
        function finish(error, result) {
          if (ended) return;
          ended = true;
          pending.delete(cancel);
          signal?.removeEventListener("abort",cancel);
          if (error) reject(error);
          else resolve(result);
        }
        function cancel() {
          finish(abort());
          xhr.abort();
        }
        function receive(final) {
          if (ended) return;
          try {
            const ok = xhr.status >= 200 && xhr.status < 300;
            const text = xhr.responseText;
            if (ok && read) {
              const value = read(text,final);
              if (final) finish(null,value);
              return;
            }
            if (!final) return;
            let data;
            try {data = JSON.parse(text || "{}");} catch {}
            if (!ok || !data || data.error) {
              finish(failure(xhr.status, data?.error?.code || data?.error || data?.code));
            } else finish(null,data);
          } catch (e) {finish(e);xhr.abort();}
        }
        try {
          if ("mozBackgroundRequest" in xhr) xhr.mozBackgroundRequest = true;
          xhr.open(method,url,true);
          const ci = win.Ci;
          xhr.channel.QueryInterface(ci.nsIHttpChannel).redirectionLimit = 0;
          xhr.channel.loadFlags |= ci.nsIRequest.LOAD_BYPASS_CACHE | ci.nsIRequest.INHIBIT_CACHING | ci.nsIRequest.LOAD_ANONYMOUS;
          xhr.timeout = timeoutMs || (read ? 300000 : 30000);
          xhr.overrideMimeType("text/plain; charset=UTF-8");
          xhr.setRequestHeader("Accept", read ? "text/event-stream" : "application/json");
          xhr.setRequestHeader("Cache-Control","no-store");
          if (api) xhr.setRequestHeader("Authorization","Bearer " + bearer);
          if (method === "POST") xhr.setRequestHeader("Content-Type",api ? "application/json" : "application/x-www-form-urlencoded");
          xhr.onabort = () => finish(abort());
          xhr.onerror = () => finish(failure(0));
          xhr.ontimeout = () => finish(Error("ChatGPT 请求超时，未自动重发。"));
          xhr.onprogress = e => {
            if (e.loaded > (read ? 67108864 : 4194304)) {
              finish(Error("服务返回的内容过大，已中止。"));xhr.abort();return;
            }
            if (read) receive(false);
            try {onProgress?.(e.loaded,e.lengthComputable ? e.total : undefined);} catch {}
          };
          xhr.onload = () => receive(true);
          pending.add(cancel);
          signal?.addEventListener("abort",cancel,{once:true});
          xhr.send(body || null);
        } catch {finish(failure(0));}
      });
    }
    return {
      crypto:win.crypto, atob:win.atob.bind(win), btoa:win.btoa.bind(win),
      TextEncoder:win.TextEncoder, TextDecoder:win.TextDecoder, URLSearchParams:win.URLSearchParams,
      AbortController:win.AbortController,
      encrypt:value=>decoder().encryptString(encodeURIComponent(value)),
      decrypt:value=>decodeURIComponent(decoder().decryptString(value)),
      get:key=>Services.prefs.getStringPref(prefix + key,""),
      set(key,value) {
        if (value) Services.prefs.setStringPref(prefix + key,value);
        else Services.prefs.clearUserPref(prefix + key);
        Services.prefs.savePrefFile(null);
      },
      listen, open, request,
      shutdown(){ for (const cancel of [...pending]) cancel(); },
    };
  }
  return { create, failure, abort, base };
})();
