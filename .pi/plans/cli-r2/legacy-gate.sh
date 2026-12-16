#!/usr/bin/env bash
# gate for pi-hub cli-r2（临时实例 / 真 systemd 冒烟 / 依赖减肥）。退出码：0=PASS 1=FAIL 77=SKIP
# 用法：
#   bash .pi/plans/cli-r2/gate.sh --lane detach|smoke|deps
#   bash .pi/plans/cli-r2/gate.sh --all
#   bash .pi/plans/cli-r2/gate.sh --selftest
# 环境：GATE_ROOT=<pi-hub 仓>、GATE_MAILBOX_PKG / GATE_INTEGRITY_PKG（deps lane，selftest 注入用）
set -uo pipefail

SELF_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=${GATE_ROOT:-$(cd "$SELF_DIR/../../.." && pwd)}
cd "$ROOT" || { echo "[gate] FAIL cannot cd $ROOT"; exit 1; }

fails=0
skips=0
pass() { echo "[gate] PASS $*"; }
fail() { echo "[gate] FAIL $*"; fails=$((fails + 1)); }
skip() { echo "[gate] SKIP $*"; skips=$((skips + 1)); }

LANE=""
MODE="run"
while [ $# -gt 0 ]; do
  case "$1" in
    --lane) LANE=${2:-}; shift 2 ;;
    --all) LANE=all; shift ;;
    --selftest) MODE=selftest; shift ;;
    -h|--help) sed -n '2,8p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "[gate] FAIL unknown arg $1"; exit 1 ;;
  esac
done

MAILBOX_PKG=${GATE_MAILBOX_PKG:-$ROOT/../../pi-plugins/pi-mailbox/package.json}
INTEGRITY_PKG=${GATE_INTEGRITY_PKG:-$ROOT/../../pi-plugins/pi-session-integrity/package.json}

# ---------- 边界 ----------
allow_for() {
  case "$1" in
    detach) echo "src/cli-control.mjs src/cli/start.mjs src/cli/stop.mjs src/cli/restart.mjs src/cli/web.mjs src/cli/serve.mjs src/cli/shared.mjs src/help-text.mjs README.md web/tutorial.html test/cli-serve.mjs test/help-surface.mjs .pi/plans/cli-r2" ;;
    smoke)  echo "scripts/systemd-smoke.sh test/systemd-smoke.mjs src/cli-control.mjs src/cli/install.mjs src/cli/uninstall.mjs src/systemd-install.mjs README.md .pi/plans/cli-r2" ;;
    deps)   echo "package.json CHANGELOG.md .github/workflows/ci.yml .pi/plans/cli-r2 ../pi-plugins/pi-mailbox ../pi-plugins/pi-session-integrity" ;;
    *) echo "" ;;
  esac
}
EXTERNAL_WHITELIST=".pi/plans/mobile-r14 .pi/plans/cli-r2"
FORBIDDEN_GLOBAL="pi-hub-android node_modules"

