# L-MD（web-fix-r2 波 A）— markdown 表格生成侧修复

> 文件域：`web/markdown.js`、`test/markdown.mjs`（唯一新增 = 本报告）。未 commit / 未 push / 未碰生产 hub / 未跑 `node scripts/build-web.mjs`。

## 1. 真因（沿用 RESEARCH §3，不重猜）

用户消息里 `` `--lane lsa|all` `` 的竖线在**行内代码内**且未转义；旧 `splitRow` 只跳 `\|`，照样切 ⇒ 该行 3 个 `<td>` 对 2 个 `<th>` ⇒ 浏览器摊出「无表头第三列」，前两列被挤到 74/108px（截图 2 的真实形状）。

## 2. 改动（`web/markdown.js`，+54/−7）

| 改动 | 位置 | 说明 |
|---|---|---|
| 新增 `splitRowCells(body)` | `markdown.js:35-62` | 反引号奇偶跟踪「是否在行内代码内」；**代码内的 `|` 不切分**；代码外的 `\|` 解转义成 `|` |
| `splitRow(row)` 改用 `splitRowCells` | `markdown.js:65-69` | 保留原「先削首尾竖线、再逐格 trim」口径 |
| 新增 `normalizeCells(cells, columns)` | `markdown.js:71-80` | 列数归一：多于表头 ⇒ 溢出部分 `" | "` 并回最后一格（保留原文本）；少于表头 ⇒ 补空串 |
| 表格行渲染走归一 | `markdown.js:205-206` | `columns = head.length`（`<thead>` 列数即每行 `<td>` 数） |

未动 CSS、未动 `.table-wrap` 结构、未动 `isTableSeparator` / `inlineMarkdown` / 对齐逻辑。

## 3. 判据落地（`test/markdown.mjs`：既有 17 条断言原样保留，追加 8 条 = 25 条）

- **L1（纯函数）**：`columnCounts()` 抽 `<thead>` 的 `<th>` 数与每个 `<tr>` 的 `<td>` 数；6 组用例
  1. RESEARCH §3.1 那条真表格（含 `` `--lane lsa|all` ``）⇒ `th=2`、三行全 2 格、末格含 `<code>--lane lsa|all</code>`
  2. `| a | \`x|y\` |` ⇒ 2 列，表头第二格是 `<th><code>x|y</code></th>`
  3. `| a | \`x\|y\` |` ⇒ 2 列，代码里是 `x|y`
  4. 多余单元格 `| 1 | 2 | 3 |` 对 2 列表头 ⇒ 1 行 2 格且 `"2 | 3"` 并回最后一格
  5. 少于表头 `| 1 |` 对 3 列表头 ⇒ `1<td></td><td></td>`
  6. 真表格 4 行全 2 格（`counts.rows.join() === "2,2,2"`）
- **L2（区分样式错的生成侧前提）**：宽表格仍包在 `<div class="table-wrap"><table>` 里（CSS `overflow-x:auto` 守卫的前提），且渲染器不写内联 `style=` / `max-width`（列宽归 CSS）。
  ⇒ 真 DOM 版「`table.scrollWidth ≤ wrap.clientWidth+1` 且不出气泡」按任务约定由父会话整合时补。

## 4. `--selftest`（2 组阴对，均实测变红）

手段：把 `web/markdown.js` 读成文本、做**锚点文本替换**写进 `os.tmpdir()` 的副本、`import()` 加载后跑同一批 L1 用例；跑完删临时目录。锚点找不到 ⇒ 直接报 FAIL（防止阴对悄悄失效）。

| 阴对 | 坏样本 | 读数 |
|---|---|---|
| ① 删掉行内代码保护 | `splitRowCells(body)` → `body.split(/(?<!\\)\|/)`（回到旧实现） | **红 2 条**：`L1 行内代码里的 | 不切分`（th=2 td=[3,…]）、`L1 表头格子里的 x|y` |
| ② 停用列数归一 | `normalizeCells(splitRow(...), head.length)` → `splitRow(...)` | **红 2 条**：`L1 多余单元格并回最后一格`、`L1 少于表头补空 <td>` |

另加基线守卫：真实实现若已红，selftest 自己报 FAIL（阴对才有意义）。
红路径反向验证：把阴对②的 `to` 改成与 `from` 相同（等价停用阴对）⇒ `[selftest] FAIL 阴对② → 仍绿` + `MARKDOWN: FAIL (1)` + 退出码 1（用临时副本跑完即删）。

## 5. Verify（逐条亲跑）

```
node test/markdown.mjs              → EXIT 0，25 PASS（改前 17 PASS）
node test/markdown.mjs --selftest   → EXIT 0，25 PASS + 2 条阴对均「OK …→ 红」
node test/check-syntax.mjs          → EXIT 0，153/153 files ok
```

## 6. 口径分歧/残留

1. **代码 span 内的 `\|`**：本实现按 RESEARCH §3.4 的期望保留旧行为（`\|`→`|`，即 `` `x\|y` `` ⇒ `<code>x|y</code>`）。严格 GFM 是「代码 span 内不做反斜杠转义」⇒ 会显示 `x\|y`。选了 RESEARCH 口径（用户可见更干净）；如需严格 GFM，改 `splitRowCells` 里 `\\|` 分支加 `!inCode` 判断即可，同时要把 L1 用例 3 的期望改回 `<code>x\|y</code>`。
2. 溢出并回最后一格用 `" | "` 连接（保留原文本可读性）；若将来要「原样字节还原」，只需改连接符。
3. 表格行收集条件 `lines[i].includes("|")` 未动：只含「行内代码里竖线」的续行仍算表格行——与改前一致，不在本 lane 范围。
4. 未做真 DOM 取证（本 lane 出纯函数 + 生成结构）；L2 真 DOM 版归父会话整合。
5. 中途收到并发提醒（L-SA 可能误跑过 `git checkout --`）：复查 `web/markdown.js` 的 `splitRowCells`/`normalizeCells` 与 `test/markdown.mjs` 的 `L1_CASES` 均在位，**未被外部回退**，无需重落。
