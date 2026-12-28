/*
 * 侧栏和独立窗口共享会话。只保存消息和引用的原文片段，不保存整篇上下文或密钥。
 */
var DeepSeekChats = class DeepSeekChats {
  constructor(plugin) {
    this.plugin = plugin;
    this.sessions = new Map();
    this.directory = PathUtils.join(Zotero.DataDirectory.dir, "zotero-deepseek", "chats");
  }

  get(itemID) {
    let source = Zotero.Items.get(itemID);
    if (!source) {
      throw new Error("未找到文献，请重新选择。");
    }
    // 从文献库进入时，与该条目的第一份 PDF 使用相同的会话。
    if (source.isRegularItem()) {
      for (const id of source.getAttachments()) {
        const attachment = Zotero.Items.get(id);
        if (attachment && attachment.isPDFAttachment()) {
          source = attachment;
          break;
        }
      }
    }
    const key = source.libraryID + "-" + source.key;
    if (!this.sessions.has(key)) {
      this.sessions.set(key, new DeepSeekChatSession(this, key, source));
    }
    return this.sessions.get(key);
  }

  async shutdown() {
    const pending = [];
    for (const session of this.sessions.values()) {
      session.closed = true;
      session.stop();
      pending.push(session.writing);
    }
    this.sessions.clear();
    await Promise.allSettled(pending);
  }
};

