# L-C 报告：L2 意图抽象机检 + 人读转写 + gate 接线（client-intent-r1）

读号时间：2026-12-14 14:2x（仓 `pi-hub`，master 36797b6 + 三处未提交改动）。真源：`.pi/plans/client-intent-r1/INTENT.md`
（§1 词表 / §2 R1-R4 / §4 标记口径）+ `PLAN.md` §1 L2 / §2 冻结契约 / §3 L-C 行 / §4 L-C 阴性控制。

改动文件（只这三处，未越界）：

| 文件 | 性质 |
|---|---|
| `docs/UI-INTENTS.md` | 新建：`INTENT.md` §1 表 + §2 四条规则的人读转写（顶部写明「机检真源 = `.pi/plans/client-intent-r1/INTENT.md`，冲突以真源为准」+ `intent:<id>` 标记口径与两端落点） |
| `scripts/check-ui-intents.mjs` | 新建：零依赖（只用 `node:fs` / `node:path` / `node:url`），4 项判据 + `--selftest` |
| `scripts/gate.sh` | 只加一步 `ui-intents`（+ 两行文档注释），`--fast` 静态步内，77 走既有 `run_step` 的 SKIP 三态 |

## 1 判据实现（`scripts/check-ui-intents.mjs`）

| 判据 | 实现 | 失败码 |
|---|---|---|
| T1 表解析 | 按**列名**认列（不按位置）：表头首格 `id` + 下一行 `\|---\|` 定位；要求 8 列（id/入口/意图/方向/层级/槽位/android/web），判据只用其中 6 列（id/方向/层级/槽位/android/web），入口与意图是人读文案；逐行校验单元格数 = 表头数、6 个判据列非空；id 匹配 `^I-\d+$` 且 ∈ 冻结集合 `I-1..I-6`、不得重复 | `parse` / `id-format` |
| T2 双向核对 | android 扫 `<root>/pi-hub-android/app/src/main/java/dev/pi/hub/*.kt`；web 扫 `<root>/pi-hub/web/*.{js,html}`。表里某端格子声明「有实现」⇒ 该端必须有 `intent:<id>` 标记；代码里有 `intent:<id>` 而表里没这行 ⇒ FAIL；格子写「无…/登记/未实现/暂不做」⇒ 该端免标记（INTENT.md §4 末行）。标记必须是三种注释形态之一，出现裸 `intent:` ⇒ FAIL；标记 id 非 `I-<n>` 形态 ⇒ FAIL | `table-missing-code` / `code-extra` / `marker-form` |
| T3 = R1 | 方向列「上行」⇒ 槽位 edge 必须 `top`；「下行」⇒ `bottom`；`无…` / `沿列表方向` 不做边约束。槽位认不出 edge ⇒ FAIL（不许口径模糊蒙过） | `R1` |
| T4 = R2 | 浮动判定：槽位含「浮动」且不含「非浮动/不浮动」；`edge×align` 规范化（`top/bottom/left/right` × `start/center/end/full`），同一 `edge×align` 出现第二行浮动 ⇒ FAIL；整条（`full`）与浮动不互斥；浮动却认不出 edge 或 align ⇒ FAIL | `R2` |
| T5 = R4 | `I-3` / `I-5` 必须在**表格之外**的正文里被提到且其提及文本含 `补偿` 或 `回锚`；只在表里出现 ⇒ FAIL | `R4` |
| 三态 | `exitCodeOf`：有 FAIL ⇒ 1；否则有 SKIP ⇒ 77；否则 0。缺 android 源码 / 扫描面为空 ⇒ SKIP（`SKIP 不是 PASS`），命令行与 selftest 共用同一份判定函数 | —— |

补充行为：`--root <suite 根>` 缺省 = 脚本所在仓的父目录；`--root` 少参数或未知参数 ⇒ `rc=2`（用法错）；
web 扫描面在 `<root>/pi-hub/web` 缺席时回落到脚本所在仓并打 INFO（避免在别处 `--root` 时哑掉）。

