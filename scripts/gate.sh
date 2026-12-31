#!/usr/bin/env bash
# 单入口门（r13-tidy C2）：一个命令跑完本仓所有可机检的判据，退出码 0/1/77。
#
# 为什么需要：CHANGELOG 引用的 `decouple-r1/gate.sh`、`protocol-r2/gate.sh` 只活在 suite 根的
# `docs/archive/` 里 —— 产品仓（npm 包 / CI / 新同学 clone）里没有副本，等于不可复跑。这里把五步
# 判定收成仓内单入口，别人只需记 `bash scripts/gate.sh --fast`。
#
# 顺序（--fast，默认）：
#   test/check-syntax.mjs → 契约计数门（套件根 tools/readme-counts.mjs --check）
#   → scripts/check-protocol.mjs --root <suite> → scripts/check-decouple.mjs
#   → scripts/check-compat.mjs（解耦兼容矩阵：契约 ↔ protocol 包 ↔ web/android lock+生成物 ↔ server 依赖声明/版本）
#   → scripts/check-pack-install.mjs（发布形态：npm pack 的 server 包在无兄弟仓目录安装后 health 200 / 静态面 404；显式 PI_HUB_WEB_ROOT 200）
#   → scripts/check-ui-intents.mjs --root <suite>（意图真源 ↔ 两端 intent:I-x 标记；缺 android 源码 ⇒ 77）
#   → scripts/check-web-model-layer.mjs --root <suite>（A6：模型层 19 文件 DOM-free + Node 无 DOM 导入；+ --selftest）
#   → scripts/check-behavior-intents.mjs --root <suite>（B 级 A11/A12/A14/A15；A12 入口基线棘轮只减不增，未抽象标记默认必红，无豁免开关）
#   → scripts/check-platform-boundary.mjs --side server|web --root <suite>（A7 server 侧 child_process/process.platform + web 侧平台 API 对称白名单；+ --selftest）
#   → scripts/check-reuse.mjs --root <suite>（client-audit 02 §7 通用防重复门：已收口符号唯一性 + 跨文件 ≥8 行重复窗口棘轮 + web/android 平台旁路计数棘轮；+ --selftest 阴控）
#   → test/web-modules.mjs（模块行数/无环/无孤儿/不 import 服务端）→ scripts/build-web.mjs --check → test/protocol.mjs → packages/protocol/fixtures.test.mjs
#   → packages/protocol/test.mjs → test/web-fixtures.mjs → test/web-protocol-paths.mjs（+ --selftest）→ test/web-compose.mjs
#   → test/web-modal-history.mjs（14 弹层单入口 + Esc/popstate 行为 + 阴控）
#   → test/web-steer.mjs（网页执行中发送语义：默认 steer / 空闲不带 streamingBehavior / 持久键与切换键；只读 packages/web）
#   → packages/protocol/diff.test.mjs → scripts/check-protocol-diff.mjs（vs 最近含契约的发布 tag；无 tag ⇒ 77）
#   → test/error-codes.mjs（+ --selftest，dispatch-r15：无 code 的 HttpError 必红）
# T6 起协议/网页都在仓内 packages/{protocol,web}；安卓默认取 suite 根下兄弟仓 $ROOT/pi-hub-android。
# 可用 PI_HUB_PROTOCOL_REPO / PI_HUB_WEB_REPO / PI_HUB_ANDROID_REPO 覆盖。
# --all：以上 + check-decouple --selftest + test/web-routes.mjs + test/web-surface.mjs +
#   test/web-build.mjs + test/web-auth.mjs + test/web-render.mjs（无头 Firefox 真渲染）+
#   test/web-drafts.mjs（输入缓冲区按会话隔离，含 --selftest 阴性控制）+
#   test/help-surface.mjs / test/cli-serve.mjs / test/settings.mjs / test/ops-maintenance.mjs
#   （maintenance-slim-r2 E-T10-6：稳定测试补进 --all，不拉长 --fast）+ 冒烟
#   （`slots run pi-hub:r13-smoke --mb 1500 -- …`）。
# --selftest：只跑各门自己的坏样本自证（check-protocol / check-decouple / check-compat / check-pack-install / reuse 的 --selftest）。
#
# 门禁分级（maintenance-slim-r2 T8 / D12，冻结解冻第一阶段，非 web-only）：
#   H1 硬门（默认 --fast，FAIL=0/SKIP=0 才 PASS）：安全、协议对拍（含三端锁）、插件边界、构建/打包、
#      会话/锁、i18n、web 模型/结构/平台边界；断言不弱化，本阶段不改协议 web-only 判定。
#   H2 旧形态回归/仪式性门（降级为 ADVISORY）：仍执行并打印，但 rc!=0 记 WARN 不阻断硬门
#      （当前：ui-intents / behavior-intents —— 绑定已归档 intent 表与原生安卓 UI）；
#      CI 侧 behavior-intents 早已 continue-on-error，口径对齐。
#   H3 自证/扩展：`--selftest`（各门坏样本）与 `--all`（端到端 web/冒烟）；保持可单独复跑。
#
# 另有两条「插件契约」判据（peek-mode-r1，fast 与 all 都跑）：
#   - test/plugin-core-api.mjs：已装 pi-session-integrity/core（CORE_API_VERSION=3）与
#     pi-mailbox/contract（mailboxRoot 的 `~` 展开）导出面；依赖声明不锁精确版本（latest/范围） —— 单仓 checkout 也能跑；
#   - 插件仓级 contract-check.mjs：**只在本机有插件源码仓时**跑（它要读插件仓的
#     兄弟仓与快照）。没有就 77 诚实 SKIP —— SKIP 不算绿（规则 30），CI 里也不跑它。
#
# 退出码：0=全部 PASS / 1=有 FAIL / 77=只有 SKIP（环境前提缺失：缺 android 源码、缺 slots、
#   未 `npm i`（`pi-mailbox` / `pi-session-integrity` 任一解析不到）等）。SKIP 永远不是 PASS —— 规则 30。
# suite 根：默认取本仓的父目录（`pi-hub/` 与 `pi-hub-android/` 并排）。可用 PI_HUB_SUITE_ROOT 覆盖
#   （例如门禁在只解包了本仓的目录里跑时，指向真正的 suite）。
set -uo pipefail

