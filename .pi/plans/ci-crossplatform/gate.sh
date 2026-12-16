#!/usr/bin/env bash
# ci-crossplatform gate —— gatekit 薄包装（2026-12-16 gateplan 批量迁移）。
# 原判据逐字保留在同目录 legacy-gate.sh（不改语义，只把三态收尾并到 gatekit）。
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ONLY=${ONLY:-}
. "${GATEKIT:-$HOME/.pi/agent/bin/gatekit.sh}"
# 原门禁的 SKIP 约定（3 / 77）从 legacy 的返回码读，不写死。
gk_init 'ci-crossplatform gate'
bash "$HERE/legacy-gate.sh" "$@"; rc=$?
ORIG_SKIP_RC=
case "$rc" in
  0) ok 'legacy-gate' ;;
  3|77) sk 'legacy-gate' "rc=$rc"; ORIG_SKIP_RC=$rc ;;
  *) ko 'legacy-gate' "rc=$rc" ;;
esac
gk_summary
src=$?
[ "$FAIL" -ne 0 ] && exit 1
[ "$SKIP" -eq 0 ] && exit 0
exit "${ORIG_SKIP_RC:-3}"
