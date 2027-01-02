#!/usr/bin/env node
/**
 * install / uninstall 单测（PLAN 契约 C）：
 *   - 渲染出的 unit 用绝对路径（node + entry），不再靠 PATH 上的 pi-hub（本机双前缀坑）；
 *   - 幂等：连装两次第二次全 SKIP(unchanged)；hub.env 合并不产生重复键、不删用户行；
 *   - `--dry-run` 零落盘、零 systemctl；`--totp` 的 secret 格式/0600/不覆盖（--force 才轮换）；
 *   - uninstall 只删单元，`--purge` 才删 hub.env；token/devices/settings/boot-sessions 一律保留。
 *
 * 隔离：临时 HOME / XDG_CONFIG_HOME / PI_HUB_SYSTEMD_DIR / PI_HUB_CONFIG_DIR，
 * 并在 tmp/bin 放**假的 systemctl / loginctl**（PATH 首位）—— 绝不执行真的 systemctl/loginctl。
 * 退出码：0=全过 1=有失败。
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

import {
  hubEnvLines,
  readHubEnvValue,
  readTemplate,
  renderUnit,
  unitDir,
} from "../src/systemd-install.mjs";
import { FRONT_PORTS, COLOURS, activeFileOf, bluegreenDir, colourEnvFileOf, renderFrontUnit } from "../src/cli/install.mjs";
import { DEFAULT_PORTS as HUB_FRONT_PORTS } from "../src/hub-front.mjs";

// 这套断言测的是 Linux systemd 用户单元的渲染/幂等/卸载语义：
// 非 Linux 上 `pi-hub install` 本来就按契约 exit 2（"只在 Linux + systemd 上装用户单元"），
// 所以这里诚实 SKIP 并给原因，而不是把平台差异记成 FAIL。
if (process.platform !== "linux") {
  console.log(`SKIP install 单测（需要 Linux + systemd 用户单元；当前 ${process.platform}）`);
  process.exit(0);
}
import { base32Decode, totp } from "../src/totp.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const BIN = path.join(ROOT, "bin", "pi-hub.mjs");
/** 夹具根（仓内、gitignore）；跑完统一删，不留垃圾。 */
const TMP_BASE = path.join(ROOT, ".tmp-tests");
const BOXES = [];

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const FAKE_SYSTEMCTL = `#!/bin/sh
printf '%s\\n' "systemctl $*" >> "$PI_HUB_FAKE_LOG"
case "$*" in
  *show-environment*) exit 0 ;;
esac
case "$*" in
  *LoadState*)
    printf 'LoadState=loaded\\nActiveState=inactive\\nSubState=dead\\nMainPID=0\\nNRestarts=0\\n'
    exit 0 ;;
esac
exit 0
`;

const FAKE_LOGINCTL = `#!/bin/sh
printf '%s\\n' "loginctl $*" >> "$PI_HUB_FAKE_LOG"
printf 'Linger=no\\n'
`;

/**
 * 一套完全隔离的安装环境：HOME / XDG / config / systemd 目录 + 假 systemctl / loginctl。
 * 默认打开两个 T5 冻结开关（PI_HUB_ENABLE_FROZEN_SYSTEMD_INSTALL / PI_HUB_ENABLE_FROZEN_HOTUPDATE=1），
 * 让原有「旧路径」断言继续覆盖保留代码与安全断言；`{ legacy: false }` 用来验 T5 默认冻结形态。
 */
function makeEnv(label, { legacy = true } = {}) {
  // 夹具根必须在仓内 `.tmp-tests/`（已 gitignore），**不能**用 `/tmp`：/tmp 是 pi-file-write-guard
  // 的豁免根，权限/写入类断言落那里会假绿。
  fs.mkdirSync(TMP_BASE, { recursive: true });
  const root = fs.mkdtempSync(path.join(TMP_BASE, `install-${label}-`));
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const xdg = path.join(root, "xdg");
  const cfg = path.join(root, "cfg");
  const fakeLog = path.join(root, "fake-calls.log");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(xdg, { recursive: true });
  fs.mkdirSync(cfg, { recursive: true });
  for (const [name, body] of [["systemctl", FAKE_SYSTEMCTL], ["loginctl", FAKE_LOGINCTL]]) {
    const file = path.join(bin, name);
    fs.writeFileSync(file, body, { mode: 0o755 });
  }
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    PI_HUB_CONFIG_DIR: cfg,
    PI_HUB_SYSTEMD_DIR: path.join(xdg, "systemd", "user"),
    PI_HUB_FAKE_LOG: fakeLog,
    PATH: `${bin}:${process.env.PATH}`,
    PI_HUB_NO_UPDATE_CHECK: "1",
  };
  delete env.PI_HUB_ENABLE_FROZEN_SYSTEMD_INSTALL;
  delete env.PI_HUB_ENABLE_FROZEN_HOTUPDATE;
  if (legacy) {
    env.PI_HUB_ENABLE_FROZEN_SYSTEMD_INSTALL = "1";
    env.PI_HUB_ENABLE_FROZEN_HOTUPDATE = "1";
  }
  delete env.PI_HUB_TOTP_SECRET;
  // 这三项现在会被 install 迁进 settings.json（r9）：宿主环境不许把断言带偏
  delete env.PI_HUB_EXTRA_SESSION_DIRS;
  delete env.PI_HUB_UPDATE_CMD;
  delete env.PI_HUB_ALLOW_SELF_UPDATE;
  // 宿主 hub 会话常把 PI_HUB_UPLOAD_DIR 带进环境（= 真上传根）：不删会把「默认落盘根」断言带偏。
  delete env.PI_HUB_UPLOAD_DIR;
  const box = {
    root,
    env,
    cfg,
    home,
    xdg,
    unitDir: env.PI_HUB_SYSTEMD_DIR,
    hubEnv: path.join(cfg, "hub.env"),
    fakeLog,
    calls: () => {
      try {
        return fs.readFileSync(fakeLog, "utf8");
      } catch {
        return "";
      }
    },
    walk() {
      const out = [];
      const visit = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) visit(full);
          else out.push(full);
        }
      };
      visit(root);
      return out;
    },
  };
  BOXES.push(box);
  return box;
}

/** 跑一次 CLI（管道 → 非 TTY，升级提示自然不打印）。 */
function runCli(args, env, { cwd = ROOT, timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (err += b));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err, all: `${out}${err}` });
    });
  });
}

const modeOf = (file) => fs.statSync(file).mode & 0o777;
const read = (file) => fs.readFileSync(file, "utf8");

