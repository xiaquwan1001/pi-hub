#!/usr/bin/env bash
# pi-hub 热更新切换：把 127.0.0.1:6768（pi-hub-front 前门）指向另一个颜色，不断在途流。
#
#   switch.sh --status                 # 当前色 / 两色 health+版本 / ss 在途连接 / 前门状态
#   switch.sh                          # 起空闲色 → 断言 /v1/health 的 version → 翻 ACTIVE → 排空 → 停旧色
#   switch.sh --colour blue            # 强制切到某个色
#   switch.sh --drain 300              # 旧色在途连接最多等 300s（默认 180）
#   switch.sh --dry-run                # 只打印将执行的命令，不做任何动作
#   switch.sh --expect-version <ver>   # 显式指定「期望版本」（默认读 pi-hub/package.json）
#
# 为什么不会断流：`pi-hub-front` 在 **accept 时**读一次 `$BG_DIR/ACTIVE` 并把这条连接终生绑到那个
# 后端（语义照抄 ~/litellm/bluegreen/proxy.py）⇒ 翻文件只影响新连接，在途 SSE 继续由旧色答完。
# 旧色什么时候停：等在旧色端口上的 established 连接归零，或 `--drain` 到点（到点后仍然停——v1 的
# 边界，见 docs/archive/r8-hub-stability/HOTUPDATE-REPORT.md §3）。
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# 颜色↔端口 / ACTIVE / token / health / ss 的口径只有一份，见 lib.sh（watchdog.sh 用同一份）。
# shellcheck source=lib.sh
source "$HERE/lib.sh"

DRY_RUN=0
DRAIN="${PI_HUB_SWITCH_DRAIN:-180}"
FORCE_COLOUR=""
EXPECT_VERSION="${PI_HUB_EXPECT_VERSION:-}"

log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
die() { log "ERROR: $*"; exit 1; }
# 所有会改状态或等状态的命令都过这里：dry-run 只打印，不执行。
run() {
	if [ "$DRY_RUN" = 1 ]; then printf '[dry-run] %s\n' "$*"; return 0; fi
	"$@"
}
note() { if [ "$DRY_RUN" = 1 ]; then printf '[dry-run] %s\n' "$*"; else log "$*"; fi; }

expected_version() {
	if [ -n "$EXPECT_VERSION" ]; then printf '%s' "$EXPECT_VERSION"; return; fi
	[ -f "$HUB_ROOT/package.json" ] && sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$HUB_ROOT/package.json" | head -1
}

status() {
	local colour; colour=$(current)
	printf 'active colour : %s\n' "${colour:-<unset>}"
	printf 'ACTIVE file   : %s\n' "$ACTIVE"
	local x state pr code ver
	for x in blue green; do
		state=$(unit_state "$x")
		# 非 active 的色不接流量，探它没意义（且空端口 SYN 会让 status 变慢）
		if [ "$state" = "active" ]; then pr=$(probe "$x"); code=$(health_code "$pr"); ver=$(health_version "$pr"); else code="-"; ver="-"; fi
		printf '%-6s port %-5s unit %-9s health %-4s version %-9s conns %s\n' \
			"$x" "$(port_of "$x")" "${state:-unknown}" "$code" "${ver:-?}" "$(conns "$x")"
	done
	local front_state
	front_state=$("$SYSTEMCTL" --user is-active "$FRONT_UNIT" 2>/dev/null || echo unknown)
	printf 'front  :%s unit %-9s %s\n' "$FRONT_PORT" "${front_state:-unknown}" \
		"→ ${colour:-<unset>}"
	# 前门必须由 systemd 管着；否则 「热更新不断流」退化成手工进程，崩了没人拉起。
	local main snap
	main=$("$SYSTEMCTL" --user show "$FRONT_UNIT" -p MainPID --value 2>/dev/null || echo 0)
	snap=$(ss -ltnpH "sport = :$FRONT_PORT" 2>/dev/null | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -1)
	if [ -n "${main:-}" ] && [ "${main:-0}" != "0" ] && [ "${main:-0}" = "${snap:-}" ]; then
		printf 'front pid     : %s (systemd MainPID，托管一致)\n' "$main"
	else
		printf 'front pid     : listener=%s systemd-MainPID=%s ⇒ 不托管（看门狗会报）\n' "${snap:-none}" "${main:-0}"
	fi
}

