const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

function setup() {
  const env = {};
  for (const module of ["library", "research"]) {
    runInNewContext(readFileSync(join(__dirname, "../content", module + ".js"), "utf8"), env);
  }
  const library = Object.create(env.DeepSeekLibrary.prototype);
  const pdf = new Map();
  const sent = [];
  const plugin = {
    api: { profilesForEditing: () => [{ id: "mock", pricing: { input: 1.2, output: 3.3 } }], parseJSON: JSON.parse },
    task(mode) {
      return {
        id: "mock", profile: { maxTokens: 2048 }, lang: "zh", usage: () => ({ requests: sent.length }),
        chat: async opts => {
          sent.push({ mode, ...opts });
          if (opts.user.startsWith("ZDS_RESEARCH_SYNTHESIS")) return JSON.stringify({
            sections: [
              { index: 1, points: [{ value: "有观测", refs: ["D3S1"] }, { value: "外来来源", refs: ["D2S9"] }] },
              { index: 2, points: [{ value: "相互矛盾", refs: ["D3S1"] }, { value: "条件不同", refs: ["D3S1", "D9"] }] },
              { index: 3, points: [{ value: "未提取", refs: ["D3S2"] }] },
            ],
          });
          return JSON.stringify({ cells: [{ index: 1, value: "所选数据", refs: [opts.user.includes("[D3]") ? "D3S1" : "D9"] }] });
        },
      };
    },
    library,
  };
  library.requireItem = hit => hit;
  library.requireFile = (_, p) => pdf.get(p.sourceID);
  const files = [8, 11].map((id, i) => {
    pdf.set(id, { id, attachmentModificationTime: 22 });
    return { sourceID: id, stamp: 22, key: "1-" + id, name: "private" + id + ".pdf", id: "P1.1",
      text: (i ? "Supplementary data " : "First file data ") + "n = 5" };
  });
  const doc = { title: "Test", libraryID: 1, itemID: 1, key: "PAPER1", abstract: "Observations only.", passages: files };
  const hits = [library.numberHit(doc, 2), library.numberHit({
    ...doc, itemID: 2, title: "Other paper", key: "PAPER2", passages: [], abstract: "Only an abstract" }, 8)];
  const engine = new env.DeepSeekResearch(plugin);
  const input = { mode: "matrix", hits, question: "对比测试数据" };
  return { engine, input, library, pdf, sent, plugin };
}

