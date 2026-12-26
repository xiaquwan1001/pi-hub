// 剪贴板统一入口（multiplatform-adapt-r1 W-2）：安全上下文优先原生 API，非安全上下文回退 execCommand。
//
// 为什么：web 的默认用法是 `http://<局域网 IP>:6768/`（非安全上下文），此时 `navigator.clipboard` 是
// `undefined`，各处直接 `await navigator.clipboard.writeText(...)` 会抛 TypeError，用户只看到「复制失败」。
// 这里只统一「写剪贴板并给 boolean 结果」：成功/失败 toast 文案与调用方原有 i18n 键都不变。

/** 非安全上下文降级：离屏 textarea + select() + document.execCommand("copy")；成功返回 true。 */
function legacyCopy(value) {
  const doc = typeof document !== "undefined" ? document : null;
  if (!doc || typeof doc.execCommand !== "function" || !doc.body) return false;
  const area = doc.createElement("textarea");
  area.value = value;
  area.setAttribute("readonly", "");
  area.setAttribute("aria-hidden", "true");
  area.style.position = "fixed";
  area.style.top = "-1000px";
  area.style.opacity = "0";
  doc.body.append(area);
  try {
    area.select?.();
    area.setSelectionRange?.(0, value.length);
    return doc.execCommand("copy") === true;
  } catch {
    return false;
  } finally {
    area.remove?.();
  }
}

/** 写剪贴板：secure context 走 navigator.clipboard.writeText，不可用/被拒时回退 legacyCopy。 */
export async function copyText(text) {
  const value = String(text ?? "");
  const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  if (clip && typeof clip.writeText === "function") {
    try {
      await clip.writeText(value);
      return true;
    } catch {
      // 权限被拒 / 文档失焦：继续走 execCommand 兜底
    }
  }
  return legacyCopy(value);
}
