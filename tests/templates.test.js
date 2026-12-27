const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const source = readFileSync(join(__dirname, "../content/templates.js"), "utf8");
const key = "extensions.zoterodeepseek.templates";
function fixture() {
  const prefs = new Map();
  const events = [];
  const profiles = [{ id: "deepseek" }, { id: "local" }];
  const sandbox = {
    Zotero: {
      Prefs: {
        get: k => prefs.get(k),
        set: (k, value) => prefs.set(k, value),
        clear: k => prefs.delete(k),
      },
      DeepSeek: { api: { listProfiles: () => profiles } },
    },
    Services: { obs: { notifyObservers: (_, event) => events.push(event) } },
  };
  runInNewContext(source, sandbox);
  return { templates: sandbox.DeepSeekTemplates, prefs, events, profiles };
}

test("快捷提问从独立草稿保存、重排、删除并恢复，通知已打开的视图", () => {
  const { templates, profiles, events } = fixture();
  const draft = templates.read();
  assert.equal(draft.items.length, 4);
  draft.items.reverse();
  draft.items[0].name = "局限性";
  draft.items.splice(1, 3, { id: "extra", name: "条件", prompt: "列出实验时长" });
  assert.equal(templates.list()[0].id, "question");
  templates.save(draft, profiles);
  assert.deepEqual(Array.from(templates.list(), item => item.name), ["局限性", "条件"]);
  assert.deepEqual(events, ["zds-templates-changed"]);
  draft.items.length = 0;
  templates.save(draft, profiles);
  assert.equal(templates.list().length, 0);
  templates.save({ items: templates.defaults() }, profiles);
  assert.equal(templates.list()[0].name, "这篇论文解决了什么问题？");
});

test("占位符替换不会递归执行内容，也不把公式里的美元符号当替换命令", () => {
  const { templates } = fixture();
  const input = "$& $$ {{title}} <b>text</b>";
  const title = "A {{input}}";
  const prompt = "{{title}} - {{input}} - {{ input }}";
  assert.equal(templates.expand({ prompt }, { title, input }), title + " - " + input + " - " + input);
  assert.equal(templates.expand({ prompt: "解释 {{title}}" }, { title, input }), "解释 " + title + "\n\n" + input);
  assert.throws(() => templates.expand({ prompt }, { input: " \t" }), /请先在问答框/);
});

test("任务仅使用有效的指定模型，问答与删除的配置跟随全局选择", () => {
  const { templates, profiles, prefs } = fixture();
  const draft = templates.read();
  for (const mode of ["qa", "summary", "methods", "innovations", "organize", "translate", "compare"]) {
    draft.tasks[mode] = { profileID: "local", instruction: " " + mode + " ", apiKey: "fake-key" };
    assert.equal(templates.profileID(mode), null);
  }
  templates.save(draft, profiles);
  assert.equal(templates.profileID("qa"), null);
  assert.equal(templates.instruction("qa"), "qa");
  assert.equal(templates.instruction("unknown"), "");
  assert.doesNotMatch(prefs.get(key), /fake-key/);
  for (const mode of ["summary", "methods", "innovations", "organize", "translate", "compare"]) {
    assert.equal(templates.profileID(mode), "local");
    assert.equal(templates.instruction(mode), mode);
  }
  profiles.pop();
  assert.equal(templates.profileID("summary"), null);
  templates.save(draft, profiles);
  assert.equal(templates.read().tasks.summary.profileID, null);
});

test("校验失败或凭据保存失败时保留原提示词，且不发出更新通知", () => {
  const { templates, profiles, prefs, events } = fixture();
  const draft = templates.read();
  const fail = () => { throw Error("locked"); };
  assert.throws(() => templates.save(draft, profiles, fail), /locked/);
  assert.equal(prefs.has(key), false);
  templates.save(draft, profiles);
  const previous = prefs.get(key);
  draft.items[0].name = "复核";
  assert.throws(() => templates.save(draft, profiles, fail), /locked/);
  draft.items[1].name = " 复核 ";
  assert.throws(() => templates.save(draft, profiles), /不同的按钮名称/);
  assert.equal(prefs.get(key), previous);
  assert.equal(events.length, 1);
});

test("异常配置不会打断问答或静默覆盖原记录", () => {
  const { templates, prefs } = fixture();
  prefs.set(key, "truncated");
  assert.equal(templates.read().invalid, true);
  assert.equal(templates.list().length, 4);
  assert.equal(templates.profileID("methods"), null);
  assert.equal(prefs.get(key), "truncated");
});
