const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

const env = {};
runInNewContext(readFileSync(join(__dirname, "../content/tracker-match.js"), "utf8"), env);
const Match = env.DSTrackerMatch;
const seed = {
  title: "Superconducting arcs",
  abstract: "Angle-resolved photoemission spectroscopy on t-PtBi₂. Fermi arcs in a Weyl semimetal.",
  authors: ["Kuibarov, Andrii", "Sergey Borisenko"], arxiv: "2305.02900v2",
  doi: "10.1038/s41586-023-06977-7",
};
const article = (title, extras) => ({ title, abstract: "An unrelated abstract.", ...extras });

test("从已发表题录生成材料、研究问题、方法、作者及独立联网查询，不混入项目名或私有进展", () => {
  const local = { title: "Private FeSe study", abstract: "SECRET phrase", notes: "SECRET",
    authors: ["Private User"], doi: "not-a-doi" };
  const profile = Match.suggest([{ ...seed, plan: "SECRET", goal: "SECRET", progress: "SECRET" }, local], "私有临时课题 MoTe₂");
  assert.match(profile.materials, /PtBi2/);
  assert.match(profile.materials, /FeSe/);
  assert.match(profile.methods, /ARPES/);
  assert.match(profile.topics, /Fermi arcs/);
  assert.match(profile.authors, /Andrii Kuibarov/);
  assert.match(profile.queries, /PtBi2/);
  assert.match(profile.queries, /Fermi arcs/i);
  assert.doesNotMatch(profile.queries, /private|secret|FeSe|MoTe|临时|课题|私有/i);
  assert.equal(Match.suggest([local], "Private Search").queries, "");
  assert.equal(Match.suggest([]).queries, "");
  assert.ok(Match.suggest([{ ...seed, doi: "" }]).queries);
});

test("题名和摘要都没有材料名的理论论文可由物理问题找到，技术缩写和英文全称双向匹配", () => {
  const match = Match.compile(Match.suggest([seed]), [seed]);
  const result = match(article("Phonon-mediated intrinsic topological superconductivity in Fermi arcs"));
  assert.equal(result.protected, false);
  assert.ok(["high", "related"].includes(result.level));
  assert.match(result.reasons.join(), /Fermi arcs/i);
  for (const [method, title] of [
    ["ARPES", "Angle-resolved photoemission spectroscopy of alloys"],
    ["角分辨光电子能谱", "Laser ARPES measurements"],
    ["scanning tunneling microscopy", "STM study"],
  ]) {
    assert.equal(Match.compile({ methods: method })(article(title)).level, "related");
  }
  assert.equal(Match.compile({ methods: "ARPES" })(article("Sharpest peaks")).level, "archive");
});

test("化学式归一化并保留严格边界；材料命中不能被排除项丢弃", () => {
  const match = Match.compile({ materials: "PtBi2", exclude: "电催化" });
  for (const label of ["PtBi₂", "t-PtBi2", "PtBi$_{2}$", "PtBi\\textsubscript{2}",
    "{\\rm PtBi_2}", "Pt Bi 2", "PtBi<sub>2</sub>"]) {
    const row = match(article("电催化", { abstract: label }));
    assert.equal(row.protected, true, label);
    assert.equal(row.level, "related", label);
    assert.match(row.reasons.join(), /排除词/);
  }
  for (const label of ["PtBi", "PtBi20", "PtBi3", "Pt2Bi", "PtBi2Se", "InPtBi2", "PtBi2.5"]) {
    assert.equal(match(article(label)).protected, false, label);
  }
});

test("引用命中限本项目，兼容 DOI 链接与预印本版本；没有摘要也强保留", () => {
  const match = Match.compile({ exclude: "Other" }, [seed]);
  for (const id of [seed.doi.toUpperCase(), "https://doi.org/" + seed.doi, "arXiv:2305.02900v3",
    "10.48550/arXiv.2305.02900"]) {
    const row = match({ title: "Other", citedSeed: id });
    assert.equal(row.protected, true, id);
    assert.equal(row.level, "related");
    assert.match(row.reasons.join(), /缺少摘要/);
  }
  assert.equal(match(article("Other", { references: ["DOI:" + seed.doi] })).protected, true);
  const both = match(article("New paper", { references: [seed.doi, seed.arxiv] }));
  assert.match(both.reasons[0], /1 篇/);
  assert.equal(Match.compile({ cites: seed.doi })(article("New paper", { citedSeed: seed.doi })).protected, true);
  assert.equal(match(article("Other", { citedSeed: "10.1234/unrelated" })).protected, false);
  assert.equal(Match.compile({}, [])(article("Other", { citedSeed: seed.doi })).protected, false);
});

