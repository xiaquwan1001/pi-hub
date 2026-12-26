#!/usr/bin/env node
/**
 * 插件契约的「装上的到底是哪一版」门（peek-mode-r1）：`pi-session-integrity/core` 与
 * `pi-mailbox/contract` 都要能被 hub 解析到，且导出面的语义没漂。
 *
 * 为什么要有这一条：hub 的 owner 判活 / 指针读取 / 信箱投递全部**委托**给这两个包
 * （`src/session-owner.mjs` 里没有第二份实现）。版本一漂，「活/死」与「投到哪」就悄悄换了口径，
 * 而单仓 checkout 里没人会去读 node_modules。
 *
 * 口径：
 *   - 三份插件契约包在 `package.json#devDependencies` 声明（T4 退回：不再是 hub 运行时依赖，不随发布安装），
 *     且声明不锁精确版本（`latest` / `*` / 范围符）；`dependencies` 不声明独立协议包/插件契约包
 *     （T6 / D5：协议已并入 `packages/protocol`，运行期零 npm 依赖）；
 *     装上（`node_modules`）的版本可解析；
 *   - `pi-session-integrity/core` 的 `CORE_API_VERSION` === `src/session-owner.mjs` 的 `REQUIRED_CORE_API`
 *     （= 3；当前发布版仍沿用这一版 peek-mode 契约）；
 *   - `pi-mailbox/contract` 导出 `mailboxRoot` / `writeMessage`，且 `PI_MAILBOX_DIR=~/x` 的 `~` 展开
 *     与 `$HOME` 同义（曾漏展开 ⇒ hub 写 `<cwd>/~/x`、插件读 `$HOME/x` = 静默丢信）；
 *   - 只用**子路径**导入：`pi-mailbox` 的根导出是 `index.ts`（ESM 直接 import 根会失败）。
 *
 * 不联网、不 spawn pi；`PI_MAILBOX_DIR` 指到一次性临时目录并在收尾删掉。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-plugin-core-"));
/** `~` 展开的落点必须真的是 `$HOME` 下面：用一个独一无二的名字，收尾删掉。 */
const HOME_SUBDIR = `pi-hub-plugin-core-${process.pid}`;
const HOME_MAILBOX = path.join(os.homedir(), HOME_SUBDIR);
/** contract 在 Windows 上把 `~/x` 展开成 `<HOME>/x`（分隔符混用）；按规范化路径比较，不绑死分隔符。 */
const samePath = (a, b) => path.normalize(String(a)) === path.normalize(String(b));

