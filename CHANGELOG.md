# 变更记录（pi-hub）

> 一个 tag = 一个可安装版本；`v*` tag 会触发 CI 做 `npm pack` 并把 tarball 挂到 GitHub Release
> （`.github/workflows/ci.yml` 的 `pack` job，资产名 `pi-hub-server-<version>.tgz`）。
> `package.json` 的 `version` 是唯一真源：`src/update-check.mjs` 的 `HUB_VERSION`、`-h` banner、
> `/v1/health` 与 `/v1/update` 的 `server.current` 全部读它。发版顺序：**先改 version，再打同名 tag**。

## v0.5.0 — 2026-12-06

网页 UI 两批 + 命令帮助/网页教程 + 目录列举。对应提交：`0e4197c` `4b51bba` `84fd858` `0c659ea`。

**新增**
- `pi-hub -h / --help [command]`：全部命令 + 三个「先看这里」场景（本机自用 / 局域网手机连 / 外网安全接入）
  + 监听地址/端口优先级；未知命令退出码 2 并提示用 `-h`（帮助文本源 `src/help-text.mjs`）
- `pi-hub tutorial`（`web --tutorial` 是别名）：打开 `web/tutorial.html`（默认 `file://`，hub 未起也能看；
  `--print/--no-open` 只打印）。该页零脚本、免鉴权，六节接法：回环 / 局域网 / Tailscale / SSH 隧道 /
  反代 + HTTPS / 端口冲突与长驻
- `GET /v1/workspace?path=…&list=1`：一级目录列举（目录优先、上限 500、`home` 供 `~` 缩写；
  文件→`entries:[]`、不存在→404 `file_not_found`、无权限→403 `path_not_allowed`）。
  不带 `list=1` 时行为与旧版逐字相同 —— 移动端路径联想的数据源
- `GET /v1/sessions/:id/stats` 增 `tokensPerSecond` 与 `cacheHitRate`（0..1，零分母为 `null`；live 与
  文件聚合两条路都给）。**字段只增不改**

**网页端**
- 工具卡展开补「参数」段：pi 落盘字段是 `arguments`，`readHistory`/`normalizeMessages` 之前读 `args`
  ⇒ 恒为 null；已按 `arguments ?? args` 同口径修（历史与实时一致）
- 已有会话不再停在「模型…」占位：会话 `model` 是裸 id 而 option value 是 `provider/id` ⇒ 加回退匹配 +
  「不在列表」项；非 live 会话补 `/state`（不 spawn）回填
- 侧栏折叠对齐 DeepSeek Harness：56px 图标栏（π/＋/🔍/⋯/›）+ 抽屉内容真 `display:none` + 主区重排
  （折叠前后 `scrollTop` 不变）；`‹`/`›` 对称、`Ctrl/⌘+B` 快捷键、状态进 localStorage
- 消息操作从常显行改成**锚定指针的上下文菜单**（右键或长按 500ms，`Escape`/外部点击/滚动/blur 四条销毁路径）
- 用量去重：消息 meta 只留 `model · 耗时`，脚注合并一行（上下文 % · tokens · tok/s · 缓存命中 · 成本），
  窄屏降级为 `% · $`
- 抽屉工作区分组可折叠（组头 button + `aria-expanded` + 「N 个会话」，状态按 cwd 进 localStorage）；
  「⋯/⋮」菜单统一用 `openMenuAt(anchor)` 锚定被点按钮（旧实现在折叠态会跑到窗口右上角）
- 无 `model` 可继承的会话，模型选择器显示「默认」而不是空占位

**撤回**
- `84fd858`：撤回 r7 里对 `pi-session` 锁语义的越界改动（`start()`/`rekey()` 各加 `#releaseLock()`），
  它让 `test/lock-per-turn.mjs` 稳定判红；「空闲 attach 是否该让锁」留作独立一轮（需同批改
  `pi-session` 行为 + 断言 + `/v1/sessions/:id/state` 的 owner 口径）

**测试**：新增 `test/{history-tools,markdown,web-model,web-ui,workspace-list,lock-per-turn}.mjs`；
`gate.sh --all` 全绿（`fails=0 skips=0`）。

## v0.4.2 及更早

细节见各 tag 的 GitHub Release 说明（`gh release view v0.4.2`）与 `README.md`。
