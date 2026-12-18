// usage.mjs —— 只读用量读数（给插件侧调度器算「今天已花」的薄接口）。
//
// 为什么放 hub：成本只在会话消息行的 `usage.cost.total` 里，读取会话库/文件是 hub 的事实面；
// 插件不该直读 hub 会话文件（耦合布局）。所以 hub 只暴露**读数**（GET /v1/usage），
// 阈值/配额判定留插件。口径与旧 boot-cost.mjs 完全同源（复用 costTodayByCwd）。
import fs from "node:fs";
import path from "node:path";
import { costTodayByCwd } from "./boot-cost.mjs";

export function localDateKey(ms = Date.now()) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function localDayStartMs(ms = Date.now()) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
}

export function realpathSafe(p, fsImpl = fs) {
  try {
    return fsImpl.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * 今日成本聚合（只读）。
 * @param {{rows?:any[], sinceMs?:number, only?:Set<string>|null, realpath?:(p:string)=>string, readFile?:any, nowMs?:number, log?:Function}} opts
 * @returns {{since:string,date:string,costUsd:number,sessions:number,unreadable:number,byCwd:Record<string,number>}}
 */
export function usageToday({
  rows = [],
  sinceMs = localDayStartMs(),
  only = null,
  realpath = realpathSafe,
  readFile = fs.readFileSync,
  nowMs = Date.now(),
  log = () => {},
} = {}) {
  const measured = costTodayByCwd({ sinceMs, rows, realpath, readFile, only, log });
  const byCwd = {};
  for (const key of [...measured.byCwd.keys()].sort()) {
    byCwd[key] = measured.byCwd.get(key);
  }
  return {
    since: new Date(sinceMs).toISOString(),
    date: localDateKey(sinceMs),
    costUsd: measured.costUsd,
    sessions: measured.sessions,
    unreadable: measured.unreadable,
    byCwd,
  };
}
