#!/usr/bin/env bash
# 全新机器复现：`npm pack` → `npm i -g --prefix <tmp>/prefix` → 只带临时 HOME 跑 `pi-hub doctor`。
# 对应 PLAN「开箱即用」那一条；`.pi/plans/hub-hardening/gate.sh` 的 S0-S9 用的是同一套步骤，
# 这里留一份可以直接手动跑的版本（不需要 gate、不需要 git）。
#
# 覆盖两种安装：
#   1. 默认安装（npm 会装 optionalDependencies，可能带 pi-session-lock → session lock: plugin）
#   2. `--omit=optional`（真的没有插件 → 必须 session lock: fallback，且仍然可用）
# 退出码：0=全过 1=有失败 77=本机缺 npm/pi，诚实跳过。
set -uo pipefail

HUB=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
TMP=$(mktemp -d "${TMPDIR:-/tmp}/pi-hub-fresh-install.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

fails=0
pass() { echo "[fresh] PASS $*"; }
fail() { echo "[fresh] FAIL $*"; fails=$((fails + 1)); }

command -v npm >/dev/null 2>&1 || { echo "[fresh] SKIP 本机没有 npm"; exit 77; }
command -v pi >/dev/null 2>&1 || { echo "[fresh] SKIP 本机没有 pi（doctor 必然非 0，测不出开箱）"; exit 77; }

install_prefix() { # <dir> [额外 npm install 参数...]
  local dir=$1; shift
  ( cd "$HUB" && npm pack --pack-destination "$dir" >/dev/null 2>&1 ) || return 1
  npm install -g --prefix "$dir/prefix" "$@" "$dir"/*.tgz >/dev/null 2>&1 || return 1
  mkdir -p "$dir/home"
  return 0
}

doctor_out() { # <dir>；只带临时 HOME，证明不依赖用户已有配置
  local dir=$1
  ( cd "$TMP" && HOME="$dir/home" PATH="$dir/prefix/bin:$PATH" timeout -k 5 120 "$dir/prefix/bin/pi-hub" doctor 2>&1 )
}

# ---- 1. 默认安装
d1="$TMP/default"; mkdir -p "$d1"
if install_prefix "$d1"; then
  out=$(doctor_out "$d1"); rc=$?
  if [ $rc -ne 0 ]; then
    fail "默认安装 doctor 退出码 $rc: $(printf '%s' "$out" | head -3 | tr '\n' ' ')"
  elif ! printf '%s' "$out" | grep -Eq 'session lock: (fallback|plugin)'; then
    fail "doctor 没标注 session lock 来源: $(printf '%s' "$out" | head -3 | tr '\n' ' ')"
  elif ! printf '%s' "$out" | grep -Eq 'pi version: *[0-9]+\.[0-9]+\.[0-9]+'; then
    fail "doctor 没打印 pi version: x.y.z"
  else
    pass "默认安装可用（$(printf '%s' "$out" | grep -m1 'session lock:')）"
  fi
else
  fail "默认安装失败（npm pack / npm i -g）"
fi

# ---- 2. 没有插件时（必须 fallback）
# 坑：npm 11 的 `npm i -g --omit=optional` **仍然**装 optionalDependencies（实测 added 2 packages），
# 只有非全局安装才真的 omit 得掉。所以这里用 --prefix 装目录 + 直接 node 跑包里的 bin。
d2="$TMP/noopt"; mkdir -p "$d2"
if ( cd "$HUB" && npm pack --pack-destination "$d2" >/dev/null 2>&1 ) &&
   npm install --prefix "$d2/prefix" --omit=optional "$d2"/*.tgz >/dev/null 2>&1; then
  plugin_hit=$(find "$d2/prefix" -name pi-session-lock -print -quit 2>/dev/null)
  if [ -n "$plugin_hit" ]; then
    echo "[fresh] SKIP --omit=optional 仍装上了 pi-session-lock（npm 行为变化）：$plugin_hit"
  else
    mkdir -p "$d2/home"
    out=$( cd "$TMP" && HOME="$d2/home" timeout -k 5 120 node "$d2/prefix/node_modules/pi-hub-server/bin/pi-hub.mjs" doctor 2>&1 ); rc=$?
    if [ $rc -ne 0 ]; then
      fail "无插件时 doctor 退出码 $rc: $(printf '%s' "$out" | head -3 | tr '\n' ' ')"
    elif ! printf '%s' "$out" | grep -q 'session lock: fallback'; then
      fail "无插件时没标注 session lock: fallback: $(printf '%s' "$out" | grep -i 'session lock' | head -2 | tr '\n' ' ')"
    else
      pass "无插件（--omit=optional，非全局安装）自动降级且可用"
    fi
  fi
else
  fail "--omit=optional 安装失败"
fi

[ $fails -eq 0 ] && { echo "[fresh] RESULT: PASS"; exit 0; }
echo "[fresh] RESULT: FAIL ($fails)"; exit 1
