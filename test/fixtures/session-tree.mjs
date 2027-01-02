// 两层岔路；活动分支既非最早也非最新。可直接交给 pi SessionManager 或 /entries。
export function treeSnapshot() {
  const msg = (id, parentId, role, text) => ({ type: "message", id, parentId, message: { role, content: [{ type: "text", text }] } });
  const entries = [
    msg("root", null, "user", "Seed"), msg("base", "root", "assistant", "Shared"),
    msg("old", "base", "user", "Old path"), msg("fork", "old", "assistant", "Compare"),
    msg("east", "fork", "user", "Try east"), msg("answer", "east", "assistant", "East answer"),
    msg("now", "base", "user", "Current path"), msg("leaf", "now", "assistant", "Live answer"),
    msg("west", "fork", "user", "Try west"), msg("last", "west", "assistant", "West answer"),
    { type: "label", id: "tag", parentId: "last", targetId: "answer", label: "Beacon" },
  ];
  entries.forEach((entry, i) => { entry.timestamp = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(); });
  return { entries, leafId: "leaf" };
}

// 直接在浏览器内执行：web-render 注入函数本身，避免另写一份面板或测试专用入口。
export async function browseTree() {
  const $ = (id) => document.getElementById(id);
  const list = $("tree-list"), panel = $("session-tree"), input = $("prompt"), search = $("tree-search");
  const rows = () => [...list.querySelectorAll(".tree-row")];
  const row = (text) => rows().find((b) => b.querySelector(".tree-text").textContent === text);
  const fold = (text) => row(text).parentElement.querySelector(".tree-fold");
  const key = (el, key) => el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  const assert = (cond, label) => { if (!cond) throw new Error(label); };
  const original = input.value, scroll = $("messages").scrollTop;
  try {
    input.value = "TreeDraft";
    $("act-tree").click();
    for (let i = 0; i < 100 && !rows().length; i++) await new Promise((r) => setTimeout(r, 20));
    assert(panel.open && rows().length === 10 && row("Live answer").ariaCurrent === "true", "open at leaf");
    key(row("Live answer"), "ArrowDown");
    assert(document.activeElement === row("Old path") && row("Old path").ariaPressed === "true", "preview old");
    const target = fold("Old path").getBoundingClientRect();
    assert(target.width >= 44 && target.height >= 44, "touch size");
    fold("Old path").click();
    assert(rows().length === 5 && !row("Compare") && $("tree-jump").hidden, "fold only old branch");
    fold("Old path").click();
    key(row("Old path"), "ArrowRight");
    assert(document.activeElement === row("Try east") && row("Try east").ariaPressed === "true", "segment start");
    assert(row("Try east").parentElement.querySelectorAll(".tree-line").length === 2 && list.scrollWidth <= list.clientWidth, "two rails");
    search.value = "Beacon";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    key(search, "ArrowDown");
    const detail = $("tree-detail").textContent;
    assert(rows().length === 1 && detail.includes("2›1") && detail.includes("East answer") && !$("tree-jump").hidden, "search preview");
    const width = row("East answer").querySelector(".tree-text").clientWidth;
    assert(width >= 110 && $("tree-jump").getBoundingClientRect().bottom <= innerHeight + 1, "text and confirm fit");
    $("tree-current").click();
    assert(document.activeElement === row("Live answer") && !search.value && $("tree-jump").hidden, "locate current");
    row("East answer").click();
    $("tree-close").click();
    assert(!panel.open && input.value === "TreeDraft" && $("messages").scrollTop === scroll, "cancel preserves position and draft");
    return { viewport: innerWidth, width, touch: target.width };
  } finally {
    if (panel.open) $("tree-close").click();
    input.value = original;
  }
}