while [ $# -gt 0 ]; do
	case "$1" in
		--status) status; exit 0 ;;
		--drain) DRAIN="${2:?--drain needs seconds}"; shift 2 ;;
		--colour) FORCE_COLOUR="${2:?--colour needs blue|green}"; shift 2 ;;
		--expect-version) EXPECT_VERSION="${2:?--expect-version needs a value}"; shift 2 ;;
		--dry-run) DRY_RUN=1; shift ;;
		-h|--help) sed -n '2,20p' "$0"; exit 0 ;;
		*) echo "switch.sh: unknown argument $1" >&2; exit 2 ;;
	esac
done

case "$FORCE_COLOUR" in ""|blue|green) ;; *) die "--colour 只接受 blue|green（收到 $FORCE_COLOUR）" ;; esac

# D32：热更新默认启用；显式 0/false/off 才停用（--help/--status 始终可用）。
case "${PI_HUB_ENABLE_FROZEN_HOTUPDATE:-}" in
	0|false|off|FALSE|OFF) die "blue/green 热更新已显式停用（PI_HUB_ENABLE_FROZEN_HOTUPDATE=0）" ;;
esac

if [ "$DRY_RUN" != 1 ]; then
	mkdir -p "$BG_DIR"
	# 统一互斥：先拿 flock（不截断旧内容），再核对 .switch.lock / update.lock 里的活 pid；
	# 与 runHotUpdate（JS 原子写 pid 锁）互斥，不靠时间抢活锁。
	command -v flock >/dev/null 2>&1 || die "缺少 flock，无法保证切换互斥"
	if lock_pid_alive "$CFG_DIR/update.lock"; then
		die "更新/安装正在进行（$CFG_DIR/update.lock pid $(pid_in_lock "$CFG_DIR/update.lock")）"
	fi
	exec 9>>"$BG_DIR/.switch.lock"
	flock -n 9 || die "另一个 switch.sh 正在跑（$BG_DIR/.switch.lock）"
	existing_pid=$(pid_in_lock "$BG_DIR/.switch.lock")
	if [ -n "$existing_pid" ] && [ "$existing_pid" != "$$" ] && kill -0 "$existing_pid" 2>/dev/null; then
		die "另一个热切换/runHotUpdate 正在进行（$BG_DIR/.switch.lock pid $existing_pid）"
	fi
	printf '%s\n' "$$" >"$BG_DIR/.switch.lock"
	if lock_pid_alive "$CFG_DIR/update.lock"; then
		# 不在失败路径留下我们自己新建的空/临时锁文件。
		if [ "$(pid_in_lock "$BG_DIR/.switch.lock")" = "$$" ]; then rm -f "$BG_DIR/.switch.lock"; fi
		die "更新/安装正在进行（$CFG_DIR/update.lock pid $(pid_in_lock "$CFG_DIR/update.lock")）"
	fi
fi

# ---------- 0. 共享配置恢复态/自动更新 boot 守卫（不得用共享配置起候选触发恢复/代管） ----------
if pending_recovery_state; then
	die "共享配置存在未完成的重启/更新恢复状态：拒绝起候选触发恢复/代管（先处理 pending 重启/更新）"
fi
if auto_update_boot_enabled; then
	die "主机开启自动更新 boot：拒绝用共享单元起候选（ExecStartPre 会触发自动安装/代管）"
fi

# 服务管理只允许显式受信 runner；缺失时失败关闭（不偷偷退回其它命令）。
command -v "$SYSTEMCTL" >/dev/null 2>&1 || die "缺少服务管理命令（$SYSTEMCTL），拒绝热切换"

# ---------- 1. 前门必须在 ----------
if [ "$("$SYSTEMCTL" --user is-active "$FRONT_UNIT" 2>/dev/null || true)" != "active" ]; then
	note "起前门 systemctl --user start $FRONT_UNIT（:${FRONT_PORT}）"
	run "$SYSTEMCTL" --user start "$FRONT_UNIT"
	run sleep 1
