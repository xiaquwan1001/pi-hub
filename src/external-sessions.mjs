// external-sessions.mjs —— 识别「外部主人正在写」的会话（桌面 TUI / taskboard headless / peer CLI）。
//
// 为什么需要：hub 的 registry 只包含自己 spawn 的 LiveSession 和已 attach 的 AttachedSession。
// 桌面/外部 CLI 起的 pi 进程不在 registry 里，但会在 session-integrity owners/ 写活指针；
// 列表以前只看 registry ⇒ 这些正在生成中的会话显示成非 live（甚至挂「不活跃」徽标），
// 点进去才触发 attach 变实时。这里只读 owner 指针（判活走 session-owner 的唯一口径），
// 不 attach、不 spawn、不写盘。
import fs from "node:fs";
import path from "node:path";
import { AGENT_DIR } from "./config.mjs";
import { canonicalSessionPath, ownerMode, ownersDir, readOwner } from "./session-owner.mjs";
import { hasIntegrityCore } from "./plugin-boundary/contracts.mjs";

const OWNER_FILE_RE = /\.owner\.json$/;

/** 从会话文件名 `<timestamp>_<id>.jsonl` 取 id（与 sessions-index 的兜底口径一致）。 */
function idFromSessionFile(file) {
  const base = path.basename(String(file ?? ""), ".jsonl");
  const idx = base.lastIndexOf("_");
  const id = (idx >= 0 ? base.slice(idx + 1) : base).trim();
  return id || null;
}

/**
 * 扫 owners/ 目录，返回「活着的外部写者」索引：`Map<canonicalSessionFile, {id,file,pid,cwd,updatedAt}>`。
 * 只认 mode=owner（`viewer` 只是另一处打开着，不算活跃写者）；读坏/缺 core/目录不存在一律空表，不抛。
 * @param {{agentDir?:string, selfPid?:number}} [opts]
 */
export function externalLiveOwners({ agentDir = AGENT_DIR, selfPid = process.pid } = {}) {
  /** @type {Map<string, {id:string,file:string,pid:number,cwd:string,updatedAt:string|null}>} */
  const owners = new Map();
  if (!hasIntegrityCore()) return owners;
  let dir;
  try {
    dir = ownersDir(agentDir);
  } catch {
    return owners;
  }
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return owners;
  }
  for (const name of names) {
    if (!OWNER_FILE_RE.test(name)) continue;
    let rec;
    try {
      rec = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    } catch {
      continue;
    }
    const sessionFile = typeof rec?.sessionFile === "string" ? rec.sessionFile.trim() : "";
    if (!sessionFile || !path.isAbsolute(sessionFile) || !sessionFile.endsWith(".jsonl")) continue;
    let canonical;
    try {
      canonical = canonicalSessionPath(sessionFile);
    } catch {
      continue;
    }
    try {
      if (!fs.statSync(canonical).isFile()) continue;
    } catch {
      continue;
    }
    const state = readOwner(canonical, { agentDir, selfPid });
    if (!state.alive || !state.owner) continue;
    if (ownerMode(state.owner) !== "owner") continue;
    const id = idFromSessionFile(canonical);
    if (!id) continue;
    const entry = {
      id,
      file: canonical,
      pid: state.owner.pid,
      cwd: typeof state.owner.cwd === "string" ? state.owner.cwd : "",
      updatedAt: typeof state.owner.updatedAt === "string" ? state.owner.updatedAt : null,
    };
    owners.set(path.resolve(canonical), entry);
    // 指针里的 sessionFile 可能不是规范路径（软链等）：两个键都留，调用方按 entry.file 查得快。
    owners.set(path.resolve(sessionFile), entry);
  }
  return owners;
}
