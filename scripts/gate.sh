#!/usr/bin/env bash
# 单入口门（r13-tidy C2）：一个命令跑完本仓所有可机检的判据，退出码 0/1/77。
#
# 为什么需要：CHANGELOG 引用的 `decouple-r1/gate.sh`、`protocol-r2/gate.sh` 只活在 suite 根的
# `.pi/plans/` 里 —— 产品仓（npm 包 / CI / 新同学 clone）里没有副本，等于不可复跑。这里把五步
# 判定收成仓内单入口，别人只需记 `bash scripts/gate.sh --fast`。
#
# 顺序（--fast，默认）：
#   test/check-syntax.mjs → scripts/check-protocol.mjs --root <suite> → scripts/check-decouple.mjs
#   → scripts/build-web.mjs --check → test/protocol.mjs → test/web-compose.mjs
#   → protocol/diff.test.mjs → scripts/check-protocol-diff.mjs（vs 上一发布 tag；无 tag ⇒ 77）
# --all：以上 + check-decouple --selftest + test/web-routes.mjs + test/web-surface.mjs +
#   test/web-build.mjs + test/web-auth.mjs + test/web-render.mjs（无头 Firefox 真渲染）+
#   test/web-drafts.mjs（输入缓冲区按会话隔离，含 --selftest 阴性控制）+ 冒烟
#   （`slots run pi-hub:r13-smoke --mb 1500 -- …`）。
# --selftest：只跑两个门自己的坏样本自证（check-protocol --selftest / check-decouple --selftest）。
#
# 退出码：0=全部 PASS / 1=有 FAIL / 77=只有 SKIP（环境前提缺失：缺 android 源码、缺 slots、
#   未 `npm i`（`pi-mailbox` / `pi-session-integrity` 任一解析不到）等）。SKIP 永远不是 PASS —— 规则 30。
# suite 根：默认取本仓的父目录（`pi-hub/` 与 `pi-hub-android/` 并排）。可用 PI_HUB_SUITE_ROOT 覆盖
#   （例如门禁在只解包了本仓的目录里跑时，指向真正的 suite）。
set -uo pipefail

HUB="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="${PI_HUB_SUITE_ROOT:-$(cd "$HUB/.." && pwd)}"
ANDROID_API="$ROOT/pi-hub-android/app/src/main/java/dev/pi/hub/Api.kt"
cd "$HUB" || exit 1

MODE="fast"
case "${1:-}" in
  "") MODE="fast" ;;
  --fast) MODE="fast" ;;
  --all) MODE="all" ;;
  --selftest) MODE="selftest" ;;
  -h|--help)
    sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
  *)
    echo "用法：bash scripts/gate.sh [--fast|--all|--selftest]" >&2
    exit 2
    ;;
esac

FAILS=0
SKIPS=0
TAIL_LINES=10

pass() { echo "[gate] PASS $*"; }
fail() { echo "[gate] FAIL $*"; FAILS=$((FAILS + 1)); }
skip() { echo "[gate] SKIP $*"; SKIPS=$((SKIPS + 1)); }

# 失败时只回放尾部：全量日志会把终端的结论挤没。
tail_of() { printf '%s\n' "$1" | tail -n "$TAIL_LINES" | sed 's/^/[gate]   /'; }

# run_step <name> <seconds> <cmd...>：子命令 rc=0/77/124 有语义，其余一律 FAIL。
run_step() {
  local name="$1" secs="$2"
  shift 2
  local out rc
  out="$(timeout -k 10 "$secs" "$@" 2>&1)"
  rc=$?
  case "$rc" in
    0) pass "$name" ;;
    77) skip "$name（rc=77）" ;;
    124 | 137) fail "$name（超时 ${secs}s）"; tail_of "$out" ;;
    *) fail "$name（rc=$rc）"; tail_of "$out" ;;
  esac
}

# check-protocol 段：android 缺席必须是 SKIP（77），不是 PASS。
# check-protocol 的 `--strict` 由协议 lane 落盘；在那之前它会「SKIP android 但整体 rc=0」，
# 所以这里自己再判一次文件在场 —— 两条路径都汇到同一个 77。
step_protocol() {
  local out rc
  out="$(timeout -k 10 300 node "$HUB/scripts/check-protocol.mjs" --root "$ROOT" --strict 2>&1)"
  rc=$?
  case "$rc" in
    0)
      if [ -f "$ANDROID_API" ]; then
        pass "protocol（--root $ROOT，含 android 侧）"
      else
        skip "protocol:android（缺 $ANDROID_API；缺源码不许当 PASS）"
        tail_of "$out"
      fi
      ;;
    77) skip "protocol:android（rc=77：缺 android 源码）" ;;
    124 | 137) fail "protocol（超时 300s）"; tail_of "$out" ;;
    *) fail "protocol（rc=$rc）"; tail_of "$out" ;;
  esac
}