fi

# ---------- 1. 目标色 ----------
OLD="$(current)"
TARGET="$FORCE_COLOUR"
if [ -z "$TARGET" ]; then
	TARGET=$([ "$OLD" = "blue" ] && echo green || echo blue)
fi
if [ -n "$OLD" ] && [ "$TARGET" = "$OLD" ]; then
	log "$TARGET 已经是 active；无需切换"
	[ "$DRY_RUN" = 1 ] || status
	exit 0
fi
EXPECT="$(expected_version)"
[ -n "$EXPECT" ] || die "不知道期望版本：给 --expect-version，或让 $HUB_ROOT/package.json 可读（断言 version 的这步不能省）"

# ---------- 1.5 备用色必须可用且未被占用（先验证，再动任何单元/进程） ----------
# 结论只来自独立内核证据（/proc/net/tcp+tcp6 监听/established 分列）与显式受信 runner 的严格
# inactive；读不到/未知/错码一律延后，绝不向归属不明端口发鉴权探针。
if [ "$DRY_RUN" != 1 ]; then
	target_port=$(port_of "$TARGET")
	[ -n "$target_port" ] || die "备用色 $TARGET 端口未知：拒绝改动"
	proc_counts=$(proc_port_counts "$target_port")
	if [ "$proc_counts" = "unknown" ]; then
		die "备用色 $TARGET 端口 $target_port 连接表不可读（/proc/net/tcp+tcp6）：未知状态，拒绝改动"
	fi
	read -r target_listening target_established <<<"$proc_counts"
	if [ "${target_listening:-}" != "0" ]; then
		die "备用色 $TARGET 端口 $target_port 已有监听（listening=$target_listening）：归属不明，拒绝改动"
	fi
	if [ "${target_established:-}" != "0" ]; then
		die "备用色 $TARGET 端口 $target_port 仍有连接（established=$target_established）：拒绝改动"
	fi
	if [ -f "$BG_DIR/$TARGET.pid" ]; then
		target_pid=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$BG_DIR/$TARGET.pid" | head -1)
		if [ -n "${target_pid:-}" ] && kill -0 "$target_pid" 2>/dev/null; then
			die "备用色 $TARGET 仍有存活 pidfile 进程（pid=$target_pid）：归属不明，拒绝改动"
		fi
	fi
	if ! unit_strictly_inactive "$TARGET"; then
		die "备用色 $TARGET 单元状态不可确认 inactive（仅接受 is-active=inactive 且退出码 3）：拒绝改动"
	fi
fi

# ---------- 2. 起空闲色 ----------
log "起 ${UNIT_PREFIX}${TARGET}（端口 $(port_of "$TARGET")，期望版本 $EXPECT）"
STARTED_TARGET=0
if [ "$DRY_RUN" = 1 ]; then
	printf '[dry-run] %s --user reset-failed %s\n' "$SYSTEMCTL" "${UNIT_PREFIX}${TARGET}"
	printf '[dry-run] %s --user start %s\n' "$SYSTEMCTL" "${UNIT_PREFIX}${TARGET}"
else
	"$SYSTEMCTL" --user reset-failed "${UNIT_PREFIX}${TARGET}" >/dev/null 2>&1 || true
	if "$SYSTEMCTL" --user start "${UNIT_PREFIX}${TARGET}"; then
		STARTED_TARGET=1
	else
		die "起 ${UNIT_PREFIX}${TARGET} 失败；未翻转 ACTIVE"
	fi
fi

# ---------- 3. 健康 + 版本断言（不一致就不翻） ----------
if [ "$DRY_RUN" = 1 ]; then
	printf '[dry-run] curl -s -m 4 -H "authorization: Bearer ***" http://127.0.0.1:%s/v1/health  # 断言 HTTP 200 且 "version" == %s\n' "$(port_of "$TARGET")" "$EXPECT"
