const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const env = {};
for (const file of ["api", "tracker-ai"]) {
  runInNewContext(readFileSync(join(__dirname, "../content", file + ".js"), "utf8"), env);
}
const AI = env.DSTrackerAI;
const profile = {
  queries: "PtBi2\nSuperconducting Fermi arcs",
  goal: "私人目标", progress: "私人数据 -0.93 meV", plan: "私人计划",
  notes: "PRIVATE", key: "PRIVATE", exclude: "PRIVATE", authors: "PRIVATE",
  materials: "PRIVATE", topics: "PRIVATE", methods: "PRIVATE", id: "PRIVATE",
};
const paper = {
  title: "Examining Fermi arcs", journal: "Demo", date: "2026-01-01",
  abstract: "A new experiment. The leading edge shifted by 1.1 meV.",
  url: "https://example.org/?secret=PRIVATE", sources: ["PRIVATE"], reasons: ["PRIVATE"], key: "PRIVATE",
};
const review = {
  category: "方法参考", reason: "同样考察了费米弧的前沿位移。",
  evidence: "The leading edge shifted by 1.1 meV.", impact: "应核对分辨率以及背景扣除方法。",
};
const task = response => ({ chat: async () => JSON.stringify({ ...review, ...response }) });

test("预览按白名单隔离个人研究信息，只有明确开启才附加三项进展字段", () => {
  for (const mode of [false, undefined, "false", 1, {}, true]) {
    const { user, system } = AI.preview(profile, paper, mode);
    const payload = JSON.parse(user);
    assert.doesNotMatch(user + system, /PRIVATE/);
    assert.equal(payload.queries, profile.queries);
    assert.equal(payload.paper.title, paper.title);
    assert.equal(payload.paper.abstract, paper.abstract);
    assert.deepEqual(Object.keys(payload.paper).sort(), ["abstract", "date", "journal", "title"]);
    for (const key of ["goal", "progress", "plan"]) {
      assert.equal(payload[key], mode === true ? profile[key] : undefined);
    }
  }
});

test("只发送预览时的题录和对话选项，忽略后续修改及额外字段，兼容围栏 JSON", async () => {
  const active = { ...profile };
  const preview = AI.preview(active, paper);
  active.queries = "修改后的词";
  const controller = new AbortController();
  const result = await AI.evaluate({
    chat: async request => {
      assert.equal(request.system, preview.system);
      assert.equal(request.user, preview.user);
      assert.equal(request.signal, controller.signal);
      assert.equal(request.jsonMode, true);
      assert.equal(request.temperature, 0);
      assert.equal(request.maxTokens, 1200);
      assert.equal(request.messages, undefined);
      assert.doesNotMatch(request.user, /修改后的词/);
      return "\x60\x60\x60json\n" + JSON.stringify({ ...review, other: "ignored" }) + "\n\x60\x60\x60";
    },
  }, { ...preview, messages: [{ role: "user", content: "PRIVATE" }] }, controller.signal);
  assert.deepEqual({ ...result }, review);
});

test("摘录必须在送审摘要中，不能取自计划、题名、摘要截断部分或捏造的数字", async () => {
  const preview = AI.preview(profile, { ...paper, abstract: paper.abstract + "x".repeat(6100) + "END OF ABSTRACT" }, true);
  for (const evidence of ["", "1.1", "The leading edge shifted by 11 meV.", profile.progress,
    paper.title, "END OF ABSTRACT", "术语重复并不能当作原文"]) {
    const result = await AI.evaluate(task({ evidence }), preview);
    assert.equal(result.category, "待核对");
    assert.equal(result.evidence, "");
    assert.notEqual(result.reason, review.reason);
  }
  const ok = await AI.evaluate(task({ evidence: "The   leading edge shifted by 1.1 meV." }), preview);
  assert.equal(ok.evidence, review.evidence);
});

test("模型声称已证明或推翻项目成果、伪造冲突或返回异常类别时降为待核对", async () => {
  const preview = AI.preview(profile, paper);
  for (const change of [{ reason: "已经证明你的假设。" }, { impact: "和用户结果明显矛盾。" },
    { category: "绝对冲突" }, { category: "待核对差异" }]) {
    const result = await AI.evaluate(task(change), preview);
    assert.equal(result.category, "待核对");
    assert.equal(result.evidence, review.evidence);
    assert.notEqual(result.reason, review.reason);
  }
  const potential = await AI.evaluate(task({ category: "待核对差异" }), AI.preview(profile, paper, true));
  assert.equal(potential.category, "待核对差异");
});

test("缺摘要、无问题或取消请求不调用模型；请求结束前已取消不采纳结果，异常 JSON 报错", async () => {
  const never = { chat: () => assert.fail("不得调用模型") };
  for (const preview of [AI.preview(profile, { title: "missing" }), AI.preview({}, paper)]) {
    assert.equal((await AI.evaluate(never, preview)).category, "待核对");
  }
  const preview = AI.preview(profile, paper);
  const signal = { aborted: true };
  await assert.rejects(AI.evaluate(never, preview, signal), { name: "AbortError" });
  signal.aborted = false;
  await assert.rejects(AI.evaluate({ chat: async () => {
    signal.aborted = true;
    return JSON.stringify(review);
  } }, preview, signal), { name: "AbortError" });
  for (const content of ["{", "{}", "not json", JSON.stringify({ ...review, category: [] })]) {
    await assert.rejects(AI.evaluate({ chat: () => content }, preview), /完整/);
  }
});
