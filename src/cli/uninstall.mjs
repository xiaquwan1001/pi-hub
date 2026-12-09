// src/cli/uninstall.mjs —— `pi-hub uninstall`：关掉开机服务、删单元（PLAN 契约 C）。
//
// 边界（PLAN §4.2）：只动 systemd 层与（--purge 时）hub.env / update-cache.json。
// 凭据与用户数据 —— token、devices.json、settings.json、boot-sessions.json —— **一律保留**，
// 并在报告里点名，避免「关服务把配对全清了」这种惊吓。
// 退出码：0 成功（本来就是干净的也算）；1 systemctl 失败（此时不删文件，避免半卸）；2 参数非法。
import fs from "node:fs";
import path from "node:path";

import { systemdState, unitNameOf } from "../cli-control.mjs";
import {
  UPDATE_CACHE_NAME,
  applySystemctl,
  hubEnvPath,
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
  // 隐藏 flag：与 install 对称，只给测试/非标准部署用（默认按 XDG）。
  const systemdDir = ctx.flag("--systemd-dir", null);
  if (systemdDir !== null) process.env.PI_HUB_SYSTEMD_DIR = path.resolve(systemdDir);
  // 隐藏 flag `--unit <name>`：只卸这个单元名（冒烟脚本靠它删临时单元，绝不碰用户的 `pi-hub`）。
  const unitName = unitNameFrom(ctx);
  process.env.PI_HUB_UNIT_NAME = unitName;

  const dir = unitDir(process.env);
  const configDir = ctx.CONFIG_DIR;
  const unitFiles = unitFilesOf(unitName).map((name) => ({ name, path: path.join(dir, name) })).filter((unit) => exists(unit.path));
  const purgeFiles = [hubEnvPath(configDir), path.join(configDir, UPDATE_CACHE_NAME)].filter((file) => exists(file));
  const kept = KEPT_FILES.filter((file) => exists(path.join(configDir, file)));

  if (!unitFiles.length && !(purge && purgeFiles.length)) {
    console.log(`没有要卸的东西：${dir} 下没有 pi-hub 用户单元${purge ? "，hub.env / update-cache.json 也不存在" : ""}`);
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
    if (unitFiles.length) console.log("  · systemctl --user daemon-reload");
    if (purge) for (const file of purgeFiles) console.log(`  · 删除 ${file}（--purge）`);
    printKept(kept);
    return 0;
  }

  // 只有真的被 systemd 载入的单元才 disable（没载入时 disable 会报没这个单元，是噪声不是问题）。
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

  for (const unit of unitFiles) {
    try {
      fs.unlinkSync(unit.path);
      console.log(`删除 ${unit.path}`);
    } catch (err) {
      console.error(`pi-hub uninstall: 删不了 ${unit.path}：${err.message}`);
      return 1;
    }
  }
  if (unitFiles.length) {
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
  console.log("已卸载；hub 的进程/端口应该已经没了（确认：pi-hub status）");
  await ctx.noticeUpdate();
  return 0;
}

/** 「哪些东西我没动」必须点名（PLAN §4.2：token / devices / settings / boot-sessions 一律保留）。 */
function printKept(kept) {
  console.log(`保留（凭据与用户数据，uninstall 与 --purge 都不删）：${kept.length ? kept.join(" / ") : "（本来就没有）"}`);
}
