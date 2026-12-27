/* 只改变当前范围的栏目可见性。勾选意味着显示。 */
const { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");

(function () {
  const sidebar = Zotero.DeepSeek.sidebar;
  const $ = id => document.getElementById(id);
  const ns = "http://www.w3.org/2000/svg";
  const icons = {
    chat: "M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H9l-6 4z M7 8h10 M7 13h6",
    info: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M12 11v6 M12 7v.4",
    abstract: "M6 3h12a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z M9 8h6 M9 12h6 M9 16h4",
    attachments: "M20 11 11 20a5.6 5.6 0 0 1-8-8l9-9a4 4 0 0 1 6 6l-9 9a2 2 0 0 1-3-3l9-9",
    "libraries-collections": "M3 18V6a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M3 10h18",
    notes: "M4 3h16v12l-6 6H4z M14 21v-6h6 M8 8h8 M8 12h5",
    tags: "M3 3h9l9 9-9 9-9-9z M10 8a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
    related: "M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2 M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2",
  };
  let scope;
  let boxes;

  function update(hidden, warning = "") {
    let count = 0;
    for (const box of boxes) {
      box.checked = !hidden.includes(box.dataset.key);
      if (box.checked) count++;
    }
    $("count").textContent = count + " / " + boxes.length;
    const status = $("status");
    status.classList.toggle("warning", !!warning);
    status.textContent = warning || "更改立即保存，隐藏栏目不会删除数据。";
  }

  function apply(hidden) {
    if (hidden.length === boxes.length) {
      update(sidebar.hidden(scope), "请至少保留一个可见栏目。");
      return;
    }
    try {
      sidebar.setHidden(scope, hidden);
      update(hidden);
    } catch {
      update(sidebar.hidden(scope), "设置未能保存，请重试。");
    }
  }

  function row({ id, label }) {
    const line = document.createElement("label");
    if (id === "chat") line.className = "chat";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", icons[id] || icons.info);
    svg.append(path);
    const check = document.createElement("input");
    check.type = "checkbox";
    check.dataset.key = id;
    check.addEventListener("change", () => {
      apply(boxes.filter(box => !box.checked).map(box => box.dataset.key));
    });
    line.append(svg, label, check);
    $("options").append(line);
    return check;
  }

  function showScope(next) {
    scope = next === "library" ? "library" : "reader";
    for (const name of ["reader", "library"]) {
      $("scope-" + name).setAttribute("aria-pressed", String(scope === name));
    }
    $("options").replaceChildren();
    boxes = sidebar.options(scope).map(row);
    update(sidebar.hidden(scope));
    $("options").parentElement.scrollTop = 0;
  }

  $("scope-reader").addEventListener("click", () => showScope("reader"));
  $("scope-library").addEventListener("click", () => showScope("library"));
  $("scopes").addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    showScope(event.key === "ArrowLeft" || event.key === "Home" ? "reader" : "library");
    $("scope-" + scope).focus();
  });
  $("only-chat").addEventListener("click", () => {
    apply(boxes.map(box => box.dataset.key).filter(key => key !== "chat"));
  });
  $("reset").addEventListener("click", () => apply([]));
  $("done").addEventListener("click", () => window.close());
  window.addEventListener("keydown", event => {
    if (event.key === "Escape" && !event.isComposing) {
      event.preventDefault();
      window.close();
    }
  });
  window.__zdsShowScope = showScope;
  showScope(sidebar.layoutScope);
})();
