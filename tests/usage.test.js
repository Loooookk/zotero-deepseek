const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

function fixture() {
  const prefs = new Map();
  const sandbox = {
    Zotero: { Prefs: { get: k => prefs.get(k), set: (k, v) => prefs.set(k, v), clear: k => prefs.delete(k) } },
    Services: { obs: { notifyObservers() {} } },
  };
  runInNewContext(readFileSync(join(__dirname, "../content/usage.js"), "utf8"), sandbox);
  const usage = sandbox.DeepSeekUsage;
  const measure = (stats, price, id = "p1") => usage.measure({
    profile: { id, name: "示例", pricing: usage.pricing(price), encryptedKey: "sensitive-key" },
    payload: { messages: [{ content: "sensitive-question" }], model: "example" },
    answer: "sensitive-output", usage: stats, taskMode: "qa",
  });
  return { usage, prefs, measure };
}

test("未设价格和显式零价区分，缓存未单独定价时沿用输入价", () => {
  const { usage, measure } = fixture();
  const stats = { prompt_tokens: 1000, completion_tokens: 20, prompt_cache_hit_tokens: 500 };
  assert.match(usage.label(measure(stats, { input: 0 })), /未设单价/);
  assert.equal(measure(stats, { input: 0, output: 0 }).cost, 0);
  assert.equal(measure(stats, { input: 1, output: 10 }).cost, 0.0012);
  assert.equal(measure(stats, { input: 1, output: 10, cached: 0 }).cost, 0.0007);
  assert.throws(() => usage.pricing({ input: -1 }));
  assert.throws(() => usage.pricing({ output: "NaN" }));
  assert.equal(usage.combine([]), null);
  assert.equal(usage.label(null), "");
});

test("分配置、分币种与分来源统计。更新单价不追改历史金额", () => {
  const { usage, measure } = fixture();
  const stats = { input_tokens: 200, output_tokens: 100 };
  const usd = { input: 2, output: 3, currency: "USD" };
  const entries = [
    measure(stats, { input: 1, output: 2 }), measure(stats, { input: 5, output: 8 }),
    measure(stats, usd), measure(null, usd), measure(stats, {}, "p2"),
  ];
  for (const entry of entries) usage.record(entry);
  const data = usage.read();
  const total = usage.combine(data.groups);
  assert.equal(data.groups.length, 4);
  assert.equal(total.requests, 5);
  assert.equal(total.estimates, 1);
  assert.equal(total.unpriced, 1);
  assert.equal(total.costs.CNY, 0.0004 + 0.0018);
  assert.equal(total.costs.USD, entries[2].cost + entries[3].cost);
  assert.match(usage.label(total), /含估算/);
  assert.match(usage.detail(total), /接口上报 4 次/);
  assert.deepEqual({ ...usage.combine(entries) }, { ...total });
});

test("明细滚动而累计保留，避免写入原文、回答和密钥。重置只清空统计", () => {
  const { usage, prefs, measure } = fixture();
  for (let i = 0; i < usage.limit + 8; i++) usage.record(measure(null));
  assert.equal(usage.read().recent.length, usage.limit);
  assert.equal(usage.read().groups[0].requests, usage.limit + 8);
  assert.doesNotMatch(prefs.get("extensions.zoterodeepseek.usage"), /sensitive/);
  prefs.set("other", true);
  usage.reset();
  assert.equal(prefs.get("other"), true);
  assert.equal(usage.read().groups.length, 0);
  assert.equal(usage.read().recent.length, 0);
});

test("逐篇累加用量与一次合并一致，之前已保存的统计保持不变", () => {
  const { usage, measure } = fixture();
  const records = Array.from({ length: 147 }, (_, i) => measure(
    i % 5 ? { prompt_tokens: 150, completion_tokens: 20 } : null,
    i % 7 ? { input: 1, output: 2, currency: i % 2 ? "USD" : "CNY" } : {}
  ));
  let total, checkpoint;
  for (const r of records) {
    total = usage.combine(total ? [total, r] : [r]);
    if (total.requests === 25) checkpoint = total;
  }
  assert.deepEqual(total, usage.combine(records));
  assert.deepEqual(checkpoint, usage.combine(records.slice(0, 25)));
});
