#!/usr/bin/env bash
# gate for pi-hub 服务端缺口批次。退出码：0=PASS 1=FAIL 77=SKIP（诚实跳过，必须打印原因）
# 用法：
#   bash .pi/plans/hub-gaps/gate.sh --lane session|registry|server|ui|net|pubproxy|web|webui
#   bash .pi/plans/hub-gaps/gate.sh --lane core      # 纯 server 面（session+registry+server+ui+net+pubproxy，不含 web/webui）
#   bash .pi/plans/hub-gaps/gate.sh --all
#   bash .pi/plans/hub-gaps/gate.sh --selftest      # 证明本 gate 会红，不是恒绿
# 环境：GATE_ROOT=<repo>（默认由脚本位置推出）
set -uo pipefail

# RETIRED 2026-12-18（B4 后续收口）：本批（2026-12-04 hub-gaps）验收已由 scripts/gate.sh --fast 取代，
# 本文件仅作历史快照保留，不再维护、不冒充绿的。实测漂移已 5 红（A2 依赖白名单、boot/desktop-gate
# 已删自测、hub-front、internal boot 命令）。直接运行只输出退役说明并诚实 SKIP（exit 77）。
if [ "${1:-}" != "--selftest-retired" ]; then
  echo "[gate] RETIRED 2026-12-18: .pi/plans/hub-gaps 历史快照门已退役（被 scripts/gate.sh --fast 取代），SKIP"
  exit 77
fi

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

