/*
 * PDF 阅读器划词翻译（Zotero 9 阅读器事件）
 *
 * Zotero 9 阅读器（React 版）在划词弹窗渲染时向 chrome 侧派发
 * customEvent（type = "renderTextSelectionPopup"），注册方式：
 *
 *   Zotero.Reader.registerEventListener(type, handler, pluginID);
 *
 * handler 收到的事件对象：
 *   { type, reader, doc, append, params }
 *   - doc     : 阅读器 iframe 的 document（chrome 权限可直改）
 *   - append  : 向划词弹窗追加按钮（跨域 clone，函数会被保留）
 *   - params  : { annotation: { text, ... } }，annotation.text 为选中文本
 */

var DeepSeekReaderPopup = (function () {
  const PLUGIN_ID = "zotero-deepseek@example.com";
  const EVENT_TYPE = "renderTextSelectionPopup";
  let handler = null;
  const styledDocs = new WeakSet();

  function register() {
    if (handler) {
      return;
    }
    handler = onPopup;
    try {
      Zotero.Reader.registerEventListener(EVENT_TYPE, handler, PLUGIN_ID);
      Zotero.debug("[zotero-deepseek] 阅读器划词翻译已注册");
    } catch (e) {
      Zotero.logError("[zotero-deepseek] register reader event failed: " + e);
      handler = null;
    }
  }

  function unregister() {
    if (!handler) {
      return;
    }
    try {
      Zotero.Reader.unregisterEventListener(EVENT_TYPE, handler);
    } catch (e) {}
    handler = null;
  }

  function onPopup(event) {
    try {
      const { doc, append, params, reader } = event || {};
      if (!doc || typeof append !== "function") {
        return;
      }
      if (doc.querySelector(".zds-popup-translate-btn")) {
        return; // 同一弹窗只加一次
      }
      const text = getSelectionText(reader, params);
      if (!text) {
        return;
      }
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "zds-popup-translate-btn";
      btn.textContent = "DeepSeek 翻译";
      btn.title = "使用 DeepSeek 将选中文本翻译为中文";
      btn.addEventListener("mousedown", (e) => e.stopPropagation());
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        translateSelection(reader, doc, text);
      });
      append(btn);

      // 「问这篇论文」：把选段发给论文问答窗口，结合全文解释
      const qaBtn = doc.createElement("button");
      qaBtn.type = "button";
      qaBtn.className = "zds-popup-translate-btn zds-popup-qa-btn";
      qaBtn.textContent = "请教此文";
      qaBtn.title = "结合论文全文，解读选中的这段文字";
      qaBtn.addEventListener("mousedown", (e) => e.stopPropagation());
      qaBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        askPaper(reader, text);
      });
      append(qaBtn);
    } catch (e) {
      Zotero.logError(e);
    }
  }

  function getSelectionText(reader, params) {
    try {
      if (reader && reader._iframeWindow) {
        const sel = reader._iframeWindow.getSelection();
        const s = sel && sel.toString().trim();
        if (s) {
          return s;
        }
      }
    } catch (e) {}
    try {
      const t = params && params.annotation && params.annotation.text;
      if (t && String(t).trim()) {
        return String(t).trim();
      }
    } catch (e) {}
    return "";
  }

  function askPaper(reader, text) {
    try {
      const itemID = reader && reader.itemID;
      if (!itemID) {
        Zotero.debug("[zotero-deepseek] 问论文失败：reader.itemID 缺失");
        return;
      }
      const question =
        "请结合论文上下文解释以下选段：先给出中文释义，再说明这段在论文中的作用，" +
        "以及它与论文主要结论的关系。\n\n选段：\n\"\"\"\n" + text + "\n\"\"\"";
      if (Zotero.DeepSeek && Zotero.DeepSeek.sendToQaWindow) {
        Zotero.DeepSeek.sendToQaWindow(itemID, question);
      }
    } catch (e) {
      Zotero.logError("[zotero-deepseek] 问论文异常: " + e);
    }
  }

  async function translateSelection(reader, doc, text) {
    const panel = createPanel(doc, reader);
    setLoading(panel);
    const t0 = Date.now();
    try {
      const result = await DeepSeekAPI.chat({
        system: DeepSeekPrompts.translateSystem(),
        user: DeepSeekPrompts.translateUser(text),
        temperature: 0.2,
        maxTokens: 4096,
        timeoutMs: 120000,
      });
      setResult(panel, result, Date.now() - t0);
    } catch (e) {
      setError(panel, e);
    }
  }

  function ensureStyles(doc) {
    if (styledDocs.has(doc)) {
      return;
    }
    styledDocs.add(doc);
    const style = doc.createElement("style");
    style.textContent = `
.zds-popup-translate-btn {
  font: 12px/1.4 -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif !important;
  color: #fff !important;
  background: #4d6bfe !important;
  border: 0 !important;
  border-radius: 6px !important;
  padding: 3px 9px !important;
  margin: 0 2px !important;
  cursor: pointer !important;
}
.zds-popup-translate-btn:hover { background: #3b56d4 !important; }
.zds-popup-qa-btn { background: #16a34a !important; }
.zds-popup-qa-btn:hover { background: #128a3e !important; }
.zds-translate-panel {
  position: absolute;
  z-index: 999999;
  width: 440px;
  max-width: calc(100vw - 24px);
  background: #ffffff;
  color: #1f2329;
  border: 1px solid #d6dae1;
  border-radius: 10px;
  box-shadow: 0 10px 32px rgba(0,0,0,.28);
  font: 13px/1.65 -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
}
.zds-translate-panel .zds-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 12px;
  border-bottom: 1px solid #eceff3;
  font-size: 12px;
  color: #6b7280;
  background: #fafbfc;
  border-radius: 10px 10px 0 0;
  user-select: none;
}
.zds-translate-panel .zds-head .zds-title { font-weight: 700; color: #4d6bfe; }
.zds-translate-panel .zds-head .zds-meta { flex: 1; }
.zds-translate-panel .zds-head button {
  border: 0; background: #eef0f4; border-radius: 6px; padding: 2px 9px;
  cursor: pointer; font-size: 12px; color: #374151;
}
.zds-translate-panel .zds-head button:hover { background: #e2e6ee; }
.zds-translate-panel .zds-body {
  padding: 10px 14px;
  max-height: 320px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}
.zds-translate-panel .zds-body.zds-error { color: #b42318; }
.zds-translate-panel .zds-body.zds-loading { color: #6b7280; }
`;
    (doc.head || doc.documentElement).appendChild(style);
  }

  function createPanel(doc, reader) {
    ensureStyles(doc);
    doc.querySelectorAll(".zds-translate-panel").forEach((n) => n.remove());

    const panel = doc.createElement("div");
    panel.className = "zds-translate-panel";

    const head = doc.createElement("div");
    head.className = "zds-head";
    const title = doc.createElement("span");
    title.className = "zds-title";
    title.textContent = "DeepSeek 翻译";
    const meta = doc.createElement("span");
    meta.className = "zds-meta";
    const copyBtn = doc.createElement("button");
    copyBtn.textContent = "复制";
    copyBtn.title = "复制译文";
    const closeBtn = doc.createElement("button");
    closeBtn.textContent = "✕";
    closeBtn.title = "关闭";
    head.appendChild(title);
    head.appendChild(meta);
    head.appendChild(copyBtn);
    head.appendChild(closeBtn);

    const body = doc.createElement("div");
    body.className = "zds-body";

    panel.appendChild(head);
    panel.appendChild(body);
    doc.body.appendChild(panel);
    positionPanel(panel, reader);

    panel._zdsBody = body;
    panel._zdsMeta = meta;
    panel._zdsResult = "";

    closeBtn.addEventListener("click", () => panel.remove());
    copyBtn.addEventListener("click", () => {
      try {
        ZDS_Services.clipboardHelper.copyString(panel._zdsResult || body.textContent);
        meta.textContent = "已复制 ✓";
      } catch (e) {}
    });

    // 点击面板外任意位置关闭
    const dismiss = (ev) => {
      if (panel.contains(ev.target)) {
        return;
      }
      panel.remove();
      doc.removeEventListener("mousedown", dismiss, true);
    };
    doc.addEventListener("mousedown", dismiss, true);

    return panel;
  }

  function positionPanel(panel, reader) {
    const win = panel.ownerDocument.defaultView;
    let left = 16;
    let top = 120;
    try {
      const sel = reader && reader._iframeWindow ? reader._iframeWindow.getSelection() : null;
      if (sel && sel.rangeCount) {
        const rect = sel.getRangeAt(0).getBoundingClientRect();
        if (rect && (rect.width || rect.height)) {
          left = rect.left;
          top = rect.bottom + 8;
        }
      }
    } catch (e) {}
    left = Math.max(8, Math.min(left, win.innerWidth - 460));
    top = Math.max(8, Math.min(top, win.innerHeight - 240));
    panel.style.left = left + "px";
    panel.style.top = top + "px";
  }

  function setLoading(panel) {
    panel._zdsBody.className = "zds-body zds-loading";
    panel._zdsBody.textContent = "⏳ 正在调用 DeepSeek 翻译…";
    panel._zdsMeta.textContent = DeepSeekAPI.getPref("model", "deepseek-chat");
  }

  function setResult(panel, text, elapsedMs) {
    panel._zdsBody.className = "zds-body";
    panel._zdsBody.textContent = text;
    panel._zdsResult = text;
    panel._zdsMeta.textContent =
      DeepSeekAPI.getPref("model", "deepseek-chat") + " · " + (elapsedMs / 1000).toFixed(1) + "s";
  }

  function setError(panel, e) {
    panel._zdsBody.className = "zds-body zds-error";
    let msg = (e && e.message) || "翻译失败";
    if (DeepSeekAPI.isNoKeyError(e)) {
      msg += "\n\n请点击“工具 → DeepSeek 助手 → 设置”填写 API Key。";
    }
    panel._zdsBody.textContent = msg;
    panel._zdsMeta.textContent = "失败";
  }

  return { register, unregister };
})();
