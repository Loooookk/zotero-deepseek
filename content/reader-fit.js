/* PDF 问答分栏。自动适配只在本栏可见、纸面原本放得下却因分栏溢出时介入。 */
var DSReaderFit = class DSReaderFit {
  constructor(panel, button, details, itemID) {
    this.panel = panel;
    this.button = button;
    this.details = details;
    this.itemID = itemID;
    this.win = panel.ownerDocument.defaultView;
    this.rail = panel.ownerDocument.getElementById("zotero-context-pane");
    this.viewport = panel.closest(".zotero-view-item");
    this.tab = panel.ownerDocument.getElementById(details.tabID);
    this.states = new Map();
    this.schedule = () => {
      if (this.closed) return;
      this.win.clearTimeout(this.timer);
      this.timer = this.win.setTimeout(() => this.refresh(), 100);
    };
    this.resize = new this.win.ResizeObserver(this.schedule);
    for (const node of [panel, this.rail, this.viewport, this.tab]) if (node) this.resize.observe(node);
    if (this.win.IntersectionObserver) {
      this.visible = new this.win.IntersectionObserver(this.schedule, {threshold:[0, 0.4, 0.8]});
      this.visible.observe(panel);
    }
    for (const event of ["tab-context-pane-toggle","tab-selection-change"]) this.tab?.addEventListener(event,this.schedule);
    this.schedule();
  }

  static viewer(view) {
    return view?._iframeWindow?.PDFViewerApplication?.pdfViewer;
  }

  static adjust(view, state, extra, manual = false) {
    const pdf = this.viewer(view);
    const width = pdf?.container?.clientWidth;
    if (!width || width < 100 || !pdf.currentScaleValue || !pdf.pagesCount) return;
    const value = String(pdf.currentScaleValue);
    if (manual) {
      view.zoomPageWidth();
      state.saved = null;
      state.manual = true;
      return;
    }
    // 用户放大看图、改为适应整页等操作优先。直到本次分栏关闭，停止自动改变比例。
    if (state.last && value !== state.last) {
      state.manual = true;
      state.saved = null;
    }
    state.last = value;
    if (state.manual || state.saved || pdf.isInPresentationMode) return;
    if (["auto", "page-fit", "page-width"].includes(value)) return;
    const numeric = Number(value);
    if (!(numeric > 0 && Number.isFinite(numeric))) return;
    const page = pdf.getPageView(pdf.currentPageNumber - 1)?.div;
    if (!page) return;
    // 当前页宽才可用作判断依据，多尺寸文档、横向滚动下 scrollWidth 可能是所有页之和。
    const pageWidth = page.getBoundingClientRect().width;
    if (pageWidth <= width + 2 || pageWidth > width + extra + 4) return;
    view.zoomPageWidth();
    if (pdf.currentScaleValue === "page-width") {
      state.saved = numeric;
      state.last = "page-width";
    }
  }

  restore() {
    for (const [view, state] of this.states) {
      try {
        const pdf = DSReaderFit.viewer(view);
        if (state.saved && pdf?.currentScaleValue === "page-width" && pdf.container?.clientWidth) {
          pdf.currentScale = state.saved;
        }
      } catch {} // 关闭标签时其 PDF 窗口可能已销毁
    }
    this.states.clear();
  }

  refresh(manual = false) {
    try {
      if (this.closed || !this.panel.isConnected) return;
      const tabID = this.details.tabID;
      if (!tabID || this.win.Zotero_Tabs?.selectedID !== tabID) return;
      const rail = this.rail;
      if (this.win.ZoteroContextPane?.collapsed === true || rail?.classList.contains("stacked")) {
        this.restore();
        if (!manual) return;
      }
      const rect = this.panel.getBoundingClientRect();
      const frame = this.viewport?.getBoundingClientRect();
      if (!rect.width || !rect.height || !frame?.height || rect.top >= frame.bottom - 8 || rect.bottom <= frame.top + 8) return;
      const reader = Zotero.Reader.getByTabID(tabID);
      if (!reader || reader.itemID !== this.itemID || (reader.type && reader.type !== "pdf")) return;
      if (reader._initPromise && this.waiting !== reader) {
        this.waiting = reader;
        reader._initPromise.then(this.schedule, () => {});
      }
      const core = reader._internalReader;
      if (!core) return;
      const views = [core._primaryView, core._secondaryView].filter(Boolean);
      for (const old of this.states.keys()) if (!views.includes(old)) this.states.delete(old);
      const active = core._lastView || views[0];
      const extra = rail?.getBoundingClientRect().width || rect.width;
      const split = views.length > 1 && core._state?.splitType === "vertical";
      for (const view of views) {
        if (!this.states.has(view)) {
          this.states.set(view, {});
          view.initializedPromise?.then(this.schedule, () => {});
        }
        if (manual && view !== active) continue;
        const pdf = DSReaderFit.viewer(view);
        if (!pdf?.pdfDocument || !pdf.pagesCount) continue;
        const fraction = split ? pdf.container.clientWidth / Math.max(1, this.tab?.clientWidth || this.win.innerWidth) : 1;
        DSReaderFit.adjust(view,this.states.get(view),extra * Math.min(1,fraction),manual);
      }
    } catch {
      // 旧版本阅读器没有对应接口时，问答、文库和独立窗口仍可使用。
      if (manual) this.button.title = "请在 PDF 阅读器中选择「适合页宽」";
    }
  }

  destroy() {
    this.closed = true;
    this.win.clearTimeout(this.timer);
    this.resize.disconnect();
    this.visible?.disconnect();
    for (const event of ["tab-context-pane-toggle","tab-selection-change"]) this.tab?.removeEventListener(event,this.schedule);
    this.restore();
  }
};
