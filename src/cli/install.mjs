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

import { readToken } from "../config.mjs";
import { pidAlive, readPidFile, restartHub, run as runCommand, systemdState, unitNameOf } from "../cli-control.mjs";
import {
  MAX_MAX_LIVE,
  MIN_MAX_LIVE,
  deploymentConfigRows,
  describeConfigSource,
  formatConfigValue,
  normalizeExtraSessionDirs,
  normalizeMaxLive,
  readSettings,
  saveSettings,
} from "../settings.mjs";
import { FROZEN_REASON, frozenEnabled } from "../frozen.mjs";
import { base32Decode, base32Encode, otpauthUri, verifyTotp } from "../totp.mjs";
import { defaultTlsDir, fingerprintOf, initSelfSigned, readTlsConfig } from "../tls.mjs";
import {
  applySystemctl,
  HUB_ENV_NAME,
  hubEnvPath,
  installSteps,
  lingerState,
  manualInstallSteps,
  planInstall,
  readHubEnvValue,
  readTemplate,
  redactHubEnvSecret,
  removeHubEnvKey,
  renderUnit,
  serviceNameOf,
  systemctlUsable,
  unitDir,
  writePlan,
  writeUnitFile,
} from "../systemd-install.mjs";

/**
 * `pi-hub install` 会把这三项从「只活在 unit env」搬进 settings.json（r9）。
 * 它们是「非 systemd 启动就静默丢」的那一批：丢 `extraSessionDirs` 的后果是工作区少数据，不会报错。
 */
export const MIGRATED_ENV_KEYS = Object.freeze([
  ["extraSessionDirs", "PI_HUB_EXTRA_SESSION_DIRS"],
  ["updateCommand", "PI_HUB_UPDATE_CMD"],
  ["allowSelfUpdate", "PI_HUB_ALLOW_SELF_UPDATE"],
]);

// ---------- 前门（blue/green）口径 ----------
/**
 * 端口默认值：前门 + 两色。**必须与另两处读数一致**（test/install.mjs 交叉断言）：
 *   - `scripts/hotupdate/lib.sh` 的 `PI_HUB_{FRONT,BLUE,GREEN}_PORT:-…`（switch/watchdog 读它）
 *   - `src/hub-front.mjs` 的 DEFAULT_PORTS（前门进程自己的兜底）
 * 不一致的后果：unit 把端口写成 6770、脚本按 6771 探活 ⇒ 探活永远失败、切色拨到没人听的端口。
 */
export const FRONT_PORTS = Object.freeze({ front: 6768, blue: 6770, green: 6771 });
export const FRONT_UNIT_BASE = "pi-hub-front";
export const COLOUR_UNIT_PREFIX = "pi-hub@";
export const WATCHDOG_UNIT_BASE = "pi-hub-watchdog";
export const COLOURS = Object.freeze(["blue", "green"]);
export const frontServiceName = () => `${FRONT_UNIT_BASE}.service`;
export const colourUnitName = (colour) => `${COLOUR_UNIT_PREFIX}${colour}`;
export const watchdogServiceName = () => `${WATCHDOG_UNIT_BASE}.service`;
export const watchdogTimerName = () => `${WATCHDOG_UNIT_BASE}.timer`;

/**
 * 前门模式装的四个单元文件名（`uninstall --front` 必须与 install 严格对称）。
 * 单实例 `pi-hub.service` 不在里面：前门模式根本不装它（见 withFrontUnits）。
 */
export function frontUnitFileNames() {
  return [frontServiceName(), `${COLOUR_UNIT_PREFIX}.service`, watchdogServiceName(), watchdogTimerName()];
}

export function portOfColour(colour, ports = FRONT_PORTS) {
  if (colour === "blue") return ports.blue;
  if (colour === "green") return ports.green;
  throw new Error(`portOfColour: 未知颜色 ${colour}`);
}

/** `~/.pi-hub/bluegreen`（`PI_HUB_BG_DIR` 可盖；与 scripts/hotupdate/lib.sh 的 BG_DIR 同一口径）。 */
export function bluegreenDir({ home = process.env.HOME || os.homedir(), env = process.env } = {}) {
  return env.PI_HUB_BG_DIR ? path.resolve(env.PI_HUB_BG_DIR) : path.join(home, ".pi-hub", "bluegreen");
}
export const activeFileOf = (bgDir) => path.join(bgDir, "ACTIVE");
export const colourEnvFileOf = (bgDir, colour) => path.join(bgDir, `${colour}.env`);

/** ACTIVE 文件的当前颜色；没有文件、或内容不是 blue|green，一律 null（前门会拒掉所有新连接）。 */
export function readActiveColour(bgDir) {
  try {
    const colour = String(fs.readFileSync(activeFileOf(bgDir), "utf8")).trim();
    return COLOURS.includes(colour) ? colour : null;
  } catch {
    return null;
  }
}

