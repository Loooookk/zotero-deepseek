const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const env = {};
runInNewContext(readFileSync(join(__dirname, "../content/windows/workspace.js"), "utf8"), env);
const { limit, filters } = env.ZDSWorkspace;

test("固定候选和自定义上限共存，只有明确选择全部才返回 0", () => {
  for (const n of [5, 10, 12, 20, 50]) assert.equal(limit(String(n), "891"), n);
  for (const n of [1, 7, 49, 50, 51, 73, 297, 4569, 16285]) assert.equal(limit("custom", String(n)), n);
  assert.equal(limit("0", "77"), 0);
  for (const bad of ["", "0", "00", "   ", undefined, "-1", "3.2", "1e2", "cat", "Infinity", "2147483648"]) {
    assert.equal(limit("custom", bad), null);
  }
});

test("范围说明包含年份、作者、期刊和标签，篇数不作为匹配条件", () => {
  assert.deepEqual(Array.from(filters({limit: 0})), []);
  assert.deepEqual(Array.from(filters({from: "2024", to: "2025", creators: "Lee",
    publicationTitle: "Nature", tags: "GIS"})), ["2024–2025 年", "作者 Lee", "期刊 Nature", "标签 GIS"]);
});
