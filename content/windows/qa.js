/* Zotero DeepSeek 助手 —— 独立问答窗口与阅读器共用同一会话和界面。 */
var { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");

(function () {
  const plugin = Zotero.DeepSeek;
  const root = document.getElementById("qa-root");
  const args = plugin?._windowArgs?.get(window.name);
  plugin?._windowArgs?.delete(window.name);
  if (!args?.itemID) {
    root.textContent = "找不到当前文献，请从文献库重新打开论文问答。";
    return;
  }

  const chat = plugin.chatUI.mount(root, args.itemID, { standalone: true });
  window.__zdsSend = chat.send;
  window.addEventListener("unload", chat.destroy, { once: true });
  chat.focus();
  if (args.initialQuestion) {
    chat.send(args.initialQuestion);
  }
})();
