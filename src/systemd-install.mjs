// src/systemd-install.mjs —— `pi-hub install` / `pi-hub uninstall` 的 systemd 层（纯函数 + 可注入 fs/run）。
//
// 职责划分（PLAN §4.1）：**声明式、无状态、崩溃后可安全重放的事归 systemd**（进程守护、
// 崩溃重启、开机自启、启动环境、日志），需要读业务状态或要人确认的事归 CLI / hub 进程。
// 所以这里只做三件事，全部可以离线重放：
//   1) 把 systemd/*.in 渲染成绝对路径的 unit（不依赖 PATH —— 本机有两套 node 前缀）；
//   2) 把「可配置的启动环境」幂等地并进 ~/.config/pi-hub/hub.env（保留用户已有的行与注释）；
//   3) 依次调 systemctl（每次 4 s 超时）并把结果原样带回。
//
// 所有对外函数都接受注入点（`fsImpl` / `runImpl`），测试因此**不需要**真的 systemctl/loginctl，
// 也不需要真的写 ~/.config/systemd/user（见 test/install.mjs）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { UNIT as DEFAULT_UNIT_NAME, run as defaultRun } from "./cli-control.mjs";

/**
 * 单元基本名：默认 `pi-hub`（与 `src/cli-control.mjs` 的 `UNIT` 同源）。
 * `install`/`uninstall --unit <name>` 会给别的名字（冒烟脚本用临时名字，避免撞用户单元）。
 * 文件名一律 `<unit>.service`（boot 调度单元已迁至 pi-taskboard，hub 侧不再安装）。
 */
export { DEFAULT_UNIT_NAME };
export const SERVICE_NAME = `${DEFAULT_UNIT_NAME}.service`;

export function serviceNameOf(unitName = DEFAULT_UNIT_NAME) {
  return `${unitName}.service`;
}

export const HUB_ENV_NAME = "hub.env";
export const UPDATE_CACHE_NAME = "update-cache.json";
/** `install --dry-run` 遮 TOTP secret 用的占位串（只遮 `PI_HUB_TOTP_SECRET` 的值）。 */
export const REDACTED_SECRET = "<redacted>";
/** systemctl 单次操作的上限：daemon-reload / enable 正常都是亚秒级，卡住就是真有东西拖着。 */
export const SYSTEMCTL_TIMEOUT_MS = 4000;

const TEMPLATE_URL = new URL("../systemd/", import.meta.url);

/** 读模板（`systemd/pi-hub.service.in` 等）。发布包在 package.json 的 files 里带了 systemd/。 */
export function readTemplate(name, { fsImpl = fs } = {}) {
  return fsImpl.readFileSync(new URL(name, TEMPLATE_URL), "utf8");
}

/**
 * 模板 → unit 正文：`__NODE__`/`__ENTRY__`/`__HOME__` 换成本机绝对路径。
 * 三处占位必须全部替换掉：漏一个就等于把占位符交给 systemd（ExecStart 直接启动失败）。
 * 模板里的单元交叉引用（`Requires=`/`After=`/`Unit=`）跟着 `unitName` 走：
 * 模板不改成占位符（它是产品名 `pi-hub` 写成的），非默认名字时做一次前缀替换。
 */
export function renderUnit(template, { node, entry, home, configDir, unitName = DEFAULT_UNIT_NAME }) {
  const values = {
    __NODE__: node,
    __ENTRY__: entry,
    __HOME__: home,
    // hub.env 必须与运行期 CONFIG_DIR 同一个目录：`PI_HUB_CONFIG_DIR` 换了目录而这里还写
    // `%h/.config/pi-hub` 的话，unit 注入的环境变量会被静默忽略（装了但不生效）。
    __CONFIG_DIR__: configDir || path.join(home, ".config", "pi-hub"),
  };
  for (const [placeholder, value] of Object.entries(values)) {
    if (!value) throw new Error(`renderUnit: ${placeholder} 没有值`);
  }
  let out = String(template);
  if (unitName !== DEFAULT_UNIT_NAME) {
    // 在替换占位符**之前**改模板里的单元引用（`Requires=`/`After=`/`Unit=`）：
    // 之后做的话，`__ENTRY__` 换进来的 `.../bin/pi-hub.mjs` 会被当成 `pi-hub.` 前缀一起改掉（ExecStart 直接挂）。
    out = out.split(`${DEFAULT_UNIT_NAME}.`).join(`${unitName}.`);
  }
  for (const [placeholder, value] of Object.entries(values)) out = out.split(placeholder).join(value);
  const leftover = /__[A-Z]+__/.exec(out);
  if (leftover) throw new Error(`renderUnit: 模板里还有未替换的占位符 ${leftover[0]}`);
  return out;
}

