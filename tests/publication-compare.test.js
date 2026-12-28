const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const env = {};
for (const file of ["api", "publication-compare"]) {
  runInNewContext(readFileSync(join(__dirname, "../content", file + ".js"), "utf8"), env);
}
const model = { id: "active", baseUrl: "https://example.org", model: "stub" };
const preprint = { title: "Fermi arcs", abstract: "We measure a gap of 0.2 meV.", notes: "PRIVATE" };
const article = { title: "Updated Fermi arcs", abstract: "We measure a gap of 0.3 meV.", url: "PRIVATE" };
const pdf = (id, page, text) => ({
  id, libraryID: 2, isPDFAttachment: () => true, attachmentModificationTime: 8, key: "PRIVATE-" + id,
  source: { blocks: [{ id: "P" + page + ".3", text, note: "PRIVATE" }], stamp: 8,
    meta: { tags: "PRIVATE" }, key: "PRIVATE-" + id, sourceLabel: "PRIVATE" },
});
const base = { model, preprint, article };
const both = () => ({ ...base, sourceAttachment: pdf(10, 1, preprint.abstract), targetAttachment: pdf(20, 4, article.abstract) });
const item = {
  change: "能隙从 0.2 meV 修订为 0.3 meV。",
  a: { id: "A.P1.3", quote: preprint.abstract },
  b: { id: "B.P4.3", quote: article.abstract },
};
const none = () => assert.fail("不得请求模型");
function client(reply = none) {
  return new env.DSPublicationCompare({
    api: { getPref: (_, fallback) => fallback, activeProfileID: () => model.id },
    task(mode, id) {
      assert.equal(mode, "library");
      assert.equal(id, model.id);
      return {
        profile: model,
        async chat(opts) {
          assert.equal(opts.temperature, 0);
          assert.equal(opts.jsonMode, true);
          assert.ok(opts.user.length < 32000);
          assert.doesNotMatch(opts.system + opts.user, /PRIVATE/);
          return JSON.stringify(await reply(JSON.parse(opts.user), opts));
        },
      };
    },
    sources: {
      keyOf: p => p.key,
      read(p, mode, timeout) {
        assert.equal(mode, "full");
        assert.equal(timeout, 20000);
        return p.source;
      },
    },
  });
}

test("两版按独立来源校验逐字摘录及数值，引文页码来自本地 PDF", async () => {
  const requests = [];
  const controller = new AbortController();
  const result = await client((data, opts) => {
    assert.equal(opts.signal, controller.signal);
    requests.push(data);
    return { items: [
      item,
      { ...item, change: "伪造数字 1.2 meV。" },
      { ...item, a: item.b, change: "错版" },
      { ...item, b: { id: "B.P2.1", quote: article.abstract }, change: "错页" },
      { ...item, b: { id: "B.P4.3", quote: "a gap of 0.4 meV." }, change: "错误数字" },
      { ...item, a: null, change: "期刊版首次提出，不应作为确定性结论" },
    ] };
  }).compare({ ...both(), signal: controller.signal });
  assert.equal(requests.length, 1);
  assert.match(result, /能隙从 0.2 meV 修订为 0.3 meV/);
  assert.match(result, /预印本 · PDF 第 1 页第 3 段/);
  assert.match(result, /期刊版 · PDF 第 4 页第 3 段/);
  assert.match(result, /已略去 4 项/);
  assert.match(result, /仅在期刊版节选中定位/);
  assert.doesNotMatch(result, /伪造|错版|错页|错误数字|首次提出/);
});

test("即使原句存在也不能改写数值的符号或物理单位", async () => {
  const result = await client(() => ({ items: [
    { ...item, change: "改为 0.3 eV" },
    { ...item, change: "改为 −0.3 meV" },
    { ...item, change: "改为 0.3meV" },
  ] })).compare(both());
  assert.doesNotMatch(result, /0\.3 eV|−0\.3 meV/);
  assert.match(result, /0\.3meV/);
  assert.match(result, /已略去 2 项/);
});

test("无 PDF 降级摘要，缺乏证据不请求；无可靠分页不伪造页码", async () => {
  const result = await client(({ A, B }) => {
    assert.equal(A.passages[0].id, "A.abstract");
    assert.equal(B.passages[0].id, "B.abstract");
    return { items: [{ ...item, a: { ...item.a, id: "A.abstract" }, b: { ...item.b, id: "B.abstract" } }] };
  }).compare(base);
  assert.match(result, /预印本 · 仅摘要/);
  assert.match(result, /期刊版 · 摘要/);
  const noData = await client().compare({ ...base, article: { title: "Hello" } });
  assert.match(noData, /未调用模型/);
  const p = both();
  p.targetAttachment.source = { blocks: [], fulltext: article.abstract };
  const unpaged = await client(() => ({
    items: [{ ...item, b: { ...item.b, id: "B.T1" } }],
  })).compare(p);
  assert.match(unpaged, /期刊版 · 正文，无可靠页码/);
  assert.doesNotMatch(unpaged, /期刊版 · PDF 第/);
});

