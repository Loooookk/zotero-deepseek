const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const read = file => readFileSync(join(__dirname, "../content", file), "utf8");
const apiModel = { id:"api", name:"API", model:"gpt-4o", baseUrl:"https://api.openai.com/v1", temperature:"0.3", maxTokens:4096, answerLang:"zh" };
const plan = { ...apiModel, id:"plan", name:"订阅", provider:"chatgpt" };
const local = { ...apiModel, id:"local", name:"本机", baseUrl:"http://localhost:11434/v1" };

function setup() {
  const profiles = JSON.stringify({active:"api", profiles:[{ ...apiModel, encryptedKey:"test-secret" }, plan, local]});
  const prefs = new Map([["extensions.zoterodeepseek.profiles", profiles]]);
  const plugin = {};
  const Zotero = {
    DeepSeek:plugin,
    Prefs: { get:key => prefs.get(key), set:(key, value) => prefs.set(key, value), clear:key => prefs.delete(key) },
  };
  const env = { Zotero, URL, Services:{obs:{notifyObservers(){}}} };
  runInNewContext(read("api.js") + "\n" + read("visual-prefs.js"), env);
  plugin.api = env.DeepSeekAPI;
  const visual = plugin.visualPrefs = new env.DSVisualPrefs(plugin);
  return { plugin, prefs, visual, Zotero, profiles };
}

test("图文偏好默认开启智能图文和预览，不开启后台发送，读取不写入", () => {
  const { visual, prefs, plugin } = setup();
  const options = visual.read();
  assert.deepEqual(structuredClone(options), {
    enabled:true, mode:"smart",
    scopes:{qa:true,analysis:true,library:true,research:true,tracker:true,automatic:false},
    quality:"auto",limit:0,cache:true,captions:true,preview:true,estimate:true,warn:true,
  });
  assert.equal(prefs.size, 1);
  assert.equal(visual.allowsAutomatic(apiModel),false);
  plugin.api.setPref("visualAnalysis", '{"version":1,"mode":"invalid","limit":99,"preview":"false","scopes":{"automatic":"yes"}}');
  assert.deepEqual(structuredClone(visual.read()), structuredClone(options));
  for (const corrupt of ["broken",'{"version":2,"enabled":true}']) {
    plugin.api.setPref("visualAnalysis", corrupt);
    assert.equal(visual.read().enabled,false);
    assert.equal(visual.allowsAutomatic(apiModel),false);
    assert.equal(plugin.api.getPref("visualAnalysis"),corrupt);
  }
});

test("本机能力判断区分模型和服务，未知兼容接口默认文字，可指定能力，订阅和 API 分开保存", () => {
  const { visual, plugin } = setup();
  for (const [profile, capability] of [
    [plan,"yes"], [{ ...plan, model:"gpt-6.2-astra" },"yes"], [apiModel,"yes"],
    [{ ...apiModel, model:"gpt-4o-audio-preview" },"unknown"], [local,"unknown"],
    [{ ...apiModel,baseUrl:"https://api.openai.com.other/v1" },"unknown"],
    [{ model:"gemini-2.5-pro",baseUrl:"https://generativelanguage.googleapis.com/v1beta/openai" },"yes"],
    [{ model:"claude-sonnet-4-5",baseUrl:"https://api.anthropic.com/v1" },"yes"],
    [{ model:"deepseek-chat",baseUrl:"https://api.deepseek.com/" },"no"],
  ]) assert.equal(visual.capability(profile), capability);
  const draft = visual.edit();
  draft.overrides[visual.modelKey(apiModel)] = "no";
  draft.overrides[visual.modelKey(local)] = "yes";
  draft.apiKey = "secret";
  draft.overrides["orphan"] = "yes";
  visual.save(draft,plugin.api.profilesForEditing());
  assert.equal(visual.capability(plugin.api.profileInfo("api")),"no");
  assert.equal(visual.capability(plugin.api.profileInfo("plan")),"yes");
  assert.equal(visual.capability(plugin.api.profileInfo("local")),"yes");
  assert.equal(visual.capability({ ...local, model:"other" }),"unknown");
  assert.doesNotMatch(plugin.api.getPref("visualAnalysis"),/secret|orphan/);
});

