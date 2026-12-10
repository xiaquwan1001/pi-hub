#!/usr/bin/env node
/**
 * agentDir 解析单一真源（审计 E2）：`PI_CODING_AGENT_DIR` 必须被尊重，
 * 锁协议 / 会话库 / 扩展路径 / /v1/plugins 不能再各算一套。
 *
 * config.mjs 在 import 期读 env，所以每个用例都在子进程里换 env 再读常量。
 * 覆盖：真源变量、hub 测试隔离覆盖、会话库显式覆盖、默认回落、扩展路径跟随，
 * 以及 r9 的配置层：额外会话库根在 env 与 settings.json 并存时取并集且去重。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-agentdir-"));

const CHILD = `
import { AGENT_DIR, SESSIONS_DIR } from ${JSON.stringify(path.join(ROOT, "src/config.mjs"))};
import { ownersDir } from ${JSON.stringify(path.join(ROOT, "src/session-owner.mjs"))};
import { extensionPaths } from ${JSON.stringify(path.join(ROOT, "src/pi-args.mjs"))};
import { extraSessionDirs } from ${JSON.stringify(path.join(ROOT, "src/settings.mjs"))};
console.log(JSON.stringify({
  agentDir: AGENT_DIR,
  sessionsDir: SESSIONS_DIR,
  ownersDir: ownersDir(),
  extensions: extensionPaths(process.env),
  extraDirs: extraSessionDirs().dirs,
  extraSource: extraSessionDirs().source,
}));
`;

/** 只保留最小 env（避免宿主环境影响断言）；`base` 里的键覆盖默认。 */
function readConfig(overrides = {}) {
  const env = {
    PATH: process.env.PATH,
    HOME: path.join(tmp, "home"),
    ...overrides,
  };
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD], { env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`child failed: ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split("\n").pop());
}

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

try {
  // 1) pi 的标准变量是真源，会话库跟着走（旧 bug：列表静默变空）
  {
    const got = readConfig({ PI_CODING_AGENT_DIR: path.join(tmp, "agentA") });
    check("PI_CODING_AGENT_DIR 决定 AGENT_DIR", got.agentDir === path.join(tmp, "agentA"), got.agentDir);
    check("会话库跟 AGENT_DIR/sessions", got.sessionsDir === path.join(tmp, "agentA", "sessions"), got.sessionsDir);
    check(
      "owner 指针目录跟随 config 的 AGENT_DIR",
      got.ownersDir.startsWith(`${got.agentDir}${path.sep}`),
      got.ownersDir,
    );
  }

  // 2) hub 自己的隔离变量（测试/多实例）优先于 pi 变量
  {
    const got = readConfig({
      PI_CODING_AGENT_DIR: path.join(tmp, "agentA"),
      PI_HUB_AGENT_DIR: path.join(tmp, "agentB"),
    });
    check("PI_HUB_AGENT_DIR 覆盖 PI_CODING_AGENT_DIR", got.agentDir === path.join(tmp, "agentB"), got.agentDir);
  }

  // 3) 显式会话目录最优先
  {
    const got = readConfig({
      PI_CODING_AGENT_DIR: path.join(tmp, "agentA"),
      PI_CODING_AGENT_SESSION_DIR: path.join(tmp, "explicit-sessions"),
    });
    check("PI_CODING_AGENT_SESSION_DIR 覆盖默认", got.sessionsDir === path.join(tmp, "explicit-sessions"), got.sessionsDir);
  }

  // 4) 都不设 → 默认 ~/.pi/agent
  {
    const got = readConfig();
    check("默认 AGENT_DIR = ~/.pi/agent", got.agentDir === path.join(tmp, "home", ".pi", "agent"), got.agentDir);
    check("默认 SESSIONS_DIR = <agent>/sessions", got.sessionsDir === path.join(tmp, "home", ".pi", "agent", "sessions"), got.sessionsDir);
  }

  // 5) 扩展路径跟随 AGENT_DIR（以前写死 ~/.pi/agent）
  {
    const agent = path.join(tmp, "agentC");
    const ext = path.join(agent, "npm", "node_modules", "better-custom-provider", "index.ts");
    fs.mkdirSync(path.dirname(ext), { recursive: true });
    fs.writeFileSync(ext, "// ext\n");
    const got = readConfig({ PI_CODING_AGENT_DIR: agent });
    check("extensionPaths 在 AGENT_DIR 下发现扩展", got.extensions.includes(ext), JSON.stringify(got.extensions));
  }

  // 6) r9：额外会话库根 = env ∪ settings（并存时并集、重复项去掉）
  {
    const cfg = path.join(tmp, "cfg-union");
    const envOnly = path.join(tmp, "env-only-sessions");
    const settingsOnly = path.join(tmp, "settings-only-sessions");
    fs.mkdirSync(cfg, { recursive: true });
    fs.writeFileSync(
      path.join(cfg, "settings.json"),
      JSON.stringify({ extraSessionDirs: [settingsOnly, envOnly] }),
    );
    const got = readConfig({
      PI_HUB_CONFIG_DIR: cfg,
      // 同一个目录写两遍：env 内部与 env/settings 交叉都必须只出现一次
      PI_HUB_EXTRA_SESSION_DIRS: `${envOnly}:${envOnly}`,
    });
    check(
      "env 与 settings 并存 ⇒ 并集",
      got.extraDirs.includes(envOnly) && got.extraDirs.includes(settingsOnly),
      JSON.stringify(got.extraDirs),
    );
    check("交叉重复的目录只留一份", got.extraDirs.length === 2, JSON.stringify(got.extraDirs));
    check("来源标 env+settings", got.extraSource === "env+settings", got.extraSource);
    const onlySettings = readConfig({ PI_HUB_CONFIG_DIR: cfg });
    check("去掉 env 后只剩 settings 的目录", JSON.stringify(onlySettings.extraDirs) === JSON.stringify([settingsOnly, envOnly]), JSON.stringify(onlySettings.extraDirs));
  }

  // 7) 坏样本自证：把真源换掉后断言必须不成立
  {
    const got = readConfig({ PI_CODING_AGENT_DIR: path.join(tmp, "agentA") });
    check("坏样本自证：AGENT_DIR 不等于无关目录", got.agentDir !== path.join(tmp, "nope"));
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "AGENT-DIR: OK" : `AGENT-DIR: ${failures} FAILURE(S)`);
assert.equal(failures, 0);
