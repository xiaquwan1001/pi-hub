#!/usr/bin/env node
// src/reach.mjs 单测：地址归类 / 候选排序 / 首次运行文案。
// 为什么要钉：banner、`pi-hub auth`、`pi-hub status`、`/v1/reach`（网页向导）四处共用这份判断，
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

check("formatFirstRunLines：有手机地址就给地址，只有回环就给 USB/Tailscale 两条路", () => {
  const withPhone = formatFirstRunLines({ loopbackUrl: "http://127.0.0.1:6768", phoneUrls: ["http://192.168.42.97:6768"], code: "123456" });
  assert.match(withPhone[2], /192\.168\.42\.97:6768/);
  assert.match(withPhone[2], /123456/);
  const loopOnly = formatFirstRunLines({ loopbackUrl: "http://127.0.0.1:6768", phoneUrls: [], code: null });
  assert.match(loopOnly[2], /reverse tcp:6768 tcp:6768/);
  assert.match(loopOnly[2], /tailscale serve --bg http:\/\/127\.0\.0\.1:6768/);
  assert.match(loopOnly[2], /pi-hub auth/, "没码时要说怎么再要一个");
});

console.log(failures === 0 ? "REACH: OK" : `REACH: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