/** 前门入口与看门狗脚本的绝对路径：由入口（`<root>/bin/pi-hub.mjs`）推出来，不依赖 PATH。 */
export function frontEntryOf(entry) {
  return path.join(path.dirname(path.dirname(entry)), "src", "hub-front.mjs");
}
export function watchdogScriptOf(entry) {
  return path.join(path.dirname(path.dirname(entry)), "scripts", "hotupdate", "watchdog.sh");
}

/**
 * 前门三件套的渲染：`__FRONT__`/`__WATCHDOG__`/`__FRONT_PORT__`/`__BLUE_PORT__`/`__GREEN_PORT__`
 * 先换掉，再把 `__NODE__`/`__ENTRY__`/`__HOME__`/`__CONFIG_DIR__` 交给 renderUnit
 * （它负责「换了以后不许有残留占位符」）。
 */
export function renderFrontUnit(template, { node, entry, home, configDir, ports = FRONT_PORTS }) {
  const pre = String(template)
    .split("__FRONT__")
    .join(frontEntryOf(entry))
    .split("__WATCHDOG__")
    .join(watchdogScriptOf(entry))
    .split("__FRONT_PORT__")
    .join(String(ports.front))
    .split("__BLUE_PORT__")
    .join(String(ports.blue))
    .split("__GREEN_PORT__")
    .join(String(ports.green));
  return renderUnit(pre, { node, entry, home, configDir });
}

/**
 * front 模式的安装计划：单实例 `pi-hub.service` 换成前门 + 两色模板 + 看门狗 + 两色端口 env。
 *   - 单实例 unit **不装**：它和前门抢同一个前门端口，开机时谁先起谁赢（切色直接失败）；
 *   - hub.env 里的 `PI_HUB_PORT` 要摘掉：`pi-hub@<colour>` 先读 `<colour>.env` 再读 hub.env，
 *     **后者胜**，留着它会让 blue/green 都监听同一个端口。
 */
export function withFrontUnits(
  plan,
  { dir, unitName, bgDir, node, entry, home, configDir, ports = FRONT_PORTS, fsImpl = fs },
) {
  const render = (name) => renderFrontUnit(readTemplate(name, { fsImpl }), { node, entry, home, configDir, ports });
  const singleUnitFile = serviceNameOf(unitName);
  const files = plan.files
    .filter((file) => path.basename(file.path) !== singleUnitFile)
    .map((file) =>
      file.label === "hub.env" ? { ...file, content: removeHubEnvKey(file.content, "PI_HUB_PORT") } : file,
    );
  const [frontUnit, colourUnit, watchdogUnit, watchdogTimerUnit] = frontUnitFileNames();
  files.push(
    { label: frontUnit, path: path.join(dir, frontUnit), content: render("pi-hub-front.service.in"), mode: 0o644 },
    { label: colourUnit, path: path.join(dir, colourUnit), content: render("pi-hub@.service.in"), mode: 0o644 },
    { label: watchdogUnit, path: path.join(dir, watchdogUnit), content: render("pi-hub-watchdog.service.in"), mode: 0o644 },
    { label: watchdogTimerUnit, path: path.join(dir, watchdogTimerUnit), content: render("pi-hub-watchdog.timer.in"), mode: 0o644 },
  );
  for (const colour of COLOURS) {
    files.push({
      label: `${colour}.env`,
      path: colourEnvFileOf(bgDir, colour),
      content: `PI_HUB_PORT=${portOfColour(colour, ports)}\n`,
      mode: 0o644,
    });
  }
  return { ...plan, files, front: { bgDir, activeFile: activeFileOf(bgDir), ports } };
}

/**
 * ACTIVE 初始化：**只在文件不存在时**写（幂等——重复 install 不能把正在服务的色换掉）。
 * 首次初始化优先「已经在跑的颜色」，否则 blue（blue 是文档里的默认起始色）。
 */
export function planActiveInit({ bgDir, runningColour = null }) {
  const current = readActiveColour(bgDir);
  if (current) return { write: false, colour: current, path: activeFileOf(bgDir), content: null };
  const colour = COLOURS.includes(runningColour) ? runningColour : "blue";
  return { write: true, colour, path: activeFileOf(bgDir), content: `${colour}\n` };
}

/** 已经在跑的颜色（没有就 null）：只用来给首次的 ACTIVE 选一个诚实的初始值。 */
export async function runningColour({ env = process.env, runImpl = runCommand } = {}) {
  for (const colour of COLOURS) {
    const res = await runImpl("systemctl", ["--user", "is-active", colourUnitName(colour)], { timeout: 4000, env });
    if (String(res?.stdout ?? "").trim() === "active") return colour;
  }
  return null;
}

/** 前门模式判定（`pi-hub status`/`doctor`/`update` 共用）：ACTIVE 文件在 **或** 前门 unit enabled。 */
export async function frontMode({ home, env = process.env, runImpl = runCommand } = {}) {
  const bgDir = bluegreenDir({ home: home ?? (env.HOME || os.homedir()), env });
  const colour = readActiveColour(bgDir);
  let enabled = false;
  if (process.platform === "linux" && env.PI_HUB_NO_SYSTEMD !== "1") {
    const res = await runImpl("systemctl", ["--user", "is-enabled", frontServiceName()], { timeout: 4000, env });
    enabled = Boolean(res?.ok);
  }
  return { bgDir, activeFile: activeFileOf(bgDir), colour, enabled, on: colour !== null || enabled, ports: FRONT_PORTS };
}

