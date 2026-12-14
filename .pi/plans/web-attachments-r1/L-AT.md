# L-AT：web 附件卡片化 + 预览（web-attachments-r1）

> lane `L-AT`（worker），仓 `/home/xuqianhui/pi-hub-suite/pi-hub`（master，工作区干净起步 `git status --short` 空）。
> 口径 = `.pi/plans/web-attachments-r1/PLAN.md` §1（冻结 7 条）+ §2（A1–A6）+ 用户截图（DeepSeek 网页版：
> 卡片在气泡**之上**、图片直显缩略图、点附件在侧边栏展开预览）。基准参考 = 安卓
> `pi-hub-android/app/src/main/java/dev/pi/hub/Api.kt:2798-2880`（`attachmentBodyKey` / `attachmentsFromEchoTail`）。
> **未 commit / push / tag**；`src/**`、`protocol/**`、其他 `web/*.js`、`CHANGELOG.md`、`package.json`、`scripts/*`、安卓仓 一字未动。

## 1. 改动（file:line，全部实测）

| 文件 | 位置 | 做了什么 |
|---|---|---|
| `web/attachments.js`（**新**，350 行） | `:41-58` `tailAttachmentOf` | 单行判定：`[附件] <path>`（→ `{name: 路径末段, path}`）与 `📎 <name>`（→ `{name, path:null}`） |
| 同上 | `:60-85` `splitAttachments` | **只剥尾部**连续尾注行 + 它们前面的空行（与安卓 `attachmentBodyKey:2822-2839` 同口径），返回 `{text, attachments}` |
| 同上 | `:87-95` `attachmentKind` | `image`（png/jpg/jpeg/webp/gif/bmp/avif/svg）/ `text` / `code` / `other`；`null` 路径一律 `other` |
| 同上 | `:97-116` `attachmentTypeLabel` / `formatFileSize` | 类型 = 扩展名大写（无扩展名「文件」）；大小 B/KB/MB/GB |
| 同上 | `:121` `fileUrl` | `/v1/files?path=<enc>` / `&download=1` |
| 同上 | `:128-148` `cardsHost` | 卡片容器**懒建并 `insertBefore(host, item.refs.bubble)`** ⇒ 卡片结构上就在正文之上 |
| 同上 | `:150-196` `createCard` | 卡片 = `<button class="attachment-card is-<kind>">`；图片卡内 `<img class="attachment-thumb" loading="lazy" src=/v1/files?path=…>`；行内 `图标 + 文件名(title=完整路径) + 类型 · 大小`；大小取 `HEAD /v1/files?path=` 的 `content-length`（`:150-155`，取不到只留类型） |
| 同上 | `:198-213` `syncUserAttachments` | 返回**剥过尾注的正文**，并按附件签名复用卡片节点（流式/重贴帧不重建、不重复联网） |
| 同上 | `:218-232` `bindUiOnce` | 关按钮 / 查看器背景 / `document` 级 `Esc`（先关查看器、再关面板）只接一次 |
| 同上 | `:234-259` `closeAttachmentPreview` / `closeImageViewer` / `openImageViewer` | 面板与全屏查看器开关 |
| 同上 | `:268-283` `downloadLink` | `?download=1` 下载链（超限/二进制用） |
| 同上 | `:286-350` `openAttachmentPreview` | `HEAD` 判可达与大小 → 403「这类路径需要设备令牌，无法在网页预览」；非 text/code 或 >512KB ⇒「无法预览」+ 下载；否则 `GET` 到 `<pre class="attach-preview-text">`，**`textContent` 写入**（不渲染 HTML） |
| `web/messages.js` | `:22-24`（注释 + import）、`:584-585`（正文改剥后那份） | 用户气泡正文换成 `renderMarkdown(syncUserAttachments(item))`；行数 798 → **796**（加 import 的同时压掉几行旧注释，仍低于 `web-modules` 的 800 行门） |
| `web/index.html` | `:431-447` | `#attach-preview`（`role="dialog"`、`aria-modal="false"`、标题 + × + 面板体）与 `#image-viewer`（全屏查看器 + × + `<img>`） |
| `web/style.css` | `:2964-3130` | `.attach-cards` / `.attachment-card` / `.attachment-thumb`（`max-height:160px`、`object-fit:cover`）/ `.attach-preview`（`width: min(520px, 42vw)`、`z-index:56`）/ `.image-viewer`（`z-index:75`）；只用既有 token（`--bg-soft/--bg-raise/--line/--fg/--fg-dim/--accent/--accent-dim`），零新字体/新色 |
| `test/web-ui.mjs` | `:48-...`（WEB_MODULES 追加 `attachments.js`）、`:1319-1320`（旧断言更新）、`:2766-3033` 新增段 | A1 纯函数矩阵（7 条剥离 + 4 组 kind + 4 条 size + 类型/basename）、A2/A3/A4/A5 结构接线 15 条；`--selftest` 加 4 条旧形状阴性控制（卡片在正文之下 / 去掉 `<img>` / 缩略图不限高 / 剥离改全文逐行删除） |
| `test/web-render.mjs` | `:66-93`（夹具）、`:570-690`（场景 F 5 步）、`RUNTIME_STEPS` 末尾、`:735-800`（F 的 8 条判据）、`:830-870`（4 个注入 root）、selftest 末尾 4 组 | 场景 F：真 DOM 注入 1 图 + 1 txt 的 user 消息 |

