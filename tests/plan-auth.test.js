// 测试全部在进程内完成，不读取 Zotero 偏好、不打开浏览器、不访问网络。
const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const { webcrypto, generateKeyPairSync, sign, createHash } = require("node:crypto");
const env = { setTimeout, clearTimeout };
runInNewContext(readFileSync(join(__dirname, "../content/plan-auth.js"), "utf8"), env);

const issuer = "https://auth.openai.com";
const jwks = issuer + "/.well-known/jwks.json";
const revoke = issuer + "/api/accounts/oauth/revoke";
const token = issuer + "/api/accounts/oauth/token";
const resource = "https://api.openai.com/v1";
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), use: "sig", alg: "RS256", kid: "local" };
const encode = obj => Buffer.from(JSON.stringify(obj)).toString("base64url");
function idtoken(body, headers) {
  const input = encode({ alg: "RS256", kid: "local", ...headers }) + "." + encode(body);
  return input + "." + sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
}
function device() {
  const preferences = new Map(), vault = new Map(), opened = [], grants = [], revoked = [];
  const redirectURI = "http://127.0.0.1:51000/auth/callback";
  const d = { preferences, opened, grants, revoked, closed: 0, calls: 0 };
  const io = {
    TextEncoder, TextDecoder, URLSearchParams, AbortController, btoa, atob, crypto: webcrypto,
    set(k, v) { preferences.set(k, v); },
    get(k) { return preferences.get(k); },
    encrypt(v) {
      const encrypted = "sealed-" + vault.size;
      vault.set(encrypted, v);
      return encrypted;
    },
    decrypt(v) {
      if (d.locked) throw Error("vault locked");
      d.calls++;
      return vault.get(v);
    },
    async listen(cb) {
      d.respond = (params, url = redirectURI) => cb(new URL(url + "?" + new URLSearchParams(params)));
      return { redirectURI, close: () => d.closed++ };
    },
    open(raw) {
      const u = new URL(raw);
      assert.equal(u.origin + u.pathname, issuer + "/api/accounts/authorize");
      const p = Object.fromEntries(u.searchParams);
      assert.equal(p.redirect_uri, redirectURI);
      assert.equal(p.resource, resource);
      assert.equal(p.response_type, "code");
      assert.equal(p.code_challenge_method, "S256");
      assert.ok(!p.client_secret && !p.id_token_hint && !p.access_token && !p.refresh_token);
      assert.match(p.ext_agent_host_id, /^urn:uuid:/);
      opened.push(p);
      const params = { code: "code1", state: p.state, iss: issuer };
      if (p.client_id === "dynamic_agent_client") params.client_id = d.client || "oaiapp_local";
      if (d.open) return d.open(params);
      assert.ok(d.respond(params));
      assert.equal(d.respond(params), false);
    },
    async request(r) {
      assert.ok(!r.signal.aborted);
      if (r.url === jwks && r.method === "GET") return { keys: [jwk] };
      if (r.url === issuer + "/.well-known/openid-configuration" && r.method === "GET") {
        return { issuer, revocation_endpoint: d.revocation || revoke };
      }
      const form = Object.fromEntries(new URLSearchParams(r.body));
      assert.equal(r.method, "POST");
      if (r.url === revoke) {
        revoked.push(form);
        return {};
      }
      assert.equal(r.url, token);
      assert.equal(form.resource, resource);
      assert.ok(!form.client_secret);
      const p = opened.at(-1);
      if (form.grant_type === "authorization_code") {
        assert.equal(form.code, "code1");
        assert.equal(form.redirect_uri, p.redirect_uri);
        assert.ok(!("scope" in form));
        assert.equal(createHash("sha256").update(form.code_verifier).digest("base64url"), p.code_challenge);
      } else {
        assert.equal(form.grant_type, "refresh_token");
        assert.ok(form.refresh_token && !form.scope && !form.code);
      }
      grants.push(form);
      const now = Math.floor(Date.now() / 1000);
      const claims = { iss: issuer, aud: form.client_id, sub: "subject", iat: now, exp: now + 900,
        email: "a@example.com", nonce: p.nonce, ...d.claims };
      const response = {
        token_type: "Bearer", access_token: "access-" + grants.length, refresh_token: "renew-" + grants.length,
        id_token: idtoken(claims, d.header), expires_in: 3600, scope: p.scope, ...d.extra,
      };
      return d.exchange ? d.exchange(response, r.signal) : response;
    },
  };
  d.io = io;
  d.auth = new env.DSPlanAuth(io);
  return d;
}
test("授权回调、PKCE、官方公钥及状态校验，重启与重新登录复用绑定，敏感内容受保护", async () => {
  const d = device(), a = d.auth;
  d.open = params => {
    assert.equal(d.respond(params, "http://127.0.0.1:42000/auth/callback"), false);
    assert.equal(d.respond({ ...params, iss: "https://wrong.invalid" }), false);
    assert.equal(d.respond({ ...params, state: "other" }), false);
    assert.equal(d.respond([...Object.entries(params), ["code", "second"]]), false);
    assert.equal(d.respond(params), true);
    assert.equal(d.respond(params), false);
  };
  const status = await a.login("a");
  assert.ok(status.connected && status.registered);
  assert.equal(status.email, "a@example.com");
  assert.equal(d.closed, 1);
  assert.equal(d.opened[0].client_id, "dynamic_agent_client");
  assert.ok(d.opened[0].agent_name_hint);
  assert.match(d.opened[0].scope, /offline_access resource.invoke chatgpt\.tokens\.use\.direct/);
  assert.equal(await a.token("a"), "access-1");
  assert.doesNotMatch(JSON.stringify([...d.preferences]), /@|subject|renew-|access-|oaiapp|nonce/);
  const restarted = new env.DSPlanAuth(d.io);
  d.locked = true;
  const before = d.calls;
  assert.ok(restarted.status("a").connected);
  assert.equal(before, d.calls);
  await assert.rejects(restarted.token("a"), /解锁/);
  d.locked = false;
  assert.equal(await restarted.token("a"), "access-1");
  await restarted.login("a");
  const [p, q] = d.opened;
  assert.equal(q.client_id, "oaiapp_local");
  assert.equal(q.agent_name_hint, undefined);
  assert.equal(q.ext_agent_host_id, p.ext_agent_host_id);
  for (const k of ["state", "nonce", "code_challenge"]) assert.notEqual(p[k], q[k]);
  assert.equal(await restarted.token("a"), "access-2");
});
test("拒绝未签名、未知公钥、错误签发方/受众/nonce、过期及篡改的 ID，拒绝覆盖其他主体", async () => {
  for (const invalid of [
    { header: { alg: "none" } }, { header: { kid: "unknown" } },
    { claims: { iss: "https://example.org" } }, { claims: { aud: "else" } },
    { claims: { exp: 10 } }, { claims: { nonce: "else" } }, { claims: { at_hash: "wrong" } },
    { exchange: r => ({ ...r, id_token: r.id_token.replace(/^([^.]+)\.[^.]+/, "$1." + encode({ sub: "other" })) }) },
  ]) {
    const d = Object.assign(device(), invalid);
    await assert.rejects(d.auth.login("a"), /验证/);
    assert.equal(d.auth.status("a").registered, false);
  }
  const d = device();
  await d.auth.login("a");
  d.claims = { sub: "swapped" };
  await assert.rejects(d.auth.login("a"), /账号/);
  d.open = p => d.respond({ ...p, client_id: "oaiapp_other" });
  await assert.rejects(d.auth.login("a"), /注册/);
  assert.equal(d.grants.length, 2);
  assert.equal(await d.auth.token("a"), "access-1");
});
test("用户拒绝授权不换码，身份登录无套餐权限不推理，可重新显式授权", async () => {
  const d = device();
  d.open = p => d.respond({ state: p.state, error: "access_denied" });
  await assert.rejects(d.auth.login("a"), { code: "PLAN_DENIED" });
  assert.equal(d.grants.length, 0);
  delete d.open;
  d.extra = { scope: "openid email" };
  await assert.rejects(d.auth.login("a"), { code: "PLAN_CONSENT" });
  await assert.rejects(d.auth.token("a"), { code: "PLAN_CONSENT" });
  assert.equal(d.auth.status("a").connected, false);
  assert.ok(d.auth.status("a").needsConsent);
  delete d.extra;
  await d.auth.login("a");
  assert.equal(d.opened.at(-1).prompt, "consent");
  assert.equal(d.opened.at(-1).client_id, "oaiapp_local");
  assert.ok(d.auth.status("a").connected);
  d.extra = { scope: "openid email" };
  await assert.rejects(d.auth.token("a", null, "access-2"), { code: "PLAN_CONSENT" });
  assert.ok(!d.auth.status("a").connected);
});
test("临期刷新去重，单次取消不打断其他请求，令牌轮换，临时失败保留，失效后可按原注册重登", async () => {
  const d = device();
  d.extra = { expires_in: 28 };
  await d.auth.login("p");
  d.extra = { scope: undefined, id_token: undefined };
  const ctrl = new AbortController();
  const cancel = d.auth.token("p", ctrl.signal);
  const ok = d.auth.token("p");
  ctrl.abort();
  await assert.rejects(cancel, { name: "AbortError" });
  assert.equal(await ok, "access-2");
  assert.equal(d.grants.length, 2);
  assert.equal(d.grants[1].refresh_token, "renew-1");
  assert.equal(await d.auth.token("p", undefined, "access-1"), "access-2");
  assert.equal(await d.auth.token("p", undefined, "access-2"), "access-3");
  assert.equal(d.grants[2].refresh_token, "renew-2");
  d.exchange = () => { throw Object.assign(Error("sensitive diagnostics"), { status: 503 }); };
  await assert.rejects(d.auth.token("p", undefined, "access-3"), /网络/);
  assert.equal(await d.auth.token("p"), "access-3");
  d.exchange = () => { throw { code: "invalid_grant" }; };
  await assert.rejects(d.auth.token("p", undefined, "access-3"), { code: "PLAN_LOGIN" });
  assert.ok(d.auth.status("p").registered);
  assert.equal(d.auth.status("p").connected, false);
  delete d.exchange;
  delete d.extra;
  await d.auth.login("p");
  assert.equal(d.opened.at(-1).client_id, "oaiapp_local");
});
test("退出撤销最新 refresh token，保留注册，删除清除关联，阻止错误撤销端点", async () => {
  const d = device();
  await d.auth.login("a");
  d.client = "oaiapp_second";
  await d.auth.login("b");
  assert.ok((await d.auth.logout("a")).revoked);
  assert.deepEqual(d.revoked, [{ client_id: "oaiapp_local", token: "renew-1", token_type_hint: "refresh_token" }]);
  assert.ok(!d.auth.status("a").connected && d.auth.status("a").registered);
  assert.equal(await d.auth.token("b"), "access-2");
  d.revocation = "https://untrusted.invalid";
  assert.equal((await d.auth.forget("b")).revoked, false);
  assert.equal(d.revoked.length, 1);
  assert.ok(!d.auth.status("b").registered);
  assert.ok((await d.auth.forget("a")).revoked);
  assert.ok(!d.auth.status("a").registered);
});
test("撤销期间停止登录，删除后不得回写刚刚完成的续期", async () => {
  const d = device();
  const opened = deferred();
  d.open = () => opened.resolve();
  const login = d.auth.login("a");
  await opened.promise;
  await d.auth.forget("a");
  await assert.rejects(login, { name: "AbortError" });
  assert.equal(d.closed, 1);
  delete d.open;
  await d.auth.login("a");
  const refreshing = deferred(), release = deferred();
  d.exchange = async (r, signal) => {
    refreshing.resolve(signal);
    await release.promise;
    return r;
  };
  const refresh = d.auth.token("a", null, "access-1");
  const signal = await refreshing.promise;
  const forgotten = d.auth.forget("a");
  assert.equal(signal.aborted, true);
  release.resolve();
  await assert.rejects(refresh, { name: "AbortError" });
  await forgotten;
  assert.ok(!d.auth.status("a").registered);
});

