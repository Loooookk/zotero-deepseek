/* Zotero DeepSeek 助手 —— 设置窗口 */
/* global Services, ChromeUtils, Zotero */
var { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");

(function () {
  const PREFS = "extensions.zoterodeepseek.";
  const $ = (id) => document.getElementById(id);

  function setStatus(msg, isError) {
    $("status").textContent = msg;
    $("status").classList.toggle("error", !!isError);
  }

  function load() {
    $("apiKey").value = Zotero.Prefs.get(PREFS + "apiKey", true) || "";
    $("baseUrl").value = Zotero.Prefs.get(PREFS + "baseUrl", true) || "https://api.deepseek.com";
    $("model").value = Zotero.Prefs.get(PREFS + "model", true) || "deepseek-chat";
    $("temperature").value = String(Zotero.Prefs.get(PREFS + "temperature", true) ?? "0.3");
    $("maxTokens").value = String(Zotero.Prefs.get(PREFS + "maxTokens", true) ?? "4096");
    $("answerLang").value = Zotero.Prefs.get(PREFS + "answerLang", true) || "zh";
  }

  function save() {
    const temp = parseFloat($("temperature").value);
    const maxTokens = parseInt($("maxTokens").value, 10);
    if (isNaN(temp) || temp < 0 || temp > 2) {
      setStatus("❌ 温度必须在 0~2 之间", true);
      return;
    }
    if (isNaN(maxTokens) || maxTokens < 256 || maxTokens > 8192) {
      setStatus("❌ 最大输出 tokens 需在 256~8192 之间", true);
      return;
    }
    Zotero.Prefs.set(PREFS + "apiKey", $("apiKey").value.trim(), true);
    Zotero.Prefs.set(PREFS + "baseUrl", $("baseUrl").value.trim().replace(/\/+$/, "") || "https://api.deepseek.com", true);
    Zotero.Prefs.set(PREFS + "model", $("model").value.trim() || "deepseek-chat", true);
    Zotero.Prefs.set(PREFS + "temperature", String(temp), true);
    Zotero.Prefs.set(PREFS + "maxTokens", String(maxTokens), true);
    Zotero.Prefs.set(PREFS + "answerLang", $("answerLang").value, true);
    window.close();
  }

  async function test() {
    const key = $("apiKey").value.trim();
    const base = $("baseUrl").value.trim().replace(/\/+$/, "");
    if (!key) {
      setStatus("❌ 请先填写 API Key", true);
      return;
    }
    setStatus("⏳ 正在测试连接…");
    try {
      const models = await Zotero.DeepSeek.api.listModels(key, base);
      const ids = (models || []).map((m) => m.id).join(", ");
      setStatus("✅ 连接成功！可用模型：" + ids);
    } catch (e) {
      setStatus("❌ " + ((e && e.message) || "连接失败"), true);
    }
  }

  $("btn-save").addEventListener("click", save);
  $("btn-cancel").addEventListener("click", () => window.close());
  $("btn-test").addEventListener("click", test);
  $("link-key").addEventListener("click", (e) => {
    e.preventDefault();
    try {
      Zotero.launchURL("https://platform.deepseek.com/api_keys");
    } catch (err) {}
  });

  load();
})();
