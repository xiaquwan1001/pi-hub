# RELEASE — mobile-r4 P1（签名发版 / npm）

执行时间：2026-12-05 16:22–16:25（本地）。L0 汇总（lane 不各自 commit）。

## 1 GitHub（已完成）

| 仓 | tag → commit | Release | 资产 |
|---|---|---|---|
| `xiaquwan1001/pi-hub` | `v0.3.0` → `49d2b55` | <https://github.com/xiaquwan1001/pi-hub/releases/tag/v0.3.0> | 自动 source 包 |
| `xiaquwan1001/pi-hub` | `v0.3.1` → `1cfbbf7` | <https://github.com/xiaquwan1001/pi-hub/releases/tag/v0.3.1> | 自动 source 包（npm scoped 改名 + 版本提升） |
| `xiaquwan1001/pi-hub` | `v0.3.2` → `e94eb44` | <https://github.com/xiaquwan1001/pi-hub/releases/tag/v0.3.2> | 自动 source 包（npm 包名 `pi-hub-server`） |
| `xiaquwan1001/pi-hub-android` | `v0.2.0` → `bcb3d1c` | <https://github.com/xiaquwan1001/pi-hub-android/releases/tag/v0.2.0> | `pi-hub-android-v0.2.0-release.apk`（11 366 518 B，signed） |

- APK 由本机 `scripts/release-android.sh` 构建并 `apksigner verify` 通过（cert SHA-256 `a40fefb9…cbcdee2`），
  手动 `gh release upload` 上传（CI 的签名发布步骤需要 repo secret，当前未配 ⇒ 该步 SKIP，不产出资产）。
- 真机安装同一 APK：`install -r` Success，`lastUpdateTime=2026-12-05 16:19:51`（见 `pi-hub-android/.pi/plans/mobile-r4/DEVICE-VERIFY.md`）。
- tag 均为**首次创建**（推前 `git tag -l` 为空），未移动/覆盖既有 tag。
- CI：`pi-hub` master+tag 全绿（10 s / 23 s）；`pi-hub-android` master（2 m 12 s）+ tag（1 m 30 s）全绿，
  tag 上 `assembleDebug` 与 `assembleRelease (signed, tag only)` 两个 job 都 success（签名步因缺 secret SKIP，资产仍由本机上传）。

## 2 npm（最终名 `pi-hub-server@0.3.2`）

用户 16:26 先选「路线 1：scoped 改名」，16:40 又追加「申诉，或换 `pi-mobile-companion` / `pi-remote-control`」。
实测结果：**unscoped 名可以换**，最终落在 `pi-hub-server`。

| 名称 | registry | 发布结果 |
|---|---|---|
| `pi-hub` | 404（不存在） | ❌ 403 "Package name too similar to existing package github"（误判，非真实冲突） |
| `@xuqianhui/pi-hub` | 0.3.1 | ✅ 已发，随后 **deprecate**（message: `renamed to pi-hub-server`） |
| `pi-remote-control` | **200，已有 v1.0.9** | ⛔ 名字被占，用户候选 2 不可用 |
| `pi-mobile-companion` | 404 | 备选（本轮未用） |
| `pi-hub-server` | 404 → 0.3.2 | ✅ **最终名**：`latest=0.3.2`，`versions=[0.0.0-stage, 0.3.2]` |

- 版本链：`0.3.0`(v0.3.0) → `0.3.1`(v0.3.1, scoped) → `0.3.2`(v0.3.2, unscoped `pi-hub-server`)。
- `0.0.0-stage` 仍是 npm 首发占位（不可安装），正常。
- 安装实证：`npm i pi-hub-server` → `./node_modules/.bin/pi-hub doctor` = `sessions dir ok / token present / devices 3 paired / sessions visible 839`。
- 本地 hub：重启后 `/v1/health.version=0.3.2`；`/v1/update` = server `0.3.2 → 0.3.2`、android `0.2.0`（自身更新源闭环）。
- README（hub + 根）安装段改为 `npm i -g pi-hub-server`，并注明 CLI 仍叫 `pi-hub`、`pi-hub` 名被相似度策略拒过。

### 2.1 申诉草稿（未提交，等用户发）

> 提交入口：npm 支持表 <https://www.npmjs.com/support>（需登录，选 "Package name / ownership"）；
> 也可邮件 `support@npmjs.com`。附上仓库链接与下方要点即可。

```text
Subject: False-positive name similarity block for unscoped "pi-hub"

Hi npm support,

Publishing the unscoped name "pi-hub" (first release, version 0.3.1) fails with:

  403 Forbidden - PUT https://registry.npmjs.org/pi-hub
  Package name too similar to existing package github

This looks like a false positive: there is no npm package named "github", and the
GitHub project for this package is github.com/xiaquwan1001/pi-hub (MIT, Node, zero
dependencies, CLI binary "pi-hub"). A related but separate package "pi-hub-cli"
exists, so the "pi-hub" namespace is in active use by this project.

Could you either (a) allow the unscoped name "pi-hub" for account "xuqianhui", or
(b) confirm which existing package the similarity check matched, so I can rename
appropriately? We have already published the same code as "pi-hub-server" as a
workaround; if "pi-hub" is granted we will publish 0.3.3 under it and deprecate
"pi-hub-server".

Regards,
xuqianhui
```

## 3 收尾清单

- [x] 两仓 commit + push（`49d2b55` / `bcb3d1c`），无 `git add -A`
- [x] tag `v0.3.0` / `v0.2.0` + GitHub Release + 签名 APK 资产
- [x] master gate `bash .pi/plans/mobile-r4/gate.sh --all` = 0
- [x] `pi-hub/.pi/plans/hub-gaps/gate.sh --all` = 0、`pi-hub-android/.pi/plans/mobile-r3/check-ui.sh` = 0
- [x] npm 发布：`pi-hub-server@0.3.2`（unscoped；早先 scoped 包已 deprecate）
- [ ] npm 名称申诉（草稿见 §2.1，需用户登录提交）
