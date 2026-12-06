#!/usr/bin/env node
// src/public-url.mjs 单测 + reachPlan 与公网入口的联动。
// 为什么要钉：Funnel / 反代的地址**不在网卡上**，只能从 env 或 `tailscale serve status` 发现；
// 判错一边要么把能用的路说成「还没开」（用户反馈的原始症状），要么把不存在的地址塞进候选表。
import assert from "node:assert/strict";
import {
  createPublicEntryCache,
  normalizePublicUrl,
  parseServeStatus,
  selectPublicEntry,
  serveTargetsPort,
} from "../src/public-url.mjs";
import { classifyInterfaces, formatReachLines, reachPlan } from "../src/reach.mjs";

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL ${name} — ${err.message}`);
  }
}

// 本机实测的 `tailscale serve status` 输出（Funnel 开、代理 127.0.0.1:6768）
const SERVE_FUNNEL = `# Funnel on:
#     - https://xuqianhui.tail7a2807.ts.net

https://xuqianhui.tail7a2807.ts.net (Funnel on)
|-- / proxy http://127.0.0.1:6768
`;
const SERVE_TAILNET_ONLY = `https://xuqianhui.tail7a2807.ts.net (tailnet only)
|-- / proxy http://127.0.0.1:6768
`;
const SERVE_OTHER_PORT = `https://xuqianhui.tail7a2807.ts.net (Funnel on)
|-- / proxy http://127.0.0.1:8080
`;

const IFACES = {
  lo: [{ family: "IPv4", address: "127.0.0.1", internal: true }],
  enp4s0: [{ family: "IPv4", address: "192.168.42.97", internal: false }],
  tailscale0: [{ family: "IPv4", address: "100.126.217.90", internal: false }],
};

check("normalizePublicUrl：补 https、去尾斜杠、空值 null", () => {
  assert.equal(normalizePublicUrl("xuqianhui.tail7a2807.ts.net"), "https://xuqianhui.tail7a2807.ts.net");
  assert.equal(normalizePublicUrl("https://hub.example.com/"), "https://hub.example.com");
  assert.equal(normalizePublicUrl("  http://hub.example.com:8443/hub  "), "http://hub.example.com:8443/hub");
  assert.equal(normalizePublicUrl(""), null);
  assert.equal(normalizePublicUrl("   "), null);
  assert.equal(normalizePublicUrl("has space.example"), null);
});

check("parseServeStatus：认出 Funnel on + 代理目标", () => {
  const p = parseServeStatus(SERVE_FUNNEL);
  assert.equal(p.url, "https://xuqianhui.tail7a2807.ts.net");
  assert.equal(p.funnelOn, true);
  assert.ok(serveTargetsPort(p, 6768));
  assert.equal(serveTargetsPort(p, 8080), false);
});

check("parseServeStatus：serve（只 tailnet）不算 funnel", () => {
  const p = parseServeStatus(SERVE_TAILNET_ONLY);
  assert.equal(p.url, "https://xuqianhui.tail7a2807.ts.net");
  assert.equal(p.funnelOn, false);
});

check("parseServeStatus：空/垃圾输出 → null", () => {
  assert.equal(parseServeStatus(""), null);
  assert.equal(parseServeStatus("no serve config\n"), null);
});

check("selectPublicEntry：env 优先且默认按公网算", () => {
  const e = selectPublicEntry({ env: { PI_HUB_PUBLIC_URL: "hub.example.com" }, port: 6768 });
  assert.deepEqual([e.url, e.mode, e.source], ["https://hub.example.com", "funnel", "env"]);
});

check("selectPublicEntry：env 可显式标成只走 Tailscale", () => {
  const e = selectPublicEntry({
    env: { PI_HUB_PUBLIC_URL: "https://hub.example.com", PI_HUB_PUBLIC_MODE: "tailscale" },
    port: 6768,
  });
  assert.equal(e.mode, "tailscale");
});

check("selectPublicEntry：tailscale 探测只认代理本端口的那个", () => {
  const same = selectPublicEntry({ env: {}, serveStatusText: SERVE_FUNNEL, port: 6768 });
  assert.equal(same.mode, "funnel");
  assert.equal(same.source, "tailscale");
  assert.equal(selectPublicEntry({ env: {}, serveStatusText: SERVE_OTHER_PORT, port: 6768 }), null);
  assert.equal(selectPublicEntry({ env: {}, serveStatusText: SERVE_TAILNET_ONLY, port: 6768 }).mode, "tailscale");
});

check("reachPlan：回环监听 + 公网入口 ⇒ 该候选 usable=true 且 nextStep 直接给地址", () => {
  const entry = { url: "https://xuqianhui.tail7a2807.ts.net", mode: "funnel", source: "env", funnelOn: true };
  const plan = reachPlan({ host: "127.0.0.1", port: 6768, interfaces: classifyInterfaces(IFACES), publicEntry: entry });
  const funnel = plan.candidates.find((c) => c.mode === "funnel");
  assert.equal(funnel.usable, true);
  assert.equal(funnel.url, entry.url);
  assert.match(plan.nextStep, /https:\/\/xuqianhui\.tail7a2807\.ts\.net/);
  assert.equal(plan.listeningLoopbackOnly, true);
  // banner 文案：公网那行要出现在「现在能用」的清单里
  assert.ok(formatReachLines(plan).some((l) => l.includes("公网 HTTPS") && l.includes(entry.url)));
});

check("reachPlan：没有公网入口时保持占位 + usable=false（不能凭空给地址）", () => {
  const plan = reachPlan({ host: "127.0.0.1", port: 6768, interfaces: classifyInterfaces(IFACES) });
  const funnel = plan.candidates.find((c) => c.mode === "funnel");
  assert.equal(funnel.usable, false);
  assert.equal(plan.publicEntry, null);
});

check("reachPlan：publicEntry=null 与不传等价（旧调用方不受影响）", () => {
  const a = reachPlan({ host: "0.0.0.0", port: 6768, interfaces: classifyInterfaces(IFACES) });
  const b = reachPlan({ host: "0.0.0.0", port: 6768, interfaces: classifyInterfaces(IFACES), publicEntry: null });
  assert.deepEqual(a.candidates, b.candidates);
});

check("createPublicEntryCache：TTL 内复用、超时后重探", () => {
  let calls = 0;
  let clock = 0;
  const get = createPublicEntryCache({
    env: {},
    ttlMs: 1000,
    now: () => clock,
    detect: () => {
      calls += 1;
      return { url: `https://hit${calls}.example.com`, mode: "funnel", source: "env", funnelOn: true };
    },
  });
  assert.equal(get(6768).url, "https://hit1.example.com");
  clock = 500;
  assert.equal(get(6768).url, "https://hit1.example.com");
  clock = 2000;
  assert.equal(get(6768).url, "https://hit2.example.com");
  assert.equal(calls, 2);
});

if (failures) {
  console.log(`\n${failures} FAILED`);
  process.exit(1);
}
console.log("\nall public-url checks passed");
