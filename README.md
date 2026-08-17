# Zotero DeepSeek 助手

接入 [DeepSeek](https://platform.deepseek.com) 大模型的 **Zotero 9** 插件，让文献管理从"存"走向"读"与"写"：智能总结、论文问答、多篇对比、阅读笔记整理、划词翻译/请教。

## 功能一览

| 功能 | 入口 | 说明 |
| --- | --- | --- |
| 📄 文献智能总结 | 条目右键 → DeepSeek 助手 → 总结这篇文献 | 一句话概括、详细摘要、创新点、试验方法、主要结果、局限性与关键词，标签页展示 |
| 💬 论文全文问答 | 条目右键 → DeepSeek 助手 → 论文问答 | 基于整篇全文（128K 上下文直塞）多轮对话，带快捷问题；对话可保存为条目笔记 |
| 📊 多篇对比表 | 多选 2~15 篇 → 右键 → DeepSeek 助手 → 多篇对比 | 一键生成对比表（研究问题/方法/数据集/指标/结论/创新点）+ 整体综述，可复制 Markdown 或存为独立笔记 |
| 📝 阅读笔记整理 | 条目右键 → DeepSeek 助手 → 整理阅读笔记 | 收集该文献的子笔记与 PDF 标注（高亮/批注），重写为结构化笔记（背景/方法/结论/我的思考/疑问） |
| ✨ 提取创新点 | 条目右键 / 工具菜单 | 按重要性列出 3~5 条创新点并附解释 |
| 🧪 提取试验方法 | 条目右键 / 工具菜单 | 研究设计、数据集、实验步骤、基线对比与评估指标、可复现性 |
| 🌐 划词翻译 | PDF 阅读器选中文字 → 弹窗「DeepSeek 翻译」 | 浮动面板显示中文译文，可复制 |
| 📖 请教此文 | PDF 阅读器选中文字 → 弹窗「请教此文」 | 把选段发给论文问答窗口，结合全文解释该段（自动打开/聚焦问答窗口） |
| 💾 保存为笔记 | 各结果窗口 → 保存为笔记 | 分析结果/对话/对比表一键存为 Zotero 笔记（对比表为独立笔记） |

**核心特性**

- 总结与问答自动读取 PDF 全文：优先读 Zotero 索引缓存，其次自建缓存（同篇第二次秒开），未缓存时现场提取并**超时自动降级**（默认 20 秒，超时改用摘要，后台提取完成后写缓存）
- 生成过程实时显示接收进度；输入文本智能截断（总结取头尾精华，问答直塞 8 万字符）
- 所有请求本地直连 DeepSeek API，API Key 仅存本机 Zotero 配置
- 纯 JS 实现、零构建依赖；基于 Zotero 9 官方 MenuManager 菜单系统与阅读器事件

## 环境要求

- Zotero **9.x**
- [DeepSeek API Key](https://platform.deepseek.com/api_keys)（新用户通常有免费额度）

## 安装

### 方式 A：下载 .xpi 安装（推荐）

1. 从 [Releases](../../releases) 下载最新 `zotero-deepseek-*.xpi`
2. Zotero → 工具 → 插件 → 右上角齿轮 → **Install Plugin From File…** → 选择 `.xpi`
3. 重启 Zotero

### 方式 B：开发模式（源码目录直装，改代码即生效）

```bash
bash scripts/package.sh      # 打包 .xpi
bash scripts/install-dev.sh  # 写入 Zotero 配置目录 + 开启启动扫描
```

> ⚠️ Zotero 9 默认 `extensions.startupScanScopes=0`（启动时不扫描新放入的插件）、`extensions.autoDisableScopes=15`（扫描到的插件自动禁用）。`install-dev.sh` 会自动写入以下偏好恢复经典行为：
>
> ```
> user_pref("extensions.startupScanScopes", 15);
> user_pref("extensions.autoDisableScopes", 0);
> ```

## 配置

1. **工具 → DeepSeek 助手 → 设置…**
2. 粘贴 API Key，点「测试连接」确认
3. 按需调整模型、API 地址、温度、输出长度与回答语言，保存

## 模型说明

- 默认模型 **`deepseek-chat`**：官方 API 中该名称始终指向**最新版 DeepSeek-V3 系列对话模型**，无需升级插件即可用上最新模型
- `deepseek-reasoner`：DeepSeek-R1 推理模型（不支持 JSON 输出，总结/对比会退化为自由文本，且更慢）
- 未来新模型发布后，直接在设置里输入新模型名即可
- API 地址兼容任何 OpenAI 格式服务/中转（如 `https://api.deepseek.com`、`/v1` 前缀、自建代理）

## 常见问题

| 现象 | 处理 |
| --- | --- |
| 重启后「工具」菜单里没有 DeepSeek 助手 | 确认插件已在 工具 → 插件 中启用；直接放入 extensions 目录的 `.xpi` 需写入上文两个偏好或改用 UI 安装 |
| 提示「尚未配置 API Key」 | 工具 → DeepSeek 助手 → 设置，粘贴 Key 后点测试连接 |
| HTTP 401 / 403 | Key 无效或没有权限，重新生成 Key |
| HTTP 402 | 账户余额不足，前往 platform.deepseek.com 充值 |
| HTTP 429 | 请求过于频繁，稍后重试 |
| 网络错误 / 超时 | 检查网络/代理；或把 API 地址换成可用的中转地址 |
| 总结未读取到全文 | 部分扫描版 PDF 无文本层，只能基于摘要分析；可在 Zotero 中「重新索引」 |
| 划词弹窗没有按钮 | 确认在 PDF 阅读器（非笔记编辑器）中选中文字；插件需重启 Zotero 后生效 |

## 项目结构

```
zotero-deepseek/
├── manifest.json          # 插件清单（Zotero 9 规范）
├── bootstrap.js           # 插件入口（startup/shutdown/onMainWindowLoad）
├── prefs.js               # 默认偏好（Zotero 9 读取插件根目录的 prefs.js）
├── chrome.manifest        # chrome 资源包声明
├── update.json            # 自动更新清单
├── content/
│   ├── api.js             # DeepSeek API 客户端（OpenAI 兼容，进度回调/超时/错误分类）
│   ├── prompts.js         # 提示词模板（总结/创新点/方法/翻译/问答/对比/整理）
│   ├── extract.js         # 元数据、PDF 全文提取（三级缓存 + 超时降级）、笔记/标注收集
│   ├── reader-popup.js    # 阅读器划词弹窗（翻译 + 请教此文）
│   ├── core.js            # 主逻辑：菜单、分析调度、问答、窗口管理
│   └── windows/           # 结果窗口 / 设置窗口 / 问答窗口（XHTML + JS）
└── scripts/               # package.sh（打包）/ install-dev.sh（开发安装）
```

## 开发提示

- 插件运行在 Zotero 9 提供的 system 权限沙箱中：可用 `Zotero`、`Services`、`ChromeUtils`、`fetch`/`XMLHttpRequest`、`IOUtils`、`PathUtils`；**没有** `Components/Cu/Cc/Ci`（需 XPCOM 服务时用 `ChromeUtils.importESModule("resource://gre/modules/XPCOMUtils.sys.mjs")` + `defineLazyServiceGetter`）
- `startup()` 中**不要** `await Zotero.uiReadyPromise`（会死锁）；主窗口菜单用官方 `Zotero.MenuManager.registerMenu` API
- 实测坑位备忘（Zotero 9.0.6 / macOS）：
  - `onMainWindowLoad` 钩子对插件不触发，菜单文字不要依赖插件 ftl 注入（用 `onShowing` 里 `menuElem.setAttribute("label", …)`）
  - 插件（file:// 源）`registerChrome` 必须用**绝对路径**，且要等 `Zotero.uiReadyPromise` 后注册（早期注册会被启动流程覆盖）
  - `openWindow` 第 5 参数不接受 JS 字符串，用窗口名 + 全局 Map 传参
- 查看日志：工具 → 开发者 → Error Console（`Zotero.debug` 输出需开启 Debug Output Logging）

## 发布流程

```bash
bash scripts/package.sh                          # 生成 zotero-deepseek-<version>.xpi
# 修改 manifest.json 的 update_url 与 update.json 的 update_link 为实际地址
git tag v<version> && git push origin v<version>
gh release create v<version> zotero-deepseek-<version>.xpi --title "v<version>" --notes "更新说明"
```

## 许可证

MIT