HUB="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="${PI_HUB_SUITE_ROOT:-$(cd "$HUB/.." && pwd)}"
PROTOCOL_DIR="${PI_HUB_PROTOCOL_REPO:-$HUB/packages/protocol}"
ANDROID_API="$ROOT/pi-hub-android/app/src/main/java/dev/pi/hub/Api.kt"
# A4 批次4：旧消费者 C 的并行入口（默认旧 app/ 不变；缺 C 源码按 SKIP 77，不当 PASS）。
LEGACY_COMPAT_API="$ROOT/pi-hub-android/legacy-compat/src/main/java/dev/pi/hub/Api.kt"
LEGACY_COMPAT_GEN="$ROOT/pi-hub-android/protocol-verifier/src/main/kotlin/dev/pi/hub/ProtocolGenerated.kt"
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
ADVISORY=0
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

# 降级门（H2 ADVISORY）：仍跑并回放尾部；非 0 只记 WARN，不阻断硬门（D12 第一阶段）。
run_advisory_step() {
  local name="$1" secs="$2"
  shift 2
  local out rc
  out="$(timeout -k 10 "$secs" "$@" 2>&1)"
  rc=$?
  case "$rc" in
    0) echo "[gate] ADVISORY-PASS $name" ;;
    77) echo "[gate] ADVISORY-WARN $name（rc=77：环境前提缺失，不阻断硬门）"; tail_of "$out"; ADVISORY=$((ADVISORY + 1)) ;;
    124 | 137) echo "[gate] ADVISORY-WARN $name（超时 ${secs}s）"; tail_of "$out"; ADVISORY=$((ADVISORY + 1)) ;;
    *) echo "[gate] ADVISORY-WARN $name（rc=$rc）"; tail_of "$out"; ADVISORY=$((ADVISORY + 1)) ;;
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

# A4 批次4：C（legacy-compat）真实消费并行门；同样按 --strict，缺源码 77 不当 PASS。
step_protocol_compat() {
  local out rc
  out="$(timeout -k 10 300 node "$HUB/scripts/check-protocol.mjs" --root "$ROOT" --strict --legacy-compat 2>&1)"
  rc=$?
  case "$rc" in
    0)
      if [ -f "$LEGACY_COMPAT_API" ] && [ -f "$LEGACY_COMPAT_GEN" ]; then
        pass "protocol-compat（--legacy-compat，含 C 侧与 V 生成表）"
      else
        skip "protocol:legacy-compat（缺 $LEGACY_COMPAT_API 或 $LEGACY_COMPAT_GEN；缺源码不许当 PASS）"
        tail_of "$out"
      fi
      ;;
    77) skip "protocol:legacy-compat（rc=77：缺 C 源码或 V 生成表）" ;;
    124 | 137) fail "protocol-compat（超时 300s）"; tail_of "$out" ;;
    *) fail "protocol-compat（rc=$rc）"; tail_of "$out" ;;
  esac
}

# 契约计数门（README / packages/protocol/README.md / docs/PROTOCOL.md 生成块 ↔ endpoints.json）：
# 判据脚本只在套件容器仓（`$ROOT/tools/readme-counts.mjs`）；单仓 checkout / CI 没有它 ⇒ SKIP（77 不算绿）。
step_readme_counts() {
  local script="$ROOT/tools/readme-counts.mjs"
  if [ ! -f "$script" ]; then
    skip "readme-counts（缺 $script：契约计数门只在套件容器仓）"
    return
  fi
  run_step "readme-counts" 60 node "$script" --check
}