# ---------- 边界表（越界即 FAIL） ----------
allow_for() {
  case "$1" in
    session)  echo "src/pi-session.mjs src/session-owner.mjs src/attached-session.mjs test/events-passthrough.mjs test/lock-per-turn.mjs test/lock-fallback.mjs test/lock-and-resume.mjs test/owner-attach.mjs test/fresh-install.sh README.md" ;;
    registry) echo "src/registry.mjs src/config.mjs src/settings.mjs test/registry-evict.mjs test/settings.mjs test/boot-flag.mjs" ;;
    server)   echo "src/server.mjs src/handoff.mjs src/handoff-lineage.mjs src/session-token.mjs src/boot.mjs src/files.mjs src/workspaces.mjs src/sessions-index.mjs src/config.mjs src/registry.mjs src/settings.mjs src/pairing.mjs src/cli-control.mjs bin/pi-hub.mjs src/help-text.mjs src/reach.mjs src/tls.mjs src/update-check.mjs src/changelog.mjs src/admin.mjs src/update-cache.mjs src/update-install.mjs src/cli/update.mjs src/cli/install.mjs src/cli/restart.mjs src/cli/stop.mjs src/cli/status.mjs src/cli/update.mjs src/cli/shared.mjs src/cli-control.mjs src/help-text.mjs docs/OPS-PROTOCOL.md src/cli/uninstall.mjs src/cli/status.mjs src/listen.mjs src/pi-args.mjs src/rpc-once.mjs src/log-rotate.mjs src/prune-files.mjs src/subagent-runs.mjs src/queue-ops.mjs test/queue-ops.mjs .gitignore README.md docs/FIRST-RUN.md docs/MIGRATION.md web/tutorial.html test/_isolate.mjs test/smoke.mjs test/files.mjs test/workspaces.mjs test/project-session-dir.mjs test/session-paging.mjs test/session-lineage.mjs test/agent-dir.mjs test/install.mjs test/handoff.mjs test/native-slash.mjs test/ops-maintenance.mjs test/reach.mjs test/tls.mjs test/tls-server.mjs test/update-check.mjs test/update-cli.mjs test/marks.mjs test/changelog.mjs test/admin.mjs test/pairing.mjs test/cli-serve.mjs test/cli-stop-guard.mjs test/cli-restart-guard.mjs test/cli-ask-guard.mjs test/restart-resume.mjs test/version-skew.mjs test/boot.mjs test/boot-schedule.mjs test/subagents.mjs test/subagent-steer.mjs src/cli/boot.mjs systemd/pi-hub-boot.timer.in scripts/systemd-smoke.sh src/systemd-install.mjs src/desktop-gate.mjs src/protocol.mjs protocol/endpoints.json docs/PROTOCOL.md scripts/check-protocol.mjs test/protocol.mjs systemd/pi-hub-boot.service.in systemd/pi-hub-boot-schedule.service.in systemd/pi-hub-boot-schedule.timer.in test/sse-restore.mjs test/hub-front.mjs test/hotupdate.mjs package.json package-lock.json CHANGELOG.md systemd/pi-hub.service .github/workflows/ci.yml" ;;
    ui)       echo "src/pi-session.mjs src/server.mjs test/_isolate.mjs test/ui-bridge.mjs test/fixtures/ui-probe.ts README.md" ;;
    net)      echo "src/net-allow.mjs test/net-allow.mjs" ;;
    pubproxy) echo "src/proxy-auth.mjs src/pairing.mjs src/server.mjs test/public-proxy.mjs docs/AUTH.md" ;;
    web)      echo "web/app.js web/index.html web/style.css web/sw.js web/manifest.webmanifest web/tutorial.html src/static.mjs src/protocol.mjs test/web-routes.mjs test/web-steer.mjs protocol/endpoints.json docs/PROTOCOL.md scripts/check-protocol.mjs test/protocol.mjs README.md" ;;
    webui)    echo "web/app.js web/index.html web/style.css web/tutorial.html web/markdown.js web/model.js web/compose.js web/state.js web/composer.js test/web-compose.mjs test/web-drafts.mjs scripts/gate.sh src/static.mjs src/sessions-index.mjs src/server.mjs test/markdown.mjs test/web-model.mjs test/web-ui.mjs test/web-crossalign.mjs test/web-slash.mjs test/history-tools.mjs test/history-pages.mjs test/workspace-list.mjs test/session-empty.mjs test/session-title.mjs README.md CHANGELOG.md package.json .pi/plans/web-r9/REPORT.md .pi/plans/crossalign-r1/REPORT.md .pi/plans/web-msg-r1/REPORT.md" ;;
    upgrade)  echo "src/hub-front.mjs scripts/hotupdate/lib.sh scripts/hotupdate/switch.sh scripts/hotupdate/watchdog.sh systemd/pi-hub-front.service.in systemd/pi-hub@.service.in systemd/pi-hub-watchdog.timer.in systemd/pi-hub-watchdog.service.in test/hub-front.mjs test/hotupdate.mjs systemd/pi-hub.service.in test/install.mjs" ;;
    researcher) echo ".pi/plans/hub-gaps/REUSE.md" ;;
    # decouple-r3（2026-12-12）：web 自包含/拆模块 + 协议夹具与生成器。
    # 目录条目以 `/` 结尾 = 前缀匹配（夹具 130+ 个小文件，逐条列会让白名单本身变成噪声）。
    decouple3) echo "protocol/fixtures/ web/scripts/ protocol/fixtures.test.mjs web/protocol.generated.js scripts/gen-protocol.mjs test/web-modules.mjs test/web-fixtures.mjs docs/PROTOCOL-COMPAT.md web/state.js web/net.js web/sessions.js web/messages.js web/timeline.js web/composer.js web/panels.js web/dialogs.js web/actions.js web/stream.js web/app.js web/index.html web/package.json web/README.md scripts/build-web.mjs scripts/pack-web.mjs test/web-build.mjs test/web-ui.mjs test/web-crossalign.mjs test/web-slash.mjs test/web-steer.mjs test/web-stream.mjs docs/WEB-SURFACE.md docs/PROTOCOL.md protocol/README.md protocol/package.json protocol/test.mjs test/protocol.mjs scripts/check-protocol.mjs README.md" ;;
    # decouple-r4（2026-12-13）：web 独立发布 + 协议独立包 + 契约 diff + 输入缓冲区按会话隔离。
    decouple4) echo "protocol/bin/ protocol/diff.test.mjs protocol/package.json protocol/README.md protocol/lock-README.md web/protocol.lock.json web/protocol.generated.js web/package.json scripts/gen-protocol.mjs scripts/check-protocol.mjs scripts/check-protocol-diff.mjs scripts/gate.sh test/protocol.mjs test/web-build.mjs test/web-compose.mjs test/web-drafts.mjs test/web-ui.mjs test/web-modules.mjs web/compose.js web/state.js web/composer.js web/actions.js docs/PROTOCOL-COMPAT.md docs/WEB-SURFACE.md .github/workflows/ci.yml README.md CHANGELOG.md package.json .pi/plans/hub-gaps/gate.sh" ;;
    *) echo "" ;;
  esac
}