## 2 `--selftest`（`mktemp -d` 合成树，假 INTENT.md + 假源码；每组断言退出码，且断言红在预期判据上）

```
[selftest] PASS good：rc=0（期望 0），实际 无                     ← 好样本必绿
[selftest] PASS table-declares-code-missing：rc=1，红在 table-missing-code   ← 组 1：表说 android 有 I-5，代码无标记
[selftest] PASS code-extra-not-in-table：rc=1，红在 code-extra               ← 组 2：代码有 intent:I-9 不在表
[selftest] PASS R1-reversed：rc=1，红在 R1                                   ← 组 3：I-1 槽位写 bottom
[selftest] PASS R2-two-floating-same-slot：rc=1，红在 R2                     ← 组 4：I-5 与 I-6 都 bottom × start 浮动
[selftest] PASS id-format-out-of-range：rc=1，红在 id-format                 ← 组 5a：表里 I-7（冻结集合外）
[selftest] PASS id-format-lowercase：rc=1，红在 id-format                    ← 组 5b：表里 i-1（小写）
[selftest] PASS R4-missing-landing：rc=1，红在 R4                            ← 组 6：I-5 正文缺补偿/回锚
[selftest] PASS（8 组样本全部落在预期退出码：7 组坏样本红（覆盖 PLAN §1 L2 的 6 类）、1 组好样本绿）
rc=0
```

坏样本的隔离设计：每个样本只改一格，且把「不该红的东西」补成合规（例如 R2 样本里新增的 I-6 两端都写「无（登记为不做）」，
这样免标记，红就只可能来自 R2），所以「红」确实落在被验证的判据上，不是「红在别处也算过」。
另测两条非样本路径（手工，不进门）：
- android 整目录缺席 + 表内各端均「登记为不做」⇒ `SKIP android 源码缺席` + 整体 `rc=77`（SKIP 不是 PASS）；
- 代码裸写 `intent:I-1`（非注释形态）⇒ `marker-form` 红 + 该端视为无标记。

## 3 真实仓运行读数

```
$ node scripts/check-ui-intents.mjs --root .. --selftest
[selftest] PASS（8 组样本…）                                          rc=0

$ node scripts/check-ui-intents.mjs --root ..
[intent] INFO 表解析：6 行，id=I-1,I-2,I-3,I-4,I-5,I-6
[intent] INFO android：58 个文件，标记 I-1,I-5
[intent] INFO web：32 个文件，标记 I-1,I-2
[intent] FAIL table-missing-code: I-3 的 android 列声明有实现（「Ui.kt#ProcessItem」），但 android 代码里没有 intent:I-3 标记
[intent] FAIL table-missing-code: I-6 的 android 列声明有实现（「抽屉列表尾」），但 android 代码里没有 intent:I-6 标记
[intent] FAIL table-missing-code: I-3 的 web 列声明有实现（「web/process-group.js summary + 组尾」），但 web 代码里没有 intent:I-3 标记
[intent] FAIL table-missing-code: I-4 的 web 列声明有实现（「#btn-process-fold」），但 web 代码里没有 intent:I-4 标记
[intent] FAIL table-missing-code: I-6 的 web 列声明有实现（「#load-older-row」），但 web 代码里没有 intent:I-6 标记
[intent] FAIL root=/home/xuqianhui/pi-hub-suite 表行=6 FAIL=5 SKIP=0          rc=1   ← 14:20 首读
       （14:25 复读：FAIL=2，web 端三条已消失；见 §3 复读段）
```

**红只有一类：`table-missing-code`（「表里有、代码没有」）。**没有 `parse` / `id-format` / `R1` / `R2` / `R4` /
`code-extra` / `marker-form` 红 —— 即解析与自有逻辑无 bug。

