#!/usr/bin/env bash
# pi-hub 保活看门狗（systemd user timer `pi-hub-watchdog.timer` 每 60s 拉起一次，oneshot）。
# 口径照 ~/litellm/watchdog.sh，对象换成 pi-hub 的前门 + blue/green：
#
#   1. **前门 :6768 必须由 systemd 管着**。端口有人监听但不是 `pi-hub-front.service` 的 MainPID
#      ⇒ 「6768 被手工进程占着」：只报日志 + 提示接管（`pi-hub stop --port <N>` 之后再 start 单元），
#      **不去杀它，也不跟它抢端口**（start 只会 EADDRINUSE）。2026-12-10 事故后接管 6768 的
#      `pi-hub start --port 6768` 就长这样（pid 742212，ptyxis scope）。
#   2. 探活 **active 色的 /v1/health**（端口在、进程卡死也算死）：unit 活着但 health 不应答 ⇒ restart。
#   3. 单元处于 failed / 被 start-limit 挡住时先 `reset-failed` 再 `start`（否则「二进制修好了但单元
#      卡在 failed」会一直没人管）。
#   4. 连续失败 3 次 ⇒ 告警 + 冷却 15 分钟，别把整机拖垮（litellm 那边 10-26 曾连崩 3872 次）。
#   5. health 通但单元非 active（端口被手工实例占着）⇒ 让 systemd 重新接管。
#
# 退出码恒为 0（oneshot 单元 + timer：看门狗自己失败不该让探活停摆）；异常写日志。
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$HERE/lib.sh"

# D32：热更新默认启用；显式 0/false/off 才停用（oneshot 恒 0）。
case "${PI_HUB_ENABLE_FROZEN_HOTUPDATE:-}" in
	0|false|off|FALSE|OFF) exit 0 ;;
esac

STATE_DIR="${PI_HUB_WATCHDOG_STATE:-$HOME/.local/share/pi-hub-watchdog}"
LOG="$STATE_DIR/watchdog.log"
LOG_MAX=$((2 * 1024 * 1024))
COLOUR="$(current)"
COLOUR_UNIT="${UNIT_PREFIX}${COLOUR}"

mkdir -p "$STATE_DIR"
umask 022

# ---------- 日志（>2MB 自轮转，保留一份） ----------
if [ -f "$LOG" ] && [ "$(stat -c %s "$LOG" 2>/dev/null || echo 0)" -gt "$LOG_MAX" ]; then
	mv -f "$LOG" "$LOG.1"
fi
log() { printf '%s %s\n' "$(date '+%F %T')" "$*" >>"$LOG"; }

getnum() { [ -f "$STATE_DIR/$1" ] && cat "$STATE_DIR/$1" 2>/dev/null || echo 0; }
setnum() { printf '%s\n' "$2" >"$STATE_DIR/$1"; }

notify() { # $1=级别 $2=正文
	log "ALERT[$1] $2"
	if command -v notify-send >/dev/null 2>&1 && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
		notify-send -u critical "pi-hub 看门狗" "$2" >/dev/null 2>&1 || true
	fi
}

unit_active() { [ "$("$SYSTEMCTL" --user is-active "$1" 2>/dev/null)" = "active" ]; }
# 200 = 一切正常；401 = 进程在应答但 token 不匹配（端口活着 ⇒ 不算死）。
health_code_of() { local pr; pr=$(probe "$1"); health_code "$pr"; }
healthy() { case "$(health_code_of "$1")" in 200|401) return 0 ;; *) return 1 ;; esac; }

