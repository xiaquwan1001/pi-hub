# CLIENT-CONTRACT: pi-hub → pi-hub-android（P1 批次，2026-12-04）

> 权威来源是 `pi-hub/src/server.mjs` 与 `src/pi-session.mjs`；本文是给客户端同学的对接契约，
> 与代码冲突时以代码为准并回报 L0。所有请求带 `authorization: Bearer <token>`。
> 错误统一 `{"error":{"message":"...","code":"..."}}`。

## 一、新增 REST（均已上线并过 gate）

| 方法 | 路径 | 请求 | 响应 | 说明 |
|---|---|---|---|---|
| GET | `/v1/sessions/:id/stats` | — | `{stats:{userMessages,assistantMessages,toolCalls,toolResults,totalMessages,tokens:{input,output,cacheRead,cacheWrite,total},cost:number,contextUsage:{tokens,contextWindow,percent}|null}}` | **会 spawn**（非 live 会话起子进程）。`contextUsage.percent` 是 0–100 数字；刚压缩完 `tokens/percent` 可能为 null |
| GET | `/v1/commands` | — | `{commands:[{name,description?,source:"extension"\|"prompt"\|"skill",sourceInfo?:{path,source,scope,origin}}]}` | 服务端缓存 5 min。skill 的 `name` 自带 `skill:` 前缀（如 `skill:excalidraw`）；prompt 模板不带前缀（如 `review-loop`） |
| GET | `/v1/sessions/:id/entries?since=&limit=` | 查询参数 | `{entries:[...],leafId:string\|null,nextSince:string\|null}` | `entries` 是 pi 原始会话条目：`{type:"message",id,parentId,timestamp,message:{role,content,...}}` 或 `{type:"model_change"\|"thinking_level_change"\|"session_info",id,parentId,timestamp,...}`。游标用法：把上次的 `nextSince` 当下次的 `since`；`since` 失效回 **409 `{"code":"stale_cursor"}`**（此时退回整份 `/history`）。`limit` 缺省不截断 |
| POST | `/v1/sessions/:id/queue/clear` | — | `{steering:[string],followUp:[string]}` | 「停止」的正确姿势：先 clear 拿回文本 → 塞回输入框 → 再 abort |
| POST | `/v1/sessions/:id/retry/abort` | — | `{ok:true}` | 取消自动重试的退避等待（abort 只打当前 run） |
| POST | `/v1/sessions/:id/export` | `{}` | `{path:string,size:number}` | `path` 是**服务端**绝对路径，落在 `<UPLOAD_DIR>/exports/`（0600）。客户端**不能**传自己的路径（服务端忽略）。空会话回 **409 `nothing_to_export`** |
| GET | `/v1/sessions?limit=&before=` | 查询参数 | `{sessions:[...]}` | `limit` 默认 200、上限 1000（超了截断，不报错；`limit<=0` 或非整数回 400 `invalid_limit`）；`before` = `updatedAt` ISO，严格小于；`before` 非法回 400 `invalid_before`。**无论有无 before 都按 cap 截断**；`hide_empty=1`（可选）不列空会话（`empty` = 文件里没有 message 记录且未命名），此时 `total`/`truncated` 同口径 |

`GET /v1/files?path=<绝对路径>`（下载服务端文件，用于 export 分享）由 L0 在本批实现，
形状约定：`200` 二进制 + `content-disposition: attachment; filename=...`；路径必须落在
`UPLOAD_DIR` 子树内，否则 `403 {"code":"path_not_allowed"}`；文件不存在 `404 {"code":"file_not_found"}`。

## 二、新增 SSE 事件（`GET /v1/sessions/:id/events`）

除既有事件外新增：

| `type` | 字段 | 客户端建议 |
|---|---|---|
| `tool_progress` | `id,name,args,preview` | 按 `id` 找工具卡片，用 `preview` **替换**卡片内容（长命令不再静默）；`preview` 已截断 2000 字符 |
| `usage` | `usage:{input,output,cacheRead,cacheWrite,totalTokens,cost}` | 流式期间的累计用量，**500 ms 节流**；用于实时 token 数。`text_end`/`assistant_message` 时会强制补发最后一次 |
| `summarization_retry` | `phase:"scheduled"\|"attempt_start"\|"finished",attempt,maxAttempts,delayMs,error,source,reason` | 压缩/分支摘要重试；期间别显示「卡住」 |
| `entry_appended` | `entry` | 扩展写入的自定义条目；超 8 KB 时降级为 `{type,id,truncated:true}`。可先忽略 |
| `extension_error` | `extensionPath,event,error` | 建议显示成一条 warn banner（不阻断对话） |

既有事件变化（向后兼容，**只是多了字段**）：
- `compaction_end` 追加 `estimatedTokensAfter,firstKeptEntryId,willRetry,errorMessage`
- 其余事件名与字段一律未变

## 三、本批**未做**（别按这些写）

`get_tree` / 分支导航、`bash`、`extension_ui_request` 弹窗（本轮 L0 正在加，形状未定，先别接）、
`cycle_model`、`set_auto_*` 开关（若 L0 本轮加完会另外通知）。

## 四、批次二增量（2026-12-04 22:0x，已上线）

| 能力 | 契约 |
|---|---|
| 扩展 UI 对话框 | 事件 `ui_request{uiId,method:"select"\|"confirm"\|"input"\|"editor",title,message?,options?,placeholder?,prefill?,timeout?}`；回答 `POST /v1/sessions/:id/ui/:uiId`，body `{value}`/`{confirmed}`/`{cancelled:true}`；过期/未知 → `409 unknown_ui_request`（TTL = `timeout+5s`，否则 15 min） |
| 扩展 UI 通知 | 事件 `ui_notify{uiId,method,title?,message?,level?,notifyType?,statusKey?,statusText?,widgetKey?,widgetLines?,widgetPlacement?,text?}`，fire-and-forget，不要弹模态 |
| 心跳 | `data:{"type":"heartbeat","ts"}`，**无 `id:` 行、不占 seq**；建议 75 s 无帧判死重连 |
| 重连补状态 | 带 `replay:true,elapsedMs` 的 `tool_start`/`tool_progress`（无 `id:` 行），按 `id` 复用卡片 |
| 租约 | `POST /v1/sessions/:id/lease` → `{ok,live,status}`，只续活动时间绝不 spawn；SSE 断开期间 30 s 一次，`live:false` 停止 |
| 文件下载 | `GET /v1/files?path=<绝对路径>` → 二进制 + `content-disposition`；`403 path_not_allowed` / `404 file_not_found` |
