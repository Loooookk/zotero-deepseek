/*
 * Zotero DeepSeek 助手 —— bootstrap 入口
 *
 * Zotero 的插件运行环境（见 Zotero 源码 xpcom/plugins.js）：
 *   - 本文件被 loadSubScriptWithOptions 加载进一个 system 权限沙箱；
 *   - 沙箱全局变量：Zotero、Services、ChromeUtils、IOUtils、PathUtils、
 *     fetch、XMLHttpRequest、URL、Localization、定时器，以及各 REASONS 常量；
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
    "content/vendor/markdown-it.umd.min.js",
    "content/vendor/katex.min.js",
    "content/vendor/highlight.min.js",
    "content/markdown.js",
    "content/usage.js",
    "content/plan-runtime.js",
    "content/plan-auth.js",
    "content/plan-client.js",
    "content/answer-context.js",
    "content/api.js",
    "content/prompts.js",
    "content/templates.js",
    "content/extract.js",
    "content/deep.js",
    "content/preview.js",
    "content/semantic.js",
    "content/sources.js",
    "content/citations.js",
    "content/archive.js",
    "content/workspace-state.js",
    "content/backup.js",
    "content/library-index.js",
    "content/library-rank.js",
    "content/discovery.js",
    "content/library-vectors.js",
    "content/library-history.js",
    "content/library.js",
    "content/library-tools.js",
    "content/research.js",
    "content/explore.js",
    "content/vision.js",
    "content/visual-prefs.js",
    "content/visual-pdf.js",
    "content/visual.js",
    "content/projects.js",
    "content/ocr.js",
    "content/reading.js",
    "content/reader-popup.js",
    "content/chats.js",
    "content/select-menu.js",
    "content/edit-menu.js",
    "content/reader-fit.js",
    "content/chat-ui.js",
    "content/sidebar.js",
    "content/tracker-feeds.js",
    "content/tracker-match.js",
    "content/tracker-ai.js",
    "content/tracker-file.js",
    "content/tracker-import.js",
    "content/tracker-store.js",
    "content/publication-lookup.js",
    "content/publication-annotations.js",
    "content/publication-compare.js",
    "content/publications.js",
    "content/tracker.js",
    "content/tracker-sync.js",
    "content/library-sync.js",
    "content/sync-targets.js",
    "content/sync-zotero.js",
    "content/sync-prompts.js",
    "content/chat-sync.js",
    "content/sync-diagnostics.js",
    "content/sync-service.js",
    "content/core.js",
  ];
  for (let f of files) {
    Services.scriptloader.loadSubScriptWithOptions(rootURI + f, {
      target: globalThis,
      ignoreCache: true,
      // Gecko 153 加载插件自身的 jar:file: 和 file: 脚本需要此选项。
      allowUnsafeURL: true,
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
    return inst.shutdown(reason);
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
  // Zotero 升级或降级插件时也会调用旧版本的 uninstall。
  if (reason !== ADDON_UNINSTALL) {
    return;
  }
  try { Services.prefs.deleteBranch("extensions.zoterodeepseek.planVault."); } catch {}
  // 卸载时清除 API Key（其余偏好保留，便于重新安装）
  try {
    if (Zotero.Prefs.get("extensions.zoterodeepseek.apiKey", true) !== undefined) {
      Zotero.Prefs.clear("extensions.zoterodeepseek.apiKey", true);
    }
    const pref = "extensions.zoterodeepseek.profiles";
    const saved = Zotero.Prefs.get(pref, true);
    if (saved) {
      const config = JSON.parse(saved);
      for (const profile of config.profiles) {
        delete profile.encryptedKey;
      }
      Zotero.Prefs.set(pref, JSON.stringify(config), true);
    }
  } catch (e) {
    Zotero.logError(e);
  }
}
