# LANE plugins-release — pi-mailbox 0.7.4 已发布

**结论**：pi-mailbox 0.7.4 已上 npm（`latest` 已指向 0.7.4）、peer 标 optional 生效、registry/生成物/基线/公开快照全部同步，双远端 + tag 已推，`check-release-face`（offline / snapshot）与 monorepo 门全绿。**未动 pi-hub 仓**。

## npm 核验（发布后）

```
$ npm view pi-mailbox version
0.7.4
$ npm view pi-mailbox peerDependenciesMeta --json
{ "@earendil-works/pi-coding-agent": { "optional": true } }
$ npm view pi-mailbox@0.7.4 dist.tarball
https://registry.npmjs.org/pi-mailbox/-/pi-mailbox-0.7.4.tgz   # 已下载并解开：version=0.7.4、peerDependenciesMeta.optional=true
```

## 提交（pi-plugins，main）

- `36e9e6c` chore(release): pi-mailbox 0.7.4（peer pi-coding-agent 标 optional）
- `de9d95b` chore(registry): pi-mailbox 0.7.4（已发布 npm，生成物与基线同步）

双推：`origin`（GitHub）与 `ustc`（USTC GitLab）均 `f2d7def..de9d95b`，两边 `main` 都等于 `de9d95b`；tag `pi-mailbox@0.7.4`（1867bad）在两边都存在。
公开快照 `xiaquwan1001/pi-plugins-src`：`e733ecf snapshot 2026-12-09k: pi-mailbox 0.7.4（peer pi-coding-agent 标 optional）`（先 `git reset --hard origin/main` 到 20e18e6 再 rsync，未回退别人的快照；rsync 后 diff 仅 package-lock/pi-mailbox×2/pi-session-integrity CHANGELOG）。

## 闸门末行

- `bash scripts/check-release-face.sh` → `SUMMARY pass=16 fail=0 skip=0 mode=offline`
- `bash scripts/check-release-face.sh --verify-snapshot` → `SUMMARY pass=13 fail=0 skip=0 mode=snapshot`（12 包 version 一致）
- `bash .pi/plans/monorepo-20261206/gate.sh` → `SUMMARY pass=33 fail=0 skip=4`（含 `A:blob:pi-mailbox` PASS）
- `node pi-mailbox/bin/contract-check.mjs` → `SUMMARY pass=27 fail=0`
- `python3 build.py --check` → 无漂移

## 发布纪律上的两处判断（请复核）

1. **预发布态用「形态二」**：`check-release-face` / contract-check C25 在 0.7.3+本地 0.7.4 时必红，脚本自带认可的合法形态是 `npm:pi-mailbox@0.7.3（本地 0.7.4 未发布）`。第一个 commit 先记这个形态（让 gate 在发布前诚实变绿），第二个 commit 抬成 `npm:pi-mailbox@0.7.4` / `活跃 0.7.4`。
2. **`release.sh --publish --push-tags` 自己没打 tag**：脚本 `npm view` 60s 内没看到 0.7.4（npm 是「being processed」的异步处理，实测 ~3 min 才可见），它不是失败；随后手工 `git tag -a pi-mailbox@0.7.4` + `git push origin main --tags` + `git push ustc main --tags`。tag 指向 `de9d95b`（含 registry 抬版），不是第一个 commit。

## 未做 / 待接手

- 未跑别的包发布（只 pi-mailbox）；未跑 `--tests` 全量 lane（gate.sh 已含 contract + pack）。
- **待 L0**：pi-hub 的 `pi-mailbox` 依赖范围/锁定从 `^0.7.3`（或 0.7.3 精确）抬到 `^0.7.4`，并按原流程抬 `REQUIRED_CORE_API`/安装面文档；本 lane 未碰 pi-hub 源码。
