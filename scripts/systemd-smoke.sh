#!/usr/bin/env bash
# scripts/systemd-smoke.sh —— 真 systemd 用户单元冒烟（archive/cli-r2/PLAN.md 契约 B）。
#
# 为什么要有它：install/uninstall 的单测全用假 systemctl，真 systemd 语义（EnvironmentFile 是否
# 真的进进程环境、cgroup 能不能一次停干净、uninstall 是否按冻结口径只打印不删 unit）从来没被验过。
# T10/M2 起 install 用 --write-unit 写临时 unit，systemctl 动作（只针对临时单元名）仍由本脚本自己做。
#
# 它会**真的**安装 / 启用 / 启动 / 停止 / 卸载一个 systemd 用户单元，所以只在显式要求时跑：
#   PI_HUB_REAL_SYSTEMD=1 bash scripts/systemd-smoke.sh [--keep]
#
# 隔离与红线：
#   · 单元名 = pi-hub-smoke-<pid>-<rand>（不是 `pi-hub`），本脚本所有 systemctl 动作都只用这个变量；
#     你正在跑的 pi-hub 单元不在本脚本的 touch 范围内，连探测都不针对它。
#   · 配置目录 = 临时目录（PI_HUB_CONFIG_DIR），端口 = 随机空闲端口，不会碰到 ~/.config/pi-hub。
#   · finally（trap）无条件清掉自己创建的那个临时单元 + daemon-reload；失败也清，`--keep` 才留现场。
#   · 所有外部命令都套 `timeout -k`（系统级硬规则：外部命令不许无限等）。
set -uo pipefail

KEEP=0

usage() {
  cat <<'EOF'
用法: PI_HUB_REAL_SYSTEMD=1 bash scripts/systemd-smoke.sh [--keep]

真 systemd 用户单元冒烟：install --write-unit → daemon-reload → start → /v1/health →
hub.env 生效（systemctl --user show -p Environment）→ stop（端口无应答 + inactive）→
uninstall（T10 冻结口径：不删 unit、只打印手工步骤；token/settings 保留；临时 unit 由本脚本 trap 清理）。

  --keep   失败时保留现场（临时 unit 与配置目录不删），并打印怎么继续看
  -h|--help 打这段用法

隔离：临时单元名 pi-hub-smoke-<pid>-<rand>、临时 PI_HUB_CONFIG_DIR、随机空闲端口。
不碰你真实的 pi-hub 单元与 ~/.config/pi-hub（不会 stop / disable / 改它们）。
不设 PI_HUB_REAL_SYSTEMD=1 时只打这段用法并 exit 0（什么都不做）。
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --keep) KEEP=1; shift ;;
    *) echo "systemd-smoke: 不认识的参数 $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ "${PI_HUB_REAL_SYSTEMD:-}" != "1" ]; then
  echo "SKIP（需要 PI_HUB_REAL_SYSTEMD=1 与真实 user systemd）：未做任何 systemd 操作。"
  usage
  exit 0
fi

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
BIN=$ROOT/bin/pi-hub.mjs
UNIT_DIR=${PI_HUB_SYSTEMD_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user}

fails=0
pass() { printf 'PASS %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*"; fails=$((fails + 1)); }

# 每个外部命令都带 timeout：正常的 systemctl 都是亚秒级，卡住就早点报错。
sctl() { timeout -k 5 25 systemctl --user "$@"; }

# ---------- 前置：真的 user systemd 吗 ----------
if ! sctl show-environment >/dev/null 2>&1; then
  echo "SKIP（需要 PI_HUB_REAL_SYSTEMD=1 与真实 user systemd）：systemctl --user 不可用（没有 user session bus）" >&2
  exit 0
fi

WORK=$(mktemp -d "${TMPDIR:-/tmp}/pi-hub-smoke-XXXXXX")
export PI_HUB_CONFIG_DIR="$WORK/config"
export PI_HUB_NO_UPDATE_CHECK=1
export PI_HUB_UNIT_NAME="pi-hub-smoke-$$-$RANDOM"
UNIT=$PI_HUB_UNIT_NAME
BASE=$PI_HUB_CONFIG_DIR
mkdir -p "$BASE"
# token / settings 先放两份（uninstall 必须保留它们；不依赖 hub 首次启动去生成）。
printf 'smoke-token-%s\n' "$$" > "$BASE/token"
printf '{"maxLive":2}\n' > "$BASE/settings.json"
chmod 600 "$BASE/token" "$BASE/settings.json"
# 关键隔离：`install` 只往 hub.env 写 HOST/PORT，**不写 CONFIG_DIR**；不先把这一行塞进去，
# 临时单元会用 ~/.config/pi-hub 跑（读用户真 token、往用户 listen.json/interrupted.json 写）。
# hub.env 是 EnvironmentFile，未知键 `install` 会原样保留，所以先写再 install 就是最终内容。
printf 'PI_HUB_CONFIG_DIR=%s\n' "$BASE" > "$BASE/hub.env"
chmod 600 "$BASE/hub.env"
TOKEN=$(tr -d '\n' < "$BASE/token")

PORT=$(timeout -k 3 10 node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>console.log(p))})")
if ! [ "${PORT:-}" -gt 0 ] 2>/dev/null; then
  echo "FAIL 拿不到空闲端口" >&2
  rm -rf "$WORK"
  exit 1