# 插件侧的对侧自检（插件仓级 tests/contracts/contract-check.mjs）：判据在插件仓里，单仓 checkout / CI 跑不了。
# 本机有插件源码仓才跑；没有就 SKIP（77 = 灰，不算绿）。
# 目录解析：PI_HUB_PLUGINS_ROOT > agent-utility 布局。
step_contract_check() {
  local script="" root script_root="$HOME/agent-utility/pi-plugins/self"
  for root in "${PI_HUB_PLUGINS_ROOT:-}" "$script_root"; do
    [ -n "$root" ] || continue
    if [ -f "$root/tests/contracts/contract-check.mjs" ]; then
      script="$root/tests/contracts/contract-check.mjs"
      break
    fi
  done
  if [ -z "$script" ]; then
    skip "plugin-contract-check（本机没有插件源码仓 $script_root：对侧判据不可复跑，SKIP 不算绿）"
    return
  fi
  run_step "plugin-contract-check" 300 node "$script"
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
# 探的是 **hub 实际 import 的子路径**（`pi-mailbox/contract`、`pi-session-integrity/core`）：
# `pi-mailbox` 的 `exports["."]` 指向 `index.ts`（node ESM 不能直接 import），探根会把「装了」误判成「没装」；
# `pi-session-integrity` 的包根可解析（`./core.mjs`），但 hub 只用 `core` 子路径，探同一条路才和运行期一致。
missing_deps=""
for dep in pi-mailbox/contract pi-session-integrity/core; do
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
    run_step "compat:selftest" 600 node "$HUB/scripts/check-compat.mjs" --selftest
    run_step "pack-install:selftest" 600 node "$HUB/scripts/check-pack-install.mjs" --selftest
    # platform-intent-r1：A6 模型层 DOM-free（3 坏 + 1 好）与 B 级门（6 坏 + 2 好）自证
    run_step "web-model-layer:selftest" 300 node "$HUB/scripts/check-web-model-layer.mjs" --selftest
    run_step "behavior-intents:selftest" 300 node "$HUB/scripts/check-behavior-intents.mjs" --selftest
    run_step "platform-boundary:selftest" 300 node "$HUB/scripts/check-platform-boundary.mjs" --selftest
    run_step "reuse:selftest" 180 node "$HUB/scripts/check-reuse.mjs" --selftest
    run_step "plugin-boundary:selftest" 240 node "$HUB/scripts/check-plugin-boundary.mjs" --selftest
    run_step "i18n-web:selftest" 300 node "$HUB/scripts/check-i18n.mjs" --web --selftest
    run_step "i18n-common:selftest" 240 node "$PROTOCOL_DIR/bin/check-i18n-common.mjs" --selftest
    run_step "web-i18n:selftest" 300 node "$HUB/test/web-i18n.mjs" --selftest
    run_step "web-render:selftest" 900 node "$HUB/test/web-render.mjs" --selftest
    run_step "web-reuse:selftest" 180 node "$HUB/test/web-reuse.mjs" --selftest
    run_step "web-framework-adapt:selftest" 240 node "$HUB/test/web-framework-adapt.mjs" --selftest
    run_step "web-platform-cleanup:selftest" 240 node "$HUB/test/web-platform-cleanup.mjs" --selftest
    run_step "web-modal-history:selftest" 240 node "$HUB/test/web-modal-history.mjs" --selftest
    run_step "web-draft-edits:selftest" 240 node "$HUB/test/web-draft-edits.mjs" --selftest
    ;;
  fast | all)
    run_step "syntax" 120 node "$HUB/test/check-syntax.mjs"
    step_readme_counts
    step_protocol
    step_protocol_compat
    run_step "decouple" 180 node "$HUB/scripts/check-decouple.mjs"
    # 解耦兼容矩阵（suite-decouple-ui-i18n-r1 G1 / DEC1）：契约 ↔ protocol 包 ↔ web/android lock+生成物 ↔ server 依赖声明/版本 全部对齐
    run_step "compat" 180 node "$HUB/scripts/check-compat.mjs"
    # 发布形态（同 G1）：npm pack 的 server 包在无兄弟仓目录按 npm 布局安装后 /v1/health 200、静态面明确 404；PI_HUB_WEB_ROOT 指 dist 时静态面 200
    run_step "pack-install" 300 node "$HUB/scripts/check-pack-install.mjs"
    # 意图抽象（client-intent-r1 L2）：真源 docs/archive/client-intent-r1/INTENT.md ↔ 两端 `intent:I-x` 标记双向核对
    # + R1 方向/槽位一致 + R2 浮动槽位独占 + R4 折叠落点判据。缺 android 源码是 77（灰），不是 PASS。
    run_advisory_step "ui-intents" 180 node "$HUB/scripts/check-ui-intents.mjs" --root "$ROOT"
    # A6（platform-intent-r1）：web 模型层 19 文件 DOM-free + Node 无 DOM 导入 model.js；缺 packages/web ⇒ 77
    run_step "web-model-layer" 180 node "$HUB/scripts/check-web-model-layer.mjs" --root "$ROOT"
    run_step "web-model-layer:selftest" 180 node "$HUB/scripts/check-web-model-layer.mjs" --selftest
    # 桌面宽屏侧栏拖拽宽度（纯宽度钳制 + 静态接线）；只读 packages/web
    run_step "web-sidebar-resize" 120 node "$HUB/test/web-sidebar-resize.mjs"
    # B 级行为意图（platform-intent-r1）：A11 落点/标记窗口接线 + A12 入口基线棘轮（只减不增，超基线必红）+ A14 渲染层禁同名
    # 纯函数 + A15 不做格原因/日期与反向标记；A 级冻结表只读不改。原 4 处未抽象（B-5 web/B-6 android/
    # B-7 android/B-8 web）已抽离 ⇒ 默认运行即 ACCOUNT=0；未抽象标记默认必红（--allow-unabstracted 开关已删）。
    run_advisory_step "behavior-intents" 180 node "$HUB/scripts/check-behavior-intents.mjs" --root "$ROOT"
    run_step "behavior-intents:selftest" 180 node "$HUB/scripts/check-behavior-intents.mjs" --selftest
    # A7（platform-intent-r1 / PLAN-IMPL2）：server 侧平台 API 白名单隔离 —— src/**/*.mjs 剥注释后命中
    # child_process（spawn/spawnSync/execFile/execFileSync/exec/execSync）或 process.platform 的文件
    # 必须在 platform-boundary-whitelist-server.txt 登记（每条带理由）；白名单外命中 ⇒ FAIL（打印 file:line）。
    run_step "platform-boundary" 180 node "$HUB/scripts/check-platform-boundary.mjs" --side server --root "$ROOT"
    # A7-web（client-audit 03 L-W4..W7 / §4 规则 3）：web 侧平台 API 对称门 —— packages/web/*.js 剥注释后命中
    # navigator./window.matchMedia/ResizeObserver/MutationObserver/serviceWorker/history.* 的文件必须在
    # platform-boundary-whitelist-web.txt 登记（每条带理由）；白名单外命中 ⇒ FAIL（打印 file:line）。
    run_step "platform-boundary-web" 180 node "$HUB/scripts/check-platform-boundary.mjs" --side web --root "$ROOT"
    run_step "platform-boundary:selftest" 180 node "$HUB/scripts/check-platform-boundary.mjs" --selftest
    # client-audit 02 §7 通用防重复门：已收口公共符号全仓定义恰 1 处 + 待收口双写定义白名单（只减不增）+
    # 跨文件 ≥8 行重复窗口棘轮（web/android 基线只减不增）+ 平台旁路计数（web 剪贴板/window.confirm/prompt
    # 已清零保持 0；android 剪贴板平台 API 收口在 Clipboard.kt）+ --selftest 合成 suite 阴控
    run_step "reuse" 120 node "$HUB/scripts/check-reuse.mjs" --root "$ROOT"
    run_step "reuse:selftest" 180 node "$HUB/scripts/check-reuse.mjs" --selftest
    # 模块结构门（decouple-r3 lane W）：app.js ≤400、每模块 ≤800 行、无环/无孤儿/不 import 服务端；存量不许加豁免
    run_step "web-modules" 120 node "$HUB/test/web-modules.mjs"
    run_step "web-model-selection" 120 node "$HUB/test/web-model-selection.mjs"
    run_step "web-build" 180 node "$HUB/scripts/build-web.mjs" --check
    # B-37 摘录图片分享卡片（Node 假 Canvas 跑真实 share-card.js 渲染 + 阴控；不依赖浏览器）
    run_step "share-card-render" 120 node "$HUB/test/share-card-render.mjs"
    run_step "protocol-test" 120 node "$HUB/test/protocol.mjs"
    # 无 code 的 HttpError（dispatch-r15 P-PROTO）：客户端按 `error.code` 分支/本地化（i18n），
    # 新增 `new HttpError(status, message)` 不带 code 即红；update 相关按窄口径豁免，白名单必须写理由。
    run_step "error-codes" 120 node "$HUB/test/error-codes.mjs"
    run_step "error-codes:selftest" 180 node "$HUB/test/error-codes.mjs" --selftest
    # client-audit 04 E7/E8/E5：health.capabilities 能力协商 + 通用错误封装 retryable/retryAfterMs + Retry-After 头
    run_step "protocol-semantics" 180 node "$HUB/test/protocol-semantics.mjs"
    # 排队消息纯函数 + 服务端队列事务（queue-reorder-r1 Stage 0+1）：改序/切 kind 钳制/两遍对账/
    # per-session 锁/帧合并/回滚/disposition 校验，各自带 --selftest 坏样本（坏实现必红）。
    run_step "queue-ops" 120 node "$HUB/test/queue-ops.mjs"
    run_step "queue-ops:selftest" 120 node "$HUB/test/queue-ops.mjs" --selftest
    run_step "queue-move" 180 node "$HUB/test/queue-move.mjs"
    run_step "queue-move:selftest" 180 node "$HUB/test/queue-move.mjs" --selftest
    # 生成物漂移（decouple-r3 G6）：web 常量/lock、安卓常量/夹具快照/lock 必须与契约逐字节同步。
    # 之前只靠手工跑 `gen-protocol --check`，加夹具后安卓快照漂移无人发现（suite-triage-r1）。
    run_step "protocol-gen" 120 node "$HUB/scripts/gen-protocol.mjs" --check
    # 生成器正/阴控：篡改契约/生成物的共享常量必红、缺共享常量 rc=2（client-audit 02 R2）
    run_step "protocol-gen:selftest" 180 node "$HUB/scripts/gen-protocol.mjs" --selftest
    # 夹具覆盖与归属（decouple-r3 P / G5）：契约每条 errors[].code 必须有 errors/<code>.json 且
    # body.code/http 对得上；缺一条或改坏一条 ⇒ 这一行红。test/protocol.mjs 不跑它，所以单列。
    run_step "protocol-fixtures" 120 node "$PROTOCOL_DIR/fixtures.test.mjs"
    # 协议形状自证（packages/protocol 的 validate()/endpointPath() 坏样本）。它内部再 spawn 一次
    # protocol/fixtures.test.mjs —— 这里仍单列上面那行，是为了「夹具坏了」在门里有自己的红灯行。
    run_step "protocol-package-test" 120 node "$PROTOCOL_DIR/test.mjs"
    # web 侧消费夹具（decouple-r3 W2）：生成物常量 = 契约、事件/错误样本 ∈ EVENT_TYPES/ERROR_CODES、
    # 连接样本过真控制器（live/gap/comment-ping）。纯 Node，无浏览器。
    run_step "web-fixtures" 180 node "$HUB/test/web-fixtures.mjs"
    # web 端点路径消费（protocol-ui-unify-r1 C-W1）：web 源码不得残留契约端点路径字面量，
    # endpointPath 的 id/占位参数必须齐全不多（排除生成物/scripts/dist/协议实现文件与 sw.js）。
    run_step "web-protocol-paths" 180 node "$HUB/test/web-protocol-paths.mjs"
    run_step "web-protocol-paths:selftest" 180 node "$HUB/test/web-protocol-paths.mjs" --selftest
    # 输入缓冲区纯逻辑（贴底/草稿键/附件隔离）：不启浏览器，任何环境都该跑
    run_step "web-compose" 120 node "$HUB/test/web-compose.mjs"
    # client-audit 02 R1（W1-W3/W6）：宿主目录浏览器纯逻辑唯一（dir-browser.js）+ 剪贴板无旁路，静态门 + 临时副本阴控
    run_step "web-reuse" 120 node "$HUB/test/web-reuse.mjs"
    run_step "web-reuse:selftest" 180 node "$HUB/test/web-reuse.mjs" --selftest
    # 框架优先适配（clipboard 兜底 / 无障碍 / URL 输入 / 设置 chip / 弹层 Esc 焦点）+ 阴控
    run_step "web-framework-adapt" 180 node "$HUB/test/web-framework-adapt.mjs"
    run_step "web-framework-adapt:selftest" 240 node "$HUB/test/web-framework-adapt.mjs" --selftest
    # 平台惯例收尾（client-audit 02 R4 / 03 W7-W12）：pointerdown 统一、window.confirm/prompt 基线只减不增、
    # anchored-popup 唯一长按/外部销毁出口、原生 radio/checkbox + WAI-ARIA 候选 + 阴控
    run_step "web-platform-cleanup" 180 node "$HUB/test/web-platform-cleanup.mjs"
    run_step "web-platform-cleanup:selftest" 240 node "$HUB/test/web-platform-cleanup.mjs" --selftest
    # 弹层生命周期 + History 返回键语义（client-audit 02 R3/R4、03 W1-W4）：14 弹层单入口接线 + Esc/popstate 行为 + 阴控
    run_step "web-modal-history" 180 node "$HUB/test/web-modal-history.mjs"
    run_step "web-modal-history:selftest" 240 node "$HUB/test/web-modal-history.mjs" --selftest
    # 会话树、同会话回退及草稿保护（假 DOM / fetch）
    run_step "web-rewind" 120 node "$HUB/test/web-rewind.mjs"
    # 内容编辑草稿 P0（client-audit draft-semantics-p0）：message-edit/rewind-edit 跨刷新/跨会话恢复 + 独立 20 条配额 + 阴控
    run_step "web-draft-edits" 180 node "$HUB/test/web-draft-edits.mjs"
    run_step "web-draft-edits:selftest" 240 node "$HUB/test/web-draft-edits.mjs" --selftest
    run_step "web-attachments-cross" 240 node "$HUB/test/web-attachments-cross.mjs"
    run_step "web-attachments-cross:selftest" 240 node "$HUB/test/web-attachments-cross.mjs" --selftest
    # 网页「执行中发送」语义（r11-boot-steer 契约 B）：只读仓内 packages/web（旧兄弟仓 pi-hub-web 已移除）
    run_step "web-steer" 120 node "$HUB/test/web-steer.mjs"
    # i18n 基础层（dispatch-r15 W-I18N）：web 键表完整性（K1..K4）+ 硬编码 CJK 棘轮（R1）+ 运行时单测，各带 --selftest 阴控
    run_step "i18n-web" 180 node "$HUB/scripts/check-i18n.mjs" --web
    run_step "i18n-web:selftest" 180 node "$HUB/scripts/check-i18n.mjs" --web --selftest
    # 跨端 i18n 公共键目录（client-audit 02 R2 P2）：真源 fixtures/i18n ↔ web/android 键表逐字一致 + 阴控
    run_step "i18n-common" 120 node "$PROTOCOL_DIR/bin/check-i18n-common.mjs" --check
    run_step "i18n-common:selftest" 240 node "$PROTOCOL_DIR/bin/check-i18n-common.mjs" --selftest
    run_step "web-i18n" 180 node "$HUB/test/web-i18n.mjs"
    run_step "web-i18n:selftest" 180 node "$HUB/test/web-i18n.mjs" --selftest
    # 契约 diff 的判别力 + 相对上一发布 tag 的漂移（没有 tag ⇒ 77，不是 PASS）
    run_step "protocol-diff-test" 120 node "$PROTOCOL_DIR/diff.test.mjs"
    run_step "protocol-diff" 120 node "$HUB/scripts/check-protocol-diff.mjs"
    # 插件边界（repo-slim-r1 G2）：核心零直连 + 边界厚度/预算 + 旧入口薄壳（+ --selftest 三类坏样本）
    run_step "plugin-boundary" 120 node "$HUB/scripts/check-plugin-boundary.mjs"
    run_step "plugin-boundary:selftest" 240 node "$HUB/scripts/check-plugin-boundary.mjs" --selftest
    run_step "plugin-boundary-test" 180 node "$HUB/test/plugin-boundary.mjs"
    # 插件契约：装上的 core / mailbox 契约版本仍匹配 hub 消费面（声明为 latest/范围，单仓 checkout 也能跑）
    run_step "plugin-core-api" 180 node "$HUB/test/plugin-core-api.mjs"
    # UI 请求超时 fail-closed（BRIDGE-AUD）：到期主动回 cancelled:true + 过期 409，不 spawn，纯单测
    run_step "ui-confirm-timeout" 180 node "$HUB/test/ui-confirm-timeout.mjs"
    # ui_request masked/sensitive（T9 / 协议 1.22.0 additive）：web 假 DOM 渲染密码框 + 缺省明文 + 哨兵红线
    run_step "ui-request-masked" 120 node "$HUB/test/ui-request-masked.mjs"
    # T9 第二阶段：ui_request 回答端点 HTTP 安全断言（401/CSRF 403/非法体 400/未知 409/掩码哨兵/post-answer 不可重放）
    run_step "ui-answer-endpoint" 180 node "$HUB/test/ui-answer-endpoint.mjs"
    # attachment-cross-client-visibility-r1：图片材料化 + history/SSE attachments 投影 + 阴控
    run_step "attachments-cross" 180 node "$HUB/test/attachments-cross.mjs"
    run_step "attachments-cross:selftest" 180 node "$HUB/test/attachments-cross.mjs" --selftest
    # 会话子进程孤儿回收（P1 lane A）：detached 进程组回收 + 自然退出补杀 + hub 退出强制整组 + selftest 坏样本必红
    run_step "orphan-reap" 180 node "$HUB/test/orphan-reap.mjs"
    run_step "orphan-reap:selftest" 180 node "$HUB/test/orphan-reap.mjs" --selftest
    # 指针读侧纯函数 + 锁残骸口径（peek-mode-r1）：不启服务、不 spawn，任何环境都该跑
    run_step "session-owner" 180 node "$HUB/test/session-owner.mjs"
    # 相对 sessionFile 归一（2026-12-13 用户报：交接后原会话网页空白 = /history 退 RPC 超时）
    run_step "session-file-path" 120 node "$HUB/test/session-file-path.mjs"
    run_step "first-turn-model" 120 node "$HUB/test/first-turn-model.mjs"
    # install/uninstall 安装面（2026-12-14：此前不在门里，`PI_HUB_UPLOAD_DIR` 夹具泄漏红很久没人看见）
    run_step "install" 600 node "$HUB/test/install.mjs"
    # update-check 纯单测（当前版 notes 取自本机 CHANGELOG 段；v0.49.1 段落曾无 bullet 条目）
    run_step "update-check" 180 node "$HUB/test/update-check.mjs"
    # 服务端自动更新（开机 ExecStartPre / 首次 start 提醒 / 空闲调度 / web+protocol 随附版本）
    run_step "auto-update" 180 node "$HUB/test/auto-update.mjs"
    # 删除会话后「立刻读」必须读到真相（3 s 扫描缓存失效）：2026-12-13 用户报「删了列表还有它」
    run_step "web-delete" 180 node "$HUB/test/web-delete.mjs"
    # peek-mode-r1 的唯一行为面判据（viewer 不 spawn / 锁守卫与锁残骸 / 接管现读 / 409 ⇔ attach 同源）：
    # 自带 `_isolate.mjs` + 假 pi，不需要真 pi 二进制，所以进 fast 门。
    run_step "peek-mode" 300 node "$HUB/test/peek-mode.mjs"
    # `GET /v1/sessions?q=`（dispatch-r3 S1）：临时 config/session 目录 + 临时 hub，不碰生产，自带阴性控制
    run_step "sessions-query" 420 node "$HUB/test/sessions-query.mjs"
    # `GET /v1/sessions/search`（会话正文搜索，只增端点）：阳性/阴性控制/去重/排序/游标/预算/超大文件/输入卫生/限流/鉴权/旧 ?q= 不回归/冷热读数
    run_step "sessions-body-search" 420 node "$HUB/test/sessions-body-search.mjs"
    # `GET /v1/usage` 薄用量读数（automation-boundaries-r1）：纯函数 + 临时 hub + 夹具，成本配额给插件调度器消费
    run_step "usage" 180 node "$HUB/test/usage.mjs"
    # `boot:true` 保留位（B4 hub 瘦身后仍给 pi-taskboard 启动器用）：registry 透传 + env 只认布尔 true + 静态接线
    run_step "boot-flag" 120 node "$HUB/test/boot-flag.mjs"
    # 单会话扩展模式（Lane P additive `POST /v1/sessions {extensions:"all"|"none"}`）：none 仍加载 hub 自带扩展、
    # 非法值 400 invalid_session、attached 诚实不可控 + 4 类坏样本自证
    run_step "session-extensions" 180 node "$HUB/test/session-extensions.mjs"
    run_step "session-extensions:selftest" 300 node "$HUB/test/session-extensions.mjs" --selftest
    # 原生 pi 模型/网关配置读写（client-pi-config-r1）：脱敏摘要 + 网关 URL/key 写回（operator 门+CSRF+rev 乐观锁、
    # 未知键保留、0600+备份原子写、坏 JSON 不覆盖、符号链接 403、响应永不含 key 明文）+ selftest 变异必红
    run_step "pi-config" 240 node "$HUB/test/pi-config.mjs"
    run_step "pi-config:selftest" 300 node "$HUB/test/pi-config.mjs" --selftest
    # 消息意外终止/错误收尾投影（user-todo-20261222 R5）：四条投影透传 errorMessage + 空 content error 行不丢 + 删透传阴控必红
    run_step "termination" 240 node "$HUB/test/termination.mjs"
    run_step "termination:selftest" 300 node "$HUB/test/termination.mjs" --selftest
    # D22 Phase 3（D23 Q7/Q4）：POST /v1/sessions/:id/command 审计元数据（仅元数据、无参数原文/秘密）+ 窄令牌 sessionToken:false 回归
    run_step "command-audit" 240 node "$HUB/test/command-audit.mjs"
    # 会话窄令牌（PI_HUB_TOKEN）通用会话面：探活/建会话/prompt/abort/lease 正控 + 宽面 403 阴控 + 受限探活形状
    run_step "session-token" 180 node "$HUB/test/session-token.mjs"
    run_step "session-self-abort" 60 node "$HUB/test/session-self-abort.mjs"
    # `POST /v1/sessions` 幂等键（dup-session-send-r1）：同 auth+clientRequestId 短窗口去重，
    # 顺序/并发重复只建一次、不同 key 各自建、失败可重试；+ selftest 三组坏样本必红。
    run_step "session-create-idem" 120 node "$HUB/test/session-create-idem.mjs"
    run_step "session-create-idem:selftest" 180 node "$HUB/test/session-create-idem.mjs" --selftest
    # `POST /v1/sessions/:id/prompt` 短窗幂等键 clientMessageId（client-audit 04 E9）+ 阴控
    run_step "prompt-idem" 180 node "$HUB/test/prompt-idem.mjs"
    run_step "prompt-idem:selftest" 240 node "$HUB/test/prompt-idem.mjs" --selftest
    # 搜索态「命中工作区的会话行」有界补拉（dispatch-r3 W1）：纯函数 + 接线不变量，自带 --selftest 坏样本
    run_step "web-search-backfill" 180 node "$HUB/test/web-search-backfill.mjs"
    run_step "web-search-backfill:selftest" 180 node "$HUB/test/web-search-backfill.mjs" --selftest
    # 会话搜索（简单入口 scope 收窄 + 高级正文搜索面板）：search-hits.js 纯逻辑 + 高级面板接线不变量
    run_step "web-search-hits" 180 node "$HUB/test/web-search-hits.mjs"
    run_step "web-session-index" 180 node "$HUB/test/web-session-index.mjs"
    # 工作区自定义分组（workspace-groups-r1）：纯逻辑 + 接线 + --selftest 坏样本
    run_step "web-workspace-groups" 180 node "$HUB/test/web-workspace-groups.mjs"
    run_step "web-workspace-groups:selftest" 240 node "$HUB/test/web-workspace-groups.mjs" --selftest
    # 分组交互统一（user-todo-20261222-r2 R1）：气泡右键/长按锚定菜单 + 内联重命名 + 新建弹层只留表单
    run_step "web-group-menu" 180 node "$HUB/test/web-group-menu.mjs"
    run_step "web-group-menu:selftest" 240 node "$HUB/test/web-group-menu.mjs" --selftest
    # 宿主保活：active/parked 不回收，无待办的 settled 即时释放；旧 pi-auto 契约仍退役
    run_step "host-liveness" 60 node "$HUB/test/host-liveness.mjs"
    # A2 真实插件 liveness 夹具：按会话 provider（timer/bg/cancel/切会话/reload）+ lease 只 touch 负例
    run_step "plugin-liveness-fixture" 120 node "$HUB/test/plugin-liveness-fixture.mjs"
    run_step "hub-auto-liveness" 180 node "$HUB/test/hub-auto-liveness.mjs"
    run_step "hub-auto-liveness:selftest" 420 node "$HUB/test/hub-auto-liveness.mjs" --selftest
    # 判活回收 × 交棒血缘联动：active 不杀 / idle 兜底回收 / settled 即时释放 / 周期 reaper / handedOffTo + 阴控
    run_step "liveness-reclaim" 300 node "$HUB/test/liveness-reclaim.mjs"
    run_step "liveness-reclaim:selftest" 600 node "$HUB/test/liveness-reclaim.mjs" --selftest
    # 标题按首条 user 取；系统通知是否算聊过、重启是否恢复另判。
    run_step "session-title" 60 node "$HUB/test/session-title.mjs"
    run_step "empty-session" 180 node "$HUB/test/empty-session.mjs"
    run_step "empty-session:selftest" 300 node "$HUB/test/empty-session.mjs" --selftest
    # 会话状态唯一投影（session-ops-panel-r1 Phase 1）：真值表（working/parked/inactive/handedOff/closed/attached/external/empty）
    # + legacy liveness 与旧 livenessFor 逐例等价 + 3 类阴控（删 active / 删 handedOffTo 例外 / externalOwnerAlive 置 false）必红
    run_step "session-state" 180 node "$HUB/test/session-state.mjs"
    # 只读运维面板路径与权限边界（session-ops-panel-r1 Phase 1）：Q6 默认 403/只读开启 200/写 403、
    # Q7 三例 operator 门、web 面板降级与只读断言 + 2 类门禁阴控（放宽 requireOperator / requireAdminRead）必红
    run_step "ops-panel-readonly" 240 node "$HUB/test/ops-panel-readonly.mjs"
    # 会话不活跃标记（dispatch-r12 §1.1）：端点/持久化/行字段/清标记/planResume + 4 类坏样本
    run_step "session-rename" 300 node "$HUB/test/session-rename.mjs"
    run_step "session-inactive" 300 node "$HUB/test/session-inactive.mjs"
    run_step "session-inactive:selftest" 600 node "$HUB/test/session-inactive.mjs" --selftest
    # 外部主人（桌面/ taskboard headless）会话活跃投影：列表 / ?live=1 / workspaces / SSE 快照与状态转换
    run_step "external-live" 180 node "$HUB/test/external-live.mjs"
    # 会话流重连：有缺口时不回放，正常回放在 live 边界前，快照不占 seq。
    run_step "stream-gap" 120 node "$HUB/test/stream-gap.mjs"
    run_step "web-stream:selftest" 120 node "$HUB/test/web-stream.mjs" --selftest
    # 活跃工作区细粒度增量（additive SSE session_live / live_sessions）：真 SSE 广播 + 快照 + selftest
    run_step "session-live" 300 node "$HUB/test/session-live.mjs"
    run_step "session-live:selftest" 420 node "$HUB/test/session-live.mjs" --selftest
    # live 帧 updatedAt = 内容时间（2026-12-23 未读绿点复亮回归根因）：只读 RPC/lease 不刷新，真实内容事件才前进 + selftest 4 类坏样本
    run_step "live-content-time" 300 node "$HUB/test/live-content-time.mjs"
    run_step "live-content-time:selftest" 420 node "$HUB/test/live-content-time.mjs" --selftest
    # 全局 SSE `/v1/events`（dispatch-r13 S-LIVE）：无当前会话也收 session_live / live_sessions 快照 + per-session 兼容 + selftest
    run_step "global-events" 300 node "$HUB/test/global-events.mjs"
    run_step "global-events:selftest" 420 node "$HUB/test/global-events.mjs" --selftest
    run_step "web-live-status" 180 node "$HUB/test/web-live-status.mjs"
    run_step "web-live-status:selftest" 300 node "$HUB/test/web-live-status.mjs" --selftest
    # 最近活跃排序（绿色正式汇报才提升）+ 刷新按钮三排序/主机隔离索引对账（2026-12-23）
    run_step "web-recent-activity" 180 node "$HUB/test/web-recent-activity.mjs"
    # 会话删除广播（dispatch-r7 S1）：`DELETE ?delete=1` 成功后全局广播、`stop` 不广播；
    # 临时 hub + FakeSession（不 spawn pi），自带 --selftest 两类坏样本。
    run_step "session-deleted" 300 node "$HUB/test/session-deleted.mjs"
    run_step "session-deleted:selftest" 420 node "$HUB/test/session-deleted.mjs" --selftest
    # 回滚/树历史（hub-rewind-tree-r1 server lane）：
    #   `/tree <entryId>` 同会话原地换叶（假 live session，不 spawn pi；selftest 坏样本「改回 fork」）；
    #   历史按树活动路径（纯文件；selftest 坏样本「改回线性 / leaf 取错」）。
    run_step "rewind-tree" 180 node "$HUB/test/rewind-tree.mjs"
    run_step "rewind-tree:selftest" 300 node "$HUB/test/rewind-tree.mjs" --selftest
    # rewind-any-point-r1：`/tree <entryId>` 放开任意 entry（before/at 落点语义、幂等 unchanged、悬挂 toolCall
    #   warnings、/tree 进 withQueueLock）+ 非 live `/entries` 读会话文件（不 spawn）；selftest 3 类坏样
    #   （landing 语义恒 at / 非 live 退回空集 / tree 不持锁）必红
    # attach live-relay ingress + control 平面 + attach 读侧（HUB-CONTRACT §1/§6；临时目录 Unix socket 夹具，不 spawn pi）
    run_step "attach-relay" 240 node "$HUB/test/attach-relay.mjs"
    # 随 hub 吸收的 owner 侧 live relay 扩展（协议/发现/索引/客户端/rewind；Unix socket fake hub，不 spawn pi）
    run_step "live-relay" 300 node --test "$HUB/packages/live-relay/test"
    run_step "rewind-any-point" 180 node "$HUB/test/rewind-any-point.mjs"
    run_step "rewind-any-point:selftest" 420 node "$HUB/test/rewind-any-point.mjs" --selftest
    # `/tree` 换叶后的 live 回放窗口与顺序三元组计数（dispatch-r12 S3 / U6 根治）：
    #   ring 截断（换叶后旧分支帧不再回放、since=0 重连回放段为空、新帧 seq 接换叶后递增）+ spawn/resume 按
    #   活动路径种入 turnIndex/messageIndex + attach tailer 换叶感知（parentId 跳了）；selftest 5 类坏样本
    #   （旧形状/不清 ring/不重算计数/spawn 不种入/attach 不感知）
    run_step "rewind-live-ring" 240 node "$HUB/test/rewind-live-ring.mjs"
    run_step "rewind-live-ring:selftest" 480 node "$HUB/test/rewind-live-ring.mjs" --selftest
    run_step "history-tree" 120 node "$HUB/test/history-tree.mjs"
    run_step "history-tree:selftest" 180 node "$HUB/test/history-tree.mjs" --selftest
    # 子代理面板/只读页/steer（用户 2026-12-28 要求恢复）：fork 血缘归属 + 只读子会话 + steer 端点 + 面板口径
    run_step "subagents-fork-lineage" 180 node "$HUB/test/subagents-fork-lineage.mjs"
    run_step "subagents-fork-lineage:selftest" 300 node "$HUB/test/subagents-fork-lineage.mjs" --selftest
    # 跑法必须 `env -u PI_SUBAGENT_CHILD`（否则 pi-subagents 自禁用，命令表里没 `subagents-steer`）。
    run_step "subagent-steer" 420 env -u PI_SUBAGENT_CHILD node "$HUB/test/subagent-steer.mjs"
    run_step "subagent-steer:selftest" 900 env -u PI_SUBAGENT_CHILD node "$HUB/test/subagent-steer.mjs" --selftest
    run_step "subagents" 300 node "$HUB/test/subagents.mjs"
    run_step "subagents-child" 240 node "$HUB/test/subagents-child.mjs"
    run_step "web-subagent" 240 node "$HUB/test/web-subagent.mjs"
    # 管理面（重启/自更新/中断恢复）单测 + 路由端到端 + 阴控 —— 重启交接链同源
    run_step "admin" 420 node "$HUB/test/admin.mjs"
    run_step "restart-resume" 240 node "$HUB/test/restart-resume.mjs"
    step_contract_check
    ;;
