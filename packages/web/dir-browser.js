// 宿主目录浏览器公共底座（client-audit R1 W1-W3）：`cwd-picker.js`（单选回填）与
// `group-dir-picker.js`（分组工作区多选）都只能列 **hub 主机** 目录（`GET /v1/workspace?path=&list=1`），
// 这里只抽两边逐字复制的路径拼接/上溯/输入拆分、home 缓存、列目录请求与子目录过滤排序。
// DOM 结构与弹层交互各自保留（本轮不合并两个弹层的 UI），只共享这一份底层设施。
import { api } from "./net.js";
import { endpointPath } from "./protocol-path.js";

/** 子路径拼接：空父目录直接回子名；避免重复斜杠。 */
export function joinDir(dir, name) {
  if (!dir) return name;
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

/** 父目录：根或空返回 `/`；否则去掉尾斜杠后取最后一个 `/` 之前的部分。 */
export function parentDir(dir) {
  if (!dir || dir === "/") return "/";
  const trimmed = dir.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx <= 0) return "/";
  return trimmed.slice(0, idx);
}

/**
 * 把输入框文本拆成「要列哪一级目录」+「当前正在补全的前缀」。
 * `/home/x/p` → dir=`/home/x/`, prefix=`p`；`/home/x/` → dir=`/home/x/`, prefix=``；
 * 相对路径 `p` → dir=home + "/", prefix=`p`。
 */
export function splitInput(raw, home) {
  const value = String(raw ?? "");
  if (!value) return { dir: "", prefix: "" };
  if (value.endsWith("/")) return { dir: value, prefix: "" };
  const idx = value.lastIndexOf("/");
  if (idx < 0) return { dir: home ? (home.endsWith("/") ? home : `${home}/`) : "", prefix: value };
  return { dir: idx === 0 ? "/" : value.slice(0, idx + 1), prefix: value.slice(idx + 1) };
}

let homeDir = "";
let homeInflight = null;

/** 记录服务端回报的 home（`payload.home`），供两处 picker 共用。 */
export function rememberHome(home) {
  const value = String(home ?? "");
  if (value) homeDir = value;
  return homeDir;
}

/** 已缓存的 home（可能还没取过：返回空串）。 */
export function knownHome() {
  return homeDir;
}

/** 懒取一次服务端 home（`/` 的 list=1 响应里的 home/path），失败不缓存以便重试。 */
export async function ensureHome() {
  if (homeDir) return homeDir;
  if (homeInflight) return homeInflight;
  homeInflight = listHostDir("/")
    .then((res) => rememberHome(res?.home || res?.path) || "/")
    .catch(() => "/")
    .finally(() => {
      homeInflight = null;
    });
  return homeInflight;
}

/** 直接选择时总是校验；列表对账可复用本页结果，显式刷新时再查。只缓存成功应答。 */
const checkedDirs = new Map();
export async function statHostDir(path, { reuse = false } = {}) {
  if (reuse && checkedDirs.has(path)) return checkedDirs.get(path);
  const result = await api(`${endpointPath("workspace")}?path=${encodeURIComponent(path)}`);
  checkedDirs.set(result.path, result);
  return result;
}

/** 列主机一层目录：`GET /v1/workspace?path=<dir>&list=1`（网络/服务端错误原样抛给调用方）。 */
export async function listHostDir(dir) {
  const target = dir || "/";
  return api(`${endpointPath("workspace")}?path=${encodeURIComponent(target)}&list=1`);
}

/**
 * 一级子目录过滤 + 排序：只认 isDir、去掉 `.`/`..`、默认隐藏点开头、可按前缀过滤，按名 localeCompare。
 * `includeHidden` 为真时保留点开头（输入以 `.` 补全时用）。
 */
export function dirChildren(entries, { includeHidden = false, prefix = "" } = {}) {
  const needle = String(prefix ?? "");
  return (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry?.isDir && entry.name)
    .map((entry) => String(entry.name))
    .filter((name) => name !== "." && name !== "..")
    .filter((name) => includeHidden || !name.startsWith("."))
    .filter((name) => !needle || name.startsWith(needle))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({ name, isDir: true }));
}
