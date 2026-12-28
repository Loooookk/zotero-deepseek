const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

function setup() {
  const papers = new Map();
  const sent = [];
  const collections = new Map();
  const win = { ZoteroPane: { getSelectedLibraryIDs: () => [1] } };
  const Zotero = {
    getMainWindow: () => win,
    Libraries: { userLibraryID: 1, get: id => ({ libraryType: id === 1 ? "user" : "group",
      name: String(id), waitForDataLoad() {} }) },
    Items: { get: id => papers.get(id), getAll: async () => [...papers.values()].filter(i => !i.parentItemID) },
    Collections: { get: id => collections.get(id) },
  };
  const sandbox = { Zotero, setTimeout, DeepSeekLibraryHistory: class {}, DeepSeekLibraryVectors: class {}, DeepSeekLibraryIndex: class {
    async scan(entries, { onDocument }) {
      for (const entry of entries) {
        onDocument?.({ ...entry, files: entry.pdfIDs.map(id => papers.get(id).record) });
      }
      return { total: entries.length, full: entries.filter(p => p.pdfIDs.length).length };
    }
  } };
  for (const file of ["library-rank", "library"]) {
    runInNewContext(readFileSync(join(__dirname, "../content", file + ".js"), "utf8"), sandbox);
  }
  const plugin = {
    selectedDeepItems: items => items,
    sources: { keyOf: p => p.libraryID + "-" + p.key },
    extract: {
      paperItem: p => p.parentItemID ? papers.get(p.parentItemID) : p,
      buildItemPayload: async p => ({ meta: { title: p.title, abstract: p.abstract || "" } }),
    },
    task() {
      return { lang: "zh", modelLabel: "local", usage: () => null, chat: async opts => {
        sent.push(opts);
        return "证据 [D1S1] [D1S2] [D2] [D1S99] [D99] [P2.4]";
      } };
    },
  };
  function paper(id, title, libraryID = 1) {
    const p = { id, libraryID, key: "KEY" + id, title, getField: () => title,
      isRegularItem: () => true, isPDFAttachment: () => false,
      getAttachments: () => [...papers.values()].filter(x => x.parentItemID === id).map(x => x.id) };
    papers.set(id, p);
    return p;
  }
  function attach(id, parent, text) {
    const pdf = { ...paper(id, "附件"), parentItemID: parent.id, attachmentModificationTime: 23,
      isPDFAttachment: () => true, isRegularItem: () => false };
    pdf.record = { key: plugin.sources.keyOf(pdf), sourceID: id, stamp: 23, name: "private-file-" + id,
      blocks: [{ id: "P1.1", text }, { id: "P1.2", text: "无关原文不可上传" }] };
    papers.set(id, pdf);
    return pdf;
  }
  const first = paper(1, "CaCl₂ 空气质量");
  const pdf = attach(11, first, "CaCl2 air quality measured by GIS");
  const supplement = attach(12, first, "CaCl2 supplementary results");
  const second = paper(2, "CaCl₂");
  second.abstract = "摘要信息";
  const excluded = paper(3, "Na₂SO₄ 无关条目");
  const group = paper(4, "CaCl₂ 群组未授权", 2);
  const trashed = paper(5, "CaCl2 回收站");
  trashed.deleted = true;
  const child = { libraryID: 1, id: 9, getChildItems: () => [first, second], getChildCollections: () => [] };
  const root = { libraryID: 1, id: 8, key: "ABC", name: "材料", getChildItems: () => [first],
    getChildCollections: () => [child] };
  collections.set(root.id, root);
  const lib = new sandbox.DeepSeekLibrary(plugin);
  const ctx = { items: [first, excluded], collectionTreeRows: [{ isCollection: () => true, ref: root }] };
  const config = lib.context(ctx, "library");
  return { lib, config, first, second, pdf, supplement, group, sent, root, collections, Zotero, win, paper, attach };
}