// ---------- A. 纯函数 ----------
{
  const template = readTemplate("pi-hub.service.in");
  check("模板用 __NODE__ __ENTRY__ 占位", template.includes("ExecStart=__NODE__ __ENTRY__ serve"));
  check("模板不含 /usr/bin/env pi-hub", !template.includes("/usr/bin/env pi-hub"));
  check("模板有 EnvironmentFile=-__CONFIG_DIR__/hub.env", template.includes("EnvironmentFile=-__CONFIG_DIR__/hub.env"));
  check(
    "模板保留守护参数",
    ["TimeoutStopSec=15", "Restart=always", "RestartSec=3", "StartLimitIntervalSec=60", "StartLimitBurst=5"].every((k) =>
      template.includes(k),
    ),
  );
  check("模板不再硬编码 PI_HUB_PORT=6768", !/^Environment=PI_HUB_PORT=/m.test(template));
  // PATH 必须与真人 shell 同源（2026-12-14 报项：agent 会话里 adb 退回 34.0.5、dev-lease/host-load 全丢）。
  // 缺任何一个目录就是一类工具集体失明 ⇒ 逐个点名，删一个就必红（这就是本组断言的牙）。
  const unitPath = (template.match(/^Environment=PATH=(.*)$/m) ?? [])[1] ?? "";
  const pathDirs = unitPath.split(":");
  for (const dir of [
    "%h/.local/share/pi-node/current/bin", // 与真人 shell 同源的 node/npm/pi-hub 入口
    "%h/.pi/agent/bin", // spawn pi / slots
    "%h/.local/opt/adb-guard/bin", // adb 包装器（拒 kill-server、自动补 -s）
    "%h/.local/opt/platform-tools", // 真 adb 37.x
    "%h/.local/bin", // dev-lease 等 CLI 真源
    "%h/bin",
    "%h/.cargo/bin",
    "%h/go/bin",
    "%h/.local/share/fnm",
    "/usr/bin",
  ]) {
    check(`unit PATH 含 ${dir}（与真人 shell 同源）`, pathDirs.includes(dir), unitPath);
  }
  check(
    "unit PATH 不再是把 ~/.pi/agent/bin 直接接系统目录的精简写法",
    !unitPath.startsWith("%h/.pi/agent/bin:%h/.local/bin:/usr/local/sbin"),
    unitPath,
  );
  // 顺序也有牙：`~/.pi/agent/bin/adb` 曾是指到 platform-tools 的软链 ⇒ 如果 .pi/agent/bin 排在前面，
  // adb 会绕过 adb-guard（实测 kill-server 直接 rc=0）。adb-guard 必须排在它前面。
  check(
    "unit PATH 里 adb-guard 排在 %h/.pi/agent/bin 之前（否则 agent 侧绕过 guard）",
    pathDirs.indexOf("%h/.local/opt/adb-guard/bin") < pathDirs.indexOf("%h/.pi/agent/bin"),
    unitPath,
  );

  const rendered = renderUnit(template, { node: "/opt/node/bin/node", entry: "/opt/hub/bin/pi-hub.mjs", home: "/home/u" });
  check("渲染结果带绝对 node 与入口", rendered.includes("ExecStart=/opt/node/bin/node /opt/hub/bin/pi-hub.mjs serve"));
  check("渲染结果 WorkingDirectory 用 __HOME__", rendered.includes("WorkingDirectory=/home/u"));
  check("渲染结果无残留占位符", !/__[A-Z]+__/.test(rendered));
  let threw = false;
  try {
    renderUnit("ExecStart=__NODE__", { node: "", entry: "/x", home: "/h" });
  } catch {
    threw = true;
  }
  check("renderUnit 缺值时报错", threw);

  check("unitDir 默认按 XDG", unitDir({ XDG_CONFIG_HOME: "/xdg" }) === path.join("/xdg", "systemd", "user"));
  check("unitDir 支持 PI_HUB_SYSTEMD_DIR 覆盖", unitDir({ PI_HUB_SYSTEMD_DIR: "/tmp/units" }) === "/tmp/units");
  check(
    "unitDir 缺 XDG 时回落到 ~/.config",
    unitDir({ HOME: "/home/u" }) === path.join("/home/u", ".config", "systemd", "user"),
  );

  const fresh = hubEnvLines("", { host: "127.0.0.1", port: 6768 });
  check("空 hub.env 生成表头 + 两个键", fresh.includes("# pi-hub 启动环境") && fresh.includes("PI_HUB_HOST=127.0.0.1") && fresh.includes("PI_HUB_PORT=6768"));
  const merged = hubEnvLines("# 我的注释\nPI_HUB_IDLE_MS=123\nPI_HUB_HOST=1.2.3.4\n", { host: "0.0.0.0", port: 6790 });
  check("合并不删注释/其它键", merged.includes("# 我的注释") && merged.includes("PI_HUB_IDLE_MS=123"));
  check("合并改指定键且只出现一次", (merged.match(/^PI_HUB_HOST=/gm) ?? []).length === 1 && merged.includes("PI_HUB_HOST=0.0.0.0"));
  check("合并追加新键", merged.includes("PI_HUB_PORT=6790"));
  const dedup = hubEnvLines("PI_HUB_PORT=1\nPI_HUB_PORT=2\n", { port: 3 });
  check("重复键只留一处", (dedup.match(/^PI_HUB_PORT=/gm) ?? []).length === 1 && dedup.includes("PI_HUB_PORT=3"));
  const commented = hubEnvLines("#PI_HUB_HOST=old\n", { host: "new" });
  check("注释行保留 + 追加生效行", commented.includes("#PI_HUB_HOST=old") && commented.includes("PI_HUB_HOST=new"));
  check("readHubEnvValue 只认生效行", readHubEnvValue("#PI_HUB_HOST=old\nPI_HUB_PORT=6790\n", "PI_HUB_HOST") === null);
  const up = hubEnvLines("", { uploadDir: "/home/u/.cache/pi-hub/uploads" });
  check("hub.env 能写 PI_HUB_UPLOAD_DIR", up.includes("PI_HUB_UPLOAD_DIR=/home/u/.cache/pi-hub/uploads"));
  const upKeep = hubEnvLines("PI_HUB_UPLOAD_DIR=/mnt/big/uploads\n", { uploadDir: "/x" });
  check("重写不冲突（install 侧负责保已有值，hubEnvLines 自身按 patch 改）", upKeep.includes("PI_HUB_UPLOAD_DIR=/x"));
}

// ---------- B. 安装：绝对路径 / 权限 / 幂等 ----------
{
  const box = makeEnv("basic");
  const first = await runCli(["install"], box.env);
  check("install 退出 0", first.code === 0, first.all.trim().split("\n").slice(-2).join(" | "));
  const unit = path.join(box.unitDir, "pi-hub.service");
  check("写了 pi-hub.service", fs.existsSync(unit));
  check("unit 权限 0644", modeOf(unit) === 0o644, modeOf(unit).toString(8));
  const unitText = read(unit);
  check("unit 的 ExecStart 是绝对 node + 本仓入口", unitText.includes(`ExecStart=${process.execPath} ${path.join(ROOT, "bin", "pi-hub.mjs")} serve`));
  check("unit 不含 /usr/bin/env pi-hub", !unitText.includes("/usr/bin/env pi-hub"));
  check("unit 引用 hub.env（渲染成 configDir 绝对路径）", unitText.includes(`EnvironmentFile=-${path.join(process.env.PI_HUB_CONFIG_DIR ?? "", "hub.env")}`) || unitText.includes("EnvironmentFile=-/"), unitText.split("\n").find((l) => l.startsWith("EnvironmentFile")));
  check("hub.env 权限 0600", modeOf(box.hubEnv) === 0o600, modeOf(box.hubEnv).toString(8));
  const envText = read(box.hubEnv);
  check("install 把 PI_HUB_UPLOAD_DIR 写进 hub.env（与默认落盘根一致）", envText.includes(`PI_HUB_UPLOAD_DIR=${path.join(box.env.HOME, ".cache", "pi-hub", "uploads")}`), envText.trim().split("\n").filter((l) => l.startsWith("PI_HUB_UPLOAD_DIR")).join(" | "));
  check("unit 注释给了 PI_HUB_UPLOAD_DIR 示例（子进程继承口径）", unitText.includes("PI_HUB_UPLOAD_DIR") && unitText.includes("liveSessionEnv"), unitText.split("\n").filter((l) => l.includes("PI_HUB_UPLOAD_DIR")).join(" | "));
  check("systemctl 走了 daemon-reload + enable --now", box.calls().includes("systemctl --user daemon-reload") && box.calls().includes("systemctl --user enable --now pi-hub.service"));
  check("调用了 loginctl 查 linger", box.calls().includes("loginctl show-user"));
  check("收尾行给下一句", /已安装：pi-hub\.service；下一句：pi-hub start/.test(first.out));

  const unitBefore = read(unit);
  const envBefore = read(box.hubEnv);
  const second = await runCli(["install"], box.env);
  check("第二次 install 退出 0", second.code === 0);
  const skips = (second.out.match(/^SKIP /gm) ?? []).length;
  check("第二次全部 SKIP(unchanged)", skips === 2 && !/^WROTE /m.test(second.out), `SKIP=${skips}`);
  check("第二次没改文件内容", read(unit) === unitBefore && read(box.hubEnv) === envBefore);
}

// ---------- C. --host/--port 写 hub.env 且保留用户内容 ----------
{
  const box = makeEnv("merge");
  fs.writeFileSync(box.hubEnv, "# 我自己的注释\nPI_HUB_IDLE_MS=123456\nPI_HUB_HOST=1.2.3.4\nPI_HUB_UPLOAD_DIR=/mnt/big/uploads\n", { mode: 0o600 });
  const res = await runCli(["install", "--host", "0.0.0.0", "--port", "6790"], box.env);
  check("--host/--port 退出 0", res.code === 0, res.all.trim().split("\n").pop());
  const text = read(box.hubEnv);
  check("保留用户注释与其它键", text.includes("# 我自己的注释") && text.includes("PI_HUB_IDLE_MS=123456"));
  check("用户自定义 PI_HUB_UPLOAD_DIR 不被 install 改回默认", text.includes("PI_HUB_UPLOAD_DIR=/mnt/big/uploads") && (text.match(/^PI_HUB_UPLOAD_DIR=/gm) ?? []).length === 1);
  check("PI_HUB_HOST 被改写且只一处", (text.match(/^PI_HUB_HOST=/gm) ?? []).length === 1 && text.includes("PI_HUB_HOST=0.0.0.0"));
  check("PI_HUB_PORT 写入", text.includes("PI_HUB_PORT=6790"));
  check("hub.env 仍是 0600", modeOf(box.hubEnv) === 0o600);

  await runCli(["install", "--host", "0.0.0.0", "--port", "6790"], box.env);
  const again = read(box.hubEnv);
  check("重复写入不产生重复键", again === text, `${(again.match(/^PI_HUB_PORT=/gm) ?? []).length} 处 PI_HUB_PORT`);
}

