# 回退编辑与选择模型（2026-12-28）

P40 Pro / Huawei Browser，Web dist bf272ff1f27960be。通过一次性 adb reverse 加载本机构建模块和隔离的模拟 HTTP 会话；模拟旧分支、慢切换和换叶复位，不访问真实账号或生产服务。测试结束移除映射。不是签名 APK 测试。

- 编辑第一条 user，模型选择器可见。old/group/m 切到 new/group/m，立即提交改写。模型 HTTP 延迟 160 ms，第 70 ms 只有切换请求。
- 顺序：切换 → /tree e1 → 新叶复核 → 一次 prompt。模拟后端在 /tree 复位到 old，收到 prompt 时与选择器都为 new/group/m。
- node test/web-rewind.mjs 及 --selftest 覆盖切换失败、换叶复核失败、切走与未主动选择；node test/first-turn-model.mjs 以 HTTP 和假 pi RPC 核对实际 prompt 的模型、冷启动、同名提供商、分支快照及不重复 set_model。
