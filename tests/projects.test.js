const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { basename, dirname, join } = require("node:path");
const { runInNewContext } = require("node:vm");

function setup() {
  const items = new Map(), files = new Map(), folders = new Set();
  const sandbox = {
    PathUtils: { join, filename: basename },
    IOUtils: {
      async exists(path) { return folders.has(path) || files.has(path); },
      async readJSON(path) { return JSON.parse(files.get(path)); },
      async writeJSON(path, data) { files.set(path, JSON.stringify(data)); },
      async makeDirectory(path) { folders.add(path); },
      async getChildren(dir) { return [...files.keys()].filter(f => dirname(f) === dir); },
      async remove(path) { files.delete(path); },
    },
    Zotero: {
      DataDirectory: { dir: "/test" }, getMainWindow: () => ({ crypto: { randomUUID } }),
      Libraries: { get: () => ({ waitForDataLoad: async () => {} }) },
      Items: {
        get: id => items.get(id),
        getByLibraryAndKey: (libraryID, key) => [...items.values()].find(p => p.libraryID === libraryID && p.key === key),
      },
    },
  };
  for (const file of ["archive", "library-history", "projects"]) {
    runInNewContext(readFileSync(join(__dirname, "../content", file + ".js"), "utf8"), sandbox);
  }
  function add(id, libraryID = 1, key = "ZT" + id) {
    items.set(id, { id, libraryID, key, isRegularItem: () => true, isPDFAttachment: () => false });
    return { id, key };
  }
  function create() {
    const archive = new sandbox.DeepSeekArchive(), history = new sandbox.DeepSeekLibraryHistory();
    return { archive, history, projects: new sandbox.DeepSeekProjects({ archive, library: { history } }) };
  }
  const a = add(1), b = add(2), c = add(3);
  return { ...create(), create, a, b, c, add, items, files };
}

test("项目可空建、改名，跨分类成员去重，独立文库允许同名，过期修改不能覆盖", async () => {
  const { projects, create, a, b, add } = setup();
  const project = await projects.save(1, { title: "  CaCl₂  " });
  assert.equal(project.title, "CaCl₂");
  assert.equal(project.selection.length, 0);
  const renamed = await projects.save(1, { ...project, title: "空气质量", selection: [b, a, b] });
  assert.deepEqual(Array.from(renamed.selection, e => e.key), [b.key, a.key]);
  await assert.rejects(projects.save(1, { ...project, title: "过期" }), /已更新/);
  await assert.rejects(projects.save(1, { title: renamed.title }), /同名/);
  const other = await projects.save(2, { title: renamed.title, selection: [add(4, 2)] });
  await assert.rejects(projects.load(1, other.id), /删除/);
  assert.equal((await create().projects.list(1)).length, 1);
  assert.equal((await create().projects.load(1, project.id)).title, "空气质量");
});

test("只统计本项目成员的研究进度，新增文献与重新添加文献待分析", async () => {
  const { projects, create, a, b, c } = setup();
  const { id } = await projects.save(1, { title: "实验", selection: [a, b] });
  await Promise.all([projects.mark(1, id, [a.key]), projects.mark(1, id, [a.key, c.key, b.key])]);
  const done = await create().projects.load(1, id);
  assert.equal(done.pending.length, 0);
  const partial = await projects.save(1, { ...done, selection: [a, c] });
  assert.deepEqual(Array.from(partial.pending, p => p.key), [c.key]);
  const next = await projects.save(1, { ...partial, selection: [a, c, b] });
  assert.deepEqual(Array.from(next.pending, p => p.key), [c.key, b.key]);
  assert.equal((await projects.save(1, { ...next, selection: [] })).pending.length, 0);
});

test("条目按文库和 key 重新定位，拒绝关联已删、跨库、子附件或替换条目", async () => {
  const { a, b, c, projects, items, add } = setup();
  const { id } = await projects.save(1, { title: "核查", selection: [a, b] });
  items.get(b.id).deleted = true;
  items.get(c.id).parentItemID = 1;
  const other = add(a.id, 2);
  const moved = add(10, 1, a.key);
  const loaded = await projects.load(1, id);
  assert.equal(loaded.missing, 1);
  assert.equal(loaded.selection[0].id, moved.id);
  for (const p of [b, c, other, { ...moved, key: "CHANGED" }]) {
    await assert.rejects(projects.save(1, { ...loaded, selection: [p] }), /重新选择/);
  }
});