fi

echo "# 临时单元 $UNIT.service（端口 $PORT，配置 $BASE）"

# ---------- 收尾：只清自己创建的东西 ----------
cleaned=0
cleanup() {
  [ "$cleaned" = "1" ] && return 0
  cleaned=1
  if [ "$KEEP" = "1" ] && [ "$fails" -gt 0 ]; then
    printf '# --keep：保留现场\n'
    printf '#   unit  = %s\n' "$UNIT_DIR/$UNIT.service"
    printf '#   cfg   = %s\n' "$BASE"
    printf '#   查看  = journalctl --user -u %s -n 30 --no-pager\n' "$UNIT.service"
    printf '#   清理  = systemctl --user disable --now %s.service; rm -f %s; systemctl --user daemon-reload\n' \
      "$UNIT" "$UNIT_DIR/$UNIT.service"
    return 0
  fi
  # 名字取自变量（pi-hub-smoke-*），与你真实的 pi-hub 单元无关。
  sctl disable --now "$UNIT.service" >/dev/null 2>&1
  sctl reset-failed "$UNIT.service" >/dev/null 2>&1
  rm -f "$UNIT_DIR/$UNIT.service"
  sctl daemon-reload >/dev/null 2>&1
  [ -d "$WORK" ] && rm -rf "$WORK"
  return 0
}
trap cleanup EXIT
trap 'fails=$((fails + 1)); exit 130' INT TERM

# 一次 /v1/health：拿到 200 + ok 就打印 JSON，否则 exit 1。
# /v1/health 也要 bearer token（401 = 端口上有 hub 但不认令牌），所以带 $BASE/token。
health_json() {
  timeout -k 3 8 node -e '
    const [port, token] = process.argv.slice(1);
    fetch(`http://127.0.0.1:${port}/v1/health`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    })
      .then((r) => r.json())
      .then((b) => { if (b && b.ok) { console.log(JSON.stringify(b)); process.exit(0); } process.exit(1); })
      .catch(() => process.exit(1));
  ' "$PORT" "$TOKEN"
}

# 端口上还有 hub 吗（有应答 = 有）。
port_answers() {
  timeout -k 3 8 node -e '
    fetch(`http://127.0.0.1:${process.argv[1]}/v1/health`, { signal: AbortSignal.timeout(1000) })
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  ' "$PORT"
}

# ---------- 1. install ----------
echo "── 1. install（$UNIT.service，hub.env 写 PI_HUB_PORT=$PORT）"
if timeout -k 5 120 node "$BIN" install --unit "$UNIT" --port "$PORT" --host 127.0.0.1 --write-unit >"$WORK/install.log" 2>&1; then
  pass "install 退出 0"
else
  fail "install 失败：$(tail -4 "$WORK/install.log" | tr '\n' ' ')"
fi
if [ -f "$UNIT_DIR/$UNIT.service" ]; then pass "unit 文件写进 $UNIT_DIR"; else
  fail "unit 文件不存在：$UNIT_DIR/$UNIT.service"; fi
if grep -q "^PI_HUB_PORT=$PORT$" "$BASE/hub.env" 2>/dev/null; then pass "hub.env 有 PI_HUB_PORT=$PORT"; else
  fail "hub.env 没有 PI_HUB_PORT=$PORT（$(tr '\n' ' ' <"$BASE/hub.env" 2>/dev/null)）"; fi
if [ "$fails" -gt 0 ]; then
  tail -20 "$WORK/install.log"
  exit 1
fi

# ---------- 2. daemon-reload → start → 轮询 health（≤20 s） ----------
echo "── 2. daemon-reload → start → /v1/health（≤20 s）"
sctl daemon-reload >"$WORK/reload.log" 2>&1 || fail "daemon-reload 失败：$(tail -2 "$WORK/reload.log" | tr '\n' ' ')"
sctl start "$UNIT.service" >"$WORK/start.log" 2>&1 || fail "systemctl start 失败：$(tail -2 "$WORK/start.log" | tr '\n' ' ')"

HEALTH=""
deadline=$((SECONDS + 20))
while [ "$SECONDS" -lt "$deadline" ]; do
  if HEALTH=$(health_json); then break; fi
  HEALTH=""
  sleep 0.3
done
if [ -n "$HEALTH" ]; then pass "/v1/health 应答"; else fail "20 s 内 /v1/health 没应答（journal 见下）"; fi

