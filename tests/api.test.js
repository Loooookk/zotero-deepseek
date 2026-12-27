const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const source = readFileSync(join(__dirname, "../content/api.js"), "utf8");
const usage = readFileSync(join(__dirname, "../content/usage.js"), "utf8");
const prefix = "extensions.zoterodeepseek.";
const jsonAnswer = JSON.stringify({ choices: [{ message: { content: "整段" } }] });
const delta = content => "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\r\n\r\n";

function fixture() {
  const prefs = new Map([[prefix + "apiKey", "legacy-secret"]]);
  const calls = [];
  // 用内存凭据表模拟 Gecko 的加解密边界，偏好中只可保存引用。
  const keys = new Map();
  const credentials = {
    encryptString(value) {
      const id = "opaque-" + keys.size;
      keys.set(id, value);
      return id;
    },
    decryptString: id => keys.get(id),
  };
  class MockXHR {
    status = 200;
    responseText = "";
    headers = {};
    open(method, url) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    }
    send(body) {
      this.body = JSON.parse(body);
      calls.push(this);
    }
    progress(text) {
      this.responseText += text;
      this.onprogress({ loaded: this.responseText.length });
    }
    end(text = "") {
      this.responseText += text;
      this.onload();
      this.onloadend();
    }
    abort() {
      this.aborted = true;
      this.onabort();
      this.onloadend();
    }
  }
  const sandbox = {
    URL, XMLHttpRequest: MockXHR,
    Zotero: { Prefs: { get: k => prefs.get(k), set: (k, v) => prefs.set(k, v), clear: k => prefs.delete(k) } },
    Services: { obs: { notifyObservers() {} } },
    Cc: { "@mozilla.org/security/sdr;1": { getService: () => credentials } }, Ci: {},
  };
  runInNewContext(usage + "\n" + source, sandbox);
  return { api: sandbox.DeepSeekAPI, calls, prefs, credentials };
}

test("SSE 在任意位置分块都能增量输出，忽略心跳并保留 Unicode", async () => {
  const { api, calls } = fixture();
  const stream = ": ping\n\n" + delta("文献") + delta("📚") + "data: [DONE]";
  for (let i = 0; i <= stream.length; i++) {
    const parts = [];
    const answer = api.chat({ onDelta: part => parts.push(part) });
    const xhr = calls.at(-1);
    xhr.progress(stream.slice(0, i));
    if (i === stream.length) assert.deepEqual(parts, ["文献", "📚"]);
    xhr.end(stream.slice(i));
    assert.equal(await answer, "文献📚");
    assert.deepEqual(parts, ["文献", "📚"]);
  }
});

test("流式请求兼容普通 JSON，拒绝损坏或中途断开的 SSE", async () => {
  const { api, calls } = fixture();
  const parts = [];
  const answer = api.chat({ onDelta: text => parts.push(text) });
  calls.at(-1).progress(jsonAnswer);
  calls.at(-1).end();
  assert.equal(await answer, "整段");
  assert.deepEqual(parts, ["整段"]);
  for (const [text, code] of [[delta("未完成"), "INCOMPLETE"], ["data: invalid\n\n", "STREAM"]]) {
    const pending = api.chat({ onDelta() {} });
    calls.at(-1).end(text);
    await assert.rejects(pending, { code });
  }
});

test("取消会终止请求，同一批数据不再继续输出，已取消信号不发请求", async () => {
  const { api, calls } = fixture();
  const controller = new AbortController();
  const parts = [];
  const answer = api.chat({
    signal: controller.signal,
    onDelta(text) {
      parts.push(text);
      controller.abort();
    },
  });
  calls[0].progress(delta("第一段") + delta("第二段"));
  await assert.rejects(answer, { name: "AbortError", code: "ABORTED" });
  assert.equal(calls[0].aborted, true);
  assert.deepEqual(parts, ["第一段"]);
  await assert.rejects(api.chat({ signal: controller.signal }), { code: "ABORTED" });
  assert.equal(calls.length, 1);
});

