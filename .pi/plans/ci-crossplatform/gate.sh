#!/usr/bin/env bash
# ci-crossplatform gate：CI action 版本（node20 警告）+ 服务端跨平台（Windows）不变量的机检。
# 退出码：0 = PASS，1 = FAIL，77 = SKIP（缺 node 等前置）。每条判据都能指回一条命令。
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HUB="$(cd "$HERE/../../.." && pwd)"
ANDROID="$(cd "$HUB/../pi-hub-android" && pwd)"
FAIL=0
pass() { echo "PASS $*"; }
fail() { echo "FAIL $*"; FAIL=$((FAIL + 1)); }

if ! command -v node >/dev/null 2>&1; then
  echo "SKIP node 不在 PATH"
  exit 77
fi

echo "== A1 语法（跨平台 node 脚本，不靠 bash glob）"
if (cd "$HUB" && node test/check-syntax.mjs >/tmp/gate-check-syntax.log 2>&1); then
  pass "check-syntax $(tail -1 /tmp/gate-check-syntax.log)"
else
  fail "check-syntax 见 /tmp/gate-check-syntax.log"
fi

echo "== A2 单测（不需要 pi 二进制）"
for t in events-passthrough registry-evict pi-spawn lock-fallback listen; do
  if (cd "$HUB" && timeout -k 5 180 node "test/$t.mjs" >"/tmp/gate-$t.log" 2>&1); then
    pass "$t.mjs $(tail -1 "/tmp/gate-$t.log")"
  else
    fail "$t.mjs 见 /tmp/gate-$t.log"
  fi
done

echo "== A3 CI 里不再有 node20 时代的 action major"
ALLOWED='actions/checkout@v[5-9]|actions/setup-node@v[5-9]|actions/setup-java@v[5-9]|actions/upload-artifact@v[6-9]|actions/download-artifact@v[5-9]|gradle/actions/setup-gradle@v[5-9]|gradle/actions/wrapper-validation@v[5-9]'
for wf in "$HUB/.github/workflows/ci.yml" "$ANDROID/.github/workflows/ci.yml"; do
  rel="${wf#"$HUB"/}"
  bad=$(grep -hoE 'uses: *[^ ]+@[^ ]+' "$wf" 2>/dev/null | sed 's/uses: *//' | grep -vE "^($ALLOWED)$" || true)
  if [ -z "$bad" ]; then
    pass "$rel 全部 action 都是 node24 时代的 major"
  else
    fail "$rel 仍有非 node24 action：$(echo "$bad" | tr '\n' ' ')"
  fi
done

echo "== A4 运行时代码里没有 Linux 专有路径（/proc、/sys）"
hits=$(grep -rn '/sys/class\|/proc/' "$HUB/src" "$HUB/bin" 2>/dev/null | grep -v '^\S*:[0-9]*: *\*' || true)
if [ -z "$hits" ]; then
  pass "src/bin 无 /proc、/sys 读取"
else
  # 唯一允许：会话锁降级实现的 /proc 读取，且必须同时导出 capabilities()（doctor 会打印降级）
  unexpected=$(echo "$hits" | grep -v 'src/session-lock-fallback.mjs' || true)
  if [ -n "$unexpected" ]; then
    fail "意外的 Linux 专有路径：$unexpected"
  elif ! grep -q 'export function capabilities' "$HUB/src/session-lock-fallback.mjs"; then
    fail "session-lock-fallback 读了 /proc 但没有 capabilities() 声明平台差异"
  else
    pass "/proc 读取只在 session-lock-fallback 内，且有 capabilities() 显式声明"
  fi
fi

echo "== A5 起 pi 一律经 pi-spawn（Windows 上 pi 是 .cmd，不能裸 spawn）"
bad_spawn=$(grep -rn 'spawn(PI_BIN' "$HUB/src" "$HUB/bin" 2>/dev/null || true)
if [ -z "$bad_spawn" ]; then
  pass "没有裸 spawn(PI_BIN)，全部走 piSpawnSpec()"
else
  fail "裸 spawn(PI_BIN)：$bad_spawn"
fi
for f in pi-session rpc-once pi-version; do
  grep -q 'piSpawnSpec' "$HUB/src/$f.mjs" || fail "src/$f.mjs 没有用 piSpawnSpec"
done
grep -q 'killChildTree' "$HUB/src/pi-session.mjs" || fail "src/pi-session.mjs 关闭时没有 killChildTree（Windows 会留孤儿进程树）"

echo "== A6 doctor 报平台与锁能力"
if (cd "$HUB" && node bin/pi-hub.mjs doctor 2>&1 | grep -q '^platform: '); then
  pass "doctor 打印 platform 行"
else
  fail "doctor 没有打印 platform 行"
fi

echo "== S1 Windows 分支的引号/启动口径（离线自测，Linux 上也跑）"
if grep -q 'platform !== "win32"\|platform === "win32"' "$HUB/src/pi-spawn.mjs"; then
  pass "pi-spawn 有显式 win32 分支"
else
  fail "pi-spawn 没有 win32 分支"
fi
if (cd "$HUB" && node -e '
const { piSpawnSpec } = await import("./src/pi-spawn.mjs");
const s = piSpawnSpec("pi", ["--mode", "rpc"], { platform: "win32", comspec: "cmd.exe" });
if (s.file !== "cmd.exe" || s.options.windowsVerbatimArguments !== true) throw new Error("win32 spec 不对");
if (s.args.slice(0, 3).join(" ") !== "/d /s /c") throw new Error("少了 /d /s /c");
const p = piSpawnSpec("pi", ["--mode", "rpc"], { platform: "linux" });
if (p.viaShell !== false) throw new Error("posix 不该走 shell");
' --input-type=module 2>/dev/null); then
  pass "win32 → cmd.exe /d /s /c；posix → 直连"
else
  fail "piSpawnSpec 的 win32/posix 口径不对"
fi

echo
if [ "$FAIL" -eq 0 ]; then
  echo "GATE: PASS"
  exit 0
fi
echo "GATE: FAIL ($FAIL)"
exit 1
