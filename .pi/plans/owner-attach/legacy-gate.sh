#!/usr/bin/env bash
# gate: owner-attach（hub attach 模式）。0=PASS 1=FAIL 77=SKIP。
# 用法：bash .pi/plans/owner-attach/gate.sh [--lane impl|attach|verify|all] [--selftest] [--fast]
set -uo pipefail
SELF_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
HUB=$(cd "$SELF_DIR/../../.." && pwd)
VERIFY="$SELF_DIR/DEVICE-VERIFY.md"; SHOTS=${SHOTS:-/tmp/pi-hub-owner-attach}
LANE=all; MODE=run; FAST=0
while [ $# -gt 0 ]; do
  case "$1" in
    --lane) LANE=${2:-}; shift 2 ;;
    --selftest) MODE=selftest; shift ;;
    --fast) FAST=1; shift ;;
    -h|--help) sed -n '2,4p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "[gate] FAIL unknown arg $1"; exit 1 ;;
  esac
done
FAILS=0; SKIPS=0
pass() { echo "[gate] PASS $*"; }
fail() { echo "[gate] FAIL $*"; FAILS=$((FAILS+1)); }
skip() { echo "[gate] SKIP $*"; SKIPS=$((SKIPS+1)); }
want() { [ "$LANE" = all ] || [ "$LANE" = "$1" ]; }
has_all() { local f=$1; shift; [ -f "$f" ] || { echo FILE; return; }; local n; for n in "$@"; do grep -qF -- "$n" "$f" || { echo "$n"; return; }; done; echo ""; }

if [ "$MODE" = selftest ]; then
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  printf 'readOwner sendMailboxMessage mode === "attached"\n' > "$tmp/good"
  printf 'x\n' > "$tmp/bad"
  [ -n "$(has_all "$tmp/bad" readOwner)" ] && pass "selftest 缺锚点判红" || fail "selftest 缺锚点未判红"
  [ -z "$(has_all "$tmp/good" readOwner sendMailboxMessage)" ] && pass "selftest 锚点齐不误红" || fail "selftest 锚点齐误红"
  [ -n "$(has_all "$tmp/good" nothere)" ] && pass "selftest 错锚点判红" || fail "selftest 错锚点未判红"
  echo "[gate] selftest 完成 FAILS=$FAILS"
  [ "$FAILS" -eq 0 ] && exit 0; exit 1
fi

if want impl; then
  miss=$(has_all "$HUB/src/session-owner.mjs" 'readOwner' 'sendMailboxMessage' '45')
  [ -z "$miss" ] && pass "I1 session-owner 协议锚点" || fail "I1 session-owner 缺 $miss"
  miss=$(has_all "$HUB/src/attached-session.mjs" 'mode = "attached"' 'attached_read_only' 'assistant_message')
  [ -z "$miss" ] && pass "I2 attached-session 投影锚点" || fail "I2 attached-session 缺 $miss"
  if grep -q 'mode === "attached"\|mode:"attached"' "$HUB/src/server.mjs"; then pass "I3 server 返回 attached"; else fail "I3 server 未处理 attached"; fi
  if grep -q 'readOwner(' "$HUB/src/session-lock.mjs"; then pass "I4 锁先查 owner 指针"; else fail "I4 锁未收敛到 owner 指针"; fi
  if node -e 'const p=require("./package.json");const d=p.dependencies||{};process.exit(Object.keys(d).length?1:0)' >/dev/null 2>&1; then pass "I5 零新依赖"; else fail "I5 package.json 出现 dependencies"; fi
fi

if want attach; then
  for t in owner-attach lock-per-turn smoke; do
    if [ ! -f "$HUB/test/$t.mjs" ]; then fail "T $t.mjs 缺"; continue; fi
    if timeout -k 10 600 node "$HUB/test/$t.mjs" >/tmp/gate-owner-$t.log 2>&1; then
      pass "T $t.mjs log=/tmp/gate-owner-$t.log"
    else
      fail "T $t.mjs exit=$? log=/tmp/gate-owner-$t.log"
    fi
  done
  if timeout -k 5 300 node "$HUB/test/check-syntax.mjs" >/tmp/gate-owner-syntax.log 2>&1; then pass "T syntax"; else fail "T syntax log=/tmp/gate-owner-syntax.log"; fi
  # README 边界必须写清楚
  if grep -q 'attach' "$HUB/README.md" && grep -q '202' "$HUB/README.md"; then pass "T README attach 边界"; else fail "T README 缺 attach 说明"; fi
fi

if want verify; then
  miss=$(has_all "$VERIFY" 'attach' 'presence' 'mailbox' '202')
  if [ -z "$miss" ]; then pass "V1 验收报告锚点"; else fail "V1 验收报告缺 $miss"; fi
  n=$(find "$SHOTS" -maxdepth 1 -type f 2>/dev/null | wc -l | tr -d ' ')
  [ "${n:-0}" -ge 3 ] && pass "V2 证据 $n 个" || fail "V2 证据不足 $n/3（$SHOTS）"
fi

echo "[gate] lane=$LANE FAILS=$FAILS SKIPS=$SKIPS"
[ "$FAILS" -eq 0 ] && exit 0; exit 1
