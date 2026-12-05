#!/usr/bin/env node
/**
 * C3 自测：默认 args 不含 --no-extensions；PI_HUB_EXTENSIONS=off/none 回退旧行为
 * （--no-extensions 且无 -e）；显式路径 = --no-extensions + 每个路径一个 -e。
 * 只读 env，不 spawn pi、不碰磁盘（默认探测路径只做 existsSync）。
 */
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
  const { extensionsMode, extensionPaths, piArgs } = await import("../src/pi-args.mjs");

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
      "显式路径 → --no-extensions + 每个一个 -e（顺序不变）",
      JSON.stringify(args) === JSON.stringify(["--mode", "rpc", "--no-extensions", "-e", "/tmp/a.ts", "-e", "/tmp/b.ts"]),
      args.join(" "),
    );
    check("显式路径不含默认探测路径", !args.some((a) => a.includes("better-custom-provider")), args.join(" "));
  }
  process.env.PI_HUB_EXTENSIONS = "/only/one.ts";
  {
    const args = piArgs({});
    check(
      "单路径也保持 --no-extensions + -e",
      JSON.stringify(args) === JSON.stringify(["--mode", "rpc", "--no-extensions", "-e", "/only/one.ts"]),
      args.join(" "),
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