test("项目保存矩阵、综述、核查和图表的关联，不含研究原文，删除项目不损失原任务和图表", async () => {
  const { a, projects, archive, files, create } = setup();
  const { id } = await projects.save(1, { title: "文献", selection: [a] });
  const records = [];
  for (const mode of ["matrix", "review", "verify", "vision"]) {
    const kind = mode === "vision" ? mode : "research";
    const saved = await archive.save(kind, 1, { title: "任务 " + mode, data: { mode, quote: "PRIVATE" } });
    records.push({ kind, id: saved.id });
  }
  await Promise.all([projects.mark(1, id, [a.key]), ...records.map(link => projects.link(1, id, link))]);
  await projects.link(1, id, records[0]);
  const linked = await create().projects.load(1, id);
  assert.equal(linked.links.length, 4);
  assert.equal(linked.pending.length, 0);
  assert.doesNotMatch(files.get(archive.file("project", 1, id)), /PRIVATE/);
  const ref = linked.links.find(l => l.kind === "vision");
  await projects.unlink(1, id, ref);
  const active = await projects.load(1, id);
  assert.equal(active.links.length, 3);
  await assert.rejects(projects.remove(1, id, linked.updatedAt), /修改/);
  await projects.remove(1, id, active.updatedAt);
  await assert.rejects(projects.mark(1, id, [a.key]), /删除/);
  for (const rec of records) assert.ok(await archive.load(rec.kind, 1, rec.id));
});

test("对话关联保留原项目和选择快照，增减成员后仍定位原会话，拒绝跨文库与伪造记录", async () => {
  const { projects, history, archive, files, create, a, b } = setup();
  const project = await projects.save(1, { title: "原范围", selection: [a] });
  const config = { libraryID: 1, projectID: project.id, selection: [a], extra: "PRIVATE" };
  const turn = { question: "温度？", response: { answer: "PRIVATE", cited: [], citations: [],
    result: { stats: {}, hits: [{ libraryID: 1, number: 1, itemID: a.id, key: a.key, passages: [] }] } } };
  const chat = await history.save(config, "current", { turns: [turn] });
  const input = { kind: "chat", scope: "current", id: chat.id, config };
  await projects.link(1, project.id, input);
  config.selection.push(b);
  const linked = await projects.load(1, project.id);
  await projects.save(1, { ...linked, selection: [a, b] });
  const reopened = create();
  const [link] = (await reopened.projects.load(1, project.id)).links;
  assert.equal(link.config.selection.length, 1);
  assert.equal(link.config.projectID, project.id);
  assert.equal((await reopened.history.load(link.config, link.scope, link.id)).title, "温度？");
  assert.doesNotMatch(files.get(archive.file("project", 1, project.id)), /PRIVATE/);
  await assert.rejects(projects.link(1, project.id, { ...input, config: { ...config, libraryID: 2 } }), /本库/);
  await assert.rejects(projects.link(1, project.id, { ...input, config: { ...config, projectID: "../" } }), /标识/);
  const foreign = await archive.save("vision", 2, { title: "图表", data: {} });
  await assert.rejects(projects.link(1, project.id, { kind: "vision", id: foreign.id }), /失效/);
});

