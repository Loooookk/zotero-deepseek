const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const { createHash } = require("node:crypto");

const source = readFileSync(join(__dirname, "../content/chats.js"), "utf8");
const context = readFileSync(join(__dirname, "../content/answer-context.js"), "utf8");

function fixture() {
  const files = new Map();
  const items = [1, 2, 3].map(id => ({
    id, libraryID: 1, key: "key" + id,
    isRegularItem: () => id === 1,
    isPDFAttachment: () => id !== 1,
    getField: () => "Article",
    getAttachments: () => [2, 3],
    attachmentFilename: id + ".pdf",
  }));
  const plugin = {
    api: { activeProfileID: () => "model", profileInfo: () => ({
      label: "示例模型", model: "model", baseUrl: "https://model.invalid/v1",
    }) },
    extract: { paperItem: () => items[0] },
    runQa: async () => ({ answer: "回答" }),
  };
  const sandbox = {
    setTimeout, clearTimeout, URL, PathUtils: { join },
    Services: { prompt: { BUTTON_TITLE_IS_STRING: 127, BUTTON_POS_0: 1, BUTTON_POS_1: 256,
      BUTTON_POS_2: 65536, BUTTON_POS_1_DEFAULT: 16777216, confirmEx: () => { throw Error("意外确认"); } } },
    IOUtils: {
      exists: async path => files.has(path),
      readJSON: async path => JSON.parse(files.get(path)),
      writeJSON: async (path, data) => files.set(path, JSON.stringify(data)),
      remove: async path => files.delete(path),
      makeDirectory: async () => {},
    },
    Zotero: {
      DataDirectory: { dir: "test" },
      Items: { get: id => items[id - 1] },
      getMainWindow: () => ({ AbortController, TextEncoder, Ci: {}, Cc: {
        "@mozilla.org/security/hash;1": { createInstance: () => ({
          init() { this.hash = createHash("sha256"); },
          update(buffer) { this.hash.update(buffer); },
          finish() { return this.hash.digest("latin1"); },
        }) },
      } }),
      logError() {},
    },
  };
  runInNewContext(context, sandbox);
  runInNewContext(source, sandbox);
  const create = () => new sandbox.DeepSeekChats(plugin);
  const chats = create();
  const session = chats.get(2);
  session.subscribe(() => {});
  return { files, plugin, create, chats, session, items, sandbox };
}

test("模型来源与时间随对话和收藏恢复，同服务更名不打断追问，密钥和接口地址不入库", async () => {
  const { files, plugin, session, create, sandbox } = fixture();
  const started = Date.now();
  await session.send("旧问题");
  await session.favorite(1, "收藏");
  const restored = create().get(2);
  await restored.ready;
  const reply = restored.messages[1];
  assert.ok(reply.generatedAt >= started);
  assert.match(reply.modelKey, /^[a-f0-9]{64}$/);
  assert.equal(restored.favorites[0].answer.generatedAt, reply.generatedAt);
  assert.doesNotMatch(files.get(session.path), /model\.invalid/);
  plugin.api.profileInfo = () => ({ label: "另一设备配置", model: "model", baseUrl: "https://MODEL.invalid:443/v1/" });
  await restored.send("再问");
  assert.equal(restored.messages[3].modelKey, reply.modelKey);
  assert.match(sandbox.DSAnswerContext.time(reply.generatedAt), /^\d{4}-\d\d-\d\d \d\d:\d\d$/);
  assert.equal(sandbox.DSAnswerContext.time(undefined), "时间未记录");
});

test("同名配置的服务已变，关闭提示不清草稿，空白分支及重启续问均不泄漏历史", async () => {
  const { session, plugin, sandbox, create } = fixture();
  const seen = [];
  await session.send("私人问题");
  plugin.api.profileInfo = () => ({ label: "示例模型", model: "model", baseUrl: "https://new.invalid/v1" });
  plugin.runQa = async args => {
    seen.push(Array.from(args.history, m => m.content));
    return { answer: "新回答" };
  };
  let accept = 0;
  let choice = 1;
  sandbox.Services.prompt.confirmEx = (_, title, message, flags, ...buttons) => {
    assert.match(message, /new.invalid/);
    assert.doesNotMatch(message, /私人问题/);
    assert.match(title, /跨模型/);
    assert.ok(flags & 16777216);
    assert.deepEqual(buttons.slice(0, 3), ["带历史继续", "取消", "不带历史"]);
    return choice;
  };
  await session.send("新问题", true, null, { accept() { accept++; } });
  assert.equal(accept, 0);
  assert.equal(seen.length, 0);
  assert.equal(session.messages.length, 2);
  choice = 2;
  await session.send("新问题", true, null, { accept() { accept++; } });
  assert.equal(accept, 1);
  assert.equal(session.threads[0].messages.length, 2);
  assert.equal(session.threads.length, 2);
  await session.writing;
  const restored = create().get(2);
  await restored.send("续问");
  assert.deepEqual(seen, [["新问题"], ["新问题", "新回答", "续问"]]);
});