/** 一行式描述（status/doctor 用）：`front: 6768 → blue(6770)/green(6771)，ACTIVE=green`。 */
export function frontLine({ colour, ports = FRONT_PORTS }) {
  return `front: ${ports.front} → blue(${ports.blue})/green(${ports.green})，ACTIVE=${colour ?? "<未设置>"}`;
}

/** 切到前门模式的交接命令（install 只打印不执行：前门端口的归属要人确认，交接会断一次）。 */
export function frontHandoverCommands({ unitName = unitNameOf(process.env), colour = "blue", ports = FRONT_PORTS } = {}) {
  return [
    `systemctl --user start ${colourUnitName(colour)}`,
    `pi-hub stop --port ${ports.front}          # 停掉还直连 ${ports.front} 的旧实例（断一次，挑时间）`,
    `systemctl --user start ${frontServiceName()}`,
    `systemctl --user disable ${serviceNameOf(unitName)}   # 否则开机时单实例 unit 又去抢 ${ports.front}`,
  ];
}

/**
 * unit env / hub.env → settings.json 的迁移计划（纯函数：只算不写）。
 * 已在 settings.json 里出现过的键**不覆盖**：settings 是用户可改的那一层，unit/env 里的旧值只是历史遗留。
 * @param {{configDir:string, hubEnv?:string, env?:NodeJS.ProcessEnv}} opts
 * @returns {{patch:object, notes:string[], warnings:string[]}}
 */
export function planSettingsMigration({ configDir, hubEnv = "", env = process.env }) {
  const settings = readSettings(configDir);
  const patch = {};
  const notes = [];
  const warnings = [];
  if (settings.corrupt) {
    warnings.push(`settings.json 读不了（${settings.error}），本次跳过迁移`);
    return { patch, notes, warnings };
  }
  const has = (key) => Object.prototype.hasOwnProperty.call(settings.raw ?? {}, key);
  /** hub.env 的生效行优先，其次才是 install 自己的进程 env（EnvironmentFile 覆盖 Environment=）。 */
  const readValue = (key) => {
    const fromFile = readHubEnvValue(hubEnv, key);
    if (fromFile !== null && fromFile !== "") return fromFile;
    return String(env[key] ?? "").trim();
  };

  const extraRaw = readValue("PI_HUB_EXTRA_SESSION_DIRS");
  if (extraRaw) {
    if (has("extraSessionDirs")) {
      notes.push("extraSessionDirs 在 settings.json 里已有值，不覆盖");
    } else {
      const { dirs, warnings: dirWarnings } = normalizeExtraSessionDirs(extraRaw);
      warnings.push(...dirWarnings);
      if (dirs.length) {
        patch.extraSessionDirs = dirs;
        notes.push(`extraSessionDirs：${dirs.length} 个目录`);
      }
    }
  }

  const updateRaw = readValue("PI_HUB_UPDATE_CMD");
  if (updateRaw) {
    if (has("updateCommand")) notes.push("updateCommand 在 settings.json 里已有值，不覆盖");
    else {
      patch.updateCommand = updateRaw;
      notes.push(`updateCommand：${updateRaw}`);
    }
  }

  const allowRaw = readValue("PI_HUB_ALLOW_SELF_UPDATE");
  if (allowRaw) {
    if (has("allowSelfUpdate")) notes.push("allowSelfUpdate 在 settings.json 里已有值，不覆盖");
    else {
      patch.allowSelfUpdate = allowRaw === "1";
      notes.push(`allowSelfUpdate：${allowRaw === "1"}`);
    }
  }
  return { patch, notes, warnings };
}

/** 打印/落地迁移：真装时写 settings.json，`--dry-run` 只说会写什么（不落盘）。 */
function applySettingsMigration(migration, { configDir, dryRun }) {
  for (const warning of migration.warnings) console.log(`WARN 配置迁移：${warning}`);
  for (const note of migration.notes) console.log(`配置迁移：${note}`);
  const keys = Object.keys(migration.patch);
  if (!keys.length) return;
  const target = path.join(configDir, "settings.json");
  if (dryRun) {
    console.log(`已从 unit env 迁移到 settings（--dry-run：未写入 ${target}）：${keys.join(", ")}`);
    return;
  }
  try {
    saveSettings(migration.patch, configDir);
    console.log(`已从 unit env 迁移到 settings：${keys.join(", ")} → ${target}（非 systemd 启动也生效，无需重启）`);
  } catch (err) {
    console.log(`WARN 配置迁移没写进去（下次 install 会重试）：${err.message}`);
  }
}