# 冒烟要 spawn 真 pi + 真实模型：只在资源闸门里跑。缺 slots / 资源被占都是 SKIP（77）。
step_smoke() {
  if ! command -v slots >/dev/null 2>&1; then
    skip "smoke（缺 slots：冒烟必须走资源闸门）"
    return
  fi
  local out rc
  out="$(timeout -k 30 1900 slots run pi-hub:r13-smoke --mb 1500 -- timeout -k 60 1800 node "$HUB/test/smoke.mjs" 2>&1)"
  rc=$?
  case "$rc" in
    0) pass "smoke" ;;
    3) skip "smoke（slots：资源被占 rc=3）" ;;
    124 | 137) fail "smoke（超时）"; tail_of "$out" ;;
    *) fail "smoke（rc=$rc）"; tail_of "$out" ;;
  esac
}

echo "[gate] mode=$MODE hub=$HUB suite=$ROOT"

# 依赖未装（如 npm tarball 解包后还没 `npm i`）：后续判据的 `import` 全解析不了。
# 这是环境前提缺失 ⇒ 77（灰），不是 FAIL/PASS；与 docs/WEB-SURFACE.md 的口径一致。
# 逐个探 `package.json dependencies` —— 只探一个包会让「装了 A 缺 B」漏成 FAIL。
missing_deps=""
for dep in pi-mailbox pi-session-integrity; do
  # 必须在仓根解析：调用方 cwd 可能是 suite 根（那里没有 node_modules）
  ( cd "$HUB" && node --input-type=module -e "await import('$dep')" >/dev/null 2>&1 ) || missing_deps="$missing_deps $dep"
done
if [ -n "$missing_deps" ]; then
  echo "[gate] SKIP（缺依赖：先 npm i（解析不到:$missing_deps））"
  exit 77
fi

case "$MODE" in
  selftest)
    run_step "protocol:selftest" 900 node "$HUB/scripts/check-protocol.mjs" --selftest
    run_step "decouple:selftest" 900 node "$HUB/scripts/check-decouple.mjs" --selftest
    run_step "web-render:selftest" 300 node "$HUB/test/web-render.mjs" --selftest
    ;;
  fast | all)
    run_step "syntax" 120 node "$HUB/test/check-syntax.mjs"
    step_protocol
    run_step "decouple" 180 node "$HUB/scripts/check-decouple.mjs"
    run_step "web-build" 180 node "$HUB/scripts/build-web.mjs" --check
    run_step "protocol-test" 120 node "$HUB/test/protocol.mjs"
    # 输入缓冲区纯逻辑（贴底/草稿键/附件隔离）：不启浏览器，任何环境都该跑
    run_step "web-compose" 120 node "$HUB/test/web-compose.mjs"
    # 契约 diff 的判别力 + 相对上一发布 tag 的漂移（没有 tag ⇒ 77，不是 PASS）
    run_step "protocol-diff-test" 120 node "$HUB/protocol/diff.test.mjs"
    run_step "protocol-diff" 120 node "$HUB/scripts/check-protocol-diff.mjs"
    ;;
esac

if [ "$MODE" = "all" ]; then
  run_step "decouple:selftest" 900 node "$HUB/scripts/check-decouple.mjs" --selftest
  run_step "web-routes" 300 node "$HUB/test/web-routes.mjs"
  run_step "web-surface" 300 node "$HUB/test/web-surface.mjs"
  run_step "web-build-test" 180 node "$HUB/test/web-build.mjs"
  run_step "web-auth" 300 node "$HUB/test/web-auth.mjs"
  # 首屏真渲染（v0.32.0 纯背景事故的回归门）：起真 server + 无头 Firefox；缺 Firefox ⇒ 77。
  run_step "web-render" 300 node "$HUB/test/web-render.mjs"
  # 输入缓冲区按会话隔离（ui-r19 R1）：真 Firefox + 真 DOM，缺 Firefox ⇒ 77
  run_step "web-drafts" 300 node "$HUB/test/web-drafts.mjs"
  run_step "web-drafts:selftest" 300 node "$HUB/test/web-drafts.mjs" --selftest
  run_step "cli-ask-guard" 180 node "$HUB/test/cli-ask-guard.mjs"
  step_smoke
fi

if [ "$FAILS" -gt 0 ]; then
  echo "[gate] FAIL（mode=$MODE FAIL=$FAILS SKIP=$SKIPS）"
  exit 1
fi
if [ "$SKIPS" -gt 0 ]; then
  echo "[gate] SKIP（mode=$MODE FAIL=0 SKIP=$SKIPS；环境前提缺失，rc=77 不是通过）"
  exit 77
fi
echo "[gate] PASS（mode=$MODE FAIL=0 SKIP=0）"
exit 0