test("密钥迁移失败保留旧配置，成功后支持切换、清除和删除", async () => {
  const { api, prefs, credentials, calls } = fixture();
  const drafts = api.profilesForEditing();
  drafts.push({ ...drafts[0], id: "local", baseUrl: "http://localhost:11434/v1" });
  const encrypt = credentials.encryptString;
  credentials.encryptString = () => { throw Error("locked"); };
  assert.throws(() => api.saveProfiles(drafts, "local"), { code: "KEY_STORE" });
  assert.equal(prefs.get(prefix + "apiKey"), "legacy-secret");
  assert.equal(prefs.has(prefix + "profiles"), false);
  credentials.encryptString = encrypt;
  api.saveProfiles(drafts, "local");
  assert.equal(prefs.has(prefix + "apiKey"), false);
  assert.doesNotMatch(prefs.get(prefix + "profiles"), /legacy-secret/);
  const local = api.chat();
  assert.equal(calls.at(-1).headers.authorization, undefined);
  calls.at(-1).end(jsonAnswer);
  await local;
  api.setActiveProfile("default");
  const remote = api.chat();
  assert.equal(calls.at(-1).headers.authorization, "Bearer legacy-secret");
  assert.equal(calls.at(-1).body.model, "deepseek-flash");
  calls.at(-1).end(jsonAnswer);
  await remote;
  await assert.rejects(api.listModels("", "https://other.invalid"), { code: "NO_API_KEY" });
  drafts[0].clearKey = true;
  api.saveProfiles(drafts, "default");
  await assert.rejects(api.chat(), { code: "NO_API_KEY" });
  api.saveProfiles([drafts[1]], "local");
  await assert.rejects(api.chat({ profileID: "default" }), { code: "PROFILE" });
});

const providers = {
  claude: "https://api.anthropic.com/v1",
  openai: "https://api.openai.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
  custom: "https://api.anthropic.com.example.invalid/v1",
};
for (const [id, baseUrl] of Object.entries(providers)) {
  test(id + " 模型列表及聊天请求参数", async () => {
    const { api, calls } = fixture();
    const profile = { id, baseUrl, apiKey: "test-key", model: "test-model", maxTokens: 1024 };
    api.saveProfiles([profile], id);
    const models = api.listModels("", baseUrl + "/");
    const query = calls.at(-1);
    assert.equal(query.method, "GET");
    assert.equal(query.url, baseUrl + "/models");
    assert.equal(query.headers.authorization, "Bearer test-key");
    assert.equal(query.headers["anthropic-version"], id === "claude" ? "2026-10-21" : undefined);
    query.end(JSON.stringify({ data: [{ id: profile.model }] }));
    assert.equal((await models)[0].id, profile.model);
    for (const stream of [false, true]) {
      const answer = api.chat({ jsonMode: true, temperature: 0.3, onDelta: stream ? () => {} : null });
      const xhr = calls.at(-1);
      assert.equal(xhr.method, "POST");
      assert.equal(xhr.url, baseUrl + "/chat/completions");
      assert.equal(xhr.headers.authorization, "Bearer test-key");
      assert.equal(xhr.body.stream, stream);
      assert.equal(xhr.body.stream_options?.include_usage, stream && id === "openai" ? true : undefined);
      assert.equal(xhr.body.model, profile.model);
      assert.equal(xhr.body[id === "openai" ? "max_completion_tokens" : "max_tokens"], 1024);
      assert.equal(xhr.body.temperature, ["claude", "openai"].includes(id) ? undefined : 0.3);
      assert.equal(xhr.body.response_format?.type, id === "claude" ? undefined : "json_object");
      xhr.end(stream ? delta("增量") + "data: [DONE]" : jsonAnswer);
      assert.equal(await answer, stream ? "增量" : "整段");
    }
  });
}

