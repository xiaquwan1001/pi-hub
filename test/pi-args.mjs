#!/usr/bin/env node
/**
 * C3 自测：默认 args 不含 --no-extensions；PI_HUB_EXTENSIONS=off/none 回退旧行为
 * （--no-extensions 且无 -e）；显式路径 = --no-extensions + 每个路径一个 -e；
 * all/explicit 模式末尾都追加 hub 自带的会话树扩展（extensions/hub-tree.js），none 不追加。
 * 只读 env，不 spawn pi、不碰磁盘（默认探测路径只做 existsSync）。
 */
import fs from "node:fs";
import path from "node:path";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const saved = process.env.PI_HUB_EXTENSIONS;
const restore = () => {
  if (saved === undefined) delete process.env.PI_HUB_EXTENSIONS;
  else process.env.PI_HUB_EXTENSIONS = saved;
};

try {
  const { HUB_TREE_EXTENSION, HUB_SUDO_GATE_EXTENSION, extensionsMode, extensionPaths, piArgs } = await import("../src/pi-args.mjs");
  const HUB_TREE = HUB_TREE_EXTENSION;
  const HUB_SUDO_GATE = HUB_SUDO_GATE_EXTENSION;

  // ---------- 默认：允许插件发现 ----------
  delete process.env.PI_HUB_EXTENSIONS;
  {
    const args = piArgs({});
    check("默认 extensionsMode = all", extensionsMode() === "all", extensionsMode());
    check("默认 args 不含 --no-extensions", !args.includes("--no-extensions"), args.join(" "));
    check("默认 args 以 --mode rpc 开头", args[0] === "--mode" && args[1] === "rpc", args.slice(0, 2).join(" "));
    const paths = extensionPaths();
    const eValues = args.flatMap((a, i) => (a === "-e" ? [args[i + 1]] : []));
    check("默认 -e 列表 ≡ extensionPaths()", JSON.stringify(eValues) === JSON.stringify(paths), `${eValues.join(",")} vs ${paths.join(",")}`);
    check(
      "默认（all）追加 hub 会话树扩展路径（extensions/hub-tree.js）",
      HUB_TREE.endsWith(`${path.sep}extensions${path.sep}hub-tree.js`) && paths.includes(HUB_TREE),
      JSON.stringify(paths),
    );
    check("hub 会话树扩展文件真实存在", fs.existsSync(HUB_TREE), HUB_TREE);
    check(
      "默认（all）追加 hub sudo 降级扩展（extensions/hub-sudo-gate.js）",
      HUB_SUDO_GATE.endsWith(`${path.sep}extensions${path.sep}hub-sudo-gate.js`) && paths.includes(HUB_SUDO_GATE),
      JSON.stringify(paths),
    );
    check("hub sudo 降级扩展文件真实存在", fs.existsSync(HUB_SUDO_GATE), HUB_SUDO_GATE);
    const withOpts = piArgs({ sessionId: "sid", name: "n", model: "p/m", noSession: true });
    check(
      "选项透传不变（--no-session/--session-id/--name/--model）",
      withOpts.includes("--no-session") &&
        withOpts[withOpts.indexOf("--session-id") + 1] === "sid" &&
        withOpts[withOpts.indexOf("--name") + 1] === "n" &&
        withOpts[withOpts.indexOf("--model") + 1] === "p/m",
      withOpts.join(" "),
    );
  }

  // ---------- off / none：旧行为一行回退 ----------
  for (const value of ["off", "none", "OFF", "  none  ", ""]) {
    process.env.PI_HUB_EXTENSIONS = value;
    const args = piArgs({});
    check(
      `PI_HUB_EXTENSIONS=${JSON.stringify(value)} → mode none`,
      extensionsMode() === "none",
      extensionsMode(),
    );
    check(
      `PI_HUB_EXTENSIONS=${JSON.stringify(value)} → --no-extensions 且无 -e`,
      args.includes("--no-extensions") && !args.includes("-e") && extensionPaths().length === 0,
      args.join(" "),
    );
  }

  // ---------- 显式路径：白名单语义不变 ----------
  process.env.PI_HUB_EXTENSIONS = "/tmp/a.ts:/tmp/b.ts";
  {
    const args = piArgs({});
    check("显式路径 mode = explicit", extensionsMode() === "explicit", extensionsMode());
    check(
      "显式路径 → --no-extensions + 每个一个 -e（配置顺序不变，末尾追加 hub 会话树扩展）",
      JSON.stringify(args) === JSON.stringify(["--mode", "rpc", "--no-extensions", "-e", "/tmp/a.ts", "-e", "/tmp/b.ts", "-e", HUB_TREE, "-e", HUB_SUDO_GATE]),
      args.join(" "),
    );
    check("显式路径不含默认探测路径", !args.some((a) => a.includes("better-custom-provider")), args.join(" "));
  }
  process.env.PI_HUB_EXTENSIONS = "/only/one.ts";
  {
    const args = piArgs({});
    check(
      "单路径也保持 --no-extensions + -e（仍追加 hub 会话树扩展）",
      JSON.stringify(args) === JSON.stringify(["--mode", "rpc", "--no-extensions", "-e", "/only/one.ts", "-e", HUB_TREE, "-e", HUB_SUDO_GATE]),
      args.join(" "),
    );
    // 显式列表里已经写了 hub-tree 时不重复追加（同一条 -e 两次只会让 pi 重复加载）
    process.env.PI_HUB_EXTENSIONS = `/only/one.ts:${HUB_TREE}`;
    check(
      "显式列表已含 hub 会话树扩展 ⇒ 不重复追加（仍补 sudo 降级扩展）",
      JSON.stringify(piArgs({})) === JSON.stringify(["--mode", "rpc", "--no-extensions", "-e", "/only/one.ts", "-e", HUB_TREE, "-e", HUB_SUDO_GATE]),
      piArgs({}).join(" "),
    );
    process.env.PI_HUB_EXTENSIONS = `/only/one.ts:${HUB_TREE}:${HUB_SUDO_GATE}`;
    check(
      "显式列表已含两个 hub 扩展 ⇒ 均不重复追加",
      JSON.stringify(piArgs({})) === JSON.stringify(["--mode", "rpc", "--no-extensions", "-e", "/only/one.ts", "-e", HUB_TREE, "-e", HUB_SUDO_GATE]),
      piArgs({}).join(" "),
    );
  }
} catch (err) {
  failures += 1;
  console.log(`FAIL 未捕获异常 — ${err?.stack ?? err}`);
} finally {
  restore();
}

console.log(failures === 0 ? "PI-ARGS: OK" : `PI-ARGS: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
