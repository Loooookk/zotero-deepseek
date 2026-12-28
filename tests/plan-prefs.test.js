const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const read = ext => readFileSync(join(__dirname, "../content/windows/prefs." + ext), "utf8");
const tick = () => new Promise(resolve => setImmediate(resolve));

// 执行实际设置页脚本。元素 ID 来自 XHTML，授权与网络都使用内存替身。
class Field extends EventTarget {
  constructor() {
    super();
    this.value = "";
    this.children = [];
    this.dataset = {};
    this.classList = { toggle() {} };
  }
  setAttribute(k,v) { this[k] = v; }
  set value(v) { this._value = String(v); }
  get value() { return this._value; }
  append(el) { this.children.push(el); }
  replaceChildren() { this.children.length = 0; this.value = ""; }
  get selectedOptions() { return this.children.filter(child => child.value === this.value); }
  querySelector() { return null; }
  select() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
  click() { if (!this.disabled) this.dispatchEvent(new Event("click")); }
  change(value) { this.value = value; this.dispatchEvent(new Event("change")); }
}
function setup(plan) {
  const page = read("xhtml");
  assert.match(page, /value="chatgpt">ChatGPT 订阅登录/);
  assert.match(page, />Continue with ChatGPT</);
  const fields = {};
  for (const [,tag,id] of page.matchAll(/<([^<>]*?)\bid="([^"]+)"[^<>]*>/g)) {
    assert.ok(!fields[id]);
    fields[id] = new Field();
  }
  const window = Object.assign(new EventTarget(), {
    confirm: () => true,
    close() { this.closed = true; this.dispatchEvent(new Event("unload")); },
  });
  const states = new Map(), forgotten = [], opened = [], calls = [], prefs = new Map(), saved = [];
  const endpoint = "https://api.openai.com/v1";
  const profiles = [{ id:"legacy", name:"OpenAI", model:"api-choice", hasKey:true, baseUrl:endpoint, temperature:"0.3", maxTokens:4096, answerLang:"zh" }];
  if (plan) {
    profiles.push({id:"saved", provider:"chatgpt", name:"ChatGPT", model:"old-plan", baseUrl:endpoint, answerLang:"zh"});
    states.set("saved",plan);
  }
  const api = {
    profilesForEditing: () => profiles,
    activeProfileID: () => "legacy",
    normalizeURL: v=>v,
    isLocal: () => false,
    getPref: k=>prefs.get(k),
    setPref: (k,v)=>prefs.set(k,v),
    planStatus: id=>states.get(id) || {},
    async planLogin(id) {
      calls.push(["login",id]);
      states.set(id,{connected:true, registered:true, email:"user@example.test"});
    },
    async planModels(id) {
      calls.push(["models",id]);
      return [{id:"z-first", display_name:"首选"}, {id:"b-second", name:"备选"}];
    },
    async planForget(id) { forgotten.push(id); states.delete(id); },
    async planLogout(id) { states.set(id,{registered:true}); return {revoked:false}; },
    saveProfiles(list,active) { saved.push({list,active}); },
  };
  const templates = { read:()=>({items:[],tasks:{}}), save:(settings,list,fn)=>fn() };
  const usage = { pricing(){}, read:()=>({groups:[]}), combine:()=>null };
  const Zotero = { DeepSeek:{ api,templates,usage }, launchURL:url=>opened.push(url) };
  const document = { getElementById:id=>fields[id], createElement:()=>new Field() };
  runInNewContext(read("js"),{ document, window, crypto:{randomUUID}, ChromeUtils:{importESModule:()=>({Zotero})}, AbortController });
  const button = id => fields[id].click();
  const add = () => fields["add-profile"].change("chatgpt");
  return {fields,add,button,window,saved,states,calls,api,opened,forgotten};
}

