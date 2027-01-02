#!/usr/bin/env bash
# scripts/hotupdate/lib.sh —— switch.sh 与 watchdog.sh 共用的口径（**只读**：不启动/不停止任何东西）。
#
# 只放「一个概念只能有一种写法」的那几件事：颜色↔端口、ACTIVE 文件、token、health 探测、
# `ss` 在途连接数、systemd 单元名。改这里两个脚本一起改，避免 switch 与 watchdog 各算一套端口。
#
# 由调用方 source（不要直接执行）：`source "$(dirname "$0")/lib.sh"`。

HUB_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CFG_DIR="${PI_HUB_CONFIG_DIR:-$HOME/.config/pi-hub}"
BG_DIR="${PI_HUB_BG_DIR:-$HOME/.pi-hub/bluegreen}"
ACTIVE="$BG_DIR/ACTIVE"
UNIT_PREFIX="${PI_HUB_UNIT_PREFIX:-pi-hub@}"
SYSTEMCTL="${PI_HUB_SYSTEMCTL:-systemctl}"
FRONT_UNIT="${PI_HUB_FRONT_UNIT:-pi-hub-front}"
FRONT_PORT="${PI_HUB_FRONT_PORT:-6768}"
DEFAULT_BLUE_PORT="${PI_HUB_BLUE_PORT:-6770}"
DEFAULT_GREEN_PORT="${PI_HUB_GREEN_PORT:-6771}"
TOKEN=""
[ -f "$CFG_DIR/token" ] && TOKEN="$(tr -d '[:space:]' <"$CFG_DIR/token")"

# 端口真源：$BG_DIR/<colour>.env 的 PI_HUB_PORT（= `pi-hub@<colour>` 单元的 EnvironmentFile），
# 没有就退回 PI_HUB_BLUE_PORT / PI_HUB_GREEN_PORT / 6770|6771。
port_of() {
	local env_file="$BG_DIR/$1.env" value=""
	[ -f "$env_file" ] && value="$(sed -n 's/^[[:space:]]*PI_HUB_PORT[[:space:]]*=[[:space:]]*//p' "$env_file" | tail -1)"
	if [ -z "${value// /}" ]; then
		case "$1" in blue) value="$DEFAULT_BLUE_PORT" ;; green) value="$DEFAULT_GREEN_PORT" ;; *) value="" ;; esac
	fi
	printf '%s' "${value// /}"
}
current() { [ -f "$ACTIVE" ] && tr -d '[:space:]' <"$ACTIVE" || true; }
unit_state() { "$SYSTEMCTL" --user is-active "${UNIT_PREFIX}$1" 2>/dev/null || true; }

