// src/cli/uninstall.mjs —— `pi-hub uninstall`：关掉开机服务、删单元（PLAN 契约 C）。
//
// 边界（PLAN §4.2）：只动 systemd 层与（--purge 时）hub.env / update-cache.json。
// 凭据与用户数据 —— token、devices.json、settings.json、boot-sessions.json —— **一律保留**，
// 并在报告里点名，避免「关服务把配对全清了」这种惊吓。
//
// 前门（blue/green）那套由显式 `--front` 卸（r10 后续）：删 `install --front` 写的四个 unit 与
// `~/.pi-hub/bluegreen/`。**不传 `--front` 一字不删** —— 猜「用户装的是哪套」会在别人机器上删错东西；
// 只在发现前门单元却没说 `--front` 时打一行提示。
// 安全硬线：前门那套 uninstall 只删文件 + 打印 `systemctl --user stop …`，**绝不**调
// `systemctl --user enable/start/restart`（停哪个由人确认：两色都停会断在途会话）。
// 退出码：0 成功（本来就是干净的也算）；1 systemctl 失败或删不掉（不半卸）；2 参数非法。
import fs from "node:fs";
import path from "node:path";

import { FROZEN_REASON, frozenEnabled } from "../frozen.mjs";
import { systemdState, unitNameOf } from "../cli-control.mjs";
import { COLOURS, bluegreenDir, frontServiceName, frontUnitFileNames, readActiveColour, watchdogTimerName } from "./install.mjs";
import {
  UPDATE_CACHE_NAME,
  applySystemctl,
  hubEnvPath,
  manualUninstallSteps,
  systemctlUsable,
  unitDir,
  unitFilesOf,
} from "../systemd-install.mjs";

/** 卸载时不许碰的用户数据（`--purge` 也不碰）。 */
const KEPT_FILES = ["token", "devices.json", "settings.json", "boot-sessions.json"];