esac

if [ "$MODE" = "all" ]; then
  run_step "decouple:selftest" 900 node "$HUB/scripts/check-decouple.mjs" --selftest
  run_step "compat:selftest" 600 node "$HUB/scripts/check-compat.mjs" --selftest
  run_step "pack-install:selftest" 600 node "$HUB/scripts/check-pack-install.mjs" --selftest
  run_step "web-routes" 300 node "$HUB/test/web-routes.mjs"
  run_step "web-surface" 300 node "$HUB/test/web-surface.mjs"
  run_step "web-build-test" 180 node "$HUB/test/web-build.mjs"
  run_step "web-auth" 300 node "$HUB/test/web-auth.mjs"
  # 首屏真渲染（v0.32.0 纯背景事故的回归门）：起真 server + 无头 Firefox；缺 Firefox ⇒ 77。
  run_step "web-render" 300 node "$HUB/test/web-render.mjs"
  run_step "web-preview-forward" 120 node "$HUB/test/web-preview-forward.mjs"
  # 输入缓冲区按会话隔离（ui-r19 R1）：真 Firefox + 真 DOM，缺 Firefox ⇒ 77
  run_step "web-drafts" 300 node "$HUB/test/web-drafts.mjs"
  run_step "web-drafts:selftest" 300 node "$HUB/test/web-drafts.mjs" --selftest
  # 新建会话「按一次没反应/必须按两次」（dispatch-r3 WN2）：真 Firefox + 真抽屉，缺 Firefox ⇒ 77
  run_step "web-new-session" 420 node "$HUB/test/web-new-session.mjs"
  run_step "web-new-session:selftest" 420 node "$HUB/test/web-new-session.mjs" --selftest
  # 工作区 cwd 文件系统联想 + 文件夹选择器：真 Firefox + 真 server，缺 Firefox ⇒ 77
  run_step "cli-ask-guard" 180 node "$HUB/test/cli-ask-guard.mjs"
  # maintenance-slim-r2 E-T10-6：稳定 CLI/配置/运维测试补进 --all（不放 --fast，避免拉长硬门）
  run_step "help-surface" 120 node "$HUB/test/help-surface.mjs"
  run_step "cli-serve" 300 node "$HUB/test/cli-serve.mjs"
  run_step "settings" 180 node "$HUB/test/settings.mjs"
  run_step "ops-maintenance" 60 node "$HUB/test/ops-maintenance.mjs"
  step_smoke
fi

if [ "$FAILS" -gt 0 ]; then
  echo "[gate] FAIL（mode=$MODE FAIL=$FAILS SKIP=$SKIPS ADVISORY=$ADVISORY）"
  exit 1
fi
if [ "$SKIPS" -gt 0 ]; then
  echo "[gate] SKIP（mode=$MODE FAIL=0 SKIP=$SKIPS ADVISORY=$ADVISORY；环境前提缺失，rc=77 不是通过）"
  exit 77
fi
echo "[gate] PASS（mode=$MODE FAIL=0 SKIP=0 ADVISORY=$ADVISORY）"
exit 0
