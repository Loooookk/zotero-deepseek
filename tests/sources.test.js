const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

function setup() {
  const pdf = {
    id: 15, libraryID: 1, key: "TESTPDF1", attachmentModificationTime: 50,
    isPDFAttachment: () => true,
  };
  const parent = {
    id: 14, isPDFAttachment: () => false, isRegularItem: () => true, getAttachments: () => [15],
  };
  const second = { ...pdf, id: 16, key: "TESTPDF2" };
  const sandbox = {
    setTimeout, clearTimeout,
    Zotero: {
      Items: { get: id => id === 15 ? pdf : id === 16 ? second : parent },
      Libraries: { get: () => ({ libraryType: "user" }) },
      PDFWorker: {}, debug() {},
    },
    DeepSeekExtract: {
      buildItemPayload: async () => ({ meta: { title: "Test" } }),
      getFulltext: async () => "cached", truncate: text => text, maxCharsFor: () => 80000,
    },
  };
  for (const file of ["sources", "citations"]) {
    runInNewContext(readFileSync(join(__dirname, "../content", file + ".js"), "utf8"), sandbox);
  }
  return { pdf, second, parent, worker: sandbox.Zotero.PDFWorker, sources: sandbox.DeepSeekSources,
    citations: sandbox.DeepSeekCitations };
}

const sample = { text: "First page\fSecond page", extractedPages: 2, totalPages: 2 };

test("仅对页数与分隔符一致的 PDF 建立定位表，保留中间空页", () => {
  const { sources } = setup();
  assert.equal(sources.splitPages({ ...sample, totalPages: 3 }), null);
  assert.equal(sources.splitPages({ ...sample, text: "missing form feed" }), null);
  assert.deepEqual(Array.from(sources.indexPages(["A", "", "B"]), b => b.id), ["P1.1", "P3.1"]);
});

test("父条目与 PDF 共用缓存，文件修改会使缓存失效", async () => {
  const { sources, worker, pdf, parent } = setup();
  let calls = 0;
  worker.getFullText = async () => { calls++; return sample; };
  const [a, b] = await Promise.all([sources.read(parent, "qa"), sources.read(pdf, "qa")]);
  assert.equal(a.fulltext, "[P1.1] First page\n[P2.1] Second page");
  assert.equal(a.key, b.key);
  assert.equal(a.sourceID, pdf.id);
  assert.equal(calls, 1);
  pdf.attachmentModificationTime++;
  await sources.read(pdf, "summary");
  assert.equal(calls, 2);
});

test("缺少可靠分页、读取失败和超时不会生成伪页码", async () => {
  const { sources, worker, pdf } = setup();
  worker.getFullText = async () => ({ ...sample, text: "Plain" });
  assert.equal((await sources.read(pdf, "qa")).fulltext, "Plain");
  sources.clear();
  worker.getFullText = async () => { throw Error("missing file"); };
  const cached = await sources.read(pdf, "summary");
  assert.equal(cached.fulltext, "cached");
  assert.equal(cached.blocks.length, 0);
  worker.getFullText = () => new Promise(() => {});
  assert.equal((await sources.read(pdf, "qa", 5)).fulltext, "cached");
  const controller = new AbortController();
  const pending = sources.read(pdf, "qa", 5000, controller.signal);
  controller.abort();
  assert.equal((await pending).blocks.length, 0);
});

test("长文有字数限制，保留首尾和命中关键词的中间段落", () => {
  const { sources } = setup();
  const pages = Array.from({ length: 30 }, (_, i) => "a".repeat(430) + (i === 14 ? " GIS" : ""));
  const blocks = sources.select(sources.indexPages(pages), 3000, "what about GIS?");
  const ids = blocks.map(b => b.id);
  assert.ok(ids.includes("P1.1") && ids.includes("P15.1") && ids.includes("P30.1"));
  assert.ok(blocks.map(b => "[" + b.id + "] " + b.text).join("\n").length <= 3000);
});

test("只接受本次提供的 ID，拒绝编造的、跨附件的和没有引用表的跳转", async () => {
  const { sources, citations, worker, pdf } = setup();
  worker.getFullText = async () => sample;
  const context = await sources.read(pdf, "qa");
  const text = "[P2.1] [P99.1] [P2.1]";
  const refs = citations.collect(text, context);
  assert.equal(refs.length, 1);
  assert.equal(refs[0].text, "Second page");
  assert.match(citations.format(text, refs, pdf.id, true), /zotero:\/\/open-pdf\/library\/items\/TESTPDF1\?page=2/);
  assert.match(citations.format(text, refs, pdf.id), /未匹配原文/);
  assert.doesNotMatch(citations.format(text, refs, 99, true), /href/);
  assert.equal(citations.format(text, undefined, pdf.id), text);
});