# ---------- A：静态不变量 ----------
check_syntax() {
  local bad=0 f
  for f in src/*.mjs test/*.mjs bin/*.mjs; do
    [ -f "$f" ] || continue
    if ! node --check "$f" >/dev/null 2>&1; then fail "A1 syntax $f"; bad=1; fi
  done
  [ $bad -eq 0 ] && pass "A1 node --check 全部通过"
}

# 允许的运行时依赖（两个纯 JS 协议真源，都是 hub 的硬依赖）：
#   pi-session-integrity —— owner 指针协议（谁在写这份会话）
#   pi-mailbox          —— 信箱投递协议（attach 模式下 prompt/steer 的投递件）
# 除这两个之外的任何依赖/ node_modules 内容都判红。
check_no_deps() {
  local bad extra
  # 2026-12-15（decouple-g5）：根 dependencies 增 pi-hub-protocol（check-protocol 取数走 source=package），属协议真源。
  if ! bad=$(node -e 'const p=require("./package.json");const d=Object.keys(p.dependencies||{});process.stdout.write(d.filter((n)=>!["pi-session-integrity","pi-mailbox","pi-hub-protocol"].includes(n)).join(","))' 2>/dev/null); then
    fail "A2 package.json 读不出来"
    return
  fi
  if [ -n "$bad" ]; then fail "A2 出现 pi-session-integrity/pi-mailbox/pi-hub-protocol 之外的依赖: $bad"; return; fi
  if [ -d node_modules ]; then
    # 2026-12-13（peek-mode-r1）：两个协议包 0.6.0 / 0.10.2 共同的**传递依赖** `pi-plugin-kit@0.6.0`
    #   （`npm ls pi-plugin-kit` 只有这一个来源，deduped），属「协议真源自带的 kit」，不是 hub 新增依赖。
    extra=$(ls -A node_modules 2>/dev/null | grep -vE '^(pi-session-integrity|pi-mailbox|pi-hub-protocol|pi-plugin-kit|\.bin|\.package-lock\.json)$' | tr '\n' ' ')
    if [ -n "${extra// /}" ]; then fail "A2 node_modules 有允许依赖之外的内容: $extra"; return; fi
  fi
  pass "A2 依赖只有 pi-session-integrity + pi-mailbox + pi-hub-protocol（协议真源，含其传递依赖 pi-plugin-kit）"
}

# 写保护的唯一真源是 owner 指针：hub 不再自带锁实现（会话锁已退役），
# 只读 `pi-session-integrity/core`，且写入口真的走它。
check_write_guard() {
  local bad=""
  grep -q 'pi-session-integrity/core' src/session-owner.mjs || bad="$bad 指针没消费插件 core"
  grep -q 'from "./session-owner.mjs"' src/pi-session.mjs || bad="$bad pi-session 没读 owner 指针"
  [ -e src/session-lock.mjs ] && bad="$bad 锁实现复活(src/session-lock.mjs)"
  [ -e src/lock-protocol.mjs ] && bad="$bad 锁协议复活(src/lock-protocol.mjs)"
  if [ -z "$bad" ]; then
    pass "A5 写保护真源 = owner 指针（pi-session-integrity/core）"
  else
    fail "A5 写保护真源不唯一:$bad"
  fi
}

check_boundary() {
  local lane=$1
  git rev-parse --git-dir >/dev/null 2>&1 || { skip "A3 非 git 仓库，跳过越界检查（$ROOT）"; return; }
  # 三 lane 同批并行时，工作区里必然同时存在别人的合法改动；所以 A3 判「超出所有 lane 白名单并集」
  # （真正的越界），并逐文件打印归属，跨 lane 混改由 reviewer 用 git diff 人工核。
  local union; union=$(for l in session registry server ui net pubproxy web webui upgrade researcher decouple3 decouple4; do allow_for "$l"; done)
  # 本批退役的文件：删除本身是合法改动（不再出现在任何 lane 的白名单里，避免「已删文件还能改」）。
  local retired="src/session-lock.mjs src/lock-protocol.mjs"
  local changed out="" owner list=""
  changed=$(git status --porcelain -uall 2>/dev/null | awk '{print $NF}' | grep -v '^$' || true)
  local f a ok
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    case "$f" in .pi/plans/*|.pi/|.pi|.pi/*) continue ;; esac
    case " $retired " in *" $f "*) ok=1; owner=retired; list="$list\n    $f <- $owner(删除)"; continue ;; esac
    ok=0; owner="?"
    # 白名单条目：普通路径 = 精确匹配；以 `/` 结尾 = 目录前缀匹配（decouple3 的夹具目录）
    matches() { case "$1" in */) case "$2" in "$1"*) return 0 ;; esac ;; *) [ "$2" = "$1" ] && return 0 ;; esac; return 1; }
    for a in $union; do matches "$a" "$f" && { ok=1; break; }; done
    for l in session registry server ui net pubproxy web webui upgrade researcher decouple3 decouple4; do
      for a in $(allow_for "$l"); do matches "$a" "$f" && owner=$l; done
    done
    [ $ok -eq 0 ] && out="$out $f"
    list="$list\n    $f <- $owner"
  done <<< "$changed"
  echo -e "[gate] A3 lane=$lane 改动归属:$list"
  if [ -n "$out" ]; then fail "A3 白名单并集之外的改动:$out"; else pass "A3 无白名单外改动"; fi
}