// ---------- D. --dry-run 零落盘、零 systemctl ----------
{
  const box = makeEnv("dry");
  const res = await runCli(["install", "--dry-run", "--host", "0.0.0.0"], box.env);
  check("--dry-run 退出 0", res.code === 0, res.all.trim().split("\n").slice(-2).join(" | "));
  check("--dry-run 打印 unit 全文", res.out.includes("[Unit]") && res.out.includes("ExecStart="));
  check("--dry-run 打印 hub.env 全文", res.out.includes("PI_HUB_HOST=0.0.0.0"));
  check("--dry-run 不调 systemctl/loginctl", box.calls() === "");
  check("--dry-run 不落盘", !fs.existsSync(box.hubEnv) && !fs.existsSync(box.unitDir) && box.walk().every((f) => f.startsWith(path.join(box.root, "bin"))), box.walk().map((f) => path.relative(box.root, f)).join(","));
}

// ---------- E. --totp：格式 / 0600 / 不覆盖 / --force 轮换 / --verify ----------
{
  const box = makeEnv("totp");
  const res = await runCli(["install", "--totp"], box.env);
  check("--totp 退出 0", res.code === 0, res.all.trim().split("\n").pop());
  const match = /TOTP secret[^：]*：([A-Z2-7]+)/.exec(res.out);
  const secret = match?.[1] ?? "";
  check("生成的 secret 是 32 字符 base32", /^[A-Z2-7]{32}$/.test(secret), secret || "(没有 secret)");
  check("secret 写进 hub.env", secret !== "" && read(box.hubEnv).includes(`PI_HUB_TOTP_SECRET=${secret}`));
  check("hub.env 含 secret 时仍是 0600", modeOf(box.hubEnv) === 0o600);
  check("打印了 otpauth URI", res.out.includes("otpauth://totp/"));

  const again = await runCli(["install", "--totp"], box.env);
  check("已有 secret 时默认不覆盖", again.code === 0 && again.out.includes("已有 TOTP secret") && !again.out.includes(secret));
  check("hub.env 的 secret 没变", read(box.hubEnv).includes(`PI_HUB_TOTP_SECRET=${secret}`));

  const forced = await runCli(["install", "--totp", "--force"], box.env);
  const forcedSecret = /TOTP secret[^：]*：([A-Z2-7]+)/.exec(forced.out)?.[1] ?? "";
  check("--force 轮换出新 secret", /^[A-Z2-7]{32}$/.test(forcedSecret) && forcedSecret !== secret, forcedSecret);
  check("hub.env 里只有新 secret", read(box.hubEnv).includes(`PI_HUB_TOTP_SECRET=${forcedSecret}`));

  const code = totp(base32Decode(forcedSecret));
  const okRes = await runCli(["install", "--totp", "--verify", code], box.env);
  check("--totp --verify 正确码 exit 0", okRes.code === 0 && okRes.out.includes("TOTP ok"), okRes.all.trim());
  const wrong = `${(Number(code[0]) + 5) % 10}${code.slice(1)}`;
  const badRes = await runCli(["install", "--totp", "--verify", wrong], box.env);
  check("--totp --verify 错误码 exit 1", badRes.code === 1 && badRes.out.includes("TOTP bad"), badRes.all.trim());
}

// ---------- F. --max-live N / reset ----------
{
  const box = makeEnv("maxlive");
  const res = await runCli(["install", "--max-live", "5"], box.env);
  check("--max-live 5 写 hub.env 种子", res.code === 0 && read(box.hubEnv).includes("PI_HUB_MAX_LIVE=5"));
  const settingsFile = path.join(box.cfg, "settings.json");
  fs.writeFileSync(settingsFile, `${JSON.stringify({ maxLive: 5, other: 1 }, null, 2)}\n`, { mode: 0o600 });
  const reset = await runCli(["install", "--max-live", "reset"], box.env);
  const saved = JSON.parse(read(settingsFile));
  check("--max-live reset 退出 0", reset.code === 0, reset.all.trim().split("\n").pop());
  check("--max-live reset 删掉 maxLive 保留其它键", saved.maxLive === undefined && saved.other === 1, JSON.stringify(saved));
  check("--max-live reset 删掉 hub.env 的 PI_HUB_MAX_LIVE", !read(box.hubEnv).includes("PI_HUB_MAX_LIVE"), read(box.hubEnv).trim().split("\n").join(" | "));
  check("--max-live reset 在输出里点名 hub.env", reset.out.includes("hub.env 的 PI_HUB_MAX_LIVE 已删除"), reset.out.trim().split("\n").slice(-2).join(" | "));
  const bad = await runCli(["install", "--max-live", "1000001"], box.env);
  check("--max-live 越界 exit 2", bad.code === 2, bad.all.trim());
}

