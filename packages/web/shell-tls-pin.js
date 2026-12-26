// 主机 TLS pin 的 web 侧最小接线（T7 切换前置 / L3-2）：薄壳 WebView 没有证书固定 API，pin 唯一真源在
// 壳侧（`PiHubNative.tlsPins/setTlsPins`，按 host 存 SharedPreferences）。设置弹层只开一行零新增 A12 锚点的
// 入口（`settings-tlspin-input` + form `submit` / `change`，不放 `<button>`；见 EVAL-2026-12-26 §E-T7-1）：
//   - 存储：`state.js#STORE_KEYS.tlsPins`（localStorage `pihub.tlsPins`，host → pin 列表 JSON，与其它设置偏好同址）；
//   - 消费：`syncTlsPinsToShell()`（boot 时调一次）把每个主机的 pin 推给薄壳 `setTlsPins`；
//   - 写入：`setHostTlsPins(host, pins)` 写存储并立即同步给桥；`bindTlsPinSettings()` 把设置行接到它；
//     清空输入框后回车/失焦 = `setHostTlsPins(host, "")` 删 pin（防 pin 配错 fail-closed 自锁）。
// 无桥（浏览器直连）时只是静默忽略（浏览器本来就没有证书固定能力，行为与改动前一致）。
// pin 写法归一/校验权威在壳侧 `TlsPin.kt`；这里只做 trim/去空/去重，不复制一份归一逻辑。

import { $, STORE_KEYS, store, unstore } from "./state.js";
import { shellHasMethod, shellSetTlsPins, shellTlsPins } from "./platform-shell.js";
import { t } from "./i18n.js";
import { toast } from "./net.js";

/** host → 小写 host（薄壳按小写 host 查 pin）；空串返回 ""。 */
function normalizeHost(host) {
  return String(host ?? "").trim().toLowerCase();
}

/** pin 列表归一：逗号分隔串或数组 → trim / 去空 / 去重（不动 fingerprint 本身的大小写与写法）。 */
export function normalizePinList(pins) {
  const list = Array.isArray(pins) ? pins : String(pins ?? "").split(",");
  const out = [];
  for (const item of list) {
    const pin = String(item ?? "").trim();
    if (pin && !out.includes(pin)) out.push(pin);
  }
  return out;
}

/** localStorage 里的 pin 表（坏 JSON 当空表：一条坏数据不该让启动崩）。 */
function readPinMap() {
  try {
    const parsed = JSON.parse(store(STORE_KEYS.tlsPins) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out = {};
    for (const [host, pins] of Object.entries(parsed)) {
      const key = normalizeHost(host);
      const list = normalizePinList(pins);
      if (key && list.length) out[key] = list;
    }
    return out;
  } catch {
    return {};
  }
}

function writePinMap(map) {
  if (Object.keys(map).length) store(STORE_KEYS.tlsPins, JSON.stringify(map));
  else unstore(STORE_KEYS.tlsPins);
}

/** 某主机在 web 设置存储里登记的 pin 列表（无记录返回空数组）。 */
export function tlsPinsFor(host) {
  const key = normalizeHost(host);
  if (!key) return [];
  return [...(readPinMap()[key] ?? [])];
}

/**
 * 把设置存储里登记的主机 pin 推给薄壳（boot 时调一次）。
 * 返回是否真的推给了桥：无桥 / 桥缺 `setTlsPins` ⇒ false（静默忽略，浏览器行为不变）。
 */
export function syncTlsPinsToShell() {
  if (!shellHasMethod("setTlsPins")) return false;
  const map = readPinMap();
  for (const [host, pins] of Object.entries(map)) shellSetTlsPins(host, pins.join(","));
  return Object.keys(map).length > 0;
}

/**
 * 写某主机的 pin（空列表=清空）：先落设置存储，再有桥就同步并读回壳侧现值。
 * 返回 `{host, pins, shellSynced, shellPins}`：`shellSynced=false` / `shellPins=null` 表示无桥（浏览器）。
 */
export function setHostTlsPins(host, pins) {
  const key = normalizeHost(host);
  if (!key) return null;
  const list = normalizePinList(pins);
  const map = readPinMap();
  if (list.length) map[key] = list;
  else delete map[key];
  writePinMap(map);
  const shellSynced = shellHasMethod("setTlsPins") ? shellSetTlsPins(key, list.join(",")) : false;
  const shellPins = shellHasMethod("tlsPins") ? shellTlsPins(key) : null;
  return { host: key, pins: list, shellSynced, shellPins };
}

/**
 * 设置弹层那一行（E-T7-1）接线：form `submit` + input `change`/`focus`（不新增 click 监听 ⇒ A12 入口锚点不增）。
 * host = 当前页面 `location.host`；保存空值即删除该主机 pin（清空入口）。
 */
export function bindTlsPinSettings() {
  const form = $("settings-tlspin-form");
  const input = $("settings-tlspin-input");
  if (!form || !input) return;
  const hint = $("settings-tlspin-hint");
  const host = () => normalizeHost(typeof location !== "undefined" && location.host ? location.host : "");
  const sync = () => {
    const key = host();
    input.value = key ? tlsPinsFor(key).join(", ") : "";
    if (hint) hint.textContent = t("shell.tlsPinHint", { host: key || "?" });
  };
  const save = () => {
    const key = host();
    if (!key) return;
    const res = setHostTlsPins(key, input.value);
    if (!res) return;
    sync();
    toast(res.pins.length ? t("shell.tlsPinSaved", { host: res.host }) : t("shell.tlsPinCleared", { host: res.host }));
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    save();
  });
  input.addEventListener("change", save);
  input.addEventListener("focus", sync);
  sync();
}
