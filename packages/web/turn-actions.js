// 每轮回答末尾的操作行（copy/speak/usage/fork/rewind）挂载与状态同步。
// 从 messages.js 拆出（web-modules S2 800 行余量耗尽，P2-4）；messages.js 转出 syncTurnActions 保持原导入面。

import { state } from "./state.js";
import { turnTails } from "./model.js";
import { turnActionRewindLabel } from "./model-view.js";
import { t } from "./i18n.js";
import { iconSvg } from "./message-icons.js";
import { shellUiActive } from "./platform-shell.js";

let runMsgAction;

/** 由 app.js 装配（messages.link 转发）：按键点击回调 runMsgAction(act, item)。 */
export function linkTurnActions(deps) {
  ({ runMsgAction } = deps);
}

/** 每轮回答末尾的直达按键（对齐安卓 ReplyQuickActions）：分叉/回滚只在这里出现；键序同安卓。
 * 文案函数而非常量：语言切换后重建按键时取当前 locale 的文案。 */
function turnActionDefs() {
  return [
    { act: "copy", icon: "content-copy", label: t("messages.turnCopy"), title: t("messages.turnCopyTitle") },
    { act: "speak", icon: "volume-up", label: t("messages.turnSpeak"), title: t("messages.turnSpeakTitle") },
    { act: "usage", icon: "query-stats", label: t("messages.turnUsage"), title: t("messages.turnUsageTitle") },
    { act: "fork", icon: "call-split", label: t("messages.turnFork"), title: t("messages.turnForkTitle") },
    { act: "rewind", icon: "edit", label: t("messages.turnRewind"), title: t("messages.turnRewindTitle") },
  ];
}

export function syncTurnActions() {
  const tails = turnTails(state.items, { streaming: state.streaming });
  const byReply = new Map(tails.map((tail) => [tail.reply, tail]));
  for (const item of state.items) {
    const refs = item.refs;
    if (item.role !== "assistant" || !refs) continue;
    const tail = byReply.get(item);
    if (!tail) {
      if (refs.actions) {
        refs.actions.remove();
        refs.actions = null;
      }
      continue;
    }
    if (!refs.actions) {
      const row = document.createElement("div");
      row.className = "turn-actions";
      row.setAttribute("role", "group");
      row.setAttribute("aria-label", t("messages.turnActionsAria"));
      for (const def of turnActionDefs()) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.act = def.act;
        btn.innerHTML = iconSvg(def.icon);
        btn.title = def.title;
        btn.setAttribute("aria-label", def.label);
        btn.addEventListener("click", () => runMsgAction(def.act, item));
        row.append(btn);
      }
      // P1-2：薄壳补回旧端第 6 键「转发」（复用既有 share 能力；只读子代理页不跑 syncTurnActions，不会露出写入口）。
      if (shellUiActive()) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.act = "share";
        btn.innerHTML = iconSvg("share");
        btn.title = t("messages.turnShareTitle");
        btn.setAttribute("aria-label", t("messages.turnShare"));
        // 按下只保留焦点；到 click 再进入多选，否则 #messages 捕获同一次 click 会反选刚选中的轮。
        btn.addEventListener("pointerdown", (event) => event.preventDefault());
        btn.addEventListener("click", () => { runMsgAction("share", item); });
        row.append(btn);
      }
      refs.actions = row;
      item.el.append(row);
    }
    // 正文为空（abort 空回答 / 只跑了工具）时复制与朗读没有意义，回滚改叫「撤回本轮」。
    const hasText = Boolean(String(item.text ?? "").trim());
    for (const act of ["copy", "speak"]) {
      const btn = refs.actions.querySelector(`[data-act="${act}"]`);
      if (btn) btn.hidden = !hasText;
    }
    const speak = refs.actions.querySelector('[data-act="speak"]');
    const speakOn = state.speakingItem === item;
    if (speak) {
      speak.innerHTML = iconSvg(speakOn ? "stop" : "volume-up");
      speak.setAttribute("aria-label", speakOn ? t("messages.turnStop") : t("messages.turnSpeak"));
      speak.setAttribute("aria-pressed", speakOn ? "true" : "false");
      speak.classList.toggle("active", speakOn);
    }
    const usage = refs.actions.querySelector('[data-act="usage"]');
    if (usage) usage.hidden = !tail.hasUsage;
    // 分叉/回滚都要落到「这一轮的 user 消息」上（服务端按 entryId / userIndex 分叉）：
    // 会话首条 assistant（前面没有 user）就没地方可分 —— 与安卓 `canFork` / `rollbackEntryId` 同口径。
    const fork = refs.actions.querySelector('[data-act="fork"]');
    if (fork) fork.hidden = !tail.user;
    const rewind = refs.actions.querySelector('[data-act="rewind"]');
    if (rewind) {
      rewind.hidden = !tail.user;
      // 2026-12-13 用户：「撤回本轮会跳太多」——旧实现按「有没有正文」命名，历史每个空回答轮都写成
      // 「撤回本轮」，满屏同名按钮。现在只有**最后一轮 + 无正文**才叫「撤回本轮」（纯函数在 model-view.js）。
      const isLastTurn = tail === tails[tails.length - 1];
      rewind.setAttribute("aria-label", turnActionRewindLabel({ isLast: isLastTurn, hasText }));
      rewind.title = isLastTurn && !hasText
        ? t("messages.rewindWithdrawTitle")
        : t("messages.rewindTurnTitle", { rest: Math.max(0, state.items.length - 1 - state.items.indexOf(tail.user)) });
    }
  }
}