test("预览无请求，保留非连续勾选编号、列名及模型报价", () => {
  const { engine, input, sent } = setup();
  const plan = engine.plan({ ...input, columns: "方法，观测；方法\n温度" });
  assert.deepEqual([...plan.fields], ["方法", "观测", "温度"]);
  assert.equal(plan.estimate.count, 3);
  assert.ok(plan.estimate.cost > 0);
  assert.equal(sent.length, 0);
  assert.match(plan.jobs[0].material, /\[D3S1\].*First file/);
  assert.match(plan.jobs[0].material, /\[D3S2\].*Supplementary/);
  assert.doesNotMatch(plan.jobs[0].user, /\[D9\]|private/);
  assert.doesNotMatch(plan.jobs[1].user, /\[D3|Supplementary/);
  assert.equal(plan.refs.get("D3S1").passage.sourceID, 8);
  assert.equal(plan.refs.get("D3S2").passage.sourceID, 11);
  assert.throws(() => engine.plan({ ...input, columns: " " }), /列名/);
  assert.throws(() => engine.plan({ ...input, hits: [...input.hits, input.hits[1]] }), /编号/);
  assert.throws(() => engine.plan({ ...input, hits: [] }), /勾选/);
  assert.throws(() => engine.plan({ ...input, mode: "verify", question: "论断。".repeat(13) }), /12/);
});

test("提取仅接受本篇提供的资料，综合不接受跨组、未提取及单篇矛盾编号", async () => {
  const { engine, input, sent } = setup();
  const plan = engine.plan(input);
  const { rows, sections, usage } = await engine.run(plan);
  assert.equal(sent.length, 3);
  assert.ok(sent.every(r => r.mode === "matrix" && r.jsonMode));
  assert.equal(usage.requests, 3);
  assert.equal(rows[0].cells[0].value, "所选数据");
  assert.equal(rows[0].cells[1].value, "模型漏填");
  assert.deepEqual(Array.from(sections.flatMap(s => s.points), p => p.value), ["有观测", "条件不同"]);
  assert.doesNotMatch(sent[2].user, /First file|Supplementary|private/);
  const wrong = JSON.stringify({ cells: [{ index: 1, value: "跨篇", refs: ["D9"] }] });
  assert.equal(engine.row(plan, plan.jobs[0], wrong).cells[0].value, "引用未通过核验");
  const markdown = engine.markdown(plan, rows, sections);
  assert.match(markdown, /文献 3 · 第 1 页 · private8.pdf/);
  assert.doesNotMatch(markdown, /相互矛盾|外来来源|未提取/);
});

test("引文核查要求同源逐字证据，摘要最多间接支持，错误引用不保留判定", () => {
  const { engine, input } = setup();
  const plan = engine.plan({ ...input, mode: "verify", question: "观测到信号。\n排除了其他解释。" });
  assert.equal(plan.fields.length, 2);
  assert.equal(plan.estimate.count, 2);
  const assess = (i, ref, quote, verdict = "直接支持") => {
    const raw = JSON.stringify({ cells: [{ index: 1, refs: [ref], value: "理由", quote, verdict }] });
    return engine.row(plan, plan.jobs[i], raw).cells[0].verdict;
  };
  assert.equal(assess(0, "D3S1", "First file data"), "直接支持");
  assert.equal(assess(0, "D3S2", "First file data"), "证据不足");
  assert.equal(assess(0, "D3S2", "Supplementary data", "冲突"), "冲突");
  assert.equal(assess(0, "D3S1", "invented"), "证据不足");
  assert.equal(assess(1, "D9", "Only an abstract"), "间接支持");
  assert.equal(assess(1, "D9", "Only an abstract", "冲突"), "证据不足");
  assert.equal(assess(1, "D3S1", "First file data"), "证据不足");
});

test("每次提交前核对范围和附件，已变更时及取消后不发后续请求", async () => {
  const { engine, input, pdf, sent, library } = setup();
  library.validate = async () => { throw new Error("范围变化"); };
  await assert.rejects(engine.run(engine.plan({ ...input, config: {}, scope: "collection" })), /范围变化/);
  const plan = engine.plan(input);
  pdf.get(11).attachmentModificationTime++;
  await assert.rejects(engine.run(plan), /附件已变更/);
  assert.equal(sent.length, 0);
  pdf.get(11).attachmentModificationTime--;
  const controller = new AbortController();
  await assert.rejects(engine.run(plan, { signal: controller.signal, onRow: () => controller.abort() }), { name: "AbortError" });
  assert.equal(sent.length, 1);
});

test("综述和 Markdown 保留来源，XLSX 用内联文本而非公式或外部关系", async () => {
  const { engine, input } = setup();
  input.hits[0].title = "示例 | <表>";
  const plan = engine.plan({ ...input, mode: "review" });
  const { rows, sections } = await engine.run(plan);
  rows[0].cells[0].value = "=SUM(1,2)</t></is><f>+1</f>&";
  const md = engine.markdown(plan, rows, sections);
  assert.match(md, /综述参考文献/);
  assert.ok(md.includes("示例 \\| \\<表\\>"));
  const files = engine.workbook(plan, rows, sections);
  const first = files["xl/worksheets/sheet1.xml"];
  assert.match(first, /t="inlineStr"/);
  assert.match(first, /=SUM\(1,2\)&lt;\/t&gt;/);
  assert.doesNotMatch(Object.values(files).join(""), /<f>|TargetMode="External"/);
  assert.match(files["xl/workbook.xml"], /研究综述/);
  assert.match(files["xl/worksheets/sheet3.xml"], /Supplementary data/);
});

test("没有可靠来源时跳过综合，避免凭空生成综述", async () => {
  const { engine, input, sent } = setup();
  input.hits[1].abstract = "";
  const plan = engine.plan({ ...input, hits: input.hits.slice(1), mode: "review" });
  const { rows, sections } = await engine.run(plan);
  assert.equal(sent.length, 1);
  assert.equal(rows[0].cells[0].value, "引用未通过核验");
  assert.equal(sections.length, 0);
});

test("矩阵区分本次未命中、漏填、格式错误和无效引用，导出保留原因", () => {
  const { engine, input } = setup();
  const plan = engine.plan(input);
  const row = engine.row(plan, plan.jobs[0], JSON.stringify({ cells: [
    { index: 1, found: false, refs: [] }, { index: 3, value: "未知", refs: "D3S2" },
    { index: 4, value: "错误来源", refs: ["D9"] },
    { index: 5, value: "未报告", refs: [] },
  ] }));
  assert.deepEqual(Array.from(row.cells, c => c.reason), ["absent", "omitted", "format", "citation", "absent"]);
  const text = engine.table(plan, [row])[1].join(" ");
  assert.match(text, /本次片段未找到 模型漏填 提取格式异常 引用未通过核验/);
  assert.ok(engine.row(plan, plan.jobs[0], "{").cells.every(c => c.reason === "format"));
});

test("单格补检只发送当篇证据及所选列，引用需逐字核对，更新后丢弃过时综合", async () => {
  const { engine, input, library, sent } = setup();
  const plan = engine.plan(input);
  const result = { plan, ...await engine.run(plan) };
  const original = result.rows[0].cells[0];
  library.validate = async (config, scope, selected) => {
    assert.equal(scope, "selection");
    assert.deepEqual(Array.from(config.selection, x => x.id), [8, 11]);
    assert.equal(selected.length, 1);
  };
  library.supplement = async ({ hit, query }) => {
    assert.match(query, /研究对象与条件/);
    return library.numberHit({ ...hit, passages: [...hit.passages,
      { ...hit.passages[0], id: "P4.1", text: "Methods at 2 h" }] }, hit.number - 1);
  };
  const prepared = await engine.prepareCell(plan, 0, 1);
  assert.equal(prepared.added, 1);
  assert.equal(sent.length, 3);
  assert.doesNotMatch(prepared.job.user, /D9|研究方法/);
  assert.match(prepared.job.user, /D3S3/);
  plan.task.chat = async () => JSON.stringify({ cells: [{ index: 1, value: "2 h", quote: "Methods at 2 h", refs: ["D3S3"] }] });
  const cell = await engine.extractCell(prepared);
  assert.equal(cell.quote, "Methods at 2 h");
  engine.replaceCell(result, prepared, cell);
  assert.equal(result.rows[0].cells[0], original);
  assert.equal(result.rows[0].cells[1], cell);
  assert.equal(result.sections.length, 0);
  assert.equal(result.state, "stale");
  assert.match(engine.markdown(plan, result.rows, []), /Methods at 2 h.*第 4 页/);
  plan.task.chat = async () => JSON.stringify({ cells: [{ index: 1, value: "4 h", quote: "Methods at 4 h", refs: ["D3S3"] }] });
  const rejected = await engine.extractCell(prepared);
  assert.equal(rejected.reason, "citation");
  assert.equal(engine.replaceCell(result, prepared, rejected), false);
  assert.equal(result.rows[0].cells[1], cell);
});

test("研究记录无服务地址、密钥和全文缓存，可离线恢复，续跑只请求待提取的文献和综合", async () => {
  const { engine, input, plugin, sent } = setup();
  const plan = engine.plan({ ...input, mode: "review" });
  plan.hits[0].blocks = ["secret"];
  plan.task.profile.baseUrl = "secret";
  plan.task.profile.apiKey = "secret";
  const result = await engine.run(plan);
  const archive = JSON.stringify(engine.snapshot({ plan, ...result, sections: [], rows: result.rows.slice(0, 1), state: "partial" }));
  assert.doesNotMatch(archive, /secret|ZDS_RESEARCH/);
  const task = plugin.task;
  plugin.task = () => { throw new Error("原模型配置已移除"); };
  const restored = engine.restore(JSON.parse(archive), 1);
  assert.throws(() => engine.restore(JSON.parse(archive), 2), /研究记录/);
  assert.equal(restored.rows[0].hit, restored.plan.hits[0]);
  assert.equal(sent.length, 3);
  plugin.task = task;
  const next = engine.plan({ ...restored.plan, profileID: "mock" });
  const resumed = await engine.run(next, { previous: restored.rows });
  assert.equal(resumed.rows.length, 2);
  assert.equal(sent.length, 5);
  assert.match(sent[3].user, /D9/);
  assert.match(sent[4].user, /SYNTHESIS/);
});

function largeTask(n, mode = "review") {
  const { engine, input, library, plugin } = setup();
  const calls = [];
  const hits = Array.from({ length: n }, (_, i) => library.numberHit({
    ...input.hits[0], key: "KEY" + i, itemID: i + 1, title: "paper " + i, passages: input.hits[0].passages.slice(0, 1),
  }, i));
  const task = plugin.task;
  plugin.task = mode => ({
    ...task(mode),
    usage: () => ({ requests: calls.length }),
    chat: async ({ user }) => {
      calls.push(user);
      const refs = Array.from(user.matchAll(/\[(D\d+S1)\]/g), match => match[1]);
      if (user.startsWith("ZDS_RESEARCH_SYNTHESIS")) {
        assert.ok(refs.length);
        // 故意加入另一批里真实存在、但本批未提供的证据。
        const other = refs.includes("D1S1") ? "D2S1" : "D1S1";
        const points = [{ value: "末篇", refs: [refs.at(-1)] }];
        if (!refs.includes(other)) points.push({ value: "跨批次借用", refs: [other] });
        return JSON.stringify({ sections: [{ index: 1, points }] });
      }
      assert.equal(refs.length, 1);
      return JSON.stringify({ cells: [{ index: 1, value: "experiment", refs }] });
    },
  });
  return { engine, calls, plan: engine.plan({ ...input, mode, hits }) };
}

test("大范围研究逐篇提取，逐层合并对最后一篇的引用，禁止借用外批编号", async () => {
  const { engine, calls, plan } = largeTask(137);
  assert.equal(plan.estimate.summaries, 7 + 2 + 1);
  assert.equal(plan.estimate.count, 147);
  assert.equal(calls.length, 0);
  const { rows, sections } = await engine.run(plan, { onProgress(i, n) {
    assert.equal(i, calls.length);
    assert.equal(n, 147);
  } });
  assert.equal(rows.length, 137);
  assert.equal(calls.length, 147);
  const ids = texts => texts.flatMap(s => Array.from(s.matchAll(/\[(D\d+S1)\]/g), m => m[1]));
  const all = Array.from({ length: 137 }, (_, i) => "D" + (i + 1) + "S1");
  assert.deepEqual(ids(calls.slice(0, 137)), all);
  assert.deepEqual(ids(calls.slice(137, 144)), all);
  assert.ok(calls.slice(137).every(s => s.length <= 25000));
  assert.ok(plan.summaries.every(parts => parts[0].points.length === 1));
  assert.equal(sections[0].title, "问题解答");
  assert.deepEqual([...sections[0].points[0].refs], ["D137S1"]);
  assert.equal(sections[0].points.length, 1);
  assert.match(engine.markdown(plan, rows, sections), /文献 137 · 第 1 页/);
});

test("中间批次断点逐项写入，重新打开只发送余下综合，补检清除旧综合", async () => {
  const { engine, calls, plan } = largeTask(55, "matrix");
  const report = { state: "partial", id: "fixture", updatedAt: 9, rows: [], sections: [], plan };
  const controller = new AbortController();
  const start = engine.snapshot(report);
  const append = field => {
    const part = engine.progress(report, field);
    const records = start.data[field] ??= [];
    assert.equal(part.index, records.length);
    assert.equal(part.updatedAt, 9);
    assert.ok(!JSON.stringify(part).includes("ZDS_RESEARCH"));
    records.push(part.value);
  };
  await assert.rejects(engine.run(plan, {
    signal: controller.signal,
    onRow(row) { report.rows.push(row); append("rows"); },
    onSummary(done, total) {
      assert.equal(total, 3);
      append("summaries");
      if (done === 2) controller.abort();
    },
  }), { name: "AbortError" });
  assert.equal(calls.length, 57);
  assert.equal(start.data.summaries.length, 2);
  assert.equal(JSON.stringify(start.data.summaries), JSON.stringify(engine.snapshot(report).data.summaries));
  const saved = engine.restore(JSON.parse(JSON.stringify(start)), 1);
  start.data.summaries[0][0].points[0].refs = ["D55S1"];
  assert.throws(() => engine.restore(start, 1), /格式/);
  const next = engine.plan({ ...saved.plan, completed: saved.rows.length });
  assert.equal(next.estimate.count - saved.rows.length, 2);
  assert.ok(next.estimate.cost < plan.estimate.cost);
  const result = await engine.run(next, { previous: saved.rows });
  assert.equal(calls.length, 59);
  assert.ok(calls.slice(57).every(s => s.startsWith("ZDS_RESEARCH_SYNTHESIS")));
  assert.match(calls[57], /D55S1/);
  assert.doesNotMatch(calls[57], /D1S1/);
  const completed = { ...result, plan: next, state: "complete" };
  assert.equal(engine.snapshot(completed).data.summaries, undefined);
  engine.replaceCell(completed, { target: { hits: [next.hits[0]] }, rowIndex: 0, column: 1 },
    { value: "改判", refs: ["D1S1"] });
  assert.equal(completed.state, "stale");
  assert.equal(next.summaries.length, 0);
  assert.equal(completed.sections.length, 0);
});

test("数千篇预览不调用模型，估算包含每层汇总；批内为长值后的各篇留足空间", () => {
  const { engine, calls, plan } = largeTask(4569);
  assert.equal(calls.length, 0);
  assert.equal(plan.estimate.count, 4569 + 229 + 39 + 7 + 2 + 1);
  const rows = plan.hits.slice(-20).map(hit => ({ hit, cells: plan.fields.map(() => ({
    value: "long value ".repeat(5000), refs: [hit.passages[0].marker],
  })) }));
  const job = engine.synthesis(plan, rows);
  assert.ok(job.user.length < 25000);
  assert.equal(job.available.size, 20);
  assert.ok(job.available.has("D4569S1"));
  assert.match(job.user, /D4569S1/);
  const verify = engine.plan({ ...plan, mode: "verify" });
  assert.equal(verify.estimate.count, 4569);
  assert.equal(verify.estimate.summaries, 0);
});
