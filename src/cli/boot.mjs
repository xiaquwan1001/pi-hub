// src/cli/boot.mjs —— 开机/预约按白名单拉起会话（internal：两条 timer 的 ExecStart）。
//
// 判定逻辑全在 src/boot.mjs；这里只做五件事：读配置、`--tick` 分流、过图形桌面闸门
// （src/desktop-gate.mjs）、问 hub「现在有哪些 live」、按判定发 HTTP，最后写去重状态。
// 退出码：配置读不了 / JSON 坏 / 字段非法 = 2；其余（含全部 SKIP）= 0。
//
// tick 分工（PLAN §3.4）：
//   `boot`     = pi-hub-boot.timer（OnBootSec=90s）⇒ 只跑无 at/every 的条目，保留桌面闸门；
//   `schedule` = pi-hub-boot-schedule.timer（OnCalendar=*:0/5）⇒ 只跑有 at/every 的条目，**不过闸门**；
//   `all`      = 手工调试，两边都跑、也不带闸门。
// 两条 tick 共用同一份 boot-state.json（键 = realpath(项目根)）。
import path from "node:path";

import { CONFIG_DIR, readToken } from "../config.mjs";
import { probeHealth } from "../cli-control.mjs";
import { listSessions } from "../sessions-index.mjs";
import { costTodayByCwd } from "../boot-cost.mjs";
import { resolveMaxLive } from "../settings.mjs";

import { awaitDesktopGate, bootTimeMs, isDesktopActive } from "../desktop-gate.mjs";
import { describeDuration, hubApi, parseDurationMs } from "./shared.mjs";

/**
 * 建会话请求的超时。`POST /v1/sessions` 是同步的：hub 要真 spawn `pi --mode rpc` 并等它 ready
 * 才回 `{session}`，实测 5–6 s（内存紧时更久）。2026-12-13 事故：这里用的缺省 5 s 让开机
 * 5 条全部 `BOOT skip reason=open_failed`，而服务端会话已建起来 ⇒ `boot-state.json` 不记账
 * （去重与 kickoff 配额全失效）。给足 60 s（pi 冷启动上限，不是交互级等待）。
 */
const BOOT_OPEN_TIMEOUT_MS = 60_000;

