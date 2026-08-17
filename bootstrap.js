/*
 * Zotero DeepSeek 助手 —— bootstrap 入口（Zotero 9）
 *
 * Zotero 9 的插件运行环境（见 Zotero 源码 xpcom/plugins.js）：
 *   - 本文件被 loadSubScriptWithOptions 加载进一个 system 权限沙箱；
 *   - 沙箱全局变量：Zotero、Services、ChromeUtils、IOUtils、PathUtils、
 *     fetch、XMLHttpRequest、URL、Localization、定时器，以及各 REASONS 常量；
 *   - 没有 Components / Cu / Cc / Ci，需要服务请用 XPCOMUtils.defineLazyServiceGetter。
 *   - startup(data, reason) 中 data = { id, version, rootURI }，不可等待
 *     Zotero.uiReadyPromise（会死锁），主窗口菜单请使用 onMainWindowLoad 钩子。
 */

var Zotero_DeepSeek;

function log(msg) {
  try {
    Zotero.debug("[zotero-deepseek] " + msg);
  } catch (e) {}
}

function loadContentScripts(rootURI) {
  var files = [
    "content/api.js",
    "content/prompts.js",
    "content/extract.js",
    "content/reader-popup.js",
    "content/core.js",
  ];
  for (let f of files) {
    Services.scriptloader.loadSubScriptWithOptions(rootURI + f, {
      target: globalThis,
      ignoreCache: true,
    });
  }
}

function startup(data, reason) {
  log("startup reason=" + reason + " version=" + data.version);
  loadContentScripts(data.rootURI);
  Zotero_DeepSeek = new ZoteroDeepSeek(data);
  // startup() 返回 Promise，plugins.js 会等待它
  return Zotero_DeepSeek.startup(reason);
}

function shutdown(data, reason) {
  log("shutdown reason=" + reason);
  if (Zotero_DeepSeek) {
    const inst = Zotero_DeepSeek;
    Zotero_DeepSeek = undefined;
    inst.shutdown(reason);
  }
}

function onMainWindowLoad(data, reason) {
  if (Zotero_DeepSeek) {
    Zotero_DeepSeek.onMainWindowLoad(data.window);
  }
}

function onMainWindowUnload(data, reason) {
  if (Zotero_DeepSeek) {
    Zotero_DeepSeek.onMainWindowUnload(data.window);
  }
}

function install(data, reason) {
  log("install reason=" + reason);
}

function uninstall(data, reason) {
  log("uninstall reason=" + reason);
  // 卸载时清除 API Key（其余偏好保留，便于重新安装）
  try {
    if (Zotero.Prefs.get("extensions.zoterodeepseek.apiKey", true) !== undefined) {
      Zotero.Prefs.clear("extensions.zoterodeepseek.apiKey", true);
    }
  } catch (e) {}
}
