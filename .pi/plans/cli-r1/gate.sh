#!/usr/bin/env bash
# gate for pi-hub CLI 命令面收敛批次。退出码：0=PASS 1=FAIL 77=SKIP（诚实跳过，必须打原因）
# 用法：
#   bash .pi/plans/cli-r1/gate.sh --lane cli|update|install|docs
#   bash .pi/plans/cli-r1/gate.sh --all
#   bash .pi/plans/cli-r1/gate.sh --selftest     # 证明本 gate 会红（注入坏值必须 FAIL）
# 环境：GATE_ROOT=<repo>（默认由脚本位置推出）、GATE_HELP_FILE=替代 help-text 模块（selftest 用）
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
    -h|--help) sed -n '2,9p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "[gate] FAIL unknown arg $1"; exit 1 ;;
  esac
done

# ---------- 对外/内部命令面（契约 A，与 PLAN §2 逐字一致） ----------
PUBLIC_EXPECTED="install restart start status stop token uninstall update web"
INTERNAL_EXPECTED="boot serve"
REMOVED="auth pair pair-code devices doctor listen settings sessions web-sessions totp tutorial changelog web-login server service sessions-index"
# help 版面里允许出现的词（说明文字里可以提到 internal）
HELP_FORBIDDEN=" pair-code devices doctor listen settings web-sessions totp tutorial changelog web-login"

node_bin() { command -v node >/dev/null || { echo "[gate] FAIL node not found"; exit 1; }; }

# 读当前 help-text 的对外命令名（排序后空格分隔）。GATE_HELP_FILE 只给 selftest 注入用。
help_names() {
  local file=${GATE_HELP_FILE:-src/help-text.mjs}
  node --input-type=module -e "
    const { pathToFileURL } = await import('node:url');
    const spec = '$file'.startsWith('/') ? pathToFileURL('$file').href : './$file';
    import(spec).then((m) => {
      if (!Array.isArray(m.COMMAND_NAMES)) { console.error('no COMMAND_NAMES'); process.exit(1); }
      console.log(m.COMMAND_NAMES.slice().sort().join(' '));
    }).catch((e) => { console.error(e.message); process.exit(1); });
  "
}

# 谓词：期望集合 vs 实到集合（纯函数，selftest 直接调）
surface_matches() { [ "$1" = "$2" ]; }

check_surface() {
  local got
  got=$(help_names) || { fail "A1 help-text 读不出 COMMAND_NAMES"; return; }
  if surface_matches "$got" "$PUBLIC_EXPECTED"; then
    pass "A1 对外命令面 = 10 条（$got）"
  else
    fail "A1 对外命令面不符：got='$got' want='$PUBLIC_EXPECTED'"
  fi
}

# ---------- 边界表（越界即 FAIL） ----------
allow_for() {
  case "$1" in
    cli)     echo "bin/pi-hub.mjs src/cli src/help-text.mjs src/cli-control.mjs test/cli-serve.mjs test/help-surface.mjs .github/workflows/ci.yml .pi/plans/cli-r1" ;;
    update)  echo "src/update-cache.mjs src/update-install.mjs src/cli/update.mjs src/cli/serve.mjs src/server.mjs test/update-cli.mjs .pi/plans/cli-r1" ;;
    install) echo "src/systemd-install.mjs src/cli/install.mjs src/cli/uninstall.mjs systemd test/install.mjs .pi/plans/cli-r1" ;;
    docs)    echo "README.md docs/FIRST-RUN.md docs/MIGRATION.md web/tutorial.html CHANGELOG.md package.json .pi/plans/cli-r1" ;;
    strings) echo "src/reach.mjs src/config.mjs src/pairing.mjs src/settings.mjs src/static.mjs src/changelog.mjs web/model.js web/index.html docs/AUTH.md test/reach.mjs test/web-model.mjs .pi/plans/cli-r1" ;;
    *) echo "" ;;
  esac
}