const exists = (pathname) => {
  try {
    fs.accessSync(pathname, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * `--unit <name>`（隐藏 flag）：与分析 `install --unit` 同一套规则（systemd 单元基本名，
 * `.service`/`.timer` 后缀可省）。默认取 `PI_HUB_UNIT_NAME` / `pi-hub`。
 */
function unitNameFrom(ctx) {
  const raw = ctx.flag("--unit", null);
  if (raw === null) {
    // `--unit` 出现却不带值（末尾，或后面是另一个 flag）不是「用默认值」，是用法错误。
    if (ctx.has("--unit")) {
      console.error("pi-hub uninstall: --unit 需要一个 systemd 单元名（没给值）");
      process.exit(2);
    }
    return unitNameOf(process.env);
  }
  const name = String(raw).trim().replace(/\.(service|timer)$/, "");
  if (!/^[A-Za-z0-9_.-]+$/.test(name) || name.startsWith("-")) {
    console.error(`pi-hub uninstall: --unit 需要合法的 systemd 单元名（收到 ${raw}）`);
    process.exit(2);
  }
  return name;
}

export async function run(ctx) {
  const dryRun = ctx.has("--dry-run");
  const purge = ctx.has("--purge");
  // 前门（blue/green）属 T5 冻结能力；systemd 卸载默认冻结（不删 unit/不调 systemctl，只打印手工步骤）。
  const front = ctx.has("--front");
  if (front && !frozenEnabled("hotupdate")) {
    console.error(`pi-hub uninstall: ${FROZEN_REASON.hotupdate}；手工步骤见 docs/DEPLOYMENT.md`);
    process.exit(2);
  }
  const legacySystemd = frozenEnabled("systemdInstall") || front;
  // 隐藏 flag：与 install 对称，只给测试/非标准部署用（默认按 XDG）。
  const systemdDir = ctx.flag("--systemd-dir", null);
  if (systemdDir !== null) process.env.PI_HUB_SYSTEMD_DIR = path.resolve(systemdDir);
  // 隐藏 flag `--unit <name>`：只卸这个单元名（冒烟脚本靠它删临时单元，绝不碰用户的 `pi-hub`）。
  const unitName = unitNameFrom(ctx);
  process.env.PI_HUB_UNIT_NAME = unitName;

  const dir = unitDir(process.env);
  const configDir = ctx.CONFIG_DIR;
  const unitFiles = unitFilesOf(unitName).map((name) => ({ name, path: path.join(dir, name) })).filter((unit) => exists(unit.path));
  // 前门那套（install --front 写的四个 unit + bluegreen 目录）只在显式 `--front` 时才删：
  // 默认路径必须对非 front 用户一字不变（也不去猜别人机器上装的是哪套）。
  const frontUnits = front
    ? frontUnitFileNames().map((name) => ({ name, path: path.join(dir, name) })).filter((unit) => exists(unit.path))
    : [];
  // `PI_HUB_BG_DIR` / HOME 与 install 同一口径（bluegreenDir 的默认值与 install 调用处一致）。
  const bgDir = front ? bluegreenDir({ env: process.env }) : null;
  const bgExists = front && exists(bgDir);
  const activeColour = front ? readActiveColour(bgDir) : null;
  const purgeFiles = [hubEnvPath(configDir), path.join(configDir, UPDATE_CACHE_NAME)].filter((file) => exists(file));
  const kept = KEPT_FILES.filter((file) => exists(path.join(configDir, file)));

  // 没说 `--front` 但单元目录里真有前门单元：只提醒一句（不进默认输出，除非真装了前门）。
  if (!front && frontUnitFileNames().some((name) => exists(path.join(dir, name)))) {
    console.log(`提示：${dir} 下还有前门单元（install --front 装的）；要一起卸用 pi-hub uninstall --front`);
  }

  // T5 冻结：不删共享 user 单元、不跑 systemctl；只打印手工步骤（--purge 仍可删 own config）。
  if (!legacySystemd) {
    console.log("# pi-hub uninstall（systemd 卸载已冻结：不删 unit、不调用 systemctl；手工步骤见 docs/DEPLOYMENT.md）");
    console.log(`# 单元目录 ${dir}`);
    console.log("手工命令：");
    for (const unit of unitFiles) console.log(`  · systemctl --user disable --now ${unit.name}`);
    for (const unit of unitFiles) console.log(`  · 手工删除 ${unit.path}`);
    if (frontUnits.length) console.log(`  · 还有前门/两色单元（${frontUnits.map((u) => u.name).join(", ")}）；前门热更新已冻结，按 docs/DEPLOYMENT.md 手工清理`);
    if (bgExists) console.log(`  · 手工清理 ${bgDir}/（blue.env / green.env / ACTIVE）`);
    for (const step of manualUninstallSteps({ dir: unitDir(process.env), unitName })) console.log(`  · ${step}`);
    if (purge) {
      for (const file of purgeFiles) {
        if (dryRun) {
          console.log(`  · 删除 ${file}（--purge）`);
          continue;
        }
        try {
          fs.unlinkSync(file);
          console.log(`删除 ${file}（--purge）`);
        } catch (err) {
          console.error(`pi-hub uninstall: 删不了 ${file}：${err.message}`);
          return 1;
        }
      }
    }
    if (!dryRun) console.log("未删除任何 systemd 单元、未调用 systemctl；unit 仍由你手工移除。");
    printKept(kept);
    return 0;
  }

  if (!unitFiles.length && !frontUnits.length && !bgExists && !(purge && purgeFiles.length)) {
    console.log(
      `没有要卸的东西：${dir} 下没有 pi-hub 用户单元${front ? "，也没有前门/两色单元与 bluegreen 目录" : ""}${purge ? "，hub.env / update-cache.json 也不存在" : ""}`,
    );
    printKept(kept);
    return 0;
  }

  if (dryRun) {
    // dry-run 连只读的 `systemctl show` 都不调（契约：`--dry-run` 零 systemctl），
    // 所以这里按「单元文件存在」列动作，真装时才用 LoadState 判断要不要 disable。
    console.log("# pi-hub uninstall --dry-run（不执行任何 systemctl、不删文件）");
    console.log(`# 单元目录 ${dir}`);
    console.log("将执行：");
    for (const unit of unitFiles) console.log(`  · systemctl --user disable --now ${unit.name}`);
    for (const unit of unitFiles) console.log(`  · 删除 ${unit.path}`);
    if (front) {
      if (activeColour) console.log(`  · 当前 ACTIVE=${activeColour}（这一色正在服务；删之前先报一声）`);
      for (const unit of frontUnits) console.log(`  · 删除 ${unit.path}`);
      if (bgExists) console.log(`  · 删除 ${bgDir}/（blue.env / green.env / ACTIVE）`);
    }
    if (unitFiles.length || frontUnits.length) console.log("  · systemctl --user daemon-reload");
    if (purge) for (const file of purgeFiles) console.log(`  · 删除 ${file}（--purge）`);
    printKept(kept);
    if (front && (frontUnits.length || bgExists)) printFrontStopAdvice(activeColour);
    return 0;
  }

  // 前门那套：只报当前正在服务的颜色（有 ACTIVE 才报），下文删完再给 stop 命令。
  if (activeColour) console.log(`bluegreen/ACTIVE=${activeColour}（删之前先报一声：正在服务的是 ${activeColour}）`);

  // 只有真的被 systemd 载入的单元才 disable（没载入时 disable 会报没这个单元，是噪声不是问题）。
  // 前门那套不进这轮：uninstall 不对它跑 enable/start/restart/--now（见文件头的安全硬线）。
  const loaded = [];
  for (const unit of unitFiles) {
    const state = await systemdState({ unit: unit.name.replace(/\.service$/, "") });
    if (state.usable && state.loaded) loaded.push(unit.name);
  }

  if (loaded.length) {
    const usable = await systemctlUsable({ env: process.env });
    if (!usable.usable) {
      console.error(`pi-hub uninstall: systemctl 用户态不可用（${usable.reason}）—— 单元文件照删，但服务可能还在跑`);
      console.error("  先 `pi-hub stop` 停进程，或修好 systemd 后重跑本条命令。");
    } else {
      const applied = await applySystemctl({ actions: loaded.map((name) => ({ args: ["disable", "--now", name] })) });
      for (const result of applied.results) console.log(`${result.ok ? "OK  " : "FAIL"} ${result.label}${result.detail ? `：${result.detail}` : ""}`);
      if (!applied.ok) {
        console.error("pi-hub uninstall: systemctl 失败，单元文件没删（重跑本条命令即可，卸载是幂等的）");
        return 1;
      }
    }
  }

  for (const unit of [...unitFiles, ...frontUnits]) {
    try {
      fs.unlinkSync(unit.path);
      console.log(`删除 ${unit.path}`);
    } catch (err) {
      console.error(`pi-hub uninstall: 删不了 ${unit.path}：${err.message}`);
      return 1;
    }
  }
  // bluegreen 目录整目录删（unit 里的 EnvironmentFile 指向它，留着就是半生不熟的残留）。
  // ACTIVE 已在上面报过当前色；不存在时跳过（幂等）。
  if (bgExists) {
    if (path.dirname(bgDir) === bgDir) {
      console.error(`pi-hub uninstall: 拒绝删 ${bgDir}（看起来是文件系统根；PI_HUB_BG_DIR 指错了？）`);
      return 1;
    }
    try {
      fs.rmSync(bgDir, { recursive: true, force: true });
      console.log(`删除 ${bgDir}/（blue.env / green.env / ACTIVE）`);
    } catch (err) {
      console.error(`pi-hub uninstall: 删不了 ${bgDir}：${err.message}`);
      return 1;
    }
  }
  if (unitFiles.length || frontUnits.length) {
    const applied = await applySystemctl({ actions: [{ args: ["daemon-reload"] }] });
    for (const result of applied.results) console.log(`${result.ok ? "OK  " : "FAIL"} ${result.label}${result.detail ? `：${result.detail}` : ""}`);
    if (!applied.ok) console.error("pi-hub uninstall: daemon-reload 失败（单元文件已删，重跑或重启后自愈）");
  }

  if (purge) {
    for (const file of purgeFiles) {
      try {
        fs.unlinkSync(file);
        console.log(`删除 ${file}（--purge）`);
      } catch (err) {
        console.error(`pi-hub uninstall: 删不了 ${file}：${err.message}`);
        return 1;
      }
    }
  } else if (exists(hubEnvPath(configDir))) {
    console.log(`保留 ${hubEnvPath(configDir)}（启动环境；要连它一起删用 --purge）`);
  }

  printKept(kept);
  if (front && (frontUnits.length || bgExists)) {
    console.log(`已卸载前门那套的 unit 与 ${bgDir}/；但有进程/端口没动（见下方 stop）`);
    printFrontStopAdvice(activeColour);
  } else {
    console.log("已卸载；hub 的进程/端口应该已经没了（确认：pi-hub status）");
  }
  await ctx.noticeUpdate();
  return 0;
}

/** 「哪些东西我没动」必须点名（PLAN §4.2：token / devices / settings / boot-sessions 一律保留）。 */
function printKept(kept) {
  console.log(`保留（凭据与用户数据，uninstall 与 --purge 都不删）：${kept.length ? kept.join(" / ") : "（本来就没有）"}`);
}

/**
 * 前门那套的停服务提示：**只打印、不执行**（安全硬线：uninstall 不跑 enable/start/restart）。
 * 删文件不会停掉已在跑的进程 —— 前门端口还开着、两色还在，行不行由人确认（两色全停会断在途会话）。
 */
function printFrontStopAdvice(colour) {
  console.log("如需停服务（uninstall 只删文件，不跑 systemctl enable/start/restart/stop）：");
  console.log(`  systemctl --user stop ${frontServiceName()} ${watchdogTimerName()}`);
  const why = `# 在跑的那一色${colour ? `（删前 ACTIVE=${colour}）` : ""}；会断在途会话`;
  console.log(`  systemctl --user stop ${COLOURS.map((c) => `pi-hub@${c}`).join(" ")}    ${why}`);
}
