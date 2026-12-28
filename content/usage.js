/* 仅持久化用量数字、配置标识、任务与时间。计价按请求发出时的价目表。 */
var DeepSeekUsage = (function () {
  const pref = "extensions.zoterodeepseek.usage";
  const limit = 50;
  const valid = value => Number.isSafeInteger(value) && value >= 0;
  const count = value => valid(value) ? value : null;
  const fmt = n => n.toLocaleString("zh-CN");

  function pricing(raw = {}) {
    const result = { currency: raw.currency === "USD" ? "USD" : "CNY" };
    for (const key of ["input", "output", "cached"]) {
      const text = String(raw[key] ?? "").trim();
      if (!text) continue;
      const n = Number(text);
      if (!/^(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?$/i.test(text) || !Number.isFinite(n) || n > 1e9) {
        throw new Error("单价应为非负数字，未设置时请留空。");
      }
      result[key] = n;
    }
    return result;
  }

  // 未返回用量时粗估可见文本，不尝试推算隐藏推理或其他服务端开销。
  function estimate(text) {
    if (Array.isArray(text)) {
      // 多模态请求没有上报用量时只估算文字，不把图片的 base64 当作自然语言。
      return text.reduce((total, part) => total + (part?.type === "text" ? estimate(part.text) : 0), 0);
    }
    const s = String(text || "");
    let ascii = 0;
    for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 128) ascii++;
    return Math.ceil(ascii / 4 + s.length - ascii);
  }

  function measure({ profile, payload, answer, usage, taskMode, partial }) {
    let input = count(usage?.prompt_tokens ?? usage?.input_tokens);
    let output = count(usage?.completion_tokens ?? usage?.output_tokens);
    const total = count(usage?.total_tokens);
    if (total != null) {
      if (input != null && output == null) output = count(total - input);
      if (output != null && input == null) input = count(total - output);
    }
    const estimated = input == null || output == null || (input + output === 0 && !!answer);
    if (estimated) {
      if (input === 0 && output === 0) input = output = null;
      output ??= estimate(answer);
      if (total && input == null) {
        output = Math.min(total, output);
        input = total - output;
      }
      input ??= payload.messages.reduce((n, m) => n + 4 + estimate(m.content), 0);
    }
    const cached = Math.min(input, count(usage?.prompt_cache_hit_tokens ??
      usage?.prompt_tokens_details?.cached_tokens ?? usage?.input_tokens_details?.cached_tokens) || 0);
    const price = profile.pricing || {};
    const currency = price.currency === "USD" ? "USD" : "CNY";
    const cost = Number.isFinite(price.input) && Number.isFinite(price.output)
      ? ((input - cached) * price.input + cached * (price.cached ?? price.input) + output * price.output) / 1e6
      : null;
    return {
      time: Date.now(), task: taskMode || "chat", profileID: profile.id,
      name: profile.name, model: payload.model, partial: !!partial, estimated,
      input, output, cached, total: total || input + output, cost, currency,
    };
  }

  // 合计兼容单次记录和多阶段任务小计。仅相同币种累加，不推断汇率。
  function combine(records) {
    if (!records?.length) return null;
    const sum = {
      requests: 0, input: 0, output: 0, cached: 0, total: 0, estimates: 0,
      unpriced: 0, interrupted: 0, costs: {},
    };
    for (const r of records) {
      for (const field of ["input", "output", "cached", "total"]) sum[field] += r[field];
      sum.requests += r.requests ?? 1;
      sum.estimates += r.estimates ?? Number(r.estimated);
      sum.interrupted += r.interrupted ?? Number(r.partial);
      sum.unpriced += r.unpriced ?? Number(r.cost == null);
      const amounts = r.costs || (r.cost == null ? {} : { [r.currency]: r.cost });
      for (const [currency, cost] of Object.entries(amounts)) {
        sum.costs[currency] = (sum.costs[currency] || 0) + cost;
      }
    }
    return sum;
  }

  function label(data) {
    if (!data) return "";
    const sum = data.requests ? data : combine([data]);
    const approx = !sum.estimates ? "" : sum.estimates === sum.requests ? "估算 " : "含估算 ";
    const parts = [approx + fmt(sum.total) + " Token"];
    for (const [currency, amount] of Object.entries(sum.costs)) {
      const value = amount > 0 && amount < 1e-6 ? "<0.000001" :
        amount.toLocaleString("zh-CN", { maximumFractionDigits: 6 });
      parts.push("约 " + (currency === "USD" ? "$" : "¥") + value);
    }
    if (sum.unpriced) parts.push(sum.unpriced === sum.requests ? "未设单价" : sum.unpriced + " 次未计价");
    return parts.join(" · ");
  }

  function detail(data) {
    if (!data) return "";
    const s = data.requests ? data : combine([data]);
    const rows = [
      fmt(s.requests) + " 次请求 · 接口上报 " + fmt(s.requests - s.estimates) + " 次 · 估算 " + fmt(s.estimates) + " 次",
      "输入 " + fmt(s.input) + (s.cached ? "（含缓存命中 " + fmt(s.cached) + "）" : "") + " · 输出 " + fmt(s.output),
      label(s),
    ];
    if (s.interrupted) rows.push("含 " + s.interrupted + " 次中断，仅统计已接收部分。");
    return rows.join("\n");
  }

  function read() {
    const raw = Zotero.Prefs.get(pref, true);
    if (!raw) return { version: 1, recent: [], groups: [] };
    const data = JSON.parse(raw);
    if (data.version !== 1 || !Array.isArray(data.recent) || !Array.isArray(data.groups)) {
      throw new Error("无法读取用量记录。");
    }
    return data;
  }

  function record(entry) {
    const data = read();
    const { profileID, name, model, currency, estimated } = entry;
    const index = data.groups.findIndex(g => g.profileID === profileID && g.model === model &&
      g.currency === currency && g.estimated === estimated);
    const prev = index < 0 ? [] : data.groups.splice(index, 1);
    data.groups.unshift({ profileID, name, model, currency, estimated, ...combine([...prev, entry]) });
    data.recent.unshift(entry);
    data.recent.length = Math.min(limit, data.recent.length);
    Zotero.Prefs.set(pref, JSON.stringify(data), true);
    Services.obs.notifyObservers(null, "zds-usage-changed");
  }

  function reset() {
    Zotero.Prefs.clear(pref, true);
    Services.obs.notifyObservers(null, "zds-usage-changed");
  }

  return { pricing, measure, record, read, reset, combine, label, detail, limit, estimate };
})();
