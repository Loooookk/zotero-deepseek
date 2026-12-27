/* 本地逐篇排序，不保留整库的分段文本。所有正规化只用于匹配，引用仍取原始段落。 */
var DeepSeekLibraryRank = (function () {
  const maxHits = 12;

  // 常见中英文术语只记一次命中，先匹配较长的短语。
  const topics = [
    /城市绿地|\burban green spaces?\b/,
    /热岛(?:效应)?|\b(?:urban )?heat islands?\b/,
    /行道树|\bstreet trees?\b/,
    /屋顶绿化|绿色屋顶|\bgreen roofs?\b/,
    /碳排放|\bcarbon emissions?\b|\bemissions of carbon\b/,
    /空气质量|\bair quality\b/,
    /地理信息系统|\bgis\b|\bgeographic(?:al)? information systems?\b/,
    /遥感|\bremote sensing\b/,
    /生物多样性|\bbiodiversity\b/,
    /气候变化|\bclimate change\b/,
    /新能源|可再生能源|\brenewable energy\b/,
    /机器学习|\bmachine learning\b/,
    /深度学习|\bdeep learning\b/,
    /神经网络|\bneural networks?\b/,
    /人工智能|\bartificial intelligence\b/,
    /自然语言处理|\bnatural language processing\b|\bnlp\b/,
    /系统综述|\bsystematic reviews?\b/,
    /随机对照试验|\brandomi[sz]ed controlled trials?\b|\brct\b/,
    /案例研究|\bcase stud(?:y|ies)\b/,
    /样本量|\bsample size\b/,
    /温度|\btemperatures?\b/,
    /实验方法|研究手段|实验条件|\bexperimental (?:setup|methods?|conditions?)\b|\bmethods\b/,
    /图注|\bfigure caption\b/,
  ];
  const stop = new Set(("the and for from with which what how when why who where any are does did has have " +
    "had not that this these those their about summarize compare all among different using use used known " +
    "report reports reported found study studies studied research show give please find list based into library " +
    "papers paper literature results result evidence experiments experimental article articles journal references " +
    "discuss discussed work works can you provide between over conclusion conclusions doi https org www").split(" "));

  function clean(text) {
    return String(text || "").normalize("NFKC").replace(/[\u00ad\u200b]/g, "")
      .replace(/[$_{}^]/g, "").replace(/[-‐‑‒–—−]/g, " ").replace(/\s+/g, " ");
  }

  function parse(query) {
    const terms = new Map();
    function add(key, pattern, weight = 1, material = false) {
      if (!terms.has(key) && terms.size < 28) terms.set(key, { pattern, weight, material });
    }
    // 将 Na 2 S O 4 等排版拆开的元素、数字重新连接。只在问题里识别式子，
    // 全文用有边界的表达式容许字母和数字间插入空格，不能把 CO23 当作 CO2。
    let q = clean(query);
    // 在合并化学式前先取出技术名，以免把 GIS CO2 误拼成一种材料。
    for (const topic of topics) {
      if (!topic.test(q.toLowerCase())) continue;
      add(topic.source, topic, 2);
      q = q.replace(new RegExp(topic, "gi"), " ");
    }
    q = q.replace(/\b(?:AND|OR|A|An|In|On|Of|The)\b/g, " ");
    q = q.replace(/\b(?:[A-Z][a-z]?(?: ?\d+)? ?){1,10}[A-Z][a-z]? ?\d+\b/g, s => s.replace(/ /g, ""));
    q = q.replace(/\b([A-Z][a-z]?) +(\d{1,2})\b/g, "$1$2");
    q = q.replace(/\b[A-Za-z][a-zA-Z0-9]{1,35}\b/g, word => {
      const formula = /\d/.test(word) && !/^[a-z]{5,}\d+$/i.test(word);
      const binary = /^(?:[A-Z][a-z]?){2,6}$/.test(word) && /[a-z]/.test(word);
      if (!formula && !binary) return word;
      const key = word.toLowerCase();
      add(key, new RegExp("\\b" + key.split("").join(" *") + "\\b"), 3, true);
      return " ";
    });
    q = q.toLowerCase();
    for (const word of q.match(/[a-zα-ω][a-zα-ω0-9]{1,44}|\b(?:19|20)\d{2}\b/g) || []) {
      if (stop.has(word) || (word.length === 2 && !["ai", "ml", "tc", "cd", "li", "wu", "xu", "lu"].includes(word))) continue;
      add(word, new RegExp("\\b" + word + (word.length >= 4 ? "s?" : "") + "\\b"));
    }
    q = q.replace(/所有|请问|帮我|请|哪些|什么|这些|那些|相关|研究过?|论文|文章|文献库?|图书馆|本地|汇总|综述|总结|整理|归纳|回答|列出|分析|比较|对比|检索|查找|查阅|寻找|实验|方法|结果|结论|证据|相互|矛盾|不同|是否|关于|讨论|显示|支持|报道|介绍|以及|我的|有没有|有哪些|可以|分别|进行|给出|如何|为什么|多少|[在和与或的了是中有哪些过吗呢从]/g, " ");
    for (const word of q.match(/[\u3400-\u9fff]{2,32}/g) || []) {
      add(word, new RegExp(word), 1.5);
    }
    return [...terms.values()];
  }

  // 只保留最高分的若干条，并保持相同分数时的输入顺序。
  function insert(list, entry, limit) {
    let index = list.findIndex(other => entry.score > other.score);
    if (index < 0) index = list.length;
    if (index < limit) {
      list.splice(index, 0, entry);
      if (list.length > limit) list.pop();
    }
  }

  return class DeepSeekLibraryRank {
    constructor(query, mode = "keyword", limit = maxHits) {
      if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("请指定正整数篇数或选择筛选后全部。");
      this.limit = limit;
      this.mode = mode;
      this.terms = parse(query);
      const facets = this.terms.filter(t => !t.material).length;
      const detailed = /对比|比较|条件|参数|差异|相互矛盾|证据|综述|局限|compare|methods|conditions|evidence/i.test(query);
      this.maxPassages = Math.min(8, 4 + Math.max(0, facets - 1) + (detailed ? 2 : 0));
      // 纯向量检索也要核对问题中的材料名，避免近似的化学式串到其他研究。
      this.filters = this.terms.filter(term => term.material);
      this.hits = [];
      this.matched = 0;
    }

    // 对选定论文做第二轮定向检索。优先含目标词的实验条件、方法、图注和补充材料，
    // 再补充紧邻的上下文。不把只含材料名称的新段当成具体参数的证据。
    extra(paper, previous, count) {
      const known = new Set(previous.map(p => p.text));
      const candidates = [], adjacent = [];
      const terms = this.terms.some(t => !t.material) ? this.terms.filter(t => !t.material) : this.terms;
      const units = /(?:^|\s)\d+(?:\.\d+)?\s*(?:k|°c|km|mm|cm|m|nm|kg|mg|ml|ppm|ms|hz)\b/i;
      for (const file of paper.files || []) {
        const { sourceID, key, stamp, name } = file;
        const supplement = /supp|appendix|补充|附件|附录/i.test(name);
        let refs = false, methods = 0, adjacentToOld = false;
        for (let j = 0; j < file.blocks.length; j++) {
          const { id, text } = file.blocks[j];
          if (/^\s*(references|bibliography|参考文献)\s*[:：]?\s*$/i.test(text)) refs = true;
          if (/^\s*(appendix|supplementary|附录|补充材料)/i.test(text)) refs = false;
          if (refs) continue;
          if (/^\s*(?:[\d.IVX]+[.\s]+)?(?:materials and methods|methods|experimental|sample preparation|实验方法|实验条件|样品制备)/i.test(text)) methods = 5;
          const old = known.has(text);
          const near = adjacentToOld || known.has(file.blocks[j + 1]?.text);
          adjacentToOld = old;
          const inMethods = methods-- > 0;
          if (old) continue;
          const raw = clean(text).toLowerCase();
          const score = terms.reduce((n, t) => n + (t.pattern.test(raw) ? t.weight : 0), 0);
          const item = { sourceID, key, stamp, name, id, text };
          const bonus = +inMethods + +supplement + +units.test(text) + +/^\s*(?:fig(?:ure)?\.?|table|图|表)\s*[sS]?\d/i.test(text);
          if (score) insert(candidates, { ...item, score: score * 4 + bonus }, count * 3);
          else if (near || bonus >= 2) insert(adjacent, { ...item, score: bonus + +near }, count * 3);
        }
      }
      const additions = [];
      for (const { score, ...p } of [...candidates, ...adjacent]) {
        if (known.has(p.text)) continue;
        known.add(p.text);
        additions.push(p);
        if (additions.length >= count) break;
      }
      return additions;
    }

    // 只对真实命中计分。“筛选后全部”还会保留没有命中的论文。
    score(paper, semantic = null) {
      if (!this.terms.length && !semantic) return;
      const vectorOnly = this.mode === "semantic";
      const terms = vectorOnly ? this.filters : this.terms;
      const weights = Array(terms.length).fill(0);
      const counts = Array(terms.length).fill(0);
      const selected = [];
      const threshold = this.mode === "keyword" ? null : semantic?.threshold;
      const enabled = Number.isFinite(threshold) && threshold >= 0 && threshold <= 1;
      const cosine = value => enabled && Number.isFinite(value) && value > 0 &&
        value >= threshold && value <= 1 ? value : 0;
      // 混合检索时，最强向量证据至多相当于普通词在标题 (7) 或一个专业术语在段内 (2) 命中。
      // 每篇只算一次最高相似度，避免附件多、篇幅长的论文因重复命中获得额外权重。
      // 降低刚过阈值的弱语义匹配，避免泛泛提到相似主题的段落挤掉明确命中材料名的补充数据。
      const combine = (keyword, similarity, factor) => vectorOnly ? similarity : keyword + factor * similarity ** 2;
      let bestCosine = cosine(semantic?.meta), bestKeyword = 0;
      const scoreText = (raw, factor) => {
        if (!raw || !terms.length) return 0;
        const text = clean(raw).toLowerCase();
        let score = 0;
        for (let i = 0; i < terms.length; i++) {
          const term = terms[i];
          if (!term.pattern.test(text)) continue;
          weights[i] = Math.max(weights[i], factor);
          counts[i]++;
          // 材料名用于筛选文献。段落优先覆盖具体问题，避免反复出现的化学式占满候选位置。
          score += term.material && this.terms.length > 1 ? 0.75 : term.weight;
        }
        return score;
      };
      scoreText(paper.title, 7);
      scoreText(paper.abstract, 5);
      scoreText(paper.tags, 4);
      scoreText(paper.creators, 3);
      scoreText(paper.date, 2);
      scoreText(paper.doi, 2);
      for (const [i, file] of (paper.files || []).entries()) {
        let references = false;
        for (const [j, { id, text }] of file.blocks.entries()) {
          if (/^\s*(?:references|bibliography|参考文献)\s*[:：]?\s*$/i.test(text)) references = true;
          if (/^\s*(?:appendix|supplementary|附录|补充材料)/i.test(text)) references = false;
          if (references) continue;
          const keyword = scoreText(text, 2);
          const similarity = cosine(semantic?.files?.[i]?.[j]);
          bestKeyword = Math.max(bestKeyword, keyword);
          bestCosine = Math.max(bestCosine, similarity);
          const score = combine(keyword, similarity, 2);
          if (!score || selected.some(p => p.text === text)) continue;
          const { sourceID, key, stamp, name } = file;
          insert(selected, { sourceID, key, stamp, name, id, text, score }, this.maxPassages);
        }
      }

      // 同一段中多个概念共现，优于分散在整篇文章的孤立匹配。
      let keyword = bestKeyword, foundMaterial = false;
      for (let i = 0; i < terms.length; i++) {
        if (!weights[i]) continue;
        if (terms[i].material) foundMaterial = true;
        keyword += terms[i].weight * (weights[i] + Math.min(3, counts[i] - 1) / 2);
      }
      const score = combine(keyword, bestCosine, 7);
      if (!score || (this.filters.length && !foundMaterial)) return;
      const { itemID, libraryID, key, title, creators, date, doi, abstract } = paper;
      const passages = selected.map(({ score, ...passage }) => passage);
      const hit = { itemID, libraryID, key, title, creators, date, doi, abstract, score, passages };
      if (this.mode !== "keyword") {
        hit.match = vectorOnly || !keyword ? "semantic" : bestCosine ? "hybrid" : "keyword";
      }
      return hit;
    }

    add(paper, semantic = null) {
      let hit = this.score(paper, semantic);
      if (hit) this.matched++;
      if (!this.limit) {
        // 保持范围中的顺序和每篇论文的原始附件。缺少提问或匹配段落时，提供开头供核对。
        if (!hit) {
          const { itemID, libraryID, key, title, creators, date, doi, abstract } = paper;
          hit = { itemID, libraryID, key, title, creators, date, doi, abstract, score: 0, passages: [] };
        }
        if (!hit.passages.length) {
          for (const { sourceID, key, stamp, name, blocks } of paper.files || []) {
            if (hit.passages.length === 4) break;
            for (const { id, text } of blocks.slice(0, 4 - hit.passages.length)) {
              hit.passages.push({ sourceID, key, stamp, name, id, text });
            }
          }
          if (hit.passages.length) hit.opening = true;
        }
        this.hits.push(hit);
      } else if (hit) {
        this.hits.push(hit);
        // 稳定排序分批截取，避免大量候选逐篇插入的平方开销，只缓存至多两倍的候选数。
        if (this.hits.length >= this.limit * 2) this.trim();
      }
    }

    trim() {
      this.hits.sort((a, b) => b.score - a.score);
      if (this.hits.length > this.limit) this.hits.length = this.limit;
    }

    finish() {
      if (this.limit) this.trim();
      return { matched: this.matched, hits: this.hits.slice() };
    }
  };
})();
