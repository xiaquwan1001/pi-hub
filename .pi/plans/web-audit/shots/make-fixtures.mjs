#!/usr/bin/env node
// 网页 UI 的快照夹具（审计证据可复现）：把「表格 / 折叠块 / 工具卡 / 抽屉新建入口」
// 用真实 web/style.css + web/markdown.js 拼成两张静态页，交给无头 Firefox 截图。
// 用法：
//   node .pi/plans/web-audit/shots/make-fixtures.mjs          # 生成 /tmp/webui-{fixture,drawer}.html
//   bash .pi/plans/web-audit/shots/shoot.sh                   # 截图到本目录
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderMarkdown } from "../../../../web/markdown.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../../..");

const md = [
  "| 现象 | 根因 | 修法 |",
  "| --- | --- | --- |",
  "| `pi-hub server` → unknown command | 只认 `serve`，无别名 | `server` / `start` / `service` 作为别名 |",
  "| `serve` → 整屏 Node 栈 EADDRINUSE | `createHubServer().listen()` 没挂 `error` 监听 | `listen()` reject 打一句人话 |",
  "| 第二次 `serve` 不再提问、继续崩 | `listen.json` 在监听之前就落盘 | 只有监听成功后才写 |",
].join("\n");

const head = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<link rel="stylesheet" href="file://${path.join(ROOT, "web/style.css")}"></head>`;

const messages = `${head}
<body style="background:#0f1115;padding:16px;max-width:960px">
<div class="msg assistant">
  <details class="thinking-block"><summary><span>思考过程</span><span class="thinking-hint">128 字</span></summary>
    <div class="thinking-body">先看表格渲染…</div></details>
  <div class="bubble md">${renderMarkdown(md)}</div>
  <div class="tools">
    <details class="tool-card" open><summary><span class="tool-name">bash</span><span class="tool-state">完成 · 2.4s</span></summary>
      <div class="tool-body"><div class="tool-section"><h4>参数</h4><pre>df -h</pre></div>
      <div class="tool-section"><h4>输出</h4><pre>/dev/sda1  92% /</pre></div></div></details>
    <details class="tool-card"><summary><span class="tool-name">read</span><span class="tool-state">完成 · 55ms</span></summary>
      <div class="tool-body"><div class="tool-section"><h4>输出</h4><pre>abc</pre></div></div></details>
  </div>
  <div class="meta">ustc-dsf · 2.5s · 87.4k tokens</div>
</div>
<!-- 空正文 + 无思考的助手轮次：现在什么都不画（以前会留一个空框） -->
<div class="msg assistant"><div class="bubble md"></div></div>
</body></html>`;

const drawer = `${head}
<body style="background:#0f1115">
<div class="app" style="position:fixed;inset:0;left:300px">
  <header class="topbar"><button class="icon-btn">☰</button>
    <div class="title-block"><span class="title">mobile-r3 验收</span><span class="sub"></span></div>
    <span class="dot"></span>
    <button id="btn-new" class="icon-btn" aria-label="新建会话">＋</button>
    <button class="icon-btn">⋯</button></header>
  <main class="messages"><div class="empty">消息区</div></main>
</div>
<aside class="drawer" style="display:flex">
  <div class="drawer-head"><input id="session-search" placeholder="搜索会话…"><button class="icon-btn">✕</button></div>
  <div class="session-list">
    <div class="group-title"><span class="cwd">/home/me/pi-hub</span><button class="group-new">＋</button></div>
    <div class="session-item"><div class="name">表格线 / 工具卡 UI</div><div class="line"><span class="badge live">运行中</span> 网页版审计</div></div>
    <div class="session-item active"><div class="name">hub-gaps 收尾</div><div class="line"><span class="badge">3 小时前</span> gate 全绿</div></div>
    <div class="session-item"><div class="name">serve 别名</div><div class="line"><span class="badge">昨天</span> EADDRINUSE</div></div>
    <div class="session-item"><div class="name">旧会话</div><div class="line"><span class="badge">3 天前</span> xx</div></div>
    <div class="group-title"><span class="cwd">/home/me/pi-hub-android</span><button class="group-new">＋</button></div>
    <div class="session-item"><div class="name">真机验证</div><div class="line"><span class="badge">刚刚</span> R3</div></div>
  </div>
  <div class="drawer-foot">
    <button id="btn-new-session-toggle" class="new-session-toggle" aria-expanded="false"><span class="plus">＋</span><span>新建会话</span></button>
    <form id="new-session" class="new-session" hidden>
      <label class="field"><span>工作区 cwd</span><input value="/home/me/pi-hub"></label>
      <button class="btn primary">开始</button>
    </form>
  </div>
</aside>
</body></html>`;

fs.writeFileSync("/tmp/webui-fixture.html", messages);
fs.writeFileSync("/tmp/webui-drawer.html", drawer);
console.log("wrote /tmp/webui-fixture.html /tmp/webui-drawer.html");
