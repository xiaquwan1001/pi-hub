#!/usr/bin/env node
/**
 * C3 自测：默认 args 不含 --no-extensions；PI_HUB_EXTENSIONS=off/none 回退旧行为
 * （--no-extensions 且无 -e）；显式路径 = --no-extensions + 每个路径一个 -e；
 * all/explicit 模式末尾都追加 hub 自带的会话树扩展（extensions/hub-tree.js），none 不追加。
 * 使用临时 agent 根，不 spawn pi。真实宿主对照见 pi-args-cli.mjs。
 */
import { tempDir } from "./_isolate.mjs";
import fs from "node:fs";
import path from "node:path";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const agent = tempDir("agent");
process.env.PI_CODING_AGENT_DIR = process.env.PI_HUB_AGENT_DIR = agent;
const saved = process.env.PI_HUB_EXTENSIONS;
const restore = () => {
  if (saved === undefined) delete process.env.PI_HUB_EXTENSIONS;
  else process.env.PI_HUB_EXTENSIONS = saved;
};

try {
  const { HUB_TREE_EXTENSION, extensionPlan, extensionsMode, extensionPaths, piArgs } = await import("../src/pi-args.mjs");
  const HUB_TREE = HUB_TREE_EXTENSION;

  // 同一包排除：自动补充与用户明示的路径是相反的预期。会话 all 不继承环境白名单。
  const pkg = "better-custom-provider";
  const source = `npm:${pkg}`;
  const root = path.join(agent, "npm", "node_modules", pkg);
  const P = path.join(root, "index.ts");
  const U = path.join(agent, "extensions", "u.ts");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(P, "// synthetic\n");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: pkg, pi: { extensions: ["./index.ts"] } }));
  const settings = path.join(agent, "settings.json");
  const configure = (value) => fs.writeFileSync(settings, typeof value === "string" ? value : JSON.stringify(value));
  configure({ packages: [{ source, extensions: [] }] });
  for (const [name, env, session, paths] of [
    ["d", undefined, undefined, [HUB_TREE]],
    ["a", "off", "all", [HUB_TREE]],
    ["b", U, "all", [HUB_TREE]],
    ["p", P, undefined, [P, HUB_TREE]],
    ["r", [P, P, HUB_TREE, HUB_TREE].join(path.delimiter), undefined, [P, P, HUB_TREE, HUB_TREE]],
  ]) {
    if (env === undefined) delete process.env.PI_HUB_EXTENSIONS;
    else process.env.PI_HUB_EXTENSIONS = env;
    const explicit = name === "p" || name === "r";
    const plan = extensionPlan({ session });
    const args = ["--mode", "rpc", ...(explicit ? ["--no-extensions"] : []), ...paths.flatMap((p) => ["-e", p])];
    check(`D/${name}：${explicit ? "用户路径保留次序" : "自动不补被排除的 P"}`,
      plan.mode === (explicit ? "explicit" : "all") && plan.hubExtensions &&
      JSON.stringify(plan.extensions) === JSON.stringify(paths) && JSON.stringify(piArgs({ extensions: session })) === JSON.stringify(args));
  }

  // 宿主有效配置：登记/过滤/未登记与异常配置的自动补充口径。
  // 普通模式按宿主 normalizePath 保留 ./ 前缀：minimatch("index.ts", "./index.ts") 为 false；
  // +/- 精确模式另有 normalizeExactPattern（剥一个前导 ./），不跟随普通模式。
  for (const [label, config, expectedPaths] of [
    ["普通模式 ./ 正模式不匹配 ⇒ 排除", { packages: [{ source, extensions: ["./index.ts"] }] }, [HUB_TREE]],
    ["普通模式裸文件名正模式命中 ⇒ 允许", { packages: [{ source, extensions: ["index.ts"] }] }, [P, HUB_TREE]],
    ["D 模式排除 !index.ts", { packages: [{ source, extensions: ["!index.ts"] }] }, [HUB_TREE]],
    ["普通模式 !./index.ts 不匹配 ⇒ 不排除", { packages: [{ source, extensions: ["!./index.ts"] }] }, [P, HUB_TREE]],
    ["D 强制排除 -./index.ts 仍命中", { packages: [{ source, extensions: ["-./index.ts"] }] }, [HUB_TREE]],
    ["强制包含 +./index.ts 仍命中", { packages: [{ source, extensions: ["!*.ts", "+./index.ts"] }] }, [P, HUB_TREE]],
    ["强制排除压过强制包含（均带 ./）", { packages: [{ source, extensions: ["+index.ts", "-./index.ts"] }] }, [HUB_TREE]],
    ["C 登记未过滤（字符串）", { packages: [source] }, [P, HUB_TREE]],
    ["E 显式路径登记", { extensions: [P] }, [P, HUB_TREE]],
    ["B 未登记仍兼容补充", {}, [P, HUB_TREE]],
    ["配置损坏退回兼容", "{not-json", [P, HUB_TREE]],
  ]) {
    configure(config);
    delete process.env.PI_HUB_EXTENSIONS;
    const plan = extensionPlan({});
    check(label, plan.mode === "all" && JSON.stringify(plan.extensions) === JSON.stringify(expectedPaths), JSON.stringify(plan.extensions));
  }
  // 项目级 .pi/settings.json：piArgs 只有拿到 spawn cwd 才能复制宿主的项目包过滤。
  const project = path.join(agent, "project");
  const projectSettings = path.join(project, ".pi", "settings.json");
  fs.mkdirSync(path.dirname(projectSettings), { recursive: true });
  configure({ packages: [{ source, extensions: [] }] });
  fs.writeFileSync(projectSettings, JSON.stringify({ packages: [{ source, extensions: ["index.ts"] }] }));
  check(
    "项目级 packages 允许项覆盖全局排除项（cwd 传入）",
    JSON.stringify(extensionPlan({ cwd: project }).extensions) === JSON.stringify([P, HUB_TREE]),
    JSON.stringify(extensionPlan({ cwd: project }).extensions),
  );
  fs.writeFileSync(projectSettings, JSON.stringify({ packages: [{ source, extensions: [] }] }));
  configure({ packages: [source] });
  check(
    "项目级 packages 排除项覆盖全局允许项（cwd 传入）",
    JSON.stringify(extensionPlan({ cwd: project }).extensions) === JSON.stringify([HUB_TREE]),
    JSON.stringify(extensionPlan({ cwd: project }).extensions),
  );
  fs.writeFileSync(projectSettings, JSON.stringify({ packages: [{ source, autoload: false, extensions: ["!index.ts"] }] }));
  configure({ packages: [source] });
  check(
    "项目 autoload:false 过滤 delta 排除全局已登记入口",
    JSON.stringify(extensionPlan({ cwd: project }).extensions) === JSON.stringify([HUB_TREE]),
    JSON.stringify(extensionPlan({ cwd: project }).extensions),
  );
  fs.writeFileSync(projectSettings, JSON.stringify({ packages: [{ source, autoload: false, extensions: ["+index.ts"] }] }));
  configure({ packages: [{ source, extensions: [] }] });
  check(
    "项目 autoload:false delta 可按宿主规则强制打开全局排除入口",
    JSON.stringify(extensionPlan({ cwd: project }).extensions) === JSON.stringify([P, HUB_TREE]),
    JSON.stringify(extensionPlan({ cwd: project }).extensions),
  );
  fs.rmSync(project, { recursive: true, force: true });
  configure({ packages: [{ source, extensions: [] }] });

  check("会话 all 优先于全局关闭，但仍服从包排除",
    JSON.stringify(extensionPlan({ session: "all" }).extensions) === JSON.stringify([HUB_TREE]));
  check("会话 none 优先于全局，保留 hub 扩展且不带被排除 P",
    JSON.stringify(extensionPlan({ session: "none" }).extensions) === JSON.stringify([HUB_TREE]));
  fs.unlinkSync(settings);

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
    check("默认（all）不再加载 sudo 降级扩展（去插件化已删 hub-sudo-gate.js）", !paths.some((p) => p.includes("hub-sudo-gate")), JSON.stringify(paths));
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
  process.env.PI_HUB_EXTENSIONS = ["/tmp/a.ts", "/tmp/b.ts"].join(path.delimiter);
  {
    const args = piArgs({});
    check("显式路径 mode = explicit", extensionsMode() === "explicit", extensionsMode());
    check(
      "显式路径 → --no-extensions + 每个一个 -e（配置顺序不变，末尾追加 hub 会话树扩展）",
      JSON.stringify(args) === JSON.stringify(["--mode", "rpc", "--no-extensions", "-e", "/tmp/a.ts", "-e", "/tmp/b.ts", "-e", HUB_TREE]),
      args.join(" "),
    );
    check("显式路径不含默认探测路径", !args.some((a) => a.includes("better-custom-provider")), args.join(" "));
  }
  process.env.PI_HUB_EXTENSIONS = "/only/one.ts";
  {
    const args = piArgs({});
    check(
      "单路径也保持 --no-extensions + -e（仍追加 hub 会话树扩展）",
      JSON.stringify(args) === JSON.stringify(["--mode", "rpc", "--no-extensions", "-e", "/only/one.ts", "-e", HUB_TREE]),
      args.join(" "),
    );
    // 显式列表里已经写了 hub-tree 时不重复追加（同一条 -e 两次只会让 pi 重复加载）
    process.env.PI_HUB_EXTENSIONS = ["/only/one.ts", HUB_TREE].join(path.delimiter);
    check(
      "显式列表已含 hub 会话树扩展 ⇒ 不重复追加",
      JSON.stringify(piArgs({})) === JSON.stringify(["--mode", "rpc", "--no-extensions", "-e", "/only/one.ts", "-e", HUB_TREE]),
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
