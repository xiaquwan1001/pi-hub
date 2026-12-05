#!/usr/bin/env node
/**
 * C2 自测：resolveListen 优先级 flag > env > file > 交互 > 默认；listen.json 0600；
 * interactive=false 时绝不提问（ask 被调用即失败）。全部落临时目录，自清理。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-listen-"));
const {
  DEFAULT_HOST,
  DEFAULT_PORT,
  ListenError,
  formatListenUrl,
  listenFile,
  parsePort,
  readListenFile,
  removeListenFile,
  resolveListen,
  writeListenFile,
} = await import("../src/listen.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const neverAsk = () => {
  throw new Error("interactive=false 时不应提问");
};
const configDir = path.join(tmp, "cfg");

try {
  // ---------- 默认 ----------
  {
    const resolved = resolveListen({ env: {}, configDir, interactive: false, ask: neverAsk });
    check("无 flag/env/file → 默认 127.0.0.1:6768", resolved.host === DEFAULT_HOST && resolved.port === DEFAULT_PORT, JSON.stringify(resolved));
    check("默认来源 = default", resolved.source === "default", resolved.source);
    check("默认不提问", resolved.prompted === false);
  }

  // ---------- 文件 ----------
  {
    const file = writeListenFile({ host: "0.0.0.0", port: 7001 }, configDir);
    const mode = fs.statSync(file).mode & 0o777;
    if (process.platform === "win32") {
      // 权限位不是 Windows 的概念（chmod 是 no-op，读回来恒 666）——这里诚实跳过，不当 PASS 也不当 FAIL。
      console.log(`SKIP writeListenFile 落 0600 — win32 没有 POSIX 权限位（mode=${mode.toString(8)}）`);
    } else {
      check("writeListenFile 落 0600", mode === 0o600, `mode=${mode.toString(8)} path=${file}`);
    }
    check("listen.json 路径正确", file === listenFile(configDir));
    const resolved = resolveListen({ env: {}, configDir, interactive: false, ask: neverAsk });
    check("file 层生效（0.0.0.0:7001）", resolved.host === "0.0.0.0" && resolved.port === 7001 && resolved.source === "file", JSON.stringify(resolved));
    const parsed = readListenFile(configDir);
    check("readListenFile 回原值", parsed?.host === "0.0.0.0" && parsed?.port === 7001, JSON.stringify(parsed));

    // env 覆盖 file
    const fromEnv = resolveListen({ env: { PI_HUB_HOST: "10.1.2.3", PI_HUB_PORT: "8080" }, configDir });
    check("env 覆盖 file", fromEnv.host === "10.1.2.3" && fromEnv.port === 8080 && fromEnv.source === "env", JSON.stringify(fromEnv));

    // flag 覆盖 env
    const fromFlag = resolveListen({
      argvHost: "192.168.1.9",
      argvPort: "9000",
      env: { PI_HUB_HOST: "10.1.2.3", PI_HUB_PORT: "8080" },
      configDir,
    });
    check(
      "flag 覆盖 env/file",
      fromFlag.host === "192.168.1.9" && fromFlag.port === 9000 && fromFlag.source === "flag",
      JSON.stringify(fromFlag),
    );

    // file 存在时 interactive 也不提问
    const interactive = resolveListen({
      env: {},
      configDir,
      interactive: true,
      ask: () => {
        throw new Error("file 已存在时不应提问");
      },
    });
    check("file 已存在时 interactive 不提问", interactive.prompted === false && interactive.host === "0.0.0.0", JSON.stringify(interactive));

    // 字段级来源
    const mixed = resolveListen({ argvHost: "127.0.0.2", env: {}, configDir });
    check(
      "字段级来源：host=flag / port=file",
      mixed.sources.host === "flag" && mixed.sources.port === "file" && mixed.port === 7001,
      JSON.stringify(mixed.sources),
    );
  }

  // ---------- reset / 坏文件 ----------
  {
    const removed = removeListenFile(configDir);
    check("removeListenFile 删除文件", removed === true && !fs.existsSync(listenFile(configDir)));
    check("再删一次返回 false", removeListenFile(configDir) === false);
  }
  {
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(listenFile(configDir), "{not json", { mode: 0o600 });
    const resolved = resolveListen({ env: {}, configDir, interactive: false, ask: neverAsk });
    check("坏 JSON → 回退默认（不抛）", resolved.host === DEFAULT_HOST && resolved.port === DEFAULT_PORT && resolved.source === "default", JSON.stringify(resolved));
    fs.writeFileSync(listenFile(configDir), JSON.stringify({ host: "", port: 70000 }), { mode: 0o600 });
    const invalid = resolveListen({ env: {}, configDir, interactive: false, ask: neverAsk });
    check("非法字段 → 回退默认", invalid.host === DEFAULT_HOST && invalid.port === DEFAULT_PORT, JSON.stringify(invalid));
    removeListenFile(configDir);
  }

  // ---------- 交互 ----------
  {
    const answers = ["", ""];
    const asked = [];
    const resolved = resolveListen({
      env: {},
      configDir,
      interactive: true,
      ask: (prompt) => {
        asked.push(prompt);
        return answers.shift();
      },
    });
    check("交互空输入 → 默认值", resolved.host === DEFAULT_HOST && resolved.port === DEFAULT_PORT && resolved.source === "prompt", JSON.stringify(resolved));
    check("交互问了两次（host/port）", asked.length === 2, `asked=${asked.length}`);
    check(
      "提问文案含默认值",
      asked[0].includes("127.0.0.1") && asked[1].includes(String(DEFAULT_PORT)),
      asked.join(" | "),
    );
  }
  {
    const answers = ["0.0.0.0", "8081"];
    const resolved = resolveListen({
      env: {},
      configDir,
      interactive: true,
      ask: () => answers.shift(),
    });
    check("交互输入生效（0.0.0.0:8081）", resolved.host === "0.0.0.0" && resolved.port === 8081 && resolved.prompted === true);
  }
  {
    const answers = ["127.0.0.1", "70000", "0.0.0.0", "abc"];
    let thrown = null;
    try {
      resolveListen({ env: {}, configDir, interactive: true, ask: () => answers.shift() });
    } catch (err) {
      thrown = err;
    }
    check("端口连错两次 → ListenError(exitCode=1)", thrown instanceof ListenError && thrown.exitCode === 1, thrown?.message);
  }
  {
    const answers = ["127.0.0.1", "70000", "7002"];
    const resolved = resolveListen({ env: {}, configDir, interactive: true, ask: () => answers.shift() });
    check("端口第一次错、第二次对 → 7002", resolved.port === 7002 && resolved.source === "prompt", JSON.stringify(resolved));
  }
  {
    let prompts = 0;
    const resolved = resolveListen({
      argvPort: "7003",
      env: {},
      configDir,
      interactive: true,
      ask: () => {
        prompts += 1;
        return "";
      },
    });
    check(
      "flag 已给 port 时只提问 host（port 不再问）",
      resolved.port === 7003 && resolved.sources.port === "flag" && prompts === 1,
      `${JSON.stringify(resolved.sources)} prompts=${prompts}`,
    );
  }

  // ---------- 端口解析 / URL ----------
  check("parsePort 接受合法值", parsePort("1") === 1 && parsePort(65535) === 65535, `${parsePort("1")}/${parsePort(65535)}`);
  check("parsePort 拒绝越界/非数字", parsePort("0") === null && parsePort("65536") === null && parsePort("abc") === null && parsePort("") === null);
  check("formatListenUrl IPv4", formatListenUrl("127.0.0.1", 6768) === "http://127.0.0.1:6768");
  check("formatListenUrl IPv6 加方括号", formatListenUrl("::1", 6768) === "http://[::1]:6768");
} catch (err) {
  failures += 1;
  console.log(`FAIL 未捕获异常 — ${err?.stack ?? err}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "LISTEN: OK" : `LISTEN: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