# 一次失败收尾：连续失败计数、3 次进冷却并告警。
count_failure() { # $1=说明
	local fails
	fails=$(( $(getnum consec_fail) + 1 ))
	setnum consec_fail "$fails"
	log "失败（连续第 $fails 次）：$1"
	if [ "$fails" -ge 3 ]; then
		if [ "$(getnum notified)" -ne 1 ]; then
			notify crit "连续 $fails 次恢复失败（$1），进入 15 分钟冷却，请人工介入。最近日志：$LOG"
			setnum notified 1
		fi
		setnum cooldown_until "$(( $(date +%s) + 900 ))"
	fi
	{
		echo "----- $(date '+%F %T') 现场快照 -----"
		"$SYSTEMCTL" --user status "$FRONT_UNIT" "${COLOUR_UNIT}" --no-pager -n 5 2>&1 | head -30
		printf 'ACTIVE=%s front_listener=%s front_MainPID=%s\n' "${COLOUR:-<unset>}" \
			"$(listener_pid "$FRONT_PORT")" "$(unit_main_pid "$FRONT_UNIT")"
	} >>"$STATE_DIR/incidents.log"
}

# 起一个单元（先 reset-failed 清 start-limit，否则 start 直接失败），再等它真的 active。
start_unit() {
	"$SYSTEMCTL" --user reset-failed "$1" >/dev/null 2>&1 || true
	"$SYSTEMCTL" --user start "$1" >/dev/null 2>&1 || true
	for _ in 1 2 3 4 5 6; do
		sleep 2
		unit_active "$1" && return 0
	done
	return 1
}

NOW="$(date +%s)"
cool="$(getnum cooldown_until)"
if [ "$cool" -gt "$NOW" ]; then
	log "cooldown 中（剩余 $((cool - NOW))s），跳过"
	exit 0
fi

# 切换/更新进行中（switch.sh flock、runHotUpdate/CLI update.lock 写活 pid）：不抢占、不重启，等它自己收尾。
SWITCH_LOCK="$BG_DIR/.switch.lock"
for lockf in "$SWITCH_LOCK" "$CFG_DIR/update.lock"; do
	[ -e "$lockf" ] || continue
	if [ -s "$lockf" ] && command -v flock >/dev/null 2>&1 && ! flock -n "$lockf" -c true 2>/dev/null; then
		log "切换/更新进行中（$lockf flock 锁），跳过探活/重启"
		exit 0
	fi
	if lock_pid_alive "$lockf"; then
		log "切换/更新进行中（$lockf pid $(pid_in_lock "$lockf")），跳过探活/重启"
		exit 0
	fi
done

# ---------- 1. 前门 :6768 的归属 ----------
front_main="$(unit_main_pid "$FRONT_UNIT")"
front_listen="$(listener_pid "$FRONT_PORT")"
: "${front_main:=0}"
if [ -z "${front_listen:-}" ]; then
	if unit_active "$FRONT_UNIT"; then
		log "前门单元 active 但 :$FRONT_PORT 没有监听 ⇒ 重启 $FRONT_UNIT"
		"$SYSTEMCTL" --user restart "$FRONT_UNIT" >/dev/null 2>&1 || true
		sleep 2
		front_listen="$(listener_pid "$FRONT_PORT")"
		[ -n "${front_listen:-}" ] || { count_failure "前门重启后 :$FRONT_PORT 仍无监听"; exit 0; }
	else
		log "前门没在跑（:${FRONT_PORT} 空），起 $FRONT_UNIT"
		start_unit "$FRONT_UNIT" || { count_failure "$FRONT_UNIT 起不来"; exit 0; }
		front_listen="$(listener_pid "$FRONT_PORT")"
	fi
elif [ "$front_main" != "0" ] && [ "${front_listen:-}" = "$front_main" ]; then
	: # 正常：:6768 的监听者就是 systemd 的主进程
elif [ "$front_main" = "0" ]; then
	# 端口有人听，但单元根本没有 MainPID ⇒ 有人在 systemd 之外起了实例占着 6768。
	log "端口 :$FRONT_PORT 被手工进程占着（occupied by non-systemd pid ${front_listen:-?}；$FRONT_UNIT 无 MainPID）"
	log "  提示接管：先确认那是临时实例再停它（pi-hub stop --port $FRONT_PORT），然后 $SYSTEMCTL --user start $FRONT_UNIT"
	log "  不要 kill 通配/按端口扫 pid：2026-12-10 生产 hub 就是这么被误杀的"
	count_failure ":$FRONT_PORT 被非 systemd 进程占着（pid ${front_listen:-?}）"
	exit 0
