# 宿主后台保活验收（2026-12-28）

## 复跑

在服务端仓根，指定已安装的 Pi CLI 和兼容 v1 会话保活的扩展入口。测试只创建临时会话和回环 HTTP 模型，不需要外部模型、生产配置或在用的 Hub。

```sh
node test/host-liveness.mjs
node test/hub-auto-liveness.mjs
node test/hub-auto-liveness.mjs --selftest
node test/liveness-reclaim.mjs --selftest
PI_HUB_PI_BIN=/path/to/pi PI_HUB_TEST_PROVIDER=/path/to/pi-subagents/index.ts \
  node test/host-liveness-rpc.mjs --long
```

## 实测结果

- Linux，Pi 1.12.0，pi-subagents 5d9cde8a，Node 24.11.1。对本次源码执行 `npm pack`，在独立临时目录解包，把上述 RPC 测试放到包的 `test/` 下运行。真实 RPC 父进程派发 detached delegate，子任务在回环模型处等待超过第一次租约截止时间（60 秒）。
- 第一轮 `settled idle held true`；每 5 秒检查一次，即便空闲阈值设为 0，周期回收与容量淘汰均未选中父会话。跨过截止时间后确认续租。期间有普通 widget 通知，内容时间未变；私有保活帧未出现在订阅流或回放环中。
- 放行子任务后，父会话收到结果并自动进入第二轮，随后 `settled idle held false` → `release … settled`，注册表移除该会话。两次结算，`HOST-LIVENESS-RPC: PASS`。
- Node 22.22.1、24.11.1：保活、插件边界、容量淘汰、live SSE、空闲更新与事件透传专项及判活阴性控制通过。模拟时钟覆盖多次续期、失联、出错或跨会话的 provider、重载后不再注册、fork 隔离。HTTP/SSE 断言区分 `active` 与 `parked`，显式停止仍有效。
- Node 26.13.1：`bash scripts/gate.sh --fast` 返回 0（FAIL=0、SKIP=0、ADVISORY=1，既有 behavior-intents 告警）；协议兼容 10/10。配套 Android 只读快照 09c41b2，协议版本仍为 1。
- 额外在本机 Node 24.11.1 上跑整套 --fast，正文搜索时间排序夹具、live-relay 目录式测试入口失败；均在未改动的 4a7afdd 上复现。显式运行 `node --test packages/live-relay/test/*.test.mjs` 为 42/42。本次不改搜索或中继。

本记录只覆盖新进程；不包含重启生产服务或向既有会话投递消息。
