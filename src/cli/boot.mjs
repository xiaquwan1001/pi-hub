// src/cli/boot.mjs —— 开机按白名单拉起会话（internal：`pi-hub-boot.service` 的 ExecStart）。
//
// 判定逻辑全在 src/boot.mjs；这里只做四件事：读配置、过图形桌面闸门（src/desktop-gate.mjs）、
// 问 hub「现在有哪些 live」、按判定发 HTTP。
// 退出码：配置读不了 / JSON 坏 / 字段非法 = 2；其余（含全部 SKIP）= 0。
import path from "node:path";

import { CONFIG_DIR, readToken } from "../config.mjs";
import { probeHealth } from "../cli-control.mjs";
import { listSessions } from "../sessions-index.mjs";
import { resolveMaxLive } from "../settings.mjs";

import { awaitDesktopGate, bootTimeMs, isDesktopActive } from "../desktop-gate.mjs";
import { describeDuration, hubApi, parseDurationMs } from "./shared.mjs";

export async function run(ctx) {
  const boot = await import("../boot.mjs");
  const jsonOut = ctx.has("--json");
  const dryRun = ctx.has("--dry-run");
  const cfgFlag = ctx.flag("--config", null);
  const waitRaw = ctx.flag("--wait-ready", null);
  const graceRaw = ctx.flag("--desktop-grace", null);
  const port = Number(ctx.flag("--port", ctx.PORT));
  const emit = (line) => {
    if (!jsonOut) console.log(line);
  };

  let config;
  try {
    config = boot.readBootFile(cfgFlag ? path.resolve(cfgFlag) : boot.bootConfigPath(CONFIG_DIR));
  } catch (err) {
    if (err instanceof boot.BootConfigError) {
      console.error(`pi-hub boot: ${err.message}`);
      process.exit(boot.BOOT_EXIT_CONFIG);
    }
    throw err;
  }

  // 图形桌面闸门：人已在桌面就把整批白名单跳过（reason=desktop_present），不 spawn 任何会话。
  // 放在 --wait-ready 之前：等 60s hub 就绪再发现「人不该拉」是白等；dry-run 不等待（只演示判定）。
  let gate = null;
  if (graceRaw !== null) {
    const graceMs = parseDurationMs(graceRaw);
    if (graceMs === null) {
      console.error("--desktop-grace 格式：5m / 90s");
      process.exit(1);
    }
    if (dryRun) {
      emit(`BOOT dry-run desktop_gate=bypassed grace=${describeDuration(graceMs)}`);
    } else {
      const bt = bootTimeMs();
      if (!bt.ok) emit("BOOT warn desktop_gate=no_btime（读不到 /proc/stat btime，grace 从此刻起算）");
      gate = await awaitDesktopGate({ graceMs, bootMs: bt.bootMs, probe: () => isDesktopActive(), log: emit });
      if (gate.skipped) {
        // 逐条打 skip：journal 里要能对上 boot-sessions.json 的每一项（与其它 skip 同格式）。
        const skipped = config.sessions.map((item, index) => ({
          index,
          cwd: item.cwd,
          realCwd: boot.realpathSafe(item.cwd),
          name: item.name,
          model: item.model,
          prompt: item.prompt,
          action: "skip",
          reason: "desktop_present",
        }));
        for (const entry of skipped) emit(`BOOT skip cwd=${entry.realCwd} reason=desktop_present`);
        if (jsonOut) {
          console.log(
            JSON.stringify(
              {
                file: config.file,
                missing: Boolean(config.missing),
                dryRun,
                gate: { skipped: true, waitedMs: gate.waitedMs, polls: gate.polls },
                opened: [],
                skipped,
              },
              null,
              2,
            ),
          );
        }
        return 0;
      }
    }
  }

  // `After=` 只保证启动顺序，不保证 hub 已经能应答：自己轮询 /v1/health 到超时。
  if (waitRaw !== null) {
    const waitMs = parseDurationMs(waitRaw);
    if (waitMs === null) {
      console.error("--wait-ready 格式：60s / 2m");
      process.exit(1);
    }
    const deadline = Date.now() + waitMs;
    for (;;) {
      const health = await probeHealth({ port, token: readToken() });
      if (health.ok) break;
      if (Date.now() >= deadline) {
        console.error(`pi-hub boot: hub 在 ${describeDuration(waitMs)} 内没有就绪（端口 ${port}）`);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  /** 把 HTTP 失败翻成带 `code` 的 Error：executeBoot 用 code 定 skip reason。 */
  const apiError = (data, status) => {
    const err = new Error(data?.error?.message ?? `HTTP ${status}`);
    err.code = data?.error?.code ?? null;
    return err;
  };

  // live 集合必须来自 `?live=1`（registry 快照）。老 hub 不认这个参数时返回的是合并列表，
  // 里面混着磁盘行——拿它判「已有活会话」会把所有目录误判成 live，所以宁可诚实跳过。
  let live = [];
  let skipAllReason = null;
  try {
    const res = await hubApi(ctx, "GET", "/v1/sessions?live=1");
    if (!res.ok) skipAllReason = "hub_unreachable";
    else if (res.data?.live !== true) skipAllReason = "hub_too_old";
    else if (Array.isArray(res.data?.sessions)) live = res.data.sessions;
  } catch {
    skipAllReason = "hub_unreachable";
  }

  const latestActivity = boot.latestActivityByCwd(listSessions({ limit: Number.MAX_SAFE_INTEGER }));
  // 上限以用户设置为准（settings.json > PI_HUB_MAX_LIVE > 3），与 registry.open 同一口径。
  const plan = boot.planBootSessions({ sessions: config.sessions, live, maxLive: resolveMaxLive({ configDir: CONFIG_DIR }).value, latestActivity });

  let opened = [];
  let skipped = [];
  if (skipAllReason) {
    for (const decision of plan.decisions) {
      const entry = { ...decision, action: "skip", reason: skipAllReason };
      skipped.push(entry);
      emit(`BOOT skip cwd=${entry.realCwd} reason=${skipAllReason}`);
    }
  } else {
    // 配置里还留着 prompt ⇒ hub 会额外发一条 prompt，与插件首轮简报形成**双投**（插件无法检测）。
    // 用户口径（2026-12-08）：prompt 维持全空、临时写了只 warn，所以这里不拒绝、只提醒。
    const withPrompt = config.sessions.filter((s) => s.enabled && s.prompt);
    if (withPrompt.length) {
      emit(`BOOT warn prompt_and_boot_flag 条目=${withPrompt.length}（prompt 会与 boot-brief 简报双投；建议保持 prompt 为空）`);
    }
    const result = await boot.executeBoot({
      decisions: plan.decisions,
      dryRun,
      log: emit,
      openSession: async ({ cwd, name, model }) => {
        const res = await hubApi(ctx, "POST", "/v1/sessions", {
          cwd,
          ...(name ? { name } : {}),
          ...(model ? { model } : {}),
          // 开机拉起：让 hub 给子进程加 `PI_HUB_BOOT=1`（会话内 boot-brief 插件据此注入首轮简报）。
          boot: true,
        });
        if (!res.ok) throw apiError(res.data, res.status);
        // 回显缺失 = 老 hub 把未知字段静默丢弃（不 skip，否则升级期每次开机全跳过）；
        // 回显 false = 该会话被别的 pi 持有，hub 走 attached 不 spawn，boot 位物理不可达。
        if (res.data?.boot === undefined) {
          emit("BOOT warn boot_env=unsupported（hub 未回显 boot；升级 hub 后开机简报才会注入）");
        } else if (res.data.boot !== true) {
          emit(`BOOT warn boot_env=attached cwd=${cwd}（会话被别的 pi 持有，不 spawn，简报不会注入）`);
        }
        return res.data?.session ?? null;
      },
      promptSession: async (id, text) => {
        const res = await hubApi(ctx, "POST", `/v1/sessions/${encodeURIComponent(id)}/prompt`, { text });
        if (!res.ok) throw apiError(res.data, res.status);
      },
    });
    opened = result.opened;
    skipped = result.skipped;
  }

  if (jsonOut) {
    console.log(
      JSON.stringify(
        {
          file: config.file,
          missing: Boolean(config.missing),
          dryRun,
          gate: gate ? { skipped: false, waitedMs: gate.waitedMs, polls: gate.polls } : null,
          liveBefore: plan.liveBefore,
          willOpen: plan.willOpen,
          liveAfter: plan.liveAfter,
          opened,
          skipped,
        },
        null,
        2,
      ),
    );
  }
  return 0;
}
