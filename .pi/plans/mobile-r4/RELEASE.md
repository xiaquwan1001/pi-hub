# RELEASE — mobile-r4 P1（签名发版 / npm）

执行时间：2026-12-05 16:22–16:25（本地）。L0 汇总（lane 不各自 commit）。

## 1 GitHub（已完成）

| 仓 | tag → commit | Release | 资产 |
|---|---|---|---|
| `xiaquwan1001/pi-hub` | `v0.3.0` → `49d2b55` | <https://github.com/xiaquwan1001/pi-hub/releases/tag/v0.3.0> | 自动 source 包 |
| `xiaquwan1001/pi-hub-android` | `v0.2.0` → `bcb3d1c` | <https://github.com/xiaquwan1001/pi-hub-android/releases/tag/v0.2.0> | `pi-hub-android-v0.2.0-release.apk`（11 366 518 B，signed） |

- APK 由本机 `scripts/release-android.sh` 构建并 `apksigner verify` 通过（cert SHA-256 `a40fefb9…cbcdee2`），
  手动 `gh release upload` 上传（CI 的签名发布步骤需要 repo secret，当前未配 ⇒ 该步 SKIP，不产出资产）。
- 真机安装同一 APK：`install -r` Success，`lastUpdateTime=2026-12-05 16:19:51`（见 `pi-hub-android/.pi/plans/mobile-r4/DEVICE-VERIFY.md`）。
- tag 均为**首次创建**（推前 `git tag -l` 为空），未移动/覆盖既有 tag。
- CI：`pi-hub` master+tag 全绿（10 s / 23 s）；`pi-hub-android` master（2 m 12 s）+ tag（1 m 30 s）全绿，
  tag 上 `assembleDebug` 与 `assembleRelease (signed, tag only)` 两个 job 都 success（签名步因缺 secret SKIP，资产仍由本机上传）。

## 2 npm（**被 registry 拒绝，未发布**）

```
$ npm-pub whoami
xuqianhui                       # 凭据有效（keyring service=npm）
$ npm view pi-hub version
404                             # 名字在 registry 上不存在
$ npm-pub publish               # pi-hub@0.3.0，27 文件，96.1 kB
npm error code E403
npm error 403 403 Forbidden - PUT https://registry.npmjs.org/pi-hub
npm error 403 Package name too similar to existing package github;
            try renaming your package to '@xuqianhui/pi-hub' and publishing with 'npm publish --access=public' instead
```

- 这是 npm 的**新包名相似度策略**（不是凭据问题：`whoami` 通过、`npm view` 404）。按 PLAN §5 的处理方式
  「首发被挡就停下并回报，不改名」，**本轮没有改名、没有发布**。
- 可选路线（需用户拍板其一）：
  1. **scoped 发布**：`name` 改 `@xuqianhui/pi-hub`（`publishConfig.access=public`），版本提到 `0.3.1`，新建 tag；
     `npx @xuqianhui/pi-hub` 安装。GitHub 侧的 `pi-hub` 名字与 CLI `pi-hub` 不变。
  2. **申请人工申诉**：npm support 提工单说明同名 GitHub 项目，等解除相似度拦截后再发 `pi-hub@0.3.1`。
  3. **不发 npm**：只保留 GitHub Release + `git clone` 安装（README 已可用）。
- 受影响文档：根 `README.md` 与 `pi-hub/README.md` 里「npm 包 `pi-hub`」的表述需按最终路线改（当前措辞见下）。

## 3 收尾清单

- [x] 两仓 commit + push（`49d2b55` / `bcb3d1c`），无 `git add -A`
- [x] tag `v0.3.0` / `v0.2.0` + GitHub Release + 签名 APK 资产
- [x] master gate `bash .pi/plans/mobile-r4/gate.sh --all` = 0
- [x] `pi-hub/.pi/plans/hub-gaps/gate.sh --all` = 0、`pi-hub-android/.pi/plans/mobile-r3/check-ui.sh` = 0
- [ ] npm 发布（阻塞，见 §2）
