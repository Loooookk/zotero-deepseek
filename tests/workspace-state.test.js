const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const script = fs.readFileSync(join(__dirname, "../content/workspace-state.js"), "utf8");
function setup(file) {
  let fail = false;
  const writes = [], errors = [];
  const env = { setTimeout, clearTimeout, PathUtils: { join },
    IOUtils: {
      async exists() { return !!file; }, async readJSON() { return JSON.parse(file); },
      async makeDirectory() {},
      async writeJSON(path, value, options) {
        assert.equal(options.tmpPath, path + ".tmp");
        if (fail) throw new Error("test disk full");
        file = JSON.stringify(value); writes.push(file);
      },
    },
    Zotero: { DataDirectory: { dir: "/test" }, logError(e) { errors.push(e); },
      Libraries: { get() { return { async waitForDataLoad() {} }; } },
      Items: { getByLibraryAndKey(libraryID,key) { return { key, libraryID, id: 427 }; } } },
  };
  runInNewContext(script, env);
  return { writes, errors, fail: value => { fail = value; }, open: () => new env.DSWorkspaceState().init() };
}
test("独立附件、分支、文库与追踪草稿跨重启恢复，清空只影响原键，凭据不会落盘", async () => {
  const disk = setup(), w = await disk.open();
  const draft = { title: "test", items: ["hi"], nested: { keys: { oa: "SECRET" }, oaKey: "SECRET", model: { token: "SECRET" } } };
  w.set("tracker/1", draft);
  w.set("paper/1-ABCD/2/draft", "草稿");
  w.set("paper/1-ABCD/3/draft", "分支");
  draft.items[0] = "changed";
  w.get("tracker/1").items.length = 0;
  await w.flush();
  assert.equal(disk.writes.length, 1);
  assert.ok(!disk.writes[0].includes("SECRET"));
  const fresh = await disk.open();
  assert.equal(fresh.get("tracker/1").items[0], "hi");
  assert.equal(fresh.get("paper/1-ABCD/2/draft"), "草稿");
  assert.equal(fresh.get("paper/2-ABCD/2/draft",""), "");
  fresh.set("paper/1-ABCD/2/draft", null);
  await fresh.flush();
  const latest = await disk.open();
  assert.equal(latest.get("paper/1-ABCD/2/draft"), undefined);
  assert.equal(latest.get("paper/1-ABCD/3/draft"), "分支");
});

test("损坏、重复键、未来版本保留原文件，磁盘写入失败可以重试", async () => {
  for (const old of ["{", '{"version":2,"entries":[]}', '{"version":1,"entries":[["a",1],["a",2]]}']) {
    const disk=setup(old), w=await disk.open();
    w.set("x",1); await w.flush();
    assert.equal(disk.writes.length,0);
    assert.equal(disk.errors.length,1);
  }
  const disk=setup(), w=await disk.open();
  disk.fail(true); w.set("a",1); await assert.rejects(w.flush());
  disk.fail(false); w.set("a",2); await w.flush();
  assert.equal((await disk.open()).get("a"),2);
});

test("优先显式打开的文献，按条目键重定位原项目子集，不扩大范围或跨库带入", async () => {
  const disk=setup(), w=await disk.open(), project = { id:"pj", title:"PtBi2", libraryID:1, selection:[{key:"A"},{key:"B"}] };
  const plugin={ projects:{async load(){return project;}}, library:{rangeConfig(base, target){return {...base,...target};}} };
  w.saveRange({libraryID:1,projectID:"pj",selection:[{key:"A",id:2}]}, "current");
  await w.flush();
  const next=await disk.open(), base={libraryID:1,selected:"library"};
  assert.equal(await next.resumeRange({...base,libraryID:2},plugin),undefined);
  assert.equal(await next.resumeRange({...base,selected:"selection"},plugin),undefined);
  const restored=await next.resumeRange(base,plugin);
  assert.equal(restored.config.projectID,"pj");
  assert.equal(restored.config.selection.length,1);
  assert.equal(restored.config.selection[0].id,427);
  project.selection.shift();
  await assert.rejects(next.resumeRange(base,plugin));
});