test("旧版无来源信息时询问，切换订阅重试不覆盖旧答案，确认过程中配置变化则中止", async () => {
  const { session, sandbox, plugin } = fixture();
  await session.ready;
  session.messages = [{ role: "user", content: "旧问题" }, { role: "assistant", content: "旧回答" }];
  const sent = [];
  plugin.runQa = async args => {
    sent.push(Array.from(args.history, m => m.content));
    return { answer: "答复" };
  };
  sandbox.Services.prompt.confirmEx = (_, title, msg) => { assert.match(msg, /旧回答没有记录/); return 0; };
  await session.send("继续");
  const profile = plugin.api.profileInfo();
  plugin.api.profileInfo = () => ({ ...profile, provider: "chatgpt" });
  sandbox.Services.prompt.confirmEx = (_, title, msg) => { assert.match(msg, /ChatGPT 套餐/); return 0; };
  await session.retry();
  assert.equal(session.threads.length, 2);
  assert.equal(session.threads[0].messages[3].content, "答复");
  assert.deepEqual(sent, [["旧问题", "旧回答", "继续"], ["旧问题", "旧回答", "继续"]]);
  profile.model = "new";
  sandbox.Services.prompt.confirmEx = () => { profile.model = "changed"; return 0; };
  await assert.rejects(session.send("撤回"), /模型设置已变更/);
  assert.equal(sent.length, 2);
  sandbox.Services.prompt.confirmEx = () => 2;
  await session.retry();
  assert.deepEqual(sent[2], ["继续"]);
  assert.equal(session.threads.length, 3);
});

test("文库跨模型追问和重试在检索前确认，拒绝不改草稿，另开后连续提问不复用旧来源", async () => {
  // 加载窗口的实际请求控制器，DOM、历史存储与模型调用都使用内存替身。
  const { sandbox, plugin } = fixture();
  const windowCode = readFileSync(join(__dirname, "../content/windows/library.js"), "utf8");
  const controller = windowCode.slice(windowCode.indexOf("  async function run(kind,"), windowCode.indexOf("  function confirm(kind)"));
  const old = { question: "机密问题", response: { answer: "机密回答", modelLabel: "旧服务",
    result: { searchQuery: "机密检索", hits: ["机密来源"] } } };
  const original = { id: "source", turns: [old], locks: new Map([[1, "机密来源"]]), preview: old.response };
  const field = { append() {}, removeAttribute() {}, lastElementChild: { remove() {} } };
  const input = { value: "现在的问题", focus() {} };
  const requests = [], warnings = [], noop = () => {};
  let choice = 1;
  sandbox.Services.prompt.confirmEx = (_, title, msg) => {
    assert.match(msg, /重新检索文献/);
    return choice;
  };
  Object.assign(sandbox, {
    window: {}, session: original, current: null, confirming: false, busy: false, destroyed: false,
    plugin, config: { libraryID: 1 }, scope: "library", model: { value: "model" }, input, AbortController,
    toggleHistory: noop, limit: () => 12, researchMode: () => false, projectQA: () => false,
    lib: { answerContext: sandbox.DSAnswerContext, history: { copy: v => JSON.parse(JSON.stringify(v)) },
      async ask(opts) {
        requests.push(opts);
        return { answer: "回复", result: { hits: [] }, modelKey: opts.modelKey };
      } },
    $: () => field, filters: () => ({}), controls: noop, notice: (msg, error) => { if (error) warnings.push(msg); },
    blank: () => ({ turns: [] }), display: next => { sandbox.session = { ...next, locks: new Map() }; },
    selection: () => sandbox.session.preview?.result || null, newTurn: () => ({ row: { replaceWith() {}, remove() {} } }),
    bottom: noop, setInput: text => { input.value = text; }, sources: noop, renderTurn: noop, continued: noop,
    saveSession: async () => { sandbox.session.id ||= "new"; }, narrow: { matches: false },
  });
  runInNewContext(controller, sandbox);
  await sandbox.run("ask");
  assert.equal(requests.length, 0);
  assert.equal(input.value, "现在的问题");
  choice = 2;
  await sandbox.run("ask");
  assert.equal(requests[0].history.length, 0);
  assert.equal(requests[0].locked.length, 0);
  assert.equal(requests[0].selected, null);
  assert.notEqual(sandbox.session, original);
  input.value = "进一步";
  await sandbox.run("ask");
  assert.equal(requests[1].history.length, 2);
  assert.doesNotMatch(JSON.stringify(requests[1]), /机密/);
  sandbox.session = original;
  choice = 0;
  input.value = "带上历史";
  await sandbox.run("ask");
  assert.equal(requests[2].history[0].content, old.question);
  plugin.api.profileInfo = () => ({ baseUrl: "https://new.invalid/v1", model: "other", label: "新服务" });
  await sandbox.run("ask", true);
  assert.equal(requests[3].question, "带上历史");
  assert.notEqual(sandbox.session, original);
  assert.equal(original.turns.length, 2);
  assert.deepEqual(warnings, []);
});

