#!/bin/zsh
set -euo pipefail

PACKAGE_ROOT="${0:A:h}"
TARGET_ROOT="${FIGMA_HANDOFF_TARGET:-$HOME/Desktop/FigmaCodexHandoff}"
NODE_ROOT="$PACKAGE_ROOT/runtime/node-v24.18.1-darwin-arm64"

if [[ "$(uname -m)" != "arm64" ]]; then
  echo "此离线包只支持 Apple Silicon Mac。"
  exit 1
fi

mkdir -p "$TARGET_ROOT"
ditto "$PACKAGE_ROOT/project" "$TARGET_ROOT"
if [[ ! -f "$TARGET_ROOT/storage/handoff.sqlite" ]]; then
  ditto "$PACKAGE_ROOT/storage" "$TARGET_ROOT/storage"
else
  echo "检测到现有数据库，保留当前 storage，不用交付包覆盖。"
fi
mkdir -p "$TARGET_ROOT/runtime"
ditto "$NODE_ROOT" "$TARGET_ROOT/runtime/node-v24.18.1-darwin-arm64"
ditto "$PACKAGE_ROOT/runtime/caddy-v2.11.4-darwin-arm64" "$TARGET_ROOT/runtime/caddy-v2.11.4-darwin-arm64"

export PATH="$TARGET_ROOT/runtime/node-v24.18.1-darwin-arm64/bin:$PATH"
cd "$TARGET_ROOT"
NPM_CLI="$TARGET_ROOT/runtime/node-v24.18.1-darwin-arm64/lib/node_modules/npm/bin/npm-cli.js"
"$TARGET_ROOT/runtime/node-v24.18.1-darwin-arm64/bin/node" "$NPM_CLI" ci \
  --offline --cache "$PACKAGE_ROOT/offline/npm-cache" --no-audit --no-fund

echo "项目和离线依赖已经安装到：$TARGET_ROOT"
echo "下一步请运行 npm run setup，录入这台 Mac 的 Figma PAT、静态局域网地址和允许网段。"
echo "完成后运行 npm run build && npm run lan:configure && npm run launchd:install。"
