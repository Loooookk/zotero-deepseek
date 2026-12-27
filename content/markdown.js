/* global markdownit, katex, hljs */
var DeepSeekMarkdown = (function () {
  const XHTML = "http://www.w3.org/1999/xhtml";
  const MATHML = "http://www.w3.org/1998/Math/MathML";
  const MAX_FORMULA = 8192;
  const delimiters = new Map([["$", "$"], ["$$", "$$"], ["\\(", "\\)"], ["\\[", "\\]"]]);
  const parser = markdownit({ html: false, maxNesting: 32 });
  const markupTags = new Set([
    "p", "strong", "em", "s", "h1", "h2", "h3", "h4", "h5", "h6",
    "ul", "ol", "li", "blockquote", "table", "thead", "tbody", "tr", "th", "td",
  ]);
  const mathTags = new Set([
    "math", "semantics", "annotation", "mrow", "mi", "mn", "mo", "mtext", "mspace",
    "mfrac", "msqrt", "mroot", "mstyle", "mphantom", "mpadded", "menclose", "msub",
    "msup", "msubsup", "munder", "mover", "munderover", "mtable", "mtr", "mtd",
  ]);
  const mathAttributes = new Set([
    "display", "displaystyle", "encoding", "mathvariant", "mathsize", "scriptlevel",
    "accent", "accentunder", "fence", "largeop", "linethickness", "separator", "stretchy",
    "columnalign", "columnlines", "columnspacing", "rowlines", "rowspacing", "notation",
    "lspace", "rspace", "depth", "height", "width", "minsize", "maxsize", "voffset",
  ]);

  // 在 Markdown 反斜线转义前识别公式，避免下标、星号被当作强调标记。
  function inlineMath(state, silent) {
    const { src, pos, posMax } = state;
    if (src[pos] !== "$" && src[pos] !== "\\") {
      return false;
    }
    let open = src.slice(pos, pos + 2);
    if (src[pos] === "$" && open !== "$$") {
      open = "$";
    }
    const close = delimiters.get(open);
    const start = pos + open.length;
    if (!close || (open === "$" && /\s/.test(src[start]))) {
      return false;
    }
    const max = Math.min(posMax - close.length, start + MAX_FORMULA);
    for (let end = start; end <= max; end++) {
      if (src.startsWith(close, end)) {
        if (end === start || (open === "$" && (/\s/.test(src[end - 1]) || /\d/.test(src[end + 1])))) {
          return false;
        }
        if (!silent) {
          const token = state.push("zds_math", "", 0);
          token.markup = open;
          token.content = src.slice(start, end);
        }
        state.pos = end + close.length;
        return true;
      }
      if (src[end] === "\\") {
        end++;
      }
    }
    return false;
  }

  // 跨行公式内的空行、加减号等不应开始一个新的 Markdown 段落或列表。
  function blockMath(state, startLine, endLine, silent) {
    const start = state.bMarks[startLine] + state.tShift[startLine];
    const open = state.src.slice(start, start + 2);
    if (open !== "$$" && open !== "\\[") {
      return false;
    }
    const close = delimiters.get(open);
    for (let line = startLine; line < endLine; line++) {
      const end = state.eMarks[line];
      if (end - start > MAX_FORMULA || (!state.isEmpty(line) && state.sCount[line] < state.blkIndent)) {
        return false;
      }
      const offset = line === startLine ? start + 2 : state.bMarks[line];
      const row = state.src.slice(offset, end).trimEnd();
      const closingIndex = row.indexOf(close);
      if (closingIndex !== -1) {
        if (closingIndex + close.length !== row.length) {
          return false;
        }
        if (!silent) {
          state.line = line + 1;
          const token = state.push("zds_math", "", 0);
          token.markup = open;
          token.content = state.getLines(startLine, line + 1, state.blkIndent, false).trim().slice(2, -2);
        }
        return true;
      }
    }
    return false;
  }

  parser.inline.ruler.before("escape", "zds_math", inlineMath);
  parser.block.ruler.before("fence", "zds_math", blockMath, { alt: ["paragraph", "blockquote", "list"] });

  function formula(doc, token) {
    const displayMode = token.markup === "$$" || token.markup === "\\[";
    const wrapper = doc.createElementNS(XHTML, "span");
    wrapper.className = displayMode ? "zds-equation" : "zds-inline-math";
    try {
      const markup = katex.renderToString(token.content.trim(), {
        output: "mathml",
        displayMode,
        trust: false,
        strict: "ignore",
        throwOnError: true,
        maxExpand: 500,
        maxSize: 12,
      });
      // 只导入原生 MathML，禁止链接、外部资源、样式和事件属性。
      const xml = new doc.defaultView.DOMParser().parseFromString(markup, "application/xml");
      const math = xml.documentElement.firstElementChild;
      if (math?.localName !== "math") {
        throw new Error("Invalid MathML");
      }
      for (const node of [math, ...math.querySelectorAll("*")]) {
        if (node.namespaceURI !== MATHML || !mathTags.has(node.localName)) {
          throw new Error("Unexpected MathML element");
        }
        for (const attr of node.getAttributeNames()) {
          if (!mathAttributes.has(attr)) {
            node.removeAttribute(attr);
          }
        }
      }
      wrapper.append(doc.importNode(math, true));
    } catch {
      // 公式尚未传完或含不支持的宏时保留源文。
      wrapper.textContent = token.markup + token.content + delimiters.get(token.markup);
    }
    return wrapper;
  }

  // 不插入由模型或高亮库生成的 HTML。只从本地语法树创建文字和着色用的 span。
  function colorCode(code, token) {
    const language = (token.info || "").trim().split(/\s/)[0].toLowerCase();
    if (!language || token.content.length > 40000 || !/^[\w+#.-]{1,32}$/.test(language)) return;
    try {
      if (!hljs.getLanguage(language)) return;
      const { _emitter } = hljs.highlight(token.content, { language, ignoreIllegals: true });
      const doc = code.ownerDocument;
      const fragment = doc.createDocumentFragment();
      function append(parent, entry) {
        if (typeof entry === "string") return parent.append(doc.createTextNode(entry));
        if (entry.scope) {
          const span = doc.createElementNS(XHTML, "span");
          span.className = "hljs-" + entry.scope.split(".")[0].replace(/[^a-z0-9_-]/gi, "");
          parent.append(span);
          parent = span;
        }
        for (const child of entry.children) append(parent, child);
      }
      append(fragment, _emitter.rootNode);
      if (fragment.textContent === token.content) code.replaceChildren(fragment);
    } catch {
      // 不支持的语言、未完整传输的代码及过长片段沿用纯文本。
    }
  }

  // 只根据 token 创建允许的 HTML 元素。链接和图像仅保留文字。
  function appendTokens(container, tokens) {
    const doc = container.ownerDocument;
    let parent = container;
    for (const token of tokens) {
      if (token.hidden) {
        continue;
      }
      if (token.type === "inline") {
        appendTokens(parent, token.children);
      } else if (token.type === "zds_math") {
        parent.append(formula(doc, token));
      } else if (token.type === "softbreak" || token.type === "hardbreak") {
        parent.append(doc.createElementNS(XHTML, "br"));
      } else if (token.type === "hr") {
        parent.append(doc.createElementNS(XHTML, "hr"));
      } else if (token.tag === "code") {
        const code = doc.createElementNS(XHTML, "code");
        code.textContent = token.content;
        if (token.type === "code_inline") {
          parent.append(code);
        } else {
          const pre = doc.createElementNS(XHTML, "pre");
          colorCode(code, token);
          pre.append(code);
          parent.append(pre);
        }
      } else if (token.nesting && markupTags.has(token.tag)) {
        if (token.nesting === 1) {
          const el = doc.createElementNS(XHTML, token.tag);
          if (token.tag === "ol" && token.attrGet("start")) {
            el.start = Number(token.attrGet("start"));
          }
          parent.append(el);
          parent = el;
        } else {
          parent = parent.parentNode;
        }
      } else if (token.content) {
        parent.append(doc.createTextNode(token.content));
      }
    }
  }

  function render(container, rawText) {
    const text = String(rawText ?? "");
    container.classList.add("zds-md");
    try {
      const fragment = container.ownerDocument.createDocumentFragment();
      appendTokens(fragment, parser.parse(text, {}));
      container.replaceChildren(fragment);
    } catch {
      container.textContent = text;
    }
  }

  return { render };
})();