in_boundary() {
  local path=$1 lane=$2 list entry
  list=$(allow_for "$lane")
  for entry in $list; do
    case "$path" in "$entry"|"$entry"/*) return 0 ;; esac
  done
  return 1
}

# 已知的外部脏文件（不属于本批，但工作区里就是有）：`--all` 时白名单放行
EXTERNAL_WHITELIST=".pi/plans/mobile-r14 .pi/plans/cli-r1"
# 任何情况下都不许本批碰的路径
FORBIDDEN_GLOBAL="pi-hub-android node_modules"

external_ok() {
  local path=$1 entry
  for entry in $EXTERNAL_WHITELIST; do
    case "$path" in "$entry"|"$entry"/*) return 0 ;; esac
  done
  return 1
}

check_boundary() {
  local lane=$1 path top bad=0 notes=0 all_list=""
  local l
  for l in cli update install docs strings; do all_list="$all_list $(allow_for "$l")"; done
  while IFS= read -r path; do
    [ -n "$path" ] || continue
    top=${path%%/*}
    case " $FORBIDDEN_GLOBAL " in *" $top "*) fail "B0 碰了禁区：$path"; bad=1; continue ;; esac
    if [ "$lane" = "all" ] || [ "$LANE" = "all" ]; then
      for entry in $all_list; do
        case "$path" in "$entry"|"$entry"/*) continue 2 ;; esac
      done
      if external_ok "$path"; then notes=$((notes + 1)); continue; fi
      fail "B0 越界（不在任何 lane 边界内）：$path"; bad=1
    else
      if in_boundary "$path" "$lane"; then continue; fi
      if external_ok "$path"; then continue; fi
      notes=$((notes + 1))   # 其它 lane 的在飞文件：本 lane 单跑时只记录，不判红
    fi
  done < <(git status --porcelain 2>/dev/null | sed 's/^...//' | sed 's/.* -> //')
  [ $bad -eq 0 ] && pass "B0 边界（$lane）无越界文件${notes:+（其它 lane 在飞文件 $notes 个，已忽略）}"
}

# ---------- cli lane ----------
lane_cli() {
  check_surface
  check_boundary cli
  local name out code
  for name in $REMOVED; do
    out=$(node bin/pi-hub.mjs "$name" 2>&1); code=$?
    if [ $code -eq 2 ] && printf '%s' "$out" | grep -q "unknown command: $name"; then
      pass "A2 旧命令已删：$name（exit 2）"
    else
      fail "A2 旧命令仍被接受：$name（exit=$code）→ $(printf '%s' "$out" | head -1)"
    fi
  done
  # internal 命令仍可执行（不要求 serve 常驻：只要 --help 不给文案也不报 unknown）
  for name in $INTERNAL_EXPECTED; do
    out=$(node bin/pi-hub.mjs --help "$name" 2>&1); code=$?
    if printf '%s' "$out" | grep -q "没有这个命令的帮助"; then
      pass "A3 internal 无帮助文案：$name"
    else
      fail "A3 internal $name 仍有对外帮助（应 internal）"
    fi
  done
  # 别名表必须删空（旧写法留下就会重新出现重名）
  if grep -q "COMMAND_ALIASES" bin/pi-hub.mjs; then
    fail "A4 bin/pi-hub.mjs 仍引用 COMMAND_ALIASES（别名应删除）"
  else
    pass "A4 别名表已删除"
  fi
  # -v 要带安装路径（本机双前缀坑）
  out=$(node bin/pi-hub.mjs -v 2>&1)
  if printf '%s' "$out" | grep -q "pi-hub" && printf '%s' "$out" | grep -q "/"; then
    pass "A5 version 输出含安装路径"
  else
    fail "A5 version 输出缺安装路径：$(printf '%s' "$out" | head -3 | tr '\n' ' ')"
  fi
  # help 版面不许再列被删命令
  out=$(node bin/pi-hub.mjs -h 2>&1)
  local word bad=0
  for word in $HELP_FORBIDDEN; do
    if printf '%s' "$out" | grep -qE "(^|[^a-z-])${word}([^a-z-]|$)"; then
      fail "A6 -h 仍提到已删命令：$word"; bad=1
    fi
  done
  [ $bad -eq 0 ] && pass "A6 -h 不含已删命令"
  # 每条对外命令都能被 -h 列出
  for word in $PUBLIC_EXPECTED; do
    printf '%s' "$out" | grep -qE "(^|[[:space:]])${word}([[:space:]]|$)" || fail "A7 -h 缺命令：$word"
  done
  [ $fails -eq 0 ] && pass "A7 -h 列出全部对外命令"
  # 单元自测
  if node test/cli-serve.mjs >/tmp/gate-cli-serve.log 2>&1; then pass "A8 test/cli-serve.mjs"; else
    fail "A8 test/cli-serve.mjs：$(tail -5 /tmp/gate-cli-serve.log | tr '\n' ' ')"; fi
  if [ -f test/help-surface.mjs ]; then
    if node test/help-surface.mjs >/tmp/gate-help-surface.log 2>&1; then pass "A9 test/help-surface.mjs"; else
      fail "A9 test/help-surface.mjs：$(tail -5 /tmp/gate-help-surface.log | tr '\n' ' ')"; fi
  else
    fail "A9 缺 test/help-surface.mjs（命令面单测）"
  fi
  if npm run --silent check >/tmp/gate-check.log 2>&1; then pass "A10 npm run check"; else
    fail "A10 npm run check：$(tail -3 /tmp/gate-check.log | tr '\n' ' ')"; fi
}

# ---------- update lane ----------
lane_update() {
  check_boundary update
  if [ -f src/update-cache.mjs ] && [ -f src/update-install.mjs ] && [ -f src/cli/update.mjs ]; then
    pass "U1 update 模块齐（update-cache / update-install / cli/update）"
  else
    fail "U1 update 模块缺失"
  fi
  if [ -f test/update-cli.mjs ]; then
    if node test/update-cli.mjs >/tmp/gate-update-cli.log 2>&1; then pass "U2 test/update-cli.mjs"; else
      fail "U2 test/update-cli.mjs：$(tail -8 /tmp/gate-update-cli.log | tr '\n' ' ')"; fi
  else
    fail "U2 缺 test/update-cli.mjs"
  fi
  # 判据口径必须三分（不能拿 GitHub 当可安装版本）
  if grep -q "registry.npmjs.org" src/update-cache.mjs; then pass "U3 可安装版本取 npm registry"; else
    fail "U3 update-cache.mjs 未以 npm registry 为权威版本源"; fi
  if grep -q "publishChainBroken\|发布链" src/update-cache.mjs src/cli/update.mjs; then
    pass "U4 有发布链告警判据"; else
    fail "U4 缺发布链告警（GitHub>npm 时必须显式说）"; fi
  # CLI 冷缓存必须不阻塞：源码里不许同步 fetch
  if grep -n "refresh-cache" src/cli/update.mjs src/update-cache.mjs >/dev/null 2>&1; then
    pass "U5 有 --refresh-cache 后台刷新入口"
  else
    fail "U5 缺 --refresh-cache 后台刷新入口（冷缓存会阻塞命令）"
  fi
  # 真实取数：网络不通 -> 诚实 SKIP
  local out code
  out=$(timeout -k 5 30 node bin/pi-hub.mjs update --check --json 2>&1); code=$?
  if [ $code -eq 0 ] || [ $code -eq 1 ]; then
    if printf '%s' "$out" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);if(!['local','npm','github'].every(k=>k in j))process.exit(1)})" 2>/dev/null; then
      pass "U6 update --check --json 结构（exit=$code）"
    else
      fail "U6 update --check --json 结构不符：$(printf '%s' "$out" | head -3 | tr '\n' ' ')"
    fi
  elif [ $code -eq 2 ]; then
    skip "U6 update --check 取数失败（网络/代理），按设计 exit 2：$(printf '%s' "$out" | tail -2 | tr '\n' ' ')"
  else
    fail "U6 update --check 异常退出 $code：$(printf '%s' "$out" | head -3 | tr '\n' ' ')"
  fi
}

# ---------- install lane ----------
lane_install() {
  check_boundary install
  local f ok=1
  for f in systemd/pi-hub.service.in systemd/pi-hub-boot.service.in systemd/pi-hub-boot.timer.in src/systemd-install.mjs; do
    [ -f "$f" ] || { fail "I1 缺 $f"; ok=0; }
  done
  [ $ok -eq 1 ] && pass "I1 install 模板与模块齐"
  # 防漂移：渲染结果（systemd/pi-hub.service）与模板必须同源守同一组守护参数，且都不许回到 /usr/bin/env pi-hub。
  local drift=0 unit key
  for unit in systemd/pi-hub.service systemd/pi-hub.service.in; do
    [ -f "$unit" ] || { fail "I1 缺 $unit"; drift=1; continue; }
    for key in "TimeoutStopSec=15" "Restart=on-failure" "EnvironmentFile="; do
      grep -qF "$key" "$unit" || { fail "I1 $unit 缺 $key"; drift=1; }
    done
    if grep -qF "/usr/bin/env pi-hub" "$unit"; then
      fail "I1 $unit 仍用 /usr/bin/env pi-hub（应绝对路径 __NODE__ __ENTRY__）"
      drift=1
    fi
  done
  [ $drift -eq 0 ] && pass "I1 两份 unit 守护参数同源（TimeoutStopSec=15 / Restart=on-failure / EnvironmentFile=，无 env pi-hub）"
  if [ -f test/install.mjs ]; then
    if node test/install.mjs >/tmp/gate-install.log 2>&1; then pass "I2 test/install.mjs"; else
      fail "I2 test/install.mjs：$(tail -8 /tmp/gate-install.log | tr '\n' ' ')"; fi
  else
    fail "I2 缺 test/install.mjs"
  fi
  # dry-run 必须零副作用：临时 XDG_CONFIG_HOME 下不许冒出文件
  local tmp
  tmp=$(mktemp -d)
  if XDG_CONFIG_HOME="$tmp" HOME="$tmp" PI_HUB_CONFIG_DIR="$tmp/pi-hub" \
     timeout -k 5 30 node bin/pi-hub.mjs install --dry-run >/tmp/gate-install-dry.log 2>&1; then
    if [ -z "$(find "$tmp" -type f | head -1)" ]; then pass "I3 install --dry-run 零落盘"; else
      fail "I3 install --dry-run 落了文件：$(find "$tmp" -type f | head -3 | tr '\n' ' ')"; fi
  else
    fail "I3 install --dry-run 失败：$(tail -5 /tmp/gate-install-dry.log | tr '\n' ' ')"
  fi
  rm -rf "$tmp"
  # unit 里不许再写 /usr/bin/env pi-hub（本机双前缀坑：PATH 上可能是旧版）
  if grep -q "ExecStart=/usr/bin/env pi-hub" systemd/pi-hub.service.in; then
    fail "I4 模板仍用 /usr/bin/env pi-hub（应绝对路径 __NODE__ __ENTRY__）"
  else
    pass "I4 模板用绝对路径"
  fi
}

# ---------- docs lane ----------
lane_docs() {
  check_boundary docs
  local word hits bad=0
  for word in auth pair pair-code devices doctor listen settings web-sessions totp tutorial changelog web-login; do
    hits=$(grep -rnE "pi-hub ${word}([^a-z-]|$)" README.md docs/FIRST-RUN.md web/tutorial.html 2>/dev/null | grep -vE "旧|→|deprecated|已删除" | wc -l)
    [ "$hits" -eq 0 ] || { fail "D1 公开文档仍在教旧命令 pi-hub $word（$hits 处）"; bad=1; }
  done
  [ $bad -eq 0 ] && pass "D1 公开文档无旧命令"
  if [ -f docs/MIGRATION.md ] && grep -q "旧名" docs/MIGRATION.md; then
    pass "D2 MIGRATION 有旧名映射表"
  else
    fail "D2 docs/MIGRATION.md 缺旧名 → 新名映射表"
  fi
  if grep -q "声明式" README.md; then pass "D4 README 有 systemd/CLI 划分判据"; else
    fail "D4 README 缺划分判据（PLAN §4.1 职责表）"; fi
  # D3：CHANGELOG 最新一段必须能被 parseChangelog 看见，且与 package.json 的 version 一致。
  # （旧写法 grep `## [` 恰好奖励了坏段头；这条断言必须走真解析。）
  if node --input-type=module -e '
    import fs from "node:fs";
    import { parseChangelog } from "./src/changelog.mjs";
    const entries = parseChangelog(fs.readFileSync("CHANGELOG.md", "utf8"));
    const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
    if (!entries[0] || entries[0].version !== pkg.version) {
      console.error(`CHANGELOG[0]=${entries[0]?.version ?? "?"} package=${pkg.version}`);
      process.exit(1);
    }
  '; then
    pass "D3 CHANGELOG 最新段 = package.json 版本（parseChangelog 可见）"
  else
    fail "D3 CHANGELOG 最新段与 package.json 版本不一致（或 parseChangelog 看不见）"
  fi
}

# ---------- strings lane（运行期用户可见文案与剩余文档） ----------
lane_strings() {
  check_boundary strings
  local word hits bad=0
  for word in auth pair-code devices doctor listen settings totp tutorial changelog web-login; do
    hits=$(grep -rnE "pi-hub ${word}([^a-z-]|$)" src/reach.mjs web/model.js web/index.html docs/AUTH.md 2>/dev/null | wc -l)
    [ "$hits" -eq 0 ] || { fail "S1 仍有旧命令 pi-hub $word（$hits 处）"; bad=1; }
  done
  [ $bad -eq 0 ] && pass "S1 运行期文案无旧命令"
  if grep -q "pi-hub install --host" src/reach.mjs; then pass "S2 reach 的监听建议已改 install"; else
    fail "S2 src/reach.mjs 仍建议 pi-hub listen"; fi
  if node test/reach.mjs >/tmp/gate-reach.log 2>&1; then pass "S3 test/reach.mjs"; else
    fail "S3 test/reach.mjs：$(tail -5 /tmp/gate-reach.log | tr '\n' ' ')"; fi
  if node test/web-model.mjs >/tmp/gate-webmodel.log 2>&1; then pass "S4 test/web-model.mjs"; else
    fail "S4 test/web-model.mjs：$(tail -5 /tmp/gate-webmodel.log | tr '\n' ' ')"; fi
}

run_lane() {
  case "$1" in
    cli) lane_cli ;;
    update) lane_update ;;
    install) lane_install ;;
    docs) lane_docs ;;
    strings) lane_strings ;;
    *) fail "unknown lane $1" ;;
  esac
}

# ---------- selftest：注入坏值必须红 ----------
selftest() {
  echo "[gate] selftest: 注入坏命令面（多一条 auth）必须判 FAIL"
  local tmp before
  tmp=$(mktemp -d)
  sed 's/"status",/"status", "auth",/' src/help-text.mjs > "$tmp/help-text.mjs" 2>/dev/null || cp src/help-text.mjs "$tmp/help-text.mjs"
  # 若 COMMAND_NAMES 由对象键生成，注入一个键
  grep -q '"auth":' "$tmp/help-text.mjs" || sed -i 's/^const COMMANDS = {/const COMMANDS = {\n  "auth": `x`,/' "$tmp/help-text.mjs"
  before=$fails
  GATE_HELP_FILE="$tmp/help-text.mjs" check_surface
  rm -rf "$tmp"
  if [ $fails -gt $before ]; then
    echo "[gate] selftest PASS：坏值被拦下"
    exit 0
  fi
  echo "[gate] selftest FAIL：注入 auth 后仍判绿 —— gate 是恒绿的"
  exit 1
}

if [ "$MODE" = "selftest" ]; then selftest; fi
[ -n "$LANE" ] || { echo "[gate] FAIL need --lane or --all"; exit 1; }

case "$LANE" in
  all) for l in cli update install docs strings; do echo "--- lane $l"; run_lane "$l"; done ;;
  *) run_lane "$LANE" ;;
esac

echo "[gate] fails=$fails skips=$skips"
if [ $fails -gt 0 ]; then echo "RESULT: FAIL"; exit 1; fi
if [ $skips -gt 0 ]; then echo "RESULT: SKIP（$skips 项，原因见上）"; exit 77; fi
echo "RESULT: PASS"; exit 0
