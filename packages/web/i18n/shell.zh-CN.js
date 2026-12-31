// 「薄壳桥（T7 切换前置）」键表：经典脚本，由 ESM 侧 i18n.zh-CN.js 以副作用 import 消费
// （从 globalThis 取同一对象）；与 en 表键集合对称。覆盖：分享桥失败/超限/类型提示 / 外部分享入提示 /
// 设置弹层 TLS pin 行（零新增 A12 锚点）。
globalThis.PIHUB_I18N_SHELL_ZH_CN = {
  "shell.shareFailed": "系统分享失败",
  "shell.shareBridgeFailed": "系统分享被拒绝或失败",
  "shell.shareTooLarge": "文件过大，无法分享（上限 8 MB）",
  "shell.shareUnsupportedType": "不支持分享该文件类型",
  "shell.shareToSystem": "已打开系统分享面板（可保存或发送）",
  "shell.shareIncoming": "已把分享内容填入输入框",
  "shell.tlsPinLabel": "主机证书指纹（TLS pin）",
  "shell.tlsPinPlaceholder": "sha256/…, sha256/…",
  "shell.tlsPinHint": "只对这里配了 pin 的主机生效；系统 CA 主机走 Android 信任库，没有第二道钉子（D15）。填当前主机（{host}）的 sha256/… 指纹，多个用逗号分隔；回车或失焦保存。清空后回车或失焦即删除 pin（配错会拦截连接，须在此清空恢复）。",
  "shell.tlsPinSaved": "已保存 {host} 的证书指纹",
  "shell.tlsPinCleared": "已清空 {host} 的证书指纹",
  "topbar.autoRead": "自动朗读",
  "shell.promptPlaceholder": "给 Pi 发送消息…",
  "shell.systemNotice": "系统提示",
  "shell.expand": "展开",
  "shell.collapse": "收起",
  "shell.welcomeTitle": "有什么可以帮您的？",
  "shell.suggestProjects": "看看我电脑上正在进行的项目",
  "shell.suggestToday": "总结一下今天的会话",
  "shell.workdirChip": "工作目录：{path}",
  "shell.workdirSelect": "选择工作目录",
  "modelFormat.turnDuration": "耗时 {duration}",
  "messages.turnShare": "转发",
  "messages.turnShareTitle": "转发这条回答",
};
