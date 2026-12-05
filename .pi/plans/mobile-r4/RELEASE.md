# RELEASE — mobile-r4 P1（签名发版 / npm）

执行时间：2026-12-05 16:22–16:25（本地）。L0 汇总（lane 不各自 commit）。

## 1 GitHub（已完成）

| 仓 | tag → commit | Release | 资产 |
|---|---|---|---|
| `xiaquwan1001/pi-hub` | `v0.3.0` → `49d2b55` | <https://github.com/xiaquwan1001/pi-hub/releases/tag/v0.3.0> | 自动 source 包 |
| `xiaquwan1001/pi-hub` | `v0.3.1` → `1cfbbf7` | <https://github.com/xiaquwan1001/pi-hub/releases/tag/v0.3.1> | 自动 source 包（npm scoped 改名 + 版本提升） |
| `xiaquwan1001/pi-hub-android` | `v0.2.0` → `bcb3d1c` | <https://github.com/xiaquwan1001/pi-hub-android/releases/tag/v0.2.0> | `pi-hub-android-v0.2.0-release.apk`（11 366 518 B，signed） |

- APK 由本机 `scripts/release-android.sh` 构建并 `apksigner verify` 通过（cert SHA-256 `a40fefb9…cbcdee2`），
  手动 `gh release upload` 上传（CI 的签名发布步骤需要 repo secret，当前未配 ⇒ 该步 SKIP，不产出资产）。
- 真机安装同一 APK：`install -r` Success，`lastUpdateTime=2026-12-05 16:19:51`（见 `pi-hub-android/.pi/plans/mobile-r4/DEVICE-VERIFY.md`）。
- tag 均为**首次创建**（推前 `git tag -l` 为空），未移动/覆盖既有 tag。
- CI：`pi-hub` master+tag 全绿（10 s / 23 s）；`pi-hub-android` master（2 m 12 s）+ tag（1 m 30 s）全绿，
  tag 上 `assembleDebug` 与 `assembleRelease (signed, tag only)` 两个 job 都 success（签名步因缺 secret SKIP，资产仍由本机上传）。

## 2 npm（scoped 包已发布）

用户 2026-12-05 16:26 选「路线 1：scoped 改名」。执行：

| 步骤 | 结果 |
|---|---|
| `package.json` | `name` → `@xuqianhui/pi-hub`，`version` → `0.3.1`（`publishConfig.access=public` 不变） |
| 提交/tag | `1cfbbf7`，tag `v0.3.1`，Release <https://github.com/xiaquwan1001/pi-hub/releases/tag/v0.3.1> |
| `npm-pub publish` | `PUT → 202`，`+ @xuqianhui/pi-hub@0.3.1`；约 90 s 后 registry 200 |
| 注册表现状 | `dist-tags.latest = 0.3.1`，`versions = [0.0.0-stage, 0.3.1]`（`0.0.0-stage` 是 npm 首发 staged 占位，正常；不可 install） |
| 安装验证 | `npm i @xuqianhui/pi-hub` 到临时目录 → `node_modules/.bin/pi-hub doctor` 输出 `sessions dir ok / token present / devices 3 paired / sessions visible 838` |
| 本地 hub | `systemctl --user restart pi-hub` → `/v1/health.version = 0.3.1`，`/v1/update` = server `0.3.1 → 0.3.1`、android `0.2.0` |

安装入口（README 已改）：

```bash
npm i -g @xuqianhui/pi-hub     # 或 npx @xuqianhui/pi-hub doctor
pi-hub doctor && pi-hub serve
```

- unscoped `pi-hub` 仍被 npm 相似度策略拒绝（403 "name too similar"，与自己的 `github` 无关的误判），
  所以 README/根 README 都标注了「包名 scoped、CLI 仍叫 `pi-hub`」。

## 3 收尾清单

- [x] 两仓 commit + push（`49d2b55` / `bcb3d1c`），无 `git add -A`
- [x] tag `v0.3.0` / `v0.2.0` + GitHub Release + 签名 APK 资产
- [x] master gate `bash .pi/plans/mobile-r4/gate.sh --all` = 0
- [x] `pi-hub/.pi/plans/hub-gaps/gate.sh --all` = 0、`pi-hub-android/.pi/plans/mobile-r3/check-ui.sh` = 0
- [x] npm 发布：`@xuqianhui/pi-hub@0.3.1`（scoped，用户选路线 1）
