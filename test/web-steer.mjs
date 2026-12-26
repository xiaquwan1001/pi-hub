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
 * 2026-12-18 拆仓后修正、repo-slim-r1 G1 再收口：web 源码已并入仓内 `packages/web`（`send`/`stop`/发送模式逻辑在
 * `composer.js`，文案在 `i18n.*.js`）；旧版还读仓内 `web/**`（已删，必 ENOENT）且从未接入任何门。
 * 本文件只**只读**引用 `PI_HUB_WEB_REPO`（默认 `<server>/packages/web`），不写 web 源码。
 *
 * 跑法：`node test/web-steer.mjs`（已接入 `scripts/gate.sh --fast`）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const HUB = path.resolve(import.meta.dirname, "..");
const WEB = process.env.PI_HUB_WEB_REPO
  ? path.resolve(process.env.PI_HUB_WEB_REPO)
  : path.resolve(HUB, "packages", "web");

if (!fs.existsSync(WEB)) {
  // 与仓内「缺源码目录诚实 77 SKIP」口径一致（不是红；CI 单仓检出自带 packages/web）
  console.error(`SKIP: 缺并排兄弟仓 ${WEB}（用 PI_HUB_WEB_REPO 指定路径）`);
  process.exit(77);
}

const read = (rel) => fs.readFileSync(path.join(WEB, rel), "utf8");

/** 拆模块后「应用源码」= 入口 + 输入区/状态/网络模块拼接（判据不变）。 */
const app = ["app.js", "composer.js", "state.js", "net.js"].map(read).join("\n");
const composer = read("composer.js");
const html = read("index.html");
const css = read("style.css");
const i18nZh = read("i18n.zh-CN.js");

/** `send()` 的源码片段（到 `stop()` 之前就结束，别把别的函数算进来）。 */
const sendBody = composer.slice(composer.indexOf("export async function send()"), composer.indexOf("export async function stop()"));

/** `#btn-send-mode` 相关的函数片段：归一 + 画键 + 切换（`renderSendMode` 到 `autosize` 之前）。 */
const modeHelpers = composer.slice(
  composer.indexOf("export function normalizeStreamingSendMode"),
  composer.indexOf("export function autosize()"),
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
  const promptAt = sendBody.indexOf("const body = { text: finalText };");
  assert.ok(promptAt >= 0, "找不到请求体构造");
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
    // 归一函数住在 composer.js：启动回放走命名空间调用（判据不变：必须回放 + 落盘键来自 state.js）
    /state\.streamingSendMode = composer\.normalizeStreamingSendMode\(store\(STORE_KEYS\.streamingSendMode\)\)/,
    "启动时没回放发送模式",
  );
});

test("切换键存在、挂在 send 之前、两种文案都有", () => {
  assert.ok(html.includes('id="btn-send-mode"'), "index.html 缺 #btn-send-mode");
  assert.ok(html.includes('data-i18n="composer.sendModeSteer"'), "index.html 缺发送方式文案键");
  assert.ok(html.includes("aria-label:composer.sendModeAriaSteer"), "index.html 缺 aria-label 文案键");
  assert.ok(i18nZh.includes('"composer.sendModeSteer": "⇥ 插队"'), "缺「⇥ 插队」文案（zh-CN）");
  assert.ok(i18nZh.includes('"composer.sendModeQueue": "⏳ 排队"'), "缺「⏳ 排队」文案（zh-CN）");
  // 位置：发送键左边 ⇒ 在 HTML 里出现在 #btn-send 之前
  assert.ok(html.indexOf('id="btn-send-mode"') < html.indexOf('id="btn-send"'), "#btn-send-mode 不在发送键左边");
  // 无障碍：切换时 aria-label 跟着改
  assert.match(modeHelpers, /btn\.setAttribute\("aria-label", t\("composer\.sendModeAria", \{ mode \}\)\)/, "切换时没更新 aria-label");
  assert.match(composer, /\$\("btn-send-mode"\)\.addEventListener\("click", toggleSendMode\)/, "切换键没绑事件");
});

test("切换键有样式（.sendmode）", () => {
  assert.match(css, /\.sendmode \{/, "style.css 缺 .sendmode");
});
