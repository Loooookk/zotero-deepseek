/* 仅加载 Zotero 内置 PDF.js。PDF 以本地字节传入独立的 content 窗口，
 * 不打开阅读器标签，不生成系统截图，也不读取用户标注。 */
var DSVisualPDF = class DSVisualPDF {
  constructor(plugin) {
    this.plugin = plugin;
  }

  check(signal) {
    if (signal?.aborted) throw new Error("已停止图文分析。");
  }

  // 被取消或损坏的 PDF.js 任务可能始终不结算，不能阻塞同项目后续文献。
  async wait(promise, signal, timeout = 30000) {
    let timer, abort;
    const stopped = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("PDF 页面处理超时。")), timeout);
      abort = () => reject(new Error("已停止图文分析。"));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
    try { return await Promise.race([promise, stopped]); }
    finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  async frame(main, browser, signal) {
    browser.setAttribute("type", "content");
    browser.setAttribute("hidden", "true");
    main.document.documentElement.appendChild(browser);
    const path = "resource://zotero/reader/pdf/web/viewer.html?file=";
    browser.setAttribute("src", path);
    const start = Date.now();
    while (Date.now() - start < 12000 && browser.isConnected) {
      this.check(signal);
      const win = browser.contentWindow && main.Cu.waiveXrays(browser.contentWindow);
      if (win?.location?.href === path && win.pdfjsLib?.getDocument) return win;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw new Error("无法加载 Zotero 内置 PDF 阅读组件。");
  }

  async open(ref, signal) {
    this.check(signal);
    const source = { sourceID: ref.sourceID, key: ref.key, stamp: ref.stamp };
    const validate = () => this.plugin.vision.validate(source);
    const item = await validate();
    const file = await item.getFilePathAsync();
    if (!file) throw new Error("本地没有此 PDF 附件。");
    const main = Zotero.getMainWindow();
    const { Cu } = main;
    const browser = main.document.createXULElement("browser");
    let loading, closing;
    const close = () => closing ||= (async () => {
      signal?.removeEventListener("abort", stop);
      try { if (loading) await this.wait(loading.destroy(), null, 2000); } catch {}
      finally { browser.remove(); }
    })();
    const stop = () => { void close(); };
    try {
      const win = await this.frame(main, browser, signal);
      const bytes = await IOUtils.read(file);
      await validate();
      this.check(signal);
      const lib = win.pdfjsLib;
      const base = "resource://zotero/reader/pdf/";
      lib.GlobalWorkerOptions.workerSrc = base + "build/pdf.worker.mjs";
      const options = Cu.waiveXrays(Cu.cloneInto({
        data: bytes, cMapUrl: base + "web/cmaps/", cMapPacked: true,
        standardFontDataUrl: base + "web/standard_fonts/", wasmUrl: base + "web/wasm/",
        isEvalSupported: false, enableXfa: false,
      }, win));
      loading = lib.getDocument(options);
      signal?.addEventListener("abort", stop, { once: true });
      const pdf = Cu.waiveXrays(await this.wait(loading.promise, signal));
      this.check(signal);
      const count = pdf.numPages;
      if (!Number.isSafeInteger(count) || count < 1) throw new Error("无法读取 PDF 页数。");
      const render = async (number, quality = "auto", active = signal) => {
        this.check(active);
        this.check(signal);
        if (closing || !Number.isInteger(number) || number < 1 || number > count) {
          throw new Error("PDF 已关闭或页码无效。");
        }
        await validate();
        const page = Cu.waiveXrays(await this.wait(pdf.getPage(number), active));
        const result = await this.jpeg(win, page, quality, active);
        this.check(signal);
        await validate();
        this.check(active);
        return result;
      };
      return { count, render, close };
    } catch (error) {
      await close();
      this.check(signal);
      throw error;
    }
  }

  async jpeg(win, page, quality, signal) {
    this.check(signal);
    const { Cu } = Zotero.getMainWindow();
    const viewport = scale => page.getViewport(Cu.cloneInto({ scale }, win));
    const unit = viewport(1);
    const size = Math.max(unit.width, unit.height);
    if (!Number.isFinite(size) || Math.min(unit.width, unit.height) <= 0) throw new Error("PDF 页面尺寸异常。");
    const edge = quality === "high" ? 2200 : quality === "low" ? 1050 : 1560;
    const target = viewport(edge / size);
    const canvas = win.document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(target.width));
    canvas.height = Math.max(1, Math.round(target.height));

    try {
      const options = Cu.waiveXrays(Cu.cloneInto({
        // 隐藏文档不触发 requestAnimationFrame，使用 PDF.js 的离屏打印渲染路径。
        canvasContext: canvas.getContext("2d"), annotationMode: 0, intent: "print", background: "#ffffff",
      }, win, { wrapReflectors: true }));
      options.viewport = target;
      const task = page.render(options);
      try { await this.wait(task.promise, signal); }
      catch (error) {
        try { task.cancel(); } catch {}
        throw error;
      }
      this.check(signal);
      const data = canvas.toDataURL("image/jpeg", quality === "high" ? 0.94 : 0.88);
      if (!data.startsWith("data:image/jpeg;base64,")) throw new Error("PDF 页面图像生成失败。");
      return data;
    } finally {
      canvas.width = canvas.height = 0;
      try { page.cleanup?.(); } catch {}
    }
  }
};