/** 把三项部署配置的生效值与来源打出来（`from settings` / `from env` / 默认）。 */
function printDeploymentConfig({ env, configDir }) {
  for (const row of deploymentConfigRows({ env, configDir })) {
    console.log(`配置  ${row.key}=${formatConfigValue(row)}（${describeConfigSource(row.source)}）`);
  }
}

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

/** `--front-port`/`--blue-port`/`--green-port`：缺省用 FRONT_PORTS；三个值必须互不相同。 */
function portFlag(ctx, name, fallback) {
  const raw = ctx.flag(name, null);
  if (raw === null) {
    if (ctx.has(name)) invalid(`${name} 需要一个端口号（1..65535，没给值）`);
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) invalid(`${name} 需要 1..65535 的整数（收到 ${raw}）`);
  return value;
}

/** `--auto-update-*`：解析成 settings.autoUpdate 的局部 patch（未给的键不动）。 */
function autoUpdatePatchFrom(ctx) {
  const patch = {};
  const onOff = (name) => {
    if (!ctx.has(name)) return null;
    const raw = ctx.flag(name, null);
    if (raw === null) invalid(`${name} 需要 on|off`);
    const v = String(raw).trim().toLowerCase();
    if (["on", "true", "1", "yes"].includes(v)) return true;
    if (["off", "false", "0", "no"].includes(v)) return false;
    invalid(`${name} 只接受 on|off（收到 ${raw}）`);
  };
  const boot = onOff("--auto-update-boot");
  if (boot !== null) patch.boot = boot;
  const idle = onOff("--auto-update-idle");
  if (idle !== null) patch.idle = idle;
  if (ctx.has("--auto-update-at")) {
    const raw = ctx.flag("--auto-update-at", null);
    if (raw === null || !/^([01]\d|2[0-3]):([0-5]\d)$/.test(String(raw).trim())) invalid(`--auto-update-at 需要 HH:MM（00:00–23:59，收到 ${raw ?? "空"}）`);
    patch.at = String(raw).trim();
  }
  if (ctx.has("--auto-update-idle-minutes")) {
    const raw = ctx.flag("--auto-update-idle-minutes", null);
    const n = Number(raw);
    if (raw === null || !Number.isInteger(n) || n < 0 || n > 1440) invalid(`--auto-update-idle-minutes 需要 0–1440 的整数（收到 ${raw ?? "空"}）`);
    patch.idleMinutes = n;
  }
  return patch;
}

function frontPortsFrom(ctx) {
  const ports = {
    front: portFlag(ctx, "--front-port", FRONT_PORTS.front),
    blue: portFlag(ctx, "--blue-port", FRONT_PORTS.blue),
    green: portFlag(ctx, "--green-port", FRONT_PORTS.green),
  };
  if (new Set(Object.values(ports)).size !== 3) {
    invalid(`--front-port/--blue-port/--green-port 必须互不相同（收到 ${ports.front}/${ports.blue}/${ports.green}）`);
  }
  return ports;
}