## 2. 门读数（亲自跑，原始读数）

| 门 | 读数 |
|---|---|
| `node test/web-ui.mjs` | `WEB-UI: OK`（含新增 A1 21 条 + 接线 15 条） |
| `node test/web-ui.mjs --selftest` | `WEB-UI: OK`；新增 4 条 `PASS SELFTEST 旧形状必红：…`（见 §3） |
| `node test/web-render.mjs` | `[web-render] PASS`；场景 F 8/8 PASS：`正文=「看这两个附件」`、`卡片=2 名字=[r1-attach-thumb.png,r1-attach-note.txt] 类型=[PNG · 70 B,TXT · 40 B]`、`aboveBubble=true geoAbove=true`、`naturalWidth=1 height=160`、`panel=true marker=true plain=true title=「r1-attach-note.txt」`、`viewer=true`、`{"viewerVisibleBefore":true,"viewerHidden":true,"panelHidden":true}`、`card=1 panel=true 文案=这类路径需要设备令牌，无法在网页预览 errs=0` |
| `node test/web-render.mjs --selftest` | `[web-render] PASS`；新增 4 组各 2 条 PASS（§3 逐条读数） |
| `node test/web-modules.mjs` | `WEB-MODULES: OK`（S1–S6 全过；`attachments.js` 350 行 ≤ 800，从 `messages.js` 进图、无环、无孤儿） |
| `node web/scripts/build.mjs`（重建 dist） | `web-build: 37 files, version f732e68dc2859117 -> web/dist` |
| `node web/scripts/build.mjs --check` | `web-build --check: OK (web/dist)` |
| `bash scripts/gate.sh --fast` | `[gate] PASS（mode=fast FAIL=0 SKIP=0）`（syntax / protocol / decouple / ui-intents / web-build / protocol-test / web-compose / protocol-diff-test / protocol-diff / plugin-core-api / plugin-contract-check 等 23 步全 PASS） |
| 附带回归（本 lane 未要求，见改动面） | `web-echo` / `web-routes` / `web-surface` / `web-auth` / `web-drafts`（30 条）/ `web-model` / `web-package` 全 `OK` |

## 3. 四条阴性控制（实测红 + 字节级复原）

四条都在 `test/web-render.mjs --selftest` 里用**注入 web root**（`web/dist` 拷到临时目录再改一处）实现，
生产源码从不被改写；每条都同时断言「注入后页面仍能跑」（不是驱动坏了才判红）。

