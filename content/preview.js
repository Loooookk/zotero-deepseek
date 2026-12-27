/* 仅为流式预览解码已到达的字段。保存和复制仍使用模型请求完成后校验的结果。 */
var DeepSeekPreview = (function () {
  const escapes = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", '"': '"', "\\": "\\", "/": "/" };

  function create() {
    const stack = [];
    let root, token, escaped, unicode, stopped;
    function push(array) {
      const value = array ? [] : Object.create(null);
      stack.push({ value, state: array ? "value" : "key" });
      return value;
    }
    function put(frame, value) {
      if (Array.isArray(frame.value)) frame.key = frame.value.length;
      frame.value[frame.key] = value;
      frame.state = "after";
    }
    function readString(c) {
      if (unicode !== undefined) {
        if (!/[0-9a-f]/i.test(c)) return stopped = true;
        unicode += c;
        if (unicode.length === 4) {
          token.value += String.fromCharCode(parseInt(unicode, 16));
          unicode = undefined;
        }
      } else if (escaped) {
        escaped = false;
        if (c === "u") unicode = "";
        else if (Object.hasOwn(escapes, c)) token.value += escapes[c];
        else stopped = true;
      } else if (c === "\\") {
        escaped = true;
      } else if (c === '"') {
        const { frame, value } = token;
        if (frame.state === "key") {
          frame.key = value;
          frame.state = "colon";
        } else {
          frame.value[frame.key] = value;
        }
        token = null;
      } else {
        token.value += c;
      }
    }

    return chunk => {
      for (const c of chunk) {
        if (stopped) break;
        // 忽略开头的 Markdown 围栏、换行和说明。
        if (!root) {
          if (c === "{") root = push(false);
          continue;
        }
        const frame = stack.at(-1);
        if (token?.string) {
          readString(c);
          continue;
        }
        if (token) {
          if (/[0-9a-z.+-]/i.test(c)) {
            token.value += c;
            continue;
          }
          try { put(frame, JSON.parse(token.value)); }
          catch { stopped = true; break; }
          token = null;
        }
        if (/\s/.test(c)) continue;
        const array = Array.isArray(frame.value);
        if (c === (array ? "]" : "}")) {
          stack.pop();
          stopped = !stack.length;
        } else if (frame.state === "after" && c === ",") {
          frame.state = array ? "value" : "key";
        } else if (frame.state === "colon" && c === ":") {
          frame.state = "value";
        } else if ((frame.state === "key" || frame.state === "value") && c === '"') {
          if (frame.state === "value") put(frame, "");
          token = { string: true, frame, value: "" };
        } else if (frame.state === "value" && (c === "{" || c === "[") && stack.length < 16) {
          put(frame, push(c === "["));
        } else if (frame.state === "value" && /[-0-9tfn]/.test(c)) {
          token = { value: c };
        } else {
          stopped = true;
        }
      }
      // 字符串尚未闭合时也显示正文，不显示 JSON 字段名、半个转义或半个 emoji。
      if (token?.string && token.frame.state === "after") {
        const { frame, value } = token;
        frame.value[frame.key] = value.replace(/[\uD800-\uDBFF]$/, "");
      }
      return root;
    };
  }

  return { create };
})();