export async function run(ctx) {
  const dryRun = ctx.has("--dry-run") || ctx.has("--print");
  const force = ctx.has("--force");
  const restart = ctx.has("--restart");
  // T10/M2：`--write-unit` 把单个 unit 写进单元目录（仍零 systemctl）；覆盖语义不走 `--force`。
  const writeUnit = ctx.has("--write-unit");
  // E-T10-3：`--dry-run` 默认遮 PI_HUB_TOTP_SECRET；只有显式 `--show-secret` 才打印明文。
  const showSecret = ctx.has("--show-secret");
  if (writeUnit && force) {
    invalid(
      "--write-unit 不能与 --force 同用：--force 只用于 --totp/--tls-init 轮换；已存在的 unit 内容不同时只写 <unit>.new，不覆盖",
    );
  }
  // `--front`：blue/green 热更新业务路径（T5 冻结）；只有显式 PI_HUB_ENABLE_FROZEN_HOTUPDATE=1 才恢复旧行为。
  const front = ctx.has("--front");
  if (front && !frozenEnabled("hotupdate")) invalid(`${FROZEN_REASON.hotupdate}；手工部署见 docs/DEPLOYMENT.md`);
  // `--front` 之外：systemd 用户单元安装/卸载默认冻结（只写 hub.env + 打印手工 unit 模板）。
  const legacySystemd = frozenEnabled("systemdInstall") || front;
  // 隐藏 flag：只给测试/非标准部署把单元目录挪走用（默认按 XDG）。
  const systemdDir = ctx.flag("--systemd-dir", null);
  if (systemdDir !== null) process.env.PI_HUB_SYSTEMD_DIR = path.resolve(systemdDir);
  // 单元名必须在任何 systemctl/写盘之前定下：cli-control 的 systemdState/restartHub 也从 env 读它。
  const unitName = unitNameFrom(ctx);
  process.env.PI_HUB_UNIT_NAME = unitName;
  const serviceName = serviceNameOf(unitName);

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
  const autoUpdatePatch = autoUpdatePatchFrom(ctx);
  const hasAutoUpdatePatch = Object.keys(autoUpdatePatch).length > 0;

  // front 模式的端口三件套（不传 = FRONT_PORTS 默认值）。
  const frontPorts = front ? frontPortsFrom(ctx) : null;
  if (!front) {
    for (const name of ["--front-port", "--blue-port", "--green-port"]) {
      if (ctx.has(name)) invalid(`${name} 只在 --front 下生效（前门模式才需要区分 blue/green 端口）`);
    }
  }
  if (front && portRaw !== null) {
    // hub.env 的 PI_HUB_PORT 会被 pi-hub@ 单元当 fallback 读（它比 <colour>.env 后读、取胜），
    // 所以前门模式下端口只能走 --front-port/--blue-port/--green-port，不给 --port 留歧义。
    invalid("--port 不能和 --front 同用；前门模式的端口用 --front-port/--blue-port/--green-port");
  }
  if (front && restart) {
    invalid("--restart 不能和 --front 同用；前门模式没有单实例可重启，升级/切色用 scripts/hotupdate/switch.sh");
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

  // ---------- 3b. TLS（自签证书 / 自己的证书 / 关掉） ----------
  // 与 --totp 同一套口径：生成物写进 0600 目录，路径写进 hub.env，全部可重放。
  const tlsInit = ctx.has("--tls-init");
  const tlsOff = ctx.has("--tls-off");
  const certFlag = ctx.flag("--tls-cert", null);
  const keyFlag = ctx.flag("--tls-key", null);
  let tlsCert = null;
  let tlsKey = null;
  let tlsNote = null;
  if (tlsInit && (certFlag || keyFlag)) invalid("--tls-init 与 --tls-cert/--tls-key 只能选一种");
  if (tlsOff && (tlsInit || certFlag || keyFlag)) invalid("--tls-off 不与 --tls-init/--tls-cert/--tls-key 同用");
  if (tlsOff) {
    currentHubEnv = removeHubEnvKey(currentHubEnv, "PI_HUB_TLS_CERT");
    currentHubEnv = removeHubEnvKey(currentHubEnv, "PI_HUB_TLS_KEY");
    tlsNote = "已从 hub.env 移除 TLS 配置（重启后回到明文 HTTP）";
  } else if (tlsInit) {
    try {
      const out = initSelfSigned({ dir: defaultTlsDir(configDir), force });
      tlsCert = out.certPath;
      tlsKey = out.keyPath;
      tlsNote = out.reused
        ? `已有自签证书（指纹 ${out.fingerprint256}；--force 重生成会换指纹，已配对设备需要重新配对）`
        : `已生成自签证书 → ${out.certPath}（指纹 ${out.fingerprint256}）`;
    } catch (err) {
      if (err.code === "OPENSSL_MISSING") {
        console.error(`pi-hub install: ${err.message}`);
        return 78;
      }
      throw err;
    }
  } else if (certFlag || keyFlag) {
    if (!certFlag || !keyFlag) invalid("--tls-cert 与 --tls-key 必须同时给（只给半张会静默退回明文）");
    const abs = { cert: path.resolve(certFlag), key: path.resolve(keyFlag) };
    let fingerprint;
    try {
      const parsed = readTlsConfig({ PI_HUB_TLS_CERT: abs.cert, PI_HUB_TLS_KEY: abs.key });
      fingerprint = parsed.fingerprint256;
    } catch (err) {
      console.error(`pi-hub install: 读不了这对证书/私钥：${err.message}`);
      return 2;
    }
    tlsCert = abs.cert;
    tlsKey = abs.key;
    tlsNote = `使用自有证书（指纹 ${fingerprint}）`;
  }

  // r9：安装时把「只活在 unit env」的几项落进 settings.json（已有值不覆盖；--dry-run 只打印）。
  const migration = planSettingsMigration({ configDir, hubEnv: currentHubEnv, env: process.env });

  const dir = unitDir(process.env);
  const account = process.env.USER || os.userInfo().username || "pi-hub";
  const home = process.env.HOME || os.homedir();
  const bgDir = bluegreenDir({ home });

  const basePlan = planInstall({
    env: process.env,
    node: process.execPath,
    entry: ctx.SELF_ENTRY,
    home,
    opts: { configDir, host, port, maxLive, totpSecret, currentHubEnv, unitName, tlsCert, tlsKey },
  });
  // --front：单实例 unit → 前门 + 两色模板 + 看门狗 + 两色端口 env；不传时 plan 一字不动（F5）。
  const plan = front
    ? withFrontUnits(basePlan, {
        dir,
        unitName,
        bgDir,
        node: process.execPath,
        entry: ctx.SELF_ENTRY,
        home,
        configDir,
        ports: frontPorts,
      })
    : basePlan;
  // ACTIVE 只在**缺文件**时初始化；有没有已经在跑的颜色决定首次写哪个（dry-run 不碰 systemctl）。
  const activeInit = front ? planActiveInit({ bgDir, runningColour: dryRun ? null : await runningColour({ env: process.env }) }) : null;

  // ---------- 4. dry-run：打印全部内容 + 将要执行的步骤，零落盘、零 systemctl ----------
  if (dryRun) {
    console.log(`# pi-hub install --dry-run（node ${process.versions.node}，${process.execPath}）`);
    console.log(`# 入口 ${ctx.SELF_ENTRY}`);
    console.log(`# 单元目录 ${dir}`);
    for (const file of plan.files) {
      console.log(`\n──── ${file.path}（0${file.mode.toString(8)}）────`);
      let body = file.content;
      let maskedHere = false;
      if (!showSecret && file.label === HUB_ENV_NAME) {
        const masked = redactHubEnvSecret(body);
        if (masked.redacted) {
          body = masked.content;
          maskedHere = true;
        }
      }
      process.stdout.write(body);
      if (maskedHere) console.log("# 已遮住 PI_HUB_TOTP_SECRET 的值（加 --show-secret 查看明文）");
    }
    if (front) {
      console.log(`\n──── ${activeInit.path}（0644）────`);
      if (activeInit.write) {
        process.stdout.write(`${activeInit.content}`);
        console.log(`# （ACTIVE 不存在 ⇒ 初始化成 ${activeInit.colour}；已有某色在跑就写它）`);
      } else {
        console.log(`# 已存在 ACTIVE=${activeInit.colour}：不覆盖（重复 install 不能把正在服务的色换掉）`);
      }
    }
    if (maxLiveReset) {
      console.log(`\n# --max-live reset：会删掉 ${path.join(configDir, "settings.json")} 的 maxLive 与 hub.env 的 PI_HUB_MAX_LIVE（回到默认）`);
    }
    if (hasAutoUpdatePatch) {
      console.log(`\n# autoUpdate：会合并写进 ${path.join(configDir, "settings.json")}：${JSON.stringify(autoUpdatePatch)}`);
    }
    if (totpNote) console.log(`\n# TOTP：${totpNote}`);
    if (tlsNote) console.log(`\n# TLS：${tlsNote}`);
    if (totpSecret) printTotpSecret(totpSecret, account, envFile, { dryRun: true });
    applySettingsMigration(migration, { configDir, dryRun: true });
    printDeploymentConfig({ env: process.env, configDir });
    console.log("\n将执行：");
    const steps = front
      ? frontInstallSteps({ dir, bgDir, ports: frontPorts, colour: activeInit.colour })
      : legacySystemd
        ? installSteps({ dir, unitName, restart })
        : manualInstallSteps({ dir, unitName, writeUnit });
    for (const step of steps) console.log(`  · ${step}`);
    console.log(
      legacySystemd
        ? "\n（--dry-run：以上都没执行；去掉 --dry-run 即安装）"
        : writeUnit
          ? "\n（--dry-run：以上都没执行；真装写 hub.env 与这一个 unit 文件，不调用任何 systemctl）"
          : "\n（--dry-run：以上都没执行；真装只写 hub.env，unit 请加 --write-unit 或按上面的手工步骤安装）",
    );
    return 0;
  }

  // ---------- 5z. T5 冻结：systemd 单元安装/卸载与共享 user 服务操作默认停用 ----------
  // 只写 own config（hub.env，0600）+ settings 迁移 + TOTP/TLS，不写 unit、不调 systemctl/loginctl；
  // 渲染好的 unit 模板直接打印给用户手工安装（docs/DEPLOYMENT.md）。
  if (!legacySystemd) {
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
    applySettingsMigration(migration, { configDir, dryRun: false });
    if (hasAutoUpdatePatch) {
      try {
        saveSettings({ autoUpdate: autoUpdatePatch }, configDir);
        console.log(`已写 settings.autoUpdate：${JSON.stringify(autoUpdatePatch)} → ${path.join(configDir, "settings.json")}`);
      } catch (err) {
        console.error(`pi-hub install: 写 autoUpdate 设置失败：${err.message}`);
        return 2;
      }
    }
    let written;
    try {
      written = writePlan({ ...plan, files: plan.files.filter((file) => file.label === HUB_ENV_NAME) });
    } catch (err) {
      console.error(`pi-hub install: 写文件失败：${err.message}`);
      return 1;
    }
    for (const file of written) console.log(`${file.status === "SKIP(unchanged)" ? "SKIP" : file.status} ${file.path}（0${file.mode.toString(8)}）`);
    // T10/M2：只有显式 --write-unit 才写这单个 unit；仍不调任何 systemctl/loginctl/daemon-reload。
    const unitPlanFile = plan.files.find((file) => file.label === serviceNameOf(unitName)) ?? null;
    if (writeUnit && unitPlanFile) {
      let unitResult;
      try {
        unitResult = writeUnitFile({ path: unitPlanFile.path, content: unitPlanFile.content, mode: unitPlanFile.mode });
      } catch (err) {
        console.error(`pi-hub install: 写 unit 文件失败：${err.message}`);
        return 1;
      }
      printUnitWriteResult(unitResult);
    }
    if (totpNote) console.log(`TOTP：${totpNote}`);
    if (tlsNote) console.log(`TLS：${tlsNote}`);
    if (totpSecret) printTotpSecret(totpSecret, account, envFile);
    if (writeUnit) {
      console.log(
        `systemd 用户单元最小化安装（maintenance-slim-r2 T10/M2）：只写 hub.env 与这一个 unit 文件，没有调用任何 systemctl/loginctl/daemon-reload。`,
      );
      console.log(`unit 只是写进 ${dir}，仍需你手工：systemctl --user daemon-reload && systemctl --user enable --now ${serviceNameOf(unitName)}`);
    } else {
      console.log(`systemd 用户单元安装已冻结（maintenance-slim-r2 T5）：没有写 ${dir} 下的 unit，也没有调用任何 systemctl/loginctl。`);
      console.log("（要自动写这一个 unit 文件：加 --write-unit；仍然零 systemctl，已存在且内容不同只写 <unit>.new）");
    }
    if (restart) console.log("注意：--restart 已跳过（systemd 服务重启冻结）；升级/重启用下面的手工命令。");
    for (const file of plan.files.filter(
      (file) => file.label !== HUB_ENV_NAME && !(writeUnit && file.label === serviceNameOf(unitName)),
    )) {
      console.log(`\n──── 手工写入 ${file.path}（0${file.mode.toString(8)}）────`);
      process.stdout.write(file.content);
    }
    console.log("\n手工命令（docs/DEPLOYMENT.md）：");
    for (const step of manualInstallSteps({ dir, unitName, writeUnit })) console.log(`  · ${step}`);
    printDeploymentConfig({ env: process.env, configDir });
    await ctx.noticeUpdate();
    return 0;
  }

  // ---------- 5. 真装（旧路径，PI_HUB_ENABLE_FROZEN_SYSTEMD_INSTALL=1）：先确认 systemd 用户态可用 ----------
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

  applySettingsMigration(migration, { configDir, dryRun: false });
  if (hasAutoUpdatePatch) {
    try {
      saveSettings({ autoUpdate: autoUpdatePatch }, configDir);
      console.log(`已写 settings.autoUpdate：${JSON.stringify(autoUpdatePatch)} → ${path.join(configDir, "settings.json")}`);
    } catch (err) {
      console.error(`pi-hub install: 写 autoUpdate 设置失败：${err.message}`);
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
  if (tlsNote) console.log(`TLS：${tlsNote}`);
  if (totpSecret) printTotpSecret(totpSecret, account, envFile);

  // ACTIVE 幂等初始化：已存在就一个字不碰（把正在服务的色换掉 = 新连接直接掉到冷端口）。
  if (activeInit) {
    if (activeInit.write) {
      try {
        fs.mkdirSync(bgDir, { recursive: true });
        fs.writeFileSync(activeInit.path, activeInit.content, { mode: 0o644 });
        console.log(`WROTE ${activeInit.path}（0o644）：ACTIVE=${activeInit.colour}`);
      } catch (err) {
        console.error(`pi-hub install: 写 ACTIVE 失败：${err.message}`);
        return 1;
      }
    } else {
      console.log(`SKIP ${activeInit.path}（已存在 ACTIVE=${activeInit.colour}，不覆盖）`);
    }
  }

  const frontModeNow = front ? await frontInstallMode({ configDir, ports: frontPorts, singleActive: before.usable && before.active === "active" }) : null;
  const actions = [{ args: ["daemon-reload"] }];
  if (front) {
    // 前门模式：只 enable（开机自启），**不在 install 里切 6768** 的钥匙——
    // 唯一例外是「6768 空着」的全新机器：这时不 start 就什么都没有，反而让人以为装好了。
    if (frontModeNow === "fresh") actions.push({ args: ["start", colourUnitName(activeInit.colour)] });
    actions.push(frontModeNow === "fresh" ? { args: ["enable", "--now", frontServiceName()] } : { args: ["enable", frontServiceName()] });
    actions.push(
      frontModeNow === "fresh" ? { args: ["enable", "--now", watchdogTimerName()] } : { args: ["enable", watchdogTimerName()] },
    );
  } else if (!restart && before.usable && before.active === "active") {
    // 已在跑就只设开机自启（不动进程）；--restart 才是显式「装完顺手重启」。
    actions.push({ args: ["enable", serviceName] });
  } else {
    actions.push({ args: ["enable", "--now", serviceName] });
  }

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

  printDeploymentConfig({ env: process.env, configDir });
  if (front) {
    console.log(`已安装：${frontServiceName()} + ${COLOUR_UNIT_PREFIX}.service（blue/green）+ ${watchdogServiceName()} + ${watchdogTimerName()} + ${bgDir}/{blue,green}.env`);
    console.log(frontLine({ colour: activeInit.colour, ports: frontPorts }));
    if (frontModeNow === "fresh") {
      console.log(`6768 已交给前门：新连接全部进 ${activeInit.colour}（${portOfColour(activeInit.colour, frontPorts)}）；升级用 scripts/hotupdate/switch.sh`);
    } else {
      console.log(
        frontModeNow === "running"
          ? "前门已在跑：只设了开机自启（没重启、没动 6768）；升/切色用 scripts/hotupdate/switch.sh"
          : `6768 现在还被别的实例占着：install 没替你抢端口（改前先看 systemctl --user show ${serviceName} -p MainPID 与 ss -ltnp 'sport = :${frontPorts.front}'）。交接：`,
      );
      for (const line of frontHandoverCommands({ unitName, colour: activeInit.colour, ports: frontPorts })) console.log(`  ${line}`);
      console.log(`  之后：scripts/hotupdate/switch.sh --status（升级：switch.sh --dry-run 先看，再 switch.sh）`);
    }
    await ctx.noticeUpdate();
    return 0;
  }

  console.log(`已安装：${serviceName}；下一句：${restart ? "pi-hub status" : "pi-hub start"}`);
  await ctx.noticeUpdate();
  return 0;
}

/**
 * 前门模式的现场分类（只决定 install 到底 `enable` 还是 `enable --now`）：
 *   running  —— 前门单元已经在跑（什么都不用动）
 *   handover —— 前门没在跑但前门端口有人占着（老的单实例/手工实例；抢端口只会 EADDRINUSE）
 *   fresh    —— 前门端口空着（全新机器/已经停干净）
 */
async function frontInstallMode({ configDir, ports, singleActive = false }) {
  const frontUnit = await systemdState({ env: process.env, unit: frontServiceName() });
  if (frontUnit.active === "active") return "running";
  if (singleActive) return "handover";
  const pid = readPidFile(configDir, ports.front);
  if (pid && pidAlive(pid.pid)) return "handover";
  return "fresh";
}

/** dry-run 用的前门步骤列表（真装的顺序与它一致；fresh/handover 的分支在真装时按现场定）。 */
export function frontInstallSteps({ dir, bgDir, ports = FRONT_PORTS, colour = "blue" }) {
  return [
    `写入 ${path.join(dir, frontServiceName())} / ${path.join(dir, `${COLOUR_UNIT_PREFIX}.service`)} / ${path.join(dir, watchdogServiceName())} / ${path.join(dir, watchdogTimerName())}（各 0644）`,
    `写入 ${colourEnvFileOf(bgDir, "blue")}（PI_HUB_PORT=${ports.blue}）与 ${colourEnvFileOf(bgDir, "green")}（PI_HUB_PORT=${ports.green}）；${activeFileOf(bgDir)} 不存在才初始化（= ${colour}）`,
    "systemctl --user daemon-reload",
    `6768 空着：systemctl --user start ${colourUnitName(colour)} && systemctl --user enable --now ${frontServiceName()}`,
    `6768 已被占着/前门已在跑：只 systemctl --user enable ${frontServiceName()}（切流量见安装后打印的交接命令）`,
    `systemctl --user enable --now ${watchdogTimerName()}（前门没接管前只 enable：看门狗会报「6768 被手工进程占着」）`,
    "loginctl show-user $USER -p Linger（no 时提示 sudo loginctl enable-linger $USER）",
  ];
}

/** `--write-unit` 的落盘结果：同内容不多写、不同内容不覆盖（写 .new + diff）。 */
function printUnitWriteResult(result) {
  const modeText = `0${result.mode.toString(8)}`;
  if (result.status === "WROTE") {
    console.log(`WROTE ${result.path}（${modeText}）`);
    return;
  }
  if (result.status === "CHMOD") {
    console.log(`CHMOD ${result.path}（${modeText}）`);
    return;
  }
  if (result.status === "SKIP(unchanged)") {
    console.log(`SKIP ${result.path}（已是同内容，未重写）`);
    return;
  }
  console.log(
    result.status === "WROTE_NEW"
      ? `WROTE ${result.newPath}（${modeText}）`
      : `SKIP ${result.newPath}（已是同内容草稿，未重写）`,
  );
  console.log(`保留既有 ${result.path}（内容不同，不覆盖；合并后自行替换，或删除旧 unit 后重跑 pi-hub install --write-unit）`);
  if (result.diff) process.stdout.write(result.diff);
}

/** secret 只在生成时打印一次；已有 secret 时（--totp 重跑）绝不重复打印（PLAN 契约 C）。 */
function printTotpSecret(secret, account, envFile, { dryRun = false } = {}) {
  console.log(`TOTP secret（20 字节随机；只打印这一次）：${secret}`);
  console.log(`  验证器 URI：${otpauthUri({ issuer: "pi-hub", account, secret })}`);
  if (dryRun) console.log(`  --dry-run：未写入 ${envFile}（真装时才写 0600）`);
  else console.log(`  已写 ${envFile}（0600）；生效：systemctl --user restart pi-hub`);
  console.log("  装好后用 pi-hub install --totp --verify <6位码> 验一次");
}
