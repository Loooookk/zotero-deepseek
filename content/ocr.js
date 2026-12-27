/* macOS 的 PDFKit 与 Vision。独立进程逐页输出 JSON，不落地图片，不改写 PDF。
 * 脚本固定，路径始终作为独立参数传入。分批结束进程以释放原生图像和识别模型占用。 */
var DeepSeekOCR = class DeepSeekOCR {
  constructor(plugin) {
    this.plugin = plugin;
    this.index = plugin.library.index;
    this.jobs = new Map();
  }

  get supported() { return Services.appinfo.OS === "Darwin"; }

  open(itemID) {
    const item = Zotero.Items.get(itemID);
    const pdf = item && !item.deleted && this.plugin.sources.attachmentFor(item);
    if (!pdf || pdf.deleted) return this.plugin.alert("请选择包含本机 PDF 的文献，或直接选择 PDF 附件。");
    if (!this.supported) return this.plugin.alert("当前版本的本机文字识别需要 macOS 的 Vision 框架。");
    const name = "zoterodeepseek-ocr-" + pdf.id;
    const existing = Services.ww.getWindowByName(name, null);
    if (existing && !existing.closed) return existing.focus();
    this.plugin._windowArgs.set(name, { itemID: pdf.id });
    this.plugin.registerChrome();
    Services.ww.openWindow(null, "chrome://zdsfinal/content/windows/ocr.xhtml", name,
      "chrome,centerscreen,resizable=yes,width=720,height=610", null);
  }

  paths(pdf) {
    const key = this.plugin.sources.keyOf(pdf);
    if (!/^\d+-[A-Za-z0-9]+$/.test(key)) throw new Error("附件标识无效。");
    return { key, data: PathUtils.join(this.index.directory, key + ".json"),
      vector: PathUtils.join(this.index.directory, key + ".vec") };
  }

  async cached(pdf, stamp) {
    if (pdf.deleted || !Number.isFinite(stamp) || stamp <= 0) return null;
    const { key, data } = this.paths(pdf);
    let row;
    try { row = await IOUtils.readJSON(data); } catch { return null; }
    return this.valid(row, key, stamp) ? row : null;
  }

  valid(row, key, stamp) {
    if (row?.version !== 1 || row.key !== key || row.stamp !== stamp || row.ocr?.engine !== "vision-1" ||
        !Number.isSafeInteger(row.ocr.count) || row.ocr.count < 1 || row.ocr.count > 999999 ||
        !Array.isArray(row.ocr.pages) || !row.ocr.pages.length ||
        !row.ocr.pages.every((p, i, a) => Number.isSafeInteger(p) && p >= 1 && p <= row.ocr.count && (!i || p > a[i - 1])) ||
        !this.index.validBlocks(row.blocks)) return false;
    // 确认识别页与段落所在的物理页一一对应，防止损坏的索引错位。
    let i = 0;
    for (const block of row.blocks) {
      if (block.id.endsWith(".1") && Number(block.id.slice(1, -2)) !== row.ocr.pages[i++]) return false;
    }
    return i === row.ocr.pages.length;
  }

  async clear(pdf) {
    if (this.jobs.has(pdf.id)) throw new Error("请先停止识别。");
    return this.index.enqueue(async () => {
      if (!await this.cached(pdf, await pdf.attachmentModificationTime)) return;
      const { data, vector } = this.paths(pdf);
      await IOUtils.remove(vector, { ignoreAbsent: true });
      await IOUtils.remove(data, { ignoreAbsent: true });
      this.plugin.sources.clear();
    });
  }

  check(signal) {
    if (signal?.aborted) {
      const error = new Error("识别已停止。");
      error.name = "AbortError";
      throw error;
    }
  }

  cancelAll() {
    for (const job of this.jobs.values()) job.controller.abort();
  }

  shutdown() {
    this.cancelAll();
    return Promise.allSettled([...this.jobs.values()].map(job => job.promise));
  }

  recognize(pdf, onProgress) {
    if (!this.supported) throw new Error("当前系统不支持本机文字识别。");
    if (this.jobs.has(pdf.id)) throw new Error("这个附件正在识别中。");
    const controller = new (Zotero.getMainWindow().AbortController)();
    const promise = this.run(pdf, controller.signal, onProgress).finally(() => this.jobs.delete(pdf.id));
    this.jobs.set(pdf.id, { controller, promise });
    return { controller, promise };
  }

  async run(pdf, signal, onProgress) {
    const { key, data, vector } = this.paths(pdf);
    const stamp = await pdf.attachmentModificationTime;
    const path = await pdf.getFilePathAsync();
    if (pdf.deleted || !pdf.isPDFAttachment() || !Number.isFinite(stamp) || stamp <= 0 ||
        !path?.startsWith("/") || !await IOUtils.exists(path)) throw new Error("请先在本机下载并打开此 PDF。");
    const validate = async () => {
      if (pdf.deleted || this.plugin.sources.keyOf(pdf) !== key || await pdf.attachmentModificationTime !== stamp ||
          await pdf.getFilePathAsync() !== path) throw new Error("识别过程中附件已改变，请重新打开。");
      this.check(signal);
    };
    this.check(signal);
    const texts = [], pages = [];
    let count;
    do {
      await validate();
      const start = texts.length + 1;
      await this.batch(path, start, signal, row => {
        if (!Number.isSafeInteger(row?.count) || row.count < 1 || row.count > 999999 || (count && count !== row.count) ||
            row.page !== texts.length + 1 || row.page > row.count || typeof row.text !== "string") {
          throw new Error("识别结果缺页或顺序异常，已保留原索引。");
        }
        count = row.count;
        texts.push(row.text);
        if (row.text.trim()) pages.push(row.page);
        onProgress?.({ page: row.page, count, text: row.text, recognized: pages.length });
      });
      if (!count || texts.length !== Math.min(count, start + 7)) throw new Error("未收到完整识别结果，原索引未变更。");
    } while (texts.length < count);
    const blocks = this.plugin.sources.indexPages(texts);
    if (!pages.length || !this.index.validBlocks(blocks)) throw new Error("未识别到有效文字。请检查扫描页清晰度和方向。");
    const row = { version: 1, key, stamp, blocks, ocr: { engine: "vision-1", count, pages } };
    return this.index.enqueue(async () => {
      await validate();
      await IOUtils.makeDirectory(this.index.directory, { createAncestors: true, ignoreExisting: true });
      await IOUtils.remove(vector, { ignoreAbsent: true });
      await validate();
      await IOUtils.writeJSON(data, row, { tmpPath: data + ".tmp" });
      this.plugin.sources.clear();
      return row;
    });
  }

  async batch(path, start, signal, read) {
    const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
    const script = String.raw`
      ObjC.import("Vision");
      ObjC.import("PDFKit");
      ObjC.import("AppKit");
      function run(argv) {
        const pdf = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));
        const count = Number(pdf.pageCount);
        if (!count || pdf.isLocked) throw Error("PDF");
        const start = Number(argv[1]) - 1;
        for (let i = start; i < Math.min(count, start + 8); i++) {
          const page = pdf.pageAtIndex(i);
          page.displaysAnnotations = false;
          const image = page.thumbnailOfSizeForBox($.NSMakeSize(2200, 2200), 1);
          const handler = $.VNImageRequestHandler.alloc.initWithDataOptions(image.TIFFRepresentation, $.NSDictionary.dictionary);
          const request = $.VNRecognizeTextRequest.alloc.init;
          request.recognitionLevel = 0;
          request.recognitionLanguages = ["zh-Hans", "en-US"];
          request.usesLanguageCorrection = true;
          if (!handler.performRequestsError($.NSArray.arrayWithObject(request), Ref())) throw Error("OCR");
          const lines = [];
          const results = request.results;
          for (let j = 0; j < results.count; j++) {
            const best = results.objectAtIndex(j).topCandidates(1).firstObject;
            lines.push(ObjC.unwrap(best.string));
          }
          const row = JSON.stringify({ count, page: i + 1, text: lines.join("\n") }) + "\n";
          $.NSFileHandle.fileHandleWithStandardOutput.writeData($(row).dataUsingEncoding($.NSUTF8StringEncoding));
        }
      }
    `;
    this.check(signal);
    const proc = await Subprocess.call({ command: "/usr/bin/osascript",
      arguments: ["-l", "JavaScript", "-e", script, "--", path, String(start)] });
    const stop = () => { try { proc.kill(); } catch {} };
    signal.addEventListener("abort", stop, { once: true });
    let complete = false;
    try {
      this.check(signal);
      let buffered = "";
      for (;;) {
        const chunk = await proc.stdout.readString();
        this.check(signal);
        if (!chunk) break;
        const lines = (buffered + chunk).split("\n");
        buffered = lines.pop();
        for (const line of lines) if (line.trim()) read(JSON.parse(line));
      }
      const { exitCode } = await proc.wait();
      this.check(signal);
      complete = true;
      if (exitCode !== 0 || buffered.trim()) throw new Error("本机 OCR 失败，请检查 PDF 是否加密或损坏，并确认 macOS 支持中英文识别。");
    } catch (error) {
      this.check(signal);
      throw error;
    } finally {
      signal.removeEventListener("abort", stop);
      if (!complete) stop();
    }
  }
};
