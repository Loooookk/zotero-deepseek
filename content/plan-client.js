/* 本地授权的 ChatGPT 套餐通道。只用公开的模型目录和 Responses 接口。 */
var DSPlanClient = (function () {
  const transport = DSPlanRuntime;
  function inputContent(content) {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) throw Error("订阅模式不支持这类输入。");
    return content.map(part => {
      if (part.type === "text" && typeof part.text === "string")
        return {type:"input_text",text:part.text};
      if (part.type === "image_url" && /^data:image\/(jpeg|png|webp);base64,/i.test(part.image_url?.url))
        return {type:"input_image",image_url:part.image_url.url};
      throw Error("订阅模式只允许发送选中的本机图片或文本。");
    });
  }

  function payload(model, messages, jsonMode) {
    const input = [], instructions = [];
    for (const {role,content} of messages) {
      if (role === "system" || role === "developer") {
        if (typeof content !== "string") throw Error("任务说明必须是文字。");
        if (content) instructions.push(content);
      } else if (role === "user" || role === "assistant") {
        input.push({role,content:inputContent(content)});
      } else throw Error("订阅模式不支持此消息类型。");
    }
    if (jsonMode) instructions.push("只返回符合指定结构的有效 JSON，不要使用 Markdown 代码围栏。");
    if (!input.length || !model) throw Error("请先选择订阅模型并输入问题。");
    const body = {model,input,store:false,stream:true};
    if (instructions.length) body.instructions = instructions.join("\n\n");
    return JSON.stringify(body);
  }

  // XHR 会提供累计数据。只提交完整事件，网络中断时不能把半份答案当作成功。
  function stream(meter, opts) {
    let offset = 0, completed = false, answer = "";
    const push = v => {
      if (!v) return;
      answer += v;
      meter.answer = answer;
      opts.onDelta?.(v);
    };
    function event(text) {
      const raw = text.split(/\r?\n/).filter(s => s.startsWith("data:")).map(s => s.slice(5).trimStart()).join("\n");
      if (!raw || raw.trim() === "[DONE]") return;
      let e;
      try {e = JSON.parse(raw);} catch {throw Error("订阅服务的数据流无法解析。");}
      if (e.type === "error" || e.type === "response.failed")
        throw transport.failure(0, e.response?.error?.code || e.error?.code || e.code);
      if (e.type === "response.incomplete") throw Error("ChatGPT 未完成本次回答，请缩短问题或更换模型后重试。");
      if (completed) return;
      if ((e.type === "response.output_text.delta" || e.type === "response.refusal.delta") && typeof e.delta === "string") push(e.delta);
      if (e.type === "response.completed") {
        const r = e.response;
        if (!r || (r.status && r.status !== "completed")) throw Error("ChatGPT 返回了未完成的回答。");
        meter.usage = r.usage;
        const whole = (r.output || []).filter(p => p.type === "message").flatMap(p => p.content || [])
          .map(p => p.type === "output_text" ? p.text : p.type === "refusal" ? p.refusal : "").join("");
        if (whole) {
          if (!whole.startsWith(answer)) throw Error("回答内容与最终结果不一致，请重试。");
          push(whole.slice(answer.length));
        }
        completed = true;
      }
    }
    return (text, end) => {
      if (opts.signal?.aborted) throw transport.abort();
      const pattern = /\r?\n\r?\n/g;
      pattern.lastIndex = offset;
      let m;
      while ((m = pattern.exec(text))) {
        event(text.slice(offset,m.index));
        offset = pattern.lastIndex;
      }
      if (!end) return;
      if (offset < text.length) event(text.slice(offset));
      if (!completed) throw Error("ChatGPT 连接提前结束，已保留收到的部分，未自动重发。");
      if (!answer.trim()) throw Error("ChatGPT 没有返回可用的文本。");
      return answer;
    };
  }

  return class DSPlanClient {
    constructor(io = transport.create(), auth = new DSPlanAuth(io)) {
      this.io = io;
      this.auth = auth;
      this.requests = new Map();
      this.closed = false;
    }
    cancel(id) {
      for (const [controller,key] of this.requests) if (key === id) controller.abort();
    }
    async send(id, opts, signal) {
      if (this.closed || signal?.aborted) throw transport.abort();
      const controller = new this.io.AbortController();
      const cancel = () => controller.abort();
      this.requests.set(controller,id);
      signal?.addEventListener("abort",cancel,{once:true});
      try {
        const s = controller.signal;
        const start = bearer => {
          if (s.aborted || this.closed) throw transport.abort();
          return this.io.request({...opts,bearer,signal:s});
        };
        const bearer = await this.auth.token(id,s);
        try {return await start(bearer);}
        catch (e) {
          // 仅 HTTP 401 且服务未接收推理时尝试一次续期。绝不切换到 API Key。
          if (e.status !== 401 || s.aborted) throw e;
          return await start(await this.auth.token(id,s,bearer));
        }
      } finally {
        signal?.removeEventListener("abort",cancel);
        this.requests.delete(controller);
      }
    }
    async models(id,signal) {
      const result = await this.send(id,{method:"GET",url:transport.base+"/models"},signal);
      if (!Array.isArray(result.models)) throw Error("该账号未返回 ChatGPT 套餐模型列表。");
      const list = result.models.filter(p => p?.visibility === "list" && typeof p.slug === "string" && p.slug.length && p.slug.length <= 200)
        .map(p => ({id:p.slug,name:p.display_name || p.slug,display_name:p.display_name || p.slug}));
      if (!list.length) throw Error("当前账号没有可选的订阅模型，请确认账号权限后重试。");
      return list;
    }
    chat(id,meter,opts) {
      const {model,messages} = meter.payload;
      return this.send(id,{
        method:"POST", url:transport.base+"/responses",
        body:payload(model,messages,opts.jsonMode), read:stream(meter,opts),
        onProgress:opts.onProgress, timeoutMs:opts.timeoutMs,
      },opts.signal);
    }
    shutdown() {
      this.closed = true;
      for (const controller of this.requests.keys()) controller.abort();
      this.auth.shutdown();
      this.io.shutdown();
    }
  };
})();