test("长文在总预算内优先送出中间页变化的实验数值，无法核验时不推断相同", async () => {
  const p = both();
  for (const pdf of [p.sourceAttachment, p.targetAttachment]) {
    const blocks = Array.from({ length: 300 }, (_, i) => ({ id: "P" + (i + 1) + ".1", text: "Common background material. ".repeat(12) }));
    blocks[148] = { id: "P149.2", text: "Our experiment measures a superconducting gap of " + pdf.id + " meV." };
    pdf.source = { blocks };
  }
  const result = await client(({ A, B }) => {
    assert.equal(A.passages.find(x => x.id === "A.P149.2").text.includes("10 meV"), true);
    assert.equal(B.passages.find(x => x.id === "B.P149.2").text.includes("20 meV"), true);
    return { items: [] };
  }).compare(p);
  assert.match(result, /未得到可核验的差异/);
});

test("同一附件、跨库、模型变化、附件更新及取消均不得误发或采纳结果", async () => {
  let p = both();
  await assert.rejects(client().compare({ ...p, targetAttachment: p.sourceAttachment }), /两个不同版本/);
  p.targetAttachment.libraryID = 3;
  await assert.rejects(client().compare(p), /同一文库/);
  await assert.rejects(client().compare({ ...base, model: { ...model, baseUrl: "other" } }), /重新确认/);
  p = both();
  p.targetAttachment.attachmentModificationTime = 9;
  await assert.rejects(client().compare(p), /PDF 已变更/);
  const controller = new AbortController();
  const abort = { ...base, signal: controller.signal };
  await assert.rejects(client(() => { controller.abort(); return { items: [item] }; }).compare(abort), { name: "AbortError" });
  await assert.rejects(client().compare(abort), { name: "AbortError" });
  await assert.rejects(client(() => ({ invalid: true })).compare(base), /未收到有效/);
});

function suggestions() {
  const make = status => ({ status, text: "Original text", comment: "PRIVATE", key: "PRIVATE",
    choices: [{ match: "First candidate" }, { match: "Second candidate", position: "PRIVATE" }] });
  const rows = ["exact", "manual", "copied", "review", "review", "review"].map(make);
  return { model, rows, annotations: {
    select(row, i) { row.match = row.choices[i].match; },
    copy: () => assert.fail("不得直接复制批注"),
  } };
}

test("定位只发送待核对原文和候选。忽略越界、重复及失效候选，选中后仍需人工确认", async () => {
  const plan = suggestions();
  const count = await client(data => {
    assert.equal(data.length, 3);
    assert.equal(data[0].choices[1].text, "Second candidate");
    return { matches: [{ row: 0, choice: 1 }, { row: 1, choice: 9 }, { row: 2, choice: 0 }, { row: 2, choice: 1 }] };
  }).suggest(plan);
  assert.equal(count, 1);
  assert.equal(plan.rows[3].match, "Second candidate");
  assert.equal(plan.rows[3].ai, true);
  assert.equal(plan.rows[3].status, "review");
  assert.equal(plan.rows.filter(x => x.match).length, 1);
  assert.equal(await client(() => {
    plan.rows[4].choices[0].match = "changed";
    return { matches: [{ row: 0, choice: 0 }] };
  }).suggest(plan), 0);
  assert.equal(await client().suggest({ ...plan, rows: plan.rows.slice(0, 4) }), 0);
});

test("定位期间取消不修改候选，单次最多送出 12 处", async () => {
  const plan = suggestions();
  plan.rows = Array.from({ length: 100 }, () => suggestions().rows[3]);
  const controller = new AbortController();
  await assert.rejects(client(data => {
    assert.equal(data.length, 12);
    controller.abort();
    return { matches: [{ row: 0, choice: 0 }] };
  }).suggest({ ...plan, signal: controller.signal }), { name: "AbortError" });
  assert.equal(plan.rows.filter(r => r.ai).length, 0);
});

test("多页相同摘录无法靠文字区分，定位期间的手动选择也不覆盖", async () => {
  const plan = suggestions();
  for (const row of plan.rows) row.choices[1].match = row.choices[0].match;
  assert.equal(await client().suggest(plan), 0);
  const changed = suggestions();
  assert.equal(await client(() => {
    changed.rows[3].selected = 1;
    return { matches: [{ row: 0, choice: 0 }] };
  }).suggest(changed), 0);
});

test("接入插件的实际分页读取和提取流程，全程使用模拟 PDF 与模型", async () => {
  const calls = [];
  const sandbox = {
    setTimeout, clearTimeout,
    Zotero: {
      Items: { get: () => ({
        getField: () => "", getCreators: () => [],
        getTags: () => [{ tag: "PRIVATE" }],
      }) },
      PDFWorker: { getFullText: async id => {
        calls.push(id);
        return {
          totalPages: 2, extractedPages: 2,
          text: "Main findings\f" + (id === 10 ? preprint.abstract : article.abstract),
        };
      } },
    },
  };
  for (const file of ["extract", "sources"]) {
    runInNewContext(readFileSync(join(__dirname, "../content", file + ".js"), "utf8"), sandbox);
  }
  const p = both();
  for (const attachment of [p.sourceAttachment, p.targetAttachment]) {
    attachment.isAttachment = () => true;
    attachment.parentItemID = attachment.id - 1;
  }
  const ai = client(({ A, B }) => {
    assert.equal(A.passages.at(-1).text, preprint.abstract);
    assert.equal(B.passages.at(-1).text, article.abstract);
    return { items: [{ ...item, a: { ...item.a, id: "A.P2.1" }, b: { ...item.b, id: "B.P2.1" } }] };
  });
  ai.plugin.sources = sandbox.DeepSeekSources;
  const result = await ai.compare(p);
  assert.equal(result.match(/PDF 第 2 页第 1 段/g).length, 2);
  assert.deepEqual(calls, [10, 20]);
});