test("后台授权单独启用且受总开关、模式和能力约束，其他设置提交失败回滚图文偏好", () => {
  const { visual, plugin, profiles } = setup();
  const draft = visual.edit();
  const list = plugin.api.profilesForEditing();
  draft.scopes.automatic = true;
  draft.mode = "full";
  draft.preview = false;
  assert.throws(() => visual.save(draft,list,() => { throw Error("submit failed"); }),/submit failed/);
  assert.equal(visual.read().preview,true);
  assert.equal(visual.allowsAutomatic(apiModel),false);
  visual.save(draft,list);
  assert.equal(visual.allowsAutomatic(apiModel),true);
  assert.equal(visual.allowsAutomatic(local),false);
  visual.save({...draft,enabled:false},list);
  assert.equal(visual.allowsAutomatic(apiModel),false);
  visual.save({...draft,mode:"text"},list);
  assert.equal(visual.allowsAutomatic(apiModel),false);
  assert.equal(plugin.api.getPref("profiles"),profiles);
});

// 最小窗口替身，真实控件 ID、事件和保存逻辑来自设置页。
class Field extends EventTarget {
  constructor() {
    super();
    this.value = ""; this.children = []; this.dataset = {};
    this.classList = { toggle(){} };
    this.parentElement = { dataset:{}, setAttribute(){} };
  }
  set value(v) { this._value = String(v); }
  get value() { return this._value; }
  setAttribute(name, value) { this[name] = value; }
  append(el) { this.children.push(el); }
  replaceChildren() { this.children = []; }
  get selectedOptions() { return this.children.filter(opt => opt.value === this.value); }
  querySelector() { return null; }
  click() { if (!this.disabled) this.dispatchEvent(new Event("click")); }
  change(value) {
    if (this.disabled) return;
    if (typeof value === "boolean") this.checked = value; else this.value = value;
    this.dispatchEvent(new Event("change"));
  }
}
function windowFixture() {
  const data = setup();
  const { plugin, Zotero } = data;
  const fields = {};
  for (const [,id] of read("windows/prefs.xhtml").matchAll(/\bid="([^"]+)"/g)) {
    assert.ok(!fields[id]);
    fields[id] = new Field();
  }
  plugin.templates = {read:() => ({items:[],tasks:{}}),save(){throw Error("不应覆盖任务和模型设置");}};
  plugin.usage = {pricing(){}};
  plugin._prefsPage = "visual";
  plugin.visual = {clearCache:async()=>5};
  const win = Object.assign(new EventTarget(), {confirm:()=>false, close(){this.closed = true;}});
  const document = {getElementById:id=>fields[id],createElement:()=>new Field()};
  runInNewContext(read("windows/prefs.js"), {document,window:win,URL,ChromeUtils:{importESModule:()=>({Zotero})}});
  return {...data, fields, win};
}
test("独立图文选项卡可调整本机模型能力，切换标签保留草稿，安全提示取消时保留开关", () => {
  const {fields:f, win, visual, plugin, profiles, prefs} = windowFixture();
  assert.equal(f["page-visual"].hidden,false);
  assert.equal(f["visual-smart"].checked,true);
  f["visual-profile"].change("local");
  assert.match(f["visual-state"].textContent,/未知/);
  f["visual-capability"].change("yes");
  f["visual-quality"].change("high");
  f["visual-limit"].change("4");
  f["visual-full"].change(true);
  assert.equal(f["visual-limit"].disabled,true);
  f["visual-preview"].change(false);
  f["visual-automatic"].change(true);
  assert.equal(f["visual-preview"].checked,true);
  assert.equal(f["visual-automatic"].checked,false);
  f["visual-enabled"].change(false);
  assert.equal(f["visual-qa"].disabled,true);
  f["visual-enabled"].change(true);
  f["visual-qa"].change(false);
  f["tab-models"].click();
  f["tab-visual"].click();
  assert.equal(f["visual-full"].checked,true);
  assert.equal(visual.capability(local),"unknown");
  assert.equal(prefs.size,1);
  win.confirm = () => true;
  f["visual-automatic"].change(true);
  f["visual-preview"].change(false);
  f["btn-save"].click();
  assert.equal(win.closed,true);
  assert.equal(plugin.api.getPref("profiles"),profiles);
  assert.equal(prefs.size,2);
  assert.equal(visual.capability(local),"yes");
  const options = visual.read();
  assert.equal(options.mode,"full");
  assert.equal(options.scopes.qa,false);
  assert.equal(options.scopes.automatic,true);
  assert.equal(options.preview,false);
  assert.equal(options.quality,"high");
  assert.equal(options.limit,4);
});

test("取消设置不修改任何偏好，清理缓存独立执行", async () => {
  const {fields:f, win, visual, prefs} = windowFixture();
  f["visual-text"].change(true);
  win.confirm = () => true;
  f["visual-clear"].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(f.status.textContent,/5 条/);
  f["btn-cancel"].click();
  assert.equal(prefs.size,1);
  assert.equal(visual.read().mode,"smart");
});
