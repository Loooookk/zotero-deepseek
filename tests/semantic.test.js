const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const ctx = { DeepSeekAPI: { parseJSON: JSON.parse } };
runInNewContext(readFileSync(join(__dirname, "../content/semantic.js"), "utf8"), ctx);
const { batches, select, search } = ctx.DeepSeekSemantic;
const user = content => ({ role: "user", content });
const blocks = Array.from({ length: 280 }, (_, i) => ({
  id: "P" + (i + 1) + ".1",
  text: i === 199 ? "The onset of rainfall occurred at 4 h." : "x".repeat(420),
}));
const source = { blocks, key: "1-MOCKPDF1", stamp: 42, sourceID: 501, fulltext: "unfiltered" };

test("跨语言检索分批覆盖超过 8 万字符的全文，保留问题末尾、原文和邻段", async () => {
  const groups = batches(blocks);
  assert.ok(groups.length > 5);
  assert.deepEqual(Array.from(groups.flat()), blocks);
  assert.ok(blocks.slice(0, 199).reduce((n, b) => n + b.text.length, 0) > 80000);
  const progress = [];
  let requests = 0;
  const history = [user("已过期"), user("样本"), { role: "assistant", content: "旧回答" },
    user("降雨"), user("实验条件" + "字".repeat(6000) + "降雨开始的时间是多少？")];
  const result = await search(source, history, {
    onProgress: value => progress.push(value),
    task: { async chat({ user, jsonMode }) {
      requests++;
      assert.equal(jsonMode, true);
      assert.doesNotMatch(user, /已过期|旧回答/);
      assert.match(user, /当前问题：实验条件/);
      assert.match(user, /降雨开始的时间是多少/);
      const body = user.split("【候选段落】\n")[1];
      assert.ok(body.length <= 16000);
      return JSON.stringify({ hits: body.includes("rainfall") ? [
        { id: "P200.1", score: 96 }, { id: "P1.1", score: 100 }, { id: "P999.1", score: 95 },
      ] : [] });
    } },
  });
  assert.equal(requests, groups.length);
  assert.equal(progress.length, requests);
  assert.deepEqual(result.blocks.map(b => b.id), ["P199.1", "P200.1", "P201.1"]);
  assert.equal(result.key, source.key);
  assert.match(result.fulltext, /\[P200\.1\] The onset of rainfall/);
  assert.match(result.sourceLabel, /语义检索 · 3 页/);
  assert.doesNotMatch(result.fulltext, /unfiltered/);
});

test("按得分选择且不超过回答上下文，按原顺序排列", () => {
  const hits = new Map(blocks.map((b, i) => [b.id, i === blocks.length - 1 ? 100 : 50]));
  const selected = select(blocks, hits);
  assert.equal(selected.at(-1), blocks.at(-1));
  assert.ok(selected.length < blocks.length);
  assert.ok(selected.map(b => "[" + b.id + "] " + b.text).join("\n").length <= 24000);
});

test("无分页、错误 JSON 结构、伪造编号或无效分数均不进入回答", async () => {
  const small = { blocks: blocks.slice(0, 5) };
  const probe = value => ({ task: { chat: async () => JSON.stringify(value) } });
  await assert.rejects(search({ blocks: [] }, [], {}), /按页检索/);
  await assert.rejects(search(small, [user("问")], probe({})), /解析/);
  const hits = ["90", -1, 0, 102, null].map((score, i) => ({ id: small.blocks[i].id, score }));
  hits.push({ id: "P200.1", score: 94 });
  await assert.rejects(search(small, [user("问")], probe({ hits })), /未在可读取正文/);
});

test("停止后不再发送剩余的检索批次", async () => {
  let calls = 0;
  const controller = new AbortController();
  const task = { async chat({ signal }) {
    assert.equal(signal, controller.signal);
    calls++;
    controller.abort();
    return '{"hits":[]}';
  } };
  await assert.rejects(search(source, [user("问")], { task, signal: controller.signal }), /停止/);
  assert.equal(calls, 1);
});
