/* 工具抽屉和本机收藏。菜单内的操作沿用原有事件、权限与请求预览。 */
var ZDSWorkspace = class {
  constructor(plugin, notice) {
    this.plugin = plugin;
    this.notice = notice;
    const menu = document.getElementById("research-bar");
    const trigger = document.getElementById("btn-tools");
    const align = () => {
      if (!menu.open) return;
      const r = trigger.getBoundingClientRect();
      menu.style.top = r.bottom + 7 + "px";
      menu.style.left = Math.max(8, Math.min(innerWidth - 8, r.right + 14) - menu.offsetWidth) + "px";
      menu.style.maxHeight = Math.max(100, innerHeight - r.bottom - 16) + "px";
    };
    trigger.addEventListener("click", () => {
      menu.showModal();
      trigger.setAttribute("aria-expanded", "true");
      align();
    });
    menu.addEventListener("click", e => {
      if (e.target.closest("button")) menu.close();
      else if (menu === e.target) {
        const r = menu.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) menu.close();
      }
    }, true);
    menu.addEventListener("close", () => trigger.setAttribute("aria-expanded", "false"));
    window.addEventListener("resize", align);
    menu.addEventListener("keydown", event => {
      const keys = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"];
      if (!keys.includes(event.key)) return;
      const buttons = [...menu.querySelectorAll("button:enabled")];
      if (!buttons.length) return;
      event.preventDefault();
      const i = buttons.indexOf(document.activeElement);
      const d = ["ArrowUp", "ArrowLeft"].includes(event.key) ? -1 : 1;
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (i + d + buttons.length) % buttons.length;
      buttons[next].focus();
    });
  }

  // 0 专用于“筛选后全部”，清空自定义输入不能意外切换到全量。
  static limit(value, custom) {
    if (value === "0") return 0;
    const amount = value === "custom" ? custom : value;
    if (!/^\d+$/.test(amount)) return null;
    const n = Number(amount);
    return n > 0 && n <= 2147483647 ? n : null;
  }

  static itemTypes = {
    journalArticle: "期刊论文", preprint: "预印本", conferencePaper: "会议论文", thesis: "学位论文",
    report: "报告", book: "图书", bookSection: "图书章节", patent: "专利", dataset: "数据集",
    webpage: "网页", attachment: "独立 PDF",
  };

  static filters({from, to, creators, publicationTitle, tags, keywordsAll, keywordsAny, keywordsNot,
      itemType, hasPDF, hasAbstract, readingStatus, added, addedFrom, addedTo, addedCount}) {
    let recent = "";
    if (added === "today") recent = "今天导入";
    if (added === "7" || added === "30") recent = "近 " + added + " 天导入";
    if (added === "last") recent = addedCount ? "最近导入 " + addedCount + " 篇" : "请填写最近导入篇数";
    if (added === "custom") {
      recent = addedFrom && addedTo ? "导入日期 " + addedFrom + " 至 " + addedTo :
        addedFrom ? "自 " + addedFrom + " 起导入" : addedTo ? "截至 " + addedTo + " 导入" : "请填写导入日期";
    }
    return [
      from && to ? from + "–" + to + " 年" : from ? from + " 年起" : to ? "截至 " + to + " 年" : "",
      recent,
      creators && "作者 " + creators, publicationTitle && "期刊 " + publicationTitle, tags && "标签 " + tags,
      keywordsAll && "标题或摘要须含全部 " + keywordsAll, keywordsAny && "标题或摘要含任一 " + keywordsAny,
      keywordsNot && "标题或摘要排除 " + keywordsNot,
      itemType && (ZDSWorkspace.itemTypes[itemType] || itemType),
      hasPDF && (hasPDF === "yes" ? "有 PDF 附件" : "无 PDF 附件"),
      hasAbstract && (hasAbstract === "yes" ? "有摘要" : "无摘要"),
      readingStatus && (readingStatus === "none" ? "未标记阅读状态" : "阅读状态 " + readingStatus),
    ].filter(Boolean);
  }

  // 收藏为独立的来源快照。重新生成、分支和删除会话不影响此处证据。
  async favorites(libraryID, turn) {
    const archive = this.plugin.archive, lib = this.plugin.library;
    const stored = await archive.list("favorite", libraryID);
    const add = (parent, tag, cls, text) => {
      const el = document.createElement(tag);
      el.className = cls;
      if (text) el.textContent = text;
      parent.append(el);
      return el;
    };
    const dialog = add(document.body, "dialog", "saved-answers");
    dialog.id = "answer-collection";
    dialog.setAttribute("aria-label", "回答收藏");
    const header = add(dialog, "header", "heading");
    add(header, "h2", "", turn ? "收藏这条回答" : "回答收藏");
    const close = add(header, "button", "fav-close", "×");
    close.setAttribute("aria-label", "关闭回答收藏");
    close.onclick = () => dialog.close();
    const box = add(dialog, "section", "fav-content");
    const status = add(dialog, "p", "fav-status");
    status.setAttribute("role", "status");
    const bottom = add(dialog, "footer", "");
    let refreshList;
    const topics = [...new Set(stored.map(row => row.status))].sort();
    const topic = add(bottom, "input", "fav-topic");
    topic.setAttribute("aria-label", "收藏主题");
    topic.maxLength = 60;
    topic.placeholder = "主题，如研究方法";
    if (topics.length) {
      const history = add(bottom, "select", "fav-history");
      history.setAttribute("aria-label", "选择已有主题");
      history.dataset.action = "true";
      add(history, "option", "", "已有主题").value = "";
      for (const name of topics) add(history, "option", "", name).value = name;
      history.onchange = () => {
        if (history.value) topic.value = history.value;
        history.value = "";
        topic.focus();
      };
    }
    const submit = add(bottom, "button", "fav-confirm", turn ? "保存收藏" : "更新主题");
    const remove = add(bottom, "button", "fav-remove", "取消收藏");
    remove.hidden = !!turn;
    let selected, active = turn, seq = 0;
    const show = data => {
      const card = add(box, "article", "fav-entry");
      add(card, "h3", "", data.question);
      add(card, "p", "answer-time", (data.response.modelLabel || "模型未记录") + " · " +
        lib.answerContext.time(data.response.generatedAt));
      const answer = add(card, "div", "zds-md");
      lib.render(answer, data.response, text => { status.textContent = text; });
      const copy = add(card, "button", "fav-copy", "复制回答与来源");
      copy.onclick = () => {
        Zotero.Utilities.Internal.copyTextToClipboard(lib.format(data.response));
        status.textContent = "已复制回答与来源。";
      };
    };
    if (turn) {
      show(turn);
      topic.value = "未分类";
      status.textContent = "问题、回答和来源片段独立保存在本机。";
    } else {
      const line = add(box, "div", "fav-search");
      const filter = add(line, "select", "fav-filter");
      filter.setAttribute("aria-label", "按主题筛选回答");
      add(filter, "option", "", "全部主题").value = "";
      for (const name of topics) add(filter, "option", "", name).value = name;
      const list = add(line, "select", "fav-list");
      list.setAttribute("aria-label", "选择收藏的回答");
      const display = async () => {
        const token = ++seq;
        box.querySelector(".fav-entry")?.remove();
        bottom.hidden = true;
        selected = stored.find(r => r.id === list.value);
        if (!selected) {
          status.textContent = stored.skipped ? "部分收藏无法读取，已保留原文件。" : "暂无收藏。点击回答下方的「收藏」，可按主题保存在这里。";
          return;
        }
        try {
          const record = await archive.load("favorite", libraryID, selected.id);
          if (token !== seq || !dialog.open) return;
          active = lib.history.copy([record.data.turn], libraryID)[0];
          show(active);
          topic.value = record.status;
          status.textContent = new Date(record.updatedAt).toLocaleString("zh-CN") + " · 文献库问答";
          bottom.hidden = false;
        } catch { if (token === seq) status.textContent = "收藏无法读取，原文件已保留。"; }
      };
      const refresh = () => {
        list.replaceChildren();
        for (const row of stored) {
          if (!filter.value || row.status === filter.value) add(list, "option", "", row.title).value = row.id;
        }
        list.disabled = !list.options.length;
        return display();
      };
      list.onchange = display;
      filter.onchange = refresh;
      remove.onclick = async () => {
        if (!selected || !window.confirm("取消这条回答的收藏？原对话会保留。")) return;
        try {
          const row = selected;
          await archive.remove("favorite", libraryID, row.id, row.updatedAt);
          stored.splice(stored.indexOf(row), 1);
          filter.value = "";
          await refresh();
        } catch (e) { status.textContent = e.message; }
      };
      refreshList = refresh;
    }
    submit.onclick = async () => {
      submit.disabled = true;
      try {
        const data = { turn: lib.history.copy([active], libraryID)[0] };
        await archive.save("favorite", libraryID, { id: selected?.id, updatedAt: selected?.updatedAt,
          title: active.question, status: topic.value.trim() || "未分类", data });
        dialog.close();
        this.notice(turn ? "已存至「研究工具 → 回答收藏」。" : "收藏主题已更新。");
      } catch (e) { status.textContent = e.message; }
      finally { submit.disabled = false; }
    };
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    dialog.showModal();
    if (turn) topic.select();
    else await refreshList();
  }
};
