#!/usr/bin/env bash
# 打包为可安装的 .xpi 文件（Zotero 9）
# 用法: bash scripts/package.sh
set -e
cd "$(dirname "$0")/.."

VERSION=$(grep -o '"version": *"[^"]*"' manifest.json | head -1 | sed 's/.*"\([^"]*\)"/\1/')
OUT="zotero-deepseek-${VERSION}.xpi"

rm -f "$OUT"
zip -r -X "$OUT" \
  manifest.json \
  bootstrap.js \
  prefs.js \
  chrome.manifest \
  update.json \
  content \
  locale \
  -x "*.DS_Store" -x "*.xpi"

echo "✅ 已生成 $OUT"
echo "安装方式：Zotero → 工具 → 插件 → 右上角齿轮 → Install Plugin From File…"