已合入在途 lane 的标记：android `intent:I-1` + `intent:I-5`（L-A，`Ui.kt`）、web `intent:I-1` + `intent:I-2`
（L-W，`index.html`）。**这两条 lane 的目标标记都已到位并被本门认到**。

复读（14:25）：web 端已被 L-W 补齐到 `I-1,I-2,I-3,I-4,I-6` ⇒ 首读的 5 条红收窄到 android 的 2 条。
同一份脚本、同一份真源，数字随并发 lane 落盘而变，判据结论不变。**先红后绿本身就是「双向核对真的在跑」的证据**：
若判据只看 android 或只判单向，web 那 3 条不会先红后绿。

### 「预期中红」精确清单（= 未合入/未派工 lane 名）

| 缺的标记 | 声明有实现的格子 | 归属 |
|---|---|---|
| android `intent:I-3` | `Ui.kt#ProcessItem`（组头 / 组尾「收起过程」） | **无 lane 明确承担**（L-A 任务书只列 I-1/I-5 标记；该控件是存量代码） |
| android `intent:I-6` | 抽屉列表尾（`DrawerRows.kt`） | **无 lane 明确承担**（存量代码） |

14:20 首读时另有 3 条 web 红（`I-3` / `I-4` / `I-6`），14:25 复读已由 L-W 补齐、消失。

也就是说：**L-A / L-W 合入后本门仍会红在 android 这 2 处** —— 不是解析 bug，而是「表里 2 个格子声明存量控件有实现，
但本批没有任何 lane 被派去给它们加标记」。需父会话裁决（见 §6 风险 1）；`web/**` 与 android 仓都对我禁改。

## 4 `bash scripts/gate.sh --fast`（14:25 复读）

```
[gate] PASS syntax / protocol（含 android 侧）/ decouple
[gate] FAIL ui-intents（rc=1）
[gate]   …（上面 2 条 table-missing-code 原样回放；14:20 首读时为 5 条）
[gate] PASS web-build / protocol-test / web-compose / protocol-diff-test / protocol-diff /
        plugin-core-api / session-owner / session-file-path / web-delete / peek-mode /
        sessions-query / web-search-backfill(+:selftest) / session-deleted(+:selftest) /
        subagent-steer(+:selftest) / plugin-contract-check
[gate] FAIL（mode=fast FAIL=1 SKIP=0）                                        rc=1
```

- 21 PASS / 1 FAIL，唯一 FAIL = `ui-intents`，且其内容 100% 是 `table-missing-code`（预期中红，见 §3 清单）。
- 本机有 `~/pi-plugins`，`plugin-contract-check` 实际跑且 PASS（不是环境红）。
- 三态接线沿用既有 `run_step`：`77 ⇒ [gate] SKIP（rc=77）`，不记 PASS；`rc=2`（用法错）记 FAIL。已验证
  「android 目录藏起来 + 表内全登记」时该步 `rc=77`（灰）而不是 0。

gate.sh 改动摘录（纯新增 3 行 + 1 行文档注释，`bash -n` 通过）：

```diff
@@ -7,6 +7,7 @@
 #   test/check-syntax.mjs → scripts/check-protocol.mjs --root <suite> → scripts/check-decouple.mjs
+#   → scripts/check-ui-intents.mjs --root <suite>（意图真源 ↔ 两端 intent:I-x 标记；缺 android 源码 ⇒ 77）
 #   → scripts/build-web.mjs --check → test/protocol.mjs → test/web-compose.mjs
@@ -152,6 +153,9 @@
     run_step "decouple" 180 node "$HUB/scripts/check-decouple.mjs"
+    # 意图抽象（client-intent-r1 L2）：真源 .pi/plans/client-intent-r1/INTENT.md ↔ 两端 `intent:I-x` 标记双向核对
+    # + R1 方向/槽位一致 + R2 浮动槽位独占 + R4 折叠落点判据。缺 android 源码是 77（灰），不是 PASS。
+    run_step "ui-intents" 180 node "$HUB/scripts/check-ui-intents.mjs" --root "$ROOT"
     run_step "web-build" 180 node "$HUB/scripts/build-web.mjs" --check
```