test("中文课题、本机私有进展和团队姓名独立匹配，私有原文不出现在理由里", () => {
  const match = Match.compile({ goal: "准备研究能隙节点", progress: "发现表面超导", plan: "验证第一批晶体",
    authors: "Andrii Kuibarov\n钟明" });
  const result = match(article("Nodal gap in the proposed material"));
  assert.equal(result.level, "related");
  assert.doesNotMatch(result.reasons.join(), /节点|晶体|超导/);
  assert.equal(match(article("Misc", { authors: ["Kuibarov, Andrii"] })).category, "团队动态");
  assert.equal(match(article("Misc", { authors: ["钟明"] })).category, "团队动态");
  assert.equal(match(article("Misc", { authors: ["Other Kuibarov"] })).level, "archive");
  const cn = Match.suggest([{ title: "城市绿地的热岛效应", doi: "10.1234/urban" }]);
  assert.equal(Match.compile(cn)(article("Urban green spaces and heat islands")).level, "related");
});

test("仅凭语义也能召回；无摘要、输入异常、无信号与转义字面量", () => {
  const match = Match.compile({ topics: "C++\n.*\n(a+)+" });
  assert.equal(match(article("LLM"), 0.7).level, "related");
  assert.equal(match(article("LLM"), 0.45).level, "review");
  for (const bad of [0, 1.2, NaN, Infinity, -1]) assert.equal(match(article("LLM"), bad).level, "archive");
  assert.equal(match({ title: "LLM" }).level, "review");
  assert.equal(match(article("C++ implementations")).level, "related");
  assert.equal(match(article("aaaa")).level, "archive");
});

test("交叉留组排除同一工作多个版本，题名和预先记录引用不能泄漏；只有相关及以上计入命中", () => {
  const other = article("山地交通基础设施", { doi: "10.1234/roads", citedSeed: seed.doi });
  const preprint = { ...seed, doi: "", arxiv: "2305.02900v1" };
  const published = { ...seed, title: "Evidence of superconducting Fermi arcs", arxiv: "" };
  const duplicate = { ...published, doi: "", arxiv: "" };
  const versions = [preprint, published, duplicate, seed];
  assert.equal(Match.backtest(versions).total, 0);
  const independent = Match.backtest([...versions, other], "山地交通基础设施 PtBi2");
  assert.equal(independent.total, 2);
  assert.equal(independent.found, 0);
  const same = Match.backtest([seed, article("New measurements of PtBi2 surface superconductivity")]);
  assert.equal(same.total, 2);
  assert.equal(same.found, 2);
  assert.ok(same.high >= 1);
  assert.equal(same.results.every(row => row.found && row.reasons.length), true);
});

// 历史题名回放只验证题名分流，不能估算在线数据库覆盖率或漏检率。
test("PtBi₂ 示例七篇题名逐折留出，含标题没有化学式的费米弧理论工作", () => {
  const titles = [
    "Superconducting Arcs",
    "Measuring superconducting arcs by ARPES",
    "Topography of Fermi Arcs in t-PtBi$_2$ Using High Resolution Angle-resolved Photoemission Spectroscopy",
    "Ginzburg-Landau theory for unconventional surface superconductivity in PtBi$_2$",
    "Phonon-driven nodal surface superconductivity of Fermi arcs",
    "Surface superconductivity in the topological Weyl semimetal t-PtBi$_2$",
    "Phonon-mediated intrinsic topological superconductivity in Fermi arcs",
  ];
  const replay = Match.backtest(titles.map(title => ({ title })));
  assert.equal(replay.total, titles.length);
  assert.equal(replay.found, titles.length);
  assert.equal(replay.high, 0, "无摘要不能声称高度相关");
});