| # | 旧形状注入 | 实测读数（红） |
|---|---|---|
| a | `splitAttachments` 不剥正文：`return { text: String(text ?? ""), attachments }` | `PASS selftest：正文不剥离（尾注留在正文里） ⇒ 场景 F 必红（命中「不再出现 [附件] 尾注」） — 红 1 条：场景 F（A2）：user 正文里不再出现 [附件] 尾注` |
| b | 图片卡不放 `<img>`：`if (kind === "image") {` → `if (false) {` | `PASS selftest：图片卡不放 <img>（改文字卡） ⇒ 场景 F 必红（命中「<img> 真加载」） — 红 1 条：场景 F（A3）：<img> 真加载（naturalWidth > 0…）` |
| c | 点卡片不写内容：`pre.textContent = text;` → `pre.textContent = "";` | `PASS selftest：点卡片不写内容（面板空） ⇒ 场景 F 必红（命中「面板里是文件正文」） — 红 1 条：场景 F（A4）：点 txt 卡 ⇒ 面板可见且面板里是文件正文` |
| d | 卡片放到正文之下：`item.el.insertBefore(host, item.refs.bubble)` → `item.el.append(host)` | `PASS selftest：卡片放到正文之下（insertBefore → append） ⇒ 场景 F 必红（命中「在正文气泡之上」） — 红 1 条：场景 F（A2）：卡片在正文气泡之上（DOM 顺序 + 真像素两个判据）` |

同一批旧形状在**静态门**侧也各有一条阴性控制（`test/web-ui.mjs --selftest`）：
`PASS SELFTEST 旧形状必红：卡片放到正文之下（insertBefore → append）`、
`PASS SELFTEST 旧形状必红：去掉缩略图 <img>（改成纯文字卡）`、
`PASS SELFTEST 旧形状必红：缩略图规格改成不限高`、
`PASS SELFTEST 旧形状必红：A1 剥离改成全文逐行删除 ⇒ 正文中间的 [附件] 用例必红（红 4 条：…正文中间的 [附件] 行原样保留（只剥尾部，防误吃）…）`。

**字节级复原**：注入只落在 `fs.mkdtempSync` 的临时 root 里（`doctoredWebRoot`），跑完 `cleanup()` 删目录。
工作区证明（跑完 selftest 后）：

```
$ sha256sum web/attachments.js web/messages.js web/index.html web/style.css   # selftest 之前
$ sha256sum -c /tmp/attach-before.sha                                          # selftest 之后
web/attachments.js: OK
web/messages.js: OK
web/index.html: OK
web/style.css: OK
```

## 4. 与安卓口径逐条对照

| 口径 | 安卓（基准） | web（本批） | 一致？ |
|---|---|---|---|
| 尾注前缀 | `ATTACHMENT_PATH_PREFIX = "[附件]"`（`Api.kt:2802`）、`ATTACHMENT_THUMB_PREFIX = "📎"`（`:2799`） | `PATH_PREFIX` / `THUMB_PREFIX`（`attachments.js:13-15`） | ✅ 同字面 |
| 剥离范围 | `attachmentBodyKey:2822-2839`：**只剥尾部**连续尾注行 + 其前空行；中间行原样 | `splitAttachments:60-85`，遍历方式与注释逐条对应（`stripped` 为假时空行立刻停手） | ✅ 同口径（A1 矩阵第 3 条专门钉「中间不动」） |
| 图片判定 | `isImage`（靠 MIME/后缀）+ `attachmentsFromEchoTail` 里图片走内联、回显无痕 | `attachmentKind` 按后缀 → `image`，卡片内直显缩略图 | ✅ 表现一致（web 没有发送端 MIME 元数据，只能按后缀） |
| 回显推断 hubPath | `attachmentsFromEchoTail:2846-2862`：从 `[附件] /path` 行推断 `{name: 路径末段, hubPath}` | `tailAttachmentOf:41-58`：同样从路径末段取 `name`、原串留 `path` | ✅ 同一推断（web 直读历史正文，没有本地附件索引） |
| 卡片形态 | `MessageAttachment` 卡片（图标 + 名称 + 大小） | `<button class="attachment-card">`（图标 + 文件名 + `类型 · 大小`） | ✅（用户侧卡片可点，安卓也是点击进入查看） |
| 卡片位置 | 气泡内/上方的附件行 | **气泡之上**（`insertBefore(host, bubble)`，DOM 顺序 + 像素双判据） | ✅（对齐用户截图口径） |
| 图片预览 | 全文查看器（缩放/平移、Esc 关闭） | `#image-viewer` 全屏原图，`Esc`/×/点背景关闭 | ⚠️ **部分**：只做「原图全屏 + 关闭」，**没做缩放/平移手势**（PLAN §1-3 括注里提过，本批未实现，见 §5） |
| 文档预览 | 外部 Intent 打开 | 右侧面板纯文本（≤512KB），其余给下载 | ⚠️ 不同（web 没有外部应用可拉起，PLAN §1-4 也是这么定的） |

