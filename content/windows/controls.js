// 窗口内的动态弹窗和输入框共用同一套监听。侧栏和论文问答由 chat-ui 单独挂载。
var zdsMenus = null;
if (ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs").Zotero.isWin) {
  const editing = new ZDSEditMenu(document);
  zdsMenus = new ZDSSelect(document);
  window.addEventListener("unload", () => {
    editing.destroy();
    zdsMenus.destroy();
  }, { once: true });
}