LISTEN_PORT=$(timeout -k 3 10 node -e 'try{const b=JSON.parse(process.argv[1]||"{}");console.log(b?.listen?.port ?? "")}catch{console.log("")}' "$HEALTH")
if [ "$LISTEN_PORT" = "$PORT" ]; then pass "health.listen.port = $PORT（hub.env 真的生效）"; else
  fail "health.listen.port = ${LISTEN_PORT:-?}（期望 $PORT）"; fi

# ---------- 3. hub.env 的值真的进了服务进程的环境 ----------
# 注意（systemd 259 实测）：`show -p Environment` 只列 unit 自己的 `Environment=`，**不含**
# `EnvironmentFile=` 的内容（本机老 unit 是手写的 Environment=，所以那里能看到 —— 别被骗）。
# 所以三件一起验：EnvironmentFiles 指向我们的临时 hub.env；`show -p Environment` 若带了值就直接认；
# 不带就读服务进程自己的 /proc/<MainPID>/environ（systemd 合并 EnvironmentFile 的结果）。
echo "── 3. hub.env 生效（EnvironmentFiles / 进程环境）"
ENV_FILES=$(sctl show "$UNIT.service" -p EnvironmentFiles 2>/dev/null)
case "$ENV_FILES" in
  *"$BASE/hub.env"*) pass "EnvironmentFiles 指向临时 hub.env" ;;
  *) fail "EnvironmentFiles 没指向 $BASE/hub.env：${ENV_FILES:-（空）}" ;;
esac
ENV_SHOW=$(sctl show "$UNIT.service" -p Environment 2>/dev/null)
MAIN_PID=$(sctl show "$UNIT.service" -p MainPID --value 2>/dev/null)
PROC_ENV=""
if [ "${MAIN_PID:-0}" -gt 0 ] 2>/dev/null && [ -r "/proc/$MAIN_PID/environ" ]; then
  PROC_ENV=$(tr '\0' '\n' < "/proc/$MAIN_PID/environ")
fi
for want in "PI_HUB_PORT=$PORT" "PI_HUB_CONFIG_DIR=$BASE"; do
  case "$ENV_SHOW" in
    *"$want"*) pass "Environment 里可见 $want（EnvironmentFile 生效）"; continue ;;
  esac
  case "$PROC_ENV" in
    *"$want"*) pass "服务进程环境（/proc/$MAIN_PID/environ）里有 $want（EnvironmentFile 生效）"; continue ;;
  esac
  fail "进程环境里看不到 $want（show：${ENV_SHOW:-（空）}）"
done

# ---------- 4. stop：端口无应答 + is-active=inactive ----------
echo "── 4. stop"
if sctl stop "$UNIT.service" >"$WORK/stop.log" 2>&1; then pass "systemctl stop 退出 0"; else
  fail "systemctl stop 失败：$(tail -2 "$WORK/stop.log" | tr '\n' ' ')"; fi
down=0
for _ in $(seq 1 25); do
  if ! port_answers; then down=1; break; fi
  sleep 0.2
done
[ "$down" = "1" ] && pass "stop 后端口 $PORT 无应答" || fail "stop 后端口 $PORT 仍在应答"
ACTIVE=$(sctl is-active "$UNIT.service" 2>/dev/null || true)
if [ "${ACTIVE:-}" = "inactive" ]; then pass "is-active=inactive"; else fail "is-active=${ACTIVE:-?}（期望 inactive）"; fi

# ---------- 5. uninstall（T10 冻结口径）：不删 unit、只打印手工步骤；token/settings 保留 ----------
echo "── 5. uninstall（冻结口径：不删 unit）"
if timeout -k 5 90 node "$BIN" uninstall --unit "$UNIT" >"$WORK/uninstall.log" 2>&1; then
  pass "uninstall 退出 0"
else
  fail "uninstall 失败：$(tail -4 "$WORK/uninstall.log" | tr '\n' ' ')"
fi
if [ -f "$UNIT_DIR/$UNIT.service" ]; then
  pass "uninstall 不删 unit（冻结口径：只打印手工步骤；临时 unit 由 trap 清理）"
else
  fail "uninstall 删了 unit 文件（冻结口径下不该删）：$UNIT_DIR/$UNIT.service"
fi
if grep -q "systemctl --user disable --now $UNIT.service" "$WORK/uninstall.log" 2>/dev/null; then
  pass "uninstall 打印手工 disable 步骤"
else
  fail "uninstall 没打印手工 disable 步骤"
fi
if [ -f "$BASE/token" ]; then pass "token 保留"; else fail "token 被删了（uninstall 不该碰凭据）"; fi
if [ -f "$BASE/settings.json" ]; then pass "settings.json 保留"; else fail "settings.json 被删了"; fi

# ---------- 结论 ----------
echo
if [ "$fails" -gt 0 ]; then
  echo "失败：$fails 项；journal（$UNIT.service）末 30 行："
  timeout -k 3 20 journalctl --user -u "$UNIT.service" -n 30 --no-pager 2>&1 | tail -30
  echo "RESULT: FAIL（$fails 项）"
  exit 1
fi
echo "RESULT: PASS（真 systemd 用户单元冒烟）"
exit 0