test("订阅登录保留 API 配置，按原顺序列出显示名并保存模型标识，首次说明只出现一次", async()=>{
  const {fields:f,add,button,saved,forgotten,opened,calls} = setup();
  assert.equal(f["plan-panel"].hidden,true);
  add();
  assert.equal(f["plan-panel"].hidden,false);
  for (const id of ["key-field","url-field","temp-field","limit-field","model-field","btn-test"]) assert.equal(f[id].hidden,true);
  button("plan-login");
  await tick();
  assert.equal(f["plan-email"].textContent,"user@example.test");
  assert.equal(f["plan-welcome"].open,true);
  button("welcome-usage");
  assert.deepEqual(opened,["https://chatgpt.com/settings/usage"]);
  button("welcome-close");
  button("plan-reauth");
  await tick();
  assert.equal(f["plan-welcome"].open,false);
  const models=f["plan-model"];
  assert.deepEqual(models.children.map(opt=>opt.textContent),["选择订阅模型","首选","备选"]);
  models.change("b-second");
  button("tab-usage");
  assert.equal(f["usage-rates"].hidden,true);
  assert.equal(f["usage-plan-link"].hidden,false);
  button("tab-models");
  assert.equal(saved.length,0);
  assert.deepEqual(calls.map(c=>c[0]),["login","models","login","models"]);
  button("btn-save");
  const [{list,active}]=saved;
  assert.equal(list[0].hasKey,true);
  assert.equal(list[0].model,"api-choice");
  assert.equal(list[1].model,"b-second");
  assert.equal(list[1].id,active);
  assert.equal(list[1].provider,"chatgpt");
  assert.equal(list[1].apiKey,undefined);
  assert.deepEqual(forgotten,[]);
});

test("取消授权和关闭窗口取消待处理请求，清理新增的本机授权，不污染 API 配置", async()=>{
  const {fields:f,add,button,forgotten,calls,api,saved}=setup();
  let resolve,signal;
  api.planLogin=(_,s)=>{signal=s;return new Promise(r=>{resolve=r;});};
  add();
  button("plan-login");
  assert.equal(f["btn-save"].disabled,true);
  button("plan-cancel");
  assert.equal(signal.aborted,true);
  resolve();
  await tick();
  assert.deepEqual(calls,[]);
  button("plan-login");
  button("btn-cancel");
  assert.equal(signal.aborted,true);
  assert.equal(forgotten.length,1);
  assert.equal(saved.length,0);
});

test("登录未获套餐权限可继续授权，放弃未完成的草稿不阻碍 API 配置保存",async()=>{
  const {fields:f,add,button,api,saved,forgotten,states}=setup();
  api.planLogin=async id=>{states.set(id,{registered:true,needsConsent:true});};
  add();
  button("plan-login");
  await tick();
  assert.equal(f["plan-login"].hidden,false);
  assert.match(f["plan-state"].textContent,/需要授权/);
  button("btn-save");
  assert.equal(saved.length,0);
  f.profiles.children[0].click();
  assert.equal(f["btn-test"].hidden,false);
  button("btn-save");
  assert.equal(saved[0].list.length,1);
  assert.equal(saved[0].active,"legacy");
  assert.equal(forgotten.length,1);
});

test("已保存的订阅离线显示原模型，退出登录和列表变化不改写模型选择",async()=>{
  const {fields:f,button,saved,calls,forgotten}=setup({connected:true});
  f.profiles.children[1].click();
  assert.equal(f["plan-model"].value,"old-plan");
  assert.equal(calls.length,0);
  button("plan-refresh");
  await tick();
  assert.equal(f["plan-model"].value,"old-plan");
  assert.match(f["plan-model-hint"].textContent,/原模型/);
  button("plan-logout");
  await tick();
  assert.match(f.status.textContent,/远端撤销未确认/);
  f.profiles.children[0].click();
  button("btn-save");
  assert.equal(saved[0].list[1].model,"old-plan");
  assert.equal(saved[0].active,"legacy");
  assert.deepEqual(forgotten,[]);
});

test("已登录的新配置被删除或关闭窗口时立即清除，切换配置不会触发旧请求落地",async()=>{
  const {fields:f,button,api,add,forgotten}=setup();
  add();
  let resolve;
  api.planModels=async()=>new Promise(r=>{resolve=r;});
  button("plan-login");
  await tick();
  button("welcome-close");
  f.profiles.children[0].click();
  resolve([{id:"unexpected"}]);
  await tick();
  assert.equal(f.model.value,"api-choice");
  assert.equal(f["plan-panel"].hidden,true);
  f.profiles.children[1].click();
  button("btn-delete");
  assert.equal(forgotten.length,1);
  add();
  button("plan-login");
  await tick();
  button("btn-cancel");
  assert.equal(forgotten.length,2);
  assert.notEqual(forgotten[0],forgotten[1]);
});
