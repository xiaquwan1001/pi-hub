// src/cli/install.mjs —— `pi-hub install`：把「开机自启 + 启动环境」交给 systemd（PLAN 契约 C）。
//
// 口径（PLAN §4.1）：声明式、无状态、崩溃后可安全重放的事归 systemd；读业务状态/要人确认的事归 CLI。
// 所以这里只做「校验 → 渲染计划 → 幂等写盘 → 按固定序列 systemctl → 提示 linger」，
// 全部可以重放，且 `--dry-run` 一个字节都不写、一条 systemctl 都不调。
// 退出码：0 成功；1 systemctl/写盘失败；2 参数/环境非法（非 systemd、node 太旧、entry 不可读）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

import { BOOT_CONFIG_FILE } from "../boot.mjs";
import { readToken } from "../config.mjs";
import { restartHub, systemdState, unitNameOf } from "../cli-control.mjs";
import { MAX_MAX_LIVE, MIN_MAX_LIVE, normalizeMaxLive, saveSettings } from "../settings.mjs";
import { base32Decode, base32Encode, otpauthUri, verifyTotp } from "../totp.mjs";
import {
  applySystemctl,
  bootTimerNameOf,
  hubEnvPath,
  installSteps,
  lingerState,
  planInstall,
  readHubEnvValue,
  removeHubEnvKey,
  serviceNameOf,
  systemctlUsable,
  unitDir,
  writePlan,
} from "../systemd-install.mjs";

/** 引擎要求（package.json engines）；unit 里写的 node 必须真的能跑这份代码。 */
const MIN_NODE = [22, 19, 0];

export function nodeVersionOk(version = process.versions.node) {
  const parts = String(version).split(".").map((n) => Number(n));
  for (let i = 0; i < MIN_NODE.length; i += 1) {
    const got = parts[i] ?? 0;
    if (got !== MIN_NODE[i]) return got > MIN_NODE[i];
  }
  return true;
}

