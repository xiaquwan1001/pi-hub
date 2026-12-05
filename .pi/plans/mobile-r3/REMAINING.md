# REMAINING · pi-hub（第三轮未做项，2026-12-05）

> 来源：`.pi/plans/mobile-r3/SERVER-AUDIT.md` §3 P1。本批已修 P0-1/P0-2/P0-3/P0-4 与 P1-1（follow_up），
> 以下为**已确认但未修**项，按审计原编号，不重复论证。

| 编号 | 事项 | 影响 | 建议入口 |
|---|---|---|---|
| P1-2 | `new_session` / `switch_session` 缺失 | 多会话切换要新建进程+重连 SSE；扩展 `session_before_switch` 拦截语义丢失 | `src/server.mjs` 复用 fork 的 rekey |
| P1-3 | `get_tree` 缺失 | fork 后分支树无 API | 新增 `GET /v1/sessions/:id/tree` |
| P1-4 | `bash` / `abort_bash` 缺失（连带 `bash_execution_update` 事件） | 手机端无法跑一次性 shell | 路由 + 事件透传 |
| P1-5 | SSE 无背压、无连接上限、会话关闭后不结束响应 | 慢客户端可占内存；连接数无上限 | `sse()` 加 `res.write` 返回 false 时的处理与上限 |
| P1-6 | 会话索引每次缓存过期全量同步扫盘 | 1000+ 会话时阻塞事件循环 | `sessions-index.mjs` 改增量/异步 |
| P1-7 | 无访问日志 | 线上「同 id 连续 spawn」无法归因 | 加 `req` 级结构化日志（不含 token） |
| P1-8 | `/v1/workspace` 是任意路径存在性探测器 | 可探测敏感文件是否存在 | 限制允许根目录 |
| P1-9 | 错误信息/日志泄漏绝对路径 | 信息泄露 | 统一脱敏 helper |
| P1-10 | 上传目录无配额/无清理；`MAX_LIVE` 代码默认与 unit 不一致 | 磁盘涨、口径漂移 | 配额 + `PI_HUB_MAX_LIVE` 文档对齐 |

另：`bin/pi-hub.mjs` 的 token 轮换子命令（`pi-hub token --rotate`）尚未做；
当前 journal 里历史 token 明文行仍在，建议用户在方便时轮换一次并同步手机配置。
