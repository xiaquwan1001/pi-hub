#!/usr/bin/env node
/**
 * C-R8H 自测：`src/hub-front.mjs`（blue/green TCP 前门）。
 *
 * 三个真语义，缺一个就让「热更新不断流」变成空话：
 *   1. **连接时读一次 ACTIVE、终生绑定**（不是每条数据重读）—— 翻文件只影响新连接；
 *   2. 双向静默超过 idle timeout 就断开（客户端消失不能永久钉住后端）；
 *   3. SIGTERM/close = 不再接新连接，现有连接继续服务到 grace 上限。
 *
 * 全部用两个假后端（echo server）+ 临时 ACTIVE 文件，不碰真 hub、不占 6768。
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const { DEFAULT_PORTS, BUFFER, createFrontProxy, parseActiveColour, readActiveColour } = await import("../src/hub-front.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-front-"));
const activeFile = path.join(tmp, "ACTIVE");
const writeActive = (text) => fs.writeFileSync(activeFile, text);

/** 假后端：连上先打招呼，之后把收到的每个字节按 `<tag>:<data>` 回显（两色内容可区分）。 */
function fakeBackend(tag) {
  const sockets = new Set();
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.write(`HELLO ${tag}\n`);
    socket.on("data", (chunk) => socket.write(`${tag}:${chunk.toString("utf8")}`));
    socket.on("end", () => socket.end());
  });
  return {
    server,
    listen: (port = 0) =>
      new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server.address().port))),
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** 连到前门；返回 {socket, read(until, timeout)} —— read 累积文本直到满足条件或超时。 */
async function connect(port) {
  const socket = net.connect({ port, host: "127.0.0.1" });
  socket.setEncoding("utf8");
  let buffer = "";
  const waiters = [];
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (const waiter of [...waiters]) waiter();
  });
  let closed = false;
  socket.on("close", () => {
    closed = true;
    for (const waiter of [...waiters]) waiter();
  });
  socket.on("error", () => {});
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return {
    socket,
    get text() {
      return buffer;
    },
    get closed() {
      return closed;
    },
    write: (text) => socket.write(text),
    /** 等到 buffer 里出现 `needle`（或连接关闭/超时）。 */
    read: async (needle, timeout = 2000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if ((needle && buffer.includes(needle)) || closed) return buffer;
        await Promise.race([
          new Promise((resolve) => waiters.push(resolve)),
          sleep(20),
        ]);
      }
      return buffer;
    },
    end: () => socket.destroy(),
  };
}

const blue = fakeBackend("blue");
const green = fakeBackend("green");
const bluePort = await blue.listen();
const greenPort = await green.listen();
const ports = { blue: bluePort, green: greenPort };
const fronts = [];
async function withFront(options, body) {
  const front = createFrontProxy({ activeFile, ports, log: () => {}, ...options });
  fronts.push(front);
  const address = await front.listen(0, "127.0.0.1");
  try {
    return await body(front, address.port);
  } finally {
    await front.close({ graceMs: 200 });
  }
}

