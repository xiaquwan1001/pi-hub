# Web 输入与会话边界：P40 Pro 验证记录

2026-12-28 10:45（UTC+8），华为 P40 Pro（ELS-AN00），Huawei Browser 11.1.2.332 / Chromium 88。Web 提交 `a35c290`（合入 `8ea22e4`，两者 Web 内容相同），`scripts/build-web.mjs` 构建标识 `e4ffd92fc860a1bf`。

通过临时 adb reverse 访问回环静态页，加载 dist 的带版本模块与实际 app.js 接线。页面内用测试数据模拟 fetch 和队列 API，控制 SSE 与 HTTP 的到达顺序；输入框派发可取消的 KeyboardEvent，队列编辑点击真实 DOM 按钮。未连接生产服务，未改薄壳配置；结束已移除临时映射。此处验证的是**真机浏览器处理指定事件和回包的行为**，不是系统输入法手工选词或 APK 端到端测试。

| 场景 | 结果 | 页面回传值 |
|---|---|---|
| send source | PASS | `{"posts":0,"draft":"B draft"}` |
| history stale response | PASS | `["b"]` |
| queue SSE before HTTP | PASS | `{"body":{"id":"q1"},"draft":"one\n\ndraft","left":["two"]}` |
| IME Enter | PASS | `{"isComposing":true,"keyCode":229,"posts":0,"draft":"候选词"}` |
| IME completion keys | PASS | `"/fi"` |
| normal Escape/Shift+Enter/Enter | PASS | `{"posts":["/v1/sessions/B/prompt"],"toast":"已取回 1 条排队消息","draft":""}` |

对应自动化回归：`node test/web-drafts.mjs`、`node test/web-stream-dup.mjs`、`node scripts/build-web.mjs && node test/web-render.mjs --only=scenario-Q2,scenario-M,scenario-QR,scenario-SLASH`。
