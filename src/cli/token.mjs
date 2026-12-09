// src/cli/token.mjs —— `pi-hub token`：凭据与设备（原 auth --token / pair / pair-code /
// devices / web-sessions 全部并到这一条，PLAN §2.3 映射 + §5 裁定 1）。
//
// 输出纪律：不带子模式时 **stdout 只有令牌一行**（curl/CI 会直接拿它），提示一律走 stderr。
//   token                       主令牌
//   token --pair                生成 6 位配对码（原 pair-code）
//   token --pair --approve <c> [--force]  批准 legacy 配对（原 pair --approve；防线不变）
//   token --pair --deny <c>     拒绝（原 pair --deny）
//   token --devices [--revoke <id|name>]  设备视图（含待批准列表）/ 吊销
//   token --web [--revoke <id|all>]       浏览器会话 / 吊销
import { ensureToken, readToken } from "../config.mjs";
import { PairingStore, isTrustedApprovalChannel } from "../pairing.mjs";

import { apiPort, hubApi, reportHubError } from "./shared.mjs";

export async function run(ctx) {
  if (ctx.has("--pair")) return pair(ctx);
  if (ctx.has("--devices")) return devices(ctx);
  if (ctx.has("--web")) return webSessions(ctx);
  // 主令牌：stdout 只放令牌，提示走 stderr（脚本会把 stdout 原样塞进 header）。
  console.log(readToken() ?? ensureToken());
  console.error(`（主令牌；配对请用 pi-hub token --pair，设备列表 pi-hub token --devices）`);
  await ctx.noticeUpdate({ toStderr: true });
  return 0;
}

/** 配对码生成 / legacy 批准 / 拒绝（原 pair-code 与 pair）。 */
async function pair(ctx) {
  const approve = ctx.flag("--approve", null);
  const deny = ctx.flag("--deny", null);
  const force = ctx.has("--force");

  if (approve === null && deny === null) {
    const result = await callHub(ctx, "POST", "/v1/pair/code", null, "生成配对码失败");
    const code = result.data?.code ?? "";
    const expiresAt = Date.parse(result.data?.expiresAt ?? "");
    const seconds = Number.isFinite(expiresAt) ? Math.max(0, Math.round((expiresAt - Date.now()) / 1000)) : 0;
    console.log(`配对码 ${code}（${seconds}s 内有效，一次性）`);
    console.log("  手机 App 设置页「设备配对」输入这 6 位数字");
    await ctx.noticeUpdate();
    return 0;
  }

  if (!isTrustedApprovalChannel(process.env, process.stdin, { force })) {
    console.error("拒绝：批准/拒绝配对必须在 SSH 会话或主机 TTY 里执行（SSH_CONNECTION / SSH_TTY / 终端）。");
    console.error("      无终端的主机侧通道（agent/无头会话）可显式加 --force 跳过这条判定；其余防线不变。");
    return 1;
  }
  if (force && !(process.env.SSH_CONNECTION || process.env.SSH_TTY || process.stdin?.isTTY === true)) {
    console.error("注意：--force 跳过了「有终端」判定（无 SSH/TTY 会话）。其余防线不变：loopback + 主令牌 + 6 位码 + 5 min TTL。");
  }
  if (approve !== null && !approve) {
    console.error("用法: pi-hub token --pair --approve <code>");
    return 2;
  }
  if (deny !== null && !deny) {
    console.error("用法: pi-hub token --pair --deny <code>");
    return 2;
  }
  if (approve !== null) {
    const result = await callHub(ctx, "POST", "/v1/pair/approve", { code: approve }, "配对操作失败");
    const d = result.data;
    console.log(`已批准：${d.name}（${d.platform}）`);
    console.log(`  device id:   ${d.deviceId}`);
    console.log(`  fingerprint: ${d.fingerprintShort}`);
    console.log(`  token:       ${d.token}`);
    console.log("（token 只显示这一次；手机端会自动通过 /v1/pair/status 收到）");
    return 0;
  }
  await callHub(ctx, "POST", "/v1/pair/deny", { code: deny }, "配对操作失败");
  console.log(`已拒绝配对码 ${deny}`);
  return 0;
}

