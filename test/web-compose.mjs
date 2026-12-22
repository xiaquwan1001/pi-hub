#!/usr/bin/env node
// web/compose.js 的单测（纯逻辑，不启浏览器）：贴底判定（F8）与草稿键（F7）。
// 每组断言都带一条「坏样本」：把旧行为写回来必须红，证明断言真在钉行为。
import {
  DRAFT_STORAGE_PREFIX,
  PIN_BOTTOM_THRESHOLD,
  attachmentsFor,
  draftCwdOfKey,
  draftKeyOf,
  draftStorageKey,
  dropAttachmentsKey,
  hasAttachments,
  isPinned,
  withAttachments,
} from "../../pi-hub-web/compose.js";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------- F8：贴底判定 ----------
const metrics = (scrollHeight, scrollTop, clientHeight) => ({ scrollHeight, scrollTop, clientHeight });

check("阈值是 32px（与安卓 Ui 的 offset<32 对齐）", PIN_BOTTOM_THRESHOLD === 32);
check("完全贴底（差 0）算贴底", isPinned(metrics(1000, 600, 400)) === true);
check("差 31px 仍算贴底（阈值内）", isPinned(metrics(1000, 569, 400)) === true);
check("差 32px 不算贴底（阈值外，边界闭合）", isPinned(metrics(1000, 568, 400)) === false);
check("上滑一整屏不算贴底", isPinned(metrics(3000, 100, 400)) === false);
check("内容比视口短（差值为负）算贴底", isPinned(metrics(200, 0, 400)) === true);
check("量不到容器时按贴底处理（首帧还没布局）", isPinned(null) === true && isPinned(undefined) === true);

// 坏样本 1：旧阈值 60（R9 及以前）——比新版宽松 28px，用户上滑半行也会被拽底。
const oldThreshold60 = (m) => m.scrollHeight - m.scrollTop - m.clientHeight < 60;
const nearBottom45 = metrics(1000, 555, 400); // 差 45px
check(
  "坏样本：阈值 60 会把差 45px 当贴底，新版必须判 false",
  oldThreshold60(nearBottom45) === true && isPinned(nearBottom45) === false,
);

// 坏样本 2：无条件跟随（旧 `scrollToBottom()` 不看位置）——上方阅读会被流式输出冲刷。
const alwaysPinned = () => true;
const readingUp = metrics(3000, 100, 400);
check(
  "坏样本：无条件跟随会拽读上文的用户，新版必须判 false",
  alwaysPinned(readingUp) === true && isPinned(readingUp) === false,
);

// 坏样本 3：永远不跟随（收缩成 false）——发送后不贴底也要红。
check("坏样本：永不跟随会连发送后都不贴底", isPinned(metrics(1000, 600, 400)) === true);

// ---------- F7：草稿键 ----------
check("会话草稿键 = 会话 id", draftKeyOf("abc123", "/home/me/p") === "abc123");
check("会话键不看 cwd（同一会话不同 cwd 展示也是同一份草稿）", draftKeyOf("abc123", "/other") === "abc123");
check("新会话窗口键 = n:<cwd>", draftKeyOf(null, "/home/me/p") === "n:/home/me/p");
check("空 cwd 也有一份兜底草稿（空项目/空会话的新开窗口）", draftKeyOf(null, "") === "n:" && draftKeyOf(undefined, undefined) === "n:");
check("数字 id 也当会话键", draftKeyOf(42, "/x") === "42");
check("新会话键还原 cwd（发送以它为准）", draftCwdOfKey("n:/home/me/p") === "/home/me/p");
check("会话键/空窗口不还原假 cwd", draftCwdOfKey("session-a") === "" && draftCwdOfKey("n:") === "" && draftCwdOfKey(null) === "");

const a = draftKeyOf("session-a", "/home/me/p");
const b = draftKeyOf("session-b", "/home/me/p");
const newP = draftKeyOf(null, "/home/me/p");
const newQ = draftKeyOf(null, "/home/me/q");
check("同一 cwd 的两个会话草稿不串", a !== b);
check("同一 cwd 的两个新窗口共用一份草稿", newP === draftKeyOf(null, "/home/me/p"));
check("不同 cwd 的新窗口草稿不串", newP !== newQ);
check("会话草稿与新窗口草稿不串", a !== newP);

// 坏样本 4：「去掉草稿键」（所有窗口共用一份草稿）——切会话就串字。
const noKey = () => "draft";
check(
  "坏样本：不分键时两个会话共用一个键（会串字）",
  noKey(a) === noKey(b) && a !== b,
);

check(
  "localStorage 键带 pihub.draft. 前缀且与键一一对应",
  DRAFT_STORAGE_PREFIX === "pihub.draft." && draftStorageKey(a) === `pihub.draft.${a}`,
);
check("新窗口的存储键不与旧格式/别名冲突", draftStorageKey(newP) !== draftStorageKey(a));

// ---------- ui-r19 R1：附件按草稿键隔离（与安卓 Attachments.kt 同口径） ----------
const img = (n) => ({ type: "image", mimeType: "image/jpeg", data: `d${n}` });
const doc = (n) => ({ name: `f${n}.pdf`, path: `/tmp/up/f${n}.pdf` });

check("空表读任何键都是空视图（不是 undefined，调用方不用判空）", hasAttachments(attachmentsFor(new Map(), a)) === false);
let buf = withAttachments(new Map(), a, { images: [img(1), img(2)], docs: [doc(1)] });
buf = withAttachments(buf, b, { images: [], docs: [doc(9)] });
check("A 的附件不出现在 B 的键上", attachmentsFor(buf, a).images.length === 2 && attachmentsFor(buf, a).docs.length === 1);
check("B 只有自己那一份", attachmentsFor(buf, b).images.length === 0 && attachmentsFor(buf, b).docs[0].path === "/tmp/up/f9.pdf");
check("没写过的键读空", hasAttachments(attachmentsFor(buf, "s:没有这个会话")) === false);

const sameKeyAgain = withAttachments(buf, b, attachmentsFor(buf, b).docs.length ? { images: [], docs: [] } : { images: [], docs: [] });
check("写空视图 = 删键，不留空条目", !sameKeyAgain.has(b) && sameKeyAgain.has(a));
check("写空视图不动别的键（切走再切回 A 还在）", attachmentsFor(sameKeyAgain, a).images.length === 2);

check("删 A 只清 A 那条，B 原样", !dropAttachmentsKey(buf, a).has(a) && dropAttachmentsKey(buf, a).has(b));
check("入参不被改（表按不可变处理）", buf.has(a) && buf.has(b) && attachmentsFor(buf, a).images.length === 2);

// 坏样本 5：所有会话共用一张全局附件表（ui-r19 之前的实现）——切会话就把 A 的文件带到 B。
const globalAttachments = { images: [img(1)], docs: [doc(1)] };
check(
  "坏样本：全局一份附件表时 B 也能看到 A 的图（新版必须隔离）",
  hasAttachments(globalAttachments) === true && hasAttachments(attachmentsFor(withAttachments(new Map(), b, { images: [], docs: [] }), b)) === false,
);

// 坏样本 6：键不看会话（按 cwd 分）——同项目的两个会话会串文件。
const byCwdKey = () => "/home/me/p";
check(
  "坏样本：按 cwd 分附件时 A/B 同键（会串），新版必须按会话",
  byCwdKey(a) === byCwdKey(b) && a !== b && draftKeyOf(null, "/home/me/p") !== a,
);

console.log(failures ? `\nWEB-COMPOSE: FAIL (${failures})` : "\nWEB-COMPOSE: OK");
process.exit(failures ? 1 : 0);