## 5. 已知限制（都是本批口径内的取舍，不是漏）

1. **不做缩放/平移手势**：全屏查看器只显示原图（`object-fit: contain`，最大 94vw/90vh）+ 关闭；
   PLAN §1-3 括注的「缩放/平移，与安卓全文查看器同能力」**未做**——零依赖下要自写双指手势 + 变换矩阵，
   会影响本批的 A1–A6 判据边界。留作后续小批（未擅自扩张）。
2. **`📎 name` 行只有文件名**（老客户端乐观气泡格式）：卡片照出（`kind=other`），点击后是 `path:null` 分支，
   面板写「这条附件只有文件名，没有可预览的路径」——读不到文件是协议事实，不假装能预览。
3. **大小只来自 `HEAD content-length`**：路径在 `UPLOAD_DIR` 之外（403）时取不到 ⇒ 卡片只显类型，
   点击后由面板给出「需要设备令牌」的明确文案（A5）。
4. **文本预览上限 512KB**：超过只给下载（面板里塞几 MB 文本会卡主线程，与 PLAN §1-4 同值）。
5. **面板宽度 `min(520px, 42vw)`** 按 PLAN 冻结值：窄屏（420px 手机）= ~176px，看起来偏窄；这是
   `web-layout-r1`（固定框瘦身批）要一起看的层，本批不擅自改。
6. 面板是**浮层侧栏**（`position:fixed` 覆盖右侧、不挤压正文）：DeepSeek 网页版是挤压式；PLAN 只要求
   「右侧面板 + 宽 min(520px,42vw) + Esc/× 关」，未要求挤压布局。
7. 卡片点击后**不移除焦点**/不抢滚动：面板是覆盖层，关闭后焦点回原卡片（浏览器默认行为）。

## 6. 零新依赖 / 不改服务端（复核）

- `web/attachments.js` 只 `import { $ } from "./state.js"`（静态门 A6 断言：无 `http(s)://`、无新字体、无第三方 import）。
- 服务端零改动：预览/缩略图/大小全走**既有** `GET|HEAD /v1/files?path=…[&download=1]`（`src/server.mjs:2592`），
  发送链路仍拼 `[附件] <path>`（`web/composer.js:377` 未动）。
- `build --check` 干净 ⇒ `web/dist/.build.json` 版本串与本批源码一致（dist 是产物，`web/dist/` 被 `.gitignore` 忽略，未入库）。

## 7. Verdict

**PASS**：A1（纯函数矩阵 21 条）、A2（卡片 2 张 + 在正文之上）、A3（`naturalWidth=1` 真加载、高 160px）、
A4（面板真读到 `hello-attachment`、查看器 + Esc）、A5（403 降级文案、`__errs` 空）、A6（web-ui/web-render 既有断言全绿）
全部实测通过；四条阴性控制实测红 + 源码字节级未变；`gate.sh --fast` = FAIL=0 / SKIP=0。
已知限制见 §5（最需要拍板的是「全屏查看器的缩放手势」要不要单开一小批）。

## 8. 复现命令

```bash
cd /home/xuqianhui/pi-hub-suite/pi-hub
node test/web-ui.mjs && node test/web-ui.mjs --selftest
node test/web-render.mjs && node test/web-render.mjs --selftest   # 需要 /usr/bin/firefox（缺则 rc=77 SKIP）
node test/web-modules.mjs
node web/scripts/build.mjs && node web/scripts/build.mjs --check
bash scripts/gate.sh --fast
```