test("父条目复用首份 PDF 会话，其他附件独立，重启后可读取与清空", async () => {
  const { files, chats, create, session } = fixture();
  assert.equal(chats.get(1), session);
  assert.notEqual(chats.get(3), session);
  assert.match(session.state().title, /2\.pdf/);
  await session.send("问题");
  await chats.shutdown();
  const restored = create().get(2);
  await restored.ready;
  assert.deepEqual(Array.from(restored.messages, m => m.content), ["问题", "回答"]);
  await restored.clear();
  assert.equal(files.size, 0);
});

test("停止时保存部分回答，下一轮请求跳过未完成的问题和回答", async () => {
  const { plugin, session } = fixture();
  await session.send("已完成");
  let aborted;
  plugin.runQa = async ({ signal, onDelta }) => {
    onDelta("部分");
    session.stop();
    aborted = signal.aborted;
    onDelta("迟到的数据");
    return { answer: "迟到的回答" };
  };
  await session.send("中断");
  assert.equal(aborted, true);
  assert.equal(session.messages.at(-1).content, "部分");
  assert.equal(session.messages.at(-1).partial, true);
  let sent;
  plugin.runQa = async ({ history }) => {
    sent = Array.from(history, m => m.content);
    return { answer: "新回答" };
  };
  await session.send("新问题");
  assert.deepEqual(sent, ["已完成", "回答", "新问题"]);
});

test("重试失败保留原回答，成功后只替换最后一条回答", async () => {
  const { plugin, session, files } = fixture();
  await session.send("问题");
  plugin.runQa = async () => { throw Error("断开"); };
  await session.retry();
  await session.writing;
  assert.equal(session.state().error, "断开");
  assert.equal(JSON.parse(files.get(session.path)).messages.at(-1).content, "回答");
  plugin.runQa = async () => ({ answer: "新回答" });
  await session.retry();
  assert.deepEqual(Array.from(session.messages, m => m.content), ["问题", "新回答"]);
  await session.clear();
  assert.equal(files.size, 0);
});

test("无效历史文件保留原样，避免发送或清空时覆盖用户数据", async () => {
  const { create, files, session } = fixture();
  const damaged = '{"version":1,';
  files.set(session.path, damaged);
  const restored = create().get(2);
  await restored.ready;
  assert.equal(restored.state().loadFailed, true);
  await restored.send("问题");
  await restored.clear();
  assert.equal(files.get(session.path), damaged);
});

async function legacyFixture() {
  const ctx = fixture(), { plugin, session, items } = ctx;
  const env = {};
  runInNewContext(readFileSync(join(__dirname, "../content/citations.js"), "utf8"), env);
  await session.ready;
  items[1].attachmentModificationTime = 72;
  const blocks = ["P1.1", "P19.2", "P19.3", "P20.1", "P20.2"].map(id => ({ id, text: "完整段落 " + id }));
  const source = { sourceID: 2, key: "1-key2", stamp: 72, sourceLabel: "PDF 22 页 · 可提取正文", blocks };
  plugin.sources = { keyOf: () => source.key, read: async () => source };
  plugin.citations = env.DeepSeekCitations;
  const reply = { role: "assistant", content: "依据 [P1.1]、[P19.2–3][P20.1, P20.2, P20.9]，其他 [P18.1]。",
    sourceLabel: source.sourceLabel, citations: plugin.citations.collect("[P1.1]", source) };
  session.messages = [{ role: "user", content: "实验条件" }, reply];
  await session.persist();
  return { ...ctx, reply, source };
}

test("旧版全篇问答可在本机恢复连续和并列段号的链接，不写回、不补造不存在的编号", async () => {
  const { create, files, session } = await legacyFixture();
  const disk = files.get(session.path);
  const restored = create().get(2);
  await restored.ready;
  await new Promise(resolve => setImmediate(resolve));
  const refs = restored.messages[1].citations;
  assert.deepEqual(Array.from(refs, c => c.id), ["P1.1", "P19.2", "P19.3", "P20.1", "P20.2"]);
  assert.equal(files.get(session.path), disk);
  await restored.restoreRanges();
  assert.equal(restored.messages[1].citations, refs);
});