/**
 * systemd 用户单元目录：`PI_HUB_SYSTEMD_DIR`（测试/非标准部署）> `$XDG_CONFIG_HOME/systemd/user`
 * > `~/.config/systemd/user`。systemd 自身就按 XDG 找，这里不另造一套规则。
 */
export function unitDir(env = process.env) {
  if (env.PI_HUB_SYSTEMD_DIR) return path.resolve(env.PI_HUB_SYSTEMD_DIR);
  const base = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), ".config");
  return path.join(base, "systemd", "user");
}

/** hub.env 与其余运行时配置同目录（`PI_HUB_CONFIG_DIR` / `~/.config/pi-hub`）。 */
export function hubEnvPath(configDir) {
  return path.join(configDir, HUB_ENV_NAME);
}

/** 能用 `--host/--port/--max-live/--totp` 写的键。表顺序 = 追加顺序（输出可复现）。 */
const HUB_ENV_KEYS = {
  host: "PI_HUB_HOST",
  port: "PI_HUB_PORT",
  maxLive: "PI_HUB_MAX_LIVE",
  totpSecret: "PI_HUB_TOTP_SECRET",
  uploadDir: "PI_HUB_UPLOAD_DIR",
  // HTTPS 的证书/私钥路径（`pi-hub install --tls-init` 生成后自己写进 hub.env；
  // 也可以用 --tls-cert/--tls-key 指到自己的证书，例如 Let's Encrypt DNS-01 签下来的）。
  tlsCert: "PI_HUB_TLS_CERT",
  tlsKey: "PI_HUB_TLS_KEY",
};

/** hub.env 为空（首次安装）时的表头：说明这份文件谁写、改完怎么生效。 */
const HUB_ENV_HEADER = [
  "# pi-hub 启动环境（由 `pi-hub install` 写；pi-hub.service 用 EnvironmentFile=- 读它）",
  "# 每行 KEY=VALUE；这里写的值**优先于** listen.json，改完 systemctl --user restart pi-hub。",
];

/**
 * 幂等合并 hub.env：
 *   - 只改 patch 里给出的键（`host`/`port`/`maxLive`/`totpSecret` → `PI_HUB_HOST` …）；
 *   - **保留**用户已有的一切行与注释（不认识的键绝不删）；
 *   - 同一个键出现多次时只留第一处并改写它（重复键在 EnvironmentFile 里后者胜，是个坑）；
 *   - 注释掉的行（`#PI_HUB_PORT=…`）原样保留，并在末尾追加生效行 —— 别替用户删注释。
 * @param {string} current 现有 hub.env 全文（不存在传 ""）
 * @param {{host?:string, port?:number|string, maxLive?:number|string, totpSecret?:string}} patch
 * @returns {string} 新全文（末尾带换行）
 */
export function hubEnvLines(current, patch = {}) {
  const wanted = [];
  for (const [key, name] of Object.entries(HUB_ENV_KEYS)) {
    const value = patch[key];
    if (value === undefined || value === null || String(value) === "") continue;
    wanted.push([name, String(value)]);
  }
  const source = String(current ?? "");
  const lines = source === "" ? [] : source.split("\n");
  // 文件末尾的 "" （尾随换行留下的）不参与处理，最后统一补一个换行。
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  const body = lines.length ? [] : [...HUB_ENV_HEADER];
  const replaced = new Set();
  for (const line of lines) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    const target = match ? wanted.find(([name]) => name === match[1]) : null;
    if (!target) {
      body.push(line);
      continue;
    }
    if (replaced.has(target[0])) continue; // 重复键：只留第一处（改写它），后续同键行丢掉
    replaced.add(target[0]);
    body.push(`${target[0]}=${target[1]}`);
  }
  for (const [name, value] of wanted) {
    if (!replaced.has(name)) body.push(`${name}=${value}`);
  }
  return `${body.join("\n")}\n`;
}

