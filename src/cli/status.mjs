// src/cli/status.mjs —— `pi-hub status`（只读状态）+ `--doctor`（原 `pi-hub doctor` 自检）。
//
// 口径（PLAN §5 裁定 2）：退出码 0=在跑 / 1=没在跑（脚本兼容）。
// `--doctor` 时 pi 不可用 → 1，其余 WARN 不影响退出码。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PI_BIN, SESSIONS_DIR, readToken } from "../config.mjs";
import { statusSnapshot, unitNameOf } from "../cli-control.mjs";
import { readTemplate, renderUnit, serviceNameOf, unitDir } from "../systemd-install.mjs";
import { deploymentConfigRows, describeConfigSource, formatConfigValue, resolveMaxLive } from "../settings.mjs";
import { PairingStore } from "../pairing.mjs";
import { CORE_STATUS, MAILBOX_STATUS, hasMailboxContract } from "../plugin-boundary/contracts.mjs";
import { ownerCliAvailable } from "../session-owner.mjs";
import { probePiVersion } from "../pi-version.mjs";
import { listModels } from "../rpc-once.mjs";
import { listSessions } from "../sessions-index.mjs";
import { formatListenUrl } from "../listen.mjs";

import { installedVersionAt } from "../update-install.mjs";
import { printStatus, statusUpdateInfo, tokenFile } from "./shared.mjs";
import { frontLine, frontMode, portOfColour } from "./install.mjs";
import { frozenEnabled } from "../frozen.mjs";

export async function run(ctx) {
  if (ctx.has("--doctor")) return doctor(ctx);
  const port = Number(ctx.flag("--port", ctx.PORT));
  const host = ctx.flag("--host", ctx.HOST);
  const token = readToken();
  const snap = await statusSnapshot({ port, host, configDir: ctx.CONFIG_DIR, token });
  const maxLive = resolveMaxLive({ configDir: ctx.CONFIG_DIR });
  // 前门模式（blue/green）：ACTIVE 文件在、或 pi-hub-front.service 已 enabled。同一份口径给 update/doctor。
  const front = await frontMode({ env: process.env });
  // r9：额外会话库根 / 自更新命令 / 自更新开关各来自哪一层（settings / env / 默认）。
  const configRows = deploymentConfigRows({ configDir: ctx.CONFIG_DIR });
  const updateInfo = await statusUpdateInfo({ port, token, version: ctx.HUB_VERSION });

  if (ctx.has("--json")) {
    const running = snap.health.up;
    console.log(
      JSON.stringify(
        {
          version: ctx.HUB_VERSION,
          entry: ctx.SELF_ENTRY,
          node: process.version,
          running,
          port,
          host,
          url: formatListenUrl(host, port),
          systemd: { usable: snap.svc.usable, unit: snap.svc.unit ?? null, active: snap.svc.active ?? null, sub: snap.svc.sub ?? null, mainPid: snap.svc.mainPid ?? null },
          health: {
            up: snap.health.up,
            ok: snap.health.ok,
            status: snap.health.status ?? null,
            version: snap.health.version ?? null,
            liveSessions: snap.health.liveSessions ?? null,
            sessionLock: snap.health.sessionLock ?? null,
            // K1：版本错配可见性（ops-stability-r1）
            installedVersion: snap.health.installedVersion ?? null,
            versionSkew: snap.health.versionSkew === true,
            webAssetsVersion: snap.health.webAssetsVersion ?? null,
            webAssetsSkew: snap.health.webAssetsSkew === true,
            listen: snap.health.listen ?? null,
          },
          pidfile: snap.pidfile ?? null,
          pidAlive: snap.pidAlive,
          tokenFile: tokenFile(),
          maxLive: { value: maxLive.value, source: maxLive.source, file: maxLive.file },
          front: {
            on: front.on,
            colour: front.colour,
            activeFile: front.activeFile,
            unitEnabled: front.enabled,
            ports: front.ports,
            frozen: !frozenEnabled("hotupdate"),
          },
          config: Object.fromEntries(configRows.map((row) => [row.key, { value: row.value, source: row.source, file: row.file }])),
          update: { latest: updateInfo.latest, currentNotes: updateInfo.currentNotes?.version ?? null, error: updateInfo.error },
        },
        null,
        2,
      ),
    );
    return running ? 0 : 1;
  }

  const running = printStatus({
    port,
    host,
    snap,
    updateInfo,
    version: ctx.HUB_VERSION,
    entry: ctx.SELF_ENTRY,
    configDir: ctx.CONFIG_DIR,
    maxLive,
    // 磁盘版本：老 hub（<0.27.0）的 /v1/health 没有 installedVersion，这里自己读一份，
    // 否则「npm 升级了但没重启」会被打成「磁盘版本读不到」。
    diskVersion: installedVersionAt(ctx.SELF_ENTRY) ?? ctx.HUB_VERSION,
  });
  printDeploymentConfig(configRows);
  printFront(front, { port, colourHint: true });
  await ctx.noticeUpdate();
  return running ? 0 : 1;
}