test("旧引用缺少校验依据、语义节选、附件改动或原句不符时不扩充证据", async () => {
  for (const change of [
    ({ reply }) => { reply.citations = []; },
    ({ reply }) => { reply.sourceLabel = "语义检索 · 2 页 · 4 段"; },
    ({ reply }) => { reply.sourceLabel = "PDF 22 页 · 正文节选"; },
    ({ reply }) => { reply.citations[0].key = "1-other"; },
    ({ reply }) => { reply.citations[0].text = "不同的原句"; },
    ({ items }) => { items[1].attachmentModificationTime++; },
    ({ source }) => { source.sourceID = 3; },
    ({ source }) => { source.stamp++; },
  ]) {
    const ctx = await legacyFixture();
    change(ctx);
    const refs = ctx.reply.citations;
    await ctx.session.restoreRanges();
    assert.equal(ctx.reply.citations, refs);
  }
});

test("分支以指定回答为止，后续对话独立，改名与重启保留主对话和分支", async () => {
  const { session, plugin, create, files } = fixture();
  await session.send("前一个问题");
  await session.send("后续原问题");
  const id = await session.fork(1, "切入点");
  let history;
  plugin.runQa = async args => {
    history = Array.from(args.history, item => item.content);
    return { answer: "新思路" };
  };
  await session.send("沿分支提问");
  assert.deepEqual(history, ["前一个问题", "回答", "沿分支提问"]);
  await session.editBranch(id, "材料差异");
  assert.equal(JSON.parse(files.get(session.path)).messages[2].content, "后续原问题");
  const restored = create().get(2);
  await restored.ready;
  assert.equal(restored.thread.title, "材料差异");
  assert.equal(restored.messages[3].content, "新思路");
  await restored.switchTo(0);
  assert.equal(restored.messages[2].content, "后续原问题");
  await restored.switchTo(id);
  await restored.editBranch(id);
  assert.equal(restored.active, 0);
  assert.equal(restored.threads.length, 1);
  await assert.rejects(restored.editBranch(0), /有效/);
});

test("主题收藏保留问题及原回答快照，重新生成与清空对话不移除收藏", async () => {
  const { session, create, plugin, files } = fixture();
  await session.send("问题");
  await session.favorite(1, " 温度 ");
  await session.favorite(1, "GIS");
  assert.equal(session.favorites.length, 1);
  const id = session.favorites[0].id;
  await session.editFavorite(id, "实验条件");
  plugin.runQa = async () => ({ answer: "第二次回答" });
  await session.retry();
  assert.equal(session.favorites[0].answer.content, "回答");
  assert.equal(session.messages[1].favoriteID, undefined);
  await session.clear();
  const restored = create().get(2);
  await restored.ready;
  assert.equal(restored.favorites[0].topic, "实验条件");
  assert.equal(restored.favorites[0].question.content, "问题");
  assert.equal(restored.favorites[0].answer.content, "回答");
  await restored.editFavorite(id);
  assert.equal(files.size, 0);
});

test("拒绝未完成回答与不合法标题，切换分支不能打断请求", async () => {
  const { session, plugin } = fixture();
  await session.send("问题");
  await assert.rejects(session.fork(1, "  "), /名称/);
  await assert.rejects(session.favorite(1, "x".repeat(61)), /名称/);
  await assert.rejects(session.favorite(0, "测试"), /完整回答/);
  plugin.runQa = async ({ onDelta }) => {
    await assert.rejects(session.fork(1, "忙"), /等待/);
    await assert.rejects(session.switchTo(0), /等待/);
    onDelta("中断");
    session.stop();
  };
  await session.send("问题 2");
  await assert.rejects(session.fork(3, "分支"), /完整回答/);
  await assert.rejects(session.favorite(3, "收藏"), /完整回答/);
});

test("分支字段冲突时不覆盖旧文件", async () => {
  const { session, create, files } = fixture();
  await session.ready;
  const damaged = JSON.stringify({ version: 1, messages: [], branches: [{ id: 0, title: "无效", messages: [] }] });
  files.set(session.path, damaged);
  const restored = create().get(2);
  await restored.ready;
  assert.equal(restored.loadFailed, true);
  await restored.send("不能覆盖");
  await restored.clear();
  assert.equal(files.get(session.path), damaged);
});

test("取消图文预览保留草稿与原对话，未发送的问题不进入同步记录",async()=>{
  const {plugin,session}=fixture();
  await session.send("之前的问题");
  const before=JSON.stringify(session.messages);
  let restored=false;
  plugin.runQa=async()=>{throw Object.assign(Error("取消"),{code:"VISUAL_CANCEL"});};
  await session.send("新问题",false,null,{restoreDraft:()=>{restored=true;}});
  assert.equal(restored,true);
  assert.equal(JSON.stringify(session.messages),before);
  await session.retry();
  assert.equal(JSON.stringify(session.messages),before);
});