else
	ok=0
	for i in $(seq 1 "${HEALTH_TRIES:-40}"); do
		pr=$(probe "$TARGET"); code=$(health_code "$pr"); ver=$(health_version "$pr")
		if [ "$code" = "200" ] && [ "$ver" = "$EXPECT" ]; then ok=1; break; fi
		if [ "$i" = 1 ] || [ $((i % 5)) -eq 0 ]; then
			log "等 $TARGET 就绪：health=$code version=${ver:-?}（期望 $EXPECT）${HEALTH_HINT:-}"
		fi
		sleep "${HEALTH_INTERVAL:-2}"
	done
	if [ "$ok" != 1 ]; then
		hint=""
		[ -z "${TOKEN:-}" ] && hint="（$CFG_DIR/token 不存在：/v1/health 要鉴权，补上令牌或 PI_HUB_CONFIG_DIR）"
		log "候选 $TARGET 未就绪（$code/${ver:-?}）：停止本次起的候选，保留旧色"
		if [ "$STARTED_TARGET" = 1 ]; then
			"$SYSTEMCTL" --user stop "${UNIT_PREFIX}${TARGET}" >/dev/null 2>&1 || true
		fi
		die "$TARGET 没有变成 health=200 + version=$EXPECT（最后一次 $code/${ver:-?}）—— **没有翻转**$hint；看 journalctl --user -u ${UNIT_PREFIX}${TARGET}"
	fi
	log "$TARGET 就绪：health=200 version=$ver"
fi

# ---------- 4. 翻转（唯一实质动作） ----------
note "ACTIVE → $TARGET（写 $ACTIVE；只影响新连接，旧连接继续留在 ${OLD:-none}）"
if [ "$DRY_RUN" = 1 ]; then
	printf '[dry-run] echo %s > %s.tmp && mv %s.tmp %s\n' "$TARGET" "$ACTIVE" "$ACTIVE" "$ACTIVE"
else
	printf '%s\n' "$TARGET" >"$ACTIVE.tmp" && mv "$ACTIVE.tmp" "$ACTIVE"
fi

# ---------- 5. 排空旧色（超时不杀旧任务：保留旧色继续服务） ----------
DEFERRED=0
if [ -z "$OLD" ]; then
	log "没有旧色要排空"
elif [ "$DRY_RUN" = 1 ]; then
	printf '[dry-run] ss -Htn state established "( sport = :%s )" | wc -l   # 循环直到 0 或 %ss 到点；到点保留旧色不杀任务
' "$(port_of "$OLD")" "$DRAIN"
	printf '[dry-run] systemctl --user stop %s%s   # 仅在排空归零后
' "$UNIT_PREFIX" "$OLD"
elif ! "$SYSTEMCTL" --user is-active --quiet "${UNIT_PREFIX}${OLD}"; then
	log "${UNIT_PREFIX}${OLD} 本来就没在跑；跳过排空"
else
	started=$(date +%s)
	while :; do
		n=$(conns "$OLD")
		live=$(live_sessions "$OLD")
		# 只有「连接数已知为 0」且「health liveSessions 已知为 0」才当排空完成；
		# 任一项未知/异常都不得当成空闲，按延后处理并保留旧色。
		if [ "$n" != "unknown" ] && [ "$live" != "unknown" ] && [ "$n" -eq 0 ] && [ "$live" -eq 0 ]; then
			break
		fi
		if [ $(( $(date +%s) - started )) -ge "$DRAIN" ]; then
			log "$OLD 在 ${DRAIN}s 内未确认排空（conns=$n liveSessions=$live）—— 保留旧色继续服务（deferred，不杀在途任务；下次再排空）"
			DEFERRED=1
			break
		fi
		sleep 2
	done
	if [ "$DEFERRED" = 1 ]; then
		log "切换完成（旧色保留）: :${FRONT_PORT} → $TARGET"
		status
		exit 0
	fi
	log "排空 $OLD 用了 $(( $(date +%s) - started ))s（剩余在途 $(conns "$OLD") 条），停它"
	run "$SYSTEMCTL" --user stop "${UNIT_PREFIX}${OLD}"
fi

[ "$DRY_RUN" = 1 ] && { printf '[dry-run] （未执行任何动作）\n'; exit 0; }
log "切换完成：:${FRONT_PORT} → $TARGET"
status