/**
 * 前门模式的一行式报告：`front: 6768 → blue(6770)/green(6771)，ACTIVE=blue`。
 * 不在前门模式（老的单实例部署）时也打一行「off」，免得让人以为 status 漏了这一层。
 */
function printFront(front, { port, colourHint = false } = {}) {
  const frozen = !frozenEnabled("hotupdate");
  if (!front.on) {
    if (colourHint) console.log(frontLine({ colour: null }) + `（off：单实例直连 ${port}${frozen ? "；blue/green 热更新已冻结" : ""}）`);
    return;
  }
  console.log(frontLine(front));
  console.log(
    `          单元 ${front.enabled ? "enabled" : "未 enable（ACTIVE 文件在）"}，ACTIVE 文件 ${front.activeFile}` +
      (front.colour ? `；${front.colour} 监听 ${portOfColour(front.colour, front.ports)}` : "；ACTIVE 内容不是 blue|green，前门会拒掉所有新连接"),
  );
  if (frozen) console.log("          ⚠ blue/green 热更新已冻结（maintenance-slim-r2 T5）：旧路径需 PI_HUB_ENABLE_FROZEN_HOTUPDATE=1");
  else if (colourHint) console.log("          升级/切色用 scripts/hotupdate/switch.sh（不要 pi-hub restart：那会白断一次在途流）");
}

/** 三项部署配置的生效值与来源（与 `pi-hub install` 同一套词）。 */
function printDeploymentConfig(rows) {
  for (const row of rows) console.log(`配置  ${row.key}=${formatConfigValue(row)}（${describeConfigSource(row.source)}）`);
}

/**
 * 自检（原 `pi-hub doctor`）：
 *   - pi 不可用 ⇒ 退出码非 0，并且输出里点名**那个坏路径**（假自检正是要治的病）
 *   - 会话目录缺失 / 没 token / owner 或 mailbox 契约不可用 ⇒ 只是 WARN，退出码仍 0
 *     （全新机器第一次跑时这些都还没生成，报错退出等于把开箱即用又堵死）
 */