// ---------- H. uninstall：只删单元；--purge 才删 hub.env ----------
{
  const box = makeEnv("uninstall");
  await runCli(["install"], box.env);
  fs.writeFileSync(path.join(box.cfg, "token"), "tok\n", { mode: 0o600 });
  fs.writeFileSync(path.join(box.cfg, "devices.json"), '{"version":1,"devices":[]}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(box.cfg, "settings.json"), "{}\n", { mode: 0o600 });
  fs.writeFileSync(path.join(box.cfg, "update-cache.json"), "{}\n", { mode: 0o600 });
  fs.writeFileSync(path.join(box.cfg, "boot-sessions.json"), '{"version":1,"sessions":[]}\n', { mode: 0o600 });

  const beforeCalls = box.calls();
  const dry = await runCli(["uninstall", "--dry-run"], box.env);
  check("uninstall --dry-run 退出 0", dry.code === 0, dry.all.trim().split("\n").pop());
  check("uninstall --dry-run 不删文件", fs.existsSync(path.join(box.unitDir, "pi-hub.service")) && fs.existsSync(box.hubEnv));
  check("uninstall --dry-run 不调 systemctl", box.calls() === beforeCalls);
  check("uninstall --dry-run 没给 --purge 不列 --purge 文件", !dry.out.includes("（--purge）"), dry.out.trim().split("\n").slice(-3).join(" | "));

  const res = await runCli(["uninstall"], box.env);
  check("uninstall 退出 0", res.code === 0, res.all.trim().split("\n").pop());
  check("单元被删", !fs.existsSync(path.join(box.unitDir, "pi-hub.service")));
  check("disable --now + daemon-reload 都跑了", box.calls().includes("systemctl --user disable --now pi-hub.service") && box.calls().slice(beforeCalls.length).includes("systemctl --user daemon-reload"));
  check("hub.env 默认保留", fs.existsSync(box.hubEnv));
  check("token/devices/settings/boot-sessions 保留", ["token", "devices.json", "settings.json", "boot-sessions.json"].every((f) => fs.existsSync(path.join(box.cfg, f))));
  check("报告里点名保留项", res.out.includes("保留") && res.out.includes("token") && res.out.includes("devices.json"));

  const purge = await runCli(["uninstall", "--purge"], box.env);
  check("uninstall --purge 退出 0", purge.code === 0, purge.all.trim().split("\n").pop());
  check("--purge 删 hub.env", !fs.existsSync(box.hubEnv));
  check("--purge 删 update-cache.json", !fs.existsSync(path.join(box.cfg, "update-cache.json")));
  check("--purge 仍保留 token/settings/boot-sessions", ["token", "settings.json", "boot-sessions.json"].every((f) => fs.existsSync(path.join(box.cfg, f))));
}

// ---------- I. unit env → settings.json 迁移（r9） ----------
{
  const box = makeEnv("migrate");
  const y700 = path.join(box.home, "y700-elden", ".pi", "sessions");
  const other = "/mnt/other/.pi/sessions";
  fs.writeFileSync(
    box.hubEnv,
    [
      `PI_HUB_EXTRA_SESSION_DIRS=${y700}:${other}`,
      "PI_HUB_UPDATE_CMD=git -C /src/pi-hub pull --ff-only",
      "PI_HUB_ALLOW_SELF_UPDATE=1",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  const res = await runCli(["install"], box.env);
  check("有 unit env 时 install 退出 0", res.code === 0, res.all.trim().split("\n").slice(-2).join(" | "));
  const settingsFile = path.join(box.cfg, "settings.json");
  const saved = fs.existsSync(settingsFile) ? JSON.parse(read(settingsFile)) : {};
  check(
    "PI_HUB_EXTRA_SESSION_DIRS 迁进 settings.extraSessionDirs",
    JSON.stringify(saved.extraSessionDirs) === JSON.stringify([y700, other]),
    JSON.stringify(saved.extraSessionDirs),
  );
  check("PI_HUB_UPDATE_CMD 迁进 settings.updateCommand", saved.updateCommand === "git -C /src/pi-hub pull --ff-only", String(saved.updateCommand));
  check("PI_HUB_ALLOW_SELF_UPDATE=1 迁成 settings.allowSelfUpdate=true", saved.allowSelfUpdate === true, String(saved.allowSelfUpdate));
  check("输出点名「已从 unit env 迁移到 settings」", /已从 unit env 迁移到 settings/.test(res.out), res.out.trim().split("\n").slice(-4).join(" | "));
  check("settings.json 仍是 0600", modeOf(settingsFile) === 0o600, modeOf(settingsFile).toString(8));
  check("输出报配置来源（from settings）", /配置 +extraSessionDirs=2 个（from settings）/.test(res.out) && /allowSelfUpdate=true（from settings）/.test(res.out), res.out.trim().split("\n").filter((l) => l.startsWith("配置")).join(" | "));
  // 幂等：再装一次不重复写、不产生第二份键
  const again = await runCli(["install"], box.env);
  const saved2 = JSON.parse(read(settingsFile));
  check("第二遍 install 不覆盖已有值", again.code === 0 && JSON.stringify(saved2.extraSessionDirs) === JSON.stringify([y700, other]));
}

// ---------- J. 迁移不覆盖 settings.json 里已有的值（r9） ----------
{
  const box = makeEnv("migrate-keep");
  const settingsFile = path.join(box.cfg, "settings.json");
  fs.writeFileSync(
    settingsFile,
    `${JSON.stringify({ extraSessionDirs: ["/already/mine"], updateCommand: "git -C /kept pull", allowSelfUpdate: false, other: 7 }, null, 2)}\n`,
    { mode: 0o600 },
  );
  fs.writeFileSync(
    box.hubEnv,
    [
      `PI_HUB_EXTRA_SESSION_DIRS=${path.join(box.home, "unit/.pi/sessions")}`,
      "PI_HUB_UPDATE_CMD=git -C /from-unit pull",
      "PI_HUB_ALLOW_SELF_UPDATE=1",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  const res = await runCli(["install"], box.env);
  const saved = JSON.parse(read(settingsFile));
  check("已有 extraSessionDirs 不被覆盖", res.code === 0 && JSON.stringify(saved.extraSessionDirs) === JSON.stringify(["/already/mine"]), JSON.stringify(saved.extraSessionDirs));
  check("已有 updateCommand 不被覆盖", saved.updateCommand === "git -C /kept pull", String(saved.updateCommand));
  check("已有 allowSelfUpdate=false（显式关闭）不被覆盖", saved.allowSelfUpdate === false, String(saved.allowSelfUpdate));
  check("未知键保留", saved.other === 7);
  check("输出说「已有值，不覆盖」", /不覆盖/.test(res.out), res.out.trim().split("\n").filter((l) => l.includes("不覆盖")).join(" | "));
}

// ---------- K. --dry-run 只打印迁移计划，不写 settings.json ----------
{
  const box = makeEnv("migrate-dry");
  fs.writeFileSync(box.hubEnv, `PI_HUB_ALLOW_SELF_UPDATE=1\n`, { mode: 0o600 });
  const res = await runCli(["install", "--dry-run"], box.env);
  check("--dry-run 打印迁移计划", res.code === 0 && /已从 unit env 迁移到 settings（--dry-run/.test(res.out), res.out.trim().split("\n").filter((l) => l.includes("迁移")).join(" | "));
  check("--dry-run 不写 settings.json", !fs.existsSync(path.join(box.cfg, "settings.json")));
}

// ---------- L. --front：前门 + 两色 + 看门狗（r10） ----------
{
  const box = makeEnv("front");
  const res = await runCli(["install", "--front"], box.env);
  check("--front 退出 0", res.code === 0, res.all.trim().split("\n").slice(-2).join(" | "));
  const frontUnit = path.join(box.unitDir, "pi-hub-front.service");
  const colourUnit = path.join(box.unitDir, "pi-hub@.service");
  const watchdogService = path.join(box.unitDir, "pi-hub-watchdog.service");
  const watchdogTimer = path.join(box.unitDir, "pi-hub-watchdog.timer");
  check(
    "--front 写四个 unit（前门/两色模板/看门狗 service+timer）",
    [frontUnit, colourUnit, watchdogService, watchdogTimer].every((f) => fs.existsSync(f)),
    box.walk().filter((f) => f.includes("systemd")).map((f) => path.basename(f)).join(","),
  );
  check(
    "--front 不装单实例 unit（两个 unit 抢同一个前门端口）",
    !fs.existsSync(path.join(box.unitDir, "pi-hub.service")),
  );
  const frontText = read(frontUnit);
  check(
    "前门 ExecStart = 绝对 node + 本仓 src/hub-front.mjs",
    frontText.includes(`ExecStart=${process.execPath} ${path.join(ROOT, "src", "hub-front.mjs")}`),
    frontText.split("\n").find((l) => l.startsWith("ExecStart")),
  );
  check(
    "前门三个端口写进 Environment=（默认 6768/6770/6771）",
    ["PI_HUB_FRONT_PORT=6768", "PI_HUB_BLUE_PORT=6770", "PI_HUB_GREEN_PORT=6771"].every((k) => frontText.includes(k)),
    frontText.split("\n").filter((l) => l.startsWith("Environment=PI_HUB_")).join(" | "),
  );
  check("前门渲染后无残留占位符", !/__[A-Z]+__/.test(frontText));
  const colourText = read(colourUnit);
  check(
    "两色模板：端口走 %i.env + ExecStart 用 ${PI_HUB_PORT}（不硬编码 6770/6771）",
    colourText.includes("EnvironmentFile=-%h/.pi-hub/bluegreen/%i.env") &&
      colourText.includes("serve --port ${PI_HUB_PORT} --host 127.0.0.1") &&
      colourText.indexOf("/hub.env") < colourText.indexOf("/bluegreen/%i.env") &&
      !/^Environment=PI_HUB_(BLUE|GREEN)_PORT=/m.test(colourText) &&
      !/--port 677[01]\b/.test(colourText),
  );
  check(
    "watchdog.service 跑本仓 scripts/hotupdate/watchdog.sh",
    read(watchdogService).includes(`ExecStart=/bin/bash ${path.join(ROOT, "scripts", "hotupdate", "watchdog.sh")}`),
  );
  check("watchdog.timer 指向 watchdog.service", read(watchdogTimer).includes("Unit=pi-hub-watchdog.service"));

  const bgDir = bluegreenDir({ home: box.home, env: box.env });
  check("bluegreen 落地在 ~/.pi-hub/bluegreen", bgDir === path.join(box.home, ".pi-hub", "bluegreen"));
  check("blue.env 写 PI_HUB_PORT=6770", read(colourEnvFileOf(bgDir, "blue")) === "PI_HUB_PORT=6770\n");
  check("green.env 写 PI_HUB_PORT=6771", read(colourEnvFileOf(bgDir, "green")) === "PI_HUB_PORT=6771\n");
  check("ACTIVE 初始化为 blue", read(activeFileOf(bgDir)) === "blue\n", JSON.stringify(read(activeFileOf(bgDir))));
  check(
    "前门/看门狗都设了开机自启（6768 空着 ⇒ enable --now）",
    box.calls().includes("systemctl --user enable --now pi-hub-front.service") &&
      box.calls().includes("systemctl --user enable --now pi-hub-watchdog.timer") &&
      box.calls().includes("systemctl --user start pi-hub@blue"),
    box.calls().trim().split("\n").filter((l) => l.includes("enable") || l.includes("start")).join(" | "),
  );
  check("收尾行报 ACTIVE 与端口", /front: 6768 → blue\(6770\)\/green\(6771\)，ACTIVE=blue/.test(res.out), res.out.trim().split("\n").slice(-3).join(" | "));

  // 幂等：ACTIVE 已存在（green）时重跑**不得**把正在服务的色换掉
  fs.writeFileSync(activeFileOf(bgDir), "green\n", { mode: 0o644 });
  const again = await runCli(["install", "--front"], box.env);
  check("重复 --front install 退出 0", again.code === 0, again.all.trim().split("\n").pop());
  check("ACTIVE 已存在时不覆盖（幂等）", read(activeFileOf(bgDir)) === "green\n", JSON.stringify(read(activeFileOf(bgDir))));
  check("输出明说 ACTIVE 已存在不覆盖", /已存在 ACTIVE=green，不覆盖/.test(again.out), again.out.trim().split("\n").filter((l) => l.includes("ACTIVE")).join(" | "));
  check("第二遍 install 的 unit 内容没变（SKIP）", (again.out.match(/^SKIP /gm) ?? []).length >= 4, `SKIP=${(again.out.match(/^SKIP /gm) ?? []).length}`);
}

// ---------- M. --front --dry-run：打印但不写盘 ----------
{
  const box = makeEnv("front-dry");
  const res = await runCli(["install", "--front", "--dry-run"], box.env);
  check("--front --dry-run 退出 0", res.code === 0, res.all.trim().split("\n").slice(-2).join(" | "));
  check("--front --dry-run 打印前门/两色/看门狗", ["pi-hub-front.service", "pi-hub@.service", "pi-hub-watchdog.service", "pi-hub-watchdog.timer"].every((n) => res.out.includes(n)));
  check("--front --dry-run 打印端口与 ACTIVE 计划", res.out.includes("PI_HUB_FRONT_PORT=6768") && res.out.includes("PI_HUB_PORT=6770") && /bluegreen\/ACTIVE/.test(res.out), res.out.trim().split("\n").slice(-3).join(" | "));
  check("--front --dry-run 不调 systemctl/loginctl", box.calls() === "", box.calls().slice(0, 200));
  check("--front --dry-run 不落盘", !fs.existsSync(box.unitDir) && !fs.existsSync(path.join(box.home, ".pi-hub")) && !fs.existsSync(box.hubEnv));
}

// ---------- N. --front 也走 settings 迁移（r9 口径，已存在不覆盖） ----------
{
  const box = makeEnv("front-migrate");
  const extra = path.join(box.home, "y700/.pi/sessions");
  fs.writeFileSync(
    box.hubEnv,
    [`PI_HUB_EXTRA_SESSION_DIRS=${extra}`, "PI_HUB_UPDATE_CMD=git -C /src/pi-hub pull --ff-only", "PI_HUB_ALLOW_SELF_UPDATE=1", ""].join("\n"),
    { mode: 0o600 },
  );
  const res = await runCli(["install", "--front"], box.env);
  const settingsFile = path.join(box.cfg, "settings.json");
  const saved = fs.existsSync(settingsFile) ? JSON.parse(read(settingsFile)) : {};
  check("--front 路径也迁移 unit env → settings.json", res.code === 0 && JSON.stringify(saved.extraSessionDirs) === JSON.stringify([extra]) && saved.allowSelfUpdate === true, JSON.stringify(saved));
  const again = await runCli(["install", "--front"], box.env);
  check("--front 重跑不重复写 settings", again.code === 0 && JSON.stringify(JSON.parse(read(settingsFile)).extraSessionDirs) === JSON.stringify([extra]));
}

// ---------- O. 不传 --front：行为一字不变（F5） ----------
{
  const box = makeEnv("no-front");
  const res = await runCli(["install"], box.env);
  check("不传 --front 只装单实例 unit", res.code === 0 && fs.existsSync(path.join(box.unitDir, "pi-hub.service")));
  check(
    "不传 --front 不装前门/两色/看门狗",
    !fs.existsSync(path.join(box.unitDir, "pi-hub-front.service")) &&
      !fs.existsSync(path.join(box.unitDir, "pi-hub@.service")) &&
      !fs.existsSync(path.join(box.unitDir, "pi-hub-watchdog.service")) &&
      !fs.existsSync(path.join(box.unitDir, "pi-hub-watchdog.timer")),
  );
  check("不传 --front 不建 ~/.pi-hub/bluegreen", !fs.existsSync(path.join(box.home, ".pi-hub")));
  check("不传 --front 输出不提前门/switch.sh", !/front:|switch\.sh|blue\/green/.test(res.out), res.out.trim().split("\n").slice(-2).join(" | "));
  check("不传 --front 仍只 enable 单实例", box.calls().includes("systemctl --user enable --now pi-hub.service") && !box.calls().includes("pi-hub-front"));
}

// ---------- P. 端口双源一致性：install 默认值 vs lib.sh vs hub-front（F2） ----------
{
  const lib = read(path.join(ROOT, "scripts", "hotupdate", "lib.sh"));
  const libNum = (name) => Number(new RegExp(`${name}:-([0-9]+)`).exec(lib)?.[1]);
  check(
    "install 端口默认值 = scripts/hotupdate/lib.sh 默认值",
    FRONT_PORTS.blue === libNum("PI_HUB_BLUE_PORT") && FRONT_PORTS.green === libNum("PI_HUB_GREEN_PORT") && FRONT_PORTS.front === libNum("PI_HUB_FRONT_PORT"),
    `install=${FRONT_PORTS.front}/${FRONT_PORTS.blue}/${FRONT_PORTS.green} lib=${libNum("PI_HUB_FRONT_PORT")}/${libNum("PI_HUB_BLUE_PORT")}/${libNum("PI_HUB_GREEN_PORT")}`,
  );
  check(
    "install 端口默认值 = src/hub-front.mjs 的 DEFAULT_PORTS",
    FRONT_PORTS.blue === HUB_FRONT_PORTS.blue && FRONT_PORTS.green === HUB_FRONT_PORTS.green,
    JSON.stringify(HUB_FRONT_PORTS),
  );
  check("COLOURS = blue/green", COLOURS.join(",") === "blue,green");

  // 覆盖值必须真的进 unit 与两色 env（否则 --front-port 就是个摆设）
  const box = makeEnv("front-ports");
  const res = await runCli(
    ["install", "--front", "--front-port", "16768", "--blue-port", "16770", "--green-port", "16771"],
    box.env,
  );
  const frontText = read(path.join(box.unitDir, "pi-hub-front.service"));
  const bgDir = bluegreenDir({ home: box.home, env: box.env });
  check(
    "--front-port/--blue-port/--green-port 覆盖写进 unit",
    res.code === 0 && frontText.includes("PI_HUB_FRONT_PORT=16768") && frontText.includes("PI_HUB_BLUE_PORT=16770") && frontText.includes("PI_HUB_GREEN_PORT=16771"),
    frontText.split("\n").filter((l) => l.startsWith("Environment=PI_HUB_")).join(" | "),
  );
  check("覆盖值同时写进 blue.env/green.env", read(colourEnvFileOf(bgDir, "blue")) === "PI_HUB_PORT=16770\n" && read(colourEnvFileOf(bgDir, "green")) === "PI_HUB_PORT=16771\n");

  // 参数互相冲突时 exit 2（别默默忽略）
  const clash = await runCli(["install", "--front", "--port", "6999"], box.env);
  check("--front 与 --port 同用 exit 2", clash.code === 2, clash.all.trim());
  const same = await runCli(["install", "--front", "--blue-port", "6768"], box.env);
  check("三个端口撞车时 exit 2", same.code === 2 && /互不相同/.test(same.all), same.all.trim());
  const stray = await runCli(["install", "--blue-port", "6999"], box.env);
  check("不传 --front 时 --blue-port exit 2", stray.code === 2 && /只在 --front/.test(stray.all), stray.all.trim());
  const restartClash = await runCli(["install", "--front", "--restart"], box.env);
  check("--front 与 --restart 同用 exit 2", restartClash.code === 2 && /switch\.sh/.test(restartClash.all), restartClash.all.trim());

  // 纯函数：渲染器把占位符换对（不依赖 CLI）
  const rendered = renderFrontUnit(readTemplate("pi-hub-front.service.in"), {
    node: "/opt/node/bin/node",
    entry: "/opt/hub/bin/pi-hub.mjs",
    home: "/home/u",
    configDir: "/home/u/.config/pi-hub",
    ports: { front: 16768, blue: 16770, green: 16771 },
  });
  check(
    "renderFrontUnit 把 __FRONT__ 指向 <root>/src/hub-front.mjs",
    rendered.includes("ExecStart=/opt/node/bin/node /opt/hub/src/hub-front.mjs"),
    rendered.split("\n").find((l) => l.startsWith("ExecStart")),
  );
  check("renderFrontUnit 无残留占位符", !/__[A-Z]+__/.test(rendered));
}

// ---------- Q. uninstall --front：对称删前门/两色/看门狗 + bluegreen（r10 后续） ----------
{
  const FRONT_UNITS = ["pi-hub-front.service", "pi-hub@.service", "pi-hub-watchdog.service", "pi-hub-watchdog.timer"];
  const box = makeEnv("uninstall-front");
  const installed = await runCli(["install", "--front"], box.env);
  const bgDir = bluegreenDir({ home: box.home, env: box.env });
  check(
    "前置：install --front 装上了四个 unit + bluegreen",
    installed.code === 0 && FRONT_UNITS.every((n) => fs.existsSync(path.join(box.unitDir, n))) && fs.existsSync(activeFileOf(bgDir)),
    installed.all.trim().split("\n").pop(),
  );
  fs.writeFileSync(activeFileOf(bgDir), "green\n", { mode: 0o644 });
  fs.writeFileSync(path.join(box.cfg, "token"), "tok\n", { mode: 0o600 });
  fs.writeFileSync(path.join(box.cfg, "devices.json"), '{"version":1,"devices":[]}\n', { mode: 0o600 });

  const callsBefore = box.calls().length;
  const dry = await runCli(["uninstall", "--front", "--dry-run"], box.env);
  check("uninstall --front --dry-run 退出 0", dry.code === 0, dry.all.trim().split("\n").pop());
  check(
    "--front --dry-run 不删 unit、不删 bluegreen",
    FRONT_UNITS.every((n) => fs.existsSync(path.join(box.unitDir, n))) && fs.existsSync(activeFileOf(bgDir)),
  );
  check("--front --dry-run 零 systemctl", box.calls().length === callsBefore, box.calls().slice(callsBefore));
  check("--front --dry-run 先报当前色", /ACTIVE=green/.test(dry.out), dry.out.trim().split("\n").filter((l) => l.includes("ACTIVE")).join(" | "));
  check(
    "--front --dry-run 打印要删的四个 unit + bluegreen 目录",
    FRONT_UNITS.every((n) => dry.out.includes(path.join(box.unitDir, n))) && dry.out.includes(`${bgDir}/（blue.env / green.env / ACTIVE）`),
  );
  check(
    "--front --dry-run 打印停服务命令（但零 systemctl）",
    dry.out.includes("systemctl --user stop pi-hub-front.service pi-hub-watchdog.timer") && dry.out.includes("systemctl --user stop pi-hub@blue pi-hub@green"),
    dry.out.trim().split("\n").filter((l) => l.includes("stop ")).join(" | "),
  );

  const res = await runCli(["uninstall", "--front"], box.env);
  check("uninstall --front 退出 0", res.code === 0, res.all.trim().split("\n").pop());
  check("uninstall --front 删掉四个前门/两色/看门狗 unit", FRONT_UNITS.every((n) => !fs.existsSync(path.join(box.unitDir, n))), box.walk().filter((f) => f.includes("systemd")).join(","));
  check("uninstall --front 删掉 bluegreen 目录（含 ACTIVE）", !fs.existsSync(bgDir));
  const activeAt = res.out.indexOf("ACTIVE=green");
  const firstDelAt = res.out.indexOf(`删除 ${path.join(box.unitDir, "pi-hub-front.service")}`);
  check("输出先报当前色再删（有 ACTIVE 先打当前色）", activeAt >= 0 && firstDelAt > activeAt, `ACTIVE@${activeAt} 删除@${firstDelAt}`);

  const callsAfter = box.calls().slice(callsBefore);
  check(
    "安全硬线：uninstall 不对前门那套跑 enable/start/restart/--now",
    !/systemctl --user (enable|start|restart)\b/.test(callsAfter) && !callsAfter.includes("--now"),
    callsAfter,
  );
  check("只跑了 daemon-reload", callsAfter.trim() === "systemctl --user daemon-reload", callsAfter);
  check(
    "停服务只打印不执行（输出有 stop，systemctl 里没有 stop）",
    res.out.includes("systemctl --user stop pi-hub-front.service") && !/systemctl --user stop/.test(callsAfter),
  );
  check("保留 token / devices.json", fs.existsSync(path.join(box.cfg, "token")) && fs.existsSync(path.join(box.cfg, "devices.json")));
  check("hub.env 默认保留（--front 也不删）", fs.existsSync(box.hubEnv));
  check("收尾明说进程/端口没动", /进程\/端口没动/.test(res.out), res.out.trim().split("\n").slice(-2).join(" | "));

  const again = await runCli(["uninstall", "--front"], box.env);
  check(
    "重复 uninstall --front 幂等（exit 0 + 报没有要卸的东西）",
    again.code === 0 && /没有要卸的东西/.test(again.out) && /也没有前门\/两色单元与 bluegreen 目录/.test(again.out),
    again.all.trim(),
  );
  check("幂等重跑不报错", again.err.trim() === "", again.err.trim());
}

// ---------- R. uninstall 默认路径不碰前门（不传 --front） ----------
{
  const box = makeEnv("uninstall-no-front");
  await runCli(["install", "--front"], box.env);
  const bgDir = bluegreenDir({ home: box.home, env: box.env });
  const res = await runCli(["uninstall"], box.env);
  check(
    "不传 --front：前门 unit 与 bluegreen 一律不删",
    res.code === 0 &&
      ["pi-hub-front.service", "pi-hub@.service", "pi-hub-watchdog.service", "pi-hub-watchdog.timer"].every((n) => fs.existsSync(path.join(box.unitDir, n))) &&
      fs.existsSync(activeFileOf(bgDir)),
    res.all.trim().split("\n").pop(),
  );
  check("不传 --front 但真有前门单元：只打一行提示指向 --front", /pi-hub uninstall --front/.test(res.out), res.out.trim().split("\n").find((l) => l.includes("提示")) ?? "(没有提示)");

  // 非 front 用户：输出里一个 front/bluegreen 字样都不该多（默认行为一字不变）
  const plain = makeEnv("uninstall-plain");
  await runCli(["install"], plain.env);
  const plainRes = await runCli(["uninstall"], plain.env);
  check("非 front 用户 uninstall 输出不提 front/bluegreen", plainRes.code === 0 && !/front|bluegreen/.test(plainRes.out), plainRes.out.trim().split("\n").slice(-2).join(" | "));
}

// ---------- S. 只有 bluegreen 没有 unit / 全新机器：--front 也不报错 ----------
{
  const box = makeEnv("uninstall-front-bgonly");
  const bgDir = bluegreenDir({ home: box.home, env: box.env });
  fs.mkdirSync(bgDir, { recursive: true });
  fs.writeFileSync(colourEnvFileOf(bgDir, "blue"), "PI_HUB_PORT=6770\n");
  const res = await runCli(["uninstall", "--front"], box.env);
  check("只有 bluegreen（unit 已手工删）：删目录 + exit 0", res.code === 0 && !fs.existsSync(bgDir), res.all.trim());

  const clean = makeEnv("uninstall-front-empty");
  const emptyRes = await runCli(["uninstall", "--front"], clean.env);
  check("全新机器 uninstall --front：exit 0 且 stderr 空", emptyRes.code === 0 && emptyRes.err.trim() === "", emptyRes.all.trim());
  check("全新机器 uninstall --front：一次 systemctl 都不调", clean.calls() === "", clean.calls());
}

// ---------- T. 硬线静态断言：uninstall 源码里没有 enable/start/restart 动作 ----------
{
  const src = read(path.join(ROOT, "src", "cli", "uninstall.mjs"));
  check("uninstall 源码没有 enable/start/restart 的 systemctl 动作", !/args: \[\s*"(enable|start|restart)"/.test(src), src.split("\n").filter((l) => /args: \[/.test(l)).join(" | "));
  check("uninstall 里的 --front 开关与 install 同一个 unit 名单源（frontUnitFileNames）", /frontUnitFileNames/.test(src));
}

// ---------- U. T5 冻结默认形态：手工 unit 模板；不写 unit / 不调 systemctl；--front 冻结 ----------
{
  const box = makeEnv("frozen-default", { legacy: false });
  // 1) --dry-run：仍打印渲染好的 unit + hub.env，零落盘 / 零 systemctl
  const dry = await runCli(["install", "--dry-run", "--host", "0.0.0.0", "--port", "6768"], box.env);
  check("T5 冻结：install --dry-run 退出 0", dry.code === 0, dry.all.trim().split("\n").slice(-2).join(" | "));
  check("T5 冻结：--dry-run 打印渲染好的 unit 模板（手工复制用）", dry.out.includes("[Unit]") && dry.out.includes("ExecStart=") && dry.out.includes("pi-hub.service"));
  check("T5 冻结：--dry-run 打印 hub.env 全文", dry.out.includes("PI_HUB_HOST=0.0.0.0") && dry.out.includes("PI_HUB_PORT=6768"));
  check("T5 冻结：--dry-run 零 systemctl/loginctl、零落盘", box.calls() === "" && !fs.existsSync(box.unitDir) && !fs.existsSync(box.hubEnv));
  // 2) 真装：只写 hub.env（0600），不写 unit，不调 systemctl；打印手工步骤
  const real = await runCli(["install", "--host", "0.0.0.0", "--port", "6768"], box.env);
  check("T5 冻结：install 退出 0 且只写 hub.env", real.code === 0 && fs.existsSync(box.hubEnv) && !fs.existsSync(path.join(box.unitDir, "pi-hub.service")), real.all.trim().split("\n").slice(-2).join(" | "));
  check("T5 冻结：hub.env 仍 0600、含 host/port/uploadDir", modeOf(box.hubEnv) === 0o600 && read(box.hubEnv).includes("PI_HUB_HOST=0.0.0.0") && read(box.hubEnv).includes("PI_HUB_PORT=6768") && read(box.hubEnv).includes("PI_HUB_UPLOAD_DIR="));
  check("T5 冻结：install 零 systemctl/loginctl 调用", box.calls() === "", box.calls());
  check("T5 冻结：输出明说冻结 + 打印手工 unit + 指路 docs/DEPLOYMENT.md", /systemd 用户单元安装已冻结/.test(real.out) && real.out.includes("[Unit]") && /docs\/DEPLOYMENT\.md/.test(real.out), real.out.trim().split("\n").slice(-3).join(" | "));
  // 3) --restart 冻结：跳过、不发信号/不 systemctl
  const withRestart = await runCli(["install", "--restart"], box.env);
  check("T5 冻结：install --restart 跳过并明说（不调 systemctl）", withRestart.code === 0 && /--restart 已跳过/.test(withRestart.out) && box.calls() === "", withRestart.all.trim().split("\n").slice(-2).join(" | "));
  // 4) D32：--front 默认可用（热更新恢复）；显式停用开关才拒绝
  const frontBox = makeEnv("front-default", { legacy: false });
  const frontDry = await runCli(["install", "--front", "--dry-run"], frontBox.env);
  check("D32：install --front --dry-run 默认放行（exit 0 + 前门/两色/看门狗）", frontDry.code === 0 && ["pi-hub-front.service", "pi-hub@.service", "pi-hub-watchdog.service", "pi-hub-watchdog.timer"].every((n) => frontDry.out.includes(n)), frontDry.all.trim().split("\n").slice(-2).join(" | "));
  check("D32：--front --dry-run 零落盘/零 systemctl", frontBox.calls() === "" && !fs.existsSync(path.join(frontBox.unitDir, "pi-hub-front.service")));
  const disabledBox = makeEnv("front-disabled", { legacy: false });
  disabledBox.env.PI_HUB_ENABLE_FROZEN_HOTUPDATE = "0";
  const frontOff = await runCli(["install", "--front"], disabledBox.env);
  check("D32：显式停用（PI_HUB_ENABLE_FROZEN_HOTUPDATE=0）时 --front 拒绝（exit 2）", frontOff.code === 2 && /热更新/.test(frontOff.all) && /PI_HUB_ENABLE_FROZEN_HOTUPDATE/.test(frontOff.all), frontOff.all.trim());
  check("D32：显式停用时零落盘/零 systemctl", !fs.existsSync(path.join(disabledBox.home, ".pi-hub")) && disabledBox.calls() === "");
  void frontBox; void disabledBox;
}
{
  // 5) uninstall 冻结：不删 unit、不调 systemctl；--purge 只删 own config
  const box = makeEnv("frozen-uninstall", { legacy: false });
  const unitFile = path.join(box.unitDir, "pi-hub.service");
  fs.mkdirSync(box.unitDir, { recursive: true });
  fs.writeFileSync(unitFile, "# manually installed unit\n", { mode: 0o644 });
  fs.writeFileSync(box.hubEnv, "PI_HUB_HOST=127.0.0.1\n", { mode: 0o600 });
  fs.writeFileSync(path.join(box.cfg, "token"), "tok\n", { mode: 0o600 });
  fs.writeFileSync(path.join(box.cfg, "devices.json"), '{"version":1,"devices":[]}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(box.cfg, "update-cache.json"), "{}\n", { mode: 0o600 });
  const res = await runCli(["uninstall"], box.env);
  check("T5 冻结：uninstall 退出 0 且不删 unit", res.code === 0 && fs.existsSync(unitFile), res.all.trim().split("\n").slice(-2).join(" | "));
  check("T5 冻结：uninstall 不调用 systemctl（零变更）", box.calls() === "", box.calls());
  check("T5 冻结：uninstall 打印手工 disable/delete/daemon-reload 步骤", /systemctl --user disable --now pi-hub\.service/.test(res.out) && /systemctl --user daemon-reload/.test(res.out));
  check("T5 冻结：uninstall 保留 hub.env（未 --purge）与凭据", fs.existsSync(box.hubEnv) && fs.existsSync(path.join(box.cfg, "token")) && fs.existsSync(path.join(box.cfg, "devices.json")));
  const purge = await runCli(["uninstall", "--purge"], box.env);
  check("T5 冻结：uninstall --purge 只删 hub.env/update-cache，不删 unit/凭据", purge.code === 0 && !fs.existsSync(box.hubEnv) && !fs.existsSync(path.join(box.cfg, "update-cache.json")) && fs.existsSync(unitFile) && fs.existsSync(path.join(box.cfg, "token")) && fs.existsSync(path.join(box.cfg, "devices.json")));
  const front = await runCli(["uninstall", "--front"], box.env);
  check("D32：uninstall --front 默认允许（不再冻结拒绝）", front.code === 0 && !/热更新已冻结/.test(front.all), front.all.trim());
}
{
  // 6) 冻结默认下 TOTP/TLS 配置仍可用（安全能力不降级）：只写 hub.env 0600
  const box = makeEnv("frozen-totp", { legacy: false });
  const res = await runCli(["install", "--totp"], box.env);
  const secret = /TOTP secret[^：]*：([A-Z2-7]+)/.exec(res.out)?.[1] ?? "";
  check("T5 冻结下 --totp 仍生成并写 hub.env（0600）", res.code === 0 && /^[A-Z2-7]{32}$/.test(secret) && read(box.hubEnv).includes(`PI_HUB_TOTP_SECRET=${secret}`) && modeOf(box.hubEnv) === 0o600, res.all.trim().slice(0, 120));
  check("T5 冻结下 --totp 输出仍指路手工重启（不自动 systemctl）", /systemctl --user restart pi-hub/.test(res.out) && box.calls() === "");
}

// ---------- V. T10/M2：--write-unit 写单个 unit（0644 / 零 systemctl / 不覆盖 .new + diff） ----------
{
  const box = makeEnv("m2-write-unit", { legacy: false });
  const unit = path.join(box.unitDir, "pi-hub.service");
  const expected = renderUnit(readTemplate("pi-hub.service.in"), {
    node: process.execPath,
    entry: BIN,
    home: box.home,
    configDir: box.cfg,
    unitName: "pi-hub",
  });

  // 1) 默认（不给 --write-unit）仍不写 unit；给了才写，且仍零 systemctl
  const plain = await runCli(["install", "--host", "127.0.0.1", "--port", "6768"], box.env);
  check("M2：默认 install 仍不写 unit（零 systemctl）", plain.code === 0 && !fs.existsSync(unit) && box.calls() === "", plain.all.trim().split("\n").pop());

  const res = await runCli(["install", "--write-unit", "--host", "127.0.0.1", "--port", "6768"], box.env);
  check("M2：--write-unit 退出 0", res.code === 0, res.all.trim().split("\n").slice(-2).join(" | "));
  check("M2：--write-unit 写 pi-hub.service 且权限 0644", fs.existsSync(unit) && modeOf(unit) === 0o644, fs.existsSync(unit) ? modeOf(unit).toString(8) : "missing");
  check("M2：写出的 unit 内容 = 渲染模板（绝对 node/entry/home/configDir）", fs.existsSync(unit) && read(unit) === expected);
  check("M2：--write-unit 零 systemctl/loginctl 调用", box.calls() === "", box.calls());
  check(
    "M2：输出明说仍需手工 daemon-reload + enable --now",
    /没有调用任何 systemctl\/loginctl\/daemon-reload/.test(res.out) && /systemctl --user daemon-reload && systemctl --user enable --now pi-hub\.service/.test(res.out),
    res.out.trim().split("\n").slice(-3).join(" | "),
  );

  // 2) 同内容：不重写、不产生 .new
  const again = await runCli(["install", "--write-unit", "--host", "127.0.0.1", "--port", "6768"], box.env);
  check("M2：重复 --write-unit 同内容 SKIP 不重写", again.code === 0 && /SKIP .*pi-hub\.service（已是同内容，未重写）/.test(again.out), again.out.trim().split("\n").slice(-3).join(" | "));
  check("M2：重复运行零 systemctl 且无 .new", box.calls() === "" && !fs.existsSync(`${unit}.new`));

  // 3) --force 不用于 unit 覆盖；与 --write-unit 同用 exit 2
  const forceOnly = await runCli(["install", "--force"], box.env);
  check("M2：--force（未给 --write-unit）不写/不覆盖 unit、无 .new", forceOnly.code === 0 && read(unit) === expected && !fs.existsSync(`${unit}.new`), forceOnly.all.trim().split("\n").pop());
  const mixed = await runCli(["install", "--write-unit", "--force"], box.env);
  check("M2：--write-unit 与 --force 同用 exit 2", mixed.code === 2 && /不能与 --force 同用/.test(mixed.all), mixed.all.trim());

  // 4) 已存在且内容不同：不覆盖原 unit，写 .new + 打印 diff（可幂等）
  const handEdited = "# 我手改的 unit\nExecStart=/bin/false\n";
  fs.writeFileSync(unit, handEdited, { mode: 0o644 });
  const callsBefore = box.calls();
  const different = await runCli(["install", "--write-unit"], box.env);
  check("M2：已存在不同内容时不覆盖原 unit", different.code === 0 && read(unit) === handEdited, different.all.trim().split("\n").slice(-3).join(" | "));
  check("M2：写出 pi-hub.service.new（0644，内容=渲染结果）", fs.existsSync(`${unit}.new`) && modeOf(`${unit}.new`) === 0o644 && read(`${unit}.new`) === expected);
  check(
    "M2：输出打印 unified diff 与「不覆盖」提示",
    /保留既有 .*pi-hub\.service（内容不同，不覆盖/.test(different.out) &&
      new RegExp(`^--- .*pi-hub\\.service$`, "m").test(different.out) &&
      new RegExp(`^\\+\\+\\+ .*pi-hub\\.service\\.new$`, "m").test(different.out) &&
      /^\+ExecStart=/m.test(different.out) &&
      /^-ExecStart=\/bin\/false$/m.test(different.out),
    different.out.trim().split("\n").slice(-6).join(" | "),
  );
  check("M2：不覆盖路径仍零 systemctl", box.calls() === callsBefore, box.calls().slice(callsBefore.length));

  const newBefore = read(`${unit}.new`);
  const diffAgain = await runCli(["install", "--write-unit"], box.env);
  check(
    "M2：重复运行幂等（原 unit 不动、.new 同内容不重写）",
    diffAgain.code === 0 && read(unit) === handEdited && read(`${unit}.new`) === newBefore && /SKIP .*pi-hub\.service\.new（已是同内容草稿，未重写）/.test(diffAgain.out),
    diffAgain.out.trim().split("\n").slice(-4).join(" | "),
  );

  // 5) --dry-run --write-unit 仍不落盘、零 systemctl
  const dryBox = makeEnv("m2-write-unit-dry", { legacy: false });
  const dry = await runCli(["install", "--dry-run", "--write-unit"], dryBox.env);
  check(
    "M2：--dry-run --write-unit 不写 unit/hub.env、零 systemctl",
    dry.code === 0 &&
      !fs.existsSync(path.join(dryBox.unitDir, "pi-hub.service")) &&
      !fs.existsSync(dryBox.hubEnv) &&
      dryBox.calls() === "" &&
      /写入 .*pi-hub\.service（0644；已存在且内容不同则写/.test(dry.out),
    dry.all.trim().split("\n").slice(-2).join(" | "),
  );
}

// ---------- W. E-T10-3：--dry-run 默认遮 TOTP secret，--show-secret 才显示 ----------
{
  const box = makeEnv("dry-secret", { legacy: false });
  const secret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  const hubEnvText = ["PI_HUB_HOST=127.0.0.1", `PI_HUB_TOTP_SECRET=${secret}`, "#PI_HUB_TOTP_SECRET=commented-out"] .join("\n") + "\n";
  fs.writeFileSync(box.hubEnv, hubEnvText, { mode: 0o600 });

  const masked = await runCli(["install", "--dry-run"], box.env);
  check("E-T10-3：--dry-run 退出 0", masked.code === 0, masked.all.trim().split("\n").slice(-2).join(" | "));
  check(
    "E-T10-3：--dry-run 默认把 PI_HUB_TOTP_SECRET 遮成 <redacted>",
    masked.out.includes("PI_HUB_TOTP_SECRET=<redacted>") && !masked.out.includes(secret),
    masked.out.split("\n").filter((l) => l.includes("PI_HUB_TOTP_SECRET")).join(" | "),
  );
  check("E-T10-3：默认遮时提示 --show-secret", /已遮住 PI_HUB_TOTP_SECRET 的值（加 --show-secret 查看明文）/.test(masked.out));
  check("E-T10-3：遮 secret 只改打印，不改 hub.env 真文件", read(box.hubEnv) === hubEnvText && modeOf(box.hubEnv) === 0o600);
  check("E-T10-3：--dry-run 仍零落盘/零 systemctl", box.calls() === "" && !fs.existsSync(path.join(box.unitDir, "pi-hub.service")));

  const shown = await runCli(["install", "--dry-run", "--show-secret"], box.env);
  check("E-T10-3：--show-secret 才打印真 secret", shown.code === 0 && shown.out.includes(`PI_HUB_TOTP_SECRET=${secret}`) && !shown.out.includes("PI_HUB_TOTP_SECRET=<redacted>"), shown.out.split("\n").filter((l) => l.includes("PI_HUB_TOTP_SECRET")).join(" | "));
  check("E-T10-3：--show-secret 同样零 systemctl/零落盘", box.calls() === "" && !fs.existsSync(path.join(box.unitDir, "pi-hub.service")));
}

// ---------- X. E-T10-5：status --doctor 的 unit 漂移 / .new 只读提示 ----------
{
  const box = makeEnv("doctor-unit-drift", { legacy: false });
  // 假 pi：只为 --version 回版本，其余 RPC 立即失败（doctor 不 spawn 真 pi、不卡 10s）
  fs.writeFileSync(
    path.join(box.root, "bin", "pi"),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "9.9.9"; exit 0; fi\nexit 1\n`,
    { mode: 0o755 },
  );
  const unit = path.join(box.unitDir, "pi-hub.service");
  const newUnit = `${unit}.new`;
  const mutatingCall = /\s(daemon-reload|enable|disable|start|stop|restart)(\s|$)/;

  // 1) 未装 unit：不提示、退出码 0
  const missing = await runCli(["status", "--doctor"], box.env);
  check(
    "E-T10-5：未装 unit 时 doctor 不报漂移（退出码仍 0）",
    missing.code === 0 && !/已装 unit 与当前模板不一致/.test(missing.out) && !/\.new/.test(missing.out),
    `${missing.code} ${missing.out.trim().split("\n").slice(-2).join(" | ")}`,
  );

  // 2) --write-unit 写出与模板一致的 unit：不提示漂移
  const installed = await runCli(["install", "--write-unit", "--host", "127.0.0.1", "--port", "6768"], box.env);
  check("E-T10-5：夹具 install --write-unit 成功", installed.code === 0 && fs.existsSync(unit), installed.all.trim().split("\n").pop());
  const same = await runCli(["status", "--doctor"], box.env);
  check(
    "E-T10-5：unit 与模板一致时 doctor 不报漂移/无 .new（退出码 0）",
    same.code === 0 && !/已装 unit 与当前模板不一致/.test(same.out) && !/发现 .*pi-hub\.service\.new/.test(same.out),
    `${same.code} ${same.out.trim().split("\n").slice(-2).join(" | ")}`,
  );

  // 3) 手改 unit + 再跑 --write-unit 生成 .new：doctor 报两条 WARN，仍退出 0、只读不变更
  const handEdited = "# 我手改的 unit\nExecStart=/bin/false\n";
  fs.writeFileSync(unit, handEdited, { mode: 0o644 });
  const wroteNew = await runCli(["install", "--write-unit"], box.env);
  check("E-T10-5：夹具生成 pi-hub.service.new", wroteNew.code === 0 && fs.existsSync(newUnit), wroteNew.all.trim().split("\n").slice(-3).join(" | "));
  const newContentBefore = read(newUnit);
  const callsBefore = box.calls();
  const drifted = await runCli(["status", "--doctor"], box.env);
  check(
    "E-T10-5：已装 unit 与模板不一致 → WARN 且点名路径（退出码仍 0）",
    drifted.code === 0 && /WARN 已装 unit 与当前模板不一致/.test(drifted.out) && drifted.out.includes(unit),
    `${drifted.code} ${drifted.out.split("\n").filter((l) => l.includes("WARN")).join(" | ")}`,
  );
  check(
    "E-T10-5：发现 <unit>.new → WARN 且点名路径（退出码仍 0）",
    drifted.code === 0 && /WARN 发现 .*pi-hub\.service\.new/.test(drifted.out) && drifted.out.includes(newUnit),
    drifted.out.split("\n").filter((l) => l.includes(".new")).join(" | "),
  );
  check("E-T10-5：doctor 只读（不改 unit / .new 内容）", read(unit) === handEdited && read(newUnit) === newContentBefore);
  const doctorCalls = box.calls().slice(callsBefore.length).split("\n").filter(Boolean);
  check(
    "E-T10-5：doctor 不调变更类 systemctl/loginctl",
    doctorCalls.every((line) => !mutatingCall.test(line) && !line.startsWith("loginctl")),
    doctorCalls.join(" | "),
  );
}

for (const box of BOXES) fs.rmSync(box.root, { recursive: true, force: true });
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);