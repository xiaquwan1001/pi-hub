# 分组切换与首发模型：集成验证

2026-12-28 11:53（UTC+8），集成提交 `9e77c5a`，Web 构建 `ee8a38d023f4c943`。华为 P40 Pro（ELS-AN00），Huawei Browser 11.1.2.332 / Chromium 88.0.4324.93。

通过临时 adb reverse 访问回环静态页，加载 dist 的带版本 app.js 和实际模块。使用测试数据和模拟 HTTP 响应；未连接生产服务，未改薄壳配置，测试后移除临时映射。分组创建使用页面表单，随后通过 adb input 在屏幕上点按、滑动和长按，页面记录浏览器事件和抽屉结果。不是 APK 端到端测试。

| 操作 | 实测结果 |
|---|---|
| 原组 g1 含 /a，新建 g2 勾选 /b | 自动选中 g2，抽屉显示 /b |
| 点未分组 → g2 → g1 → g2 | 依次只显示 /c → /b → /a → /b。四次 click 均为 isTrusted，目标均为对应标签 |
| 选中 g2，将 g1 拖到 g2 后面（250 ms） | 顺序 g2,g1；选中 g2，仍只显示 /b |
| 长按 g1（580 ms） | 菜单打开，当前仍为 g2，/b 未变 |
| 新草稿 /a 选 test/m1 → /b → /a，发首条 | /b 无选择，/a 恢复 test/m1；一次建会话请求携带 test/m1，随后一次 prompt |
| 已有会话切模型后立即发送 | 等待期间只有 model 请求；返回 400 时保留原文、不发 prompt；返回 200 后才发一次 prompt |

模型选择和发送由页面 change 事件和 composer.send 驱动，真机只验证浏览器侧请求时序。服务端以 `node test/first-turn-model.mjs` 验证 HTTP / RPC 生效确认、并发、失败及重试。

## 浏览器回归

`node scripts/build-web.mjs && node test/web-render.mjs --only=scenario-N4,scenario-WG,scenario-GROUP-ADD`：Firefox BiDi 的 N4（R8）使用 input.performActions，不用绕过指针捕获的 DOM click()。在 0.87.3 上仅此项失败（仍为 __all__，工作区为空）；修复后选中 g2，两个目录都恢复。集成后全量 web-render 235 项通过、web-drafts 62 条判据通过、web-new-session 通过；`bash scripts/gate.sh --fast` 结果 FAIL=0、SKIP=0、ADVISORY=1（既有 behavior-intents）。