function readFileOr(pathname) {
  try {
    return fs.readFileSync(pathname, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return "";
    throw err;
  }
}

const exists = (pathname) => {
  try {
    fs.accessSync(pathname, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
};

function invalid(message) {
  console.error(`pi-hub install: ${message}`);
  process.exit(2);
}

/**
 * `--unit <name>`（隐藏 flag，只在 `-h` 里占一行）：给冒烟脚本用，把单元换成临时名字，
 * 不与用户真实的 `pi-hub` 单元撞名。默认取 `PI_HUB_UNIT_NAME` / `pi-hub`。
 * 单元名只允许 systemd 基本名字符：带 `/` 就能写到任意路径，带空格会变成两个 systemctl 参数。
 */
function unitNameFrom(ctx) {
  const raw = ctx.flag("--unit", null);
  if (raw === null) {
    // `--unit` 出现却不带值（末尾，或后面是另一个 flag）不是「用默认值」，是用法错误。
    if (ctx.has("--unit")) invalid("--unit 需要一个 systemd 单元名（没给值）");
    return unitNameOf(process.env);
  }
  const name = String(raw).trim().replace(/\.(service|timer)$/, "");
  if (!/^[A-Za-z0-9_.-]+$/.test(name) || name.startsWith("-")) invalid(`--unit 需要合法的 systemd 单元名（收到 ${raw}）`);
  return name;
}

export async function run(ctx) {
  const dryRun = ctx.has("--dry-run") || ctx.has("--print");
  const force = ctx.has("--force");
  const restart = ctx.has("--restart");
  // 隐藏 flag：只给测试/非标准部署把单元目录挪走用（默认按 XDG）。
  const systemdDir = ctx.flag("--systemd-dir", null);
  if (systemdDir !== null) process.env.PI_HUB_SYSTEMD_DIR = path.resolve(systemdDir);
  // 单元名必须在任何 systemctl/写盘之前定下：cli-control 的 systemdState/restartHub 也从 env 读它。
  const unitName = unitNameFrom(ctx);
  process.env.PI_HUB_UNIT_NAME = unitName;
  const serviceName = serviceNameOf(unitName);
  const bootTimerName = bootTimerNameOf(unitName);

  // ---------- 1. 前置校验（环境不合法就诚实说，不静默降级成 detach） ----------
  if (process.platform !== "linux") {
    invalid(
      `只在 Linux + systemd 上装用户单元（当前 ${process.platform}）。\n` +
        "  macOS/Windows 请用登录项 / launchd 自己包装 `pi-hub start`；hub 本身仍可直接 `pi-hub start` 后台跑。",
    );
  }
  if (!nodeVersionOk()) {
    invalid(`node 太旧：${process.versions.node}（需要 >= ${MIN_NODE.join(".")}）；unit 会写当前 node 的绝对路径 ${process.execPath}`);
  }
  try {
    fs.accessSync(ctx.SELF_ENTRY, fs.constants.R_OK);
  } catch {
    invalid(`入口不可读：${ctx.SELF_ENTRY}（unit 的 ExecStart 要用它）`);
  }

  // ---------- 2. 参数 ----------
  const host = ctx.flag("--host", null);
  if (host !== null && !String(host).trim()) invalid("--host 不能为空");
  const portRaw = ctx.flag("--port", null);
  let port = null;
  if (portRaw !== null) {
    port = Number(portRaw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) invalid(`--port 需要 1..65535 的整数（收到 ${portRaw}）`);
  }
  const maxLiveRaw = ctx.flag("--max-live", null);
  let maxLive = null;
  const maxLiveReset = typeof maxLiveRaw === "string" && maxLiveRaw.trim() === "reset";
  if (maxLiveRaw !== null && !maxLiveReset) {
    maxLive = normalizeMaxLive(maxLiveRaw);
    if (maxLive === null) invalid(`--max-live 需要 ${MIN_MAX_LIVE}–${MAX_MAX_LIVE} 的整数或 reset（收到 ${maxLiveRaw}）`);
  }

  const configDir = ctx.CONFIG_DIR;
  const envFile = hubEnvPath(configDir);
  let currentHubEnv = readFileOr(envFile);

  // ---------- 3. TOTP（生成并写 hub.env / 用现有 secret 校验一次） ----------
  const totpRequested = ctx.has("--totp");
  const verifyCode = ctx.flag("--verify", null);
  const existingSecret = readHubEnvValue(currentHubEnv, "PI_HUB_TOTP_SECRET");
  let totpSecret = null;
  let totpNote = null;
  if (totpRequested && verifyCode !== null) {
    const rawSecret = existingSecret ?? (process.env.PI_HUB_TOTP_SECRET ?? "").trim();
    if (!rawSecret) {
      console.error(`pi-hub install: ${envFile} 里没有 PI_HUB_TOTP_SECRET（先 pi-hub install --totp 生成）`);
      return 1;
    }
    let secret;
    try {
      secret = base32Decode(rawSecret);
    } catch (err) {
      console.error(`pi-hub install: PI_HUB_TOTP_SECRET 不是合法 base32：${err.message}`);
      return 1;
    }
    const ok = verifyTotp(secret, verifyCode);
    console.log(ok ? "TOTP ok" : "TOTP bad");
    return ok ? 0 : 1;
  }
  if (totpRequested) {
    if (existingSecret && !force) {
      totpNote = "已有 TOTP secret（--force 重新生成会轮换：旧验证器里的条目立刻失效）";
    } else {
      // 20 字节随机 = RFC 4226 §4 推荐的 HMAC-SHA1 密钥长度；base32 编码后 32 个字符。
      totpSecret = base32Encode(randomBytes(20));
    }
  }

  // reset 要同时清 settings.json 的 maxLive 与 hub.env 的 PI_HUB_MAX_LIVE（幂等；别的行与注释都保留）。
  const hadMaxLiveEnv = readHubEnvValue(currentHubEnv, "PI_HUB_MAX_LIVE") !== null;
  if (maxLiveReset) currentHubEnv = removeHubEnvKey(currentHubEnv, "PI_HUB_MAX_LIVE");

  const bootFileExists = exists(path.join(configDir, BOOT_CONFIG_FILE));
  // --boot 显式要就装；没给也要在 boot-sessions.json 已存在时装（否则白名单永远没人读）。
  const wantBoot = ctx.has("--boot") || bootFileExists;
  const dir = unitDir(process.env);
  const account = process.env.USER || os.userInfo().username || "pi-hub";

  const plan = planInstall({
    env: process.env,
    node: process.execPath,
    entry: ctx.SELF_ENTRY,
    home: process.env.HOME || os.homedir(),
    bootFileExists,
    opts: { configDir, host, port, maxLive, totpSecret, boot: wantBoot, currentHubEnv, unitName },
  });

  // ---------- 4. dry-run：打印全部内容 + 将要执行的步骤，零落盘、零 systemctl ----------
  if (dryRun) {
    console.log(`# pi-hub install --dry-run（node ${process.versions.node}，${process.execPath}）`);
    console.log(`# 入口 ${ctx.SELF_ENTRY}`);
    console.log(`# 单元目录 ${dir}`);
    for (const file of plan.files) {
      console.log(`\n──── ${file.path}（0${file.mode.toString(8)}）────`);
      process.stdout.write(file.content);
    }
    if (ctx.has("--boot") && !bootFileExists) {
      console.log(`\n# 注意：--boot 给了但 ${path.join(configDir, BOOT_CONFIG_FILE)} 不存在 —— 开机拉起没有白名单，不装 timer`);
    }
    if (maxLiveReset) {
      console.log(`\n# --max-live reset：会删掉 ${path.join(configDir, "settings.json")} 的 maxLive 与 hub.env 的 PI_HUB_MAX_LIVE（回到默认）`);
    }
    if (totpNote) console.log(`\n# TOTP：${totpNote}`);
    if (totpSecret) printTotpSecret(totpSecret, account, envFile, { dryRun: true });
    console.log("\n将执行：");
    for (const step of installSteps({ dir, unitName, bootInstalled: plan.bootInstalled, restart })) console.log(`  · ${step}`);
    console.log("\n（--dry-run：以上都没执行；去掉 --dry-run 即安装）");
    return 0;
  }

  // ---------- 5. 真装：先确认 systemd 用户态可用 ----------
  const usable = await systemctlUsable({ env: process.env });
  if (!usable.usable) {
    console.error(`pi-hub install: systemd 用户态不可用：${usable.reason}`);
    console.error("  这一支只装 systemd 用户单元，不会偷偷改成后台 detach（那是 `pi-hub start` 的行为）。");
    console.error("  没有 systemd 的机器请自己守护：`pi-hub start` 手动起，或用你系统自己的方式包一层。");
    return 2;
  }

  const before = await systemdState({ env: process.env });
  if (maxLiveReset) {
    try {
      saveSettings({ maxLive: null }, configDir);
      console.log(`--max-live reset：已删掉 ${path.join(configDir, "settings.json")} 里的 maxLive（回到 hub.env/默认）`);
      console.log(
        hadMaxLiveEnv
          ? "--max-live reset：hub.env 的 PI_HUB_MAX_LIVE 已删除（回到默认）"
          : "--max-live reset：hub.env 里本来就没有 PI_HUB_MAX_LIVE（无需改动）",
      );
    } catch (err) {
      console.error(`pi-hub install: 重置 maxLive 失败：${err.message}`);
      return 2;
    }
  }

  let written;
  try {
    written = writePlan(plan);
  } catch (err) {
    console.error(`pi-hub install: 写文件失败：${err.message}`);
    return 1;
  }
  for (const file of written) console.log(`${file.status === "SKIP(unchanged)" ? "SKIP" : file.status} ${file.path}（0${file.mode.toString(8)}）`);
  if (totpNote) console.log(`TOTP：${totpNote}`);
  if (totpSecret) printTotpSecret(totpSecret, account, envFile);

  const actions = [{ args: ["daemon-reload"] }];
  // 已在跑就只设开机自启（不动进程）；--restart 才是显式「装完顺手重启」。
  if (!restart && before.usable && before.active === "active") actions.push({ args: ["enable", serviceName] });
  else actions.push({ args: ["enable", "--now", serviceName] });
  if (plan.bootInstalled) actions.push({ args: ["enable", "--now", bootTimerName] });

  const applied = await applySystemctl({ actions });
  for (const result of applied.results) console.log(`${result.ok ? "OK  " : "FAIL"} ${result.label}${result.detail ? `：${result.detail}` : ""}`);
  if (!applied.ok) {
    console.error("pi-hub install: systemctl 失败（文件已写好：修好上面的错误后重跑本条命令即可，安装是幂等的）");
    return 1;
  }

  if (restart) {
    const res = await restartHub({ entry: ctx.SELF_ENTRY, port: ctx.PORT, host: ctx.HOST, configDir, token: readToken() });
    for (const step of res.steps) console.log(`${step.ok ? "OK  " : "FAIL"} restart ${step.name}（${step.ms}ms）${step.detail ? `：${step.detail}` : ""}`);
    if (!res.ok) {
      console.error(`pi-hub install: 服务已装好，但重启没成功（看 journalctl --user -u ${unitName} -n 30）`);
      return 1;
    }
  }

  const linger = await lingerState({ env: process.env });
  if (linger.known && linger.enabled) {
    // 已开 linger：什么都不用做（开机不依赖登录会话）。
  } else {
    const why = linger.known ? "关机会话会连带停服务" : `读不到 linger：${linger.reason}`;
    console.log(`开机自启还差一步（要 root，这条不替你做；${why}）：sudo loginctl enable-linger ${linger.user}`);
  }

  const summary = plan.bootInstalled ? `${serviceName} (+ ${bootTimerName})` : serviceName;
  console.log(`已安装：${summary}；下一句：${restart ? "pi-hub status" : "pi-hub start"}`);
  await ctx.noticeUpdate();
  return 0;
}

/** secret 只在生成时打印一次；已有 secret 时（--totp 重跑）绝不重复打印（PLAN 契约 C）。 */
function printTotpSecret(secret, account, envFile, { dryRun = false } = {}) {
  console.log(`TOTP secret（20 字节随机；只打印这一次）：${secret}`);
  console.log(`  验证器 URI：${otpauthUri({ issuer: "pi-hub", account, secret })}`);
  if (dryRun) console.log(`  --dry-run：未写入 ${envFile}（真装时才写 0600）`);
  else console.log(`  已写 ${envFile}（0600）；生效：systemctl --user restart pi-hub`);
  console.log("  装好后用 pi-hub install --totp --verify <6位码> 验一次");
}
