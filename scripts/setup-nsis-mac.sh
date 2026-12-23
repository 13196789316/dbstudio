#!/bin/sh
# 修复 macOS 上 electron-builder 的 NSIS 打包崩溃（ERR_ELECTRON_BUILDER_CANNOT_EXECUTE）。
#
# 症状：makensis 处理脚本时 SIGABRT（Exit code: null）。
# 根因：makensis（3.0.4 x86/Rosetta 或 3.13 ARM）对超长 !include 路径
#       （>256 字符，pnpm 的 node_modules/.pnpm/... 深层嵌套所致）会栈溢出。
# 方案：把 app-builder-lib 的 nsis 模板镜像到短路径，并改写脚本引用。
set -e

echo "[setup-nsis] 检查 makensis ..."
if ! command -v makensis >/dev/null 2>&1; then
  echo "[setup-nsis] 安装 Homebrew nsis（原生 ARM）..."
  brew install nsis
fi

# electron-builder 缓存里的 makensis 包一层 wrapper
NSIS_CACHE="${XDG_CACHE_HOME:-$HOME/Library/Caches}/electron-builder/nsis"
NSIS_MAC=$(ls -d "$NSIS_CACHE"/nsis-*/mac 2>/dev/null | head -1)
if [ -z "$NSIS_MAC" ]; then
  echo "[setup-nsis] 缓存里还没有 NSIS，先跑一次打包让它下载："
  echo "             pnpm --filter @dbstudio/desktop build:win"
  exit 0
fi

if [ ! -f "$NSIS_MAC/makensis.x86.bak" ] && file "$NSIS_MAC/makensis" | grep -q "Mach-O"; then
  cp "$NSIS_MAC/makensis" "$NSIS_MAC/makensis.x86.bak"
  echo "[setup-nsis] 已备份原 makensis → makensis.x86.bak"
fi

cat > "$NSIS_MAC/makensis" << 'WRAPPER'
#!/bin/sh
# makensis 对超长路径（!include 等 >256 字符）会栈溢出 SIGABRT。
# 把 app-builder-lib 的 nsis 模板镜像到短路径并改写脚本引用后编译。
TPL=/tmp/nsis-tpl
SRC_FILE=/tmp/nsis-tpl-src
if [ ! -f "$SRC_FILE" ]; then
  find "$HOME/XiaomiMiMoProjects" -type d -path "*app-builder-lib*/templates/nsis" -not -path "*templates/nsis/src*" 2>/dev/null | head -1 > "$SRC_FILE"
fi
SRC=$(cat "$SRC_FILE")
if [ -n "$SRC" ] && [ -d "$SRC" ]; then
  [ -d "$TPL/include" ] || cp -R "$SRC" "$TPL"
  ESC=$(printf '%s' "$SRC" | sed 's/[\/&]/\\&/g')
  sed "s|$ESC|$TPL|g" > /tmp/nsis-fixed.nsi
else
  cat > /tmp/nsis-fixed.nsi
fi
/opt/homebrew/bin/makensis "$@" < /tmp/nsis-fixed.nsi
WRAPPER
chmod +x "$NSIS_MAC/makensis"
echo "[setup-nsis] wrapper 就位：$NSIS_MAC/makensis"
