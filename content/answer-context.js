/* 对话中只保存来源摘要。不同设备的配置 ID、密钥和显示名称不参与模型比对。 */
var DSAnswerContext = (function () {
  const usageURL = "https://chatgpt.com/settings/usage";
  function identify(profile) {
    const win = Zotero.getMainWindow();
    const hash = win.Cc["@mozilla.org/security/hash;1"].createInstance(win.Ci.nsICryptoHash);
    hash.init(hash.SHA256);
    const url = new URL(profile.baseUrl);
    const endpoint = url.origin + url.pathname.replace(/\/+$/, "");
    // DeepSeek 的两个旧模型映射到同一模型，但思考模式不同。
    const body = JSON.stringify([profile.provider || "api", endpoint, profile.model, profile.thinking?.type || ""]);
    const bytes = new win.TextEncoder().encode(body);
    hash.update(bytes, bytes.length);
    return Array.from(hash.finish(false), c => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  }

  function label(value) {
    // 昵称可能由用户或另一台设备提供。它只用于显示，不影响授权判断。
    return String(value || "模型未记录").replace(/[\r\n\t\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 150);
  }

  function time(stamp) {
    if (!Number.isSafeInteger(stamp) || stamp <= 0 || stamp >= 8640000000000000) return "时间未记录";
    const date = new Date(stamp);
    const two = n => String(n).padStart(2, "0");
    return date.getFullYear() + "-" + two(date.getMonth() + 1) + "-" + two(date.getDate()) +
      " " + two(date.getHours()) + ":" + two(date.getMinutes());
  }

  // 与发送处同步执行。在确认前不写入问题、不清空草稿，也不启动语义检索。
  function prepare(api, profileID, last, { owner, library, retry } = {}) {
    const profile = api.profileInfo(profileID);
    const modelKey = identify(profile);
    const plan = { profileID, modelKey, modelLabel: profile.label, fresh: false, switched: false };
    if (!last || last.modelKey === modelKey) return plan;
    const ps = Services.prompt;
    const flags = ps.BUTTON_TITLE_IS_STRING * (ps.BUTTON_POS_0 + ps.BUTTON_POS_1 + ps.BUTTON_POS_2) +
      ps.BUTTON_POS_1_DEFAULT;
    const destination = profile.provider === "chatgpt" ? "ChatGPT 套餐" : new URL(profile.baseUrl).host;
    const body = (last.modelKey ? "模型或服务已改变。" : "旧回答没有记录完整的模型来源。") +
      "\n上次　" + label(last.modelLabel) + "\n本次　" + label(profile.label) + "（" + destination + "）\n\n" +
      "带历史继续会将相关的历史问答片段交给当前服务。" +
      (library ? "不带历史会新建对话，并重新检索文献。" : "不带历史会另开空白分支，原对话保留。") +
      "\n两种方式都会发送" + (retry ? "上次的问题" : "当前问题") +
      (library ? "和本次文献证据。" : "和论文内容。");
    const choice = ps.confirmEx(owner || Zotero.getMainWindow(), "跨模型追问", body,
      flags, "带历史继续", "取消", "不带历史", null, {});
    if (choice !== 0 && choice !== 2) return null;
    if (identify(api.profileInfo(profileID)) !== modelKey) throw Error("模型设置已变更，请重新确认。");
    return { ...plan, switched: true, fresh: choice === 2 };
  }

  return { prepare, identify, time, usageURL };
})();
