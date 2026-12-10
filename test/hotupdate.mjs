#!/usr/bin/env node
/**
 * C-R8H 自测：**切换期间一条在途 SSE 不中断**（`src/hub-front.mjs` + `scripts/hotupdate/switch.sh` 的语义）。
 *
 * 场景 = switch.sh 的翻转那一步：
 *   假后端 A（blue 端口）持续吐 SSE 事件序号 1..N → 客户端连前门（ACTIVE=blue）→ 翻 ACTIVE 到 green
 *   （假后端 B 在 green 端口）→ 断言：
 *     ① 原连接继续收到 **A** 的序号，且**序号连续**（既不换后端，也不断流）；
 *     ② 新连接落到 **B**；
 *     ③ 只有把 A 停掉之后，原连接才断（B 那边不受影响）。
 *
 * 这三条合起来能区分「连接级绑定」与「每条消息重读 ACTIVE」：
 * 后者在翻转后的第一个 chunk 就会变成 B 的事件（或让原连接失去后端）。
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const { createFrontProxy } = await import("../src/hub-front.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-hotupdate-"));
const activeFile = path.join(tmp, "ACTIVE");
const writeActive = (colour) => fs.writeFileSync(activeFile, `${colour}\n`);

/**
 * 假 hub 后端：接受连接后立刻回一个 SSE 响应，然后每 `intervalMs` 写一条带名字与序号的事件。
 * `stop()` = switch.sh 里「排空后停旧色」那一步（先停写、再断连接、最后关监听）。
 */
function sseBackend(tag, { intervalMs = 20 } = {}) {
  const sockets = new Set();
  let seq = 0;
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.write("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: keep-alive\r\n\r\n");
    const timer = setInterval(() => {
      seq += 1;
      socket.write(`id: ${seq}\nevent: tick\ndata: {"backend":"${tag}","seq":${seq}}\n\n`);
    }, intervalMs);
    socket.on("close", () => clearInterval(timer));
    socket.on("end", () => socket.end());
  });
  return {
    server,
    listen: (port = 0) => new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server.address().port))),
    stop: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** 客户端：记下每个 `data:` 事件里的 backend/seq，并提供「等到第 n 个事件」。 */
async function sseClient(port) {
  const socket = net.connect({ port, host: "127.0.0.1" });
  socket.setEncoding("utf8");
  const events = [];
  let raw = "";
  let head = "";
  let closed = false;
  socket.on("data", (chunk) => {
    if (head.length < 512) head += chunk;
    raw += chunk;
    let index;
    while ((index = raw.indexOf("\n\n")) >= 0) {
      const block = raw.slice(0, index);
      raw = raw.slice(index + 2);
      const data = block
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice(6))
        .join("");
      if (!data) continue;
      try {
        events.push(JSON.parse(data));
      } catch {
        /* 非 JSON 事件（例如注释/心跳）不计入 */
      }
    }
  });
  socket.on("close", () => {
    closed = true;
  });
  socket.on("error", () => {});
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return {
    events,
    /** 收到的前 512 字节（响应头只在最早那几块里，解析会吃掉事件块）。 */
    get head() {
      return head;
    },
    get closed() {
      return closed;
    },
    async waitEvents(count, timeout = 3000) {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline && events.length < count && !closed) await sleep(10);
      return events.length;
    },
    end: () => socket.destroy(),
  };
}

const backendA = sseBackend("A");
const backendB = sseBackend("B");
const bluePort = await backendA.listen();
const greenPort = await backendB.listen();
const front = createFrontProxy({ activeFile, ports: { blue: bluePort, green: greenPort }, log: () => {}, idleTimeoutMs: 60_000 });
let port = 0;
let clientA = null;
let clientB = null;
let flipMs = 0;
let drainMs = 0;

try {
  ({ port } = await front.listen(0, "127.0.0.1"));
  writeActive("blue");

  // ---------- 1. 翻转前：客户端 A 拿 blue 的事件 ----------
  clientA = await sseClient(port);
  await clientA.waitEvents(4);
  check("翻转前：A 连接收到 blue 后端的事件", clientA.events.length >= 4 && clientA.events.every((e) => e.backend === "A"), `n=${clientA.events.length} 首条=${JSON.stringify(clientA.events[0])}`);
  check(
    "SSE 响应头经前门原样到达",
    /HTTP\/1\.1 200/.test(clientA.head) && clientA.head.includes("text/event-stream"),
    clientA.head.split("\r\n")[0],
  );

  // ---------- 2. 翻转 ACTIVE（switch.sh 的唯一实质动作） ----------
  const before = clientA.events.length;
  const flipStart = Date.now();
  writeActive("green");
  flipMs = Date.now() - flipStart;
  await clientA.waitEvents(before + 8);

  const during = clientA.events.slice(before);
  check("翻转后原连接继续收到事件（不断流）", during.length >= 8, `翻转后又收到 ${during.length} 条`);
  check(
    "翻转后原连接仍由 blue（A）应答，没有被切到 green（B）",
    during.length > 0 && during.every((e) => e.backend === "A"),
    `backend=${[...new Set(during.map((e) => e.backend))].join(",")}`,
  );
  const seqs = during.map((e) => e.seq);
  const contiguous = seqs.every((value, index) => index === 0 || value === seqs[index - 1] + 1);
  check("事件序号连续（没有丢帧 / 没有重建连接）", contiguous, `seq=${seqs[0]}..${seqs[seqs.length - 1]}`);

  // ---------- 3. 翻转后新连接落到 green（B） ----------
  clientB = await sseClient(port);
  await clientB.waitEvents(3);
  check("翻转后新连接落到 green（B）", clientB.events.length >= 3 && clientB.events.every((e) => e.backend === "B"), `n=${clientB.events.length} 首条=${JSON.stringify(clientB.events[0])}`);
  check("两色各有一条在途连接（stats）", front.stats().byColour.blue === 1 && front.stats().byColour.green === 1, JSON.stringify(front.stats()));
  check("新连接与老连接的序号序列互相独立（各自后端计数）", clientB.events[0].seq <= 2, `B 首条 seq=${clientB.events[0]?.seq}`);

  // ---------- 4. 排空：A 停之前原连接必须还活着 ----------
  const aliveBeforeStop = !clientA.closed;
  check("停旧色之前原连接仍然活着", aliveBeforeStop, `closed=${clientA.closed}`);
  const drainStart = Date.now();
  const nAtStop = clientA.events.length;
  await backendA.stop(); // ← switch.sh 的 `systemctl --user stop pi-hub@<old>`
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && !clientA.closed) await sleep(20);
  drainMs = Date.now() - drainStart;
  check("旧色（A）停掉之后原连接才断", clientA.closed, `closed=${clientA.closed} 用时 ${drainMs}ms`);
  check("A 停掉前它一直在答（最后一帧来自 A）", clientA.events[nAtStop - 1]?.backend === "A", JSON.stringify(clientA.events[nAtStop - 1]));
  check("A 停掉不影响 B 的连接", !clientB.closed && clientB.events.every((e) => e.backend === "B"), `B closed=${clientB.closed} n=${clientB.events.length}`);
} catch (error) {
  failures += 1;
  console.log(`FAIL 未捕获异常 — ${error?.stack ?? error}`);
} finally {
  clientA?.end();
  clientB?.end();
  await front.close({ graceMs: 200 }).catch(() => {});
  await backendA.stop().catch(() => {});
  await backendB.stop().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`HOTUPDATE: 翻转用时 ${flipMs}ms，旧色停止到连接收口 ${drainMs}ms`);
console.log(failures === 0 ? "HOTUPDATE: OK" : `HOTUPDATE: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
