/* Zotero DeepSeek 助手 —— 结果窗口 */
/* global Components, Services, ChromeUtils */
var { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");

(function () {
  let args = {};
  try {
    // 参数经窗口名 + Zotero.DeepSeek._windowArgs 桥接（openWindow 不接受字符串参数）
    const token = window.name || "";
    const argMap = Zotero.DeepSeek && Zotero.DeepSeek._windowArgs;
    args = (argMap && argMap.get(token)) || {};
  } catch (e) {}

  const mode = args.mode || "summary";
  const itemID = args.itemID || null;
  const sourceText = args.text || "";

  const MODE_LABELS = {
    summary: "文献智能总结",
    innovations: "创新点提取",
    methods: "试验方法提取",
    translate: "划词翻译",
    compare: "多篇对比",
    organize: "阅读笔记整理",
  };
  const TAB_DEFS = {
    summary: [
      ["overview", "💡 一句话概括"],
      ["summary", "📄 摘要"],
      ["innovations", "✨ 创新点"],
      ["methods", "🧪 试验方法"],
      ["results", "📊 主要结果"],
      ["limitations", "⚠️ 局限与展望"],
    ],
    innovations: [["content", "✨ 创新点"]],
    methods: [["content", "🧪 试验方法"]],
    translate: [["content", "🌐 译文"]],
    compare: [["content", "📊 对比表"]],
    organize: [["content", "📝 整理笔记"]],
  };

  let payload = null;
  const $ = (id) => document.getElementById(id);

  function setStatus(msg) {
    $("status").textContent = msg;
  }

  function setBusy(busy) {
    $("btn-rerun").disabled = busy;
    $("btn-save").disabled = busy;
  }

  /* ================= 文本工具 ================= */

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]));
  }

  function unescapeHtml(s) {
    return String(s)
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&");
  }

  function inline(s) {
    s = escapeHtml(s);
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/\*([^*]+)\*/g, "<em>$1</em>");
    s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
    return s;
  }

  // 极简 Markdown → HTML（标题/列表/加粗/行内代码）
  function mdToHtml(md) {
    const lines = String(md || "").split(/\r?\n/);
    const out = [];
    let inList = false;
    let listType = null;
    const flushList = () => {
      if (inList) {
        out.push("</" + listType + ">");
        inList = false;
        listType = null;
      }
    };
    for (const line of lines) {
      const t = line.trim();
      if (!t) {
        flushList();
        continue;
      }
      let m;
      if ((m = t.match(/^###\s+(.*)/))) { flushList(); out.push("<h3>" + inline(m[1]) + "</h3>"); continue; }
      if ((m = t.match(/^##\s+(.*)/))) { flushList(); out.push("<h2>" + inline(m[1]) + "</h2>"); continue; }
      if ((m = t.match(/^#\s+(.*)/))) { flushList(); out.push("<h2>" + inline(m[1]) + "</h2>"); continue; }
      if ((m = t.match(/^[-*•]\s+(.*)/))) {
        if (!inList || listType !== "ul") { flushList(); out.push("<ul>"); listType = "ul"; inList = true; }
        out.push("<li>" + inline(m[1]) + "</li>");
        continue;
      }
      if ((m = t.match(/^(\d+)[.)、]\s*(.*)/))) {
        if (!inList || listType !== "ol") { flushList(); out.push("<ol>"); listType = "ol"; inList = true; }
        out.push("<li>" + inline(m[2]) + "</li>");
        continue;
      }
      flushList();
      out.push("<p>" + inline(t) + "</p>");
    }
    flushList();
    return out.join("\n");
  }

  /* ================= 内容渲染 ================= */

  function p(t) {
    return "<p>" + escapeHtml(t || "（无内容）") + "</p>";
  }

  function htmlForTab(id) {
    const r = (payload && payload.result) || {};
    if (mode === "summary") {
      if (r.invalid) {
        return id === "summary" ? mdToHtml(r.raw || "") : "";
      }
      switch (id) {
        case "overview":
          return (
            '<div class="callout">' + escapeHtml(r.oneSentence || "（无内容）") + "</div>" +
            keywordsHtml(r.keywords)
          );
        case "summary":
          return p(r.summary);
        case "innovations":
          return innovationsHtml(r.innovations);
        case "methods":
          return p(r.methods);
        case "results":
          return p(r.results);
        case "limitations":
          return p(r.limitations || "（论文未提及）");
      }
    } else if (mode === "translate") {
      return p(r.translation);
    } else if (mode === "compare") {
      return compareHtml(r);
    } else {
      return mdToHtml(r.markdown || "");
    }
    return "";
  }

  // 对比表：overview + HTML 表格
  function compareHtml(r) {
    if (r.invalid) {
      return mdToHtml(r.raw || "");
    }
    const rows = Array.isArray(r.rows) ? r.rows : [];
    const head = "<p>" + escapeHtml(r.overview || "（无整体总结）") + "</p>";
    if (!rows.length) {
      return head + p("（未生成对比行）");
    }
    const cols = [
      ["ref", "#"],
      ["title", "文献"],
      ["question", "研究问题"],
      ["method", "方法"],
      ["dataset", "数据集"],
      ["metrics", "评估指标"],
      ["findings", "主要结论"],
      ["innovations", "创新点"],
    ];
    const thead =
      "<tr>" + cols.map((c) => "<th>" + c[1] + "</th>").join("") + "</tr>";
    const tbody = rows
      .map(
        (row) =>
          "<tr>" +
          cols.map((c) => "<td>" + escapeHtml(row[c[0]] || "—") + "</td>").join("") +
          "</tr>"
      )
      .join("");
    return (
      head +
      '<div class="table-wrap"><table>' + thead + tbody + "</table></div>"
    );
  }

  function keywordsHtml(kw) {
    if (!Array.isArray(kw) || !kw.length) {
      return "";
    }
    return (
      "<p>" +
      kw.map((k) => '<span class="kw">' + escapeHtml(k) + "</span>").join("") +
      "</p>"
    );
  }

  function innovationsHtml(list) {
    const arr = Array.isArray(list) ? list : list ? [list] : [];
    if (!arr.length) {
      return p("（未提取到创新点）");
    }
    return arr
      .map(
        (t, i) =>
          '<div class="innov"><strong>创新点 ' + (i + 1) + "：</strong>" + escapeHtml(t) + "</div>"
      )
      .join("");
  }

  function render() {
    document.title = MODE_LABELS[mode] + " - DeepSeek 助手";
    $("title").textContent = MODE_LABELS[mode];
    renderMeta();
    renderTabs();
    showTab(TAB_DEFS[mode][0][0]);
  }

  function renderMeta() {
    const metaEl = $("meta");
    metaEl.innerHTML = "";
    if (mode === "translate") {
      const sub = document.createElement("div");
      sub.className = "sub";
      sub.textContent = "原文（" + sourceText.length + " 字符）";
      const box = document.createElement("div");
      box.className = "srcbox";
      box.textContent = sourceText;
      metaEl.appendChild(sub);
      metaEl.appendChild(box);
      return;
    }
    const meta = (payload && payload.meta) || {};
    if (mode === "compare") {
      const h = document.createElement("h2");
      h.textContent = "共 " + (meta.compareCount || 0) + " 篇文献对比";
      metaEl.appendChild(h);
      const sub = document.createElement("div");
      sub.className = "sub";
      const bits = [];
      bits.push("模型：" + Zotero.DeepSeek.api.getPref("model", "deepseek-chat"));
      if (payload && payload.elapsedMs) {
        bits.push("耗时 " + (payload.elapsedMs / 1000).toFixed(1) + "s");
      }
      sub.textContent = bits.join(" · ");
      metaEl.appendChild(sub);
      if (Array.isArray(meta.titles) && meta.titles.length) {
        const list = document.createElement("div");
        list.className = "sub";
        list.style.marginTop = "6px";
        list.textContent = meta.titles.map((t, i) => i + 1 + ". " + (t || "")).join("；");
        metaEl.appendChild(list);
      }
      return;
    }
    let item = null;
    try {
      item = itemID ? Zotero.Items.get(itemID) : null;
    } catch (e) {}
    const title = meta.title || (item ? item.getField("title") : "");
    const h = document.createElement("h2");
    h.textContent = title || "（无标题）";
    metaEl.appendChild(h);
    const sub = document.createElement("div");
    sub.className = "sub";
    const bits = [];
    if (meta.creators) bits.push("作者：" + meta.creators);
    if (meta.publicationTitle) bits.push(meta.publicationTitle);
    if (meta.date) bits.push(meta.date);
    if (meta.doi) bits.push("DOI: " + meta.doi);
    if (payload) {
      bits.push(
        "正文：" +
          (payload.fulltextChars
            ? "已读取 " + payload.fulltextChars.toLocaleString() + " 字符"
            : "未获取（仅基于摘要分析）")
      );
      bits.push("模型：" + Zotero.DeepSeek.api.getPref("model", "deepseek-chat"));
      if (payload.elapsedMs) {
        bits.push("耗时 " + (payload.elapsedMs / 1000).toFixed(1) + "s");
      }
    }
    sub.textContent = bits.join(" · ");
    metaEl.appendChild(sub);
  }

  function renderTabs() {
    const tabsEl = $("tabs");
    tabsEl.innerHTML = "";
    for (const [id, label] of TAB_DEFS[mode]) {
      const t = document.createElement("div");
      t.className = "tab";
      t.dataset.tab = id;
      t.textContent = label;
      t.addEventListener("click", () => showTab(id));
      tabsEl.appendChild(t);
    }
  }

  function showTab(id) {
    for (const t of $("tabs").children) {
      t.classList.toggle("active", t.dataset.tab === id);
    }
    $("content").innerHTML = htmlForTab(id);
  }

  function renderError(e) {
    setStatus("生成失败");
    $("content").innerHTML = "";
    const box = document.createElement("div");
    box.className = "error-box";
    box.textContent = (e && e.message) || String(e);
    $("content").appendChild(box);
    if (e && e.code === "NO_API_KEY") {
      const btn = document.createElement("button");
      btn.className = "primary";
      btn.textContent = "打开设置，填写 API Key";
      btn.addEventListener("click", () => Zotero.DeepSeek.openPrefs());
      $("content").appendChild(btn);
    }
  }

  /* ================= 运行 ================= */

  async function run() {
    setBusy(true);
    setStatus("准备中…");
    $("tabs").innerHTML = "";
    $("meta").innerHTML = "";
    $("content").innerHTML =
      '<div class="loading-box"><span class="spinner"></span>正在调用 DeepSeek 生成，请稍候…</div>';
    try {
      payload = await Zotero.DeepSeek.runAnalysis({
        mode: mode,
        itemID: itemID,
        text: sourceText,
        ids: args.ids || null,
        onProgress: (m) => setStatus(m),
      });
      render();
    } catch (e) {
      renderError(e);
    } finally {
      setBusy(false);
    }
  }

  /* ================= 保存 / 复制 ================= */

  function buildNoteHTML() {
    const parts = [];
    for (const [id] of TAB_DEFS[mode]) {
      const html = htmlForTab(id);
      if (html) {
        parts.push(html);
      }
    }
    return parts.join('<hr style="border:none;border-top:1px dashed #d0d5dd;margin:12px 0;"/>');
  }

  async function saveAsNote() {
    if (!payload || mode === "translate") {
      return;
    }
    setStatus("正在保存为笔记…");
    try {
      const note = new Zotero.Item("note");
      if (mode === "compare") {
        // 多篇对比不属于某一篇文献，保存为独立笔记
        const md = compareMarkdown((payload && payload.result) || {});
        note.setNote(
          '<h1>' + escapeHtml("DeepSeek · " + MODE_LABELS[mode]) + "</h1>" +
          "<div>" + escapeHtml(md).replace(/\n/g, "<br/>") + "</div>"
        );
      } else {
        let item;
        try {
          item = Zotero.Items.get(itemID);
        } catch (e) {
          setStatus("保存失败：未找到文献条目");
          return;
        }
        note.parentID = item.id;
        const meta = payload.meta || {};
        const title = meta.title || item.getField("title") || "文献分析";
        note.setNote(
          '<h1>' + escapeHtml("DeepSeek · " + MODE_LABELS[mode]) + "</h1>" +
          '<p><em>' + escapeHtml(title) + "</em></p>" +
          buildNoteHTML()
        );
      }
      await note.saveTx();
      setStatus(
        mode === "compare"
          ? "✅ 已保存为独立笔记（在文献库中可见）"
          : "✅ 已保存为条目子笔记：" + MODE_LABELS[mode]
      );
    } catch (e) {
      setStatus("保存失败：" + e);
    }
  }

  function copyText(text) {
    const helper = Components.classes["@mozilla.org/widget/clipboardhelper;1"].getService(
      Components.interfaces.nsIClipboardHelper
    );
    helper.copyString(text);
  }

  function plainForAll() {
    if (mode === "compare") {
      return compareMarkdown((payload && payload.result) || {});
    }
    const parts = [];
    for (const [id, label] of TAB_DEFS[mode]) {
      const html = htmlForTab(id);
      if (!html) {
        continue;
      }
      parts.push("【" + label + "】");
      parts.push(unescapeHtml(html.replace(/<[^>]+>/g, "")).trim());
      parts.push("");
    }
    return parts.join("\n");
  }

  function compareMarkdown(r) {
    if (!r || r.invalid) {
      return String((r && r.raw) || "");
    }
    const rows = Array.isArray(r.rows) ? r.rows : [];
    const cols = [
      ["ref", "#"],
      ["title", "文献"],
      ["question", "研究问题"],
      ["method", "方法"],
      ["dataset", "数据集"],
      ["metrics", "评估指标"],
      ["findings", "主要结论"],
      ["innovations", "创新点"],
    ];
    const lines = [];
    lines.push("# 多篇文献对比");
    lines.push("");
    if (r.overview) {
      lines.push("## 整体总结");
      lines.push("");
      lines.push(r.overview);
      lines.push("");
    }
    lines.push("## 对比表");
    lines.push("");
    lines.push("| " + cols.map((c) => c[1]).join(" | ") + " |");
    lines.push("|" + cols.map(() => "---").join("|") + "|");
    for (const row of rows) {
      lines.push("| " + cols.map((c) => String(row[c[0]] || "—").replace(/\|/g, "\\|")).join(" | ") + " |");
    }
    return lines.join("\n");
  }

  function copyAll() {
    try {
      copyText(plainForAll());
      setStatus("✅ 已复制到剪贴板");
    } catch (e) {
      setStatus("复制失败：" + e);
    }
  }

  /* ================= 初始化 ================= */

  $("btn-rerun").addEventListener("click", run);
  $("btn-save").addEventListener("click", saveAsNote);
  $("btn-copy").addEventListener("click", copyAll);
  $("btn-close").addEventListener("click", () => window.close());
  $("btn-save").hidden = mode === "translate";
  // 对比模式下「复制全部」输出 Markdown 表格，「保存为笔记」存为独立笔记
  $("btn-copy").textContent = mode === "compare" ? "复制 Markdown" : "复制全部";

  run();
})();
