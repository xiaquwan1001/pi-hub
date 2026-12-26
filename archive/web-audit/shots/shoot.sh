#!/usr/bin/env bash
# 网页 UI 快照：无头 Firefox + 独立 profile（本机已有交互式 Firefox，必须 --no-remote）。
# 出图落在本目录：webui-messages.png（表格线/折叠指示器/工具卡）、webui-drawer.png（顶栏＋/分组＋/底部收起）。
set -uo pipefail
cd "$(dirname "$0")" || exit 1
node make-fixtures.mjs || exit 1
prof=$(mktemp -d)
rc=0
for pair in "fixture:webui-messages:1000,1000" "drawer:webui-drawer:1000,700"; do
  src=${pair%%:*}; rest=${pair#*:}; out=${rest%%:*}; size=${rest##*:}
  if ! timeout -k 5 120 firefox --headless --no-remote --profile "$prof" \
      --window-size="$size" --screenshot="$PWD/$out.png" "file:///tmp/webui-$src.html" >/dev/null 2>&1; then
    echo "[shots] FAIL $out"; rc=1
  else
    echo "[shots] OK $out.png"
  fi
done
rm -rf "$prof"
exit $rc
