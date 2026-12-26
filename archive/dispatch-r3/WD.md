# WD：切会话「文字草稿丢、附件留着」（dispatch-r3 第 2 波）

> 用户 2026-12-13 16:46：「切换会话的文件附件在缓冲区输入保留了，文字依然丢」。
> 文件域：`pi-hub/web/composer.js`、`web/state.js`、`web/sessions.js`、`web/net.js`、`pi-hub/test/web-drafts.mjs`、本报告。

## 1. 定位（先读代码，再用真 Firefox 复现）

### 1.1 先排掉的两个「假线索」

- **`sessions.js#openSession` 的换键时机没问题**：`openSession` 的同步前缀里就 `switchDraft(draftKeyOf(id, null))`
  （`web/sessions.js:326`），在任何 `await` 之前，所以「拿旧 `state.sessionId` 恢复」这种时序错不存在；
  也用真 `openSession(A)` / `openSession(B)` 来回切实测过（真 hub + 真会话 id）：文字、附件都按会话各自恢复。
- **配额满不是这档的主因**：把 `localStorage` 灌到 `QuotaExceededError`（Firefox 实测 5048 KB 后
  2 KB 写失败）之后，60 字节级的草稿写入仍然成功，切会话文字照样回来。

### 1.2 真正的形状：文字的落点在 localStorage 单点，附件的落点是内存表

| 缓冲区 | 落点 | 存储不可用时 |
|---|---|---|
| 附件 | `state.attachmentsByKey`（**内存** Map，键 = `draftKey`） | 照旧按会话恢复 ✅ |
| 文字 | 只有 `localStorage["pihub.draft.<key>"]` | `saveDraft`/`loadDraft` 全空 ⇒ **切走再切回整段没了** ❌ |

旧 `HEAD` 代码（`git show HEAD:web/composer.js`）：

```js
45: export function saveDraft(key, text) {
46:   if (!key) return;
47:   if (text) store(draftStorageKey(key), text);   // ← 唯一落点
48:   else unstore(draftStorageKey(key));
49: }
51: function loadDraft(key) {
52:   return (key && store(draftStorageKey(key))) || "";
53: }
```

`store()`（`web/state.js:206-214`）把异常整个吞掉：

```js
210:   } catch {
211:     // 隐私模式下 localStorage 可能不可写：会话记忆丢失不算错误
212:   }
```

**丢字的时序（可复现）**：用户在会话 A 打字 → `#prompt` 的 `input` 监听 → `saveDraft("A", 字)` →
`localStorage.setItem` 抛异常 → `store()` 的 `catch` 吃掉，**没有任何内存副本** →
切到 B（`switchDraft` 里 `restoreAttachments` 走内存，所以 B 那边附件正常）→ 切回 A →
`loadDraft("A")` 读到 `null` → `""` → 输入框空。同一把键上，附件（内存）活着、文字（localStorage）死了，
这正是用户看到的那一帧。

命中的现实触发条件：`localStorage` 不可用/被禁（隐私模式、站点数据被禁、内嵌/受限上下文）、
或写入被配额/隐私策略拒绝。这些在旧实现里都是**静默失败**，用户只能看到「字没了」。

### 1.3 旧代码红读数（把 `HEAD` 的 composer.js/state.js 放回 `web/` 再跑新门）

```
FAIL 删 A 的缓冲区：当前视图立刻空
FAIL 切回 A 不会把删掉的那份捞回来（附件与文字都不复活）
FAIL n: → n:<cwd>：旧键不留副本（下次开空窗口不会捞出搬走的那段字）
FAIL openSession 切到 B：输入框是 B 自己的（空）
FAIL 存储不可用：切回 A 文字还在（内存表兜底，与附件同口径）
FAIL 存储不可用：两个会话的文字互不覆盖
WEB-DRAFTS: FAIL (6)
```

后两条就是用户报障的形状（存储不可用那页：旧代码附件回来、文字空）。

## 2. 修法（文字与附件走同一把键、同一个「切键先存后取」口径）

- `web/state.js`：新增 `state.draftsByKey`（`Map<key, string>`，空文本 = 无条目），与 `attachmentsByKey`
  同一把键；注释写明「内存表是切会话时的唯一真源，localStorage 只是跨刷新镜像」。
- `web/composer.js`：
  - `saveDraft(key, text)` 两份一起写：先 `state.draftsByKey`（纯函数 `withDraftText`，返回新 Map），
    再尽力镜像到 localStorage；
  - `loadDraft(key)` 先读内存表，首次进页/刷新后才回落到 localStorage 并回填内存表；
  - `dropDraftAttachments(key)`（删会话用）现在清整份缓冲区：附件 + 文字（两份），且当它就是当前键时
    顺带把 `#prompt` 清空 —— 否则「删了会话但框里还有字」在下次切会话时会把那段字存回去（复活）；
  - `n:` → `n:<cwd>` 搬家时把旧键也清掉（与附件 `dropAttachmentsKey(previous)` 同口径）；`previous===nextKey`
    时不删（否则 `n:` 切 `n:` 会把刚搬的字自己抹掉）。
- `web/sessions.js`、`web/net.js`：**无需改动**。切会话入口的时间点本来就对（`openSession` 同步前缀里换键），
  丢字的根因在「文字的落点」而不在「切换的顺序」；报告保留这条结论，免得下一轮再从时序上找。