process.env.PI_HUB_CONFIG_DIR = path.join(TMP, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(TMP, "sessions");
process.env.PI_HUB_AGENT_DIR = path.join(TMP, "agent");
process.env.PI_MAILBOX_DIR = `~/${HOME_SUBDIR}`;
delete process.env.PI_AUTO_MAILBOX_DIR;

await import("./_isolate.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

try {
  // ---------- 1) 依赖声明不锁精确版本 + 装上的包可解析 ----------
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const readInstalled = (name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(ROOT, "node_modules", name, "package.json"), "utf8")).version;
    } catch {
      return null;
    }
  };
  const NON_PIN_SPEC = /^(?:latest|\*|>=|\^|~)/;
  const runtimeDeps = Object.keys(pkg.dependencies ?? {});
  check(
    "运行期 dependencies 不再声明独立协议包/三插件契约包（协议并入 packages/protocol，插件契约包降 devDependencies）",
    !runtimeDeps.some((name) => /protocol/i.test(name)) &&
      runtimeDeps.every((name) => !["pi-mailbox", "pi-session-integrity", "pi-auto-unattended"].includes(name)),
    JSON.stringify(runtimeDeps),
  );
  for (const name of ["pi-mailbox", "pi-session-integrity", "pi-auto-unattended", "pi-auto-boot"]) {
    const spec = String(pkg.devDependencies?.[name] ?? "");
    check(`${name}：package.json devDependencies 声明不锁精确版本（latest 或范围）`, NON_PIN_SPEC.test(spec), spec);
    const installed = readInstalled(name);
    check(`${name}：node_modules 可解析出版本（semver）`, /^\d+\.\d+\.\d+/.test(installed ?? ""), String(installed));
  }

  // ---------- 2) pi-session-integrity/core 契约版本 ----------
  const core = await import("pi-session-integrity/core");
  const { REQUIRED_CORE_API, CORE_STATUS, OWNER_TTL_MS } = await import("../src/session-owner.mjs");
  check("core：hub 认识的契约版本就是 3", REQUIRED_CORE_API === 3, String(REQUIRED_CORE_API));
  check("core：CORE_API_VERSION === REQUIRED_CORE_API（同一版才按它的字段判活）", core.CORE_API_VERSION === REQUIRED_CORE_API, String(core.CORE_API_VERSION));
  check("core：hub 侧解析成功（不是退化到 CLI 兜底）", CORE_STATUS === "ok", CORE_STATUS);
  check("core：DEFAULT_TTL_MS 就是 hub 的 OWNER_TTL_MS（只增不改的口径）", OWNER_TTL_MS === core.DEFAULT_TTL_MS, `${OWNER_TTL_MS}/${core.DEFAULT_TTL_MS}`);
  for (const fn of ["ownerPath", "ownersDir", "sessionKey", "canonicalSessionPath", "procStartTime", "ownerAlive"]) {
    check(`core：导出 ${fn}()` , typeof core[fn] === "function");
  }

  // ---------- 2b) pi-auto-unattended/contract：判活契约（parked） ----------
  const autoContract = await import("pi-auto-unattended/contract");
  const { REQUIRED_AUTO_CONTRACT_VERSION, SUPPORTED_AUTO_CONTRACT_VERSIONS, AUTO_STATUS } = await import("../src/auto-status.mjs");
  check(
    "auto contract：AUTO_API_VERSION ∈ hub 支持表（v1/v2/v3/v4）且最小 REQUIRED 仍为 1",
    SUPPORTED_AUTO_CONTRACT_VERSIONS.includes(autoContract.AUTO_API_VERSION) &&
      REQUIRED_AUTO_CONTRACT_VERSION === 1 &&
      autoContract.AUTO_API_VERSION === 4,
    String(autoContract.AUTO_API_VERSION),
  );
  check("auto contract：hub 侧解析成功（不是退化 fail-open）", AUTO_STATUS === "ok", AUTO_STATUS);
  check(
    "auto contract：导出 describeSession/sessionParked 且无 pid fail-open",
    typeof autoContract.describeSession === "function" &&
      typeof autoContract.sessionParked === "function" &&
      autoContract.describeSession({ pid: null }).parked === false &&
      autoContract.describeSession({ pid: 1, sessionId: "x", cwd: "/no/such" }).parked === false,
  );

  // ---------- 2c) pi-auto-boot/contract：boot 读写/校验出口（T9 薄调用） ----------
  const bootContract = await import("pi-auto-boot/contract");
  const { CONTRACT_STATUSES: bootContractStatuses } = await import("../src/plugin-boundary/contracts.mjs");
  check(
    "boot contract：导出 readBootList/saveBootList/readBootInbox/saveBootInbox/validateBootList",
    ["readBootList", "saveBootList", "readBootInbox", "saveBootInbox", "validateBootList"].every((fn) => typeof bootContract[fn] === "function"),
  );
  check("boot contract：hub 边界解析成功（CONTRACT_STATUSES.boot=ok）", bootContractStatuses.boot === "ok", bootContractStatuses.boot);

  // ---------- 3) pi-mailbox/contract：导出面 + `~` 展开 ----------
  const contract = await import("pi-mailbox/contract");
  check("mailbox contract：mailboxRoot / writeMessage 都在", typeof contract.mailboxRoot === "function" && typeof contract.writeMessage === "function");
  // hub 只消费这两个导出（`src/session-owner.mjs:31` 的 import）；当前发布版（0.14.0 起）的 MAILBOX_API_VERSION 仍为 2 ⇒ 抬版本不换口径。
  check(
    "mailbox contract：MAILBOX_API_VERSION === 2（hub 消费面不变：mailboxRoot / writeMessage）",
    contract.MAILBOX_API_VERSION === 2 && contract.CONTRACT_VERSION === 2,
    String(contract.MAILBOX_API_VERSION),
  );
  check(
    "mailbox contract：PI_MAILBOX_DIR=~/x ⇒ $HOME/x（不是 <cwd>/~/x）",
    samePath(contract.mailboxRoot({ PI_MAILBOX_DIR: "~/x" }), path.join(os.homedir(), "x")),
    contract.mailboxRoot({ PI_MAILBOX_DIR: "~/x" }),
  );
  // 旧 env 别名 PI_AUTO_MAILBOX_DIR 已随 pi-mailbox 0.15.0 移除：现行 latest 只认 PI_MAILBOX_DIR，
  // 其余落到缺省 ~/.pi/agent/mailbox。
  check(
    "mailbox contract：PI_MAILBOX_DIR 优先，旧别名不再生效，缺省 ~/.pi/agent/mailbox",
    samePath(contract.mailboxRoot({ PI_MAILBOX_DIR: "~/x", PI_AUTO_MAILBOX_DIR: "~/y" }), path.join(os.homedir(), "x")) &&
      samePath(contract.mailboxRoot({}), path.join(os.homedir(), ".pi", "agent", "mailbox")),
    contract.mailboxRoot({}),
  );

  // ---------- 4) hub 的投递真的落在契约解析出来的根下 ----------
  const { mailboxRoot, sendMailboxMessage } = await import("../src/session-owner.mjs");
  check("hub 侧 mailboxRoot 就是 contract 的那一个（不是副本）", mailboxRoot === contract.mailboxRoot);
  check("hub 侧按环境解析 ⇒ $HOME/<子目录>（PI_MAILBOX_DIR 生效）", samePath(mailboxRoot(), HOME_MAILBOX), mailboxRoot());
  const pid = 424242;
  const written = sendMailboxMessage({ pid, text: "契约探针", deliverAs: "steer", root: mailboxRoot() });
  check("sendMailboxMessage：落盘在 <root>/inbox/<pid>/ 下", written.startsWith(path.join(HOME_MAILBOX, "inbox", String(pid))), written);
  const payload = JSON.parse(fs.readFileSync(written, "utf8"));
  check(
    "投递件字段表与契约一致（text / from / deliverAs / ts / expiresAt）",
    payload.text === "契约探针" && payload.from === "pi-hub" && payload.deliverAs === "steer" &&
      Number.isFinite(Date.parse(payload.ts)) && Date.parse(payload.expiresAt) > Date.parse(payload.ts),
    JSON.stringify(payload),
  );
} finally {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(HOME_MAILBOX, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log(failures === 0 ? "PLUGIN-CORE-API: OK" : `PLUGIN-CORE-API: ${failures} FAILURE(S)`);
assert.equal(failures, 0);
