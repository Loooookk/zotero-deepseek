const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const scope = {};
runInNewContext(readFileSync(join(__dirname, "../content/preview.js"), "utf8"), scope);
const feedPreview = scope.DeepSeekPreview.create;

test("总结未闭合的正文与列表立即可读，跨片 Unicode 与转义恢复", () => {
  const feed = feedPreview();
  assert.equal(feed("正文如下\n"), undefined);
  assert.equal(feed('{"oneSen').oneSentence, undefined);
  assert.equal(feed('tence":"实').oneSentence, "实");
  assert.equal(feed('\\u9a').oneSentence, "实");
  assert.equal(feed('8c\\"x\\"\\n\ud83d').oneSentence, "实验\"x\"\n");
  assert.equal(feed('\udcda", "innovations":["甲').innovations[0], "甲");
  assert.equal(feed('乙","新').innovations[1], "新");
  assert.deepEqual(JSON.parse(JSON.stringify(feed('意"]}'))), {
    oneSentence: '实验"x"\n📚', innovations: ["甲乙", "新意"],
  });
});

test("表格逐行更新，不依赖对象或数组的结束符", () => {
  const feed = feedPreview();
  assert.equal(feed('{"overview":"比较","rows":[{"ref":1,"title":"森').rows[0].title, "森");
  const partial = feed('林"},{"ref":2, "method":"GI');
  assert.equal(partial.rows[0].title, "森林");
  assert.equal(partial.rows[1].method, "GI");
  assert.equal(feed('S"}]}').rows[1].method, "GIS");
});

test("围栏、引号、换行、花括号和科学计数法在任意分块处都能解码", () => {
  const obj = { overview: "前缀\"}、\\\n🧪", rows: [{ ref: 1, x: -1.2e-7, yes: true, no: false, v: null }], note: [] };
  const fence = String.fromCharCode(96).repeat(3);
  const raw = fence + "json\n" + JSON.stringify(obj) + "\n" + fence;
  for (let i = 0; i <= raw.length; i++) {
    const feed = feedPreview();
    feed(raw.slice(0, i));
    assert.deepEqual(JSON.parse(JSON.stringify(feed(raw.slice(i)))), obj);
  }
});

test("不执行文本，不污染原型，损坏的分块只保留已读字段", () => {
  const feed = feedPreview();
  const data = feed('{"__proto__":{"x":1},"oneSentence":"<script>test()</script>","bad":@');
  assert.equal(data.x, undefined);
  assert.equal(data.oneSentence, "<script>test()</script>");
  assert.equal(feed(',"oneSentence":"lost"}').oneSentence, data.oneSentence);
});