var DeepSeekChatSession = class DeepSeekChatSession {
  constructor(manager, key, source) {
    this.manager = manager;
    this.key = key;
    this.itemID = source.id;
    const paper = manager.plugin.extract.paperItem(source);
    this.showFile = paper !== source && paper.getAttachments().filter(id =>
      Zotero.Items.get(id)?.isPDFAttachment()).length > 1;
    this.path = PathUtils.join(manager.directory, key + ".json");
    this.listeners = new Set();
    this.threads = [{ id: 0, title: "主对话", messages: [] }];
    this.active = 0;
    this.nextID = 1;
    this.favorites = [];
    this.progress = "";
    this.error = "";
    this.loading = true;
    this.writing = Promise.resolve();
    this.ready = this.load();
  }

  get thread() { return this.threads.find(thread => thread.id === this.active); }
  get messages() { return this.thread.messages; }
  set messages(messages) { this.thread.messages = messages; }

  async load() {
    try {
      await this.manager.imports?.get(this.key);
      if (await IOUtils.exists(this.path)) {
        const data = await IOUtils.readJSON(this.path);
        const valid = list => Array.isArray(list) && list.every(m => m &&
          ["user", "assistant"].includes(m.role) && typeof m.content === "string");
        const branches = data.branches ?? [];
        const favorites = data.favorites ?? [];
        const ids = new Set([0]);
        const newID = id => Number.isSafeInteger(id) && id > 0 && !ids.has(id) && ids.add(id);
        if (data.version !== 1 || !valid(data.messages) || !Array.isArray(branches) || !Array.isArray(favorites) ||
            !branches.every(b => b && newID(b.id) && typeof b.title === "string" && valid(b.messages)) ||
            !favorites.every(f => f && newID(f.id) && typeof f.topic === "string" &&
              f.answer?.role === "assistant" && f.question?.role === "user" && valid([f.question, f.answer]))) {
          throw new Error("无法识别的聊天记录格式");
        }
        this.messages = data.messages;
        this.threads.push(...branches);
        this.favorites = favorites;
        this.active = this.threads.find(b => b.id === data.active)?.id || 0;
        for (const id of ids) this.nextID = Math.max(this.nextID, id + 1);
        // 本地回查不阻塞历史显示，也不改写旧文件。
        this.restoreRanges().catch(() => {});
      }
    } catch (e) {
      this.loadFailed = true;
      this.error = "读取本地聊天记录失败，请检查文件后重新打开。";
      Zotero.logError(e);
    } finally {
      this.loading = false;
      this.notify();
    }
  }

  // 旧版仅存了格式为单个段号的引文。只修复能验证原文版本且当时提供了完整分页正文的回答。
  async restoreRanges() {
    const { sources, citations } = this.manager.plugin;
    const pending = [];
    for (const message of this.messages) {
      if (message.role !== "assistant" || message.partial || message.citationVersion ||
          !/^PDF [1-9]\d* 页 · 可提取正文$/.test(message.sourceLabel) ||
          !Array.isArray(message.citations) || !message.citations.length) continue;
      const groups = message.content.match(/\[\s*P\d[^\]\n]{1,200}\]/g) || [];
      const grouped = groups.filter(token => citations.expand(token) !== token).join("");
      if (grouped) pending.push({ message, grouped });
    }
    if (!pending.length) return;
    const pdf = Zotero.Items.get(this.itemID);
    if (!pdf?.isPDFAttachment() || pdf.deleted || sources.keyOf(pdf) !== this.key) return;
    const stamp = await pdf.attachmentModificationTime;
    if (!stamp || this.closed) return;
    const eligible = pending.filter(({ message }) =>
      message.citations.every(c => c?.key === this.key && c.stamp === stamp));
    if (!eligible.length) return;
    const source = await sources.read(pdf, "qa", 10000);
    if (this.closed || source.sourceID !== this.itemID || source.key !== this.key ||
        source.stamp !== stamp || await pdf.attachmentModificationTime !== stamp) return;
    const blocks = new Map(source.blocks.map(b => [b.id, b.text]));
    let changed = false;
    for (const { message, grouped } of eligible) {
      if (!this.messages.includes(message) || message.sourceLabel !== source.sourceLabel ||
          !message.citations.every(c => c.text && blocks.get(c.id) === c.text)) continue;
      const known = new Set(message.citations.map(c => c.id));
      const additions = citations.collect(grouped, source).filter(c => !known.has(c.id));
      if (additions.length) {
        message.citations = [...message.citations, ...additions];
        message.citationVersion = 2;
        changed = true;
      }
    }
    if (changed) this.notify();
  }

  subscribe(render) {
    this.listeners.add(render);
    render(this.state());
    return () => {
      this.listeners.delete(render);
      this.releaseIfIdle();
    };
  }

  async releaseIfIdle() {
    if (this.listeners.size || this.request) {
      return;
    }
    await this.writing;
    const sessions = this.manager.sessions;
    if (!this.listeners.size && !this.request && sessions.get(this.key) === this) {
      sessions.delete(this.key);
    }
  }

  state() {
    const source = Zotero.Items.get(this.itemID);
    const paper = source && this.manager.plugin.extract.paperItem(source);
    const title = paper?.getField?.("title") || "未命名文献";
    return {
      paperTitle: title,
      title: this.showFile && source?.attachmentFilename ? title + " · " + source.attachmentFilename : title,
      messages: this.messages,
      busy: !!this.request,
      loading: this.loading,
      loadFailed: !!this.loadFailed,
      error: this.error,
      progress: this.progress,
      canRetry: !this.request && this.messages.some(m => m.role === "user"),
    };
  }

  notify() {
    if (this.closed) {
      return;
    }
    const state = this.state();
    for (const render of this.listeners) {
      try {
        render(state);
      } catch (e) {
        Zotero.logError(e);
      }
    }
  }

  // 仅已完成的问答可作为分支或收藏。其它分支的消息不会混入提交给模型的历史。
  editable() {
    if (this.loading || this.loadFailed || this.closed || this.request) throw new Error("请等待当前请求完成。");
  }

  exchange(index) {
    this.editable();
    const answer = this.messages[index], question = this.messages[index - 1];
    if (answer?.role !== "assistant" || answer.partial || question?.role !== "user" || !answer.content) {
      throw new Error("请选择一条完整回答。");
    }
    return { question, answer };
  }

  name(value) {
    if (!value?.trim() || value.trim().length > 60) throw new Error("请填写 1 至 60 字的名称。");
    return value.trim();
  }

  async commit() {
    this.error = "";
    this.notify();
    await this.persist();
    if (this.error) throw new Error(this.error);
  }

  async fork(index, name) {
    this.exchange(index);
    const title = this.name(name);
    const id = this.nextID++;
    const messages = this.messages.slice(0, index + 1).map(m => ({ ...m }));
    this.threads.push({ id, title, messages });
    this.active = id;
    await this.commit();
    return id;
  }

  async switchTo(id) {
    this.editable();
    if (!this.threads.some(t => t.id === id)) throw new Error("分支已移除。");
    this.active = id;
    this.restoreRanges().catch(() => {});
    await this.commit();
  }

  async editBranch(id, title) {
    this.editable();
    const thread = this.threads.find(b => b.id === id);
    if (!id || !thread) throw new Error("请选择有效的分支。");
    if (title != null) thread.title = this.name(title);
    else {
      this.threads.splice(this.threads.indexOf(thread), 1);
      const place = this.manager.plugin.workspace;
      place?.set("paper/" + this.key + "/" + id + "/draft", null);
      place?.set("paper/" + this.key + "/" + id + "/top", null);
      if (id === this.active) this.active = 0;
    }
    await this.commit();
  }

  async favorite(index, topic) {
    const { question, answer } = this.exchange(index);
    topic = this.name(topic);
    const found = this.favorites.find(f => f.id === answer.favoriteID);
    if (found) found.topic = topic;
    else {
      const id = this.nextID++;
      answer.favoriteID = id;
      this.favorites.unshift({ id, topic, question: { ...question }, answer: { ...answer } });
    }
    await this.commit();
  }

  async editFavorite(id, topic) {
    this.editable();
    const favorite = this.favorites.find(f => f.id === id);
    if (!favorite) throw new Error("收藏已移除。");
    if (topic == null) {
      this.favorites.splice(this.favorites.indexOf(favorite), 1);
      for (const t of this.threads) {
        for (const m of t.messages) if (m.favoriteID === id) delete m.favoriteID;
      }
    } else favorite.topic = this.name(topic);
    await this.commit();
  }

  persist() {
    // 同一会话按顺序原子写入，避免上一次请求的完成回调覆盖清空操作。
    // 兼容旧记录的顶层 messages。切换分支不会改写主对话内容。
    const [main, ...branches] = this.threads;
    const data = JSON.parse(JSON.stringify({ version: 1, messages: main.messages, branches,
      active: this.active, favorites: this.favorites }));
    this.writing = this.writing.then(async () => {
      if (!data.messages.length && !data.branches.length && !data.favorites.length) {
        await IOUtils.remove(this.path, { ignoreAbsent: true });
        return;
      }
      await IOUtils.makeDirectory(this.manager.directory, { createAncestors: true, ignoreExisting: true });
      await IOUtils.writeJSON(this.path, data, { tmpPath: this.path + ".tmp" });
    }).catch(e => {
      this.error = "本地聊天记录保存失败，请检查数据目录的写入权限。";
      Zotero.logError(e);
      this.notify();
    });
    return this.writing;
  }

  prepare(options, retry = false) {
    const { api } = this.manager.plugin;
    const original = this.messages;
    const last = original.findLast(m => m.role === "assistant" && !m.partial);
    const lastUser = original.findLastIndex(m => m.role === "user");
    const previous = retry ? original[lastUser + 1] || last || {} : last;
    const plan = DSAnswerContext.prepare(api, api.activeProfileID(), previous, { owner: options.owner, retry });
    if (!plan || this.closed || this.request || options.owner?.closed) return null;
    if (original !== this.messages || plan.profileID !== api.activeProfileID()) {
      throw new Error("当前对话或模型已变更，请重新发送。");
    }
    if (options.accept?.() === false) return null;
    if (plan.fresh || (retry && plan.switched)) {
      // 跨模型重试也保留原答案。不带历史时完全隔离，后续追问不会重新附上旧消息。
      const id = this.nextID++;
      const messages = plan.fresh ? [] : original.slice(0, lastUser).map(m => ({ ...m }));
      if (retry) messages.push({ ...original[lastUser] });
      this.threads.push({ id, title: (plan.fresh ? "新对话 · " : "重新生成 · ") + DSAnswerContext.time(Date.now()), messages });
      this.active = id;
    }
    return plan;
  }

  async send(question, semantic = false, selection, options = {}) {
    await this.ready;
    const text = String(question || "").trim();
    if (!text || this.request || this.closed || this.loadFailed) {
      return;
    }
    const plan = this.prepare(options);
    if (!plan) return;
    this.messages.push({ role: "user", content: text, ...(selection && { selection }) });
    return this.generate(semantic, plan, options.restoreDraft || (()=>{}));
  }

  async retry(semantic = false, options = {}) {
    await this.ready;
    if (this.request || this.closed || this.loadFailed) {
      return;
    }
    const last = this.messages.findLastIndex(m => m.role === "user");
    if (last >= 0) {
      const plan = this.prepare(options, true);
      if (!plan) return;
      if (!plan.switched) {
        this.previousReply = this.messages[last + 1];
        this.messages.length = last + 1;
      }
      return this.generate(semantic, plan);
    }
  }

  async generate(semantic, plan, restoreDraft) {
    const plugin = this.manager.plugin;
    const controller = new (Zotero.getMainWindow().AbortController)();
    this.request = controller;
    this.error = "";
    this.progress = "正在读取文献…";
    const history = this.messages.filter((m, i, all) => {
      // 未完成的回答和对应的问题保留在界面，不混入后续请求。
      if (m.role === "assistant") {
        return !m.partial;
      }
      return i === all.length - 1 || (all[i + 1].role === "assistant" && !all[i + 1].partial);
    });
    const reply = { role: "assistant", content: "", partial: true, modelKey: plan.modelKey, modelLabel: plan.modelLabel };
    this.messages.push(reply);
    this.notify();
    let repaint;
    try {
      const result = await plugin.runQa({
        itemID: this.itemID,
        semantic,
        history,
        profileID: plan.profileID,
        signal: controller.signal,
        onProgress: message => {
          if (controller.signal.aborted) return;
          this.progress = message;
          this.notify();
        },
        onDelta: chunk => {
          if (controller.signal.aborted) return;
          reply.generatedAt ??= Date.now();
          reply.content += chunk;
          if (!repaint) {
            repaint = setTimeout(() => {
              repaint = null;
              this.notify();
            }, 45);
          }
        },
      });
      if (!controller.signal.aborted) {
        reply.content = result.answer;
        reply.modelLabel = result.modelLabel || plan.modelLabel;
        reply.generatedAt = Date.now();
        reply.sourceLabel = result.sourceLabel;
        if (result.visual) reply.visual = result.visual;
        reply.citations = result.citations;
        reply.citationVersion = 2;
        reply.usage = result.usage;
        delete reply.partial;
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        this.error = e.message || String(e);
        if (e?.code === "VISUAL_CANCEL" && restoreDraft && this.messages.at(-1) === reply && !reply.content) {
          this.messages.splice(-2, 2);
          restoreDraft();
        }
      }
    } finally {
      if (repaint) clearTimeout(repaint);
      if (this.request === controller) {
        this.finish();
      }
    }
  }

  finish() {
    this.request = null;
    this.progress = "";
    // 只有新回答成功后才替换原回答。取消或网络出错时保留原记录。
    if (this.previousReply && this.messages.at(-1)?.partial) {
      this.messages[this.messages.length - 1] = this.previousReply;
    } else if (this.messages.at(-1)?.content === "") {
      this.messages.pop();
    }
    this.previousReply = null;
    this.persist();
    this.notify();
    this.releaseIfIdle();
  }

  stop() {
    if (this.request) {
      this.request.abort();
      this.finish();
    }
  }

  async clear() {
    await this.ready;
    if (this.loadFailed || this.closed) return;
    this.stop();
    this.messages = [];
    this.error = "";
    this.notify();
    await this.persist();
  }

  async saveNote(messages = this.messages) {
    const item = this.manager.plugin.extract.paperItem(Zotero.Items.get(this.itemID));
    if (this.request || !messages.length) {
      throw new Error("请在回答结束后保存对话。");
    }
    const escape = Zotero.Utilities.htmlSpecialChars;
    const note = new Zotero.Item("note");
    note.libraryID = item.libraryID;
    if (item.isRegularItem()) {
      note.parentID = item.id;
    }
    const lines = messages.map(m => {
      const label = m.role === "user" ? "提问" : escape((m.partial ? "回答（未完成）" : "回答") +
        " · " + (m.modelLabel || "模型未记录") + " · " + DSAnswerContext.time(m.generatedAt));
      const text = escape(m.selection ? DeepSeekReading.display(m) : m.content).replace(/\n/g, "<br/>");
      const body = m.role === "assistant"
        ? this.manager.plugin.citations.format(text, m.citations, this.itemID, true) : text;
      return "<p><strong>" + label + "</strong></p><p>" + body + "</p>";
    });
    note.setNote("<h1>DeepSeek · 论文问答</h1><p><em>" +
      escape(item.getField("title")) + "</em></p>" + lines.join(""));
    await note.saveTx();
    return note.parentID ? "已保存为条目子笔记" : "已保存为独立笔记";
  }
};
