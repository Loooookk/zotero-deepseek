/* 本机静态词向量。按需从插件内部读取，问题、题录和 PDF 全程使用同一套分词和权重。
 * 模型构建见 scripts/pack-vectors.py。改变分词、模型、池化或文件格式时增加 CACHE_VERSION。 */
var DeepSeekLibraryVectors = (function () {
  const DIM = 256, ROW = 136, CACHE_VERSION = 1;
  const pause = () => new Promise(resolve => setTimeout(resolve, 0));
  const bareQuestion = /哪些(?:文献|论文|文章)?|帮我(?:查一?下)?|是否有|有没有|请问|请列出|请总结|研究过|我的文献库|what papers|which papers/gi;

  // 为稀有术语保留中文原词，同时补充英文写法，减轻静态向量对专业词切分不准的影响。
  const domain = [
    [/城市绿地/, "urban green space"], [/热岛/, "urban heat island"], [/降温/, "cooling"],
    [/行道树/, "street trees"], [/屋顶绿化|绿色屋顶/, "green roof"],
    [/遥感/, "remote sensing"], [/空气质量/, "air quality"], [/保护森林/, "forest conservation"],
    [/碳排放/, "carbon emissions"], [/气候变化/, "climate change"],
    [/机器学习/, "machine learning"], [/深度学习/, "deep learning"],
    [/神经网络/, "neural networks"], [/自然语言处理/, "natural language processing"],
    [/系统综述/, "systematic review"], [/案例研究/, "case study"],
  ];
  function expand(text) {
    const topic = text.replace(bareQuestion, " ").trim() || text;
    const extra = domain.filter(([re]) => re.test(topic)).map(([, term]) => term);
    return [topic, ...extra].join(" ");
  }

  function asset(extension) {
    return new Promise((resolve, reject) => {
      const request = new XMLHttpRequest();
      request.open("GET", "chrome://zdsfinal/content/vendor/potion-zh-en." + extension, true);
      if (extension === "bin") request.responseType = "arraybuffer";
      else request.overrideMimeType("text/plain; charset=utf-8");
      request.onload = () => resolve(request.response);
      request.onerror = request.onabort = () => reject(new Error("无法读取内置向量模型。"));
      request.send();
    });
  }

  class Encoder {
    constructor(vocabulary, buffer) {
      const words = vocabulary.split(/\r?\n/);
      const header = new DataView(buffer);
      if (words.length !== 224342 || words[0] !== "▁" || header.getUint32(0) !== 0x5a445331 ||
          header.getUint32(4, true) !== words.length || header.getUint32(8, true) !== DIM ||
          header.getUint32(12, true) !== ROW || buffer.byteLength !== 16 + words.length * ROW) {
        throw new Error("内置向量模型格式异常。");
      }
      this.bytes = new Uint8Array(buffer, 16);
      this.data = new DataView(buffer, 16);
      this.ids = new Map();
      this.cache = new Map();
      for (let i = 0; i < words.length; i++) this.ids.set(words[i], i * ROW);
    }

    // Unigram 最大概率切分。缓存常见词，限制异常长词的搜索宽度和缓存占用。
    tokens(word) {
      const cached = this.cache.get(word);
      if (cached) return cached;
      const text = "▁" + word;
      const n = text.length;
      const best = new Float64Array(n + 1).fill(-Infinity);
      best[0] = 0;
      const prev = new Int32Array(n + 1), offsets = new Int32Array(n + 1);
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j <= Math.min(i + 24, n); j++) {
          const offset = this.ids.get(text.slice(i, j));
          if (offset === undefined && j !== i + 1) continue;
          const cost = best[i] + (offset === undefined ? -25 : this.data.getFloat32(offset, true));
          if (cost > best[j]) {
            best[j] = cost;
            prev[j] = i;
            offsets[j] = offset ?? -1;
          }
        }
      }
      const result = [];
      for (let i = n; i; i = prev[i]) {
        if (offsets[i] > 0) result.push(offsets[i]);
      }
      if (word.length <= 48) {
        if (this.cache.size >= 24000) this.cache.clear();
        this.cache.set(word, result);
      }
      return result;
    }

    encode(text) {
      const out = new Float32Array(DIM);
      const words = text.normalize("NFKC").toLowerCase().match(/[a-z0-9α-ω]{1,80}|[\u3400-\u9fff]{1,80}/g) || [];
      for (const word of words) {
        for (const offset of this.tokens(word)) {
          const scale = this.data.getFloat32(offset + 4, true);
          for (let k = 0, b = offset + 8; k < DIM; k += 2, b++) {
            const q = this.bytes[b];
            out[k] += ((q & 15) - 8) * scale;
            out[k + 1] += ((q >> 4) - 8) * scale;
          }
        }
      }
      const length = Math.hypot(...out);
      if (!length) return null;
      for (let i = 0; i < DIM; i++) out[i] /= length;
      return out;
    }
  }

  // 文件头记录索引版本、正文指纹和数据校验值。已移除的附件不会从目录重新发现。
  function fingerprint(text, h = 2166136261) {
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return h >>> 0;
  }
  function checksum(bytes) {
    let h = 2166136261;
    for (let i = 16; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 16777619);
    return h >>> 0;
  }

  function cosine(q, rows, start) {
    let dot = 0, norm = 0;
    for (let i = 0; i < DIM; i++) {
      const x = rows[start + i];
      dot += x * q[i];
      norm += x * x;
    }
    return norm ? Math.max(-1, Math.min(1, dot / Math.sqrt(norm))) : 0;
  }

  return class DeepSeekLibraryVectors {
    constructor(index) {
      this.index = index;
    }

    release() {
      this.loading = null;
    }

    async load() {
      if (!this.loading) {
        this.index.plugin.registerChrome();
        const pending = Promise.all([asset("txt"), asset("bin")])
          .then(([vocab, weights]) => new Encoder(vocab, weights))
          .catch(error => {
            if (this.loading === pending) this.loading = null;
            Zotero.logError(error);
            throw new Error("无法加载内置向量模型，请检查安装包或切换至「关键词」。");
          });
        this.loading = pending;
      }
      return this.loading;
    }

    async prepare(query, signal) {
      const encoder = await this.load();
      this.index.check(signal);
      const q = query && encoder.encode(expand(query));
      const stats = { vectorReused: 0, vectorUpdated: 0 };
      return { stats, score: async paper => {
        const key = paper.libraryID + "-" + paper.key;
        const meta = [paper.title, paper.tags, paper.abstract].filter(Boolean).join("\n");
        const vectors = await this.rows(encoder, key + "-meta", 0, [{ id: "meta", text: meta }], stats, signal);
        const files = [];
        for (const file of paper.files) {
          const rows = await this.rows(encoder, file.key, file.stamp, file.blocks, stats, signal);
          if (q) files.push(file.blocks.map((_, i) => cosine(q, rows, DIM * i)));
        }
        return { meta: q ? cosine(q, vectors, 0) : 0, files, threshold: 0.38 };
      }};
    }

    async rows(encoder, key, stamp, blocks, stats, signal) {
      this.index.check(signal);
      if (!/^\d+-[A-Za-z0-9]+(?:-meta)?$/.test(key)) throw new Error("无效的文献向量索引键。");
      const path = PathUtils.join(this.index.directory, key + ".vec");
      let hash = fingerprint(key + "/" + stamp);
      for (const block of blocks) hash = fingerprint(block.text, fingerprint(block.id, hash));
      const size = 16 + DIM * blocks.length;
      try {
        const bytes = await IOUtils.read(path);
        const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (bytes.length === size && header.getUint32(0) === 0x5a564543 &&
            header.getUint32(4) === CACHE_VERSION && header.getUint32(8) === hash &&
            header.getUint32(12) === checksum(bytes)) {
          stats.vectorReused++;
          return new Int8Array(bytes.buffer, bytes.byteOffset + 16, size - 16);
        }
      } catch {} // 不存在、截断或版本已变时重建，不能使用过时的向量。
      const bytes = new Uint8Array(size), header = new DataView(bytes.buffer);
      const rows = new Int8Array(bytes.buffer, 16);
      let start = Date.now();
      for (let i = 0; i < blocks.length; i++) {
        if (Date.now() - start > 26) {
          await pause();
          start = Date.now();
        }
        this.index.check(signal);
        const vector = encoder.encode(blocks[i].text);
        if (!vector) continue;
        let max = 0;
        for (let j = 0; j < DIM; j++) max = Math.max(max, Math.abs(vector[j]));
        for (let j = 0; j < DIM; j++) rows[i * DIM + j] = Math.round(vector[j] * 127 / max);
      }
      header.setUint32(0, 0x5a564543);
      header.setUint32(4, CACHE_VERSION);
      header.setUint32(8, hash);
      header.setUint32(12, checksum(bytes));
      this.index.check(signal);
      try {
        await IOUtils.write(path, bytes, { tmpPath: path + ".tmp" });
      } catch {
        throw new Error("无法保存本地向量索引，请检查数据目录权限和剩余空间。");
      }
      stats.vectorUpdated++;
      return rows;
    }
  };
})();
