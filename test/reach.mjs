#!/usr/bin/env node
// src/reach.mjs 单测：地址归类 / 候选排序 / 首次运行文案。
// 为什么要钉：banner、`pi-hub start`、`pi-hub status`、`/v1/reach`（网页向导）四处共用这份判断，
// 一旦挑到 docker0 那种对端连不上的地址，新手会照着一个永远超时的 IP 填半天。
import assert from "node:assert/strict";
import {
  classifyAddress,
  classifyInterfaces,
  formatFirstRunLines,
  formatReachLines,
  isLoopbackHost,
  isTailscaleV4,
  isWildcardHost,
  reachPlan,
  reachableHost,
} from "../src/reach.mjs";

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

// 多网卡夹具：真实顺序是 docker0 排在最前（以前 reachableHost 会挑它）
const IFACES = {
  lo: [{ family: "IPv4", address: "127.0.0.1", internal: true }],
  docker0: [{ family: "IPv4", address: "172.17.0.1", internal: false }],
  enp4s0: [{ family: "IPv4", address: "192.168.42.97", internal: false }],
  wlan0: [{ family: "IPv4", address: "10.0.0.8", internal: false }],
  tailscale0: [{ family: "IPv4", address: "100.126.217.90", internal: false }],
  enp5s0: [{ family: "IPv6", address: "fe80::1", internal: false }],
};

check("isLoopbackHost 认四种写法", () => {
  for (const h of ["127.0.0.1", "localhost", "::1", "[::1]", "0:0:0:0:0:0:0:1"]) assert.equal(isLoopbackHost(h), true, h);
  for (const h of ["0.0.0.0", "192.168.1.2", "100.64.0.1", ""]) assert.equal(isLoopbackHost(h), false, h);
});

check("isWildcardHost 认 0.0.0.0 / :: / 空", () => {
  for (const h of ["0.0.0.0", "::", "[::]", ""]) assert.equal(isWildcardHost(h), true, h);
  assert.equal(isWildcardHost("127.0.0.1"), false);
});

check("isTailscaleV4 按 100.64.0.0/10 边界判", () => {
  assert.equal(isTailscaleV4("100.64.0.1"), true);
  assert.equal(isTailscaleV4("100.127.255.254"), true);
  assert.equal(isTailscaleV4("100.63.255.255"), false);
  assert.equal(isTailscaleV4("100.128.0.1"), false);
  assert.equal(isTailscaleV4("192.168.42.97"), false);
  assert.equal(isTailscaleV4(undefined), false);
});

check("classifyAddress：tailscale 优先于网桥正则（tailscale0 名字也匹配网桥表）", () => {
  assert.equal(classifyAddress("tailscale0", "100.126.217.90"), "tailscale");
  assert.equal(classifyAddress("docker0", "172.17.0.1"), "bridge");
  assert.equal(classifyAddress("br-3f2a", "172.18.0.1"), "bridge");
  assert.equal(classifyAddress("enp4s0", "192.168.42.97"), "lan");
  assert.equal(classifyAddress("enp4s0", "8.8.8.8"), "other");
});

check("classifyInterfaces 排除网桥、只留 IPv4 非内部地址", () => {
  const got = classifyInterfaces(IFACES);
  assert.deepEqual(got.lan.sort(), ["10.0.0.8", "192.168.42.97"].sort());
  assert.deepEqual(got.tailscale, ["100.126.217.90"]);
  assert.equal(got.all.some((a) => a.kind === "bridge"), true, "bridge 保留在 all 里做诊断");
  assert.equal(got.all.some((a) => a.address === "127.0.0.1"), false);
  assert.equal(got.all.some((a) => a.address === "fe80::1"), false);
});

check("reachableHost 跳过 docker0（回归：以前返回 172.17.0.1）", () => {
  assert.equal(reachableHost("0.0.0.0", classifyInterfaces(IFACES)), "192.168.42.97");
  assert.equal(reachableHost("127.0.0.1", classifyInterfaces(IFACES)), "127.0.0.1");
  assert.equal(reachableHost("10.1.2.3", classifyInterfaces(IFACES)), "10.1.2.3", "显式地址原样返回");
  assert.equal(reachableHost("0.0.0.0", classifyInterfaces({})), "127.0.0.1", "没有网卡时兜底回环");
});

