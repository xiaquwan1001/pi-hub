#!/usr/bin/env node
/**
 * 移动端视觉 R1-C：薄壳欢迎/空首页在手机竖屏的自适应回归。
 *
 * 用户真机反馈（2026-01-01）：欢迎区按横版电脑宽度排版，π 圆标/标题整体偏右且标题被裁，
 * 建议 chip 文字超出屏幕右侧。根因是 `#messages`（flex 列）里的 `.welcome` 用 `margin: auto`
 * 取消 stretch、按最长 chip 的 max-content 撑宽，且 chip 没有 max-width/换行约束。
 *
 * 判据：
 *   S 静态 CSS/行为不变量：薄壳作用域限定；.welcome 占满宽度且仅上下 auto；chip 可换行/不 nowrap 撑宽；
 *     欢迎态 JS 行为（建议填草稿并聚焦不发送、cwd chip 走 onPickCwd）保持不变。
 *   B 真 Firefox 几何：320/360/393/430 宽（含 393×520 键盘短视口）下无横向溢出/裁切，
 *     欢迎区与各 chip 居中且留安全边距，顶栏/输入条不被挤压，纵向空间不足时 #messages 可滚动到底；
 *     长文案挤出时也只在 #messages 内纵向滚动、不横向溢出。
 * 缺 Firefox ⇒ 静态断言照跑、浏览器部分 SKIP 77（不假绿）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const WEB = path.resolve(REPO, "packages", "web");
const FIREFOX = process.env.PI_FIREFOX_BIN || "/usr/bin/firefox";
const EVAL_TIMEOUT_MS = Number(process.env.PI_HUB_WELCOME_TIMEOUT_MS || 20000) || 20000;

let failures = 0;
const line = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------------------------------------------------------------- 静态断言
const rawCss = fs.readFileSync(path.join(WEB, "style.css"), "utf8");
const welcomeSrc = fs.readFileSync(path.join(WEB, "shell-welcome.js"), "utf8");
const block = (selector) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s*");
  const m = rawCss.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return m ? m[1] : "";
};
const welcomeCss = block("html.pihub-shell .welcome");
const welcomeTitleCss = block("html.pihub-shell .welcome-title");
const welcomeChipsCss = block("html.pihub-shell .welcome-chips");
const welcomeChipCss = block("html.pihub-shell .welcome-chip");
const welcomeCwdCss = block("html.pihub-shell .welcome-cwd-chip");

line(
  "S1 薄壳欢迎块占满内容宽且不撑出视口（flex:0 0 auto / width:100% / max-width:100% / min-width:0 / 仅上下 auto 居中）",
  /flex:\s*0\s+0\s+auto/.test(welcomeCss) &&
    /width:\s*100%/.test(welcomeCss) &&
    /max-width:\s*100%/.test(welcomeCss) &&
    /min-width:\s*0/.test(welcomeCss) &&
    /margin:\s*auto\s+0\s*;/.test(welcomeCss) &&
    !/margin:\s*auto\s*;/.test(welcomeCss),
);
line(
  "S2 标题/chips 容器宽度受控可换行（不靠缩小字号或设备宽度硬编码）",
  /max-width:\s*100%/.test(welcomeTitleCss) &&
    /min-width:\s*0/.test(welcomeTitleCss) &&
    /overflow-wrap:\s*anywhere/.test(welcomeTitleCss) &&
    /width:\s*100%/.test(welcomeChipsCss) &&
    /max-width:\s*100%/.test(welcomeChipsCss) &&
    /min-width:\s*0/.test(welcomeChipsCss),
);
line(
  "S3 建议 chip 可换行且受视口宽度约束（仅 cwd chip 保留单行受控省略）",
  /max-width:\s*100%/.test(welcomeChipCss) &&
    /min-width:\s*0/.test(welcomeChipCss) &&
    /white-space:\s*normal/.test(welcomeChipCss) &&
    /overflow-wrap:\s*anywhere/.test(welcomeChipCss) &&
    !/white-space:\s*nowrap/.test(welcomeChipCss) &&
    /max-width:\s*100%/.test(welcomeCwdCss) &&
    /text-overflow:\s*ellipsis/.test(welcomeCwdCss) &&
    /white-space:\s*nowrap/.test(welcomeCwdCss) &&
    !/:has\(/.test(welcomeCss + welcomeTitleCss + welcomeChipsCss + welcomeChipCss + welcomeCwdCss),
);
line(
  "S4 欢迎态行为保留：建议填草稿并聚焦不发送、cwd chip 走 onPickCwd、i18n key 不变",
  welcomeSrc.includes('t("shell.welcomeTitle")') &&
    welcomeSrc.includes('["shell.suggestProjects", "shell.suggestToday"]') &&
    welcomeSrc.includes('prompt.value = t(key)') &&
    welcomeSrc.includes("prompt.focus()") &&
    !/send\(/.test(welcomeSrc) &&
    !/btn-send/.test(welcomeSrc) &&
    welcomeSrc.includes("welcome-cwd-chip") &&
    welcomeSrc.includes("onPickCwd") &&
    welcomeSrc.includes("displayPathLabel(cwd, null)"),
);

if (!fs.existsSync(FIREFOX)) {
  console.log(`SKIP web-welcome-layout 浏览器部分 — 找不到 ${FIREFOX}（装 firefox 或设 PI_FIREFOX_BIN）；静态断言见上`);
  process.exit(failures ? 1 : 77);
}

// ---------------------------------------------------------------- 真 Firefox 几何夹具
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-welcome-"));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-welcome-profile-"));
fs.writeFileSync(
  path.join(profile, "user.js"),
  [
    'user_pref("intl.accept_languages", "zh-CN");',
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("toolkit.telemetry.enabled", false);',
    'user_pref("network.proxy.type", 0);',
    'user_pref("browser.startup.page", 0);',
  ].join("\n") + "\n",
);

process.env.PI_HUB_CONFIG_DIR = tmp;
process.env.PI_HUB_WEB_ROOT = WEB;
process.env.PI_HUB_SESSIONS_DIR = path.join(tmp, "sessions");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(tmp, "sessions");
fs.mkdirSync(path.join(tmp, "sessions"), { recursive: true });

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on("error", reject);
  });

const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({});
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;

const port = await freePort();
const ff = spawn(FIREFOX, ["-headless", "-no-remote", "-profile", profile, "--remote-debugging-port", String(port)], {
  stdio: ["ignore", "pipe", "pipe"],
});
let wsUrl = null;
const sniff = (data) => {
  const m = data.toString().match(/ws:\/\/\S+/);
  if (m && !wsUrl) wsUrl = m[0];
};
ff.stdout.on("data", sniff);
ff.stderr.on("data", sniff);

const cleanup = () => {
  try {
    if (ff.exitCode === null) ff.kill("SIGKILL");
  } catch {
    /* ignore */
  }
  for (const dir of [tmp, profile]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
};