try {
  // ---------- 1. 纯逻辑：ACTIVE 解析 ----------
  check("默认端口 blue=6770 green=6771", DEFAULT_PORTS.blue === 6770 && DEFAULT_PORTS.green === 6771, JSON.stringify(DEFAULT_PORTS));
  check("BUFFER = 64KB", BUFFER === 64 * 1024, String(BUFFER));
  check("parse: 合法值", parseActiveColour("blue") === "blue" && parseActiveColour("GREEN\n") === "green");
  check("parse: 容忍空白", parseActiveColour("  green \n") === "green");
  check("parse: 垃圾/空/未知名 → null", ["", "  ", "purple", "bluegreen"].every((t) => parseActiveColour(t) === null));
  writeActive("green\n");
  check("read: 真读文件", readActiveColour(activeFile, ports) === "green");
  check("read: 文件不存在 → null", readActiveColour(path.join(tmp, "nope"), ports) === null);

  // ---------- 2. 连接级绑定（核心语义） ----------
  await withFront({}, async (front, port) => {
    writeActive("blue");
    const first = await connect(port);
    check("新连接落到 blue", (await first.read("HELLO blue")).includes("HELLO blue"), first.text.trim());
    first.write("a");
    check("blue 回显", (await first.read("blue:a")).includes("blue:a"), first.text.trim());

    // 翻转：只影响新连接
    writeActive("green");
    first.write("b");
    const afterFlip = await first.read("blue:b");
    check("翻转后在途连接仍由 blue 应答（连接级绑定）", afterFlip.includes("blue:b"), afterFlip.trim());
    check("翻转后原连接没有跑到 green", !afterFlip.includes("green:"), afterFlip.trim());

    const second = await connect(port);
    check("翻转后新连接落到 green", (await second.read("HELLO green")).includes("HELLO green"), second.text.trim());
    second.write("c");
    check("green 回显", (await second.read("green:c")).includes("green:c"), second.text.trim());
    check("两条连接分属两色（stats）", front.stats().byColour.blue === 1 && front.stats().byColour.green === 1, JSON.stringify(front.stats()));
    first.end();
    second.end();
    await sleep(50);
  });

  // ---------- 3. ACTIVE 缺失 / 后端不在 ----------
  await withFront({}, async (_front, port) => {
    writeActive("purple");
    const refused = await connect(port);
    await refused.read("", 800);
    check("ACTIVE 认不出时拒绝连接（不猜一个色）", refused.closed, `closed=${refused.closed}`);
  });
  {
    const dead = await (async () => {
      const probe = net.createServer();
      await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
      const freePort = probe.address().port;
      await new Promise((resolve) => probe.close(resolve));
      return freePort;
    })();
    await withFront({ ports: { blue: dead, green: dead } }, async (_front, port) => {
      writeActive("blue");
      const doomed = await connect(port);
      await doomed.read("", 1500);
      check("后端没人听 → 断开连接（不挂住客户端）", doomed.closed, `closed=${doomed.closed}`);
    });
  }

  // ---------- 4. 空闲超时 ----------
  await withFront({ idleTimeoutMs: 300 }, async (_front, port) => {
    writeActive("blue");
    const idle = await connect(port);
    await idle.read("HELLO", 500);
    const started = Date.now();
    await idle.read("", 2000);
    const took = Date.now() - started;
    check("无流量连接被空闲超时断开", idle.closed, `closed=${idle.closed} after ${took}ms`);
    check("空闲超时不是立刻断（等到了阈值）", took >= 250, `${took}ms`);
  });
  await withFront({ idleTimeoutMs: 250 }, async (_front, port) => {
    writeActive("blue");
    const busy = await connect(port);
    await busy.read("HELLO", 500);
    for (let i = 0; i < 12; i++) {
      busy.write(`${i}`);
      await sleep(50); // 总 600ms > 250ms 上限，但每步都有流量
    }
    check("有流量时不会被空闲超时误杀", !busy.closed, `closed=${busy.closed}`);
    busy.end();
  });

  // ---------- 5. 优雅停机 ----------
  await withFront({}, async (front, port) => {
    writeActive("blue");
    const live = await connect(port);
    await live.read("HELLO blue", 800);
    const closing = front.close({ graceMs: 800 });
    await sleep(100);
    let refused = false;
    try {
      const late = net.connect({ port, host: "127.0.0.1" });
      await new Promise((resolve, reject) => {
        late.once("connect", resolve);
        late.once("error", reject);
      });
    } catch {
      refused = true;
    }
    check("停机中不再接新连接", refused, `refused=${refused}`);
    live.write("still");
    check("停机 grace 内现有连接仍可服务", (await live.read("blue:still", 600)).includes("blue:still"), live.text.trim());
    await closing;
    await live.read("", 600);
    check("grace 到点后现有连接被断开", live.closed, `closed=${live.closed}`);
  });

  // 半关闭（客户端先 end）：后端把剩下的答完再断，不吞数据
  await withFront({}, async (_front, port) => {
    writeActive("blue");
    const half = await connect(port);
    await half.read("HELLO blue", 800);
    half.write("bye");
    half.socket.end();
    const text = await half.read("blue:bye", 1000);
    check("客户端半关闭后仍收到后端应答", text.includes("blue:bye"), text.trim());
    await half.read("", 800);
    check("半关闭后连接收口", half.closed, `closed=${half.closed}`);
  });
} catch (error) {
  failures += 1;
  console.log(`FAIL 未捕获异常 — ${error?.stack ?? error}`);
} finally {
  for (const front of fronts) await front.close({ graceMs: 100 }).catch(() => {});
  await blue.close();
  await green.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "HUB-FRONT: OK" : `HUB-FRONT: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
