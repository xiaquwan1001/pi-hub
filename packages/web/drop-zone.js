// 附件入口 DOM 接线（user-todo-20261221-r3 web-ui）：拖拽文件到页面 → 高亮提示 + 自动加附件；
// 以及 `#doc-input`/`#image-input` 多选后的批量收编（纯判据在 `attach-intake.js`，这里只碰 DOM/网络）。
//
// 口径（与既有 addImages/addDoc 同一路口，不另起一套）：
// - 拖拽先按 `planDroppedEntries` 分拣：图片 → composer#addImages（既有压缩/配额/提示）；文档 → 批量 addDoc
//   （按选择顺序逐件、单张失败不吞其余、所有失败汇总成一条 toast）；目录忽略并提示；空拖拽静默安全。
// - 全页面（window）接 dragenter/dragover/drop 并取消默认，避免浏览器把拖入文件当导航直接打开；
//   dragleave 深度归零 / drop 后立刻收起高亮层（`#drop-overlay` 是 body 直接子节点，覆盖全视口）。
import { $ } from "./state.js";
import { toast } from "./net.js";
import { t } from "./i18n.js";
import {
  attachmentFailureMessage,
  normalizeFileList,
  planDroppedEntries,
  summarizeAttachmentBatch,
} from "./attach-intake.js";

/** 拖拽层显示的深度计数（dragenter/dragleave 成对；浏览器跨子节点移动会连续触发）。 */
let dropDepth = 0;
/** 连续 drop 串行化：前一次还在压缩/上传时，后一次排队，不交错改 state.images/docs。 */
let intakeChain = Promise.resolve();

/** 拖拽数据里带文件才算「文件拖拽」（拖文字/链接/选区不抢默认行为）。 */
function hasFiles(event) {
  const dataTransfer = event?.dataTransfer;
  if (!dataTransfer) return false;
  const types = dataTransfer.types ? Array.from(dataTransfer.types) : [];
  return types.includes("Files");
}

function appReady() {
  const app = $("app");
  return Boolean(app) && !app.hidden;
}

function showDropOverlay() {
  const overlay = $("drop-overlay");
  if (overlay) overlay.hidden = false;
}

function hideDropOverlay() {
  dropDepth = 0;
  const overlay = $("drop-overlay");
  if (overlay) overlay.hidden = true;
}

/**
 * DataTransfer → 拖入条目描述（`{kind, file?}`，交给纯函数 `planDroppedEntries` 分拣）。
 * 目录必须先看 `webkitGetAsEntry().isDirectory`：`getAsFile()` 对文件夹也会回一个 0 字节 File，
 * 只看 File 会把文件夹当空文件传上去。`items` 为空时退回 `files`（老浏览器/合成事件）。
 */
function droppedEntriesOf(dataTransfer) {
  const items = dataTransfer?.items ? Array.from(dataTransfer.items) : [];
  if (items.length) {
    return items.map((item) => {
      if (!item || item.kind !== "file") return { kind: "unknown" };
      let entry = null;
      try {
        entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
      } catch {
        entry = null;
      }
      if (entry?.isDirectory) return { kind: "directory" };
      let file = null;
      try {
        file = typeof item.getAsFile === "function" ? item.getAsFile() : null;
      } catch {
        file = null;
      }
      return file ? { kind: "file", file } : { kind: "unknown" };
    });
  }
  const files = dataTransfer?.files ? Array.from(dataTransfer.files) : [];
  return files.map((file) => ({ kind: "file", file }));
}

/**
 * 批量加文档（多选/拖拽共用）：按传入顺序逐件 `await addDoc(file)`，单张失败不吞其余；
 * 所有失败汇总成一条 toast（首条逐字走既有键，其余追加 `composer.batchMoreFailed`）。
 * @param {Array<any>} files
 * @param {(file: any) => Promise<{ok?: boolean, name?: string, reason?: string, message?: string}>} addDoc
 */
export async function addDocsBatch(files, addDoc) {
  const outcomes = [];
  for (const file of normalizeFileList(files)) {
    try {
      outcomes.push(await addDoc(file));
    } catch (err) {
      outcomes.push({ ok: false, name: file?.name ?? "", reason: "composer.uploadFailed", message: String(err?.message ?? err) });
    }
  }
  const summary = summarizeAttachmentBatch(outcomes);
  const message = attachmentFailureMessage(summary, t);
  if (message) toast(message);
  return summary;
}

/** 一次拖入的收编：目录提示 → 图片走 addImages → 文档走 addDocsBatch（都在同一条 promise 链上）。 */
async function intakeDrop(plan, { addImages, addDoc }) {
  if (plan.dirCount > 0) toast(t("composer.dropDirIgnored", { count: plan.dirCount }));
  if (!plan.images.length && !plan.docs.length) return;
  if (plan.images.length) await addImages(plan.images);
  if (plan.docs.length) await addDocsBatch(plan.docs, addDoc);
}

/** 拖拽相关事件绑一次（window 级：全页面任意位置拖入都可加附件）。 */
export function bindDropZone({ addImages, addDoc }) {
  addEventListener("dragenter", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (!appReady()) return;
    dropDepth += 1;
    showDropOverlay();
  });
  addEventListener("dragover", (event) => {
    if (!hasFiles(event)) return;
    // 必须取消默认：否则浏览器把拖入文件当导航直接打开（替换当前页面）
    event.preventDefault();
    try {
      event.dataTransfer.dropEffect = "copy";
    } catch {
      /* 某些浏览器在 dragover 阶段不让写 dropEffect：不影响后面 preventDefault/drop */
    }
    if (appReady()) showDropOverlay();
  });
  addEventListener("dragleave", () => {
    // dragleave 时 DataTransfer.types 可能已不可读：不按 hasFiles 过滤，只按深度归零收起高亮
    if (dropDepth > 0) dropDepth -= 1;
    if (dropDepth <= 0) hideDropOverlay();
  });
  addEventListener("drop", (event) => {
    if (!hasFiles(event)) {
      hideDropOverlay();
      return;
    }
    event.preventDefault();
    const dataTransfer = event.dataTransfer;
    hideDropOverlay();
    if (!appReady()) return;
    const plan = planDroppedEntries(droppedEntriesOf(dataTransfer));
    intakeChain = intakeChain.then(() => intakeDrop(plan, { addImages, addDoc }));
  });
}

/**
 * 输入区附件入口总装（由 `composer.js#bindComposer` 调用一次）：
 * `#image-input` 多选 → addImages；`#doc-input` 多选 → 批量 addDoc（选择顺序）；外加全页面拖拽。
 */
export function bindAttachInputs({ addImages, addDoc }) {
  const docInput = $("doc-input");
  docInput?.addEventListener("change", async (event) => {
    const files = normalizeFileList(event.target.files);
    event.target.value = "";
    await addDocsBatch(files, addDoc);
  });
  const imageInput = $("image-input");
  imageInput?.addEventListener("change", async (event) => {
    const files = normalizeFileList(event.target.files);
    event.target.value = "";
    await addImages(files);
  });
  bindDropZone({ addImages, addDoc });
}
