#!/usr/bin/env bash
# 全新机器复现：`npm pack` → `npm i -g --prefix <tmp>/prefix` → 只带临时 HOME 跑 `pi-hub status --doctor`。
# 对应 PLAN「开箱即用」那一条；`docs/archive/hub-hardening/gate.sh` 的 S0-S9 用的是同一套步骤，
# 这里留一份可以直接手动跑的版本（不需要 gate、不需要 git）。
#
# 覆盖两种安装：
#   1. 默认安装（npm 装出来的包直接可用）⇒ `status --doctor` 报 `write guard: owner pointer`
#   2. 非全局（`--omit=optional`）安装 ⇒ 同一份写保护（owner 指针），`write guard: owner pointer`，仍然可用
# 退出码：0=全过 1=有失败 77=本机缺 npm/pi，诚实跳过。
set -uo pipefail

HUB=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
TMP=$(mktemp -d "${TMPDIR:-/tmp}/pi-hub-fresh-install.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

fails=0
pass() { echo "[fresh] PASS $*"; }
fail() { echo "[fresh] FAIL $*"; fails=$((fails + 1)); }

command -v npm >/dev/null 2>&1 || { echo "[fresh] SKIP 本机没有 npm"; exit 77; }
command -v pi >/dev/null 2>&1 || { echo "[fresh] SKIP 本机没有 pi（status --doctor 必然非 0，测不出开箱）"; exit 77; }

install_prefix() { # <dir> [额外 npm install 参数...]
  local dir=$1; shift
  ( cd "$HUB" && npm pack --pack-destination "$dir" >/dev/null 2>&1 ) || return 1
  npm install -g --prefix "$dir/prefix" "$@" "$dir"/*.tgz >/dev/null 2>&1 || return 1
  mkdir -p "$dir/home"
  return 0
}

doctor_out() { # <dir>；只带临时 HOME，证明不依赖用户已有配置
  local dir=$1
  ( cd "$TMP" && HOME="$dir/home" PATH="$dir/prefix/bin:$PATH" timeout -k 5 120 "$dir/prefix/bin/pi-hub" status --doctor 2>&1 )
}

# ---- 1. 默认安装
d1="$TMP/default"; mkdir -p "$d1"
if install_prefix "$d1"; then
  out=$(doctor_out "$d1"); rc=$?
  if [ $rc -ne 0 ]; then
    fail "默认安装 status --doctor 退出码 $rc: $(printf '%s' "$out" | head -3 | tr '\n' ' ')"
  elif ! printf '%s' "$out" | grep -q 'write guard: owner pointer'; then
    fail "status --doctor 没标注 write guard: owner pointer: $(printf '%s' "$out" | head -3 | tr '\n' ' ')"
  elif ! printf '%s' "$out" | grep -Eq 'pi version: *[0-9]+\.[0-9]+\.[0-9]+'; then
    fail "status --doctor 没打印 pi version: x.y.z"
  else
    pass "默认安装可用（$(printf '%s' "$out" | grep -m1 'write guard:')）"
  fi
else
  fail "默认安装失败（npm pack / npm i -g）"
fi

# ---- 2. 非全局安装（`--omit=optional`）：同一份写保护，status --doctor 仍报 owner pointer 且退出码 0
# 坑：npm 11 的 `npm i -g --omit=optional` 仍是全局装，只有非全局安装才真的 omit 得掉
# （本仓只有 pi-session-integrity 一个依赖，omit 与否不影响写保护，但保持这条路径被跑一次）。
d2="$TMP/noopt"; mkdir -p "$d2"
if ( cd "$HUB" && npm pack --pack-destination "$d2" >/dev/null 2>&1 ) &&
   npm install --prefix "$d2/prefix" --omit=optional "$d2"/*.tgz >/dev/null 2>&1; then
  mkdir -p "$d2/home"
  out=$( cd "$TMP" && HOME="$d2/home" timeout -k 5 120 node "$d2/prefix/node_modules/pi-hub-server/bin/pi-hub.mjs" status --doctor 2>&1 ); rc=$?
  if [ $rc -ne 0 ]; then
    fail "非全局安装 status --doctor 退出码 $rc: $(printf '%s' "$out" | head -3 | tr '\n' ' ')"
  elif ! printf '%s' "$out" | grep -q 'write guard: owner pointer'; then
    fail "非全局安装没标注 write guard: owner pointer: $(printf '%s' "$out" | grep -i 'write guard' | head -2 | tr '\n' ' ')"
  else
    pass "非全局安装（--omit=optional）写保护正常且可用"
  fi
else
  fail "--omit=optional 安装失败"
fi

[ $fails -eq 0 ] && { echo "[fresh] RESULT: PASS"; exit 0; }
echo "[fresh] RESULT: FAIL ($fails)"; exit 1