test("文库隔离、递归去重和显式选择附件，分类删除时不回退至整个文库", async () => {
  const { lib, config, first, group, root, supplement } = setup();
  assert.equal((await lib.papers(config, "library")).length, 3);
  assert.deepEqual(Array.from(await lib.papers(config, "collection"), p => p.itemID), [1, 2]);
  assert.deepEqual(Array.from(await lib.papers(config, "selection"), p => p.itemID), [1, 3]);
  assert.throws(() => lib.context({ items: [first, group] }, "selection"), /同一个/);
  const current = lib.context({ items: [supplement] }, "selection");
  assert.deepEqual([...(await lib.papers(current, "current"))[0].pdfIDs], [12]);
  root.deleted = true;
  await assert.rejects(lib.papers(config, "collection"), /分类/);
});

test("每次提问只发送候选证据，跨附件同页同段、摘要与无效编号分开处理", async () => {
  const { lib, config, sent } = setup();
  const opts = { config, scope: "library" };
  const query = "CaCl₂ 的空气质量";
  const local = await lib.scan({ ...opts, query });
  assert.equal(local.matched, 2);
  assert.equal(sent.length, 0);
  const response = await lib.ask({ ...opts, question: query });
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0].user, /无关|群组未授权|回收站|private-file-/);
  assert.match(sent[0].user, /\[D1S2\]/);
  assert.match(sent[0].user, /摘要信息/);
  assert.deepEqual([...response.cited], [1, 2]);
  const refs = lib.references(response.result);
  assert.equal(refs.get("D1S1").passage.sourceID, 11);
  assert.equal(refs.get("D1S2").passage.sourceID, 12);
  assert.equal(refs.get("D2").passage, undefined);
  assert.equal((response.answer.match(/未匹配来源/g) || []).length, 3);
  assert.match(lib.format(response), /文献 1 · 第 1 页/);
});

test("追问可沿用本范围的来源编号，未命中、过期、已取消均不调用模型", async () => {
  const { lib, config, sent, pdf } = setup();
  const opts = { config, scope: "library" };
  const query = "CaCl2";
  const source = await lib.scan({ ...opts, query });
  const history = [{ role: "user", content: query }, { role: "assistant", sources: source.hits }];
  const next = await lib.scan({ ...opts, query: "第二篇呢？", history });
  assert.deepEqual(Array.from(next.hits, h => h.number), [2]);
  await assert.rejects(lib.ask({ ...opts, question: "文献 9 的证据？", history }), /编号/);
  await assert.rejects(lib.ask({ ...opts, question: "abcneverfound" }), /未检索到/);
  await assert.rejects(lib.ask({ ...opts, question: query, signal: { aborted: true } }), /停止/);
  await assert.rejects(lib.ask({ ...opts, question: query, onSources: () => pdf.attachmentModificationTime++ }), /已修改/);
  assert.equal(sent.length, 0);
});

test("历史页码点击前重新检查 PDF 的归属和修改时间", async () => {
  const { lib, config, pdf } = setup();
  const hit = (await lib.scan({ config, scope: "library", query: "CaCl₂" })).hits[0];
  const original = hit.passages.find(p => p.sourceID === pdf.id);
  pdf.attachmentModificationTime++;
  await assert.rejects(lib.openPassage(hit, original), /变更/);
  pdf.deleted = true;
  await assert.rejects(lib.openPassage(hit, original), /归属/);
});

test("按年份区间、作者、期刊和标签合并筛选，缺失年份不混入指定年份", () => {
  const { lib } = setup();
  const doc = { date: "2025-03", creators: "Li, X.", publicationTitle: "Test Journal", tags: ["绿地", "GIS"] };
  const filter = { from: "2025", to: "2026", creators: "li", tags: "ＧＩＳ", publicationTitle: "journal" };
  const other = ["date", "creators", "tags", "publicationTitle"].map(name => ({ ...doc, [name]: "" }));
  assert.deepEqual(lib.filter([doc, ...other, { ...doc, date: "2024" }], filter), [doc]);
  assert.throws(() => lib.filter([doc], { ...filter, from: "2029" }), /年份/);
});

