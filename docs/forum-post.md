# Zotero 论坛推广帖（发帖时使用）

> 发帖地址：https://forums.zotero.org/post/discussion
> 分类：若有 Plugins/Add-ons 分类则选它，否则选 General
> 语言：英文（论坛为英文社区），中文说明附在文末

---

## 标题

Zotero DeepSeek 助手 — AI summarization, full-text Q&A, paper comparison for Zotero 9

## 正文

Hi everyone,

I'd like to share a plugin I built: **Zotero DeepSeek 助手 (Zotero DeepSeek Assistant)** — an AI assistant for Zotero 9 powered by the [DeepSeek API](https://platform.deepseek.com).

**Features**

- 📄 **Paper summarization** — one-sentence overview, detailed summary, innovations, experimental methods, main results, limitations and keywords, in a tabbed result window
- 💬 **Full-text paper Q&A** — multi-turn chat against the entire PDF (leverages DeepSeek's 128K context, no vector DB needed); conversations can be saved as item notes
- 📊 **Multi-paper comparison** — select 2–15 papers and get a comparison table (research question / method / dataset / metrics / findings / innovations) plus an overall synthesis; copy as Markdown or save as a standalone note
- 📝 **Reading-note organizer** — collects your child notes and PDF annotations (highlights + comments) and rewrites them into a structured note (background / methods / conclusions / my thoughts / open questions)
- 🌐 **Selection translation** — translate selected text in the PDF reader with a floating panel
- 📖 **"Ask the paper"** — send a selected passage to the Q&A window and have it explained in the context of the full paper

**Details**

- Full text is read via Zotero's index cache, a plugin cache (instant on re-runs), or on-demand PDF extraction with a timeout fallback to abstract-only analysis
- Real-time generation progress; smart input truncation to keep requests fast
- All requests go directly to the DeepSeek API from your machine — the API key is stored only in your local Zotero preferences
- Default model is `deepseek-chat`, which always points to the latest DeepSeek-V3 model; any OpenAI-compatible endpoint can be used

**Requirements**

- Zotero 9
- A DeepSeek API key (new accounts usually get free credits)

**Download & source**

- Release (.xpi): https://github.com/Loooookk/zotero-deepseek/releases
- Source: https://github.com/Loooookk/zotero-deepseek
- Install: Zotero → Tools → Plugins → gear icon → Install Plugin From File…

Feedback and feature requests are very welcome!

---

## 中文说明（可选，附在英文正文后）

中文简介：本插件面向中文用户，接入 DeepSeek 大模型，支持文献智能总结、论文全文问答、多篇对比表、阅读笔记自动整理、PDF 划词翻译与「请教此文」。所有请求本地直连 DeepSeek API，Key 仅存本机。要求 Zotero 9 + DeepSeek API Key。