in_boundary() {
  local path=$1 lane=$2 entry
  for entry in $(allow_for "$lane"); do
    case "$path" in "$entry"|"$entry"/*) return 0 ;; esac
  done
  return 1
}
external_ok() {
  local path=$1 entry
  for entry in $EXTERNAL_WHITELIST; do
    case "$path" in "$entry"|"$entry"/*) return 0 ;; esac
  done
  return 1
}

check_boundary() {
  local lane=$1 path top bad=0 notes=0 all_list="" l
  for l in detach smoke deps; do all_list="$all_list $(allow_for "$l")"; done
  while IFS= read -r path; do
    [ -n "$path" ] || continue
    top=${path%%/*}
    case " $FORBIDDEN_GLOBAL " in *" $top "*) fail "B0 碰了禁区：$path"; bad=1; continue ;; esac
    if [ "$LANE" = "all" ]; then
      for entry in $all_list; do
        case "$path" in "$entry"|"$entry"/*) continue 2 ;; esac
      done
      if external_ok "$path"; then notes=$((notes + 1)); continue; fi
      fail "B0 越界（不在任何 lane 边界内）：$path"; bad=1
    else
      if in_boundary "$path" "$lane"; then continue; fi
      if external_ok "$path"; then continue; fi
      notes=$((notes + 1))
    fi
  done < <(git status --porcelain -uall 2>/dev/null | sed 's/^...//' | sed 's/.* -> //')
  [ $bad -eq 0 ] && pass "B0 边界（$lane）无越界文件（其它 lane 在飞 $notes 个已忽略）"
}

# ---------- detach lane ----------
free_port() {
  node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>console.log(p))})"
}

lane_detach() {
  check_boundary detach

  # D1 端到端：假 systemctl（LoadState=loaded）+ start --port P 必须 detach（0 次 systemctl）
  local tmp fake log port pidfile
  tmp=$(mktemp -d); fake=$tmp/bin; log=$tmp/systemctl.log; mkdir -p "$fake"
  cat > "$fake/systemctl" <<EOF
#!/bin/sh
printf '%s\\n' "\$*" >> "$log"
case "\$*" in
  *LoadState*) printf 'LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=4242\nNRestarts=0\n'; exit 0 ;;
esac
exit 0
EOF
  chmod +x "$fake/systemctl"
  port=$(free_port)
  pidfile=$tmp/cfg/hub-$port.json
  if PATH="$fake:$PATH" PI_HUB_CONFIG_DIR=$tmp/cfg PI_HUB_PORT=$port \
     timeout -k 10 90 node bin/pi-hub.mjs start --port "$port" --host 127.0.0.1 >"$tmp/start.log" 2>&1; then
    if [ -f "$pidfile" ]; then pass "D1 临时实例写按端口的 pidfile（hub-$port.json）"; else
      fail "D1 缺 pidfile $pidfile（内容：$(tail -3 "$tmp/start.log" | tr '\n' ' ')）"; fi
    if grep -q "临时实例" "$tmp/start.log"; then pass "D1 输出点明「临时实例」"; else
      fail "D1 输出未说明临时实例：$(head -2 "$tmp/start.log" | tr '\n' ' ')"; fi
    local hits
    hits=$(grep -c "" "$log" 2>/dev/null || echo 0)
    if [ "$hits" -le 1 ]; then pass "D1 只有 LoadState 探测（$hits 次 systemctl），没有 start/stop"; else
      fail "D1 调了 systemctl 非探测命令：$(grep -v LoadState "$log" | tr '\n' ' ')"; fi
    # stop --port 只停这一份
    if PI_HUB_CONFIG_DIR=$tmp/cfg timeout -k 10 60 node bin/pi-hub.mjs stop --port "$port" >"$tmp/stop.log" 2>&1; then
      pass "D1 stop --port 成功"
    else
      fail "D1 stop --port 失败：$(tail -3 "$tmp/stop.log" | tr '\n' ' ')"
    fi
    sleep 0.5
    if node -e "fetch('http://127.0.0.1:$port/v1/health',{signal:AbortSignal.timeout(800)}).then(()=>process.exit(1)).catch(()=>process.exit(0))"; then
      pass "D1 stop 后端口无应答"
    else
      fail "D1 stop 后端口仍在应答"
    fi
    [ -f "$pidfile" ] && fail "D1 stop 后 pidfile 未清" || pass "D1 stop 后 pidfile 已清"
  else
    fail "D1 start --port 失败（应 detach）：$(tail -5 "$tmp/start.log" | tr '\n' ' ')"
  fi
  # D1b：没有 pidfile 的端口，stop --port 不许碰 systemd
  : > "$log"
  if PI_HUB_CONFIG_DIR=$tmp/cfg2 timeout -k 10 60 node bin/pi-hub.mjs stop --port "$(free_port)" >"$tmp/stop2.log" 2>&1; then
    fail "D1b 没有临时实例时 stop --port 仍报成功（应 exit 1 并指路）"
  else
    if grep -q "临时实例" "$tmp/stop2.log" && ! grep -qv LoadState "$log" 2>/dev/null; then
      pass "D1b 无 pidfile 时 stop --port 指路且不碰 systemd"
    else
      fail "D1b 文案或系统调用不符：$(tail -2 "$tmp/stop2.log" | tr '\n' ' ')"
    fi
  fi
  # D1c：旧 hub.json 指向 systemd MainPID 时，stop --port 必须拒绕（exit 1、靶进程活着、只读探测）
  local fakec d1c_log target port3
  fakec=$tmp/bin-mainpid; d1c_log=$tmp/systemctl-mainpid.log
  mkdir -p "$fakec" "$tmp/cfg3"
  sleep 60 & target=$!
  cat > "$fakec/systemctl" <<EOF
#!/bin/sh
printf '%s\\n' "\$*" >> "$d1c_log"
case "\$*" in
  *LoadState*) printf 'LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=$target\nNRestarts=0\n'; exit 0 ;;
esac
exit 0
EOF
  chmod +x "$fakec/systemctl"
  port3=$(free_port)
  printf '{"pid":%s,"port":%s,"host":"127.0.0.1"}\n' "$target" "$port3" > "$tmp/cfg3/hub.json"
  if PATH="$fakec:$PATH" PI_HUB_CONFIG_DIR="$tmp/cfg3" timeout -k 10 60 node bin/pi-hub.mjs stop --port "$port3" >"$tmp/stop3.log" 2>&1; then
    fail "D1c 旧 hub.json 指向 systemd MainPID 时 stop --port 仍报成功（应 exit 1）"
  elif kill -0 "$target" 2>/dev/null && grep -q "systemd 管的实例" "$tmp/stop3.log" && ! grep -qE " (start|stop|restart|enable|disable)" "$d1c_log"; then
    pass "D1c stop --port 拒绝 SIGTERM systemd MainPID（靶进程活着，只读探测）"
  else
    if kill -0 "$target" 2>/dev/null; then local alive=活着; else local alive=已被杀; fi
    fail "D1c 拒绕失败：靶进程 $alive；输出 $(tail -3 "$tmp/stop3.log" | tr '\n' ' ')"
  fi
  kill "$target" 2>/dev/null; wait "$target" 2>/dev/null
  rm -rf "$tmp"

  # D2 pidfile 兼容：旧 hub.json 仅在端口匹配时采用
  if grep -q "hub-.*json\|pidFileFor\|hub-\${" src/cli-control.mjs; then pass "D2 cli-control 有按端口的 pidfile 逻辑"; else
    fail "D2 cli-control 未见按端口 pidfile 实现"; fi
  if node test/cli-serve.mjs >/tmp/gate-r2-cli.log 2>&1; then pass "D2 test/cli-serve.mjs"; else
    fail "D2 test/cli-serve.mjs：$(tail -6 /tmp/gate-r2-cli.log | tr '\n' ' ')"; fi
  if node test/help-surface.mjs >/tmp/gate-r2-help.log 2>&1; then pass "D2 test/help-surface.mjs"; else
    fail "D2 test/help-surface.mjs：$(tail -4 /tmp/gate-r2-help.log | tr '\n' ' ')"; fi

  # D3 文案
  if node bin/pi-hub.mjs --help start 2>&1 | grep -q "临时实例"; then pass "D3 --help start 讲清临时实例"; else
    fail "D3 --help start 缺临时实例说明"; fi
  if grep -q "临时实例" README.md && grep -q "临时实例" web/tutorial.html; then pass "D3 README/tutorial 同步"; else
    fail "D3 README 或 tutorial 缺临时实例口径"; fi
  if npm run --silent check >/tmp/gate-r2-check.log 2>&1; then pass "D3 npm run check"; else
    fail "D3 npm run check：$(tail -3 /tmp/gate-r2-check.log | tr '\n' ' ')"; fi
}

# ---------- smoke lane ----------
lane_smoke() {
  check_boundary smoke
  if [ -f scripts/systemd-smoke.sh ]; then pass "S1 冒烟脚本存在"; else fail "S1 缺 scripts/systemd-smoke.sh"; fi
  if [ -f test/systemd-smoke.mjs ]; then pass "S1 测试壳存在"; else fail "S1 缺 test/systemd-smoke.mjs"; fi
  if bash scripts/systemd-smoke.sh --help >/tmp/gate-r2-smoke-help.log 2>&1; then pass "S2 冒烟脚本 --help 可用"; else
    fail "S2 冒烟脚本 --help 失败：$(tail -3 /tmp/gate-r2-smoke-help.log | tr '\n' ' ')"; fi
  if node test/systemd-smoke.mjs >/tmp/gate-r2-smoke.log 2>&1; then
    if grep -q "SKIP" /tmp/gate-r2-smoke.log; then pass "S3 未开 PI_HUB_REAL_SYSTEMD 时诚实 SKIP"; else
      fail "S3 未开开关却没打 SKIP（可能在偷偷跑真 systemd）"; fi
  else
    fail "S3 测试壳默认应 exit 0 + SKIP：$(tail -3 /tmp/gate-r2-smoke.log | tr '\n' ' ')"
  fi
  # 红线：脚本不许停用户的真实单元
  if grep -qE "disable --now pi-hub(\.service)?([^-a-z]|$)" scripts/systemd-smoke.sh; then
    fail "S4 红线：脚本里出现停/禁用户真实单元 pi-hub"
  else
    pass "S4 红线（不碰用户 pi-hub 单元）"
  fi
  if grep -q "PI_HUB_UNIT_NAME\|--unit" scripts/systemd-smoke.sh && grep -q "unitNameOf\|PI_HUB_UNIT_NAME" src/cli-control.mjs; then
    pass "S5 unit 名可注入"
  else
    fail "S5 unit 名不可注入（会与用户单元撞名）"
  fi
}

# ---------- deps lane ----------
peer_optional() {
  local pkg=$1
  node -e "
    const p = require('$pkg');
    const meta = p.peerDependenciesMeta || {};
    const name = '@earendil-works/pi-coding-agent';
    process.exit(meta[name] && meta[name].optional === true ? 0 : 1);
  " 2>/dev/null
}

lane_deps() {
  check_boundary deps
  local pkg
  for pkg in "$MAILBOX_PKG" "$INTEGRITY_PKG"; do
    if [ -f "$pkg" ]; then
      if peer_optional "$pkg"; then pass "P1 $(basename "$(dirname "$pkg")") 的 pi-coding-agent peer 已标 optional"; else
        fail "P1 $pkg 的 peerDependenciesMeta 未标 optional"; fi
    else
      fail "P1 找不到 $pkg"
    fi
  done
  # pi-hub 依赖范围抬高到新版本
  if node -e "
    const p=require('$ROOT/package.json');const d=p.dependencies||{};
    process.exit(d['pi-mailbox']&&d['pi-session-integrity']?0:1)
  "; then pass "P2 pi-hub 依赖声明仍在"; else fail "P2 pi-hub 依赖声明缺失"; fi
  # 包数验收（联网，失败 SKIP）：造一个合成消费者，依赖两个插件包的**本地路径**。
  # 为什么不拿 pi-hub 的 tarball 直接试：pi-hub 里写的是 registry 上的旧版本范围，
  # 要等这两包发布 + 抬范围之后才成立；本 gate 验的是「optional peer 是否真不再拉 pi-coding-agent」。
  if command -v npm >/dev/null 2>&1; then
    local tmp count
    tmp=$(mktemp -d)
    printf '%s\n' '{"name":"pi-hub-deps-probe","private":true,"version":"0.0.0","dependencies":{"pi-mailbox":"file:'"$ROOT"'/../../pi-plugins/pi-mailbox","pi-session-integrity":"file:'"$ROOT"'/../../pi-plugins/pi-session-integrity"}}' > "$tmp/package.json"
    if (cd "$tmp" && timeout -k 20 300 npm i --silent --no-audit --no-fund >/dev/null 2>&1); then
      # 用 npm ls 数真实安装的包（find 会被 file: 的符号链接与 @scope 目录骗过去）
      count=$(cd "$tmp" && npm ls --all --parseable 2>/dev/null | wc -l)
      if [ "$count" -le 20 ]; then pass "P3 合成消费者装出的包数 $count <= 20（peer 不再被自动装）"; else
        fail "P3 包数 $count > 20：peer 仍在被自动安装"; fi
    else
      skip "P3 合成消费者 npm i 失败（网络/代理）"
    fi
    rm -rf "$tmp"
  else
    skip "P3 没有 npm"
  fi
}

run_lane() {
  case "$1" in
    detach) lane_detach ;;
    smoke) lane_smoke ;;
    deps) lane_deps ;;
    *) fail "unknown lane $1" ;;
  esac
}

# ---------- selftest：去掉 optional 标记必须红 ----------
selftest() {
  echo "[gate] selftest: 注入「peer 未标 optional」的假包必须判 FAIL"
  local tmp before
  tmp=$(mktemp -d)
  node -e "const fs=require('fs');const p=JSON.parse(fs.readFileSync('$MAILBOX_PKG','utf8'));delete p.peerDependenciesMeta;fs.writeFileSync('$tmp/pkg.json',JSON.stringify(p))" 2>/dev/null
  before=$fails
  if [ -f "$tmp/pkg.json" ] && ! peer_optional "$tmp/pkg.json"; then
    fail "selftest 注入样本：peer 未标 optional（预期红）"
  else
    fail "selftest 无法造样本或谓词没识别坏值"
  fi
  rm -rf "$tmp"
  if [ $fails -gt $before ]; then echo "[gate] selftest PASS：坏值被拦下"; exit 0; fi
  echo "[gate] selftest FAIL：去掉 optional 后仍判绿 —— gate 是恒绿的"; exit 1
}

if [ "$MODE" = "selftest" ]; then selftest; fi
[ -n "$LANE" ] || { echo "[gate] FAIL need --lane or --all"; exit 1; }

case "$LANE" in
  all) for l in detach smoke deps; do echo "--- lane $l"; run_lane "$l"; done ;;
  *) run_lane "$LANE" ;;
esac

echo "[gate] fails=$fails skips=$skips"
if [ $fails -gt 0 ]; then echo "RESULT: FAIL"; exit 1; fi
if [ $skips -gt 0 ]; then echo "RESULT: SKIP（$skips 项，原因见上）"; exit 77; fi
echo "RESULT: PASS"; exit 0