- 发消息只清该会话：`send()` 已经是「先 `input.value=""` 再 `saveDraft(sentDraftKey,"")` + `saveDraft(state.draftKey,"")`」，
  现在这两下同时清内存表，别的键不动（门里钉住）。

## 3. 门（`pi-hub/test/web-drafts.mjs`，仍是同一套真 Firefox + 真 DOM harness）

断言 16 → **30 条**，两页各一组：

1. 正常 profile：原有 16 条 + 新增
   - `openSession 切到 B：输入框是 B 自己的（空）`
   - `openSession 切回 A：文字原样还在`（必读要求）
   - `两个会话各自文字草稿互不覆盖（A 的没盖掉 B 的）`（必读要求）
   - `没草稿的会话（新建 C）保持空，不继承上一会话的草稿`
   - `开过 C 再回 A：A 的字还在`
   - `清掉 A 的草稿不动 B（发消息只清该会话）`
   - `A 的草稿确实清干净了（切回来是空的）`
   - `空 cwd 的新窗口草稿键 n: 不搬进会话` / `切回空 cwd 的新窗口：那段字还在`
   - `n: → n:<cwd>：旧键不留副本（下次开空窗口不会捞出搬走的那段字）`
   - `删 A 的缓冲区：当前视图立刻空`、`切回 A 不会把删掉的那份捞回来（附件与文字都不复活）`
2. `dom.storage.enabled=false` 那一页（存储不可用 = 用户报障的形状）：
   `存储不可用（localStorage 抛异常）—— 本组断言的前提` / `切到 B 输入框是 B 自己的（空）` /
   `切回 A 文字还在（内存表兜底，与附件同口径）` / `两个会话的文字互不覆盖` / 页面无脚本错误。

页级失败（Firefox 没起来 / 页面求值异常）记 **FAIL** 而不是 SKIP —— 否则真回归会被「环境问题」吞掉；
只有连 hub 都起不来（两页都没结果）才 SKIP 77。

**why fetch 桩**：要断言「用户点抽屉切会话」那一手（`sessions.js#openSession`），真会话文件要现造、
还会 spawn pi 占会话锁。页内只拦 `/v1/sessions/s:A|s:B|s:C` 的 detail/history/state/stats/marks，
其余请求透传真服务端 ⇒ `openSession` 的换草稿/换标题/清视图全走真代码，门仍是无副作用、无 pi 的自包含门。

`--selftest`（阴性控制，两条各自单独一个场景，注入失败直接 FAIL 不静默跳过）：

| 注入 | 语义 | 读数 |
|---|---|---|
| `text` | 文字草稿改回**不按会话键存**（都塞进同一把 `"draft"` 键） | **14/30 红** |
| `attachments` | 切键不还原附件、直接清空视图（ui-r19 之前的形状，原有控制保留） | **8/30 红** |

## 4. 读数（命令 + 结果）

| 命令 | 结果 |
|---|---|
| `node test/web-drafts.mjs` | **PASS**，`WEB-DRAFTS: OK（30 条判据）`，10.9 s |
| `node test/web-drafts.mjs --selftest` | **PASS**，`14/30`、`8/30` 条红，21.9 s |
| `node test/web-compose.mjs` | PASS（`WEB-COMPOSE: OK`） |
| `node test/web-ui.mjs` | PASS（`WEB-UI: OK`） |
| `bash scripts/gate.sh --fast` | `PASS（mode=fast FAIL=0 SKIP=0）`（web-build 此刻由并行的 WT/WG lane 已 `--write`，与源码一致） |

## 5. 已知债务 / 交接

1. **函数名与语义**：`dropDraftAttachments` 现在删的是「整份输入缓冲区（附件 + 文字）」。名字是加重范围前的
   旧名，唯一调用方是 `actions.js#deleteSession`（不在本 lane 文件域，没改名）。下一轮若动 `actions.js`，
   建议改叫 `dropDraftBuffer` 并一并去掉那里的 `unstore(draftStorageKey(id))`。
2. **`web/dist` 未由本 lane 重建**：`composer.js`/`state.js` 的改动在跑门时已被并行 lane 的
   `build-web --write` 带进 `web/dist`（已 diff 复核一致）；本 lane 不单独提交产物。
3. **配额满**不是这档主因（§1.1 实测），但 `store()` 仍然吞异常 —— 现在文字有内存兜底，跨刷新那一份
   在配额满时仍会丢（可接受：它是「增强」而不是「正确性」）。
4. 没改 `sessions.js` / `net.js`：切会话入口的时间点与链路层都没有问题，改它们属于无病投药。
5. **残余不确定（要如实记）**：用户那台浏览器是否真处于「localStorage 不可用」无法远程确认。
   在存储正常的 profile 上，旧代码的「会话 A 写字 → 切 B → 回 A」本来就是好的（本 lane 实测过），
   所以能被证明的丢字形状只有 §1.2 那一条（静默写入失败）。若用户环境存储正常，现场读数应看：
   DevTools → Application → Local Storage，当前会话 id 下有没有 `pihub.draft.<id>`；
   没有就说明写入被拒（本修复已用内存表兜住，且切会话不再丢），有值却显示不出来才是另一条线索。
   本 lane 的改动对这两种情形都是净收益（文字与附件从此同一把键、同一个「切键先存后取」口径）。