test("同一个材料词同时出现在多个字段时保留题录，避免把无主题交集的工作推为高度相关",()=>{
  const match=Match.compile({materials:"PtBi₂",topics:"Fermi arc\nsuperconductivity",queries:"PtBi2\nFermi arc superconductivity",methods:"ARPES",goal:"PtBi₂"});
  const other=match(article("Electronic transport in PtBi2",{abstract:"The electrical transport of PtBi2."}),0.9);
  assert.equal(other.protected,true);
  assert.equal(other.level,"related");
  assert.equal(match(article("ARPES of PtBi2 Fermi arcs",{abstract:"Analysis of the Fermi arcs."})).level,"high");
});

const pinned = { forceEnabled: true, forceTerms: "PtBi2\nBi2Pt\nplatinum dibismuthide\n二铋化铂" };

test("强制追踪只使用显式公开行，忽略空行、纯符号和重复行，保留不同检索写法", () => {
  const profile = { ...pinned, forceTerms: " PtBi2 \r\n\n PtBi₂ \r\nPtBi2\n.*\nBi2Pt\n A, B \n",
    materials: "Private", progress: "Private", topics: "Private", fulltext: "PtBi", queries: "PtBi" };
  assert.deepEqual(Array.from(Match.forceTerms(profile)), ["PtBi2", "PtBi₂", "Bi2Pt", "A, B"]);
  assert.deepEqual(Array.from(Match.forceTerms({ ...profile, forceEnabled: false })), []);
  assert.deepEqual(Array.from(Match.forceTerms({ forceTerms: "PtBi2" })), []);
  for (const empty of [null, "", "\r\n ", [], 1]) {
    assert.equal(Match.forceMatch({ ...pinned, forceTerms: empty })(article("PtBi2")), null);
  }
  assert.deepEqual(Match.compile({ forceEnabled: false, forceTerms: "PtBi2" })(article("PtBi2")),
    Match.compile({})(article("PtBi2")));
});

test("PtBi₂ 强制追踪覆盖下标、公式标记、分词、大小写和相名前缀，排除近似配比", () => {
  const match = Match.forceMatch(pinned);
  for (const term of ["PtBi2", "PtBi₂", "PtBi 2", "Pt Bi 2", "ptbi2", "PTBI2", "PtBi&#8322;",
    "PtBi&#x2082;", "PtBi$_{2}$", "PtBi\\textsubscript{2}", "PtBi<sub>2</sub>", "PtBi\\(_{2}\\)",
    "t-PtBi2", "γ−PtBi₂", "ＰｔＢｉ２", "\\(\\mathrm{PtBi}_{2}\\)", "({\\rm PtBi_2})",
    "<mml:msub><mml:mi>PtBi</mml:mi><mml:mn>2</mml:mn></mml:msub>"]) {
    const hit = match({ title: "（" + term + "）的实验" });
    assert.equal(hit?.confirmed, true, term);
    assert.equal(hit.terms[0], "PtBi2", term);
    assert.deepEqual(Array.from(hit.fields), ["标题"]);
  }
  for (const other of ["PtBi", "PtBi20", "PtBi₂₀", "PtBi3", "Pt2Bi", "PtBi2Se", "InPtBi2", "PtBi2.5",
    "Bi2PtO4", "PtBi$_{2.7}$", "XPtBi₂", "PtBi<sub>20</sub>"]) {
    assert.equal(match(article(other)), null, other);
  }
  const literal = Match.forceMatch({ ...pinned, forceFormula: false });
  assert.equal(literal(article("PtBi₂")), null);
  assert.equal(literal(article("Pt Bi 2")), null);
  assert.equal(literal(article("PTBI2")).confirmed, true);
  assert.equal(match(article("Pt Bi 2")).confirmed, true);
  assert.equal(match(article("基于二铋化铂的材料")).terms[0], "二铋化铂");
  assert.equal(match(article("Platinum  dibismuthide")).terms[0], "platinum dibismuthide");
  assert.equal(match(article("Bi₂Pt")).terms[0], "Bi2Pt");
});

