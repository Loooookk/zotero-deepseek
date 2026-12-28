# Windows 可选后台订阅

在电脑联网、Windows 用户保持登录时，每小时保存公开的 RSS、Atom 和 arXiv 分类 RSS。退出 Zotero 后也能继续抓取。项目匹配、数据库检索、AI 分析和加入项目仍由 Zotero 插件处理。电脑关机时不会执行。

## 使用

1. 先安装插件，进入项目的追踪设置，启用定时追踪和 Windows 后台订阅，添加 arXiv 分类或公开 RSS，保存。
2. 将 `WatchFeeds.ps1` 放在固定的本地文件夹。打开该文件夹的 PowerShell 窗口，运行下列命令，先单次检查。自定义 Zotero 数据目录的用户请给每条命令加上 `-DataDir "D:\Zotero"`，将路径换成实际目录，即包含 `zotero.sqlite` 的文件夹。默认目录为 `%USERPROFILE%\Zotero`。

```powershell
powershell.exe -NoProfile -File .\WatchFeeds.ps1 -Mode Run
```

3. 确认可用后，按需安装当前用户的计划任务。约一分钟后首次执行，此后每小时执行。

```powershell
powershell.exe -NoProfile -File .\WatchFeeds.ps1 -Mode Install
```

4. 重新打开 Zotero 并运行项目检查，插件会读取对应文库的快照。相同来源、相同内容的待处理快照只保留一份。

## 停止

取消项目的后台订阅并保存，即可停止该项目的后续抓取。如需彻底停用，先运行以下命令，再移动或删除脚本。移除任务不会删除题录、配置或未处理的快照。

```powershell
powershell.exe -NoProfile -File .\WatchFeeds.ps1 -Mode Uninstall
```

## 限制和排查

- 若输出 `No opted-in feeds` 或 `Checked 0 public feeds`，请检查数据目录和项目的勾选项。若系统策略阻止脚本或任务运行，仍可单独使用插件内的定时检查。无需修改系统执行策略。
- 脚本仅读取数据目录下 `zotero-deepseek\feeds-<文库编号>.json`，将快照写入 `inbox-<文库编号>`，不读取文献库、研究进展和 API 密钥。每个来源只应填写公开 HTTPS 订阅链接，不应包含访问令牌、账户信息或私有代理地址。
- 仅接受 UTF-8、解压后不超过 12 MiB、无 DTD 的公开 RSS/Atom 文档。脚本拒绝明文跳转和非公网目标。网络失败会保存错误快照，下一次执行会重试。RSS 是滚动列表，无法据此保证补回已经移除的文章。
