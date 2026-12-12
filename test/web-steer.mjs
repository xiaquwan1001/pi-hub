#!/usr/bin/env node
/**
 * 网页「执行中发送」语义的静态验收（r11-boot-steer 契约 B）。
 *
 * 为什么是静态断言：真行为要一条 SSE 长输出 + 一次插话，只在真机/浏览器里看得见（lane V 的活）。
 * 这里守住三条不变量：
 *   1. 执行中发送不再把 `followUp` 写死成唯一值，默认走 `steer`（立即插队）；
 *   2. 空闲发送不带 `streamingBehavior`（服务端只对执行中要这两个值）；
 *   3. 切换键 + 持久键（`pi-hub.streamingSendMode`，契约指定键名）与文案都在。
 *
 * 跑法：`node --test test/web-steer.mjs`（gate.sh --lane web 只跑 web-routes，本文件单列）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

/** 拆模块后「应用源码」= 入口 + 域模块拼接（decouple-r3 §2.3；判据不变）。 */
const app = ["app.js", "composer.js", "state.js", "net.js"].map((name) => read(`web/${name}`)).join("\n");
const html = read("web/index.html");
const css = read("web/style.css");

/** `send()` 的源码片段（到 `stop` 之前就结束，别把别的函数算进来）。 */
const sendBody = app.slice(app.indexOf("async function send"), app.indexOf("async function stop"));

/** `#btn-send-mode` 相关的三个函数片段：归一 + 画键 + 切换。 */
const modeHelpers = app.slice(
  app.indexOf("function normalizeStreamingSendMode"),
  app.indexOf("function autosize()"),
);

test("执行中发送默认 steer、显式排队才 followUp", () => {
  // 分支必须挂在 state.streaming 上（空闲发送不带 streamingBehavior）
  assert.match(sendBody, /if \(state\.streaming\) \{/, "send() 缺 state.streaming 分支");
  assert.match(
    sendBody,
    /if \(state\.streamingSendMode === "followUp"\) body\.streamingBehavior = "followUp";\s*\n\s*else body\.streamingBehavior = "steer";/,
    "执行中发送必须按发送模式二选一（默认 steer）",
  );
  // 写死成唯一值的老写法必须消失
  assert.ok(
    !/if \(state\.streaming\) body\.streamingBehavior = "followUp";/.test(sendBody),
    "仍把 followUp 写死成执行中发送的唯一值",
  );
});

test("空闲发送不带 streamingBehavior", () => {
  const promptAt = sendBody.indexOf("body = { text: finalText }");
  assert.ok(promptAt > 0, "找不到请求体构造");
  const beforeMode = sendBody.slice(promptAt, sendBody.indexOf("if (state.streaming) {"));
  assert.ok(!beforeMode.includes("streamingBehavior"), "空闲路径不应带 streamingBehavior");
});

test("发送模式归一：只有 followUp 是排队，其余（含坏值/缺省）一律 steer", () => {
  assert.match(
    modeHelpers,
    /function normalizeStreamingSendMode\(value\) \{\s*\n\s*return value === "followUp" \? "followUp" : "steer";/,
    "归一函数缺省必须落到 steer",
  );
});

test("持久键用契约指定的 localStorage 键名", () => {
  assert.ok(app.includes('"pi-hub.streamingSendMode"'), "缺 localStorage 键 pi-hub.streamingSendMode");
  assert.match(modeHelpers, /store\(STORE_KEYS\.streamingSendMode, state\.streamingSendMode\)/, "切换后没落盘");
  assert.match(
    app,
    // 拆模块后归一函数住在 composer.js：启动回放走命名空间调用（判据不变：必须回放 + 落盘键来自 state.js）
    /state\.streamingSendMode = composer\.normalizeStreamingSendMode\(store\(STORE_KEYS\.streamingSendMode\)\)/,
    "启动时没回放发送模式",
  );
});

test("切换键存在、挂在 send 之前、两种文案都有", () => {
  assert.ok(html.includes('id="btn-send-mode"'), "index.html 缺 #btn-send-mode");
  assert.ok(html.includes("⇥ 插队"), "缺「⇥ 插队」文案");
  assert.ok(html.includes('aria-label="运行中发送方式：插队"'), "缺 aria-label");
  assert.ok(modeHelpers.includes("⏳ 排队"), "缺「⏳ 排队」文案");
  // 位置：发送键左边 ⇒ 在 HTML 里出现在 #btn-send 之前
  assert.ok(html.indexOf('id="btn-send-mode"') < html.indexOf('id="btn-send"'), "#btn-send-mode 不在发送键左边");
  // 无障碍：切换时 aria-label 跟着改
  assert.match(modeHelpers, /btn\.setAttribute\("aria-label", label\)/, "切换时没更新 aria-label");
  assert.match(app, /\$\("btn-send-mode"\)\.addEventListener\("click", toggleSendMode\)/, "切换键没绑事件");
});

test("切换键有样式（.sendmode）", () => {
  assert.match(css, /\.sendmode \{/, "style.css 缺 .sendmode");
});