/** 设备视图：已配对设备 + 待批准请求（原 devices 与 pair 的列表合并成一处）。 */
async function devices(ctx) {
  const revoke = ctx.flag("--revoke", null);
  if (revoke !== null) {
    if (!revoke) {
      console.error("用法: pi-hub token --devices --revoke <id|name>");
      return 2;
    }
    let result = null;
    try {
      result = await hubApi(ctx, "DELETE", `/v1/devices/${encodeURIComponent(revoke)}`);
    } catch {
      // hub 没跑：直接改 devices.json（hub 按 mtime 重载，外部 revoke 同样生效）
      let device;
      try {
        device = new PairingStore().revokeDevice(revoke);
      } catch (err) {
        console.error(`吊销失败：${err.message}`);
        return 1;
      }
      console.log(`hub 未运行，已直接改 devices.json 吊销：${device.name}（${device.id}）`);
      return 0;
    }
    if (!result.ok) reportHubError(result.status, result.data, "吊销失败");
    console.log(`已吊销：${result.data.device?.name ?? revoke}（${result.data.device?.id ?? ""}）`);
    return 0;
  }

  let list;
  let source = "hub";
  try {
    const result = await hubApi(ctx, "GET", "/v1/devices");
    if (!result.ok) reportHubError(result.status, result.data, "读取设备列表失败");
    list = result.data?.devices ?? [];
  } catch {
    list = new PairingStore().listDevices();
    source = "devices.json";
  }
  if (!list.length) {
    console.log(`没有已配对设备（来源：${source}）`);
  } else {
    console.log(`设备列表（来源：${source}）`);
    for (const d of list) {
      console.log(
        `${d.revoked ? "REVOKED" : "active "}  ${d.id}  ${String(d.name).slice(0, 20).padEnd(20)} ${String(d.platform).slice(0, 16).padEnd(16)} fp=${d.fingerprintShort}  created=${d.createdAt}  lastSeen=${d.lastSeenAt ?? "never"}`,
      );
    }
  }

  // 待批准的 legacy 配对请求：hub 在跑才有（只活在进程内存里），取不到就静默跳过。
  try {
    const pending = await hubApi(ctx, "GET", "/v1/pair/pending");
    const rows = pending.ok ? pending.data?.pending ?? [] : [];
    if (rows.length) {
      console.log(`\n待批准（${rows.length}）—— 批准：pi-hub token --pair --approve <code>；拒绝：--deny <code>`);
      console.log("code    pair      name                 platform         created                  剩余");
      for (const p of rows) {
        const left = Math.max(0, Math.round((Date.parse(p.expiresAt) - Date.now()) / 1000));
        console.log(
          `${p.code}  ${String(p.pairId).slice(0, 8)}  ${String(p.name).slice(0, 20).padEnd(20)} ${String(p.platform).slice(0, 16).padEnd(16)} ${p.createdAt}  ${left}s`,
        );
      }
    }
  } catch {
    // hub 没跑 / 老 hub 不认这条路由：设备视图已经打印完了，不因此报错。
  }
  await ctx.noticeUpdate();
  return 0;
}

/** 浏览器会话列表 / 吊销（原 web-sessions）。 */
async function webSessions(ctx) {
  const revoke = ctx.flag("--revoke", null);
  const result = await callHub(ctx, "GET", "/v1/web/sessions", null, "读取网页会话失败");
  const sessions = result.data?.sessions ?? [];
  if (revoke !== null) {
    if (!revoke) {
      console.error("用法: pi-hub token --web --revoke <id|all>");
      return 2;
    }
    const targets = revoke === "all" ? sessions.map((s) => s.id) : [revoke];
    let revoked = 0;
    for (const id of targets) {
      const res = await hubApi(ctx, "DELETE", `/v1/web/sessions/${encodeURIComponent(id)}`);
      if (res.ok) revoked += 1;
      else if (res.status === 404) console.error(`会话不存在：${id}`);
      else reportHubError(res.status, res.data, "吊销网页会话失败");
    }
    console.log(`已吊销 ${revoked} 个网页会话`);
    return 0;
  }
  if (!sessions.length) {
    console.log("没有网页会话");
    return 0;
  }
  console.log("id        created                   lastSeen                  expires                   ip");
  for (const s of sessions) {
    console.log(`${s.id}  ${s.createdAt}  ${s.lastSeenAt}  ${s.expiresAt}  ${s.ip ?? "-"}`);
  }
  await ctx.noticeUpdate();
  return 0;
}

/** 统一「连不上 hub」的人话（端口取自 ctx，和实际请求一致）。 */
async function callHub(ctx, method, apiPath, body, fallback) {
  let result;
  try {
    result = await hubApi(ctx, method, apiPath, body);
  } catch (err) {
    console.error(`无法连接 hub（127.0.0.1:${apiPort(ctx)}）：${err.message}；serve 是否在跑？`);
    process.exit(1);
  }
  if (!result.ok) reportHubError(result.status, result.data, fallback);
  return result;
}