/**
 * 删掉 hub.env 里某个键的生效行（保留注释与其他行、幂等）：`install --max-live reset` 用它
 * 把旧的 `PI_HUB_MAX_LIVE` 种子也一起清掉，否则 settings.json 删了、env 还在，用户会以为 reset 没生效。
 */
export function removeHubEnvKey(content, key) {
  const lines = String(content ?? "").split("\n");
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  const kept = lines.filter((line) => {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    return !(match && match[1] === key);
  });
  return kept.length ? `${kept.join("\n")}\n` : "";
}

/**
 * 把 hub.env 全文里的 `PI_HUB_TOTP_SECRET` 的值换成 `<redacted>`（T10 / E-T10-3）。
 * 只遮这一个键：注释行（`#PI_HUB_TOTP_SECRET=…`）与其余行原样保留，空值不算 secret。
 * @returns {{content:string, redacted:boolean}}
 */
export function redactHubEnvSecret(content) {
  let redacted = false;
  const lines = String(content ?? "")
    .split("\n")
    .map((line) => {
      const match = /^(\s*PI_HUB_TOTP_SECRET\s*=)(.*)$/.exec(line);
      if (!match) return line;
      const value = match[2].trim();
      if (!value || value === REDACTED_SECRET) return line;
      redacted = true;
      return `${match[1]}${REDACTED_SECRET}`;
    });
  return { content: lines.join("\n"), redacted };
}

/**
 * 从 hub.env 全文里读一个键的生效值（注释行不算）。`--totp` 判断「已有 secret」用它。
 */
export function readHubEnvValue(content, key) {
  for (const line of String(content ?? "").split("\n")) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (match && match[1] === key) return match[2].trim();
  }
  return null;
}

/**
 * 生成安装计划（不落盘、不调 systemctl）：
 *   { files: [{path,label,content,mode}], dir, hubEnv }
 */
export function planInstall({ env = process.env, node, entry, home, opts = {}, fsImpl = fs }) {
  const dir = opts.systemdDir ? path.resolve(opts.systemdDir) : unitDir(env);
  const unitName = opts.unitName ?? DEFAULT_UNIT_NAME;
  const files = [];
  const rendered = (name) =>
    renderUnit(readTemplate(name, { fsImpl }), { node, entry, home, configDir: opts.configDir, unitName });
  files.push({ label: serviceNameOf(unitName), path: path.join(dir, serviceNameOf(unitName)), content: rendered("pi-hub.service.in"), mode: 0o644 });
  const hubEnv = hubEnvLines(opts.currentHubEnv ?? "", {
    host: opts.host,
    port: opts.port,
    maxLive: opts.maxLive,
    totpSecret: opts.totpSecret,
    tlsCert: opts.tlsCert,
    tlsKey: opts.tlsKey,
    // 附件落盘根必须写在部署面：这里是 hub 与**它拉起的 pi 子进程**（liveSessionEnv 继承）共同的真源。
    // 优先级：用户 hub.env 里已有值 > 安装时显式传入 > 安装器环境变量 > 默认。
    // （已有值不覆盖：用户自定义过 uploads 根时，重跑 install 不能把它改回去。）
    uploadDir:
      readHubEnvValue(opts.currentHubEnv ?? "", "PI_HUB_UPLOAD_DIR") ??
      opts.uploadDir ??
      env.PI_HUB_UPLOAD_DIR ??
      path.join(home, ".cache", "pi-hub", "uploads"),
  });
  files.push({ label: HUB_ENV_NAME, path: hubEnvPath(opts.configDir), content: hubEnv, mode: 0o600 });
  return { files, dir, hubEnv };
}