test("仅选 D2 后不发送第一篇的证据，附件或条目已变更时禁止提交", async () => {
  const { lib, config, pdf, sent, second } = setup();
  const opts = { config, scope: "library", question: "CaCl₂ 的空气质量" };
  const result = await lib.scan({ ...opts, query: opts.question });
  const selected = { ...result, hits: [result.hits[1]], manual: true };
  const answer = await lib.ask({ ...opts, selected });
  assert.deepEqual([...answer.cited], [2]);
  assert.match(sent[0].user, /\[D2\]/);
  assert.doesNotMatch(sent[0].user, /GIS|\[D1/);
  await assert.rejects(lib.ask({ ...opts, selected, question: "第一篇呢" }), /编号/);
  await assert.rejects(lib.ask({ ...opts, selected: { ...selected, hits: [] } }), /未检索到/);
  second.deleted = true;
  await assert.rejects(lib.ask({ ...opts, selected }), /不再符合/);
  second.deleted = false;
  pdf.attachmentModificationTime++;
  await assert.rejects(lib.ask({ ...opts, selected: result }), /已修改/);
  assert.equal(sent.length, 1);
});

test("锁定保留来源，追问支持五十以内中文编号，早期话题和近期回答不传旧引用", async () => {
  const { lib, config } = setup();
  const opts = { config, scope: "library" };
  const { hits } = await lib.scan({ ...opts, query: "CaCl2 空气质量" });
  const later = await lib.scan({ ...opts, query: "Na₂SO₄", locked: [hits[0]] });
  assert.equal(later.hits[0].key, hits[0].key);
  assert.equal(later.hits.length, 2);
  const sources = [23, 50].map(number => ({ number }));
  const history = Array.from({ length: 11 }, (_, i) => [
    { role: "user", content: "测试问题" + i + " [D9]" },
    { role: "assistant", content: "原回答" + i + " [D9S2]", sources },
  ]).flat();
  assert.deepEqual([...lib.retrieval("第二十三篇与第五十篇", history).focus], sources);
  assert.equal(lib.conversation(history, false).length, 2);
  const full = lib.conversation(history, true).join("\n");
  assert.match(full, /测试问题0/);
  assert.match(full, /原回答10/);
  assert.doesNotMatch(full, /\[D9|原回答6/);
});

test("范围菜单从当前文库递归读取分类路径，区分同名子分类且排除删除项和跨库项", async () => {
  const { lib, Zotero } = setup();
  const folders = [
    { key: "A", name: "生态环境" }, { key: "B", parentKey: "A", name: "GIS" },
    { key: "C", parentKey: "B", name: "2025" }, { key: "D", name: "生态" },
    { key: "E", parentKey: "D", name: "GIS" }, { key: "F", libraryID: 2, name: "群组" },
    { key: "G", name: "删除", deleted: true }, { key: "H", name: "遗留", parentKey: "G" },
  ];
  Zotero.Collections.getByLibrary = (...args) => {
    assert.deepEqual(args, [1, true, false]);
    return folders.map((c, i) => ({ libraryID: 1, id: i + 1, ...c }));
  };
  const rows = await lib.collectionRanges(1);
  assert.deepEqual(Array.from(rows, c => c.label), [
    "生态环境", "生态环境 / GIS", "生态环境 / GIS / 2025", "生态", "生态 / GIS",
  ]);
  assert.equal(rows[2].depth, 2);
});

test("切换分类保持原附件快照，按分类键核查失效和跨文库条目", async () => {
  const { lib, root, supplement } = setup();
  const source = lib.context({ items: [supplement], collectionTreeRows: [] }, "selection");
  const choice = { scope: "collection", label: root.name, folder: { id: root.id, key: root.key } };
  const cfg = lib.rangeConfig(source, choice);
  assert.equal(cfg.collectionID, root.id);
  assert.equal(cfg.collectionKey, root.key);
  assert.deepEqual(Array.from(await lib.papers(cfg, "collection"), p => p.itemID), [1, 2]);
  assert.equal(source.selected, "current");
  assert.deepEqual([...(await lib.papers(source, "current"))[0].pdfIDs], [12]);
  assert.match(source.scopes.find(s => s.id === "current").label, /当前 PDF/);
  root.libraryID = 2;
  assert.throws(() => lib.rangeConfig(source, choice), /分类/);
  root.libraryID = 1;
  root.key = "CHANGED";
  assert.throws(() => lib.rangeConfig(source, choice), /分类/);
  await assert.rejects(lib.papers(cfg, "collection"), /分类/);
});

test("任意多选只使用已确认条目，切换范围不会意外扩大跨库或删除后的选区", async () => {
  const { lib, first, second, group, config, win } = setup();
  const selection = [first, second].map(({ id, key }) => ({ id, key }));
  win.ZoteroPane.getSelectedItems = (ids, options) => {
    assert.equal(ids, false);
    assert.equal(options.libraryTabOnly, true);
    return [first, second];
  };
  assert.deepEqual(Array.from(lib.librarySelection(1), p => p.id), [1, 2]);
  assert.equal(lib.librarySelection(2).length, 0);
  const choose = items => lib.rangeConfig(config, { scope: "selection", label: "自选", selection: items });
  const custom = choose(selection);
  selection.pop();
  assert.deepEqual(Array.from(await lib.papers(custom, "selection"), p => p.itemID), [1, 2]);
  assert.deepEqual(Array.from(await lib.papers(config, "selection"), p => p.itemID), [1, 3]);
  assert.throws(() => choose([]), /选择/);
  assert.throws(() => choose([first, group]), /变化/);
  second.deleted = true;
  await assert.rejects(lib.papers(custom, "selection"), /变化/);
  assert.throws(() => choose([first, second]), /变化/);
});

test("补检在本机追加证据，保留旧编号、附件范围及原快照，并拒绝过期 PDF", async () => {
  const { lib, pdf, supplement, sent } = setup();
  pdf.record.blocks.push({ id: "P2.1", text: "Methods: the site was monitored for 2 h" });
  supplement.record.blocks.push({ id: "P2.2", text: "Methods: a second site was monitored for 80 h" });
  const config = lib.context({ items: [pdf] }, "selection");
  const scope = "current";
  const { hits: [hit] } = await lib.scan({ config, scope, query: "CaCl2" });
  const args = { config, scope, query: "监测时间 monitored", hit };
  const before = JSON.stringify(hit);
  const next = await lib.supplement(args);
  assert.equal(JSON.stringify(hit), before);
  assert.equal(next.number, hit.number);
  assert.deepEqual(next.passages.slice(0, hit.passages.length), hit.passages);
  assert.equal(next.passages[1].marker, "D1S2");
  assert.equal(next.passages[1].id, "P2.1");
  assert.ok(next.passages.every(p => p.sourceID === pdf.id));
  assert.deepEqual(await lib.supplement({ ...args, hit: next }), next);
  pdf.attachmentModificationTime++;
  await assert.rejects(lib.supplement(args), /修改/);
  assert.equal(sent.length, 0);
});

test("项目仅新增按明确选择的附件备料，无匹配时保留开头段落和缺正文的论文，不调用模型", async () => {
  const { lib, supplement, second, sent } = setup();
  const config = lib.context({ items: [supplement, second] }, "selection");
  const opts = { config, scope: "selection", query: "NoSuchKeyword" };
  await assert.rejects(lib.projectBatch(opts), /项目/);
  config.projectID = "test";
  await assert.rejects(lib.projectBatch({ ...opts, scope: "library" }), /项目/);
  await assert.rejects(lib.projectBatch({ ...opts, filters: { tags: "missing" } }), /筛选/);
  const result = await lib.projectBatch(opts);
  assert.equal(result.projectBatch, true);
  assert.equal(result.eligible, 2);
  assert.equal(result.hits.length, 2);
  const withPDF = result.hits.find(h => h.itemID !== second.id);
  assert.equal(withPDF.passages[0].sourceID, supplement.id);
  assert.ok(withPDF.passages.every(p => p.sourceID === supplement.id));
  assert.equal(result.hits.find(h => h.itemID === second.id).passages.length, 0);
  assert.equal(sent.length, 0);
});

test("手动勾选两篇后按编号临时缩小，下一次仍可指定另一篇", async () => {
  const { lib, config, sent } = setup();
  const opts = { config, scope: "library" };
  const selected = { ...await lib.scan({ ...opts, query: "CaCl2" }), manual: true };
  const first = await lib.ask({ ...opts, selected, question: "文献 2 是什么结果？" });
  assert.equal(first.result.hits.length, 1);
  assert.equal(first.result.checked.length, 2);
  assert.doesNotMatch(sent[0].user, /GIS/);
  assert.match(sent[0].user, /摘要信息/);
  const next = await lib.ask({ ...opts, selected: first.result, question: "文献 1 呢？" });
  assert.equal(next.result.hits[0].number, 1);
  assert.match(sent[1].user, /GIS/);
  assert.doesNotMatch(sent[1].user, /摘要信息/);
  const both = await lib.ask({ ...opts, selected: next.result, question: "比较两篇" });
  assert.equal(both.result.hits.length, 2);
  assert.equal(both.result.focused, false);
  assert.equal(both.result.checked, undefined);
});

test("全部模式覆盖筛选后的每一篇，含题录、无匹配正文和高序号附件，不因历史编号和锁定缩小", async () => {
  const { lib, config, sent, paper, attach } = setup();
  const sample = Array.from({ length: 140 }, (_, i) => {
    const p = paper(100 + i, i < 105 ? "GIS results" : "Background");
    p.date = i < 128 ? "2025" : "2018";
    return p;
  });
  attach(1000, sample[0], "Measurements");
  attach(1001, sample[126], "Different technique");
  attach(1002, sample[127], "GIS details");
  lib.plugin.extract.buildItemPayload = async p => ({ meta: { title: p.title, date: p.date } });
  const opts = { config, scope: "library", limit: 0, filters: { from: "2024" },
    query: "GIS 文献 1", history: [{ role: "assistant", sources: [{ number: 1, itemID: 100, key: "KEY100" }] }],
    locked: [{ itemID: 100, key: "KEY100" }] };
  const result = await lib.scan(opts);
  const { hits } = result;
  assert.equal(result.allFiltered, true);
  assert.equal(result.focused, false);
  assert.deepEqual([result.stats.total, result.eligible, result.matched, hits.length], [128, 128, 106, 128]);
  assert.deepEqual(Array.from(hits, h => h.itemID), sample.slice(0, 128).map(p => p.id));
  assert.equal(hits[0].opening, true);
  assert.ok(hits[0].score > 0);
  assert.equal(hits[120].sourceLabel, "仅题录");
  assert.equal(hits[120].score, 0);
  assert.equal(hits[126].opening, true);
  assert.equal(hits[126].score, 0);
  assert.match(hits[126].sourceLabel, /PDF 开头/);
  assert.equal(hits[127].passages[0].marker, "D128S1");
  assert.equal(lib.references(result).get("D128S1").passage.sourceID, 1002);
  assert.equal(await lib.validate(config, "library", hits, undefined, opts.filters), hits);
  assert.ok(hits.every(h => !("files" in h)));
  sample[127].date = "2018";
  await assert.rejects(lib.validate(config, "library", hits, undefined, opts.filters), /筛选/);
  assert.equal(sent.length, 0);
});

test("空问题可以明确准备全部，建索引仍不生成来源，普通模式不接受无关键词检索", async () => {
  const { lib, config, sent } = setup();
  const opts = { config, scope: "library", limit: 0 };
  const index = await lib.scan(opts);
  assert.equal(index.hits.length, 0);
  assert.equal(index.allFiltered, false);
  for (const mode of ["hybrid", "keyword", "semantic"]) {
    const all = await lib.scan({ ...opts, allFiltered: true, mode });
    assert.equal(all.hits.length, 3);
    assert.equal(all.matched, 0);
    assert.equal(all.hits[0].opening, true);
    assert.equal(all.hits[1].sourceLabel, "仅摘要与题录");
  }
  const generic = { ...opts, query: "请汇总这些论文的实验结果" };
  assert.equal((await lib.scan(generic)).hits.length, 3);
  await assert.rejects(lib.scan({ ...generic, limit: 10 }), /具体研究术语/);
  await assert.rejects(lib.scan({ ...generic, signal: { aborted: true } }), /已停止/);
  for (const limit of [-1, 1.2, "0", NaN, Infinity]) await assert.rejects(lib.scan({ ...generic, limit }), /篇数/);
  assert.equal(sent.length, 0);
});

test("自定义数量和项目增量均支持上百篇，逐篇分析不能走普通问答单次请求", async () => {
  const { lib, paper, sent } = setup();
  const items = Array.from({ length: 145 }, (_, i) => paper(101 + i, "GIS " + i));
  const config = { ...lib.context({ items }, "selection"), projectID: "demo" };
  const opts = { config, scope: "selection", query: "GIS" };
  for (const [limit, n] of [[undefined, 50], [5, 5], [101, 101], [0, 145], [5000, 145]]) {
    const result = await lib.projectBatch({ ...opts, limit });
    assert.deepEqual([result.hits.length, result.eligible, result.matched], [n, 145, n]);
    assert.equal(result.hits.at(-1).number, n);
    assert.equal(result.allFiltered, limit === 0);
  }
  const local = await lib.scan({ ...opts, limit: 133 });
  assert.deepEqual([local.hits.length, local.eligible, local.matched], [133, 145, 145]);
  const ask = { ...opts, question: "GIS" };
  const small = { ...local, hits: [local.hits.at(-1)] };
  for (const override of [{ limit: 120 }, { limit: 120, selected: small }, { limit: 0 },
    { selected: local }, { selected: { ...small, allFiltered: true } }]) {
    await assert.rejects(lib.ask({ ...ask, ...override }), /逐篇研究/);
  }
  assert.equal(sent.length, 0);
  await lib.ask({ ...ask, selected: small });
  assert.equal(sent.length, 1);
  assert.match(sent[0].user, /\[D133\]/);
  assert.doesNotMatch(sent[0].user, /\[D132\]/);
});

test("阿拉伯数字、中文序号和引文都可追问高位来源", () => {
  const { lib } = setup();
  const sources = [125, 1040, 4569].map(number => ({ number }));
  const history = [{ role: "assistant", sources }];
  for (const q of ["文献 125、文献 1040 和第4569篇", "第一百二十五篇与第一千零四十篇、第四千五百六十九篇",
    "[D125S1][D1040S2][D4569]"]) {
    assert.deepEqual([...lib.retrieval(q, history).focus], sources);
  }
  assert.throws(() => lib.retrieval("文献 999", history), /编号/);
  assert.equal(lib.retrieval("文献 2024 年发表的有哪些？", history).focus.length, 0);
});

test("项目问答跨 98 篇保留未匹配者，预览取消零发送，确认后一次问答，手动范围仍受限", async () => {
  const { lib, paper, sent } = setup();
  const items = Array.from({ length:98 }, (_,i)=>paper(201+i,i===0?"GIS specific":"Other subject "+i));
  const config = { ...lib.context({ items },"selection"), projectID:"demo" };
  const base = { config, scope:"selection", question:"GIS",limit:0 };
  await assert.rejects(lib.ask({...base,confirmProject:({hits})=>{assert.equal(hits.length,98);return false}}),/取消/);
  assert.equal(sent.length,0);
  const reply=await lib.ask({...base,confirmProject:({hits,chars})=>{
    assert.equal(hits.length,98);assert.ok(chars>100);assert.equal(sent.length,0);return true;
  }});
  assert.equal(reply.result.hits.length,98);
  assert.equal(sent.length,1);
  assert.equal(new Set(sent[0].user.match(/\[D\d+\]/g)).size,98);
  assert.match(sent[0].user,/Other subject 97/);
  const subset={...reply.result,hits:reply.result.hits.slice(0,3),manual:true};
  await lib.ask({...base,selected:subset,confirmProject:({hits})=>hits.length===3});
  assert.equal(sent.length,2);
  assert.doesNotMatch(sent[1].user,/\[D4\]/);
  await assert.rejects(lib.ask({...base,selected:{...subset,manual:false},confirmProject:()=>true}),/来源范围/);
  await assert.rejects(lib.ask({...base,scope:"library",confirmProject:()=>true}),/逐篇研究/);
  assert.equal(sent.length,2);
  assert.throws(()=>lib.projectEvidence(Array(500).fill(reply.result.hits[0])),/逐篇分析/);
});
