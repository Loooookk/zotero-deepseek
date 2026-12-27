/*
 * DeepSeek 提示词模板
 * 默认以简体中文输出；answerLang 为 "en" 时改为英文。
 */

var DeepSeekPrompts = (function () {
  function langInstr(lang) {
    return lang === "en" ? "Please answer in English." : "请使用简体中文回答。";
  }

  function metaBlock(meta) {
    const lines = [];
    lines.push("标题: " + (meta.title || "（无）"));
    lines.push("作者: " + (meta.creators || "（无）"));
    lines.push("期刊/会议: " + (meta.publicationTitle || "（无）"));
    lines.push("年份: " + (meta.date || "（无）"));
    lines.push("DOI: " + (meta.doi || "（无）"));
    lines.push("链接: " + (meta.url || "（无）"));
    lines.push("类型: " + (meta.itemType || ""));
    if (meta.tags) {
      lines.push("标签: " + meta.tags);
    }
    lines.push("原文摘要: " + (meta.abstract || "（无）"));
    return lines.join("\n");
  }

  function fulltextBlock(fulltext) {
    if (!fulltext) {
      return "（未获取到论文全文，请仅依据元数据与摘要进行分析。）";
    }
    return fulltext;
  }

  return {
    langInstr,

    /* ---------------- 综合总结（JSON 输出） ---------------- */
    summarizeSystem(lang) {
      return (
        "你是一名资深学术文献分析助手，擅长快速阅读并提炼论文的核心贡献。" +
        langInstr(lang) +
        " 你必须严格按用户要求的 JSON 格式输出，除 JSON 对象外不要输出任何其他内容。"
      );
    },

    summarizeUser(meta, fulltext, lang) {
      return [
        "请阅读下面的论文并输出一个 JSON 对象（不要使用 Markdown 代码块包裹，直接输出 JSON），字段如下：",
        "{",
        '  "oneSentence": "用一句话概括论文核心工作",',
        '  "summary": "详细摘要（250~400 字），覆盖研究背景与问题、方法、主要结果与结论",',
        '  "innovations": ["创新点/贡献 1（一句话）", "创新点 2", "…共 3~5 条"],',
        '  "methods": "试验/研究方法说明（150~300 字）：包括数据集、实验设计、基线对比、评估指标等",',
        '  "results": "主要实验结果与结论（100~200 字）",',
        '  "limitations": "论文局限性与未来工作（论文未提及则填空字符串）",',
        '  "keywords": ["关键词 1", "关键词 2", "…"]',
        "}",
        "",
        "要求：内容必须严格基于提供的论文信息，不要编造；字段缺失时用空字符串或空数组占位。",
        "",
        "【论文元数据】",
        metaBlock(meta),
        "",
        "【论文正文节选】",
        fulltextBlock(fulltext),
      ].join("\n");
    },

    /* ---------------- 创新点提取 ---------------- */
    innovationsSystem(lang) {
      return "你是一名学术论文审稿人，擅长提炼论文的创新点与学术贡献。" + langInstr(lang);
    },

    innovationsUser(meta, fulltext, lang) {
      return [
        "请提取这篇论文的创新点 / 学术贡献，按重要性排序输出 3~5 条（不要超过 5 条），使用 Markdown 格式：",
        "每条先给出一句话概括（加粗），再用 1~2 句话解释其含义与意义，例如：",
        "",
        "1. **提出了 XXX 方法**：相比已有方法，它在……上……",
        "2. **……**",
        "",
        "最后另起一段，用 1~2 句话总结“该工作与已有研究的主要区别”。",
        "全部内容必须基于论文，不要编造。",
        "",
        "【论文元数据】",
        metaBlock(meta),
        "",
        "【论文正文节选】",
        fulltextBlock(fulltext),
      ].join("\n");
    },

    /* ---------------- 试验方法提取 ---------------- */
    methodsSystem(lang) {
      return "你是一名学术论文分析助手，擅长梳理论文的实验设计与研究方法。" + langInstr(lang);
    },

    methodsUser(meta, fulltext, lang) {
      return [
        "请梳理这篇论文的试验/研究方法，使用 Markdown 分小节输出：",
        "## 研究设计：总体思路与框架；",
        "## 数据集/材料：使用的数据集、样本规模、来源；",
        "## 实验步骤：关键流程与设置；",
        "## 基线对比与评估指标：对比了哪些方法、用了哪些指标；",
        "## 可复现性：代码/数据是否公开（如论文提及）。",
        "每个小节 2~5 句，全部基于论文内容，不要编造。",
        "",
        "【论文元数据】",
        metaBlock(meta),
        "",
        "【论文正文节选】",
        fulltextBlock(fulltext),
      ].join("\n");
    },

    /* ---------------- 划词翻译 ---------------- */
    translateSystem() {
      return (
        "你是一名专业的学术翻译。请把用户提供的文本翻译成简体中文。要求：" +
        "准确传达原意；保留学术术语的规范性，关键术语首次出现时可在括号内附英文原文；" +
        "行文通顺、符合中文表达习惯。只输出译文本身，不要任何解释或多余文字。"
      );
    },

    translateUser(text) {
      return "请翻译以下文本：\n\n" + text;
    },

    /* ---------------- 阅读笔记整理 ---------------- */
    organizeSystem(lang) {
      if (lang === "en") {
        return (
          "You are an academic note organizer. Reorganize the user's scattered reading " +
          "materials into a clean, structured Markdown note. Stay faithful to the source " +
          "materials; never add facts that are not present."
        );
      }
      return (
        "你是一名学术笔记整理助手。请把用户提供的零散阅读材料整理成结构化的 Markdown 笔记。" +
        "要求：忠实于原始材料，不要添加材料中没有的内容；合并重复观点；语言简洁。"
      );
    },

    organizeUser(meta, notesText, annotationsText, lang) {
      const lines = [
        "请把以下零散阅读材料整理成一篇结构化笔记，使用 Markdown 输出，包含以下小节：",
        "## 研究背景与问题",
        "## 方法与实验",
        "## 主要结论",
        "## 我的思考（归纳整理批注中的观点，合并重复、按主题分组）",
        "## 疑问与待查（若有疑问列出；没有则写「无」）",
        "",
        "要求：每个小节 2~6 句；若某小节没有对应材料，简要写「无相关笔记」；不要编造。",
        "",
        "【论文元数据】",
        metaBlock(meta),
        "",
        "【子笔记（零散笔记）】",
        notesText || "（无）",
        "",
        "【PDF 标注（摘录与批注）】",
        annotationsText || "（无）",
      ];
      return lines.join("\n");
    },

    /* ---------------- 多篇对比表 ---------------- */
    compareSystem(lang) {
      if (lang === "en") {
        return (
          "You are an academic literature analyst skilled at comparing groups of papers. " +
          "Output strictly the JSON object requested by the user, nothing else."
        );
      }
      return (
        "你是一名学术文献分析助手，擅长横向比较一组论文。" +
        "必须严格按用户要求的 JSON 格式输出，除 JSON 对象外不要输出任何其他内容。"
      );
    },

    compareUser(entries, lang) {
      const list = entries
        .map((e, i) => {
          const m = e.meta || {};
          return [
            "[" + (i + 1) + "] 标题: " + (m.title || "（无）"),
            "作者: " + (m.creators || "（无）"),
            "年份: " + (m.date || "（无）"),
            "期刊/会议: " + (m.publicationTitle || "（无）"),
            "摘要: " + (m.abstract || "（无摘要）").slice(0, 800),
          ].join("\n");
        })
        .join("\n\n");

      return [
        "请对比以下 " + entries.length + " 篇论文，输出一个 JSON 对象（不要使用 Markdown 代码块包裹），字段如下：",
        "{",
        '  "overview": "整体总结（150~300 字）：研究主题、共同点、主要分歧、趋势与空白",',
        '  "rows": [',
        "    {",
        '      "ref": "论文编号（如 1、2）",',
        '      "title": "论文简称（10 字以内）",',
        '      "question": "研究问题（一句话）",',
        '      "method": "研究方法（一句话）",',
        '      "dataset": "数据集/实验对象（一句话，论文未提及则填「未提及」）",',
        '      "metrics": "评估指标（一句话，论文未提及则填「未提及」）",',
        '      "findings": "主要结论（一句话）",',
        '      "innovations": "创新点（一句话）"',
        "    }",
        "  ]",
        "}",
        "",
        "要求：内容严格基于提供的论文信息，不要编造；每格尽量控制在 30 字以内；rows 数组顺序与论文编号一致。",
        "",
        "【论文列表】",
        list,
      ].join("\n");
    },

    /* ---------------- 论文全文问答 ---------------- */
    qaSystem(lang) {
      if (lang === "en") {
        return (
          "You are a research-paper reading assistant. Answer questions strictly " +
          "based on the provided paper content. Be accurate, concise and well-structured; " +
          "cite the paper's wording when relevant. If the paper does not contain the " +
          "information, clearly say so instead of making things up."
        );
      }
      return (
        "你是一名学术论文阅读助手。请严格基于用户提供的论文内容回答问题。要求：" +
        "回答准确、简洁、结构清晰，可适当分点；涉及论文具体内容时尽量引用原文表述；" +
        "若论文中没有相关信息，请明确说明「论文中未提及」，不要编造。"
      );
    },

    qaPaperBlock(meta, fulltext) {
      const lines = ["【论文元数据】", metaBlock(meta)];
      if (fulltext) {
        lines.push("", "【可用论文段落，长文可能节选】", fulltext);
      } else {
        lines.push(
          "",
          "【提示】未获取到论文全文（可能没有 PDF 附件或 PDF 无文本层），请仅依据上述元数据与摘要回答，并提醒用户这一限制。"
        );
      }
      return lines.join("\n");
    },
  };
})();
