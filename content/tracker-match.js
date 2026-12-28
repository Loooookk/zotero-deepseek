/* 研究动态的本地筛选。不联网，不调用模型。题录、研究计划和公开检索词分开处理。
 * score 是用于排序的规则分，不是论文相关性的概率，也不代表研究结论已核实。 */
var DSTrackerMatch = (function () {
  const words = value => String(value ?? "").normalize("NFKC")
    .replace(/<\/?[a-z][a-z0-9:.-]*\b[^>]*>|\\(?:textsubscript|textsuperscript|mathrm|textrm|mathbf|rm|text)\b|\\-|[$_{}^]|[\u00ad\u200b]/gi, "")
    .replace(/[-‐‑‒–—−]/g, " ").replace(/\s+/g, " ").trim();
  const norm = value => words(value).toLowerCase();
  const doi = value => String(value || "").trim().toLowerCase()
    .replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/, "");
  const arxiv = value => String(value || "").trim().toLowerCase()
    .replace(/^(?:https?:\/\/arxiv\.org\/(?:abs|pdf)\/|arxiv:\s*|(?:https?:\/\/doi\.org\/)?10\.48550\/arxiv\.)/, "")
    .replace(/(?:v\d+)?(?:\.pdf)?$/, "");
  const isDOI = value => /^10\.\d{4,9}\/[^\s]+$/.test(doi(value));
  const isArxiv = value => /^(?:\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})$/.test(arxiv(value));
  const identity = value => isArxiv(value) ? arxiv(value) : isDOI(value) ? doi(value) : "";
  const ids = paper => [identity(paper.doi), identity(paper.arxiv)].filter(Boolean);
  const esc = s => s.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
  const lines = value => Array.isArray(value) ? value : String(value || "").split(/[\n,，、;；]+/);
  const authors = p => Array.isArray(p.authors) ? p.authors : String(p.authors || "").split(/[;\n；]+/);

  // 限制为合法的化学元素组合；把技术缩写、一般单词误作材料会触发无条件保留。
  const elements = new Set(("H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr " +
    "Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn " +
    "Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og").split(" "));
  function formula(value) {
    const parts = value.match(/[A-Z][a-z]?\d*/g);
    return parts?.length >= 2 && parts.join("") === value && /[a-z0-9]/.test(value) &&
      parts.every(p => elements.has(p.replace(/\d+$/, "")));
  }

  // 每组词任一写法命中只计一次。扩展不要求论文同时含材料、方法、课题三个词。
  const methods = [
    ["ARPES", "angle resolved photoemission spectroscopy", "angle resolved photoelectron spectroscopy", "角分辨光电子能谱", "角分辨光发射谱"],
    ["STM", "scanning tunneling microscopy", "scanning tunnelling microscopy", "扫描隧道显微镜"],
    ["STS", "scanning tunneling spectroscopy", "scanning tunnelling spectroscopy", "扫描隧道谱"],
    ["DFT", "density functional theory", "密度泛函理论"],
    ["EDC", "energy distribution curve", "energy distribution curves", "能量分布曲线"],
    ["MDC", "momentum distribution curve", "momentum distribution curves", "动量分布曲线"],
    ["XRD", "X ray diffraction", "X 射线衍射"],
    ["TEM", "transmission electron microscopy", "透射电子显微镜"],
    ["MRI", "magnetic resonance imaging", "磁共振成像"],
    ["GIS", "geographic information system", "地理信息系统"],
    ["machine learning", "机器学习"], ["deep learning", "深度学习"],
    ["randomized controlled trial", "randomised controlled trial", "随机对照试验"],
  ];
  const topics = [
    ["Fermi arcs", "Fermi arc", "费米弧"], ["Fermi surface", "费米面"],
    ["superconductivity", "superconducting", "superconductor", "superconductors", "超导"],
    ["Weyl semimetal", "Weyl semimetals", "外尔半金属"],
    ["superconducting gap", "superconducting gaps", "超导能隙"],
    ["surface superconductivity", "表面超导"], ["surface states", "surface state", "表面态"],
    ["gap anisotropy", "anisotropic gap", "能隙各向异性"], ["gap nodes", "nodal gap", "能隙节点"],
    ["street trees", "street tree", "行道树"], ["urban green space", "urban green spaces", "城市绿地"], ["heat island", "heat islands", "热岛"],
    ["neural network", "neural networks", "神经网络"], ["climate change", "气候变化"],
  ];
  const aliases = new Map();
  for (const group of [...topics, ...methods]) for (const term of group) aliases.set(norm(term), group);

  function literal(text, material = false) {
    const s = norm(text);
    const spaced = material && /^[a-z][a-z0-9]{1,34}$/.test(s);
    const body = spaced ? s.split("").join(" *") : esc(s);
    const fraction = material && /\d$/.test(s) ? "(?!\\.\\d)" : "";
    return new RegExp((/^[a-z0-9]/.test(s) ? "\\b" : "") + body + (/[a-z0-9]$/.test(s) ? "\\b" : "") + fraction);
  }

  function rules(list, material = false) {
    const result = new Map();
    for (const raw of lines(list)) {
      const term = String(raw).trim();
      const key = norm(term);
      if (!key || key.length > 180 || !/[\p{L}\p{N}]/u.test(key)) continue;
      const group = !material && aliases.get(key) || [term];
      if (!result.has(group[0])) result.set(group[0], { term, pats: group.map(g => literal(g, material)) });
    }
    return [...result.values()];
  }

  function hits(list, title, summary = "") {
    const a = [], b = [];
    for (const { term, pats } of list) {
      if (pats.some(pattern => pattern.test(title))) a.push(term);
      else if (summary && pats.some(pattern => pattern.test(summary))) b.push(term);
    }
    return { terms: a.concat(b), title: !!a.length };
  }

  // 从题名提取常用短语，中文按短句和常用连接词分词；保留原词用于用户核对。
  const stop = new Set(("the and for are can was were has have its one new all from with without into using based via which " +
    "through across under between within after before during toward over about how their recent advances novel improved first " +
    "analysis analyses study studies research approach approaches review systematic case cases example examples using comparison " +
    "comparative data model models results findings effects effect impact impacts influence method methods application applications " +
    "experimental investigation assessment evaluation performance evidence insights development role factors changes implications " +
    "patterns different future challenges strategies understanding observations measurements paper title introduction report high low " +
    "this that these those what our showing show exploring using towards arxiv doi pdf available manuscript untitled").split(" "));
  const cnStop = /基于|关于|通过|不同|研究|探讨|综述|方法|分析|比较|评价|评估|进展|影响|效应|特征|因素|实验|数据|模型|结果|应用|机制|变化|关系|作用|观测|现状|发展|问题|策略|初探|文献|论文|案例|未命名|是否|我们|当前|已经|正在|计划|准备|希望|发现|关注|项目|需要|主要|相关|尝试|[的和与及或对在中从以为了]/g;
  function phrases(text) {
    const output = new Set();
    let prev = "";
    for (const token of words(text).replace(cnStop, " ").match(/[A-Za-z0-9]+|[\u3400-\u9fff]+|[^\s]/g) || []) {
      if (/^[\u3400-\u9fff]{2,}$/.test(token)) {
        if (token.length <= 8) output.add(token);
        if (token.length >= 5) {
          for (let i = 0; i <= token.length - 4; i++) output.add(token.slice(i, i + 4));
        }
      }
      const key = token.toLowerCase();
      if (!/^[a-z][a-z0-9]{2,35}$/.test(key) || stop.has(key) || formula(token)) {
        prev = "";
        continue;
      }
      if (prev) output.add(prev + " " + key);
      if (key.length >= 5 || /^[A-Z]+$/.test(token)) output.add(key);
      prev = key;
    }
    return output;
  }

  function bump(map, key, weight = 1) {
    map.set(key, (map.get(key) || 0) + weight);
  }
  function top(map, limit) {
    return [...map].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(x => x[0]);
  }

  const knownMethods = rules(methods.map(group => group[0]));
  const knownTopics = rules(topics.map(group => group[0]));
  function collect(papers) {
    const material = new Map(), subject = new Map(), technique = new Map(), writers = new Map();
    const phrasesDF = new Map();
    for (const p of papers) {
      const title = words(p.title).slice(0, 600);
      const summary = words(p.abstract).slice(0, 6000);
      const seen = new Set();
      for (const [value, weight] of [[title, 3], [summary, 1]]) {
        for (const token of value.match(/\b[A-Z][a-zA-Z0-9]{1,35}\b(?!\.\d)/g) || []) {
          if (formula(token) && !seen.has(token)) {
            bump(material, token, weight);
            seen.add(token);
          }
        }
        const lower = value.toLowerCase();
        for (const [list, map] of [[knownMethods, technique], [knownTopics, subject]]) {
          for (const term of hits(list, lower).terms) if (!seen.has(term)) {
            bump(map, term, weight);
            seen.add(term);
          }
        }
      }
      for (const term of phrases(title)) {
        if (aliases.has(term)) continue;
        bump(phrasesDF, term);
      }
      const names = [...new Set(authors(p).map(a => words(a).replace(/^(.+?),\s*(.+)$/, "$2 $1")))]
        .filter(s => s.length > 1 && s.length < 100 && !/^(?:et al\.?|others|等)$/i.test(s));
      names.forEach((n, i) => bump(writers, n, i === 0 || i === names.length - 1 ? 2 : 1));
    }
    const focus = top(subject, 9);
    const candidates = new Map();
    for (const [key, count] of phrasesDF) {
      if (focus.some(t => (aliases.get(norm(t)) || [t]).some(label => norm(label).includes(key)))) continue;
      if (/^[\u3400-\u9fff]+$/.test(key) && focus.some(t =>
          (aliases.get(norm(t)) || []).some(label => key.includes(label)))) continue;
      const phrase = key.includes(" ") || /[\u3400-\u9fff]{3,}/.test(key);
      if (!phrase && key.length < 7 && count < 2) continue;
      bump(candidates, key, count * (phrase ? 2 : 1));
    }
    const extra = [];
    for (const term of top(candidates, 48)) {
      if (extra.length >= 10) break;
      if (!extra.some(s => s.includes(term))) extra.push(term);
    }
    return { materials: top(material, 12), topics: focus.concat(extra), methods: top(technique, 8),
      authors: top(writers, 12) };
  }

  // 不把项目名、私人记录或缺少公开标识的文献自动放进联网查询。
  // 合法格式的标识不是公开性的保证，用户仍需在启用前查看实际查询文本。
  function suggest(seeds = [], projectTitle = "") {
    const local = collect(projectTitle ? [...seeds, { title: projectTitle }] : seeds);
    const papers = seeds.filter(p => ids(p).length);
    const publishable = collect(papers);
    const queries = new Set(publishable.materials.slice(0, 3));
    const subject = publishable.topics.filter(t => t.includes(" ") || /[\u3400-\u9fff]/.test(t));
    if (subject.length >= 1) {
      const first = subject[0];
      const second = publishable.topics.find(t => t !== first && !norm(first).includes(norm(t)) &&
        !norm(t).includes(norm(first)));
      if (second && first.length + second.length < 90) queries.add(first + " " + second);
      queries.add(first);
    } else if (publishable.topics.length) {
      queries.add(publishable.topics.slice(0, 2).join(" "));
    } else if (!queries.size && publishable.methods.length) {
      queries.add(publishable.methods[0]);
    }
    return { materials: local.materials.join("\n"), topics: local.topics.join("\n"),
      methods: local.methods.join("\n"), authors: local.authors.join("\n"),
      queries: [...queries].slice(0, 5).join("\n") };
  }

  function nameKey(name) {
    return norm(name).replace(/[.,、，]/g, " ").split(/\s+/).filter(Boolean).sort().join(" ");
  }

  // 只有用户在这个框里逐行写出的词才可追加到公开检索。一般别名、私人目标都不外发。
  function forceTerms(profile = {}) {
    if (!profile.forceEnabled) return [];
    const input = profile.forceTerms;
    const raw = Array.isArray(input) ? input : [input];
    return [...new Set(raw.flatMap(line => typeof line === "string" ? line.split(/[\r\n]+/) : [])
      .map(t => t.trim()).filter(t => /[\p{L}\p{N}]/u.test(t)))];
  }

  // 同一个匹配器供新采集、本机重筛、历史题录回放共用。只按字面检索，不执行用户正则。
  function forceMatch(profile = {}) {
    const terms = forceTerms(profile);
    if (!terms.length) return () => null;
    const chemistry = profile.forceFormula !== false;
    const plain = value => String(value ?? "").normalize("NFC")
      .replace(/([a-z])[-‐‑‒–—−](?=[a-z])/gi, "$1 ").replace(/\s+/g, " ").trim();
    const chemical = value => words(plain(value)
      .replace(/\\[()[\]]|\\(?:ce|chem|mathsf|mathit|operatorname)\b/gi, "")
      .replace(/&#(?:x208([0-9])|832([0-9]));/gi, (_, hex, dec) => hex || dec)
      .replace(/&(?:nbsp|thinsp|hairsp);|\\[,;!]/gi, " "));
    const patterns = new Map();
    for (const term of terms) {
      const compact = chemistry ? chemical(term).replace(/ /g, "") : "";
      const isFormula = !!compact && compact.length <= 35 &&
        (formula(compact) || /^(?=[a-z0-9]*\d)[a-z][a-z0-9]+$/i.test(compact));
      const key = (isFormula ? compact : plain(term)).toLowerCase();
      if (patterns.has(key)) continue;
      const body = isFormula ? key.split("").join(" *") : esc(key);
      const left = /^[a-z0-9]/.test(key) ? "\\b" : "";
      const right = /[a-z0-9]$/.test(key) ? "\\b" : "";
      const fraction = /\d$/.test(key) ? "(?!\\.\\d)" : "";
      patterns.set(key, { term, isFormula, re: new RegExp(left + body + right + fraction, "i") });
    }
    const formulaMode = [...patterns.values()].some(p => p.isFormula);
    const values = value => (Array.isArray(value) ? value : [value]).filter(t => typeof t === "string" && t);
    return function detect(paper) {
      const hits = [];
      function scan(field, texts) {
        const found = new Set();
        for (const value of values(texts)) {
          const raw = plain(value);
          const formatted = formulaMode ? chemical(raw) : raw;
          for (const { term, isFormula, re } of patterns.values()) {
            if (found.has(term)) continue;
            const text = isFormula ? formatted : raw;
            const m = re.exec(text);
            if (!m) continue;
            const start = Math.max(0, m.index - 48);
            // 正文可能来自用户本地 PDF，只记命中字段和词，不把原文片段写入评分记录。
            const hit = { term, field };
            if (field !== "正文片段") hit.excerpt = text.slice(start, start + 150);
            hits.push(hit);
            found.add(term);
          }
        }
      }
      // 同一工作合并到新题录后，旧标题或另一来源的摘要仍可能是唯一的关键词证据。
      if (profile.forceTitle !== false) scan("标题", [paper.title, ...values(paper.alternateTitles)]);
      if (profile.forceAbstract !== false) scan("摘要", [paper.abstract, ...values(paper.alternateAbstracts)]);
      if (profile.forceKeywords !== false) scan("关键词", paper.keywords);
      if (profile.forceFulltext !== false) scan("正文片段", paper.fulltextSnippets);
      const confirmed = hits.length > 0;
      // 全文索引返回的记录可能只命中题名、摘要或关键词，不能据此宣称正文出现原词。
      // 只认可同一个显式检索词，避免宽搜 PtBi 被计为 PtBi2。
      if (!confirmed && profile.forceFulltext !== false) {
        const queried = new Set(values(paper.fulltextQueries).map(t => plain(t).toLowerCase()));
        for (const term of terms) {
          if (queried.has(plain(term).toLowerCase())) hits.push({ term, field: "全文索引" });
        }
      }
      if (!hits.length) return null;
      return { terms: [...new Set(hits.map(h => h.term))], fields: [...new Set(hits.map(h => h.field))],
        hits, confirmed, indexOnly: !confirmed };
    };
  }

  function compile(profile = {}, seeds = []) {
    const detect = forceMatch(profile);
    // 专门的排除规则只看题录。正文里的一条参考文献不能屏蔽整篇论文。
    const reject = forceMatch({
      forceEnabled: profile.forceEnabled, forceTerms: profile.forceExclude,
      forceFormula: profile.forceFormula, forceFulltext: false,
    });
    const materials = rules(profile.materials, true);
    // 材料名常同时出现在公开检索式与研究对象中，不重复加分。
    const sameMaterial = new Set(lines(profile.materials).map(norm));
    const subjects = rules([...lines(profile.topics), ...lines(profile.queries)].filter(t => !sameMaterial.has(norm(t))));
    const techniques = rules(profile.methods);
    const exclusions = rules(profile.exclude);
    const team = new Map(lines(profile.authors).map(s => [nameKey(s), words(s)]).filter(([s]) => s.length > 1));
    // 同一工作同时报出正式 DOI 和预印本号时只算一次引用。
    const core = new Map();
    for (const seed of seeds) {
      const keys = ids(seed);
      const work = keys.map(k => core.get(k)).find(Boolean) || keys[0];
      for (const key of keys) core.set(key, work);
    }
    for (const raw of lines(profile.cites)) {
      const key = identity(raw);
      if (key && !core.has(key)) core.set(key, key);
    }
    const local = [profile.goal, profile.progress, profile.plan].filter(Boolean).map(s => ({ title: s }));
    const privateContext = collect(local);
    const interest = rules([...privateContext.topics, ...privateContext.methods, ...privateContext.materials]);
    const lexical = new Map();
    for (const seed of seeds) {
      for (const term of phrases(String(seed.title || "").slice(0, 600))) bump(lexical, term);
    }
    const seedWords = rules(top(lexical, 48).filter(t => t.includes(" ") || t.length >= 7 || lexical.get(t) >= 2));
    return function match(paper, semanticScore = 0) {
      const blocked = reject(paper);
      if (blocked) {
        return { score: 0, level: "archive", category: "追踪排除", protected: false, forceExcluded: blocked.terms,
          reasons: ["命中排除词「" + blocked.terms.join("、") + "」，位置为" + blocked.fields.join("、") + "，不参与推荐和提醒"] };
      }
      const title = norm(paper.title), summary = norm(paper.abstract);
      const force = detect(paper);
      const reasons = [];
      let score = 0, category = "";
      const add = (points, label, reason) => {
        category ||= label;
        reasons.push(reason);
        score += points;
      };
      const match = list => hits(list, title, summary);
      const materialsHit = match(materials);
      const references = [paper.citedSeed, ...(Array.isArray(paper.references) ? paper.references : [])];
      const cites = new Set(references.map(raw => core.get(identity(raw))).filter(Boolean));
      const guaranteed = !!(materialsHit.terms.length || cites.size);
      if (cites.size) add(cites.size > 1 ? 78 : 60, "核心引用", "引用项目文献 " + cites.size + " 篇");
      if (materialsHit.terms.length) add(materialsHit.title ? 62 : 54, "研究对象",
        (materialsHit.title ? "标题" : "摘要") + "含研究对象「" + materialsHit.terms.slice(0, 3).join("、") + "」");
      const show = h => "「" + h.terms.slice(0, 3).join("、") + "」";
      const topic = match(subjects);
      if (topic.terms.length) add((topic.title ? 44 : 32) + Math.min(22, 11 * (topic.terms.length - 1)),
        "问题相关", "关注主题" + show(topic));
      const privateMatch = match(interest);
      if (privateMatch.terms.length) {
        // 只显示依据类别，不在题录的可导出理由里回显私人实验记录。
        add(privateMatch.title ? 41 : 28, "研究进展", "与本机研究目标、进展或计划中的术语相符");
      }
      const method = match(techniques);
      if (method.terms.length) add(method.title ? 41 : 31, "方法参考", "方法" + show(method));
      const nameHits = new Set();
      for (const name of authors(paper)) {
        const key = nameKey(name);
        if (team.has(key)) nameHits.add(team.get(key));
        // 仅用户明确指定姓氏时才单独匹配，避免把姓氏相同视作同一作者。
        for (const part of key.split(" ")) if (part.length > 1 && team.has(part)) nameHits.add(team.get(part));
      }
      if (nameHits.size) add(43 + Math.min(12, 6 * (nameHits.size - 1)), "团队动态",
        "作者姓名匹配「" + [...nameHits].slice(0, 2).join("、") + "」，同名需核对");
      const common = match(seedWords);
      const labels = [...topic.terms, ...method.terms].flatMap(label => aliases.get(norm(label)) || [label]).map(norm);
      const distinct = common.terms.filter(t => !labels.some(label => label.includes(norm(t))));
      if (distinct.length) {
        const strong = distinct.some(t => t.includes(" ") || /[\u3400-\u9fff]{3,}/.test(t));
        add(strong || distinct.length >= 2 ? 40 : 18, "文献相似", "与项目题名同词" + show({ terms: distinct }));
      }
      if (Number.isFinite(semanticScore) && semanticScore >= 0.42 && semanticScore <= 1) {
        add(semanticScore >= 0.55 ? 42 : 19, "语义相近",
          "本地语义相似度 " + semanticScore.toFixed(2));
      }
      // 单独的高频主题词加上向量相似度不足以触发高优先级提醒。
      // 无材料或引用命中时，需有独立佐证，仍让单项命中的论文进入常规推荐。
      if (!guaranteed && !privateMatch.terms.length && !nameHits.size && !method.terms.length &&
          topic.terms.length < 2) score = Math.min(70, score);
      if (materialsHit.terms.length && subjects.length && !cites.size && !topic.terms.length &&
          !method.terms.length && !nameHits.size && !privateMatch.terms.some(t => !sameMaterial.has(norm(t)))) {
        score = Math.min(70, score);
      }
      const excluded = match(exclusions);
      if (excluded.terms.length) {
        if (force?.confirmed) reasons.push("命中降权词" + show(excluded) + "，强制追踪优先保留");
        else {
          reasons.push("命中排除词" + show(excluded) + (guaranteed ? "，因研究对象或引用关系保留" : "，已降低优先级"));
          score = guaranteed ? Math.min(score, 60) : Math.max(0, score - 55);
        }
      }
      if (!title || !summary) {
        score = Math.min(score, 70);
        reasons.push((title ? "缺少摘要" : "缺少标题") + "，需核对原文");
      }
      score = Math.max(guaranteed ? 45 : 0, Math.min(100, score));
      if (force?.confirmed) {
        reasons.unshift("强制追踪" + show(force) + "，在" + force.fields.join("、") + "中找到");
        return { score: Math.max(95, score), level: "high", category: "关键词命中", protected: true, force, reasons };
      }
      if (force?.indexOnly) {
        reasons.unshift("全文索引检索" + show(force) + "返回此条目，需核对原文");
        if (score < 40) category = "全文索引";
        score = Math.max(40, score);
      }
      const level = score >= 75 ? "high" : score >= 40 ? "related" :
        score > 0 || !summary || !title ? "review" : "archive";
      category = level === "archive" ? "已归档" : category || "待核对";
      if (!reasons.length) reasons.push("题录中未发现明确关联，保留供重筛");
      return { score, level, category, protected: guaranteed, reasons, ...(force ? { force } : {}) };
    };
  }

  // 把同一工作的多个版本放进同一折。DOI、arXiv、规范化题名可传递关联。
  function uniquePapers(seeds) {
    const seen = new Map(), parents = seeds.map((_, i) => i);
    function find(i) {
      while (parents[i] !== i) {
        parents[i] = parents[parents[i]];
        i = parents[i];
      }
      return i;
    }
    for (let i = 0; i < seeds.length; i++) {
      const keys = ids(seeds[i]);
      const title = norm(seeds[i].title).replace(/[^\p{L}\p{N}]/gu, "");
      if (title) keys.push("title:" + title);
      for (const key of keys) {
        if (seen.has(key)) parents[find(i)] = find(seen.get(key));
        else seen.set(key, i);
      }
    }
    const best = new Map();
    const quality = p => (p.abstract ? 4 : 0) + ids(p).length + (p.authors?.length ? 1 : 0);
    seeds.forEach((p, i) => {
      const root = find(i);
      if (words(p.title) && (!best.has(root) || quality(p) > quality(best.get(root)))) best.set(root, p);
    });
    return [...best.values()].sort((a, b) => norm(a.title).localeCompare(norm(b.title)));
  }

  // 只测从训练题录自动建立的档案规则，不使用项目名、手填档案、向量或联网结果。
  // 测试折不可参与生成检索词；缺摘要默认待核对，不以“仍在候选库”冒充命中。
  function backtest(seeds = []) {
    const papers = uniquePapers(seeds);
    const folds = Math.min(papers.length, 5);
    const results = [];
    if (folds >= 2) {
      for (let i = 0; i < folds; i++) {
        const train = papers.filter((_, n) => n % folds !== i);
        const classify = compile(suggest(train), train);
        for (let n = i; n < papers.length; n += folds) {
          const paper = papers[n];
          const { level, reasons, score } = classify({ ...paper, citedSeed: undefined });
          results.push({ title: paper.title, level, reasons, score, found: level === "related" || level === "high" });
        }
      }
    }
    results.sort((a, b) => a.score - b.score);
    return { total: results.length, found: results.filter(r => r.found).length,
      high: results.filter(r => r.level === "high").length, results };
  }

  return class DSTrackerMatch {
    static forceTerms(profile) { return forceTerms(profile); }
    static forceMatch(profile) { return forceMatch(profile); }
    static suggest(seeds, projectTitle) { return suggest(seeds, projectTitle); }
    static compile(profile, seeds) { return compile(profile, seeds); }
    static backtest(seeds) { return backtest(seeds); }
  };
})();