else
	log "端口 :$FRONT_PORT 的监听者(${front_listen:-?}) 不是 $FRONT_UNIT 的 MainPID($front_main) ⇒ 有另一个实例抢到了前门"
	count_failure ":$FRONT_PORT 监听者与 systemd MainPID 不一致"
	exit 0
fi

# ---------- 2. active 色 ----------
if [ -z "$COLOUR" ]; then
	log "ACTIVE 文件没内容（$ACTIVE）—— 前门会拒绝所有新连接，按失败处理"
	count_failure "ACTIVE 未设置"
	exit 0
fi

if healthy "$COLOUR"; then
	if unit_active "$COLOUR_UNIT"; then
		[ "$(getnum consec_fail)" -ne 0 ] && { setnum consec_fail 0; log "恢复正常（累计失败已清零）"; }
		[ "$(getnum notified)" -ne 0 ] && setnum notified 0
		exit 0
	fi
	# 端口健康但单元非 active：手工实例占着这个色 ⇒ 让 systemd 接管（与 litellm 同口径）
	log "$COLOUR 端口 $(port_of "$COLOUR") 健康但单元非 active（state=$("$SYSTEMCTL" --user is-active "$COLOUR_UNIT" 2>/dev/null)），让 systemd 接管"
	if start_unit "$COLOUR_UNIT" && healthy "$COLOUR"; then
		log "已由 systemd 接管 $COLOUR_UNIT，健康"
		setnum consec_fail 0
		exit 0
	fi
	log "接管 $COLOUR_UNIT 后仍不健康，继续走失败流程"
fi

# ---------- 3. 恢复：先看另一色是否仍健康（可回退上一可用版本）；不反复抢占/重启 ----------
OTHER=$([ "$COLOUR" = "blue" ] && echo green || echo blue)
rollback_ok=0
if unit_active "${UNIT_PREFIX}${OTHER}"; then
	other_pr=$(probe "$OTHER"); other_code=$(health_code "$other_pr")
	if [ "$other_code" = "200" ] || [ "$other_code" = "401" ]; then rollback_ok=1; fi
fi
if [ "$rollback_ok" = 1 ]; then
	last_rb="$(getnum last_rollback)"
	if [ $(( NOW - last_rb )) -lt 900 ]; then
		log "active=$COLOUR 不健康，$OTHER 健康但 15 分钟冷却中：不反复抢占/重启，等人工或下次探活"
		exit 0
	fi
	log "active=$COLOUR 探活失败（unit state=$("$SYSTEMCTL" --user is-active "$COLOUR_UNIT" 2>/dev/null)）；$OTHER 健康 → 恢复 ACTIVE=$OTHER（不重启不抢占）"
	printf '%s\n' "$OTHER" >"$ACTIVE.tmp" && mv "$ACTIVE.tmp" "$ACTIVE"
	setnum last_rollback "$NOW"
	setnum consec_fail 0
	setnum notified 0
	log "已恢复 ACTIVE=$OTHER；后续由下一轮探活确认"
	exit 0
fi

state="$("$SYSTEMCTL" --user is-active "$COLOUR_UNIT" 2>/dev/null)"
log "探活失败（colour=$COLOUR unit=$COLOUR_UNIT state=${state:-unknown} port=$(port_of "$COLOUR")），执行恢复"
"$SYSTEMCTL" --user reset-failed "$COLOUR_UNIT" >/dev/null 2>&1 || true
if [ "$state" = "active" ]; then
	"$SYSTEMCTL" --user restart "$COLOUR_UNIT" >/dev/null 2>&1 || true # 假活（进程在、端口不应答）
else
	"$SYSTEMCTL" --user start "$COLOUR_UNIT" >/dev/null 2>&1 || true
fi

for _ in 1 2 3 4 5 6; do
	sleep 5
	if healthy "$COLOUR"; then
		log "重启成功，$COLOUR 健康"
		setnum consec_fail 0
		setnum notified 0
		exit 0
	fi
done

count_failure "$COLOUR_UNIT 重启后仍不健康"
exit 0
