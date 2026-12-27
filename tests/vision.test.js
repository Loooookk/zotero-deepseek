const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

function setup() {
  const items = [1, 2].map(id => ({
    id, key: "1-PDF" + id, isPDFAttachment: () => true, attachmentModificationTime: id,
  }));
  const calls = [];
  const ctx = { Zotero: { Items: { get: id => items.find(item => item.id === id) } } };
  for (const script of ["usage", "vision"]) {
    runInNewContext(readFileSync(join(__dirname, "../content", script + ".js"), "utf8"), ctx);
  }
  const plugin = {
    sources: { keyOf: item => item.key },
    task: (mode, profileID) => ({
      modelLabel: "demo", usage: () => ({ total: 321 }), lang: "zh",
      chat: async ({ messages }) => {
        calls.push({ mode, profileID, messages });
        return "观察 A [I1]、B [I2]、说明 [I1T1]。无效标记 [I2T2] [I3]";
      },
    }),
  };
  const clips = items.map((item, i) => ({
    key: item.key, title: "PRIVATE TITLE " + i, stamp: item.attachmentModificationTime, sourceID: item.id,
    image: "data:image/jpeg;base64,abcd", page: 3 + i, label: "Figure " + (i + 1), excerpts: [
      { id: "P5.1", page: 5, text: "evidence", include: !i, caption: true },
      { id: "P6.1", page: 6, text: "PRIVATE", include: false },
    ],
  }));
  return {
    vision: new ctx.DeepSeekVision(plugin), usage: ctx.DeepSeekUsage, calls, items, clips,
    options: { clips, question: "比较两张图", profileID: "demo-model", signal: { aborted: false } },
  };
}

test("图表框选支持反向拖动、边界裁剪，拒绝过小选区和非数坐标", () => {
  const { vision } = setup();
  assert.deepEqual({ ...vision.rect({ x: 130, y: 100 }, { x: -3, y: 3.5 }, 100, 100) },
    { x: 0, y: 3, w: 100, h: 97 });
  assert.equal(vision.rect({ x: 130, y: 100 }, { x: 92, y: 100 }, 100, 100), null);
  assert.equal(vision.rect({ x: NaN, y: 100 }, { x: 5, y: 7 }, 100, 100), null);
});

test("区分图号、补充图、罗马数字表号和正文提及，保留文字层页码", () => {
  const { vision } = setup();
  const blocks = [
    { id: "P1.1", text: "The results are summarized in Fig. 1(a)." },
    { id: "P2.1", text: "0 1 km Fig. 1. Walking distance." },
    { id: "P2.2", text: "Supplementary Figure 2: Scaling." },
    { id: "P2.3", text: "Table II. Parameters." },
    { id: "P2.4", text: "图3：观测图。详见图3。" },
    { id: "P2.5", text: "The table is for illustration only." },
    { id: "P3.1", text: "FIG. 11. Results." },
    { id: "P3.2", text: "Figure S2 shows the control." },
    { id: "P4.2", text: "如图 3 所示。" },
    { id: "no-page", text: "Figure 1. Bad text" },
  ];
  const found = vision.figures(blocks, 2);
  assert.deepEqual(Array.from(found, f => f.label), ["Figure 1", "Figure S2", "Table II", "Figure 3"]);
  assert.deepEqual(Array.from(found[0].excerpts, e => e.page), [2, 1]);
  assert.equal(found[0].excerpts[0].text, "Fig. 1. Walking distance.");
  assert.equal(found[1].excerpts[1].id, "P3.2");
  assert.deepEqual(Array.from(found[3].excerpts, e => e.id), ["P2.4", "P4.2"]);
  assert.equal(vision.figures([], 2).length, 0);
});

test("图表请求只发送明确选中的图文，不上传标题、附件标识或未勾选原文", async () => {
  const { vision, options, calls } = setup();
  const result = await vision.ask(options);
  assert.equal(calls.length, 1);
  const { messages, profileID, mode } = calls[0];
  assert.equal(mode, "vision");
  assert.equal(profileID, options.profileID);
  assert.doesNotMatch(JSON.stringify(messages), /PRIVATE|1-PDF|I2T1/);
  assert.match(messages[1].content[0].text, /I1T1.*第 5 页/);
  assert.equal(messages[1].content.filter(part => part.type === "image_url").length, 2);
  assert.equal(result.refs.get("I2").sourceID, 2);
  assert.equal(result.refs.get("I1T1").page, 5);
  assert.equal(result.usage.total, 321);
  assert.equal((vision.format(result).match(/未匹配选区/g) || []).length, 2);
});

test("已停止、已删除或已变更的源附件均不得发起请求", async () => {
  const { vision, options, calls, items } = setup();
  await assert.rejects(vision.ask({ ...options, signal: { aborted: true } }), /停止/);
  items[1].deleted = true;
  await assert.rejects(vision.ask(options), /重新打开/);
  items[1].deleted = false;
  items[0].attachmentModificationTime++;
  await assert.rejects(vision.ask(options), /重新打开/);
  assert.equal(calls.length, 0);
});

test("不接受 URL、缺失选区、过量图像或空问题", () => {
  const { vision, clips } = setup();
  assert.throws(() => vision.request([], "test"), /框选/);
  assert.throws(() => vision.request(clips, " "), /框选/);
  assert.throws(() => vision.request(Array(5).fill(clips[0]), "test"), /框选/);
  clips[0].image = "https://example.invalid";
  assert.throws(() => vision.request(clips, "test"), /图像无效/);
});

test("视觉请求无用量数据时只估算文本，接口实报优先", () => {
  const { usage } = setup();
  const params = { profile: {}, taskMode: "vision", answer: "ok",
    payload: { messages: [{ content: [{ type: "text", text: "1234" },
      { type: "image_url", image_url: { url: "x".repeat(9999) } }] }] } };
  assert.equal(usage.measure(params).input, 5);
  assert.equal(usage.measure({ ...params, usage: { prompt_tokens: 800, completion_tokens: 1 } }).input, 800);
});

test("图表记录只保留已提交文字及选区位置，恢复时保留原图注编号并验证坐标和文库", () => {
  const { vision, clips, options } = setup();
  for (const clip of clips) clip.area = { x: 23, y: 61, w: 55, h: 64, width: 192, height: 238 };
  clips[0].excerpts.reverse();
  const saved = vision.snapshot(clips, options.question, { answer: "结果 [I1T2]", modelLabel: "测试" });
  const serialized = JSON.stringify(saved);
  assert.doesNotMatch(serialized, /base64|PRIVATE"|data:image/);
  const record = { libraryID: 1, ...JSON.parse(serialized) };
  const restored = vision.restore(record);
  assert.deepEqual([...restored.refs.keys()], ["I1", "I1T2", "I2"]);
  assert.equal(restored.refs.get("I1T2").text, "evidence");
  assert.equal(restored.refs.get("I1T2").page, 5);
  assert.throws(() => vision.restore({ ...record, libraryID: 2 }), /不完整/);
  record.data.selections[0].area.x = 161;
  assert.throws(() => vision.restore(record), /不完整/);
});
