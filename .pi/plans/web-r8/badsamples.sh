#!/usr/bin/env bash
# R8-W1 坏样本自证：逐条把修复改回原样（或摘掉），证明对应断言会红，然后还原。
# 用法：bash .pi/plans/web-r8/badsamples.sh
# 纪律：每个样本改前 cp 备份、trap 无条件还原；不 git add / git commit。
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.." || exit 1
ROOT=$PWD
TMP=$(mktemp -d)
restore() { cp "$TMP/app.js" web/app.js; cp "$TMP/model.js" web/model.js; cp "$TMP/index.html" web/index.html; }
trap 'restore; rm -rf "$TMP"' EXIT
cp web/app.js web/model.js web/index.html "$TMP"/

run() { # $1=lane $2=file $3=label
  local out
  out=$(timeout -k 5 120 node "$2" 2>&1)
  echo "--- $3"
  echo "$out" | grep -E '^FAIL' | head -5
  echo "$out" | tail -1
}

echo "== baseline（未改之前必须全绿）"
run base test/web-ui.mjs "web-ui"
run base test/web-model.mjs "web-model"

echo
echo "== 坏样本 F1：去掉「左窄栏从按钮右侧长出」分支（menuPlacement 退回一律右对齐+下方）"
python3 - web/model.js <<'PY'
import sys
p=sys.argv[1]; s=open(p).read()
old='  if (alignRight < EDGE && vw - ar >= mw + gap + EDGE) {'
assert s.count(old)==1
open(p,'w').write(s.replace(old,'  if (false) {'))
PY
run f1 test/web-model.mjs "F1 web-model"
restore

echo
echo "== 坏样本 F2：收起按钮换回「✕」"
python3 - web/index.html <<'PY'
import sys
p=sys.argv[1]; s=open(p).read()
old='aria-label="收起侧栏" title="收起侧栏">‹<'
assert s.count(old)==1
open(p,'w').write(s.replace(old,'aria-label="收起侧栏" title="收起侧栏">✕<'))
PY
run f2 test/web-ui.mjs "F2 web-ui"
restore

echo
echo "== 坏样本 F3：分组折叠不再写 localStorage（刷新就丢）"
python3 - web/app.js <<'PY'
import sys
p=sys.argv[1]; s=open(p).read()
old='      store(STORE_KEYS.collapsedGroups, JSON.stringify(state.collapsedGroups));\n'
assert s.count(old)==1
open(p,'w').write(s.replace(old,''))
PY
run f3 test/web-ui.mjs "F3 web-ui"
restore

echo
echo "== 坏样本 F4：去掉「默认」占位（拿不到 model 就停在「模型…」）"
python3 - web/app.js <<'PY'
import sys
p=sys.argv[1]; s=open(p).read()
old='  setModelPlaceholder($("model-select"), "默认");\n'
assert s.count(old)==2, s.count(old)
open(p,'w').write(s.replace(old,''))
PY
run f4 test/web-ui.mjs "F4 web-ui"
restore

echo
echo "== 还原后复验"
run final test/web-ui.mjs "web-ui"
run final test/web-model.mjs "web-model"