test("全文模式复用分页提取并带回普通问答预算以外的段落", async () => {
  const { sources, worker, pdf } = setup();
  let calls = 0;
  const pages = Array.from({ length: 260 }, (_, i) => "page " + (i + 1) + " " + "x".repeat(400));
  worker.getFullText = async () => {
    calls++;
    return { text: pages.join("\f"), totalPages: 260, extractedPages: 260 };
  };
  const quick = await sources.read(pdf, "qa");
  const full = await sources.read(pdf, "full");
  assert.ok(quick.fulltext.length <= 80000);
  assert.ok(full.fulltext.length > 100000);
  assert.equal(full.blocks.length, pages.length);
  assert.equal(full.blocks[160].text, pages[160]);
  assert.equal(calls, 1);
});

test("同页码多文献笔记分别指向正确附件，拒绝文献序号与附件对调", async () => {
  const { sources, worker, citations, pdf, second } = setup();
  worker.getFullText = async id => ({ ...sample, text: "PDF " + id + "\fSecond page" });
  const text = "[D1P1.1] [D2P1.1] [D3P1.1] [P1.1]";
  const refs = [
    ...citations.collect(text, await sources.read(pdf, "full"), "D1"),
    ...citations.collect(text, await sources.read(second, "full"), "D2"),
  ];
  assert.deepEqual(refs.map(r => r.text), ["PDF 15", "PDF 16"]);
  const html = citations.format(text, refs, [pdf.id, second.id], true);
  assert.ok(html.includes('TESTPDF1?page=1">〔PDF 文献 1 · 第 1 页〕'));
  assert.ok(html.includes('TESTPDF2?page=1">〔PDF 文献 2 · 第 1 页〕'));
  assert.equal((html.match(/未匹配原文/g) || []).length, 2);
  assert.doesNotMatch(citations.format(text, refs, [second.id, pdf.id], true), /href/);
});

test("对齐分行原文、连字与组合音标，无法唯一命中时不高亮", () => {
  const { citations } = setup();
  const chars = Array.from("ﬁleé", (c, i) => ({ c, lineBreakAfter: i === 1, rect: [i, 2, i + 1, 3] }));
  const hit = citations.positionFor(chars, "file e\u0301", 2);
  assert.equal(hit.pageIndex, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(hit.rects)), [[0, 2, 2, 3], [2, 2, 4, 3]]);
  assert.equal(citations.positionFor(chars, "absent", 0), null);
  assert.equal(citations.positionFor(chars.concat(chars), "fil", 0), null);
});

test("连续、并列和简写段号逐个核验，同一页的多段可分别跳转", () => {
  const { citations, pdf } = setup();
  const blocks = [2, 3, 4].map(n => ({ id: "P19." + n, text: "段落 " + n }));
  for (const text of ["[P19.2–4]", "[P19.2—P19.4]", "[P19.2, P19.3、4]", "[P19.2-3；P19.4]"]) {
    const refs = citations.collect(text, { blocks, key: "1-" + pdf.key, stamp: 50 });
    assert.equal(refs.length, 3);
    assert.equal((citations.format(text, refs, pdf.id, true).match(/page=19/g) || []).length, 3);
  }
  assert.equal(citations.expand("[D1P19.2–3,D2P7.1]"), "[D1P19.2][D1P19.3][D2P7.1]");
  assert.equal(citations.expand("[D2S2–4, D6]", "library"), "[D2S2][D2S3][D2S4][D6]");
  assert.equal(citations.expand("[I1T1–2、I2]", "vision"), "[I1T1][I1T2][I2]");
  assert.equal(citations.expand("[1-4] [P1] [NaCl]"), "[1-4] [P1] [NaCl]");
});

test("跨页、跨附件、倒序和过长区间不猜测，区间中的缺号永不产生假链接", () => {
  const { citations, pdf } = setup();
  const source = { key:"1-" + pdf.key, stamp:50, blocks: [{ id:"P19.2", text:"x" }, { id:"P19.4", text:"y" }] };
  const text = "[P19.2–4]";
  const html = citations.format(text, citations.collect(text, source), pdf.id, true);
  assert.equal((html.match(/href/g) || []).length, 2);
  assert.match(html, /未匹配原文/);
  for (const literal of ["[P19.2–P20.3]","[D1P19.2-D2P19.4]", "[P19.4-2]","[P19.2-90000]"]) {
    assert.equal(citations.collect(literal, source).length, 0);
    assert.match(citations.expand(literal), /未匹配/);
  }
});

test("三位以上文献号支持连续、并列和简写编号，异常超长区间仍拒绝展开", () => {
  const { citations } = setup();
  assert.equal(citations.expand("[D4569S2–3, D4580]", "library"), "[D4569S2][D4569S3][D4580]");
  assert.equal(citations.expand("[D4569P9.2–3]"), "[D4569P9.2][D4569P9.3]");
  assert.equal(citations.expand("[D100–D203]", "library").match(/\[D/g).length, 104);
  assert.match(citations.expand("[D1–D9007199254740992]", "library"), /未匹配/);
});
