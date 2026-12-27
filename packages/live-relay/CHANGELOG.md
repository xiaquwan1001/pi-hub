# CHANGELOG

## 0.2.1 — 2026-12-27（并入 pi-hub-server）

- 本包从 `pi-plugins-src` 吸收并入 `pi-hub-server/packages/live-relay`：源码/扩展/测试/文档单一归属 hub 仓，pi-hub-server tarball 随附本目录并在根 `pi.extensions` 暴露扩展入口。
- 去掉 `pi-plugin-kit` 运行时依赖（`homeDir`/`readJson` 本地等价实现）；插件侧保持零运行时 npm 依赖。

## 0.2.0 — 2026-12-25（attach 回退控制平面）

- 协议 additive：`hello`/`ready` 可带 `ops:["rewind"]`；新增 `control`（hub→owner）/`control_result`/`leaf_changed` 帧，`RELAY_OPS`/`CONTROL_ERROR_CODES` 与 `buildControlFrame`/`buildControlResultFrame`/`buildLeafChangedFrame`/`normalizeOps` 导出；`validateRelayFrame` 正控 + 负控；旧帧/缺 ops 兼容。
- 客户端：`ops` 协商与 `state().ops`；入站 `control` 回调（requestId 幂等缓存 32 条 + 单飞）；`sendControlResult`（超长 text 预发送截断 ≤64KiB 不断连）/`sendLeafChanged`；handler 抛错仍回 `busy` 不悬空。
- owner 侧 `src/rewind.mjs`：落地规则同 hub（user/custom_message ⇒ before，其余 ⇒ at）、守卫对齐 pi-undo（非 idle 先 abort+waitForIdle；pending/非空草稿 busy；取消/落点不一致/缺宿主 API 如实报错）、成功后 `appendEntry("pi-undo-pin",{v:1,at:实际 leafId|null})`。
- 扩展：仅宿主有 `navigateTree` 时声明 `rewind`；控制处理成功后发 `leaf_changed` 并按新活动路径重种 turn/message 计数器；fail-open 不变。
- 测试 28 → 42 例（protocol control 正/负控；客户端控制面/幂等/截断；rewind handler 11 例；扩展控制通路集成）。

## 0.1.0 — 2026-12-24（首发）

- 新增薄扩展包 `pi-hub-live-relay`：桌面 TUI 会话通过本机 Unix socket JSONL 向 pi-hub attach relay ingress 转发冻结事件子集。
- 协议面 `src/protocol.mjs`：hello/ready/event/ping/ack/error 帧、`MAX_FRAME_BYTES=65536`、`replayWindow=0`、错误码域与 `validateRelayFrame`/`validateRelayEvent` 本地 schema/序列化校验（正控 + 负控）。
- 发现面 `src/discovery.mjs`：`PI_HUB_RELAY_SOCKET` > `listen.json.relay.socket` > XDG/`/tmp` 默认；token 显式 `relay.tokenFile` > `relay-token` > `token` 回退，重连重读（轮换不重启 TUI）；目录 0700/socket 0600/token 0600/同 uid/拒符号链接。
- 索引面 `src/relay-events.mjs`：严格同 `normalizeEvent` 的 `(turnIndex,messageIndex,blockIndex)` 计数、tool 块反查、`index===blockIndex`、`turn_end` 无索引；过滤 `assistant_message`/`user_message` 与未知/坏字段；`createIndexTracker({turnIndex,messageIndex})` 支持初值，扩展在 `session_start` 用 `countersFromEntries` 按历史活动路径条目种入（同 hub `countersFromMessages`/`advanceCounters` 口径：user⇒turnIndex+1、assistant⇒messageIndex+1，忽略 toolResult/非消息条目）。
- 客户端 `src/relay-client.mjs`：每连接 `relaySeq` 从 0、重连 `epoch+1`、心跳 ping/ack 与 60s 读超时、背压/写失败直接断连不缓存、异步退避 1s→2s→5s（ready 重置、无本地队列）；发送前用 `frameByteLength` 做 64KiB 自检（超大 `tool_start.args` 本地截断/降级保留形状，其余放不下则本地丢弃该帧，绝不发超限行、不断连）。
- 扩展入口 `extensions/pi-hub-live-relay.ts`：仅 TUI 且非 `PI_HUB=1` 启用，不注册 tool/command，fail-open。
- 测试 28 例（真实 Unix socket fake hub 集成 + 调度注入 + 阴性控制，含 resume 种子口径正/阴控与发送前 64KiB 自检）；contract-check 增加 C36 本地协议 schema/序列化对拍与 C37 hub fixture 条件对拍（fixture 目录不存在=不注册不计 SKIP；存在则空夹具 SKIP / 坏 FAIL / 好 PASS）。
