/* 侧栏和独立窗口共用视图。会话负责请求和持久化，视图只持有输入草稿和显示状态。 */
var DeepSeekChatUI = {
  mount(container, itemID, { standalone = false } = {}) {
    const plugin = Zotero.DeepSeek;
    const session = plugin.chats.get(itemID);
    const doc = container.ownerDocument;
    const win = doc.defaultView;
    const create = tag => doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
    const html = (tag, name, label) => {
      const el = create(tag);
      el.className = "zds-" + name;
      el.dataset.zds = name;
      if (standalone) el.id = name;
      if (label) el.textContent = label;
      return el;
    };
    const button = (name, label, action, description = label) => {
      const el = html("button", name, label);
      el.classList.add("zds-control");
      el.type = "button";
      el.title = description;
      el.setAttribute("aria-label", description);
      el.addEventListener("click", action);
      return el;
    };
    const icon = path => {
      const ns = "http://www.w3.org/2000/svg";
      const svg = doc.createElementNS(ns, "svg");
      svg.setAttribute("viewBox", "0 0 20 20");
      svg.setAttribute("aria-hidden", "true");
      const shape = doc.createElementNS(ns, "path");
      shape.setAttribute("d", path);
      svg.append(shape);
      return svg;
    };
    const option = (id, label, description = label) => {
      const el = create("option");
      el.value = id;
      el.textContent = label;
      el.title = description;
      return el;
    };

    const root = html("section", "panel");
    root.setAttribute("aria-label", "论文问答");
    root.classList.toggle("zds-window", standalone);
    const heading = html("header", "heading");
    const title = html("div", "meta");
    const documentIcon = icon("M4 2h8l4 4v12H4z M11 2v5h5 M7 10h6 M7 13.5h4");
    const library = button("btn-library", "", () => {
      plugin.library.open({ items: [Zotero.Items.get(session.itemID)], win }, "library");
    }, "文献库问答");
    library.append(icon("M3 3h3v14H3z M8 3h3v14H8z M13 4l2.6-.6 2.8 13-2.7.6z"));
    heading.append(documentIcon, title);
    let fit, fitButton;
    const details = !standalone && container.closest?.("item-details");
    if (details?.tabType === "reader" && Zotero.Items.get(itemID)?.isPDFAttachment?.()) {
      fitButton = button("fit-width", "", () => fit?.refresh(true), "适应栏宽 · 按当前阅读区域显示完整页宽");
      fitButton.append(icon("M2 3v14 M18 3v14 M5 10h10 M8 7l-3 3 3 3 M12 7l3 3-3 3"),html("span","fit-label","适应栏宽"));
      heading.append(fitButton);
    }
    heading.append(library, standalone
      ? button("btn-close", "×", () => win.close(), "关闭窗口")
      : button("btn-expand", "↗", () => plugin.openQaWindow(itemID), "在独立窗口中打开"));

    const tools = html("div", "tools");
    tools.setAttribute("role", "group");
    tools.setAttribute("aria-label", "文献分析");
    const summary = button("btn-summary", "总结", () =>
      run(() => plugin.openResultWindow("summary", session.itemID, null)), "总结这篇文献");
    summary.prepend(icon("M3 4h14 M3 8h14 M3 12h10 M3 16h6"));
    const analyze = html("select", "analyze");
    analyze.setAttribute("aria-label", "阅读工具，包括扫描件 OCR");
    analyze.title = "创新点、试验方法、扫描件 OCR";
    analyze.append(option("", "阅读工具"), option("innovations", "提取创新点"),
      option("methods", "提取试验方法"), option("ocr", "扫描件 OCR…"));
    analyze.options[0].disabled = true;
    analyze.value = "";
    analyze.addEventListener("change", () => {
      const id = analyze.value;
      analyze.value = "";
      menus?.sync();
      if (id === "ocr") run(() => plugin.ocr.open(session.itemID));
      else if (id) run(() => plugin.openResultWindow(id, session.itemID, null));
    });
    tools.append(summary, analyze);
    const picker = html("select", "template-picker");
    picker.setAttribute("aria-label", "使用快捷提问或管理提问模板");
    picker.title = "使用快捷提问或管理提问模板";
    const libraryDesk = button("btn-records", "本篇记录", () => records(), "查看本篇的对话分支和回答收藏");
    tools.append(picker, libraryDesk);
    const threadInfo = button("active-thread", "", () => records());
    threadInfo.hidden = true;
    tools.append(threadInfo);


    const chat = html("div", "chat");
    chat.tabIndex = 0;
    chat.setAttribute("role", "region");
    chat.setAttribute("aria-label", "与这篇文献的对话");
    const suggestions = html("div", "suggestions");
    const suggestionHeader = html("div", "suggestion-header");
    const manage = () => plugin.openPrefs("templates");
    const manageButton = button("btn-manage-templates", "管理", manage, "管理快捷提问");
    manageButton.prepend(icon("M3 13 13 3l4 4L7 17H3z M11 5l4 4"));
    const suggestionLabel = html("span", "suggestion-label", "快捷提问");
    suggestionHeader.append(suggestionLabel, manageButton);
    const suggestionList = html("div", "suggestion-list");
    suggestions.append(suggestionHeader, suggestionList);
    const messages = html("div", "messages");
    chat.append(suggestions, messages);

    const footer = html("footer", "footer");
    const status = html("div", "status");
    status.setAttribute("role", "status");
    const actions = html("div", "actions");
    const save = button("btn-save-note", "保存笔记", saveNote, "将对话保存为 Zotero 笔记");
    const clear = button("btn-clear", "清空", confirmClear, "清空当前对话");
    const retry = button("btn-retry", "重新生成", () => run(() => session.retry(semantic, { owner: win })));
    actions.append(save, clear, retry);
    const prompt = html("div", "clear-prompt");
    prompt.hidden = true;
    const cancel = button("btn-cancel", "取消", cancelClear);
    prompt.append(html("span", "confirm-label", "清空当前对话？保留其他分支和收藏。"), cancel,
      button("btn-confirm", "清空", () => {
        prompt.hidden = true;
        run(() => session.clear());
        input.focus();
      }));

    // 在当前问答区内展开管理视图。主窗口和独立窗口仍共用同一会话。
    const desk = html("section", "reading-desk");
    desk.hidden = true;
    desk.setAttribute("aria-label", "本篇的对话分支与收藏");
    desk.addEventListener("keydown", e => {
      e.stopPropagation();
      if (e.key === "Escape") { e.preventDefault(); closeDesk(); }
    });
    function closeDesk() {
      desk.hidden = true;
      for (const el of [heading, tools, chat, footer]) el.inert = false;
      desk.replaceChildren();
      input.focus();
    }
    const element = (className, text, tag = "div") => {
      const el = create(tag);
      el.className = "zds-" + className;
      if (text) el.textContent = text;
      return el;
    };
    const smallButton = (name, label, callback, title = label) => {
      const btn = button(name, label, callback, title);
      btn.removeAttribute("id");
      return btn;
    };
    function openDesk(title) {
      const head = element("desk-head");
      const close = smallButton("desk-close", "关闭", closeDesk);
      head.append(element("desk-title", title), close);
      const list = element("desk-list");
      const warning = element("desk-warning");
      warning.setAttribute("role", "alert");
      desk.replaceChildren(head, list, warning);
      for (const el of [heading, tools, chat, footer]) el.inert = true;
      desk.hidden = false;
      close.focus();
      return list;
    }
    const apply = async (action, after = closeDesk) => {
      try {
        if (desk.inert) return;
        desk.inert = true;
        await action();
        if (destroyed) return;
        desk.inert = false;
        after();
      } catch (e) {
        desk.inert = false;
        const warning = desk.querySelector(".zds-desk-warning");
        if (warning) warning.textContent = e.message || String(e);
        else setNotice(e.message, true);
      }
    };
    function editName(title, label, value, context, action, after, topics = false) {
      const list = openDesk(title);
      list.append(element("desk-hint", context));
      const field = element("desk-input", "", "input");
      field.maxLength = 60;
      field.value = value.slice(0, 60);
      field.placeholder = topics ? "输入主题，如实验条件" : "输入分支名称";
      field.setAttribute("aria-label", topics ? "收藏主题" : "分支名称");
      const save = smallButton("desk-submit", label, () => apply(() => action(field.value), after));
      const form = element("desk-line");
      form.append(field, save);
      list.append(form);
      if (topics) {
        const options = element("topic-tags");
        for (const topic of new Set(session.favorites.map(f => f.topic))) {
          options.append(smallButton("topic-tag", topic, () => { field.value = topic; field.focus(); }));
        }
        list.append(options);
      }
      field.addEventListener("keydown", e => {
        if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); save.click(); }
      });
      field.focus();
      field.select();
    }
    function confirmRemove(title, context, action, after) {
      const list = openDesk(title);
      list.append(element("desk-hint", context),
        smallButton("desk-remove", "确认移除", () => apply(action, after)),
        smallButton("desk-cancel", "取消", after));
    }
    function records(mode = "threads", topic = "") {
      const list = openDesk("本篇记录");
      const tabs = element("desk-tabs");
      for (const [name, label] of [["threads", "对话分支"], ["favorites", "回答收藏"]]) {
        const btn = smallButton("desk-" + name, label, () => records(name));
        btn.setAttribute("aria-pressed", String(name === mode));
        tabs.append(btn);
      }
      desk.insertBefore(tabs, list);
      if (mode === "threads") {
        list.append(element("desk-hint", "点击任意完整回答下的「分支」，保留此前的问答并沿新的方向追问。"));
        for (const thread of session.threads) {
          const item = element("desk-item");
          const open = smallButton("desk-thread", thread.title, () => apply(() => session.switchTo(thread.id)));
          const active = session.active === thread.id;
          if (active) open.setAttribute("aria-current", "true");
          const line = element("desk-line");
          const count = thread.messages.filter(m => m.role === "user").length;
          line.append(element("desk-extra", (active ? "当前 · " : "") + count + " 个问题"));
          const again = () => records("threads");
          if (thread.id) {
            line.append(smallButton("desk-edit", "改名", () => editName("重命名分支", "保存", thread.title,
              "更改分支名称不会修改问答内容。", name => session.editBranch(thread.id, name), again)),
              smallButton("desk-delete", "删除", () => confirmRemove("删除分支", "删除「" + thread.title +
                "」中的对话？保留其他对话和收藏。", () => session.editBranch(thread.id), again)));
          }
          item.append(open, line);
          list.append(item);
        }
        return;
      }
      if (!session.favorites.length) {
        list.append(element("desk-hint", "点击回答下的「收藏」，为重要的解释指定一个主题。清空对话仍会保留收藏。"));
        return;
      }
      const topics = new Set(session.favorites.map(f => f.topic));
      if (!topics.has(topic)) topic = "";
      const filter = element("topic-filter", "", "select");
      filter.setAttribute("aria-label", "按主题筛选");
      filter.append(option("", "全部主题 · " + session.favorites.length));
      for (const name of topics) filter.append(option(name, name));
      filter.value = topic;
      filter.addEventListener("change", () => records(mode, filter.value));
      list.append(filter);
      for (const favorite of session.favorites) {
        if (topic && topic !== favorite.topic) continue;
        const { question, answer, id } = favorite;
        const item = element("desk-item");
        const heading = element("desk-line");
        const again = () => records("favorites", topic);
        heading.append(element("desk-extra", favorite.topic),
          smallButton("desk-edit", "改主题", () => editName("编辑主题", "保存", favorite.topic, "更改这条收藏的主题。",
            name => session.editFavorite(id, name), () => records("favorites"), true)),
          smallButton("desk-delete", "移除", () => confirmRemove("移除收藏", "取消收藏这个回答？原对话不变。",
            () => session.editFavorite(id), again)));
        const entry = element("desk-preview", "", "details");
        const summary = element("desk-question", DeepSeekReading.display(question), "summary");
        const body = element("answer-body");
        entry.append(summary, element("desk-extra", (answer.modelLabel || "模型未记录") + " · " +
          DSAnswerContext.time(answer.generatedAt)), body);
        entry.addEventListener("toggle", () => {
          if (entry.open && !body.childNodes.length) plugin.citations.render(body, answer, session.itemID, text => {
            const warning = desk.querySelector(".zds-desk-warning");
            if (warning) warning.textContent = text;
          });
        });
        item.append(heading, entry);
        list.append(item);
      }
    }
    function answerTools(row, message, index) {
      const bar = row.tools;
      bar.hidden = !!message.partial || !message.content;
      if (bar.hidden) return;
      const f = message.favoriteID && session.favorites.find(item => item.id === message.favoriteID);
      const question = session.messages[index - 1];
      const selection = question?.selection;
      const title = DeepSeekReading.display(question).replace(/\s+/g, " ").slice(0, 32);
      const fork = smallButton("fork", "分支", () => {
        editName("从此回答创建分支", "创建", "分支 " + session.threads.length,
          "复制到「" + title + "」为止的对话。之后的追问只加入新分支。", name => session.fork(index, name),
          () => { closeDesk(); setNotice("已切换到新分支，可继续追问。"); });
      }, "从此回答创建对话分支");
      fork.prepend(icon("M5 5v10 M5 12c0-6 10 0 10-7 M3 3a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M3 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M13 3a2 2 0 1 0 4 0 2 2 0 1 0-4 0"));
      const star = smallButton("favorite", f ? "已收藏" : "收藏", () => {
        if (f) return records("favorites", f.topic);
        editName("收藏回答", "收藏", "", "为这条回答指定主题，稍后可从「本篇记录」查看。", name => session.favorite(index, name),
          () => { closeDesk(); setNotice("已收藏到本篇记录。"); }, true);
      }, f ? "查看收藏 · " + f.topic : "按主题收藏这条回答");
      star.setAttribute("aria-pressed", String(!!f));
      star.prepend(icon("M10 2l2.5 5.2 5.7.8-4.1 4 .9 5.8-5-2.8-5 2.8.9-5.8-4.1-4 5.7-.8Z"));
      bar.replaceChildren(fork, star,
        smallButton("single-note", "记笔记", () => run(async () => {
          const { question, answer } = session.exchange(index);
          setNotice(await session.saveNote([question, answer]));
        }), "仅将本次问答保存为 Zotero 笔记"));
      if (selection) {
        const button = smallButton("annotate", "批注", () => run(async () => {
          const { answer } = session.exchange(index);
          button.disabled = true;
          try { setNotice(await DeepSeekReading.annotate(plugin, session.itemID, selection, answer)); }
          finally { button.disabled = false; }
        }), "将解读保存为所选文字的 Zotero 高亮批注");
        bar.append(button);
      }
      for (const btn of bar.children) btn.disabled = state.busy || saving;
    }

    const composer = html("div", "composer");
    const input = html("textarea", "input");
    input.rows = 2;
    input.placeholder = "向这篇文献提问…";
    input.title = "Enter 发送，Shift + Enter 换行";
    input.setAttribute("aria-label", "输入问题，Enter 发送，Shift + Enter 换行");
    const controls = html("div", "controls");
    const model = html("select", "model");
    model.setAttribute("aria-label", "选择模型配置");
    let semantic = false;
    const hint = html("div", "semantic-hint", "发送后，当前模型将分批检索整篇 PDF 文本，会增加请求和费用。");
    hint.hidden = true;
    const retrieval = button("btn-semantic", "语义检索", () => {
      semantic = !semantic;
      retrieval.setAttribute("aria-pressed", String(semantic));
      hint.hidden = !semantic;
      setNotice("");
    }, "用当前模型分批检索全部可提取正文，再结合相关原文回答。会增加请求和费用。");
    retrieval.setAttribute("aria-pressed", "false");
    const settings = button("btn-settings", "设置", () => plugin.openPrefs(), "模型与 API 设置");
    settings.prepend(icon("M3 6h3m4 0h7M3 14h7m4 0h3 M6 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M10 14a2 2 0 1 0 4 0 2 2 0 1 0-4 0"));
    const submit = button("btn-send", "↑", () => send(), "发送问题");
    const stop = button("btn-stop", "■", () => run(() => session.stop()), "停止生成");
    controls.append(model, retrieval, settings, submit, stop);
    const plan = html("div", "plan", "使用 ChatGPT 套餐");
    plan.append(button("manage-usage", "管理用量 ↗", () => Zotero.launchURL(DSAnswerContext.usageURL)));
    composer.append(plan, input, controls);
    footer.append(status, actions, prompt, hint, composer);
    root.append(heading, tools, chat, footer, desk);
    container.append(root);
    if (fitButton) {
      try { fit = new DSReaderFit(root, fitButton, details, itemID); }
      catch { fitButton.hidden = true; }
    }
    // 同一 Zotero 文档可能存在多个问答侧栏，只接管本面板中的选择框和编辑菜单。
    const menus = Zotero.isWin ? new ZDSSelect(root) : null;
    const edits = Zotero.isWin ? new ZDSEditMenu(root) : null;

    let activeBranch = session.active;
    const drafts = new Map();
    const place = plugin.workspace;
    const draftKey = () => "paper/" + session.key + "/" + activeBranch + "/draft";
    const scrollKey = () => "paper/" + session.key + "/" + activeBranch + "/top";
    let firstPaint = true;
    function saveDraft() {
      // 只写输入文字。划词坐标属于当前阅读器，不用于下一次发送。
      place?.set(draftKey(), input.value || null);
    }
    let state;
    let destroyed = false;
    let saving = false;
    let notice = "";
    let noticeError = false;
    let followAnswer = true;
    let renderTimer;
    const rows = [];
    let templates;

    function ask(template) {
      if (!template || state.busy || state.loading || saving || state.loadFailed) return;
      try {
        // 快捷提问保留输入区草稿，供用户切换提示词继续追问。
        send(plugin.templates.expand(template, { title: state.paperTitle, input: input.value.trim() }));
      } catch (error) {
        setNotice(error.message || String(error), true);
        input.focus();
      }
    }

    function refreshTemplates() {
      templates = plugin.templates.list();
      suggestionList.replaceChildren();
      const label = option("", "快捷提问");
      label.disabled = true;
      picker.replaceChildren(label);
      templates.forEach((template, index) => {
        const suggestion = button("suggestion-" + index, template.name, () => ask(template));
        suggestion.title = template.prompt;
        suggestion.append(icon("M4 16 16 4 M5 4h11v11"));
        suggestionList.append(suggestion);
        picker.append(option(template.id, template.name, template.prompt));
      });
      if (!templates.length) {
        suggestionList.append(button("btn-add-template", "＋ 添加快捷提问", manage));
      }
      picker.append(option("__manage__", "管理快捷提问…"));
      picker.value = "";
      menus?.sync();
    }

    picker.addEventListener("change", () => {
      const id = picker.value;
      picker.value = "";
      menus?.sync();
      if (id === "__manage__") manage();
      else ask(templates.find(t => t.id === id));
    });

    function refreshProfiles() {
      const profiles = plugin.api.listProfiles();
      model.replaceChildren();
      for (const profile of profiles) {
        const label = profile.name === profile.model ? profile.name : profile.name + " · " + profile.model;
        model.append(option(profile.id, label));
      }
      model.value = plugin.api.activeProfileID();
      model.title = model.selectedOptions[0]?.title || "选择模型配置";
      plan.hidden = plugin.api.profileInfo(model.value).provider !== "chatgpt";
      menus?.sync();
    }

    function setNotice(text, error = false) {
      if (destroyed) return;
      notice = text;
      noticeError = error;
      updateControls();
    }

    async function run(action) {
      setNotice("");
      try {
        await action();
      } catch (error) {
        setNotice(error.message || String(error), true);
      }
    }

    let pendingSelection;
    function send(question) {
      const value = (question?.content ?? question ?? input.value).trim();
      if (question && !desk.hidden) closeDesk();
      if (!value || destroyed || state.loadFailed || (state.loading && question == null)) return;
      if (state.busy || saving) {
        if (question && !input.value) {
          // 阅读器划词时上一轮可能还在生成，保留问题供用户稍后发送。
          pendingSelection = question.selection;
          input.value = value;
          saveDraft();
          resizeInput();
          input.focus();
        }
        return;
      }
      const selection = question == null ? pendingSelection : question.selection;
      return run(() => session.send(value, semantic, selection, {
        owner: win,
        restoreDraft() {
          if (destroyed || question != null || input.value) return;
          input.value = value;
          pendingSelection = selection;
          saveDraft();
          resizeInput();
          input.focus();
        },
        accept() {
          // 取消跨模型提示时，保留输入文字、选区和原来的分支。
          if (destroyed) return false;
          if (question == null) {
            pendingSelection = null;
            input.value = "";
            saveDraft();
            place?.set(scrollKey(), null);
            resizeInput();
          }
          prompt.hidden = true;
          followAnswer = true;
          input.focus();
        },
      }));
    }

    async function saveNote() {
      if (saving) return;
      saving = true;
      setNotice("正在保存笔记…");
      try {
        setNotice(await session.saveNote());
      } catch (error) {
        setNotice(error.message || String(error), true);
      } finally {
        saving = false;
        if (!destroyed) updateControls();
      }
    }

    function confirmClear() {
      prompt.hidden = false;
      updateControls();
      cancel.focus();
    }

    function cancelClear() {
      prompt.hidden = true;
      updateControls();
      clear.focus();
    }

    function updateControls() {
      const { loading, loadFailed, busy, error, progress, canRetry } = state;
      const pending = busy || loading;
      const disabled = pending || saving;
      if (pending || !state.messages.length) prompt.hidden = true;
      status.textContent = notice || error || (pending ? progress || "正在加载…" : "");
      status.hidden = !status.textContent;
      status.classList.toggle("zds-error", notice ? noticeError : !!error);
      status.classList.toggle("zds-pending", pending && !notice && !error);
      actions.hidden = !state.messages.length || !prompt.hidden || pending;
      save.disabled = disabled || !state.messages.some(m => m.role === "assistant" && m.content);
      clear.disabled = disabled;
      retry.hidden = !canRetry;
      retry.disabled = disabled;
      model.disabled = disabled;
      retrieval.disabled = disabled;
      hint.hidden = !semantic || pending;
      libraryDesk.disabled = disabled || !!loadFailed;
      threadInfo.disabled = disabled;
      threadInfo.hidden = !session.active;
      threadInfo.title = "切换对话分支";
      threadInfo.textContent = "当前分支 · " + session.thread.title;
      threadInfo.setAttribute("aria-label", "当前分支 " + session.thread.title + "，点击切换");
      clear.title = session.active ? "清空本分支的对话" : "清空主对话";
      clear.setAttribute("aria-label", clear.title);
      picker.hidden = !state.messages.length;
      picker.disabled = disabled || !!loadFailed;
      submit.hidden = busy;
      input.disabled = !!loadFailed;
      submit.disabled = disabled || input.disabled || !input.value.trim();
      stop.hidden = !busy;
      suggestions.hidden = pending || !!loadFailed || !!state.messages.length;
    }

    function resizeInput() {
      input.style.height = "auto";
      input.style.height = input.scrollHeight + "px";
      const hasDraft = !!input.value.trim();
      picker.title = hasDraft ? "将输入框内容一并用于快捷提问" : "使用快捷提问或管理提问模板";
      suggestionLabel.textContent = hasDraft ? "快捷提问会带上输入内容" : "快捷提问";
      submit.disabled = state.loading || state.busy || saving || !hasDraft;
    }

    // 只替换内容发生变化的消息，以免流式输出打断上方的文本选择和阅读位置。
    function renderMessages() {
      renderTimer = undefined;
      while (rows.length > state.messages.length) rows.pop().el.remove();
      state.messages.forEach((message, index) => {
        const { role, content, partial, modelLabel, sourceLabel, citations, usage } = message;
        let row = rows[index];
        if (!row || row.role !== role) {
          const el = create("div");
          el.className = "zds-message " + role;
          el.setAttribute("aria-label", role === "assistant" ? "回答" : "提问");
          if (row) row.el.replaceWith(el);
          else messages.append(el);
          row = rows[index] = { el, role };
          if (role === "assistant") {
            row.meta = create("div");
            row.meta.className = "zds-answer-meta";
            row.body = create("div");
            row.body.className = "zds-answer-body";
            row.tools = element("answer-tools");
            row.visual = create("div");
            el.append(row.meta, row.body, row.visual, row.tools);
          }
        }
        if (role === "user") {
          if (row.content !== content) {
            row.el.textContent = DeepSeekReading.display(message);
            row.content = content;
          }
          return;
        }
        const favorite = message.favoriteID && session.favorites.find(f => f.id === message.favoriteID);
        if (row.message !== message || row.updated !== message.partial || row.favorite !== favorite?.topic ||
            row.answerBusy !== state.busy) {
          row.message = message;
          row.updated = message.partial;
          row.favorite = favorite?.topic;
          row.answerBusy = state.busy;
          answerTools(row, message, index);
        }
        const incomplete = !!partial && (!state.busy || index !== state.messages.length - 1);
        row.el.classList.toggle("zds-partial", incomplete);
        const stamp = partial && !incomplete ? "" : DSAnswerContext.time(message.generatedAt);
        if (row.modelLabel !== modelLabel || row.sourceLabel !== sourceLabel || row.usage !== usage || row.stamp !== stamp) {
          row.meta.replaceChildren();
          for (const text of [modelLabel || "模型未记录", stamp, sourceLabel]) {
            if (!text) continue;
            const label = create("span");
            label.textContent = text;
            label.title = text;
            row.meta.append(label);
          }
          if (usage) {
            const metrics = button("answer-usage", plugin.usage.label(usage),
              () => plugin.openPrefs("usage"), plugin.usage.detail(usage) + "\n查看用量与费用");
            metrics.removeAttribute("id");
            row.meta.append(metrics);
          }
          row.usage = usage;
          row.stamp = stamp;
          row.modelLabel = modelLabel;
          row.sourceLabel = sourceLabel;
        }
        // 最后一次通知可能只有引用或完成标志变化，正文已在上一帧显示。
        if (row.content === content && row.partial === partial &&
            row.citations === citations && row.citationCount === citations?.length) return;
        row.content = content;
        row.partial = partial;
        row.citations = citations;
        row.citationCount = citations?.length;
        row.visual.replaceChildren();
        if (message.visual) plugin.visual?.mount(row.visual,message.visual,Zotero.Items.get(session.itemID)?.libraryID);
        plugin.citations.render(row.body, message, session.itemID, (text, error = true) => setNotice(text, error));
      });
      if (!rows.length) chat.scrollTop = 0;
      else if (followAnswer) chat.scrollTop = chat.scrollHeight;
    }

    function render(next) {
      if (destroyed) return;
      if (next.busy && !state?.busy) {
        notice = "";
        if (!desk.hidden) closeDesk();
      }
      const restore = !next.loading && !next.loadFailed && (firstPaint || activeBranch !== session.active);
      if (restore) {
        if (!desk.hidden && !desk.inert) closeDesk();
        if (!firstPaint && session.threads.some(b => b.id === activeBranch)) {
          drafts.set(activeBranch, { value: input.value, pendingSelection });
        }
        firstPaint = false;
        activeBranch = session.active;
        const draft = drafts.get(activeBranch);
        const text = place?.get(draftKey(), "") ?? draft?.value;
        input.value = typeof text === "string" ? text : "";
        pendingSelection = draft?.value === input.value ? draft.pendingSelection : undefined;
        followAnswer = true;
      }
      state = next;
      if (title.textContent !== state.title) {
        title.textContent = state.title || "当前文献";
        title.title = title.textContent;
        if (standalone) doc.title = "论文问答 · " + title.textContent;
      }
      updateControls();
      if (state.busy && state.messages.length === rows.length) {
        renderTimer ??= win.setTimeout(renderMessages, 80);
      } else {
        win.clearTimeout(renderTimer);
        renderMessages();
      }
      if (restore) {
        resizeInput();
        const top = place?.get(scrollKey());
        if (!state.busy && state.messages.length && Number.isFinite(top) && top >= 0) {
          followAnswer = false;
          chat.scrollTop = top;
        }
      }
    }

    chat.addEventListener("scroll", () => {
      followAnswer = chat.scrollHeight - chat.clientHeight - chat.scrollTop < 36;
      if (!firstPaint && !destroyed && !state.busy && chat.clientHeight) {
        place?.set(scrollKey(), followAnswer ? null : chat.scrollTop);
      }
    });
    // 输入框增高、保存状态或面板宽度变化时，仍保持用户正在阅读的位置。
    const resize = new win.ResizeObserver(() => {
      if (rows.length && followAnswer) chat.scrollTop = chat.scrollHeight;
    });
    resize.observe(chat);
    prompt.addEventListener("keydown", (event) => {
      if (event.key === "Escape") cancelClear();
    });
    input.addEventListener("input", () => { pendingSelection = null; saveDraft(); resizeInput(); });
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        send();
      }
    });
    model.addEventListener("change", () => run(async () => {
      try {
        await plugin.api.setActiveProfile(model.value);
      } finally {
        if (!destroyed) refreshProfiles();
      }
    }));

    refreshProfiles();
    refreshTemplates();
    const unsubscribe = session.subscribe(render);
    Services.obs.addObserver(refreshProfiles, "zds-profiles-changed");
    Services.obs.addObserver(refreshTemplates, "zds-templates-changed");
    return {
      send,
      focus: () => input.focus(),
      destroy() {
        if (destroyed) return;
        destroyed = true;
        resize.disconnect();
        fit?.destroy();
        menus?.destroy();
        edits?.destroy();
        win.clearTimeout(renderTimer);
        Services.obs.removeObserver(refreshProfiles, "zds-profiles-changed");
        Services.obs.removeObserver(refreshTemplates, "zds-templates-changed");
        unsubscribe();
        root.remove();
      },
    };
  },
};
