// 交接血缘（`parentId` / `handedOffTo`）的唯一真源：内存表 + `handoffs.json`（0600）。
//
// 为什么要落盘：会话行上的 `parentId`/`handedOffTo` 是给客户端串「谁交棒给谁」用的；
// hub 重启很常见（`pi-hub restart`、开机），只在内存里的话链接就断了，页面上会出现
// 「有两个会话但看不出关系」的假象。文件很小（每个交接一行），坏文件一律当空表（不阻塞启动）。
//
// 语义边界（与 pi-plugins 的约定）：这是 **hub 自己的血缘**，不写 pi 会话头的 `parentSession`
// （pi CLI 没有 `--parent-session`，只有 TUI 的 `newSession({parentSession})` 会写；事后补写头
// 会和 pi 的并发写打架，所以不做）。导出/分享出去的会话文件里看不到这两个字段。
import fs from "node:fs";
import path from "node:path";
import { CONFIG_DIR } from "./config.mjs";

const FILE = path.join(CONFIG_DIR, "handoffs.json");
/** 上限：防止长期运行/坏数据把文件涨到没法解析（超出只保留最近的 N 条）。 */
const MAX_ENTRIES = 2000;

/** @type {Map<string, {parentId: string|null, at: string}>} id -> {parentId, at} */
let childToParent = new Map();
/** @type {Map<string, {handedOffTo: string|null, at: string}>} */
let parentToChild = new Map();
let loaded = false;

function load() {
  if (loaded) return;
  loaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, "utf8"));
    for (const [id, rec] of Object.entries(raw?.links ?? {})) {
      if (!rec || typeof rec !== "object") continue;
      if (typeof rec.parentId === "string") childToParent.set(id, { parentId: rec.parentId, at: rec.at ?? "" });
      if (typeof rec.childId === "string") parentToChild.set(id, { handedOffTo: rec.childId, at: rec.at ?? "" });
    }
  } catch {
    // 不存在/坏 JSON/权限都不影响主流程：血缘只用于展示
  }
}

function save() {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    const links = {};
    for (const [id, rec] of childToParent) links[id] = { parentId: rec.parentId, at: rec.at };
    for (const [id, rec] of parentToChild) links[id] = { handedOffTo: rec.handedOffTo, at: rec.at };
    const tmp = `${FILE}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, links }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, FILE);
    try {
      fs.chmodSync(FILE, 0o600);
    } catch {
      /* 文件系统不支持 chmod（如某些网络盘）：不阻塞 */
    }
  } catch {
    // 写不进去就只留内存；不把「血缘查不到」升级成会话操作失败
  }
}

/** 清空（测试用：临时 CONFIG_DIR 之间不互相污染；生产不调用）。 */
export function resetHandoffLineage() {
  childToParent = new Map();
  parentToChild = new Map();
  loaded = true;
}

/** 记录一次交接：`oldId -> newId`。同 id 重复交接只保留最后一条（最新一次）。 */
export function linkHandoff(oldId, newId) {
  if (typeof oldId !== "string" || !oldId || typeof newId !== "string" || !newId) return;
  load();
  const at = new Date().toISOString();
  childToParent.set(newId, { parentId: oldId, at });
  parentToChild.set(oldId, { handedOffTo: newId, at });
  if (childToParent.size + parentToChild.size > MAX_ENTRIES) {
    const oldest = [...childToParent.entries()].sort((a, b) => String(a[1].at).localeCompare(String(b[1].at)))[0];
    if (oldest) childToParent.delete(oldest[0]);
  }
  save();
}

/** 这条会话是从哪条交接出来的（没有则 null）。 */
export function parentOf(id) {
  load();
  return childToParent.get(id)?.parentId ?? null;
}

/** 这条会话交棒给了谁（没有则 null）。 */
export function handedOffTo(id) {
  load();
  return parentToChild.get(id)?.handedOffTo ?? null;
}

/**
 * 会话行上的血缘字段（只增字段，老客户端忽略）。
 * **只有存在时才出现**：没有血缘的行不加两个 `null` 键，保持既有行形状不变。
 * @param {string} id
 * @returns {{parentId?:string, handedOffTo?:string}}
 */
export function lineageFields(id) {
  const out = {};
  const parent = parentOf(id);
  if (parent) out.parentId = parent;
  const child = handedOffTo(id);
  if (child) out.handedOffTo = child;
  return out;
}