check("reachPlan(0.0.0.0)：候选按难度升序、局域网与 Tailscale 都可用", () => {
  const plan = reachPlan({ host: "0.0.0.0", port: 6768, interfaces: classifyInterfaces(IFACES) });
  const usable = plan.candidates.filter((c) => c.usable);
  assert.deepEqual(usable.map((c) => c.mode), ["loopback", "lan", "lan", "tailscale"]);
  assert.deepEqual(usable.map((c) => c.url), [
    "http://127.0.0.1:6768",
    "http://192.168.42.97:6768",
    "http://10.0.0.8:6768",
    "http://100.126.217.90:6768",
  ]);
  assert.equal(usable.some((c) => c.url.includes("172.17.0.1")), false, "网桥地址不能进候选");
  assert.equal(plan.listeningAll, true);
  assert.equal(plan.candidates.some((c) => c.mode === "funnel"), true, "funnel 永远作为「还能这样」出现");
});

check("reachPlan(127.0.0.1)：只有本机可用，手机的路都是 usable=false 且带具体命令", () => {
  const plan = reachPlan({ host: "127.0.0.1", port: 6768, interfaces: classifyInterfaces(IFACES) });
  const usable = plan.candidates.filter((c) => c.mode !== "funnel" && c.usable);
  assert.deepEqual(usable.map((c) => c.mode), ["loopback"]);
  assert.equal(plan.listeningLoopbackOnly, true);
  const usb = plan.candidates.find((c) => c.mode === "usb");
  assert.equal(usb.usable, false);
  assert.match(usb.hint, /reverse tcp:6768 tcp:6768/);
  const ts = plan.candidates.find((c) => c.mode === "tailscale");
  assert.equal(ts.usable, false);
  assert.match(ts.hint, /tailscale serve --bg http:\/\/127\.0\.0\.1:6768/);
});

check("reachPlan(具体非回环地址)：局域网候选只剩绑定的那一个", () => {
  const plan = reachPlan({ host: "10.0.0.8", port: 9000, interfaces: classifyInterfaces(IFACES) });
  const lan = plan.candidates.filter((c) => c.mode === "lan");
  assert.deepEqual(lan.map((c) => c.url), ["http://10.0.0.8:9000"]);
  assert.deepEqual(plan.candidates.filter((c) => c.mode === "tailscale" && c.usable), []);
});

check("formatReachLines 只列可用地址 + 一段「还能这样」+ 教程入口", () => {
  const lines = formatReachLines(reachPlan({ host: "0.0.0.0", port: 6768, interfaces: classifyInterfaces(IFACES) }));
  assert.equal(lines.filter((l) => l.includes("http://192.168.42.97:6768")).length, 1);
  assert.equal(lines.some((l) => l.includes("tailscale funnel")), true);
  assert.equal(lines.at(-1).includes("/tutorial.html"), true);
  const loop = formatReachLines(reachPlan({ host: "127.0.0.1", port: 6768, interfaces: classifyInterfaces(IFACES) }));
  assert.equal(loop.some((l) => l.includes("http://192.168.42.97")), false, "回环监听时不能列一个连不上的地址");
});

// ---------- PLAN update-settings-r1 §2.2：监听态 + 全量网卡候选（含不可用项） ----------
check("reachPlan 带 listen 块与 interfaces.all（客户端据此说「只监听回环」）", () => {
  const plan = reachPlan({ host: "127.0.0.1", port: 6768, interfaces: classifyInterfaces(IFACES) });
  assert.deepEqual(plan.listen, { host: "127.0.0.1", port: 6768, loopbackOnly: true, wildcard: false });
  assert.equal(plan.interfaces.lan.length, 2);
  assert.equal(plan.interfaces.all.some((a) => a.kind === "bridge"), true, "all 保留 bridge 做诊断");
  const wild = reachPlan({ host: "0.0.0.0", port: 6768, interfaces: classifyInterfaces(IFACES) });
  assert.deepEqual(wild.listen, { host: "0.0.0.0", port: 6768, loopbackOnly: false, wildcard: true });
});

check("loopback-only：lan/tailscale 的每个网卡地址仍是候选（usable=false + reason/requires/action）", () => {
  const plan = reachPlan({ host: "127.0.0.1", port: 6768, interfaces: classifyInterfaces(IFACES) });
  const lan = plan.candidates.filter((c) => c.mode === "lan");
  assert.deepEqual(lan.map((c) => c.url), ["http://192.168.42.97:6768", "http://10.0.0.8:6768"]);
  for (const c of lan) {
    assert.equal(c.usable, false);
    assert.equal(c.reason, "loopback_only");
    assert.equal(c.requires, "listen");
    assert.equal(c.action, "pi-hub install --host 0.0.0.0");
    assert.equal(c.source, "interface");
    assert.equal(typeof c.hint, "string");
  }
  const ts = plan.candidates.filter((c) => c.mode === "tailscale");
  assert.deepEqual(ts.map((c) => c.url), ["http://100.126.217.90:6768"]);
  assert.equal(ts[0].usable, false);
  assert.equal(ts[0].reason, "loopback_only");
  assert.equal(ts[0].requires, "tailscale");
  assert.equal(ts[0].action, "tailscale serve --bg http://127.0.0.1:6768");
  // 不可用的地址不能进「现在能用」的清单（firstRunGuide/status 会直接拿去用）
  assert.deepEqual(plan.candidates.filter((c) => c.usable).map((c) => c.mode), ["loopback"]);
});

