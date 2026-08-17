#!/usr/bin/env bash
# 把当前插件安装进 Zotero 9（重启 Zotero 后生效）
#
# 关键点（在 Zotero 9.0.x 上实测）：
#   1. Zotero 9 默认 extensions.startupScanScopes=0 —— 启动时根本不扫描
#      extensions 目录里新放入的插件；
#   2. 即使扫描到，extensions.autoDisableScopes=15 也会把“放入的”插件自动禁用。
#   本脚本会把这两个偏好写进 user.js（恢复经典行为），并把打包好的 .xpi
#   复制到 extensions 目录，重启后插件即自动安装并启用。
#
# 用法: bash scripts/install-dev.sh
set -e

PLUGIN_ID="zotero-deepseek@example.com"
PLUGIN_DIR="$(cd "$(dirname "$0")/.." && pwd)"
XPI="$(ls -1 "$PLUGIN_DIR"/zotero-deepseek-*.xpi 2>/dev/null | sort -V | tail -1)"

if [ ! -f "$XPI" ]; then
  echo "❌ 未找到 $XPI，请先运行: bash scripts/package.sh"
  exit 1
fi

# 定位 Zotero 配置根目录（macOS / Linux / Windows）
BASE=""
if [ -d "$HOME/Library/Application Support/Zotero" ]; then
  BASE="$HOME/Library/Application Support/Zotero"
elif [ -d "$HOME/.zotero/zotero" ]; then
  BASE="$HOME/.zotero/zotero"
elif [ -d "$HOME/.mozilla/zotero" ]; then
  BASE="$HOME/.mozilla/zotero"
elif [ -d "$HOME/AppData/Roaming/Zotero/Zotero" ]; then
  BASE="$HOME/AppData/Roaming/Zotero/Zotero"
fi

if [ -z "$BASE" ]; then
  echo "❌ 未找到 Zotero 配置目录。请打开 Zotero → 工具 → 插件 → 齿轮 →"
  echo "   Install Plugin From File…，选择 $XPI 手动安装。"
  exit 1
fi

# 从 profiles.ini 找默认 profile（Path 可能是相对路径，需要拼上 BASE）
PROFILE=""
INI="$BASE/profiles.ini"
if [ -f "$INI" ]; then
  CURRENT_PATH=""
  while IFS= read -r line; do
    case "$line" in
      \[Profile*\]*) CURRENT_PATH="" ;;
      Path=*) CURRENT_PATH="${line#Path=}" ;;
      Default=1*) PROFILE="$CURRENT_PATH"; break ;;
    esac
  done < "$INI"
  if [ -z "$PROFILE" ]; then
    # 没有标记 Default 时取第一个
    PROFILE=$(awk -F= '/^Path=/{print $2; exit}' "$INI")
  fi
  if [ -n "$PROFILE" ]; then
    case "$PROFILE" in
      /*) ;;
      *) PROFILE="$BASE/$PROFILE" ;;
    esac
  fi
fi

# 兜底：直接取 Profiles 目录下的第一个 profile
if [ -z "$PROFILE" ] || [ ! -d "$PROFILE" ]; then
  PROFILE=$(ls -1d "$BASE/Profiles"/*/ 2>/dev/null | head -1 || true)
fi

if [ -z "$PROFILE" ] || [ ! -d "$PROFILE" ]; then
  echo "❌ 未找到 Zotero profile 目录（$BASE）"
  echo "   请先打开一次 Zotero 再运行本脚本。"
  exit 1
fi

# 1. 写入 user.js：启动时扫描 extensions 目录 + 不自动禁用放入的插件
USER_JS="$PROFILE/user.js"
TMP=$(mktemp)
{
  grep -vE 'extensions\.(startupScanScopes|autoDisableScopes)' "$USER_JS" 2>/dev/null || true
  cat <<'EOF'
// zotero-deepseek install-dev.sh 写入：
// Zotero 9 默认不扫描 extensions 目录、且会把放入的插件自动禁用，
// 下面两项恢复经典行为（启动扫描并直接启用）。
user_pref("extensions.startupScanScopes", 15);
user_pref("extensions.autoDisableScopes", 0);
EOF
} > "$TMP"
mv "$TMP" "$USER_JS"

# 2. 复制 xpi 到 extensions 目录（删除旧指针文件，避免重复）
EXT_DIR="$PROFILE/extensions"
mkdir -p "$EXT_DIR"
rm -f "$EXT_DIR/$PLUGIN_ID"
cp "$XPI" "$EXT_DIR/$PLUGIN_ID.xpi"

echo "✅ 已安装到:"
echo "   $EXT_DIR/$PLUGIN_ID.xpi"
echo "   并写入启动扫描偏好: $USER_JS"
echo ""
echo "请完全退出并重新打开 Zotero，然后在 工具 → DeepSeek 助手 → 设置 里配置 API Key。"