test("回收后项目列表隔离，跨重启保留关联和进度，重名恢复保留两项目",async()=>{
  const {projects,archive,create,a}=setup();
  const p=await projects.save(1,{title:"PtBi₂",selection:[a]});
  await projects.mark(1,p.id,[a.key]);
  const research=await archive.save("research",1,{title:"研读",data:{mode:"matrix",quote:"archive only"}});
  await projects.link(1,p.id,{kind:"research",id:research.id});
  const active=await projects.load(1,p.id);
  const info=await projects.remove(1,p.id,active.updatedAt);
  assert.ok(info.deletedAt);
  assert.equal((await projects.list(1)).length,0);
  assert.equal((await projects.trash(2)).length,0);
  await assert.rejects(archive.remove("project",1,p.id,info.updatedAt),/已删除/);
  const {projects:after}=create(),[deleted]=await after.trash(1);
  assert.equal(deleted.id,p.id);
  assert.equal(deleted.deletedAt,info.deletedAt);
  await assert.rejects(after.load(1,p.id),/删除/);
  await assert.rejects(after.save(1,active),/删除/);
  await assert.rejects(after.restore(1,p.id,p.updatedAt),/修改/);
  await after.save(1,{title:"PtBi2"});
  const restored=await after.restore(1,p.id,deleted.updatedAt);
  assert.equal(restored.title,"PtBi₂（恢复）");
  assert.equal(restored.pending.length,0);
  assert.equal(restored.links[0].id,research.id);
  assert.equal((await after.list(1)).length,2);
  assert.equal((await after.trash(1)).length,0);
  assert.equal((await archive.load("research",1,research.id)).data.quote,"archive only");
  await assert.rejects(after.restore(1,p.id),/恢复/);
});
test("项目忙碌、过期删除与暂停失败不改档案，恢复再次暂停自动任务",async()=>{
  const {projects}=setup();
  const p=await projects.save(1,{title:"A"});
  const win={closed:false},calls=[];
  const tracker=projects.plugin.tracker={jobs:new Map(),pauseProject:async(...args)=>{calls.push(args);}};
  projects.busy(1,p.id,win,true);
  await assert.rejects(projects.remove(1,p.id,p.updatedAt),/研究中/);
  win.closed=true;
  tracker.jobs.set(p.id,{mode:"history"});
  await assert.rejects(projects.remove(1,p.id,p.updatedAt),/检查/);
  tracker.jobs.set(p.id,{mode:"auto"});
  await assert.rejects(projects.remove(1,p.id,p.updatedAt-1),/修改/);
  assert.equal(calls.length,0);
  const pause=tracker.pauseProject;
  tracker.pauseProject=async()=>{throw Error("disk full");};
  await assert.rejects(projects.remove(1,p.id,p.updatedAt),/disk full/);
  assert.equal((await projects.load(1,p.id)).updatedAt,p.updatedAt);
  tracker.pauseProject=pause;
  const deleted=await projects.remove(1,p.id,p.updatedAt);
  const restored=await projects.restore(1,p.id,deleted.updatedAt);
  assert.equal(restored.id,p.id);
  assert.deepEqual(calls,[[1,p.id],[1,p.id]]);
});

test("关联预印本也属于项目，重复点击不改档案，混选只增加新文献", async () => {
  const { projects, add, items, files } = setup();
  const main = Array.from({ length: 98 }, (_, i) => add(i + 11));
  const hidden = Array.from({ length: 12 }, (_, i) => add(i + 111));
  const p = await projects.save(1, {title:"PtBi2", selection:[...main, ...hidden]});
  const record = await projects.record(1, p.id);
  record.data.publicationPairs = hidden.map(({id,key},i) => {
    items.get(id).relatedItems = [main[i].key];
    items.get(main[i].id).relatedItems = [key];
    return {source:key, target:main[i].key};
  });
  await projects.write(1,record);
  const loaded = await projects.load(1,p.id);
  const {primary,all} = projects.membership(loaded);
  assert.equal(primary.size,98);
  assert.equal(all.size,110);
  assert.equal(hidden.filter(r=>!all.has(r.key)).length,0);
  const saved = [...files];
  const dup = await projects.addPapers(1,loaded,hidden.slice(0,9));
  assert.deepEqual([dup.added,dup.skipped,dup.paired,dup.project.selection.length],[0,9,9,98]);
  assert.deepEqual([...files],saved);
  const novel = add(300);
  const mixed = await projects.addPapers(1,loaded,[...hidden.slice(0,9),main[0],novel,novel]);
  assert.deepEqual([mixed.added,mixed.skipped,mixed.paired,mixed.project.selection.length],[1,10,9,99]);
  assert.equal(mixed.project.publicationPairs.length,12);
  assert.equal(mixed.project.allVersions.length,111);
  const repeat = await projects.addPapers(1,loaded,[novel]);
  assert.equal(repeat.added,0);
  assert.equal(repeat.project.updatedAt,mixed.project.updatedAt);
  items.get(hidden[0].id).relatedItems=[];
  const unlinked=await projects.load(1,p.id);
  assert.equal(unlinked.selection.length,100);
  assert.equal((await projects.addPapers(1,unlinked,[hidden[0]])).paired,0);
});

test("追加现有项目保留并发新增，不重新建立已回收的项目", async () => {
  const { projects, a, b, c, add } = setup();
  const {project} = await projects.addPapers(1,{title:"测试"},[a,a]);
  assert.equal(project.selection.length,1);
  await projects.addPapers(1,project,[b]);
  const saved=await projects.addPapers(1,project,[c]);
  assert.equal(saved.project.selection.length,3);
  await assert.rejects(projects.addPapers(1,project,[add(9,2)]),/本库/);
  await projects.remove(1, project.id, saved.project.updatedAt);
  await assert.rejects(projects.addPapers(1,project,[b]),/已删除/);
});