/**
 * 幂等写盘：内容相同 = `SKIP(unchanged)`（不碰 mtime）；内容不同才写（按 plan 的 mode）。
 * 内容相同但权限不对（旧版 hub.env 是 0644 之类）→ 只 chmod，报告 `CHMOD`。
 * @returns {{path:string,label:string,status:"WROTE"|"SKIP(unchanged)"|"CHMOD",mode:number}[]}
 */
export function writePlan(plan, { fsImpl = fs } = {}) {
  const results = [];
  for (const file of plan.files) {
    let existing = null;
    let existingMode = null;
    try {
      existing = fsImpl.readFileSync(file.path, "utf8");
      existingMode = fsImpl.statSync(file.path).mode & 0o777;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    if (existing === file.content) {
      if (existingMode !== file.mode) {
        fsImpl.chmodSync(file.path, file.mode);
        results.push({ path: file.path, label: file.label, status: "CHMOD", mode: file.mode });
      } else {
        results.push({ path: file.path, label: file.label, status: "SKIP(unchanged)", mode: file.mode });
      }
      continue;
    }
    fsImpl.mkdirSync(path.dirname(file.path), { recursive: true });
    fsImpl.writeFileSync(file.path, file.content, { mode: file.mode });
    // writeFileSync 的 mode 只对新建文件生效；覆盖旧文件时必须显式收紧（hub.env 里可能有 secret）。
    fsImpl.chmodSync(file.path, file.mode);
    results.push({ path: file.path, label: file.label, status: "WROTE", mode: file.mode });
  }
  return results;
}

/**
 * 逐行 unified diff（LCS；默认 3 行上下文）：`--write-unit` 遇到已存在且内容不同的 unit 时打印差异。
 * 两份内容相同返回 ""。
 */
export function unifiedDiff(oldText, newText, { from = "a", to = "b", context = 3 } = {}) {
  const oldStr = String(oldText ?? "");
  const newStr = String(newText ?? "");
  if (oldStr === newStr) return "";
  const a = oldStr.split("\n");
  const b = newStr.split("\n");
  const n = a.length;
  const m = b.length;
  // dp[i][j] = a[i..] 与 b[j..] 的 LCS 长度
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  // ops: [" ", 行, 旧行号, 新行号]（行号是 0-based 的「已消耗行数」）
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push([" ", a[i], i, j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push(["-", a[i], i, j]);
      i += 1;
    } else {
      ops.push(["+", b[j], i, j]);
      j += 1;
    }
  }
  while (i < n) {
    ops.push(["-", a[i], i, j]);
    i += 1;
  }
  while (j < m) {
    ops.push(["+", b[j], i, j]);
    j += 1;
  }
  const changed = [];
  for (let k = 0; k < ops.length; k += 1) if (ops[k][0] !== " ") changed.push(k);
  const out = [`--- ${from}`, `+++ ${to}`];
  let idx = 0;
  while (idx < changed.length) {
    const first = changed[idx];
    const start = Math.max(0, first - context);
    let last = first;
    while (idx + 1 < changed.length && changed[idx + 1] - last <= context * 2 + 1) {
      idx += 1;
      last = changed[idx];
    }
    const end = Math.min(ops.length - 1, last + context);
    const slice = ops.slice(start, end + 1);
    const oldOps = slice.filter((op) => op[0] !== "+");
    const newOps = slice.filter((op) => op[0] !== "-");
    const oldStart = oldOps.length ? Math.min(...oldOps.map((op) => op[2])) + 1 : slice[0][2];
    const newStart = newOps.length ? Math.min(...newOps.map((op) => op[3])) + 1 : slice[0][3];
    out.push(`@@ -${oldStart},${oldOps.length} +${newStart},${newOps.length} @@`);
    for (const [kind, line] of slice) out.push(`${kind}${line}`);
    idx += 1;
  }
  return `${out.join("\n")}\n`;
}

/**
 * T10/M2 最小化安装：只处理**单个** unit 文件（零 systemctl）。
 *   - 不存在 ⇒ 写 unit（按 plan 的 0644）；
 *   - 已存在且内容相同 ⇒ 不重写（权限不符只 CHMOD）；
 *   - 已存在且内容不同 ⇒ **不覆盖**，改写 `<unit>.new`（内容相同则不重写，可重放）并给出 diff。
 * @returns {{status:"WROTE"|"CHMOD"|"SKIP(unchanged)"|"WROTE_NEW"|"SKIP_NEW(unchanged)", path:string, newPath:string|null, mode:number, diff:string|null}}
 */
export function writeUnitFile({ path: unitPath, content, mode = 0o644, fsImpl = fs } = {}) {
  let existing = null;
  let existingMode = null;
  try {
    existing = fsImpl.readFileSync(unitPath, "utf8");
    existingMode = fsImpl.statSync(unitPath).mode & 0o777;
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (existing === null) {
    fsImpl.mkdirSync(path.dirname(unitPath), { recursive: true });
    fsImpl.writeFileSync(unitPath, content, { mode });
    fsImpl.chmodSync(unitPath, mode);
    return { status: "WROTE", path: unitPath, newPath: null, mode, diff: null };
  }
  if (existing === content) {
    if (existingMode !== mode) {
      fsImpl.chmodSync(unitPath, mode);
      return { status: "CHMOD", path: unitPath, newPath: null, mode, diff: null };
    }
    return { status: "SKIP(unchanged)", path: unitPath, newPath: null, mode, diff: null };
  }
  const newPath = `${unitPath}.new`;
  const diff = unifiedDiff(existing, content, { from: unitPath, to: newPath });
  let existingNew = null;
  let existingNewMode = null;
  try {
    existingNew = fsImpl.readFileSync(newPath, "utf8");
    existingNewMode = fsImpl.statSync(newPath).mode & 0o777;
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (existingNew === content) {
    if (existingNewMode !== mode) fsImpl.chmodSync(newPath, mode);
    return { status: "SKIP_NEW(unchanged)", path: unitPath, newPath, mode, diff };
  }
  fsImpl.mkdirSync(path.dirname(newPath), { recursive: true });
  fsImpl.writeFileSync(newPath, content, { mode });
  fsImpl.chmodSync(newPath, mode);
  return { status: "WROTE_NEW", path: unitPath, newPath, mode, diff };
}

/**
 * 依次执行 systemctl --user 动作，每步 4 s 超时（系统级硬规则：外部命令不许无限等）。
 * @param {{runImpl?:Function, actions:{args:string[], label?:string}[]}} spec
 * @returns {Promise<{ok:boolean, results:{label:string,args:string[],ok:boolean,code:any,detail:string|null}[]}>}
 */
export async function applySystemctl({ runImpl = defaultRun, actions, timeout = SYSTEMCTL_TIMEOUT_MS } = {}) {
  const results = [];
  for (const action of actions) {
    const label = action.label ?? `systemctl --user ${action.args.join(" ")}`;
    const res = await runImpl("systemctl", ["--user", ...action.args], { timeout });
    const detail = res?.ok ? null : (res?.stderr || res?.stdout || "").trim().split("\n")[0] || `exit ${res?.code ?? "?"}`;
    results.push({ label, args: action.args, ok: Boolean(res?.ok), code: res?.code ?? null, detail });
    if (!res?.ok) return { ok: false, results };
  }
  return { ok: true, results };
}

/** `systemctl --user` 到底能不能用（属于 user manager 吗）。非 Linux / 没有 systemd 一律 usable:false。 */
export async function systemctlUsable({ runImpl = defaultRun, env = process.env, timeout = SYSTEMCTL_TIMEOUT_MS } = {}) {
  if (process.platform !== "linux") return { usable: false, reason: `非 Linux（${process.platform}），没有 systemd 用户单元` };
  if (env.PI_HUB_NO_SYSTEMD === "1") return { usable: false, reason: "PI_HUB_NO_SYSTEMD=1" };
  const res = await runImpl("systemctl", ["--user", "show-environment"], { timeout });
  if (res?.ok) return { usable: true, reason: null };
  const detail = (res?.stderr || res?.stdout || "").trim().split("\n")[0];
  return { usable: false, reason: detail || `systemctl --user 不可用（exit ${res?.code ?? "?"}）` };
}

/**
 * 开机自启还差的一步：`loginctl enable-linger` 需要 root，`install` **只提示、不自己 sudo**。
 * 读的是 `loginctl show-user <user> -p Linger`（`Linger=yes/no`）；读不到就 known:false。
 */
export async function lingerState({ runImpl = defaultRun, env = process.env, timeout = SYSTEMCTL_TIMEOUT_MS } = {}) {
  const user = env.USER || env.LOGNAME || os.userInfo().username;
  const res = await runImpl("loginctl", ["show-user", user, "-p", "Linger"], { timeout });
  const text = String(res?.stdout ?? "").trim();
  const match = /^Linger=(yes|no)$/m.exec(text);
  if (!res?.ok || !match) {
    return { user, known: false, enabled: false, reason: (res?.stderr || text).trim().split("\n")[0] || `exit ${res?.code ?? "?"}` };
  }
  return { user, known: true, enabled: match[1] === "yes", reason: null };
}

/**
 * 「装的时候到底发生了什么」——dry-run 打印这一份，真装时按同一顺序执行。
 * 顺序与 PLAN §4.2 的序列一致：daemon-reload → enable --now（已在跑只 enable）。
 */
export function installSteps({ dir, unitName = DEFAULT_UNIT_NAME, unitActive = false, restart = false } = {}) {
  const steps = [
    `写入 ${path.join(dir, serviceNameOf(unitName))}（0644）与 hub.env（0600）`,
    "systemctl --user daemon-reload",
    restart
      ? `systemctl --user restart ${unitName}（--restart：走 pi-hub restart 并等 /v1/health）`
      : unitActive
        ? `systemctl --user enable ${serviceNameOf(unitName)}（已在跑：只设开机自启，不动进程）`
        : `systemctl --user enable --now ${serviceNameOf(unitName)}`,
    "loginctl show-user $USER -p Linger（no 时提示 sudo loginctl enable-linger $USER）",
  ];
  return steps;
}

/**
 * T5 冻结后的手工单元步骤（只打印，不执行）：`install` 不再调 systemctl 变更共享 user 服务。
 * T10/M2：`writeUnit` 时第一步换成「写入单个 unit（已存在且不同则写 .new 不覆盖）」——仍然零 systemctl。
 */
export function manualInstallSteps({ dir, unitName = DEFAULT_UNIT_NAME, writeUnit = false } = {}) {
  const unitPath = path.join(dir, serviceNameOf(unitName));
  return [
    writeUnit
      ? `写入 ${unitPath}（0644；已存在且内容不同则写 ${unitPath}.new，不覆盖旧 unit）`
      : `把上面渲染好的 unit 正文手工写入 ${unitPath}（0644）`,
    "systemctl --user daemon-reload",
    `systemctl --user enable --now ${serviceNameOf(unitName)}`,
    "开机无人登录也要起：sudo loginctl enable-linger $USER（手工步骤）",
  ];
}

/** T5 冻结后的手工卸载步骤（只打印，不执行）：hub 不再删 unit、不再调 systemctl。 */
export function manualUninstallSteps({ dir, unitName = DEFAULT_UNIT_NAME } = {}) {
  return [
    `systemctl --user disable --now ${serviceNameOf(unitName)}`,
    `手工删除 ${path.join(dir, serviceNameOf(unitName))}`,
    "systemctl --user daemon-reload",
  ];
}

/** uninstall 要删的单元。 */
export const UNIT_FILES = [SERVICE_NAME];

/** 同 `UNIT_FILES`，但单元基本名可注入（`uninstall --unit <name>`）。 */
export function unitFilesOf(unitName = DEFAULT_UNIT_NAME) {
  return [serviceNameOf(unitName)];
}