test("关键词精确命中独立保留，缺摘要或降权均不影响高优先级", () => {
  const settings = { ...pinned, topics: "Fermi arcs", methods: "ARPES", exclude: "electrocatalysis" };
  const match = Match.compile(settings);
  const example = { title: "PtBi₂ electrocatalysis" };
  for (const score of [0, NaN, 0.9]) {
    const result = match(example, score);
    assert.ok(result.score >= 95 && result.score <= 100);
    assert.equal(result.level, "high");
    assert.equal(result.category, "关键词命中");
    assert.equal(result.protected, true);
    assert.equal(result.force.confirmed, true);
    assert.equal(result.force.indexOnly, false);
    assert.match(result.reasons[0], /强制追踪.*PtBi2.*标题/);
    assert.match(result.reasons.join(), /缺少摘要/);
    assert.doesNotMatch(result.reasons.join(), /已降低/);
  }
  const other = article("General study");
  assert.deepEqual(match(other), Match.compile({ ...settings, forceEnabled: false })(other));
  // 来源词、作者、私有研究计划、非文章内容和 AI 输出不构成本机文本证据。
  assert.equal(match({ title: "Title", authors: ["PtBi2"], sources: ["PtBi2"], ai: "PtBi2",
    journal: "PtBi2", notes: "PtBi2" }).force, undefined);
});

test("四种匹配范围分别生效，记录每个关键词及字段一次，不保存用户正文", () => {
  const p = { title: "PtBi2", abstract: "Study of 二铋化铂", keywords: ["Bi2Pt", "Bi₂Pt", "Other"],
    fulltextSnippets: ["x".repeat(220) + " PtBi₂ " + "b".repeat(220)] };
  const hit = Match.forceMatch(pinned)(p);
  assert.deepEqual(Array.from(hit.fields), ["标题", "摘要", "关键词", "正文片段"]);
  assert.deepEqual(Array.from(hit.terms), ["PtBi2", "二铋化铂", "Bi2Pt"]);
  assert.equal(hit.hits.length, 4);
  assert.ok(hit.hits.slice(0, 3).every(h => h.excerpt.length <= 150));
  assert.equal(hit.hits[3].excerpt, undefined);
  assert.doesNotMatch(JSON.stringify(Match.compile(pinned)(p)), /xxxxx|bbbbb/);
  const off = { ...pinned, forceTitle: false, forceAbstract: false, forceKeywords: false, forceFulltext: false };
  assert.equal(Match.forceMatch(off)(p), null);
  for (const [key, name] of [["forceTitle", "标题"], ["forceAbstract", "摘要"], ["forceKeywords", "关键词"], ["forceFulltext", "正文片段"]]) {
    const d = Match.compile({ ...off, [key]: true })(p);
    assert.equal(d.level, "high");
    assert.deepEqual(Array.from(d.force.fields), [name]);
  }
  assert.equal(Match.forceMatch(pinned)({ keywords: ["PtBi", "2"] }), null);
  assert.equal(Match.forceMatch(pinned)({ fulltextSnippets: ["PtBi", "2"] }), null);
});

test("同一 DOI 的另一题名和摘要保留精确命中，字段关闭后不再参与", () => {
  const p = article("Revised title", {
    alternateTitles: ["Growth of PtBi2", "Growth of PtBi₂", "Other"],
    alternateAbstracts: ["Studying Bi2Pt", "Platinum dibismuthide"]
  });
  const result = Match.compile(pinned)(p);
  assert.equal(result.level, "high");
  assert.equal(result.force.hits.length, 3);
  assert.deepEqual(Array.from(result.force.fields), ["标题", "摘要"]);
  assert.match(result.force.hits[0].excerpt, /Growth/);
  assert.deepEqual(Array.from(Match.forceMatch({ ...pinned, forceTitle: false })(p).fields), ["摘要"]);
  assert.equal(Match.forceMatch({ ...pinned, forceTitle: false, forceAbstract: false })(p), null);
  assert.equal(Match.forceMatch(pinned)({ title: "PtBi", alternateTitles: ["2"] }), null);
});