check("wildcard：同一个 lan 地址变 usable=true 且不带修复命令", () => {
  const plan = reachPlan({ host: "0.0.0.0", port: 6768, interfaces: classifyInterfaces(IFACES) });
  const lan = plan.candidates.filter((c) => c.mode === "lan");
  assert.equal(lan.every((c) => c.usable === true), true);
  assert.equal(lan.every((c) => c.reason === null && c.requires === null && c.action === null), true);
  assert.deepEqual(lan.map((c) => c.source), ["interface", "interface"]);
});

check("候选顺序 loopback → usb → lan → tailscale → funnel", () => {
  const order = (plan) => plan.candidates.map((c) => c.mode).filter((m, i, all) => all.indexOf(m) === i);
  for (const host of ["127.0.0.1", "0.0.0.0", "10.0.0.8"]) {
    const plan = reachPlan({ host, port: 6768, interfaces: classifyInterfaces(IFACES) });
    assert.deepEqual(order(plan), ["loopback", "usb", "lan", "tailscale", "funnel"], `host=${host} got ${order(plan).join(",")}`);
  }
});

check("reason/requires/source 取值在契约枚举内，可用项不带 action", () => {
  const REASONS = new Set(["loopback_only", "no_tailscale", "no_public_entry", "usb_adb_required", null]);
  const REQUIRES = new Set(["listen", "tailscale", "adb", "funnel", null]);
  const SOURCES = new Set(["listen", "interface", "public"]);
  for (const host of ["127.0.0.1", "0.0.0.0", "10.0.0.8"]) {
    const plan = reachPlan({ host, port: 6768, interfaces: classifyInterfaces(IFACES) });
    for (const c of plan.candidates) {
      assert.equal(REASONS.has(c.reason), true, `reason=${c.reason}`);
      assert.equal(REQUIRES.has(c.requires), true, `requires=${c.requires}`);
      assert.equal(SOURCES.has(c.source), true, `source=${c.source}`);
      assert.equal(c.usable === true ? c.action === null : typeof c.action === "string", true, `usable=${c.usable} action=${c.action}`);
    }
  }
});

check("firstRunGuide 口径不回归：只挑 usable，回环监听时手机地址为空", () => {
  const plan = reachPlan({ host: "127.0.0.1", port: 6768, interfaces: classifyInterfaces(IFACES) });
  const phoneUrls = plan.candidates.filter((c) => c.usable && c.mode !== "loopback").map((c) => c.url);
  assert.deepEqual(phoneUrls, []);
  const wild = reachPlan({ host: "0.0.0.0", port: 6768, interfaces: classifyInterfaces(IFACES) });
  assert.deepEqual(
    wild.candidates.filter((c) => c.usable && c.mode !== "loopback").map((c) => c.url),
    ["http://192.168.42.97:6768", "http://10.0.0.8:6768", "http://100.126.217.90:6768"],
  );
});

check("formatFirstRunLines：有手机地址就给地址，只有回环就给 USB/Tailscale 两条路", () => {
  const withPhone = formatFirstRunLines({ loopbackUrl: "http://127.0.0.1:6768", phoneUrls: ["http://192.168.42.97:6768"], code: "123456" });
  assert.match(withPhone[2], /192\.168\.42\.97:6768/);
  assert.match(withPhone[2], /123456/);
  const loopOnly = formatFirstRunLines({ loopbackUrl: "http://127.0.0.1:6768", phoneUrls: [], code: null });
  assert.match(loopOnly[2], /reverse tcp:6768 tcp:6768/);
  assert.match(loopOnly[2], /tailscale serve --bg http:\/\/127\.0\.0\.1:6768/);
  assert.match(loopOnly[2], /pi-hub token --pair/, "没码时要说怎么再要一个");
});

console.log(failures === 0 ? "REACH: OK" : `REACH: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
