/*
 * 本地 ChatGPT 套餐授权。仅此模块读写独立的加密凭据，聊天记录和模型配置
 * 不保存授权信息。协议见 https://developers.openai.com/siwc/token-sharing-open-source
 */
var DSPlanAuth = (function () {
  "use strict";
  const issuer = "https://auth.openai.com";
  const authorizeURL = issuer + "/api/accounts/authorize";
  const tokenURL = issuer + "/api/accounts/oauth/token";
  const revokeURL = issuer + "/api/accounts/oauth/revoke";
  const jwksURL = issuer + "/.well-known/jwks.json";
  const resource = "https://api.openai.com/v1";
  const dynamic = "dynamic_agent_client";
  const direct = "chatgpt.tokens.use.direct";
  const scopes = "openid profile email offline_access resource.invoke " + direct;
  const terminal = new Set(["invalid_grant", "invalid_refresh_token", "token_expired",
    "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"]);
  const unapproved = "尚未授权使用 ChatGPT 套餐。请重新登录并允许使用套餐，或手动选择 API 配置。";
  const invalid = "无法验证 ChatGPT 登录信息。请确认电脑时间并重新登录。";
  const locked = "无法访问本机加密的 ChatGPT 凭据，请解锁后重试。";

  class AuthError extends Error {
    constructor(message, code = "PLAN_AUTH") {
      super(message);
      this.name = code === "ABORT" ? "AbortError" : "PlanAuthError";
      this.code = code;
    }
  }
  const aborted = () => new AuthError("已取消 ChatGPT 授权。", "ABORT");
  const check = signal => { if (signal?.aborted) throw aborted(); };
  const valid = (v, msg = invalid) => { if (!v) throw new AuthError(msg); };
  const isClient = s => typeof s === "string" && /^[A-Za-z0-9._~-]{1,512}$/.test(s) && s !== dynamic;
  const bearer = s => typeof s === "string" && s.length <= 65536 && /^[A-Za-z0-9._~+\/-]+=*$/.test(s);
  const key = id => {
    valid(typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id), "无效的 ChatGPT 模型配置。");
    return "account." + id;
  };
  function base64url(io, bytes) {
    return io.btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function unpack(io, part) {
    valid(/^[A-Za-z0-9_-]+$/.test(part) && part.length % 4 !== 1);
    const raw = io.atob(part.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - part.length % 4) % 4));
    return Uint8Array.from(raw, c => c.charCodeAt(0));
  }
  const sha = async (io, value) => new Uint8Array(await io.crypto.subtle.digest("SHA-256", new io.TextEncoder().encode(value)));

  // 生产环境 discovery 目前仅支持 RS256。密钥来源固定，忽略 JWT 中的外部地址。
  async function verifyID(io, idToken, client, nonce, refresh, access, signal) {
    try {
      valid(typeof idToken === "string" && idToken.length <= 65536);
      const pieces = idToken.split(".");
      valid(pieces.length === 3);
      const decode = s => JSON.parse(new io.TextDecoder("utf-8", { fatal: true }).decode(unpack(io, s)));
      const header = decode(pieces[0]);
      valid(header.alg === "RS256" && typeof header.kid === "string" && header.kid && !header.crit);
      const keys = await io.request({ method: "GET", url: jwksURL, signal });
      const jwk = keys.keys.find(k => k.kid === header.kid && k.kty === "RSA" &&
        (!k.alg || k.alg === "RS256") && (!k.use || k.use === "sig") && !k.d);
      valid(jwk);
      const rsa = "RSASSA-PKCS1-v1_5";
      const publicKey = await io.crypto.subtle.importKey("jwk", jwk, { name: rsa, hash: "SHA-256" }, false, ["verify"]);
      valid(await io.crypto.subtle.verify(rsa, publicKey, unpack(io, pieces[2]),
        new io.TextEncoder().encode(pieces[0] + "." + pieces[1])));
      const p = decode(pieces[1]), now = Math.floor(Date.now() / 1000);
      const aud = Array.isArray(p.aud) ? p.aud : [p.aud];
      valid(p.iss === issuer && typeof p.sub === "string" && p.sub.length > 0 && aud.includes(client));
      if (aud.length > 1 || p.azp != null) valid(p.azp === client);
      valid(Number.isFinite(p.exp) && p.exp > now && Number.isFinite(p.iat) && p.iat <= now + 60);
      if (p.nbf != null) valid(Number.isFinite(p.nbf) && p.nbf <= now + 60);
      if (!refresh || p.nonce != null) valid(p.nonce === nonce);
      if (p.at_hash != null) valid(bearer(access) && p.at_hash === base64url(io, (await sha(io, access)).subarray(0, 16)));
      return p;
    } catch (e) {
      check(signal);
      throw new AuthError(invalid);
    }
  }

  // 每次只允许一个浏览器流程。忽略错误路径和伪造 state，不消耗真正的回调。
  async function authorize(io, host, account, needsConsent, signal) {
    const random = () => base64url(io, io.crypto.getRandomValues(new Uint8Array(32)));
    const state = random(), nonce = random(), verifier = random();
    const challenge = base64url(io, await sha(io, verifier));
    check(signal);
    let listener, timer, completed = false, resolve;
    const result = new Promise(done => { resolve = done; });
    const accept = value => {
      if (completed) return false;
      completed = true;
      resolve(value);
      return true;
    };
    const cancel = () => accept({ error: aborted() });
    try {
      listener = await io.listen(url => {
        if (completed || !listener || url.origin + url.pathname !== listener.redirectURI ||
            url.hash || url.username || url.password) return false;
        const p = url.searchParams;
        if (p.get("state") !== state || p.getAll("state").length !== 1) return false;
        if (["code", "error", "client_id", "iss"].some(name => p.getAll(name).length > 1) ||
            (p.has("iss") && p.get("iss") !== issuer)) return false;
        if (p.has("error")) return accept({ error: p.get("error") === "access_denied"
          ? new AuthError("已取消 ChatGPT 授权，未更改原配置。", "PLAN_DENIED")
          : new AuthError("ChatGPT 未完成授权，请重新登录。") });
        const client = p.has("client_id") ? p.get("client_id") : account?.client;
        const code = p.get("code");
        if (!code || code.length > 8192 || !isClient(client) || (account && account.client !== client)) {
          return accept({ error: new AuthError("ChatGPT 注册信息不匹配，请重新登录。") });
        }
        return accept({ code, client });
      });
      check(signal);
      const uri = listener.redirectURI;
      valid(/^http:\/\/127\.0\.0\.1:\d{1,5}\/auth\/callback$/.test(uri), "无法建立安全的本机登录回调。");
      const fields = new io.URLSearchParams({
        client_id: account?.client || dynamic, ext_agent_host_id: host,
        response_type: "code", redirect_uri: uri, scope: scopes, resource, state, nonce,
        code_challenge_method: "S256", code_challenge: challenge,
      });
      if (!account) fields.set("agent_name_hint", "Zotero DeepSeek 助手");
      // 不在浏览器地址或历史记录里携带令牌。普通重登会显示账号选择器。
      if (needsConsent) fields.set("prompt", "consent");
      signal.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(() => accept({ error: new AuthError("ChatGPT 登录已超时，请重新开始。") }), 600000);
      try {
        await io.open(authorizeURL + "?" + fields.toString());
      } catch {
        check(signal);
        throw new AuthError("本机回调已就绪，但无法启动默认浏览器。请检查系统 HTTPS 默认应用后重新登录。", "PLAN_BROWSER");
      }
      const response = await result;
      if (response.error) throw response.error;
      return { ...response, verifier, nonce, uri };
    } catch (e) {
      check(signal);
      if (e instanceof AuthError) throw e;
      if (!listener) throw new AuthError("无法在 127.0.0.1 建立本机登录回调。请检查本机网络权限后重试。", "PLAN_CALLBACK");
      throw new AuthError("生成 ChatGPT 授权请求失败，请重新登录。", "PLAN_REQUEST");
    } finally {
      completed = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      try { listener?.close(); } catch {}
    }
  }

  // 取消某次提问不能打断共用的续期，否则一次性刷新令牌可能已经被服务器轮换。
  function waitFor(promise, signal) {
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
      const abort = () => reject(aborted());
      signal.addEventListener("abort", abort, { once: true });
      promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
      if (signal.aborted) abort();
    });
  }
  async function revoke(io, client, token, signal) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        check(signal);
        const config = await io.request({ method: "GET", url: issuer + "/.well-known/openid-configuration", signal });
        if (config.issuer !== issuer || config.revocation_endpoint !== revokeURL) return false;
        await io.request({ method: "POST", url: revokeURL, signal,
          body: new io.URLSearchParams({ client_id: client, token, token_type_hint: "refresh_token" }).toString() });
        return true;
      } catch (e) {
        if (signal.aborted || attempt || (e.status && e.status < 500)) break;
        await new Promise(resolve => setTimeout(resolve, 750));
      }
    }
    return false;
  }

  return class DSPlanAuth {
    constructor(io) {
      this.io = io;
      this.jobs = new Map();
      this.names = new Map();
      this.retryClient = new Map();
      this.closed = false;
    }

    host() {
      let h = this.io.get("host");
      if (!h) {
        h = "urn:uuid:" + this.io.crypto.randomUUID();
        this.io.set("host", h);
      }
      valid(/^urn:uuid:[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(h));
      return h;
    }

    // 只有连接状态是明文。展示状态时不解锁 SDR，不弹出密码框。
    envelope(id) {
      try {
        const value = this.io.get(key(id));
        if (!value) return {};
        const data = JSON.parse(value);
        valid(data.v === 1 && data.registration && typeof data.registration === "string");
        return data;
      } catch { throw new AuthError(locked); }
    }
    status(id) {
      try {
        const data = this.envelope(id);
        const email = this.names.get(id);
        return { registered: !!data.registration, connected: !!data.session && !data.needsConsent,
          needsConsent: !!data.needsConsent, ...(email ? { email } : {}) };
      } catch { return { registered: false, connected: false, error: locked }; }
    }
    read(id, data) {
      if (!data.registration) return {};
      try {
        const account = JSON.parse(this.io.decrypt(data.registration));
        valid(account.id === id && account.host === this.io.get("host") && isClient(account.client) && account.sub);
        const session = data.session && JSON.parse(this.io.decrypt(data.session));
        if (session) valid(session.id === id && session.client === account.client && session.sub === account.sub);
        this.names.set(id, account.email);
        return { account, session };
      } catch { throw new AuthError(locked); }
    }
    write(id, value) {
      try { this.io.set(key(id), value ? JSON.stringify(value) : ""); }
      catch { throw new AuthError("未能保存本机 ChatGPT 登录状态，请重新检查。"); }
    }
    save(id, account, session, needsConsent) {
      let registration, secret;
      try {
        registration = this.io.encrypt(JSON.stringify(account));
        if (session) secret = this.io.encrypt(JSON.stringify(session));
        valid(registration && (!session || secret));
      } catch { throw new AuthError(locked); }
      this.write(id, { v: 1, registration, session: secret, needsConsent });
      this.names.set(id, account.email);
      this.retryClient.delete(id);
    }

    // 同一配置同时只能有一个会改变登录状态的操作。退出和删除优先。
    start(id, kind, work, signal) {
      key(id);
      check(signal);
      if (this.closed) throw aborted();
      if (this.jobs.has(id)) throw new AuthError("此配置正在处理 ChatGPT 授权，请稍后重试。");
      const ctrl = new this.io.AbortController();
      const abort = () => ctrl.abort();
      const job = { kind, ctrl };
      this.jobs.set(id, job);
      signal?.addEventListener("abort", abort, { once: true });
      job.promise = Promise.resolve().then(() => {
        check(ctrl.signal);
        return work(ctrl.signal);
      }).catch(e => {
        check(ctrl.signal);
        if (e instanceof AuthError) throw e;
        throw new AuthError("ChatGPT 授权暂时不可用，请稍后重试。");
      }).finally(() => {
        signal?.removeEventListener("abort", abort);
        if (this.jobs.get(id) === job) this.jobs.delete(id);
      });
      return job.promise;
    }

    async login(id, signal) {
      return this.start(id, "login", async inner => {
        const data = this.envelope(id);
        const { account } = this.read(id, data);
        const pending = account || this.retryClient.get(id);
        const flow = await authorize(this.io, this.host(), pending, data.needsConsent, inner);
        check(inner);
        await this.exchange(id, flow.client, account, null, flow, inner);
        return this.status(id);
      }, signal);
    }

    async token(id, signal, rejectedAccessToken) {
      check(signal);
      if (this.closed) throw aborted();
      const job = this.jobs.get(id);
      if (job?.kind === "refresh") return waitFor(job.promise, signal);
      if (job) throw new AuthError("此配置正在处理 ChatGPT 授权，请稍后重试。");
      const data = this.envelope(id);
      if (data.needsConsent) throw new AuthError(unapproved, "PLAN_CONSENT");
      const { account, session } = this.read(id, data);
      if (!session || !session.scopes.includes(direct)) {
        throw new AuthError("请先在设置中登录 ChatGPT 并授权使用套餐。", "PLAN_LOGIN");
      }
      if (rejectedAccessToken !== session.access && (session.expires > Date.now() + 60000 ||
          (session.expires > Date.now() && (!session.refresh || session.earliest > Date.now())))) {
        return session.access;
      }
      if (!session.refresh) throw new AuthError("ChatGPT 授权已过期，请重新登录。", "PLAN_LOGIN");
      return waitFor(this.start(id, "refresh", inner =>
        this.exchange(id, account.client, account, session, null, inner)), signal);
    }

    async exchange(id, client, account, old, flow, signal) {
      const io = this.io;
      const grant = old ? { grant_type: "refresh_token", refresh_token: old.refresh }
        : { grant_type: "authorization_code", code: flow.code, code_verifier: flow.verifier, redirect_uri: flow.uri };
      const body = new io.URLSearchParams({ ...grant, client_id: client, resource }).toString();
      let response;
      try {
        response = await io.request({ url: tokenURL, method: "POST", body, signal });
      } catch (e) {
        check(signal);
        if (old && terminal.has(e.code)) {
          this.save(id, account, null, false);
          throw new AuthError("ChatGPT 会话已失效，请重新登录。", "PLAN_LOGIN");
        }
        if (!account && e.code === "invalid_grant") this.retryClient.set(id, { client });
        if (e.code === "invalid_client") {
          this.retryClient.delete(id);
          throw new AuthError("ChatGPT 客户端注册无效，请添加新的订阅配置。");
        }
        if (e.code === "invalid_grant") throw new AuthError("ChatGPT 授权码已失效，请重新登录。");
        throw new AuthError("ChatGPT 授权服务暂时无法连接，请检查网络后再试。");
      }
      check(signal);
      const nonce = old ? old.nonce : flow.nonce;
      const now = Date.now();
      if (!old || response.id_token) {
        const user = await verifyID(io, response.id_token, client, nonce, !!old, response.access_token, signal);
        check(signal);
        valid(!account || account.sub === user.sub, "登录账号与此配置不一致。原有授权已保留，请另加一个订阅配置。");
        const email = typeof user.email === "string" && !/[\x00-\x1f\x7f]/.test(user.email)
          ? user.email.slice(0, 320) : account?.email || "";
        account = { id, host: this.host(), client, sub: user.sub, email };
      }
      const granted = response.scope == null && old ? old.scopes :
        (typeof response.scope === "string" ? response.scope.split(/\s+/).filter(Boolean) : []);
      if (!granted.includes(direct)) {
        this.save(id, account, null, true);
        throw new AuthError(unapproved, "PLAN_CONSENT");
      }
      valid(bearer(response.access_token) && /^Bearer$/i.test(response.token_type) &&
        Number.isSafeInteger(response.expires_in) && response.expires_in > 0 && response.expires_in <= 86400);
      const refresh = response.refresh_token;
      if (refresh != null || granted.includes("offline_access") || old) {
        valid(typeof refresh === "string" && refresh.length > 0 && refresh.length <= 65536);
      }
      const earliest = Number(response.earliest_refresh_at);
      const session = {
        id, client, sub: account.sub, nonce, scopes: granted, access: response.access_token,
        refresh, idToken: response.id_token || old?.idToken,
        expires: now + response.expires_in * 1000, earliest: Number.isFinite(earliest) ? earliest * 1000 : 0,
      };
      check(signal);
      this.save(id, account, session, false);
      return session.access;
    }

    async disconnect(id, forget) {
      const job = this.jobs.get(id);
      if (job?.kind === "logout") {
        if (forget) this.write(id, null);
        return job.promise;
      }
      if (job) {
        this.jobs.delete(id);
        job.ctrl.abort();
      }
      this.retryClient.delete(id);
      const data = this.envelope(id);
      this.write(id, !forget && data.registration ? { v: 1, registration: data.registration } : null);
      this.names.delete(id);
      if (!data.session) return { revoked: true };
      return this.start(id, "logout", async signal => {
        let credentials;
        try { credentials = this.read(id, data); } catch { return { revoked: false }; }
        finally { this.names.delete(id); }
        const { account, session } = credentials;
        const revoked = !session.refresh || await revoke(this.io, account.client, session.refresh, signal);
        return { revoked };
      });
    }
    logout(id) { return this.disconnect(id, false); }
    forget(id) { return this.disconnect(id, true); }
    shutdown() {
      this.closed = true;
      for (const { ctrl } of this.jobs.values()) ctrl.abort();
      this.names.clear();
      this.retryClient.clear();
    }
  };
})();
