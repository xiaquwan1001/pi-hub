// 消息容器共用交互绑定（dispatch-r15 W-SUB）：主会话 `#messages` 与子代理只读页
// 同一条「`[data-copy]` 复制代理 + 折叠意图/记忆」实现。
//
// 为什么抽出来：子代理只读页此前只有渲染没有交互绑定 ⇒ 代码块复制键是死链（点了没反应）、
// 用户展开的思考/工具/过程组每 2 s 轮询重画就被还原。两处各写一份绑定必然会跑偏，所以只有这一份。
//
// 只读边界：本模块只读 DOM、只写内存折叠表（`fold-memory.js`）；折叠位移补偿（`compensateFold`）
// 在 `scroll-anchor.js` 里只认父会话 `#messages`，旁路容器传进来的 box 会被直接跳过 —— 子代理页
// 任何一次点击都不会改父会话的 `scrollTop`。
import { refreshProcessGroupHeader } from "./process-group.js";
import { isAutoToggleEcho, rememberFold } from "./fold-memory.js";
import { compensateFold } from "./scroll-anchor.js";
import { t } from "./i18n.js";
import { toast } from "./net.js";
// B-28 折叠判据 / B-30 代码块复制内容：都在纯模型层（渲染层只调用，A14）。
import { userBubbleCollapsed } from "./model-view.js";
import { codeBlockCopy } from "./markdown.js";
import { copyText } from "./clipboard.js";
import { openDraftAttachment } from "./attachments.js";

const FOLD_CLASSES = ["thinking-block", "tool-card", "process-group"];

/** 折叠族元素（过程组 / 思考块 / 工具卡）：与 `scroll-anchor.js#isFoldElement` 同一口径。 */
function isFoldElement(el) {
  return Boolean(el?.classList) && FOLD_CLASSES.some((name) => el.classList.contains(name));
}

/**
 * 给一个消息容器绑上共用交互（只调一次；重复调用会重复登记监听）：
 * - `[data-copy]`：代码块复制（写剪贴板 +「已复制」1.5 s 后回文案；剪贴板被禁 ⇒ toast）；
 * - `click` 捕获：真实点击 `summary` 时标 `dataset.userToggle = "1"`（用户意图的唯一来源）；
 * - `toggle` 捕获：程序化回声（`dataset.auto` / `autoPending`）不记用户意图；真实点击记
 *   `rememberFold`（键 = `foldKeyPrefix + dataset.foldKey|key`）、折叠补偿、过程组头刷新。
 * @param {HTMLElement} box 消息容器（`#messages`）
 * @param {{foldKeyPrefix?: string|(()=>string), foldedAll?: ()=>boolean, runFold?: Function}} [opts]
 *   `foldKeyPrefix`：折叠记忆键前缀（字符串或取值函数）。子代理页用 `child:<childSessionId>:`
 *   把只读页的折叠态与父会话隔开；`foldedAll` 由调用方给（父会话读 `state.processFolded`，
 *   只读页恒 false：**不得**读父会话的「收起全部」）；`runFold` = 折叠后刷「收起本轮」药丸的钩子
 *   （只读页不传 ⇒ 不碰父会话的 `#btn-fold-run`）。
 */
// ---------- B-28：用户气泡折叠（点气泡折叠/展开；多选态禁用；判据在 model-view.js#userBubbleCollapsed） ----------
/** 超过这个字数就算「长文本」（可折叠；短文本折叠没意义）。 */
const USER_BUBBLE_COLLAPSE_CHARS = 120;
const collapsedUserKeys = new Set();

// 折叠只显示 Markdown 首行的可选文字。Range 不触发布局，历史消息在离屏片段中重建时也能用。
function syncUserPreview(bubble, collapsed) {
  const top = bubble.firstElementChild;
  if (!top) return;
  if (top.classList.contains("user-preview")) {
    if (!collapsed) top.remove();
    return;
  }
  if (!collapsed) return;
  const block = bubble.querySelector(":scope > :not(hr)") ?? top;
  const first = block.querySelector("li, pre, tr") ?? block;
  const line = document.createRange();
  line.selectNodeContents(first);
  const br = first.querySelector("br");
  if (br) line.setEndBefore(br);
  const summary = document.createElement("div");
  summary.className = "user-preview";
  summary.textContent = line.toString().trim().split(/[\r\n]/, 1)[0] + "…";
  bubble.prepend(summary);
}

/**
 * 按 `userBubbleCollapsed` 把折叠态刷到用户气泡上（`messages.js#patchUserItem` 每次重建后调用，折叠态不丢）。
 * @param {HTMLElement} wrapper `.msg.user` 容器
 * @param {{key?:string, text?:string, multiselect?:boolean}} [opts]
 */
export function applyUserBubbleCollapse(wrapper, { key = "", text = "", multiselect = false } = {}) {
  const bubble = wrapper?.querySelector?.(":scope > .bubble");
  if (!bubble) return;
  const longText = String(text ?? "").trim().length > USER_BUBBLE_COLLAPSE_CHARS;
  const collapsed = userBubbleCollapsed(key, collapsedUserKeys, multiselect === true, longText);
  bubble.classList.toggle("user-collapsible", longText && multiselect !== true);
  bubble.classList.toggle("user-collapsed", collapsed);
  syncUserPreview(bubble, collapsed);
}