test("首次换码失效时保留本轮 client_id 再授权，更换客户端不影响已绑定账号", async () => {
  const d = device();
  d.exchange = () => { throw { code: "invalid_grant" }; };
  await assert.rejects(d.auth.login("a"), /授权码/);
  assert.equal(d.auth.status("a").connected, false);
  delete d.exchange;
  await d.auth.login("a");
  assert.equal(d.opened[1].client_id, "oaiapp_local");
  assert.notEqual(d.opened[1].state, d.opened[0].state);
  assert.equal(await d.auth.token("a"), "access-2");
});
test("取消和插件关闭收回回调监听，授权结果不能写回，打开浏览器失败不泄露 URL", async () => {
  for (const mode of ["cancel", "shutdown"]) {
    const d = device(), ready = deferred(), cancel = new AbortController();
    d.open = params => ready.resolve(params);
    const pending = d.auth.login("p", cancel.signal);
    const params = await ready.promise;
    if (mode === "cancel") cancel.abort();
    else d.auth.shutdown();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(d.closed, 1);
    assert.equal(d.respond(params), false);
    assert.equal(d.grants.length, 0);
  }
  const d = device();
  d.open = () => { throw Error("secret://path?token=sensitive"); };
  await assert.rejects(d.auth.login("p"), e => !/secret|sensitive/.test(e.message));
  assert.equal(d.closed, 1);
});


test("区分浏览器与回调失败，浏览器失败时回收监听器且不泄漏授权 URL", async () => {
  const d = device();
  d.io.open = url => { throw Error("NS_ERROR_ILLEGAL_VALUE " + url); };
  await assert.rejects(d.auth.login("a"), e =>
    e.code === "PLAN_BROWSER" && /默认浏览器/.test(e.message) && !/https:|state=/.test(e.message));
  assert.equal(d.closed, 1);
  assert.equal(d.grants.length, 0);
  d.io.listen = async () => { throw Error("address unavailable"); };
  await assert.rejects(d.auth.login("a"), e => e.code === "PLAN_CALLBACK" && /127.0.0.1/.test(e.message));
  assert.equal(d.grants.length, 0);
});