# 一次探测拿两样：HTTP code + 响应体里的 version（分两次请求会出现「这次 200 那次 500」的歧义）。
# -m 显式给 curl：端口有人监听但后端卡死时，没有 -m 会挂住。
# 注意 `/v1/health` 是**要鉴权**的（token 缺失时是 401）——401 也证明「进程活着且在应答」。
probe() {
	local port body code
	port=$(port_of "$1")
	[ -n "$port" ] || { printf '000 '; return; }
	body=$(mktemp)
	code=$(curl -s --noproxy '*' -m "${HEALTH_TIMEOUT:-4}" -o "$body" -w '%{http_code}' \
		-H "authorization: Bearer ${TOKEN:-none}" "http://127.0.0.1:$port/v1/health" 2>/dev/null || echo 000)
	# `"version":"x"` 只会命中 hub 自己的版本字段；`piVersion` 是大写 V，不会被这条 sed 匹配。
	printf '%s %s' "${code:-000}" "$(sed -n 's/.*"version":"\([^"]*\)".*/\1/p' "$body" | head -1)"
	rm -f "$body"
}
health_code() { printf '%s' "${1%% *}"; }
health_version() { printf '%s' "${1#* }"; }
# established 连接数 = 「这个色还有多少条没答完的在途流」。口径与 litellm 的 conns() 一致。
conns() {
	local port out n
	port=$(port_of "$1"); [ -n "$port" ] || { echo unknown; return; }
	command -v ss >/dev/null 2>&1 || { echo unknown; return; }
	out=$(ss -Htn state established "( sport = :$port )" 2>/dev/null) || { echo unknown; return; }
	n=$(printf '%s' "$out" | sed '/^[[:space:]]*$/d' | wc -l | tr -d '[:space:]')
	[[ "$n" =~ ^[0-9]+$ ]] || { echo unknown; return; }
	echo "$n"
}
# 独立内核证据（Linux /proc/net/tcp + tcp6）：输出 "<listening> <established>" 或 unknown。
# 监听态(0A)与 established(01)分列；任一连接表都读不到/无可用证据 => unknown（不得当成空闲）。
proc_port_counts() {
	local port="$1" hex readable=0 listening=0 established=0 file out l e
	[[ "$port" =~ ^[0-9]+$ ]] || { echo unknown; return; }
	hex=$(printf '%04X' "$port" 2>/dev/null) || { echo unknown; return; }
	for file in /proc/net/tcp /proc/net/tcp6; do
		[ -r "$file" ] || continue
		readable=$((readable + 1))
		out=$(awk -v hp=":$hex" '
			NR > 1 {
				if (toupper($2) ~ (toupper(hp) "$")) {
					st = toupper($4)
					if (st == "0A") l++
					else if (st == "01") e++
				}
			}
			END { printf "%d %d\n", l + 0, e + 0 }
		' "$file" 2>/dev/null) || continue
		l=$(printf '%s' "$out" | awk '{print $1}')
		e=$(printf '%s' "$out" | awk '{print $2}')
		[[ "$l" =~ ^[0-9]+$ && "$e" =~ ^[0-9]+$ ]] || continue
		listening=$((listening + l))
		established=$((established + e))
	done
	[ "$readable" -gt 0 ] || { echo unknown; return; }
	printf '%s %s\n' "$listening" "$established"
}
# 显式受信 runner 核实单元严格 inactive（is-active 输出 inactive 且退出码 3）；
# active / 状态不明 / 错码一律返回非 0，调用方不得操作该单元。
unit_strictly_inactive() {
	local out rc
	out=$("$SYSTEMCTL" --user is-active "${UNIT_PREFIX}$1" 2>/dev/null)
	rc=$?
	out="${out//[[:space:]]/}"
	[ "$rc" -eq 3 ] && [ "$out" = "inactive" ]
}
# 该色健康接口报告的 liveSessions；探活失败/非 200/字段缺失一律 unknown（不得当 0）。
live_sessions() {
	local port body code v
	port=$(port_of "$1"); [ -n "$port" ] || { echo unknown; return; }
	command -v curl >/dev/null 2>&1 || { echo unknown; return; }
	body=$(mktemp)
	code=$(curl -s --noproxy '*' -m "${HEALTH_TIMEOUT:-4}" -o "$body" -w '%{http_code}' \
		-H "authorization: Bearer ${TOKEN:-none}" "http://127.0.0.1:$port/v1/health" 2>/dev/null) || { rm -f "$body"; echo unknown; return; }
	if [ "${code:-000}" != "200" ]; then rm -f "$body"; echo unknown; return; fi
	v=$(sed -n 's/.*"liveSessions"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$body" | head -1)
	rm -f "$body"
	if [[ "${v:-}" =~ ^[0-9]+$ ]]; then echo "$v"; else echo unknown; fi
}
# 从锁文件取 pid（纯数字锁或 update.lock JSON 的 pid 字段）。
pid_in_lock() {
	local file="$1" raw pid
	[ -f "$file" ] || return 0
	raw=$(head -c 4096 "$file" 2>/dev/null | tr -d '\0')
	if [[ "$raw" =~ ^[[:space:]]*([0-9]+)[[:space:]]*$ ]]; then printf '%s' "${BASH_REMATCH[1]}"; return; fi
	pid=$(printf '%s' "$raw" | sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -1)
	printf '%s' "${pid:-}"
}
lock_pid_alive() {
	local p; p=$(pid_in_lock "$1")
	[ -n "$p" ] && kill -0 "$p" 2>/dev/null
}
# 共享 config 里是否有未完成的重启/更新恢复态（有则不得起候选触发恢复/代管）。
pending_recovery_state() {
	local f
	[ -f "$CFG_DIR/restart-intent.json" ] && return 0
	for f in restart.json update.json; do
		[ -f "$CFG_DIR/$f" ] || continue
		grep -Eq '"state"[[:space:]]*:[[:space:]]*"(scheduled|starting|running)"' "$CFG_DIR/$f" && return 0
	done
	if [ -f "$CFG_DIR/interrupted.json" ]; then
		if grep -Eq '"intent"[[:space:]]*:[[:space:]]*"restart"' "$CFG_DIR/interrupted.json"; then
			local mt now
			mt=$(stat -c %Y "$CFG_DIR/interrupted.json" 2>/dev/null || echo 0)
			now=$(date +%s)
			[ $(( now - mt )) -le 600 ] && return 0
		fi
	fi
	return 1
}
# 主机是否显式开启了开机自动更新（候选单元 ExecStartPre --auto-boot 会触发自动安装/代管）。
auto_update_boot_enabled() {
	case "${PI_HUB_AUTO_UPDATE_BOOT:-}" in
		on|ON|1|true|TRUE) return 0 ;;
		off|OFF|0|false|FALSE) return 1 ;;
	esac
	[ -f "$CFG_DIR/settings.json" ] && grep -Eq '"boot"[[:space:]]*:[[:space:]]*true' "$CFG_DIR/settings.json" && return 0
	return 1
}
# 「谁在监听这个端口」/「systemd 认为谁是主进程」——判「端口被手工进程占着」用。
listener_pid() { command -v ss >/dev/null 2>&1 || return 0; ss -ltnpH "sport = :$1" 2>/dev/null | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -1; }
unit_main_pid() { "$SYSTEMCTL" --user show "$1" -p MainPID --value 2>/dev/null | head -1; }