test("仅全文检索来源相同不等于正文命中，不把宽泛检索词当作材料证据", () => {
  const query = { title: "Unrelated", fulltextQueries: ["ptbi2", "PtBi2"] };
  const result = Match.compile(pinned)(query);
  assert.equal(result.level, "related");
  assert.equal(result.protected, false);
  assert.equal(result.force.indexOnly, true);
  assert.equal(result.force.confirmed, false);
  assert.equal(result.force.hits.length, 1);
  assert.deepEqual(Array.from(result.force.fields), ["全文索引"]);
  assert.match(result.reasons[0], /核对原文/);
  assert.equal(Match.forceMatch({ ...pinned, forceFulltext: false })(query), null);
  for (const k of ["PtBi", "PtBi20", "PtBi2 PtBi", "PtBi2 synthesis", "PtBi2.5"]) {
    assert.equal(Match.forceMatch(pinned)({ fulltextQueries: [k] }), null, k);
  }
  const confirmed = Match.compile(pinned)({ ...query, keywords: ["PtBi₂"] });
  assert.equal(confirmed.level, "high");
  assert.equal(confirmed.force.confirmed, true);
  assert.equal(confirmed.force.indexOnly, false);
  assert.deepEqual(Array.from(confirmed.force.fields), ["关键词"]);
});

test("硬排除覆盖强制关键词、引用和普通排序，关闭强制追踪后恢复原规则", () => {
  const settings = { ...pinned, forceExclude: "electrocatalysis\nfuel cell\nfuel cells\n电催化\n燃料电池",
    materials: "PtBi2", topics: "Fermi arcs", methods: "ARPES" };
  const match = Match.compile(settings, [seed]);
  for (const paper of [
    { title: "PtBi2 electrocatalysis", citedSeed: seed.doi },
    { title: "New Fermi arcs in PtBi2", abstract: "ARPES for a fuel-cell", fulltextQueries: ["PtBi2"] },
    { title: "Synthesis of PtBi2", keywords: ["Fuel cells", "电催化"] },
    { title: "二维材料制备", abstract: "新型燃料电池" },
    { title: "Revised name", alternateTitles: ["PtBi₂ Electrocatalysis"] },
  ]) {
    const row = match(paper, 1);
    assert.equal(row.level, "archive");
    assert.equal(row.category, "追踪排除");
    assert.equal(row.score, 0);
    assert.equal(row.protected, false);
    assert.ok(row.forceExcluded.length);
    assert.equal(row.force, undefined);
    assert.match(row.reasons[0], /命中排除/);
  }
  const hit = article("PtBi2", { keywords: ["Fuel cells", "电催化"] });
  assert.deepEqual(Array.from(match(hit).forceExcluded), ["fuel cells", "电催化"]);
  // 排除范围独立于主动勾选的强制命中范围，不从关键词切换成正文排除。
  assert.equal(Match.compile({ ...settings, forceKeywords: false })(hit).level, "archive");
  assert.equal(Match.compile({ ...settings, forceExclude: "" })(hit).category, "关键词命中");
  const disabled = { ...settings, forceEnabled: false };
  assert.deepEqual(Match.compile(disabled)(hit), Match.compile({ ...disabled, forceExclude: "" })(hit));
  assert.equal(match(article("PtBi2", { fulltextSnippets: ["Bibliography on fuel cells"], fulltextQueries: ["electrocatalysis"] })).level, "high");
  assert.equal(match(article("PtBi2", { keywords: ["bioelectrocatalysis"] })).level, "high");
  assert.equal(match(article("PtBi2", { authors: ["Fuel Cell"] })).level, "high");
  assert.equal(Match.compile({ ...settings, forceTerms: "" })(article("Electrocatalysis")).score, 0);
});

test("关键词强制追踪不启用正则、同义词或任意子串扩展", () => {
  const force = Match.forceMatch({ ...pinned, forceTerms: "C++\n(a+)+\nSTM\nFermi arcs" });
  assert.equal(force(article("C++ implementation")).confirmed, true);
  assert.equal(force(article("aaaa")), null);
  assert.equal(force(article("Scanning tunneling microscopy")), null);
  assert.equal(force(article("Fermi arc")), null);
  assert.equal(force(article("LSTM network")), null);
});