export async function run(ctx) {
  const boot = await import("../boot.mjs");
  const jsonOut = ctx.has("--json");
  const dryRun = ctx.has("--dry-run");
  const cfgFlag = ctx.flag("--config", null);
  const waitRaw = ctx.flag("--wait-ready", null);
  const graceRaw = ctx.flag("--desktop-grace", null);
  const tick = String(ctx.flag("--tick", "all")).trim();
  const port = Number(ctx.flag("--port", ctx.PORT));
  const emit = (line) => {
    if (!jsonOut) console.log(line);
  };
  // --json 下 stdout 只能有那一个 JSON：warn 必须去 stderr，否则解析方直接崩。
  const warn = (line) => (jsonOut ? console.error(line) : console.log(line));

  if (!boot.BOOT_TICKS.includes(tick)) {
    console.error(`--tick 只支持 ${boot.BOOT_TICKS.join(" | ")}（收到 ${tick || "空"}）`);
    return 1;
  }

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
  // 只对 **boot tick** 生效：预约条目走 schedule timer，不能因为「人坐在电脑前」就不跑
  // （那正是「明天 9:00 起」想要的反面），所以 schedule/all 拿到 --desktop-grace 也只记一行 warn。
  // 放在 --wait-ready 之前：等 60s hub 就绪再发现「人不该拉」是白等；dry-run 不等待（只演示判定）。
  let gate = null;
  if (graceRaw !== null) {
    const graceMs = parseDurationMs(graceRaw);
    if (graceMs === null) {
      console.error("--desktop-grace 格式：5m / 90s");
      return 1;
    }
    if (tick !== "boot") {
      emit(`BOOT warn desktop_gate=ignored tick=${tick}`);
    } else if (dryRun) {
      emit(`BOOT dry-run desktop_gate=bypassed grace=${describeDuration(graceMs)}`);
    } else {
      const bt = bootTimeMs();
      if (!bt.ok) emit("BOOT warn desktop_gate=no_btime（读不到 /proc/stat btime，grace 从此刻起算）");
      gate = await awaitDesktopGate({ graceMs, bootMs: bt.bootMs, probe: () => isDesktopActive(), log: emit });
      if (gate.skipped) {
        // 逐条打 skip：journal 里要能对上 boot-sessions.json 的每一项（与其它 skip 同格式）。
        // 只对 boot tick 的条目打 desktop_present（R-REVIEW P2-1）：给 schedule 条目刷这行是误导，
        // 它们本来就不该被桌面闸门拦（见 :56 注释与 boot.mjs 的反噪音口径）。
        const skipped = config.sessions
          .map((item, index) => ({ item, index }))
          .filter(({ item }) => boot.bootTickOf(item) === "boot")
          .map(({ item, index }) => ({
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
  // 去重状态与配置文件同目录：`--config` 指定了别的文件时，状态也跟着走（单测/临时 HOME 不污染真配置）。
  const stateFile = cfgFlag
    ? path.join(path.dirname(path.resolve(cfgFlag)), boot.BOOT_STATE_FILE)
    : boot.bootStatePath(CONFIG_DIR);
  const ledger = boot.readBootLedger(stateFile);
  const lastRun = ledger.runs;
  if (!ledger.ok && !ledger.missing && Boolean(config.sessions.length)) {
    // 状态读坏/版本不认识：配额账归零（今天可能多拉几次），先让人看见这件事。
    warn(`BOOT warn state_unreadable file=${stateFile} version=${ledger.version ?? "none"}（今日 kickoff 计数按 0 起算）`);
  }
  // 「今日累计 kickoff」= 状态文件里的日计数账（本进程自己写）；按 realpath 归一，与判定键同一口径。
  const tally = new Map();
  for (const [cwd, entry] of Object.entries(ledger.days[boot.localDateKey()] ?? {})) {
    tally.set(cwd, Number(entry?.kickoffs) || 0);
  }
  // 成本只在有条目配了 costPerDayUsd 时才扫会话库（扫盘要钱的是 I/O，不能给无配额的项目白扫）。
  const needsCost = config.sessions.some((item) => item.limits?.costPerDayUsd != null);
  let costByCwd = new Map();
  let costInfo = null;
  if (needsCost) {
    const only = new Set();
    for (const item of config.sessions) {
      if (item.limits?.costPerDayUsd != null) only.add(boot.realpathSafe(item.cwd));
    }
    const measured = costTodayByCwd({
      sinceMs: boot.localDayStartMs(),
      rows: listSessions({ limit: Number.MAX_SAFE_INTEGER }),
      realpath: boot.realpathSafe,
      only,
      log: (line) => emit(`BOOT warn cost_read_failed file=${line.file} err=${line.error}`),
    });
    costByCwd = measured.byCwd;
    costInfo = { costUsd: measured.costUsd, sessions: measured.sessions, unreadable: measured.unreadable };
  }
  // 工作区「不活跃」标记（mobile-ux-r1 契约 A）：与 boot-sessions.json 同目录；读坏/缺文件按空集合，
  // 不阻断 boot。
  const inactiveFile = cfgFlag
    ? path.join(path.dirname(path.resolve(cfgFlag)), boot.INACTIVE_FILE)
    : boot.inactiveStatePath(CONFIG_DIR);
  const inactive = boot.readInactiveWorkspaces(inactiveFile);
  // 上限以用户设置为准（settings.json > PI_HUB_MAX_LIVE > 0=不限），与 registry.open 同一口径。
  const plan = boot.planBootSessions({
    sessions: config.sessions,
    live,
    maxLive: resolveMaxLive({ configDir: CONFIG_DIR }).value,
    latestActivity,
    tick,
    lastRun,
    kickoffs: tally,
    costByCwd,
    inactive,
  });

  let opened = [];
  let skipped = [];
  if (skipAllReason) {
    for (const decision of plan.decisions) {
      const entry = { ...decision, action: "skip", reason: skipAllReason };
      skipped.push(entry);
      emit(`BOOT skip cwd=${entry.realCwd} reason=${skipAllReason}`);
    }
  } else {
    const result = await boot.executeBoot({
      decisions: plan.decisions,
      dryRun,
      log: emit,
      openSession: async ({ cwd, name, model, prompt }) => {
        const res = await hubApi(
          ctx,
          "POST",
          "/v1/sessions",
          {
            cwd,
            ...(name ? { name } : {}),
            ...(model ? { model } : {}),
            // 只在无 prompt（!decision.prompt）时带 boot:true：让 hub 给子进程加 `PI_HUB_BOOT=1`，
            // 会话内 boot-brief 插件据此注入首轮简报；有 prompt 的条目还带 boot 位会与简报双投
            // （brief 先起轮 ⇒ 随后 POST /prompt 撞 409 prompt_rejected，median-boot-forensics-r1 根因①）。
            ...(prompt ? {} : { boot: true }),
          },
          // 服务端要真 spawn pi 并等 ready 才应答（实测 5–6 s，内存紧时更久）。缺省的 5 s 会让
          // 每次都判成 open_failed，而会话其实已经建起来了：boot-state 不记账（去重/配额失效）。
          { timeoutMs: BOOT_OPEN_TIMEOUT_MS },
        );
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
      stopSession: async (id) => {
        // 与 DELETE /v1/sessions/:id（不带 delete=1）同一路径：只停子进程，不删会话文件。
        const res = await hubApi(ctx, "DELETE", `/v1/sessions/${encodeURIComponent(id)}`);
        if (!res.ok) throw apiError(res.data, res.status);
      },
    });
    opened = result.opened;
    skipped = result.skipped;
  }

  // 配额判定的读数单独一行（journal 里要能一眼对账：今天拉了几次 / 花了多少 / 上限是多少）。
  for (const entry of skipped) {
    if (entry.reason !== "quota_kickoffs" && entry.reason !== "quota_cost") continue;
    const q = entry.quota ?? {};
    const limit = q.limit ?? {};
    const cost = q.costTodayUsd == null ? "-" : `$${q.costTodayUsd.toFixed(3)}`;
    const costLimit = limit.costPerDayUsd == null ? "-" : `$${limit.costPerDayUsd.toFixed(2)}`;
    emit(
      `BOOT quota cwd=${entry.realCwd} reason=${entry.reason} kickoffs=${q.kickoffsToday ?? 0}/${limit.kickoffsPerDay ?? "-"} cost=${cost}/${costLimit}`,
    );
  }

  // 去重状态：只在真的 `BOOT ok` 后写（SKIP 不写）；--dry-run 不写；写失败只一行 warn，不改退出码。
  // 例外（median-boot-forensics-r1）：one-shot `at` 条目 open 成功但 prompt 最终被拒 ⇒ 该 at 已触发，
  // 写 runs 去重避免下一个 5 分钟 tick 反复 spawn；**不**计入 days kickoff 成功数（不是成功拉起）。
  // `every` 条目下次命中仍可再试（不写 runs）。
  const promptFailedAtEntries = skipped.filter((entry) => {
    if (!entry.promptFailed || !entry.openedId) return false;
    const item = config.sessions[entry.index] ?? {};
    return Boolean(item.at);
  });
  if (!dryRun && (opened.length || promptFailedAtEntries.length)) {
    const runs = new Map(lastRun);
    const stamp = Date.now();
    let days = ledger.days;
    for (const entry of opened) {
      // 与 planBootSessions 同一键（realCwd|tick），否则 at 条目会被无字段条目的 lastRun 抑制。
      runs.set(boot.bootStateKey(config.sessions[entry.index] ?? {}, entry.realCwd), stamp);
      // 日计数：每成功拉起一次 +1（`--dry-run` 不记；SKIP 不记）。
      days = boot.recordKickoff(days, entry.realCwd, new Date(stamp));
    }
    for (const entry of promptFailedAtEntries) {
      runs.set(boot.bootStateKey(config.sessions[entry.index] ?? {}, entry.realCwd), stamp);
    }
    try {
      boot.writeBootState(stateFile, runs, { days });
    } catch (err) {
      warn(`BOOT warn state_write_failed file=${stateFile} err=${err?.code ?? err?.message ?? err}`);
    }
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
          quota: {
            date: boot.localDateKey(),
            kickoffsToday: Object.fromEntries([...tally.entries()].sort()),
            costTodayUsd: costInfo ? Object.fromEntries([...costByCwd.entries()].sort()) : null,
            scanned: costInfo,
          },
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
