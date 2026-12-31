# Hub 远程审批（可选本地 Pi 包）

默认关闭。仅供信任主机用户、工作区、Pi 和已加载扩展的单用户部署使用。**不是同一系统用户内的安全沙箱**，也不是 WebAuthn 式的人在场证明。已通过端点鉴权的客户端能作答；不要把设备令牌、浏览器会话或管理员权限交给模型。不要在不受信任的浏览器、代理或扩展上输入密码。

## 首装

1. Linux，需可执行的 /usr/bin/python3、直接启动 Pi 的受信任 PATH（包装脚本必须 exec），Pi 1.12.0 已测。使用新的、专供 Hub 的 Pi 用户目录，先在其中完成模型配置。不要让不受信任的项目加载扩展。此适配包不是桌面 TUI 插件；不改原桌面配置。
2. 在含此目录的 Hub 源码或安装包根目录执行以下**管理员手动**步骤。Pi 对本地路径不复制也不安装依赖，因此用持久的独立目录。不要在 Hub 的 dependencies 或根 pi.extensions 里再登记一次。上游 core 与 sudo 必须保持同版、同一实例。

~~~bash
export PI_CODING_AGENT_DIR="$HOME/.local/share/pi-hub/approval-agent"
adapter="$PI_CODING_AGENT_DIR/optional/pi-hub-remote-approval"
mkdir -p "$adapter"
cp packages/remote-approval/{index.ts,package.json,README.md} "$adapter/"
npm --prefix "$adapter" install --ignore-scripts --legacy-peer-deps --omit=dev
pi install "$adapter"
~~~

3. 确认该目录的 Pi packages 只有**一个** sudo 工具来源。不得同时启用 npm:@pi-archimedes/sudo、套件中自带的 sudo 或其它同名工具，不用 -e 抢注。保持 archimedes.sudo.confirmWhenCached 为 true（默认）。用同一个 PI_CODING_AGENT_DIR 启动 Hub，保留鉴权，PI_HUB_EXTENSIONS 不设置（默认自动发现），在 Hub 进程环境显式设置 PI_HUB_REMOTE_SUDO=1。仅对新创建的 live 子进程有效；attach、extensions:none、NO_AUTH 或无法核对对端时不可用。Hub 直连 HTTPS 并验证证书；HTTP 只允许无代理头的本机回环直连。
4. 用已登录的 Web 或手机客户端，先测试拒绝、取消及离线桩。真实验收只由用户本人核对命令与理由后，在同一个客户端的掩码输入框中完成。不要把口令放到聊天、参数、环境变量、文件或诊断日志中。旧客户端不支持时请取消；禁止退回明文。沿用原有端点鉴权，无需为了审批再次配对、获取 OTP 或申请 operator 权限。

## 范围和回滚

- **默认不限命令**，不需要预登记。可选 `PI_HUB_REMOTE_SUDO_COMMANDS` 只在服务端生效，例如 `'["/usr/bin/id -u","id -g"]'`。配置后按上游 trim 后的整条命令逐字匹配，不展开通配符。`[]` 表示全拒；非法 JSON、非数组或无效条目会关闭本次审批通道，不影响会话启动。取消设置即恢复不限命令。命令和理由会进入普通工具历史，不能含秘密。
- 复用上游 sudo -S：在 NOPASSWD、系统票据有效或某些 PAM 策略下，sudo 可能不读取 stdin，输入可留给后续程序。**无法保证目标程序不读取或转发 stdin 时不要启用**。清除工具缓存不等于撤销系统票据。Hub、Pi 和浏览器在传递期间会接触明文内存，不承诺安全擦除，禁用请求体记录。拒绝或超时发生在执行前；已启动的命令不能靠关闭页面回滚。
- 关闭：取消待答、结束现有 live 会话，移除 Hub 环境中的两个开关，按部署流程重新启动实例。在同一个专用 Pi 目录执行 pi remove "$adapter"，或从其 packages 删除本地路径；原桌面环境不受影响。旧 /bridge 路由没有恢复。

## 无特权验证

在 Hub 仓根运行 `node test/approval-channel.mjs`；再用 `PI_HUB_TEST_MODULES="$adapter/node_modules" node test/approval-rpc.mjs`。后者临时创建独立 HOME、配对身份、loopback 假模型和真实 Pi RPC，唯一 spawner 是只认随机测试哨兵的桩。STUB_OK 不等于真实 UID 0。技术边界见[插件适配说明](../../docs/PLUGIN-BRIDGE.md#6-可选远程审批)。
