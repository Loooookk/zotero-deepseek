/* Zotero DeepSeek 助手 —— 论文全文问答窗口 */
var { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");

(function () {
  // 参数经窗口名 + Zotero.DeepSeek._windowArgs 桥接（与结果窗口同一机制）
  let args = {};
  try {
    const token = window.name || "";
    const argMap = Zotero.DeepSeek && Zotero.DeepSeek._windowArgs;
    args = (argMap && argMap.get(token)) || {};
  } catch (e) {}

  const itemID = args.itemID || null;
  let history = []; // [{role: "user"|"assistant"|"error", content}]
  let busy = false;

  const $ = (id) => document.getElementById(id);

  const SUGGESTIONS = [
    "这篇论文要解决什么问题？核心贡献是什么？",
    "研究方法与实验设计是什么？",
    "主要结论是什么？有哪些关键数据支撑？",
    "论文有哪些局限性？",
    "与已有工作相比，创新点在哪里？",
  ];

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]));
  }

  function setStatus(msg) {
    $("status").textContent = msg;
  }

  function renderMeta() {
    const metaEl = $("meta");
    metaEl.innerHTML = "";
    if (!itemID) {
      return;
    }
    let title = "";
    try {
      const item = Zotero.Items.get(itemID);
      title = item.getField("title") || "";
    } catch (e) {}
    const wrap = document.createElement("div");
    wrap.className = "sub";
    const span = document.createElement("span");
    span.className = "paper";
    span.textContent = title || "（无标题）";
    wrap.appendChild(span);
    metaEl.appendChild(wrap);
  }

  function renderSuggestions() {
    const el = $("suggestions");
    el.innerHTML = "";
    for (const s of SUGGESTIONS) {
      const b = document.createElement("button");
      b.className = "sugg";
      b.textContent = s;
      b.addEventListener("click", () => send(s));
      el.appendChild(b);
    }
  }

  function renderChat() {
    const chat = $("chat");
    chat.innerHTML = "";
    if (!history.length) {
      const w = document.createElement("div");
      w.id = "welcome";
      w.innerHTML = "基于论文全文的对话助手<br/>可直接提问，或点击上面的快捷问题";
      chat.appendChild(w);
      return;
    }
    for (const m of history) {
      const div = document.createElement("div");
      div.className = "msg " + (m.role === "user" ? "user" : m.role === "error" ? "error" : "assistant");
      if (m.role === "user") {
        div.textContent = m.content;
      } else if (m.role === "error") {
        div.textContent = "❌ " + m.content;
      } else {
        // 回答用 HTML 渲染（简单 markdown 处理交给文本，保留换行）
        div.textContent = m.content;
      }
      chat.appendChild(div);
    }
    chat.scrollTop = chat.scrollHeight;
  }

  function renderError(e) {
    history.push({ role: "error", content: (e && e.message) || String(e) });
    renderChat();
    if (e && e.code === "NO_API_KEY") {
      // 在聊天区追加“打开设置”按钮
      const btn = document.createElement("button");
      btn.className = "primary";
      btn.textContent = "打开设置，填写 API Key";
      btn.addEventListener("click", () => {
        try {
          Zotero.DeepSeek.openPrefs();
        } catch (e2) {}
      });
      $("chat").appendChild(btn);
      $("chat").scrollTop = $("chat").scrollHeight;
    }
  }

  async function send(question) {
    if (busy) {
      return;
    }
    const text = (question == null ? $("input").value : question).trim();
    if (!text) {
      return;
    }
    $("input").value = "";
    busy = true;
    $("btn-send").disabled = true;
    history.push({ role: "user", content: text });
    renderChat();
    setStatus("正在调用 DeepSeek…");
    try {
      const { answer } = await Zotero.DeepSeek.runQa({
        itemID: itemID,
        history: history.filter((m) => m.role === "user" || m.role === "assistant").slice(),
        onProgress: (m) => setStatus(m),
      });
      history.push({ role: "assistant", content: answer });
      renderChat();
      setStatus("✅ 回答完成");
    } catch (e) {
      setStatus("生成失败");
      renderError(e);
    } finally {
      busy = false;
      $("btn-send").disabled = false;
      $("input").focus();
    }
  }

  async function saveAsNote() {
    const conv = history.filter((m) => m.role === "user" || m.role === "assistant");
    if (!conv.length) {
      setStatus("没有可保存的对话内容");
      return;
    }
    if (!itemID) {
      setStatus("保存失败：未找到文献条目");
      return;
    }
    let item;
    try {
      item = Zotero.Items.get(itemID);
    } catch (e) {
      setStatus("保存失败：未找到文献条目");
      return;
    }
    setStatus("正在保存为条目笔记…");
    try {
      const title = item.getField("title") || "文献";
      const html =
        "<h1>DeepSeek · 论文问答</h1>" +
        "<p><em>" + escapeHtml(title) + "</em></p>" +
        '<hr style="border:none;border-top:1px solid #d0d5dd;"/>' +
        conv
          .map((m) => {
            if (m.role === "user") {
              return "<p><strong>❓ " + escapeHtml(m.content) + "</strong></p>";
            }
            return "<div>" + escapeHtml(m.content).replace(/\n/g, "<br/>") + "</div>";
          })
          .join('<hr style="border:none;border-top:1px dashed #d0d5dd;margin:8px 0;"/>');
      const note = new Zotero.Item("note");
      note.parentID = item.id;
      note.setNote(html);
      await note.saveTx();
      setStatus("✅ 已保存为条目子笔记：" + title.slice(0, 30));
    } catch (e) {
      setStatus("保存失败：" + e);
    }
  }

  $("btn-send").addEventListener("click", () => send());
  $("btn-save-note").addEventListener("click", saveAsNote);
  $("btn-clear").addEventListener("click", () => {
    history = [];
    renderChat();
    setStatus("对话已清空（论文上下文仍缓存，可直接继续提问）");
  });
  $("btn-close").addEventListener("click", () => window.close());
  $("input").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      send();
    }
  });

  renderMeta();
  renderSuggestions();
  renderChat();
  $("input").focus();

  // 供核心层跨窗口调用（划词「问这篇论文」）与预设问题自动发送
  window.__zdsSend = (q) => {
    try {
      send(q);
    } catch (e) {}
  };
  if (args.initialQuestion) {
    Zotero.Promise.delay(300).then(() => send(args.initialQuestion));
  }
})();