test("SSE 末段空 choices 仍读取上报用量，只累计一次，计入缓存价格", async () => {
  const { api, prefs, calls } = fixture();
  const drafts = api.profilesForEditing();
  drafts[0].pricing = { input: "2", output: "6", cached: "0.5", currency: "CNY" };
  api.saveProfiles(drafts, "default");
  const entries = [];
  const answer = api.chat({ onDelta() {}, onUsage: r => entries.push(r), taskMode: "summary" });
  const xhr = calls.at(-1);
  assert.equal(xhr.body.stream_options.include_usage, true);
  xhr.progress(delta("reply") + 'data: {"choices":[{"finish_reason":"stop"}],"usage":null}\n\n');
  const tail = 'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"prompt_cache_hit_tokens":30}}\n\n';
  xhr.progress(tail.slice(0, 25));
  xhr.end(tail.slice(25) + "data: [DONE]\n\n");
  assert.equal(await answer, "reply");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].task, "summary");
  assert.equal(entries[0].estimated, false);
  assert.equal(entries[0].total, 120);
  assert.equal(entries[0].cost, 0.000275);
  const stats = JSON.parse(prefs.get(prefix + "usage"));
  assert.equal(stats.groups[0].requests, 1);
  assert.equal(stats.recent.length, 1);
});

test("普通 JSON 读取用量，省略用量时只估算，回调异常不会破坏回答", async () => {
  const { api, prefs, calls } = fixture();
  let usage;
  const result = api.chat({ onUsage: r => { usage = r; throw Error("UI closed"); } });
  calls.at(-1).end(JSON.stringify({
    ...JSON.parse(jsonAnswer),
    usage: { prompt_tokens: 120, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 51 } },
  }));
  assert.equal(await result, "整段");
  assert.equal(usage.cached, 51);
  assert.equal(usage.estimated, false);
  assert.equal(usage.cost, null);
  const fallback = api.chat({ onDelta() {}, user: "test prompt" });
  calls.at(-1).end(jsonAnswer);
  await fallback;
  const stats = JSON.parse(prefs.get(prefix + "usage"));
  assert.equal(stats.recent[0].estimated, true);
  assert.ok(stats.recent[0].input > 0 && stats.recent[0].output > 0);
  assert.equal(stats.groups.length, 2);
});

test("流中断仅统计可见部分，没有任何回答的失败请求不会凭空产生费用", async () => {
  const { api, prefs, calls } = fixture();
  const controller = new AbortController();
  const pending = api.chat({ onDelta() {}, signal: controller.signal });
  calls.at(-1).progress(delta("已收到内容"));
  controller.abort();
  await assert.rejects(pending, { code: "ABORTED" });
  const fail = api.chat();
  calls.at(-1).status = 403;
  calls.at(-1).end("{}");
  await assert.rejects(fail, { code: "AUTH" });
  const stats = JSON.parse(prefs.get(prefix + "usage"));
  assert.equal(stats.recent.length, 1);
  assert.equal(stats.recent[0].partial, true);
  assert.equal(stats.recent[0].estimated, true);
});

test("增强检索只向预览的服务地址提交，限定检索端点与字段", async () => {
  const { api, calls } = fixture();
  const opts = { profileID: "default", expectedBase: api.profileInfo("default").baseUrl,
    method: "rerank", model: "rank", query: "question", texts: ["text"] };
  await assert.rejects(api.retrieve({ ...opts, expectedBase: "https://other.invalid" }), { code: "PROFILE" });
  await assert.rejects(api.retrieve({ ...opts, method: "chat/completions" }), { code: "PROFILE" });
  assert.equal(calls.length, 0);
  const first = api.retrieve(opts);
  assert.equal(calls[0].url, opts.expectedBase + "/rerank");
  assert.deepEqual(calls[0].body, { model: "rank", query: "question", documents: ["text"], top_n: 1, return_documents: false });
  calls[0].end('{"results":[{"index":0,"score":1}]}');
  assert.equal((await first).results[0].score, 1);
  const second = api.retrieve({ ...opts, method: "embeddings" });
  assert.deepEqual(calls[1].body, { model: "rank", input: ["text"] });
  calls[1].end('{"data":[]}');
  await second;
});
