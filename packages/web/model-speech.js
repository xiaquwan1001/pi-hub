// 自动朗读偏好（dual-client-align-r2 B-13 / R2-03；U2=A web 补）。
// 纯叶：不碰 DOM/localStorage，只做偏好解码与持久化键契约；读写由调用方（messages.js 自动朗读、设置面 toggle）。
"use strict";

/** 自动朗读偏好持久化键（与安卓 prefs autoRead 同语义；值 `"1"` 开 / `"0"` 关）。 */
export const AUTO_READ_STORE_KEY = "pihub.autoRead";

/**
 * 自动朗读是否开启（B-13）：解码持久化形态（`true` / `"1"` / `1` / `"true"` ⇒ 开）；
 * 其余（`false` / `"0"` / 空 / 坏值）一律关（默认关，老用户不被打扰）。
 * @param {any} pref 持久化值或布尔
 * @returns {boolean}
 */
export function shouldAutoRead(pref) {
  return pref === true || pref === 1 || pref === "1" || pref === "true";
}

/**
 * 布尔偏好 → 持久化值（`"1"` / `"0"`）；写 localStorage 由调用方做。
 * @param {boolean} enabled
 * @returns {"1"|"0"}
 */
export function encodeAutoReadPref(enabled) {
  return enabled === true ? "1" : "0";
}