/** 点用户气泡：折叠/展开（key = 渲染项身份，存在 `.msg.user[data-user-key]`）。 */
export function toggleUserBubble(wrapper) {
  const key = wrapper?.dataset?.userKey ?? "";
  if (!key) return;
  if (collapsedUserKeys.has(key)) collapsedUserKeys.delete(key);
  else collapsedUserKeys.add(key);
  applyUserBubbleCollapse(wrapper, {
    key,
    text: wrapper.dataset.userText ?? "",
    multiselect: wrapper.dataset.multiselect === "1",
  });
}

/**
 * 文件 chip 的目标（path/name）：优先渲染期写入的 `data-file-path`/`data-file-name`，
 * 缺失时回退解析同源 `href` 的 `path=` 查询参数（老 DOM / 缓存页面）。
 * @returns {{path:string, name:string}|null}
 */
function fileChipTarget(chip) {
  const direct = chip?.dataset?.filePath;
  if (direct) return { path: String(direct), name: String(chip?.dataset?.fileName || chip?.textContent || "") };
  const href = String(chip?.getAttribute?.("href") ?? "");
  const query = href.includes("?") ? href.slice(href.indexOf("?") + 1) : "";
  for (const part of query.split("&")) {
    if (!part.startsWith("path=")) continue;
    try {
      const path = decodeURIComponent(part.slice(5));
      if (path) return { path, name: String(chip?.textContent || "") };
    } catch {
      return null;
    }
  }
  return null;
}

export function bindMessageInteractions(box, { foldKeyPrefix = "", foldedAll = () => false, runFold = null } = {}) {
  if (!box) return;
  const prefixOf = () => (typeof foldKeyPrefix === "function" ? String(foldKeyPrefix() ?? "") : String(foldKeyPrefix ?? ""));

  box.addEventListener("click", async (event) => {
    // 文件 chip：不直接导航到 `/v1/files`（cookie 读非 UPLOAD_DIR 路径会 403 浏览器错误页），
    // 改走附件卡片同一条已鉴权预览链路（fetch + 面板内明确提示 403 边界；不新增 click 监听，A12 不增）。
    const chip = event.target?.closest?.(".file-chip");
    if (chip) {
      const target = fileChipTarget(chip);
      if (target) {
        event.preventDefault();
        openDraftAttachment(target);
        return;
      }
    }
    // B-28：点用户气泡（长文本且非多选态才有 user-collapsible）切换折叠，不与 [data-copy] / 多选冲突
    const bubble = event.target?.closest?.(".msg.user > .bubble");
    if (bubble?.classList.contains("user-collapsible") && !event.target.closest("a, button")) {
      // 鼠标拖选释放后也会派发 click；只忽略与当前气泡相交的选区，不影响其他消息。
      const selection = bubble.ownerDocument.getSelection();
      if (selection && !selection.isCollapsed && selection.containsNode(bubble, true)) return;
      toggleUserBubble(bubble.parentElement);
      return;
    }
    const copy = event.target?.closest?.("[data-copy]");
    if (!copy) return;
    const code = copy.closest?.(".code-card")?.querySelector?.("code");
    if (!code) return;
    if (await copyText(codeBlockCopy({ code: code.textContent ?? "" }))) {
      copy.textContent = t("selection.copied");
      setTimeout(() => {
        copy.textContent = t("markdown.copy");
      }, 1500);
    } else {
      toast(t("dialogs.copyFailed"));
    }
  });

  // toggle 捕获阶段：用户意图只认真实点击（`userToggle`）；程序化翻转靠 `dataset.auto`（目标开合值）
  // + `autoPending`（同 tick 连翻排队的 toggle 数）逐个消费，不把回声误记成用户手动（dispatch-r13 U3）。
  box.addEventListener(
    "click",
    (event) => {
      const block = event.target?.closest?.("summary")?.parentElement ?? null;
      if (isFoldElement(block)) block.dataset.userToggle = "1";
    },
    true,
  );
  box.addEventListener(
    "toggle",
    (event) => {
      const block = event.target;
      if (!isFoldElement(block)) return;
      const userToggle = block.dataset.userToggle === "1";
      delete block.dataset.userToggle;
      const auto = block.dataset.auto ?? "";
      const pendingRaw = Number(block.dataset.autoPending ?? "0");
      const pending = Number.isFinite(pendingRaw) && pendingRaw > 0 ? pendingRaw : 0;
      if (auto || pending > 0) {
        delete block.dataset.auto;
        if (pending > 1) {
          block.dataset.autoPending = String(pending - 1);
        } else {
          delete block.dataset.autoPending;
        }
        // 程序化回声（含连翻排队的多个 toggle）一律不记用户意图；真实点击以 userToggle 为准。
        if (!userToggle && (pending > 0 || isAutoToggleEcho(auto, block.open))) {
          if (auto === "fold") compensateFold(block, box); // R3：收起全部过程与手动开合同一条补偿通道
          return;
        }
      }
      block.dataset.touched = "1";
      rememberFold(`${prefixOf()}${block.dataset.foldKey || block.dataset.key || ""}`, block.open);
      compensateFold(block, box); // R3：过程组开合按高度变化补一笔（其它折叠元素不量 before，自然是 0）
      refreshProcessGroupHeader(block, { foldedAll: Boolean(foldedAll?.()) });
      if (runFold) runFold();
    },
    true,
  );
}