## 5 与人读文档的一致性

`docs/UI-INTENTS.md` 逐行对应 `INTENT.md` §1（6 行，含各端落点与「不做/登记」口径）+ §2 四条规则（R1-R4，
R4 点名 `I-3` 走 growth 补偿、`I-5` 走 `collapseRunLanding` 边界回锚）+ §4 三种标记形态 + 真源指向。
文档顶部明写「机检真源 = `.pi/plans/client-intent-r1/INTENT.md`，本文件只做人读转写，冲突以真源为准」，
并写清「只改本文件不能让任何判据变绿」。本文件不进任何判据（门只读真源表 + 源码标记），避免出现第二份真源。

## 6 遗留风险

1. **（需父会话裁决）表里 2 个「已有实现」的 android 存量控件没有 lane 负责加标记**：`Ui.kt#ProcessItem`（I-3，
   组头 / 组尾「收起过程」）、抽屉列表尾（I-6，`DrawerRows.kt`）。取值只有两条：① 父会话（或补一条 lane / 授权 L-A
   顺手）给这 2 处加 `// intent:I-3`、`// intent:I-6`；② 或改真源表把这些格子降级为「登记为不做」——但那是改冻结契约
   语义，L-C 不自行决定。在 ①/② 落地前，`bash scripts/gate.sh --fast` 与套件 master gate 都会因 `ui-intents` 而红，
   且这个红是诚实的：表说这两处有意图控件，代码里没有声明。web 端 5 处已于 14:25 全部到位（L-W）。
2. 判据是**文本级**：(a) 「表里声明有实现」靠格子文案判（写「无 / 登记 / 未实现 / 暂不做」即免标记），
   文案写成「也许做了」这类模糊表述会保守地要求标记；(b) 标记只证明**声明**，不证明控件真的在正确位置
   —— 位置正确性由各 lane 的单测 / 真 DOM 判据（`check-ui.sh` #89/#90、`web-render`）覆盖，本门不重复。
3. 扫描面按冻结口径：android 只扫 `dev/pi/hub/*.kt`（不递归子目录），web 只扫 `web/*.{js,html}`（不含 `web/*.mjs`/`web/dist`）。
   若将来控件搬进子目录或 `.mjs`，需要同步改扫描面 —— 否则会「静默漏扫」而不是红。
4. 读数依赖并发的 L-A / L-W 落盘状态（14:20 首读 android 58 文件 / web 32 文件、标记 = I-1,I-5 / I-1,I-2；
   14:25 复读 android 未变、web 标记 = I-1,I-2,I-3,I-4,I-6）。它们继续改动会改变 INFO 行与红条数，不影响判据结论；
   父会话收口时以当时读数重跑一次即可。

## 7 阴性控制实测（自证判别力）

selftest 7 组坏样本即 7 条「注入坏值必红」（表有码无 / 码有表无 / R1 反向 / R2 同槽 / id 超范围 / id 小写 /
R4 缺落点），全部断言退出码 = 1 且红在预期判据上；1 组好样本断言退出码 = 0。另手工验证 SKIP 路径（android
缺席 ⇒ 77）与 `marker-form` 路径（裸 `intent:` ⇒ 红）。超过 PLAN §4 要求的 3 条。

verdict: PASS（L-C 交付的 3 个文件与 4 项判据均按真源落地；selftest 8/8 落预期退出码；真实仓与 `gate.sh --fast` 的红**只有**预期中的
`table-missing-code` 一类，14:25 收窄到 android `I-3`/`I-6` 两处存量控件 —— 需父会话按 §6 风险 1 裁决后才能整门转绿）
