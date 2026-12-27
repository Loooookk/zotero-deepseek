const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const sandbox = {};
for (const file of ["api", "prompts", "deep"]) {
  runInNewContext(readFileSync(join(__dirname, "../content", file + ".js"), "utf8"), sandbox);
}
const { heading, plan, run } = sandbox.DeepSeekDeep;
const paper = (title, texts) => ({
  meta: { title, abstract: "Abstract should never replace the supplied evidence" },
  blocks: texts.map((text, i) => ({ id: "P" + (i + 1) + ".1", text })),
});

function mock(respond) {
  const calls = [], progress = [], deltas = [];
  const task = {
    lang: "zh",
    system: base => base + "\nCUSTOM_INSTRUCTION",
    async chat(request) {
      calls.push(request);
      const { user, onDelta } = request;
      const custom = respond?.(user, calls.length);
      if (custom !== undefined) return custom;
      const refs = input => (input.match(/\[(?:D\d+)?P\d+\.\d+\]/g) || []).join(" ");
      if (user.startsWith("ZDS_SECTION")) {
        const parts = user.split(/^### (S\d+)\n/gm);
        const sections = [];
        for (let i = 1; i < parts.length; i += 2) {
          sections.push({ id: parts[i], text: "节选 " + refs(parts[i + 1]) });
        }
        return JSON.stringify({ sections: sections.reverse() });
      }
      if (user.startsWith("ZDS_MERGE")) return JSON.stringify({ text: "归纳 " + refs(user) });
      const answer = JSON.stringify({ oneSentence: "综合 " + refs(user), keywords: ["核验"] });
      onDelta?.(answer);
      return answer;
    },
  };
  return {
    calls, progress, deltas, task,
    onProgress: line => progress.push(line),
    onDelta: delta => deltas.push(delta),
  };
}

test("章节识别覆盖中英文标题、带编号的自定义章节与提取后合并的段首", () => {
  for (const title of ["Abstract", "I. INTRODUCTION", "2.1 Field survey", "2.3. 数据收集",
    "第六章 降水量", "三、土壤分析", "实验结果与讨论", "Acknowledgments"]) {
    assert.equal(heading(title), title);
  }
  assert.equal(heading("Results and discussion The data show a peak."), "Results and discussion");
  assert.equal(heading("摘 要：记录时长为 10 h。"), "摘 要");
  assert.equal(heading("We measured the samples at several temperatures."), "");
  assert.equal(heading("Results indicate an unusual regional pattern."), "");
  assert.equal(heading("1.9 h using two different samples"), "");
  const refs = plan("summary", [paper("A", ["References", "1. A. Author", "2. B. Author", "Appendix A"])]);
  assert.equal(refs.sections.length, 2);
});

test("分节批处理保留原顺序、全量证据及最终 JSON 流，补充指令仅发给综合请求", async () => {
  const input = paper("A", ["Introduction", "Evidence A", "Methods", "Data B", "Conclusion", "Limits"]);
  const analysis = plan("summary", [input]);
  const context = mock();
  const { result, sections } = await run(analysis, context);
  assert.equal(analysis.requestCount, 2);
  assert.deepEqual(Array.from(sections, s => s.title), ["Introduction", "Methods", "Conclusion"]);
  assert.equal(sections[1].text, "节选 [P3.1] [P4.1]");
  assert.ok(input.blocks.every(b => result.oneSentence.includes("[" + b.id + "]")));
  assert.ok(context.calls.every(c => c.jsonMode && !c.user.includes(input.meta.abstract)));
  assert.match(context.calls.at(-1).system, /CUSTOM_INSTRUCTION/);
  assert.doesNotMatch(context.calls[0].system, /CUSTOM_INSTRUCTION/);
  assert.equal(context.calls[0].onDelta, undefined);
  assert.equal(JSON.parse(context.deltas[0]).oneSentence, result.oneSentence);
  assert.deepEqual(Array.from(result.innovations), []);
});

test("没有标题的超长文本也完整覆盖，至少两级归并，进度与预估调用次数完全一致", async () => {
  const input = paper("Long", Array.from({ length: 82 }, (_, i) => "body " + i + " " + "x".repeat(7600)));
  const analysis = plan("summary", [input]);
  const context = mock();
  const { result, sections } = await run(analysis, context);
  assert.equal(sections.length, 82);
  assert.equal(context.calls.length, analysis.requestCount);
  assert.ok(context.calls.some(c => c.user.startsWith("ZDS_MERGE") && c.user.includes("归纳")));
  assert.ok(context.calls.every(c => c.user.length < 16000));
  assert.ok(result.oneSentence.includes("[P82.1]"));
  for (let i = 0; i < analysis.requestCount; i++) {
    assert.ok(context.progress[i].startsWith((i + 1) + "/" + analysis.requestCount + " "));
  }
  const submitted = context.calls.filter(c => c.user.startsWith("ZDS_SECTION")).map(c => c.user).join("\n");
  assert.deepEqual(submitted.match(/body \d+ /g), input.blocks.map((_, i) => "body " + i + " "));
  const text = "𠮷".repeat(18000);
  const chunks = plan("summary", [paper("Unicode", [text])]).sections.flatMap(s => s.blocks);
  assert.ok(chunks.every(b => b.text.length < 12000 && !/[\uD800-\uDBFF]$/.test(b.text)));
  assert.equal(chunks.map(b => b.text).join(""), text);
});

test("全文对比按文献隔离证据，按原顺序归位并屏蔽跨篇和编造的段落引用", async () => {
  const a = paper("Alpha", ["source A [P4.1]"]);
  const b = paper("Beta", ["source B"]);
  const context = mock(user => {
    if (user.startsWith("ZDS_FINAL_COMPARE")) {
      assert.match(user, /\[D1P1.1\]/);
      assert.match(user, /\[D2P1.1\]/);
      return JSON.stringify({ overview: "比较 [D1P1.1] [D2P1.1] [P4.1]", rows: [
        { ref: 2, findings: "B [D2P1.1] [D1P1.1]" },
        { ref: "1", findings: "A [D1P1.1] [D1P2.9]" },
      ] });
    }
  });
  const { result, sections } = await run(plan("compare", [a, b]), context);
  assert.equal(a.blocks[0].id, "P1.1");
  assert.equal(sections[1].paperIndex, 1);
  assert.deepEqual(Array.from(result.rows, row => row.title), ["Alpha", "Beta"]);
  assert.equal(result.rows[0].findings, "A [D1P1.1] 〔未匹配原文〕");
  assert.equal(result.rows[1].findings, "B [D2P1.1] 〔未匹配原文〕");
  assert.equal(result.overview, "比较 [D1P1.1] [D2P1.1] 〔未匹配原文〕");
  assert.doesNotMatch(context.calls[0].user, /source B|\[P4\.1\]/);
  assert.doesNotMatch(context.calls[1].user, /source A/);
});

test("拒绝空正文、无效编号、缺节和损坏的输出，重试不复用失败状态", async () => {
  const input = paper("A", ["Methods", "Results"]);
  assert.throws(() => plan("compare", [input, paper("B", [])]), /第 2 篇/);
  assert.throws(() => plan("summary", [{ blocks: [input.blocks[0], input.blocks[0]] }]), /编号/);
  const analysis = plan("summary", [input]);
  for (const output of ["broken", "{}", '{"sections":[{"id":"S1","text":"x"}]}']) {
    const bad = mock(() => output);
    await assert.rejects(run(analysis, bad), /重试/);
    assert.equal(bad.calls.length, 1);
  }
  const badFinal = mock(user => user.startsWith("ZDS_FINAL") ? "{}" : undefined);
  await assert.rejects(run(analysis, badFinal), /全文总结/);
  const retry = await run(analysis, mock());
  assert.equal(retry.sections.length, 2);
  const compare = plan("compare", [input, input]);
  for (const rows of [[{ ref: 1 }], [{ ref: 1, findings: "A" }, { ref: 1, findings: "B" }]]) {
    const bad = mock(user => user.startsWith("ZDS_FINAL") ? JSON.stringify({ rows }) : undefined);
    await assert.rejects(run(compare, bad), /重试/);
  }
});

test("取消信号立即阻断后续章节与最终请求", async () => {
  const analysis = plan("summary", [paper("A", ["正文"])]);
  const controller = new AbortController();
  const context = mock(() => { controller.abort(); });
  context.signal = controller.signal;
  await assert.rejects(run(analysis, context), { name: "AbortError" });
  assert.equal(context.calls.length, 1);
  await assert.rejects(run(analysis, context), { name: "AbortError" });
  assert.equal(context.calls.length, 1);
});