let ws = null;
try {
  const started = Date.now();
  while (!wsUrl && Date.now() - started < 15000) {
    await new Promise((r) => setTimeout(r, 120));
    if (ff.exitCode !== null) throw new Error(`firefox 提前退出（code ${ff.exitCode}）`);
  }
  if (!wsUrl) throw new Error("firefox 没有暴露 BiDi 端点");
  ws = new WebSocket(`${wsUrl}/session`);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("BiDi WebSocket 连接失败")), { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    const p = msg.id && pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.type === "success") p.resolve(msg.result);
    else p.reject(new Error(`${p.method} 失败：${JSON.stringify(msg.error ?? msg).slice(0, 300)}`));
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`等待 ${method} 超时`)), EVAL_TIMEOUT_MS);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send("session.new", { capabilities: {} });
  await send("script.addPreloadScript", {
    functionDeclaration: `() => {
      window.__errs = [];
      addEventListener("error", (e) => window.__errs.push("ERR " + e.message));
      addEventListener("unhandledrejection", (e) => window.__errs.push("REJ " + String(e.reason)));
    }`,
  });
  const tree = await send("browsingContext.getTree", {});
  const context = tree.contexts[0].context;
  const evaluate = async (expression) => {
    const res = await send("script.evaluate", { expression, target: { context }, awaitPromise: true, resultOwnership: "none" });
    if (res?.type === "exception") throw new Error(`页面异常：${JSON.stringify(res.exceptionDetails).slice(0, 400)}`);
    const value = res?.result?.value;
    return value === undefined ? null : value;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  await send("browsingContext.navigate", { context, url: `${base}/`, wait: "complete" });
  await sleep(1200);
  // 跳过首次引导层（否则它会持有焦点/遮挡欢迎区交互）。
  await evaluate(`localStorage.setItem("pihub.firstRunSeen", "1"); true`);
  const loginStatus = await evaluate(
    `fetch("/v1/web/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: ${JSON.stringify(hub.token)} }) }).then((r) => r.status)`,
  );
  if (loginStatus !== 200) throw new Error(`web login 失败：${loginStatus}`);
  await send("browsingContext.navigate", { context, url: `${base}/`, wait: "complete" });
  await sleep(2800);

  // 切到薄壳作用域并重画欢迎态（与真薄壳注入 html.pihub-shell 后 renderMessages 同一路径）。
  await evaluate(`(async () => {
    document.documentElement.classList.add("pihub-shell");
    const { renderMessages } = await import("/messages.js");
    renderMessages();
  })()`);
  await sleep(200);

  const VIEWPORTS = [
    [320, 568, "超窄竖屏"],
    [360, 640, "常见小屏"],
    [393, 852, "主流竖屏"],
    [430, 932, "大屏竖屏"],
    [393, 520, "键盘弹出短视口"],
  ];

  const measure = async (w, h) => {
    await send("browsingContext.setViewport", { context, viewport: { width: w, height: h } });
    await sleep(120);
    return JSON.parse(
      await evaluate(`(() => {
        const m = document.getElementById("messages");
        const welcome = document.querySelector(".welcome");
        if (!welcome) return JSON.stringify({ missing: true });
        const logo = welcome.querySelector(".welcome-logo");
        const title = welcome.querySelector(".welcome-title");
        const chipsBox = welcome.querySelector(".welcome-chips");
        const chips = [...welcome.querySelectorAll(".welcome-chip")];
        const suggestions = chips.filter((c) => !c.classList.contains("welcome-cwd-chip"));
        const topbar = document.querySelector(".topbar");
        const composer = document.querySelector(".composer");
        const prompt = document.getElementById("prompt");
        const rect = (el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        const mr = rect(m);
        const wr = rect(welcome);
        const cr = rect(composer);
        const tr = rect(topbar);
        const pr = rect(prompt);
        const vw = innerWidth;
        const vh = innerHeight;
        const withinViewport = (r) => r.left >= -0.5 && r.right <= vw + 0.5;
        const safeViewport = (r) => r.left >= 19.5 && r.right <= vw - 19.5;
        const centered = (r) => Math.abs((r.left + r.right) / 2 - vw / 2) <= 1.5;
        const noClipX = (el) => el.scrollWidth <= el.clientWidth + 1;
        const chipsOut = chips.map((c) => ({
          cwd: c.classList.contains("welcome-cwd-chip"),
          r: rect(c),
          noClipX: noClipX(c),
          textOverflow: getComputedStyle(c).textOverflow,
          whiteSpace: getComputedStyle(c).whiteSpace,
        }));
        const titleStyle = getComputedStyle(title);
        const beforeTop = wr.top;
        const canScrollY = m.scrollHeight > m.clientHeight + 1;
        m.scrollTop = m.scrollHeight;
        const wrAfter = rect(welcome);
        const bottomReachable = wrAfter.bottom <= mr.bottom + 1 && wrAfter.bottom <= cr.top + 1;
        m.scrollTop = 0;
        const wrAt0 = rect(welcome);
        const topReachable = wrAt0.top >= mr.top - 1;
        return JSON.stringify({
          missing: false,
          vw, vh,
          docScrollWidth: document.documentElement.scrollWidth,
          bodyScrollWidth: document.body.scrollWidth,
          mScrollWidth: m.scrollWidth,
          mClientWidth: m.clientWidth,
          mScrollHeight: m.scrollHeight,
          mClientHeight: m.clientHeight,
          canScrollY,
          wr, mr, cr, tr, pr,
          logoR: rect(logo),
          titleR: rect(title),
          chipsBoxR: rect(chipsBox),
          chipsOut,
          titleNoClipX: noClipX(title),
          titleScrollWidth: title.scrollWidth,
          titleClientWidth: title.clientWidth,
          titleOverflowWrap: titleStyle.overflowWrap,
          suggestNoWrap: suggestions.every((c) => getComputedStyle(c).whiteSpace !== "nowrap"),
          suggestNoClipX: suggestions.every(noClipX),
          withinViewport: [wr, rect(logo), rect(title), rect(chipsBox), ...chips.map(rect)].every(withinViewport),
          safeViewport: [rect(logo), rect(title), ...chips.map(rect)].every(safeViewport),
          centered: [rect(logo), rect(title), rect(chipsBox), ...chips.map(rect)].every(centered),
          welcomeWithinMessagesX: wr.left >= mr.left - 1 && wr.right <= mr.right + 1,
          welcomeWidthFits: wr.width <= m.clientWidth + 1 && wr.right - wr.left <= vw - 31,
          topReachable,
          bottomReachable,
          topbarOk: tr.top >= -0.5 && tr.bottom <= vh + 0.5,
          composerOk: cr.top >= tr.bottom - 1 && cr.bottom <= vh + 1 && pr.height > 0 && pr.bottom <= vh + 1,
          noDocOverflowX: document.documentElement.scrollWidth <= vw + 1 && document.body.scrollWidth <= vw + 1,
          noMessagesOverflowX: m.scrollWidth <= m.clientWidth + 1,
          beforeTop,
        });
      })()`),
    );
  };

  for (const [w, h, label] of VIEWPORTS) {
    const g = await measure(w, h);
    const ok =
      !g.missing &&
      g.noDocOverflowX &&
      g.noMessagesOverflowX &&
      g.withinViewport &&
      g.safeViewport &&
      g.centered &&
      g.welcomeWithinMessagesX &&
      g.welcomeWidthFits &&
      g.titleNoClipX &&
      g.suggestNoWrap &&
      g.suggestNoClipX &&
      g.topReachable &&
      g.bottomReachable &&
      g.topbarOk &&
      g.composerOk;
    const failed = [];
    if (g.missing) failed.push("missing");
    if (!g.noDocOverflowX) failed.push("docOverflowX");
    if (!g.noMessagesOverflowX) failed.push("messagesOverflowX");
    if (!g.withinViewport) failed.push("notWithinViewport");
    if (!g.safeViewport) failed.push("safePadding");
    if (!g.centered) failed.push("notCentered");
    if (!g.welcomeWithinMessagesX) failed.push("welcomeMessagesX");
    if (!g.welcomeWidthFits) failed.push("welcomeWidth");
    if (!g.titleNoClipX) failed.push(`titleClipped(${g.titleScrollWidth}/${g.titleClientWidth})`);
    if (!g.suggestNoWrap) failed.push("suggestNowrap");
    if (!g.suggestNoClipX) failed.push("suggestClipX");
    if (!g.topReachable) failed.push("topUnreachable");
    if (!g.bottomReachable) failed.push("bottomUnreachable");
    if (!g.topbarOk) failed.push("topbar");
    if (!g.composerOk) failed.push("composer");
    line(
      `B ${w}×${h} ${label}：欢迎区完整可见/居中、无横向溢出、输入条可达`,
      ok,
      ok ? "" : failed.join(",") + " " + JSON.stringify({ wr: g.wr, mr: g.mr, cr: g.cr, title: [g.titleScrollWidth, g.titleClientWidth] }),
    );
  }

  // 行为：建议 chip 原生 click 填进草稿并聚焦（不发送）。
  try {
    await send("browsingContext.activate", { context });
  } catch {
    /* 部分 Firefox 版本无 activate；用 hasFocus 兜底说明 */
  }
  await sleep(100);
  const behavior = JSON.parse(
    await evaluate(`(() => {
      const chip = document.querySelector(".welcome-chip:not(.welcome-cwd-chip)");
      const prompt = document.getElementById("prompt");
      prompt.value = "";
      chip.click();
      return JSON.stringify({
        value: prompt.value,
        expected: chip.textContent,
        focused: document.activeElement === prompt,
        activeId: document.activeElement && document.activeElement.id,
        hasFocus: document.hasFocus(),
        cwdChip: !!document.querySelector(".welcome-cwd-chip"),
      });
    })()`),
  );
  line(
    "B 行为：建议 chip 点击填入草稿并聚焦、cwd chip 仍在",
    behavior.value === behavior.expected && behavior.value.length > 0 && behavior.focused && behavior.cwdChip,
    JSON.stringify(behavior),
  );

  // 纵向溢出路径：393×520 长文案把欢迎区撑高，只能在 #messages 内纵向滚动，不能横向溢出或挤压输入条。
  await send("browsingContext.setViewport", { context, viewport: { width: 393, height: 520 } });
  await sleep(100);
  const overflow = JSON.parse(
    await evaluate(`(() => {
      const chip = document.querySelector(".welcome-chip:not(.welcome-cwd-chip)");
      const old = chip.textContent;
      chip.textContent = "请帮我梳理当前项目结构并列出最近修改的关键文件与待办事项".repeat(4);
      const m = document.getElementById("messages");
      const welcome = document.querySelector(".welcome");
      const composer = document.querySelector(".composer");
      const rect = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
      const vw = innerWidth, vh = innerHeight;
      const mr = rect(m);
      const wr0 = rect(welcome);
      const cr = rect(composer);
      const chipR = rect(chip);
      const canScroll = m.scrollHeight > m.clientHeight + 1;
      const topAtStart = wr0.top >= mr.top - 1;
      m.scrollTop = m.scrollHeight;
      const wrBottom = rect(welcome).bottom;
      const bottomAtEnd = wrBottom <= mr.bottom + 1 && wrBottom <= cr.top + 1;
      m.scrollTop = 0;
      chip.textContent = old;
      return JSON.stringify({
        canScroll,
        topAtStart,
        bottomAtEnd,
        noDocOverflowX: document.documentElement.scrollWidth <= vw + 1 && document.body.scrollWidth <= vw + 1,
        noMessagesOverflowX: m.scrollWidth <= m.clientWidth + 1,
        chipFitsX: chipR.left >= 19.5 && chipR.right <= vw - 19.5,
        composerOk: cr.top >= 0 && cr.bottom <= vh + 1,
        chipNoClipX: chip.scrollWidth <= chip.clientWidth + 1,
      });
    })()`),
  );
  line(
    "B 393×520 长文案：欢迎区在 #messages 内纵向可滚动、不裁切上下、不横向溢出/不挤输入条",
    overflow.canScroll &&
      overflow.topAtStart &&
      overflow.bottomAtEnd &&
      overflow.noDocOverflowX &&
      overflow.noMessagesOverflowX &&
      overflow.chipFitsX &&
      overflow.composerOk &&
      overflow.chipNoClipX,
    JSON.stringify(overflow),
  );

  const errs = JSON.parse(await evaluate("JSON.stringify(window.__errs || [])"));
  line("B 页面无脚本错误", errs.length === 0, errs.join(" | ").slice(0, 300));
} catch (err) {
  failures++;
  console.error(`FAIL web-welcome-layout 执行异常：${err?.stack || err}`);
} finally {
  try {
    ws?.close();
  } catch {
    /* ignore */
  }
  cleanup();
}

console.log(failures ? `\nWEB-WELCOME-LAYOUT: FAIL (${failures})` : "\nWEB-WELCOME-LAYOUT: OK");
process.exit(failures ? 1 : 0);
