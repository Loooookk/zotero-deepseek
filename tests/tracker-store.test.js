/* 与 Zotero 的异步 Sqlite 接口保持同样调用方式，SQL 由 Node 24 自带的 SQLite 在内存中实际执行。 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

function connection(db) {
  const statements = new Map();
  function query(sql, params, cached) {
    const statement = cached && statements.get(sql) || db.prepare(sql);
    if (cached) statements.set(sql, statement);
    const bindings = Array.isArray(params) ? params : [params];
    return bindings.flatMap(p => p == null ? statement.all() : statement.all(p)).map(row => ({
      getResultByName(name) {
        assert.ok(Object.hasOwn(row, name), "缺少 SQL 返回字段 " + name);
        return row[name];
      },
    }));
  }
  return {
    async execute(sql, params) { return query(sql, params, false); },
    async executeCached(sql, params) { return query(sql, params, true); },
    async executeTransaction(callback) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const value = await callback();
        db.exec("COMMIT");
        return value;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

async function setup(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const api = connection(db);
  const env = {
    setTimeout, clearTimeout,
    Zotero: { DataDirectory: { dir: "/temporary" } },
    IOUtils: { async makeDirectory() {} }, PathUtils: { join },
    ChromeUtils: { importESModule() { return { Sqlite: {
      async openConnection({ path }) {
        assert.equal(path, join("/temporary", "zotero-deepseek", "literature.sqlite"));
        return api;
      },
    } }; } },
  };
  for (const f of ["tracker-store", "tracker-match", "tracker-ai", "tracker"]) {
    runInNewContext(readFileSync(join(__dirname, "../content", f + ".js"), "utf8"), env);
  }
  const store = new env.DSTrackerStore();
  await store.init();
  // 用实际入库、评分和反馈方法，不启动网络、定时器、Zotero 或磁盘存储。
  const tracker = Object.assign(Object.create(env.DSTracker.prototype), { store, watchers: new Set() });
  const rank = (pid, lib = 1, seeds = [], cfg = {}) =>
    tracker.rank({ pid, lib }, { vectors: false, modified: 1, materials: "PtBi2", topics: "Fermi arc", ...cfg }, seeds);
  const papers = () => db.prepare("SELECT * FROM papers ORDER BY id").all().map(r => ({ ...r, data: JSON.parse(r.data) }));
  const count = table => db.prepare("SELECT count(*) AS n FROM " + table).get().n;
  return { db, store, tracker, papers, count, rank, env };
}

function paper(n, extra = {}) {
  return {
    title: "Research in PtBi2 number " + n, abstract: "A Fermi arc study.", authors: ["A. Author"],
    doi: "10.1234/example." + n, date: "2025-03-01", journal: "Sample", ...extra,
  };
}
const cursor = { range: { from: "2025-01-01", until: "2025-06-01", cursor: { token: "page+2/==", count: 1 } } };
const done = { ok: 1750000000000, range: null, count: 2 };
const object = value => JSON.parse(JSON.stringify(value));

test("真实 SQLite 事务把分页、游标、别名与审计记录一起提交，失败和重试均不跳页", async t => {
  const { db, store, papers, count } = await setup(t);
  await store.page(1, "A", [paper(1)], cursor, "待续页");
  const initialAliases = count("aliases");
  assert.deepEqual(object(await store.state(1, "A")), cursor);
  assert.deepEqual(object(await store.state(2, "A")), {});
  assert.deepEqual(object(await store.state(1, "B")), {});
  // 页中途失败，要撤销同页第一条更新、第二条新增。
  await assert.rejects(store.page(1, "A", [paper(1, { version: "2" }), paper(2), paper(3, { title: " " })],
    done, "未完成"), /未提交|缺少/);
  assert.equal(papers().length, 1);
  assert.equal(papers()[0].revision, 1);
  assert.equal(count("aliases"), initialAliases);
  assert.equal(count("audit"), 1);
  assert.deepEqual(object(await store.state(1, "A")), cursor);
  // 在写入新游标之后、事务提交之前注入真实 SQL 错误。
  db.exec("CREATE TRIGGER refuse_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  await assert.rejects(store.page(1, "A", [paper(2)], done, "完成"), /disk full/);
  assert.deepEqual(object(await store.state(1, "A")), cursor);
  assert.equal(count("papers"), 1);
  assert.equal(count("audit"), 1);
  db.exec("DROP TRIGGER refuse_audit");
  await store.page(1, "A", [paper(2)], done, "完成");
  assert.deepEqual(object(await store.state(1, "A")), done);
  assert.equal(count("audit"), 2);
  assert.equal(count("papers"), 2);
  assert.equal(db.prepare("SELECT msg FROM audit ORDER BY rowid DESC LIMIT 1").get().msg, "完成");
});

test("重复抓取不增加修订号，预印本 v1、v2 及改题后的正式版合并，保留引用和所有来源", async t => {
  const { store, papers } = await setup(t);
  const v1 = paper(1, { title: "Preprint title", doi: "10.48550/arxiv.2305.02900",
    arxiv: "2305.02900", version: "1", journal: "", references: ["10.1234/seed"] });
  const v2 = { ...v1, title: "New preprint title", version: "2", abstract: "Longer descriptions of Fermi arcs." };
  const published = paper(2, { title: "Published under a different title", arxiv: "2305.02900", citedSeed: "10.1234/source" });
  await store.page(1, "arXiv", [v1], cursor, "首次");
  await store.page(1, "arXiv", [v1, v1], cursor, "重试");
  assert.equal(papers()[0].revision, 1);
  await store.page(1, "arXiv", [v2], done, "修订");
  assert.equal(papers()[0].revision, 2);
  await store.page(1, "Crossref", [published], done, "已发表");
  await store.page(1, "arXiv", [v1], done, "回查");
  assert.equal(papers().length, 1);
  const { revision, data } = papers()[0];
  assert.equal(revision, 3);
  assert.equal(data.title, published.title);
  assert.equal(data.doi, published.doi);
  assert.equal(data.version, "2");
  assert.equal(data.abstract, v2.abstract);
  assert.ok(data.change);
  assert.deepEqual(new Set(data.sources), new Set(["arXiv", "Crossref"]));
  assert.deepEqual(new Set(data.references), new Set(["10.1234/seed", "10.1234/source"]));
  assert.ok(data.versions.includes("arXiv 2305.02900v1"));
  assert.ok(data.versions.includes("arXiv 2305.02900v2"));
  assert.ok(data.versions.includes(published.doi));
});

test("同名不同正式 DOI 保持独立，同 DOI 换题及无 DOI 的滚动订阅按标识查重", async t => {
  const { store, papers } = await setup(t);
  const p1 = paper(1), p2 = paper(2, { title: p1.title });
  const rss = paper(3, { title: "Short", doi: "", url: "https://example.org/articles/3" });
  await store.page(1, "feed", [p1, p2, rss], done, "三篇");
  await store.page(1, "feed", [{ ...p2, title: "Updated publication", updated: "2025-05-01" },
    { ...rss, title: "Shorter", updated: "2025-05-02" }], done, "更新");
  assert.equal(papers().length, 3);
  assert.deepEqual(papers().map(p => p.data.title), [p1.title, "Updated publication", "Shorter"]);
  assert.deepEqual(papers().map(p => p.revision), [1, 2, 2]);
});

test("同文在两个文库独立采集，同库多项目共享题录并分别保存配置、反馈及研判", async t => {
  const { db, store, tracker, rank, papers } = await setup(t);
  await Promise.all([store.page(1, "feed", [paper(1)], cursor, "A"), store.page(2, "feed", [paper(1)], done, "B")]);
  assert.equal(papers().length, 2);
  assert.deepEqual(object(await store.state(1, "feed")), cursor);
  assert.deepEqual(object(await store.state(2, "feed")), done);
  await store.save("p1", 1, { enabled: true, goal: "test-A" });
  await store.save("p2", 1, { enabled: false, goal: "test-B" });
  assert.equal((await store.config("p1")).goal, "test-A");
  assert.equal((await store.config("p2")).goal, "test-B");
  assert.equal(await store.config("p3"), null);
  await rank("p1");
  await rank("p2");
  await rank("p3", 2);
  const [{ id }, { id: id2 }] = papers();
  await tracker.feedback("p1", id, "star");
  await tracker.feedback("p2", id, "ignored");
  await tracker.feedback("p3", id2, "added");
  db.prepare("UPDATE matches SET ai=? WHERE pid='p1'").run(JSON.stringify({ category: "方法参考" }));
  assert.equal((await store.list("p1", 1, "star")).rows[0].ai.category, "方法参考");
  assert.equal((await store.list("p2", 1, "ignored")).rows[0].ai, null);
  assert.equal((await store.list("p1", 2, "all")).n, 0);
  assert.equal((await store.list("p3", 2, "added")).n, 1);
  assert.equal((await store.counts("p1", 1)).inbox, 1);
  assert.equal((await store.counts("p2", 1)).inbox, 0);
  assert.equal((await store.counts("p3", 2)).high, 0);
  await assert.rejects(tracker.feedback("p1", id, "wrong"), /无效/);
  assert.equal((await rank("p1")).checked, 1, "首次使用新收藏重筛");
  assert.equal((await store.list("p1", 1, "star")).rows[0].ai.category,"方法参考");
  assert.equal((await rank("p1")).checked, 0, "收藏不变不再重算");
  // 项目配置变动后重新评分，保留本人的标记，旧模型结论作废。
  assert.equal((await rank("p1", 1, [], { modified: 2 })).checked, 1);
  assert.equal((await store.list("p1", 1, "star")).rows[0].ai, null);
});

test("多批评分后查询 40 条一页，收藏置顶，无重叠或遗漏，分组计数与实际列表一致", async t => {
  const { store, tracker, rank, papers } = await setup(t);
  const batch = Array.from({ length: 105 }, (_, n) => paper(n, { title: n >= 100 ? "Other records " + n : "PtBi2 item " + n,
    abstract: n >= 100 ? "Several unrelated matters." : "A Fermi arc study." }));
  await store.page(1, "A", batch, done, "完成");
  assert.equal((await rank("p1")).checked, 105);
  const rows = papers();
  await tracker.feedback("p1", rows[104].id, "star");
  await tracker.feedback("p1", rows[0].id, "ignored");
  await tracker.feedback("p1", rows[1].id, "added");
  const all = [];
  for (const offset of [0, 40, 80, 120]) {
    const page = await store.list("p1", 1, "all", "", offset);
    assert.equal(page.n, 105);
    assert.equal(page.rows.length, Math.min(40, Math.max(105 - offset, 0)));
    all.push(...page.rows.map(r => r.id));
  }
  assert.equal(all[0], rows[104].id);
  assert.equal(new Set(all).size, 105);
  const counts = await store.counts("p1", 1);
  for (const [filter, n] of Object.entries(counts)) {
    assert.equal((await store.list("p1", 1, filter)).n, n, filter);
  }
  assert.equal(counts.inbox, 99);
  assert.equal((await store.list("p1", 1, "all", "PTBI2 item 10")).n, 1);
  assert.equal((await store.list("p1", 1, "all", "%")).n, 0);
  assert.equal((await store.list("p1", 1, "all", "' OR 1=1 --")).n, 0);
});

test("改题预印本与期刊版后续建立关联时两条旧记录合并，保留各项目已给出的反馈", async t => {
  const { db, store, tracker, rank, papers } = await setup(t);
  const pre = paper(1, { title: "Preliminary Fermi arc work", arxiv: "2305.02900", doi: "", version: "1" });
  const pub = paper(2, { title: "Different formal publication title" });
  await store.page(1, "A", [pre], cursor, "预印本");
  await store.page(1, "B", [pub], cursor, "期刊");
  const [first, second] = papers();
  assert.ok(first && second);
  await rank("p1");
  await rank("p2");
  await tracker.feedback("p1", second.id, "star");
  await tracker.feedback("p2", first.id, "ignored");
  await store.page(1, "C", [{ ...pub, arxiv: pre.arxiv }], done, "关联");
  assert.equal(papers().length, 1);
  assert.equal(db.prepare("SELECT count(DISTINCT paper) AS n FROM aliases").get().n, 1);
  assert.deepEqual(new Set(papers()[0].data.sources), new Set(["A", "B", "C"]));
  await rank("p1");
  await rank("p2");
  assert.equal((await store.list("p1", 1, "star")).n, 1);
  assert.equal((await store.list("p2", 1, "ignored")).n, 1);
});

test("同名但正式 DOI 不同的论文不能误归为已关联，覆盖率核对也不能误判已采集", async t => {
  const { store, tracker, rank } = await setup(t);
  const old = paper(1);
  const fresh = paper(2, { title: old.title });
  await store.page(1, "A", [fresh], done, "同名新论文");
  await rank("p1", 1, [old]);
  tracker.project = async () => ({ seeds: [old] });
  const result = await tracker.test(1, "p1");
  assert.equal((await store.list("p1", 1, "inbox")).n, 1);
  assert.deepEqual([...result.absent], [old.title]);
  await store.page(1, "A", [old], done, "已有文献到达");
  await rank("p1", 1, [old]);
  assert.equal((await store.list("p1", 1, "inbox")).n, 1);
  assert.equal((await tracker.test(1, "p1")).absent.length, 0);
});

test("采集任务中断重试使用同一窗口与游标，限流等待、过期游标回卷及收尾均有证据", async t => {
  const { tracker, store, count } = await setup(t);
  const cfg = { days: 14, interval: 6 };
  const source = { kind: "arxiv", value: "cond-mat.supr-con" };
  const job = { lib: 1, pid: "p", mode: "sync" };
  const name = tracker.sources({ arxiv: source.value })[0];
  const requested = [];
  const pages = [
    { papers: [paper(1)], next: "page-two", total: 2 },
    Error("HTTP 429"),
    Error("badResumptionToken"),
    { papers: [paper(1)], next: "fresh-token", total: 2 },
    { papers: [paper(2)], next: null, total: 2 },
  ];
  tracker.feeds = { async pull(source, request) {
    requested.push({ cursor: request.cursor, from: request.from, until: request.until });
    const next = pages.shift();
    if (next instanceof Error) throw next;
    return next;
  } };
  assert.equal(await tracker.pull(job, cfg, source), "more");
  assert.equal(await tracker.pull(job, cfg, source), "failed");
  const limited = await store.state(1, name);
  assert.equal(limited.range.cursor, "page-two");
  assert.equal(limited.count, 1);
  assert.equal(limited.failures, 1);
  assert.equal(limited.ok, undefined);
  assert.match(limited.error, /429/);
  assert.equal(await tracker.pull({ ...job, mode: "auto" }, cfg, source), "failed");
  assert.equal(requested.length, 2, "限流等待期内不自动重发");
  assert.equal(await tracker.pull(job, cfg, source), "failed");
  const expired = await store.state(1, name);
  assert.equal(expired.range.cursor, null);
  assert.equal(expired.range.count, 0);
  assert.equal(await tracker.pull(job, cfg, source), "more");
  assert.equal(await tracker.pull(job, cfg, source), "ok");
  const final = await store.state(1, name);
  assert.ok(final.ok);
  assert.equal(final.count, 2);
  assert.equal(final.total, 2);
  assert.equal(final.range, null);
  assert.equal(final.failures, 0);
  assert.equal(final.error, "");
  assert.equal(count("papers"), 2);
  assert.equal(count("audit"), 5);
  assert.deepEqual(requested.map(r => r.cursor), [null, "page-two", "page-two", null, "fresh-token"]);
  assert.equal(new Set(requested.map(r => r.from + "/" + r.until)).size, 1);
});

test("自动研读限制单项目24小时额度，跳过本地补录和其他项目来源，绝不发送私人目标", async t => {
  const {store,tracker,rank,env}=await setup(t);
  env.Zotero.getMainWindow=()=>({AbortController});
  env.DeepSeekAPI={parseJSON:JSON.parse};
  const model={id:"demo",model:"sample",baseUrl:"https://model.invalid/v1"};
  const cfg={modified:1,materials:"PtBi2",topics:"Fermi arc",model,aiLimit:1,
    goal:"私人目标",progress:"私人进展",plan:"私人计划",queries:"PtBi2",openalex:true};
  const sent=[];
  tracker.plugin={
    task(){return {profile:model,modelLabel:"demo",usage:()=>null,chat:async ({user})=>{
      sent.push(user);
      return JSON.stringify({category:"方法参考",reason:"值得关注的实验条件",evidence:"A Fermi arc study.",impact:"核对实验条件"});
    }};},usage:{label:()=>""}
  };
  await store.save("a",1,cfg);
  await store.page(1,"OpenAlex · PtBi2",[paper(1),paper(2),paper(3)],done,"线上");
  await store.page(1,"本地题录文件",[paper(3),paper(4)],done,"本机");
  await store.page(1,"OpenAlex · Other",[paper(5)],done,"其他来源");
  await rank("a",1,[],cfg);
  const job={lib:1,pid:"a"};
  await tracker.autoReview(job,cfg);
  await tracker.autoReview(job,cfg);
  assert.equal(sent.length,1);
  assert.doesNotMatch(sent[0],/私人/);
  assert.match(JSON.parse(sent[0]).paper.title,/number [12]$/);
  await store.db.execute("UPDATE reviews SET stamp=1");
  await tracker.autoReview(job,cfg);
  assert.equal(sent.length,2);
  assert.notEqual(sent[0],sent[1]);
  await store.db.execute("UPDATE reviews SET stamp=1");
  await tracker.autoReview(job,cfg);
  assert.equal(sent.length,2);
  await assert.rejects(tracker.autoReview(job,{...cfg,model:{...model,model:"swapped"}}),/模型/);
});

test("作者和全文索引只提升订阅该条件的项目，手动补录不会触发外部发送", async t=>{
  const {store,rank}=await setup(t);
  const p=paper(11,{title:"Completely different subject",abstract:"Theory of stationary states"});
  await store.page(1,"全文索引 · Other field",[p],done,"A");
  await rank("a",1,[],{fulltext:"Other field"});
  await rank("b",1);
  assert.equal((await store.list("a",1,"inbox")).n,1);
  assert.equal((await store.list("b",1,"inbox")).n,0);
  assert.equal((await store.list("b",1,"archive")).n,1);
});

const forceConfig = {
  forceEnabled:true, forceTerms:"PtBi2\n二铋化铂", forceExclude:"fuel cells\n电催化",
  forceOnline:true, forceNotify:true, openalex:true, forceFulltext:true
};

function watchKeywords(env) {
  const popups=[];
  env.Zotero.ProgressWindow=class {
    changeHeadline(value){ this.headline=value; }
    addDescription(value){ this.text=value; }
    show(){ popups.push({headline:this.headline,text:this.text}); }
    startCloseTimer(){}
  };
  env.Zotero.logError=e=>{throw e;};
  return popups;
}

test("强制命中、普通推荐、已入项目、反馈和索引线索分组准确，计数与列表一致",async t=>{
  const {store,rank,papers,tracker,env}=await setup(t);
  const popups=watchKeywords(env);
  const candidate=paper(1,{abstract:""}), known=paper(2), added=paper(3), ignored=paper(4);
  const regular=paper(5,{title:"Topology of Fermi arcs in other systems"});
  const keyword=paper(6,{title:"Compound synthesis",keywords:["二铋化铂"]});
  const index=paper(7,{title:"Material composition",abstract:"Unspecified material."});
  await store.page(1,"Crossref",[candidate,known,added,ignored,regular,keyword],done,"导入");
  await store.page(1,"全文索引 · PtBi2",[index],done,"全文");
  const pid="A";
  await rank(pid,1,[known],forceConfig);
  const entries=papers();
  await tracker.feedback(pid,entries[2].id,"added");
  await tracker.feedback(pid,entries[3].id,"ignored");
  await tracker.feedback(pid,entries[4].id,"star");
  const counts=await store.counts(pid,1);
  for(const [key,n] of Object.entries(counts))assert.equal((await store.list(pid,1,key)).n,n,key);
  assert.equal(counts.all,7);
  assert.equal(counts.force,4);
  assert.equal(counts.indexOnly,1);
  assert.equal(counts.inbox,4);
  const forced=(await store.list(pid,1,"force")).rows;
  assert.deepEqual(new Set(forced.map(r=>r.data.doi)),new Set([candidate,known,added,keyword].map(p=>p.doi)));
  const saved=forced.find(r=>r.data.doi===known.doi);
  assert.equal(saved.detail.known,true);
  assert.equal(saved.level,"archive");
  const inbox=(await store.list(pid,1,"inbox")).rows;
  assert.ok(inbox.slice(0,2).every(r=>r.detail.force.confirmed),"直接命中排在普通收藏前");
  assert.equal(inbox.find(r=>r.id===entries[6].id).detail.force.indexOnly,true);
  assert.equal(await tracker.alertKeywords({pid,lib:1},forceConfig,"测试"),2);
  assert.equal(popups.length,1);
  assert.match(popups[0].headline,/关键词命中.*测试.*2 篇/);
  assert.match(popups[0].text,/二铋化铂/);
  await rank("B",1,[],{...forceConfig,forceOnline:false});
  assert.equal((await store.list("B",1,"indexOnly")).n,0,"其他项目全文检索结果不自动变为本项目线索");
  await rank("A",1,[known],{...forceConfig,forceEnabled:false});
  assert.equal((await store.counts(pid,1)).force,0,"关闭后旧命中不继续显示");
});

test("排除词优先于强制、全文来源、版本更新和收藏，排除题录仍可在全部及排除列表核对",async t=>{
  const {store,rank,papers,tracker,env}=await setup(t);
  const popups=watchKeywords(env);
  const a=paper(1,{title:"PtBi2 fuel cells",arxiv:"2501.00001",version:"1"});
  const b=paper(2,{keywords:["电催化"]});
  const c=paper(3,{title:"Performance of fuel cells",abstract:"No target here."});
  await store.page(1,"全文索引 · PtBi2",[a,b,c],done,"索引");
  await store.page(1,"arXiv",[{...a,version:"2"}],done,"新版");
  await rank("A",1,[a],forceConfig);
  await tracker.feedback("A",papers()[1].id,"star");
  await rank("A",1,[a],forceConfig);
  const counts=await store.counts("A",1);
  for(const [key,n] of Object.entries(counts))assert.equal((await store.list("A",1,key)).n,n,key);
  assert.equal(counts.all,3);
  assert.equal(counts.excluded,3);
  assert.equal(counts.star,1);
  assert.equal(counts.inbox+counts.force+counts.indexOnly+counts.high,0);
  assert.ok((await store.list("A",1,"excluded")).rows.every(r=>r.score===0 && !r.detail.force && r.detail.forceExcluded.length));
  assert.equal(await tracker.alertKeywords({pid:"A",lib:1},forceConfig,"A"),0);
  assert.equal(popups.length,0);
  await rank("A",1,[a],{...forceConfig,forceExclude:""});
  assert.equal((await store.counts("A",1)).excluded,0);
  assert.equal((await store.counts("A",1)).force,2);
});

test("通知按项目持久去重，题录改名、延迟合并及重复回查保留旧证据和已提醒记录",async t=>{
  const {store,rank,papers,tracker,env,db}=await setup(t);
  const popups=watchKeywords(env);
  const pre=paper(1,{title:"Preliminary experiment",arxiv:"2501.00001",doi:"",abstract:"Early findings."});
  const pub=paper(2,{title:"Measuring PtBi₂ by a different technique",abstract:"PtBi2.",keywords:["晶体"]});
  await store.page(1,"arXiv",[pre],done,"预印本");
  await store.page(1,"Crossref",[pub],done,"期刊版");
  const [first,second]=papers();
  await rank("A",1,[],forceConfig);
  const job={lib:1,pid:"A"};
  assert.equal(await tracker.alertKeywords(job,{...forceConfig,forceNotify:false},"A"),0);
  assert.equal(await tracker.alertKeywords(job,forceConfig,"A"),1);
  assert.equal(db.prepare("SELECT paper FROM keyword_alerts WHERE pid='A'").get().paper,second.id);
  const merged={...pub,arxiv:pre.arxiv,title:"Revised study of the same material",updated:"2026-04-10",
    abstract:"A much longer abstract with no formula.",keywords:["相变"]};
  await store.page(1,"OpenAlex",[merged,merged],done,"改题并合并");
  await rank("A",1,[],forceConfig);
  assert.equal(papers().length,1);
  const result=(await store.list("A",1,"force")).rows[0];
  assert.equal(result.id,first.id);
  assert.equal(result.data.title,merged.title);
  assert.ok(result.data.alternateTitles.includes(pub.title));
  assert.ok(result.data.alternateAbstracts.includes(pub.abstract));
  assert.deepEqual(new Set(result.data.keywords),new Set(["晶体","相变"]));
  assert.deepEqual(new Set(result.detail.force.fields),new Set(["标题","摘要"]));
  assert.equal(db.prepare("SELECT paper FROM keyword_alerts WHERE pid='A'").get().paper,first.id);
  const reopened=Object.assign(Object.create(env.DSTracker.prototype),{store,watchers:new Set()});
  assert.equal(await reopened.alertKeywords(job,forceConfig,"A"),0);
  await rank("B",1,[],forceConfig);
  assert.equal(await reopened.alertKeywords({...job,pid:"B"},forceConfig,"B"),1);
  assert.equal(popups.length,2);
  assert.equal(db.prepare("SELECT count(*) n FROM keyword_alerts").get().n,2);
});

test("本地 PDF 精确命中可取代索引线索，正文不会写入候选库和评分记录",async t=>{
  const {store,tracker,db}=await setup(t);
  const item=paper(1,{title:"Electronic structure",abstract:"Results.",fulltextQueries:["PtBi2"]});
  await store.page(1,"OpenAlex",[item],done,"题录");
  const cfg={...forceConfig,vectors:false},job={pid:"A",lib:1,mode:"local"};
  await tracker.rank(job,cfg,[]);
  assert.equal((await store.counts("A",1)).indexOnly,1);
  tracker.localTexts=async()=>async()=>["Private document text PtBi₂ with a secret phrase"];
  await tracker.rank(job,cfg,[]);
  const counts=await store.counts("A",1);
  assert.equal(counts.force,1);
  assert.equal(counts.indexOnly,0);
  const row=db.prepare("SELECT p.data,m.detail FROM papers p JOIN matches m ON m.paper=p.id").get();
  assert.match(row.detail,/正文片段/);
  assert.doesNotMatch(row.data+row.detail,/Private document|secret phrase|fulltextSnippets/);
});


test("单独指定 Crossref 跨刊公式时，保留整刊、其他平台和本地追踪词",async t=>{
  const {tracker}=await setup(t);
  const cfg={forceEnabled:true,forceOnline:true,forceTerms:"PtBi2\nplatinum dibismuthide",openalex:true,semantic:true,
    searchCrossref:true,queries:"PtBi2\nFermi arc",issns:"1476-4687\n2469-9969 | PtBi2",crossrefQueries:"PtBi2\nBi2Pt\nPtBi2"};
  const result=Array.from(tracker.sources(cfg));
  assert.deepEqual(result.filter(k=>k.startsWith("Crossref")),["PtBi2","Bi2Pt","1476-4687","2469-9969 | PtBi2"].map(q=>"Crossref · "+q));
  for(const host of ["OpenAlex","Semantic Scholar"])for(const key of ["PtBi2","platinum dibismuthide","Fermi arc"])assert.ok(result.includes(host+" · "+key));
  assert.ok(tracker.sources({...cfg,crossrefQueries:" "}).includes("Crossref · platinum dibismuthide"));
  assert.ok(!tracker.sources({...cfg,searchCrossref:false}).includes("Crossref · PtBi2"));
});

test("合并资料时旧题名恰为新题名的前缀也要保留化学式边界",async t=>{
  const {store,rank,tracker}=await setup(t);
  await store.page(1,"A",[paper(10,{title:"PtBi2"})],done,"");
  await store.page(1,"B",[paper(10,{title:"PtBi20",updated:"2026-12-26"})],done,"");
  await rank("prefix",1,[],{forceEnabled:true,forceTerms:"PtBi2"});
  assert.equal((await tracker.store.counts("prefix",1)).force,1);
});

test("命中分组按题录日期排序，时间与项目隐藏条件叠加，计数、搜索和跨页一致",async t=>{
  const {store,rank}=await setup(t);
  const sample=Array.from({length:43},(_,i)=>paper(100+i,{date:"2026-01-01"}));
  const newest=paper(1,{date:"2026-12-28"}),first=paper(2,{date:"2025-01-27"}),older=paper(3,{date:"2023-11-02"}),unknown=paper(4,{date:""});
  await store.page(1,"A",[newest,...sample,first,older,unknown],done,"");
  await rank("P",1,[first],forceConfig);
  const listed=(offset=0,range={},query="")=>store.list("P",1,"force",query,offset,range);
  const all=await listed();
  assert.equal(all.n,47);
  assert.equal(all.rows[0].data.doi,newest.doi);
  assert.equal((await listed(40)).rows.at(-1).data.doi,unknown.doi);
  const recent={from:"2025-01-27",until:"2026-12-28"};
  assert.equal((await listed(40,recent)).n,45);
  assert.equal((await listed(40,recent)).rows.at(-1).data.doi,first.doi);
  assert.equal((await listed(40,{...recent,hideKnown:true})).rows.length,4);
  assert.equal((await listed(0,recent,"example.2")).n,1);
  assert.equal((await listed(0,{...recent,hideKnown:true},"example.2")).n,0);
  assert.equal((await store.counts("P",1)).force,47);
});

const savedAI = (time, reason="已核对") => ({ category:"方法参考",reason,evidence:"A Fermi arc study.",impact:"核对实验条件",model:"测试模型",time });
const manualPlan = async (tracker,lib,pid,id,timeModel,chat) => {
  const {data,revision,generation}=await tracker.paper(lib,pid,id);
  const {modified}=await tracker.store.config(pid);
  return {revision,generation,modified,
    task:{modelLabel:timeModel,usage:()=>null,chat},
    preview:{system:"测试",user:JSON.stringify({paper:data,queries:"PtBi2"})}};
};

test("2.7 旧结果迁入项目历史，升级重试、重筛、同一份恢复重复执行均不重复计数",async t=>{
  const {store,db,tracker,rank,env,papers,count}=await setup(t);
  await store.page(1,"A",[paper(1),paper(2),paper(3)],done,"");
  await rank("a");
  await rank("b");
  const docs=papers();
  db.exec("DROP TABLE ai_history"); // 旧版数据库结构
  for(const {id} of docs)db.prepare("UPDATE matches SET ai=? WHERE pid='a' AND paper=?").run(JSON.stringify(savedAI(id*100)),id);
  const next=new env.DSTrackerStore();
  await next.init();
  await next.init();
  assert.equal(count("ai_history"),3);
  assert.equal((await next.counts("a",1)).ai,3);
  assert.equal((await next.counts("b",1)).ai,0);
  assert.equal((await next.list("a",2,"ai")).n,0);
  assert.equal((await next.aiHistory("a",2,docs[0].id)).length,0);
  assert.equal((await next.aiHistory("b",1,docs[0].id)).length,0);
  assert.equal((await next.aiHistory("a",1,docs[0].id))[0].current,true);
  await tracker.feedback("a",docs[1].id,"ignored");
  await tracker.feedback("a",docs[2].id,"added");
  await rank("a",1,[],{modified:111,forceEnabled:true,forceTerms:"PtBi2",forceExclude:"Fermi arc"});
  const list=await next.list("a",1,"ai");
  assert.equal(list.n,3);
  assert.equal((await next.counts("a",1)).ai,list.n);
  assert.deepEqual(Array.from(list.rows,x=>x.id),[docs[2].id,docs[1].id,docs[0].id]);
  assert.equal((await next.list("a",1,"ai","Example.3")).n,1);
  assert.ok(list.rows.every(row=>row.ai===null && row.aiCount===1));
  assert.equal((await next.counts("a",1)).inbox,0);
  const {id}=docs[0];
  const existing=JSON.stringify(savedAI(id*100));
  db.prepare("INSERT OR IGNORE INTO ai_history(pid,paper,stamp,ai) VALUES(?,?,?,?)").run("a",id,id*100,existing);
  await next.init();
  assert.equal(count("ai_history"),3);
  assert.deepEqual(object(await next.aiHistory("a",1,id)),[{paper:id,current:false,ai:JSON.parse(existing)}]);
});

test("重复手动研读保存各模型原结果，事务失败不改最新版本，模型请求期间改题仅归入历史",async t=>{
  const {store,db,tracker,rank,env,papers,count}=await setup(t);
  tracker.plugin={usage:{label:()=>"模拟用量"}};
  env.DeepSeekAPI={parseJSON:JSON.parse};
  await store.save("a",1,{modified:1});
  await store.page(1,"A",[paper(1)],done,"");
  await rank("a");
  const {id}=papers()[0];
  const submit=async(model,change=async()=>{})=>{
    const plan=await manualPlan(tracker,1,"a",id,model,async()=>{
      await change();
      return JSON.stringify(savedAI(100,model));
    });
    return tracker.evaluate(1,"a",id,plan);
  };
  await submit("第一模型");
  await submit("第二模型");
  let history=await store.aiHistory("a",1,id);
  assert.deepEqual(Array.from(history,r=>[r.ai.model,r.current]),[["第二模型",true],["第一模型",false]]);
  assert.equal((await store.list("a",1,"ai")).rows[0].aiCount,2);
  assert.equal((await store.counts("a",1)).ai,1,"每篇只计一条");
  db.exec("CREATE TRIGGER fail_update BEFORE UPDATE OF ai ON matches BEGIN SELECT RAISE(ABORT,'disk full'); END");
  await assert.rejects(submit("写入失败"),/disk full/);
  assert.equal(count("ai_history"),2);
  assert.equal((await store.list("a",1,"ai")).rows[0].ai.model,"第二模型");
  db.exec("DROP TRIGGER fail_update");
  const outcome=await submit("改题前模型",()=>store.page(1,"A",[paper(1,{title:"new title",updated:"2026-01-01"})],done,""));
  assert.match(outcome,/历史/);
  assert.equal((await store.list("a",1,"ai")).rows[0].ai,null);
  await rank("a");
  history=await store.aiHistory("a",1,id);
  assert.equal(history.length,3);
  assert.ok(history.every(r=>!r.current));
  assert.ok(history.every(r=>r.ai.reason===r.ai.model));
});

test("改题预印本与正式版合并保留研读和原有额度，题录 ID 后续复用不串话",async t=>{
  const {store,db,rank,papers,count}=await setup(t);
  const pre=paper(1,{title:"Fermi arc state preliminary",doi:"",arxiv:"2505.01002"});
  const pub=paper(2,{title:"Formal title for arcs"});
  await store.page(1,"A",[pre,pub],done,"");
  await rank("a");await rank("b");
  const [first,second]=papers();
  for(const {id} of [first,second]){
    db.prepare("INSERT INTO reviews VALUES('a',?,?,'public')").run(id,Date.now());
    db.prepare("UPDATE matches SET ai=? WHERE pid='a' AND paper=?").run(JSON.stringify(savedAI(id)),id);
  }
  db.prepare("UPDATE matches SET ai=? WHERE pid='b' AND paper=?").run(JSON.stringify(savedAI(101)),second.id);
  await store.init();
  const updated={...pub,arxiv:pre.arxiv};
  await assert.rejects(store.page(1,"A",[updated,paper(4,{title:""})],done,""),/缺少文献/);
  assert.equal((await store.aiHistory("a",1,second.id)).length,1,"页面出错，转移回滚");
  await store.page(1,"A",[updated,paper(5)],done,"");
  await rank("a");await rank("b");
  assert.equal(papers()[1].id,second.id);
  assert.equal((await store.aiHistory("a",1,second.id)).length,0);
  const merged=await store.aiHistory("a",1,first.id);
  assert.equal(merged.length,2);
  assert.ok(merged.every(r=>!r.current));
  assert.equal((await store.aiHistory("b",1,first.id))[0].ai.time,101);
  assert.equal(count("reviews"),2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM reviews WHERE paper=?").get(first.id).n,2);
  assert.equal((await store.list("a",1,"ai")).n,1);
});

test("已恢复的历史避免重复自动付费，并发检查只在相同额度内预留一次",async t=>{
  const {store,tracker,db,rank,env,papers,count}=await setup(t);
  env.Zotero.getMainWindow=()=>({AbortController});
  env.DeepSeekAPI={parseJSON:JSON.parse};
  const model={id:"demo",model:"sample",baseUrl:"https://model.invalid/v1"};
  const cfg={modified:1,materials:"PtBi2",topics:"Fermi arc",model,aiLimit:1,queries:"PtBi2",openalex:true};
  const sent=[];
  tracker.plugin={
    task(){return {profile:model,modelLabel:"demo",usage:()=>null,chat:async ({user})=>{
      sent.push(JSON.parse(user).paper.title);
      return JSON.stringify(savedAI(404));
    }};},usage:{label:()=>""}
  };
  await store.save("a",1,cfg);
  await store.page(1,"OpenAlex · PtBi2",[paper(1),paper(2),paper(3)],done,"");
  await rank("a",1,[],cfg);
  const [{id}]=papers();
  db.prepare("INSERT INTO ai_history VALUES('a',?,?,?)").run(id,100,JSON.stringify(savedAI(100)));
  const job={lib:1,pid:"a"};
  await Promise.all([tracker.autoReview(job,cfg),tracker.autoReview(job,cfg)]);
  assert.equal(sent.length,1);
  await store.db.execute("UPDATE reviews SET stamp=1");
  await tracker.autoReview(job,cfg);
  assert.equal(sent.length,2);
  await store.db.execute("UPDATE reviews SET stamp=1");
  await tracker.autoReview(job,cfg);
  assert.equal(sent.length,2);
  assert.ok(!sent.includes(paper(1).title));
  assert.equal(count("ai_history"),3);
  assert.equal(count("reviews"),2);
});

test("恢复选中文献时按相同搜索条件和排序定位分页，目标不可见时不改原页",async t=>{
  const {store,rank}=await setup(t);
  await store.page(1,"feed",Array.from({length:90},(_,n)=>paper(n)),done,"");
  await rank("p");
  const first=(await store.list("p",1,"all","",0)).rows[0].id;
  const restored=await store.list("p",1,"all","",80,{anchor:first});
  assert.equal(restored.offset,0);
  assert.equal(restored.rows[0].id,first);
  assert.equal((await store.list("p",1,"all","",40,{anchor:999})).offset,40);
});

test("移入已删除仅暂停该项目自动任务，保留研读、模型设置、同步记录与其他项目",async t=>{
  const {store,tracker,db,rank}=await setup(t);
  let snapshots=0;
  tracker.ready=async()=>{};tracker.writeSnapshots=async()=>{snapshots++;};
  tracker.jobs=new Map();tracker.drafts=new Map();
  await store.page(1,"A",[paper(1)],done,"");
  for(const pid of ["p0","p1","p2"]){
    await store.save(pid,1,{enabled:true,automaticAI:true,pubAuto:true,background:true,keys:{example:"local"},plan:"keep"});
    await rank(pid);
    db.prepare("INSERT INTO ai_history VALUES(?,?,?,?)").run(pid,1,100,JSON.stringify(savedAI(100)));
  }
  tracker.jobs.set("p0",{mode:"auto"});
  await tracker.pauseProject(1,"p0");
  assert.equal(tracker.jobs.get("p0").cancelled,true);
  assert.equal((await store.counts("p0",1)).ai,1);
  const tables=["tracker_sync_heads","tracker_sync_events"];
  for(const table of tables){
    db.exec("CREATE TABLE "+table+" (pid TEXT, lib INTEGER)");
    db.exec("INSERT INTO "+table+" VALUES ('p1',1),('p1',2),('p2',1)");
  }
  await tracker.pauseProject(1,"p1");
  assert.equal((await store.counts("p1",1)).ai,1);
  assert.equal(snapshots,2);
  assert.deepEqual(object(await store.config("p1")),{enabled:false,automaticAI:false,pubAuto:false,background:false,keys:{example:"local"},plan:"keep"});
  assert.equal((await store.config("p2")).enabled,true);
  assert.equal(db.prepare("SELECT count(*) AS n FROM monitors WHERE enabled=1").get().n,1);
  assert.equal((await store.counts("p2",1)).ai,1);
  for(const table of tables){
    assert.equal(db.prepare("SELECT count(*) AS n FROM "+table).get().n,3);
    assert.equal(db.prepare("SELECT count(*) AS n FROM "+table+" WHERE pid='p1' AND lib=1").get().n,1);
  }
});

test("回收项目后同时更新 Windows 订阅快照，共用来源仍由其他项目保留",async t=>{
  const {store,tracker,env}=await setup(t);
  const live=[{id:"p1"},{id:"p2"}], snapshots=[],drafts=new Map();
  tracker.ready=async()=>{};tracker.jobs=new Map();tracker.drafts=new Map();
  tracker.plugin={projects:{list:async()=>live},workspace:{get:k=>drafts.get(k),set:(k,v)=>drafts.set(k,v)}};
  const paths=[];
  env.IOUtils.exists=async()=>true;
  env.IOUtils.writeJSON=async(path,v)=>{paths.push(path);snapshots.push(object(v.urls));};
  for(const id of ["p1","p2"]){
    const cfg={enabled:true,background:true,automaticAI:true,pubAuto:true,rss:"https://example.invalid/shared\nhttps://example.invalid/"+id};
    await store.save(id,1,cfg);
    tracker.drafts.set(id,cfg);drafts.set("tracker:1:"+id,{draft:cfg});
  }
  await tracker.writeSnapshots(1);
  await tracker.pauseProject(1,"p1");
  assert.equal(snapshots[0].length,3);
  assert.deepEqual(snapshots[1],["https://example.invalid/shared","https://example.invalid/p2"]);
  assert.equal(paths[1],join("/temporary","zotero-deepseek","feeds-1.json"));
  assert.equal(drafts.get("tracker:1:p1").draft.automaticAI,false);
  assert.equal(tracker.drafts.get("p1").background,false);
  assert.equal(tracker.drafts.get("p2").background,true);
  await tracker.pauseProject(1,"p2");
  assert.deepEqual(snapshots[2],[]);
});