# ---------- S：分层自测 ----------
run_node_test() {
  local lane=$1 file=$2
  [ -f "$file" ] || { fail "S[$lane] 缺少自测文件 $file（不许缺席放行）"; return; }
  local log; log=$(mktemp)
  if timeout -k 5 180 node "$file" >"$log" 2>&1; then
    pass "S[$lane] $file"; tail -5 "$log" | sed 's/^/    /'
  else
    local code=$?
    if grep -qE 'ECONNREFUSED 127\.0\.0\.1:4000|Model not found|429|gateway' "$log"; then
      skip "S[$lane] $file 因网关不可用（exit=$code），原因见下"
      tail -5 "$log" | sed 's/^/    /'
    else
      fail "S[$lane] $file exit=$code"; tail -25 "$log" | sed 's/^/    /'
    fi
  fi
  rm -f "$log"
}

# A4 帮助口径：-h 覆盖全部**对外**命令 + 三个场景 + 地址/端口优先级 + `-v` 只打版本。
# 真源：bin/pi-hub.mjs 的 PUBLIC_COMMANDS / INTERNAL_COMMANDS（0.22 命令面 9 条）。
# 被删旧名/别名的逐条契约（exit 2 + unknown、-h 不出现）由 test/help-surface.mjs 守，
# 这里不再复制第二套更弱的断言。
PUBLIC_CMDS="status start restart stop web token update install uninstall"
INTERNAL_CMDS="serve boot"
check_help_text() {
  local out bad="" c f impl flags hrc hout hport spid i ver vout extra tmp
  tmp=$(mktemp -d)
  out=$(PI_HUB_CONFIG_DIR=$tmp/cfg timeout -k 5 30 node bin/pi-hub.mjs -h 2>&1)
  for c in $PUBLIC_CMDS; do
    grep -qE "^  $c( |\$)" <<<"$out" || bad="$bad 缺命令:$c"
  done
  # internal（serve/boot，给 systemd 用）：不进 -h 命令区、不给单条帮助，但照常可执行
  for c in $INTERNAL_CMDS; do
    grep -qE "^  $c( |\$)" <<<"$out" && bad="$bad internal 命令仍占命令区:$c"
    hout=$(PI_HUB_CONFIG_DIR=$tmp/cfg timeout -k 5 30 node bin/pi-hub.mjs --help "$c" 2>&1); hrc=$?
    { [ $hrc -eq 2 ] && grep -q '没有这个命令的帮助' <<<"$hout"; } \
      || bad="$bad internal 命令给了对外帮助:$c"
  done
  # serve 真能起来（出现 banner）且 stderr 首行标明 internal；端口用临时空闲端口，不碰用户 hub
  hport=$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close()})')
  PI_HUB_CONFIG_DIR=$tmp/serve timeout -k 2 30 node bin/pi-hub.mjs serve --port "$hport" --host 127.0.0.1 \
    >"$tmp/serve.out" 2>"$tmp/serve.err" &
  spid=$!
  for i in $(seq 1 200); do grep -q 'pi-hub listening on' "$tmp/serve.out" 2>/dev/null && break; sleep 0.1; done
  kill "$spid" 2>/dev/null; wait "$spid" 2>/dev/null
  grep -q 'pi-hub listening on' "$tmp/serve.out" 2>/dev/null || bad="$bad internal serve 起不来（不可执行）"
  grep -q 'internal' <<<"$(head -1 "$tmp/serve.err")" || bad="$bad serve stderr 首行没标 internal"
  # boot 可直接执行（缺配置也不报 unknown）且 stderr 首行标明 internal
  PI_HUB_CONFIG_DIR=$tmp/boot timeout -k 5 30 node bin/pi-hub.mjs boot --json --config "$tmp/no-such.json" \
    >/dev/null 2>"$tmp/boot.err" || bad="$bad internal boot 不可执行"
  grep -q 'internal' <<<"$(head -1 "$tmp/boot.err")" || bad="$bad boot stderr 首行没标 internal"
  for c in "先看这里：三种常见场景" "本机自用" "局域网手机连" "外网安全接入" "--host/--port > PI_HUB_HOST/PI_HUB_PORT"; do
    grep -qF -- "$c" <<<"$out" || bad="$bad 缺口径:$c"
  done
  # -v 契约（0.22）：首行严格 `pi-hub <ver>`，其后只允许 entry / node 两行；
  # 全程不得出现 listening / http://（以前 -v 直接落到 serve 撞端口 → 证明不碰端口、不读 listen.json）
  ver=$(node -e 'console.log(require("./package.json").version)')
  vout=$(PI_HUB_CONFIG_DIR=$tmp/ver PI_HUB_PORT=6768 timeout -k 5 10 node bin/pi-hub.mjs -v 2>&1)
  [ "$(head -1 <<<"$vout")" = "pi-hub $ver" ] \
    || bad="$bad -v 首行不是严格 'pi-hub $ver'（$(head -1 <<<"$vout")）"
  extra=$(grep -vE "^(pi-hub $ver|entry |node )" <<<"$vout" | grep -v '^$' | tr '\n' ' ')
  [ -z "$extra" ] || bad="$bad -v 出现 entry/node 之外的行:$extra"
  grep -qE 'listening|http://' <<<"$vout" && bad="$bad -v 打印了端口/URL（说明碰了端口）"
  # 帮助里提到的每个 --flag 都必须是本 CLI 真实现的（--bg / --help 例外：
  # --bg 是 tailscale serve 的 flag，--help 由 argv 扫描实现、不走 flag()/has()；
  # flag()/has() 由 bin 提供、各命令在 src/cli/*.mjs 里调用，两处都要扫）
  impl=$(grep -ohE '(flag|has)\("--[a-z-]+"' bin/pi-hub.mjs src/cli/*.mjs | grep -oE '\--[a-z-]+' | sort -u)
  flags=$(grep -oE '\--[a-z][a-z-]+' <<<"$out" | sort -u)
  for f in $flags; do
    case "$f" in
      # --bg 是 tailscale serve 的 flag；--help/--version 由 argv 扫描实现，不走 flag()/has()
      --bg|--help|--version) continue ;;
    esac
    grep -qxF -- "$f" <<<"$impl" || bad="$bad 帮助提到未实现的 $f"
  done
  rm -rf "$tmp"
  [ -z "$bad" ] && pass "A4 -h 覆盖 9 条对外命令 + 三场景 + 地址优先级 + internal 不进帮助 + -v 只打版本" || fail "A4$bad"
}

check_lane_selftest() {
  case "$1" in
    session)  run_node_test session  test/events-passthrough.mjs
              run_node_test session  test/lock-per-turn.mjs ;;
    registry) run_node_test registry test/registry-evict.mjs
              run_node_test registry test/settings.mjs
              run_node_test registry test/boot-flag.mjs ;;
    server)   run_node_test server   test/smoke.mjs
              run_node_test server   test/queue-ops.mjs
              run_node_test server   test/cli-stop-guard.mjs
              run_node_test server   test/native-slash.mjs
              run_node_test server   test/files.mjs
              run_node_test server   test/workspaces.mjs
              run_node_test server   test/project-session-dir.mjs
              run_node_test server   test/session-paging.mjs
              run_node_test server   test/session-lineage.mjs
              run_node_test server   test/agent-dir.mjs
              run_node_test server   test/install.mjs
              run_node_test server   test/handoff.mjs
              run_node_test server   test/ops-maintenance.mjs
              run_node_test server   test/cli-serve.mjs
              run_node_test server   test/reach.mjs
              run_node_test server   test/tls.mjs
              run_node_test server   test/tls-server.mjs
              run_node_test server   test/update-check.mjs
              run_node_test server   test/update-cli.mjs
      run_node_test server   test/marks.mjs
              run_node_test server   test/marks.mjs
              run_node_test server   test/changelog.mjs
              run_node_test server   test/admin.mjs
              run_node_test server   test/boot.mjs
              run_node_test server   test/desktop-gate.mjs
              run_node_test server   test/hub-front.mjs
              run_node_test server   test/hotupdate.mjs
              run_node_test server   test/subagents.mjs
              run_node_test server   test/subagent-steer.mjs
              run_node_test server   test/sse-restore.mjs
              check_help_text ;;
    core)     for l in session registry server ui net pubproxy; do check_lane_selftest "$l"; done ;;
    ui)       run_node_test ui       test/ui-bridge.mjs ;;
    net)      run_node_test net      test/net-allow.mjs ;;
    pubproxy) run_node_test pubproxy test/public-proxy.mjs ;;
    web)      run_node_test web      test/web-routes.mjs ;;
    webui)    run_node_test webui    test/markdown.mjs
              run_node_test webui    test/web-model.mjs
              run_node_test webui    test/web-ui.mjs
              run_node_test webui    test/web-compose.mjs
              run_node_test webui    test/history-tools.mjs
              run_node_test webui    test/history-pages.mjs
              run_node_test webui    test/workspace-list.mjs
              run_node_test webui    test/session-empty.mjs
              run_node_test webui    test/session-title.mjs
              run_node_test webui    test/web-slash.mjs ;;
    decouple4) run_node_test decouple4 test/protocol.mjs
              run_node_test decouple4 protocol/test.mjs
              run_node_test decouple4 protocol/fixtures.test.mjs
              run_node_test decouple4 protocol/diff.test.mjs
              run_node_test decouple4 test/web-compose.mjs
              run_node_test decouple4 test/web-build.mjs
              run_node_test decouple4 test/web-drafts.mjs
              run_node_test decouple4 test/web-modules.mjs
              run_node_test decouple4 scripts/check-protocol-diff.mjs ;;
    researcher) [ -s ".pi/plans/hub-gaps/REUSE.md" ] && pass "S[researcher] REUSE.md" || fail "S[researcher] 缺 .pi/plans/hub-gaps/REUSE.md" ;;
    all)
      run_node_test session  test/events-passthrough.mjs
      run_node_test session  test/lock-per-turn.mjs
      run_node_test registry test/registry-evict.mjs
      run_node_test registry test/settings.mjs
      run_node_test server   test/smoke.mjs
      run_node_test server   test/queue-ops.mjs
      run_node_test server   test/native-slash.mjs
      run_node_test server   test/files.mjs
      run_node_test server   test/workspaces.mjs
      run_node_test server   test/project-session-dir.mjs
      run_node_test server   test/session-paging.mjs
      run_node_test server   test/agent-dir.mjs
      run_node_test server   test/handoff.mjs
      run_node_test server   test/ops-maintenance.mjs
      run_node_test server   test/cli-serve.mjs
      run_node_test server   test/cli-stop-guard.mjs
      run_node_test server   test/changelog.mjs
      run_node_test server   test/update-cli.mjs
      run_node_test server   test/admin.mjs
      run_node_test server   test/boot.mjs
      check_help_text
      run_node_test ui       test/ui-bridge.mjs
      run_node_test net      test/net-allow.mjs
      run_node_test pubproxy test/public-proxy.mjs
      check_lane_selftest decouple4
      run_node_test web      test/web-routes.mjs
      run_node_test webui    test/markdown.mjs
      run_node_test webui    test/web-model.mjs
      run_node_test webui    test/web-ui.mjs
      run_node_test webui    test/history-tools.mjs
      run_node_test webui    test/history-pages.mjs
      run_node_test webui    test/workspace-list.mjs
      run_node_test webui    test/session-empty.mjs
      run_node_test webui    test/session-title.mjs
      run_node_test webui    test/web-slash.mjs
      run_node_test webui    test/web-drafts.mjs
      ;;
    *) fail "S 未知 lane '$1'" ;;
  esac
}

# ---------- selftest：证明 gate 会红 ----------
selftest() {
  local tmp rc bad=0
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' RETURN
  cp -a src test bin package.json "$tmp"/ 2>/dev/null
  ( cd "$tmp" && git init -q && git add -A && git -c user.email=g@x -c user.name=g commit -qm base ) >/dev/null 2>&1

  # 1) 语法坏 → A1 必红
  echo 'const = ;' > "$tmp/src/pi-session.mjs"
  GATE_ROOT=$tmp bash "$SELF_DIR/gate.sh" --lane session >/dev/null 2>&1; rc=$?
  [ $rc -ne 0 ] && echo "[gate] SELFTEST OK 语法坏必红 (exit=$rc)" || { echo "[gate] SELFTEST FAIL 语法坏仍绿"; bad=1; }

  # 2) 越界改动 → A3 必红
  ( cd "$tmp" && git checkout -q -- . && echo '// x' > src/evil.mjs )
  GATE_ROOT=$tmp bash "$SELF_DIR/gate.sh" --lane session >/dev/null 2>&1; rc=$?
  [ $rc -ne 0 ] && echo "[gate] SELFTEST OK 越界必红 (exit=$rc)" || { echo "[gate] SELFTEST FAIL 越界仍绿"; bad=1; }

  # 3) 自测文件不存在 → S 必红（显式删掉，因为 temp 副本会带上仓库里的测试文件）
  ( cd "$tmp" && rm -f src/evil.mjs test/registry-evict.mjs )
  GATE_ROOT=$tmp bash "$SELF_DIR/gate.sh" --lane registry >/dev/null 2>&1; rc=$?
  [ $rc -ne 0 ] && echo "[gate] SELFTEST OK 缺自测必红 (exit=$rc)" || { echo "[gate] SELFTEST FAIL 缺自测仍绿"; bad=1; }

  # 3b) core lane 定义里不得出现 web（证明「server 验收不带 web」不是口头承诺）
  if awk '/^    core\)/{f=1} f{print} f&&/;;/{exit}' "$SELF_DIR/gate.sh" | grep -q 'web'; then
    echo "[gate] SELFTEST FAIL core lane 仍包含 web"; bad=1
  else
    echo "[gate] SELFTEST OK core lane 不含 web"
  fi

  # 4) 指针不再消费插件 core（写保护失去真源）→ A5 必红
  ( cd "$tmp" && git checkout -q -- . \
      && sed -i 's#pi-session-integrity/core#pi-session-integrity/gone#' src/session-owner.mjs )
  GATE_ROOT=$tmp bash "$SELF_DIR/gate.sh" --lane session >/dev/null 2>&1; rc=$?
  [ $rc -ne 0 ] && echo "[gate] SELFTEST OK 指针真源丢失必红 (exit=$rc)" || { echo "[gate] SELFTEST FAIL 指针真源丢失仍绿"; bad=1; }

  # 5) package.json 出现 dependencies → A2 必红（证明「零依赖」不是恒真）
  ( cd "$tmp" && git checkout -q -- . \
      && node -e 'const fs=require("fs");const p=require("./package.json");p.dependencies={leftpad:"1.0.0"};fs.writeFileSync("package.json",JSON.stringify(p,null,2))' )
  GATE_ROOT=$tmp bash "$SELF_DIR/gate.sh" --lane session >/dev/null 2>&1; rc=$?
  [ $rc -ne 0 ] && echo "[gate] SELFTEST OK 出现 dependencies 必红 (exit=$rc)" || { echo "[gate] SELFTEST FAIL 出现 dependencies 仍绿"; bad=1; }

  [ $bad -eq 0 ] && { echo "[gate] SELFTEST: OK"; return 0; }
  echo "[gate] SELFTEST: FAIL"; return 1
}

if [ "$MODE" = selftest ]; then selftest; exit $?; fi

[ -n "$LANE" ] || { echo "[gate] FAIL 需要 --lane <name> 或 --all"; exit 1; }

echo "[gate] root=$ROOT lane=$LANE $(date -Is)"
check_syntax
check_no_deps
check_write_guard
[ "$LANE" = all ] || check_boundary "$LANE"
check_lane_selftest "$LANE"

echo "[gate] fails=$fails skips=$skips"
if [ $fails -gt 0 ]; then exit 1; fi
if [ $skips -gt 0 ]; then
  [ "$LANE" = all ] && { echo "[gate] --all 不允许 SKIP，判 FAIL"; exit 1; }
  exit 77
fi
echo "[gate] RESULT: PASS"
exit 0