async function doctor(ctx) {
  const pi = await probePiVersion(PI_BIN);
  console.log(`platform: ${process.platform} ${process.arch} node ${process.version}`);
  console.log(`entry: ${ctx.SELF_ENTRY}`);
  console.log(`pi binary: ${PI_BIN}`);
  if (pi.ok) console.log(`pi version: ${pi.version}`);
  console.log(`write guard: owner pointer`);
  console.log(`session-integrity core: ${CORE_STATUS}`);
  const ownerCli = CORE_STATUS === "ok" ? false : ownerCliAvailable();
  console.log(`owner oracle: ${CORE_STATUS === "ok" ? "core" : ownerCli ? "cli" : "unavailable"}`);
  if (CORE_STATUS !== "ok") {
    if (ownerCli) {
      console.log(
        "WARN 未解析到 `pi-session-integrity/core`（" + CORE_STATUS + "）：已有会话 owner 判定改用 PATH 中的 pi-session-integrity CLI 兜底，外部活跃列表等投影会降级；写保护仍按 CLI 判定（不是 fail-open）。修复：确保 Pi 个人目录中的 pi-session-integrity 插件版本与 core 契约匹配（或保持 CLI 在 PATH），然后运行 pi-hub status --doctor 复核。",
      );
    } else {
      console.log(
        "WARN 读不到 `pi-session-integrity/core`（" + CORE_STATUS + "），PATH 中也没有可用的 pi-session-integrity CLI：无法判定已有会话的 owner，hub 会拒绝自动接管已有会话（409 session_locked，历史仍可只读查看）以免启动第二个写者。修复：检查并安装/升级 Pi 个人目录中的 pi-session-integrity 插件（或让 pi-session-integrity CLI 在 PATH 可用），再运行 pi-hub status --doctor 复核。",
      );
    }
  }
  console.log(`mailbox contract: ${MAILBOX_STATUS}`);
  if (!hasMailboxContract()) {
    console.log("WARN pi-mailbox/contract 不可用：无法向桌面会话转发消息，请检查 Pi 个人目录中的插件安装。");
  }
  const sessionsPresent = fs.existsSync(SESSIONS_DIR);
  console.log(`sessions dir: ${SESSIONS_DIR} ${sessionsPresent ? "ok" : "MISSING"}`);
  // 前门模式（blue/green）：doctor 也要报，否则「热更新为什么没生效」又要靠猜。
  const front = await frontMode({ env: process.env });
  if (front.on) {
    console.log(frontLine(front));
    if (!front.colour) console.log(`WARN ACTIVE 文件内容不是 blue|green（${front.activeFile}）：前门会拒掉所有新连接`);
    if (!frozenEnabled("hotupdate")) console.log("注意：blue/green 热更新已冻结（maintenance-slim-r2 T5）；旧路径需 PI_HUB_ENABLE_FROZEN_HOTUPDATE=1");
  } else {
    console.log(frontLine({ colour: null }) + " （off：单实例部署；blue/green 热更新已冻结）");
  }
  // r9：额外会话库根缺失是「看起来正常但少数据」的典型（Y700 的 378 个会话就是这么消失的）。
  printDeploymentConfig(deploymentConfigRows({ configDir: ctx.CONFIG_DIR }));
  // E-T10-5：只读比较已装 unit 与当前模板（不写文件、不调 systemctl；WARN 不改退出码）。
  const drift = unitDriftState({ entry: ctx.SELF_ENTRY, configDir: ctx.CONFIG_DIR });
  if (drift.state === "drifted") {
    console.log(`WARN 已装 unit 与当前模板不一致（若你手改过属正常）：${drift.unitPath}；跑 pi-hub install --dry-run 比对，确认更新加 --write-unit（不覆盖旧 unit，只写 .new）`);
  } else if (drift.state === "unknown") {
    console.log(`WARN 无法只读比较已装 unit 与当前模板：${drift.reason}（不算失败）`);
  }
  if (drift.pendingNew) {
    console.log(`WARN 发现 ${drift.newPath}：旧 unit 被保护未覆盖，确认 diff 后手工替换（不算失败）`);
  }
  const token = readToken();
  console.log(`token: ${token ? "present" : "will be created on first start"}`);
  console.log(`devices: ${new PairingStore().listDevices().length} paired`);
  console.log(`sessions visible: ${listSessions({ limit: 5000, force: true }).length}`);
  // 模型可用性（审计 E1）：「pi 装了」不等于「第一句话能成功」。models 为空/读不到时显式 WARN，
  // 但不判失败——全新机器还没配 provider 是常态，fresh-install 依赖 doctor 退出码 0。
  try {
    const models = await listModels({ timeoutMs: 10_000 });
    const providers = [...new Set(models.map((m) => m.provider).filter(Boolean))];
    console.log(`models: ${models.length} available${providers.length ? ` (${providers.join(", ")})` : ""}`);
    if (!models.length) {
      console.log("WARN 没有可用模型：先跑一次 pi 完成登录/provider 配置，否则第一条消息会失败（不算失败）");
    }
  } catch (err) {
    console.log(`WARN 模型探测失败：${err.message}（先确认 pi 能登录并列出模型，否则第一条消息会失败）`);
  }
  if (!sessionsPresent) console.log("WARN 会话目录还不存在：首次 serve / 第一次跑 pi 之后才会生成（不算失败）");
  if (!token) console.log(`WARN token 还没有：首次 start 会自动生成 ${tokenFile()}（不算失败）`);
  if (!pi.ok) {
    console.log(`FAIL pi 不可用（${PI_BIN}）：${pi.error}`);
    console.log("     hub 只是 pi 的代理：先把 pi 装进 PATH（或改 PI_HUB_PI_BIN 指到可用的二进制）。");
    return 1;
  }
  return 0;
}

/**
 * E-T10-5：只读 unit 漂移判定（不写文件、不调任何 systemctl）。
 * 比较「按当前入口/node/configDir 渲染出的 unit」与已安装的 systemd 用户单元：
 *   - `missing`：已装 unit 不存在（从未装过 / 冻结默认）⇒ 不提示；
 *   - `same` / `drifted`：存在且一致 / 存在但内容不同（WARN）；
 *   - `unknown`：已装 unit 读不了或模板渲染失败（只提示原因，不算失败）；
 *   - `pendingNew`：`<unit>.new` 存在（WARN；旧 unit 被保护未覆盖）。
 */
export function unitDriftState({ entry, configDir, env = process.env, fsImpl = fs } = {}) {
  const unitName = unitNameOf(env);
  const unitPath = path.join(unitDir(env), serviceNameOf(unitName));
  const newPath = `${unitPath}.new`;
  let pendingNew = false;
  try {
    pendingNew = fsImpl.existsSync(newPath);
  } catch {
    pendingNew = false;
  }
  let installed = null;
  try {
    installed = fsImpl.readFileSync(unitPath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return { unitName, unitPath, newPath, pendingNew, state: "missing", reason: null };
    return { unitName, unitPath, newPath, pendingNew, state: "unknown", reason: err.message };
  }
  try {
    const template = readTemplate("pi-hub.service.in", { fsImpl });
    const rendered = renderUnit(template, {
      node: process.execPath,
      entry,
      home: env.HOME || os.homedir(),
      configDir,
      unitName,
    });
    return {
      unitName,
      unitPath,
      newPath,
      pendingNew,
      state: installed === rendered ? "same" : "drifted",
      reason: null,
    };
  } catch (err) {
    return { unitName, unitPath, newPath, pendingNew, state: "unknown", reason: err.message };
  }
}
