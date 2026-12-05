// pi hub 网页端：原生 ES module（无 CDN、无框架、无构建）。
// 鉴权：cookie 会话（GET 免 CSRF，非 GET 带 x-pi-csrf）。上传与流式都走同源 /v1。
"use strict";

const $ = (id) => document.getElementById(id);

/**
 * 桌面断点：必须与 style.css 里 `.drawer` 常驻侧栏的 `@media (min-width: 900px)` 一致。
 * 宽屏时抽屉是布局的一部分（CSS 强制显示），所以 Esc 不该把它关掉。
 */
const WIDE_QUERY = "(min-width: 900px)";
const isWideScreen = () => window.matchMedia(WIDE_QUERY).matches;

const STORE_KEYS = { session: "pihub.session", cwd: "pihub.cwd" };
const IMAGE_MAX_EDGE = 1568;
const IMAGE_QUALITY = 0.82;

const state = {
  csrf: null,
  sessions: [],
  sessionId: null,
  session: null,
  items: [],
  stream: null,
  models: [],
  levels: [],
  level: null,
  streaming: false,
  images: [],
  docs: [],
  stats: null,
  usage: null,
  search: "",
  pinned: true,
};

function store(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
  } catch {
    // 隐私模式下 localStorage 可能不可写：会话记忆丢失不算错误
  }
  return null;
}

class ApiError extends Error {
  constructor(status, code, message) {
    super(message || `HTTP ${status}`);
    this.status = status;
    this.code = code;
  }
}

async function request(path, { method = "GET", body, raw = false, contentType } = {}) {
  const headers = {};
  const opts = { method, credentials: "same-origin", headers };
  if (body !== undefined && body !== null) {
    if (raw) {
      opts.body = body;
      if (contentType) headers["content-type"] = contentType;
    } else {
      headers["content-type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
  }
  if (method !== "GET" && method !== "HEAD" && state.csrf) headers["x-pi-csrf"] = state.csrf;
  const res = await fetch(path, opts);
  const text = await res.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!res.ok) {
    throw new ApiError(res.status, payload?.error?.code ?? null, payload?.error?.message ?? `HTTP ${res.status}`);
  }
  return payload;
}

/** CSRF 过期/会话重建时刷新一次再重试（其余错误原样抛）。 */
async function api(path, options = {}) {
  try {
    return await request(path, options);
  } catch (err) {
    if (err instanceof ApiError && err.code === "csrf") {
      await loadCsrf();
      return await request(path, options);
    }
    throw err;
  }
}

// ---------- markdown（自研轻渲染：先转义再拼标签，代码块整体转义） ----------

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

function safeHref(href) {
  const raw = href.replace(/&amp;/g, "&");
  if (/^https?:\/\//i.test(raw) || /^mailto:/i.test(raw) || raw.startsWith("/")) return true;
  return false;
}

/** 输入必须是已转义文本，输出只含我们自己生成的标签。 */
function inlineMarkdown(escaped) {
  let out = escaped;
  out = out.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[\s(])\*([^*\s][^*\n]*)\*/g, "$1<em>$2</em>");
  out = out.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  out = out.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (match, label, href) =>
    safeHref(href) ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>` : label,
  );
  return out;
}

function isTableSeparator(line) {
  return /^\s*\|?[\s:-]*-[\s|:-]*$/.test(line) && line.includes("-");
}

function renderMarkdown(source) {
  const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let para = [];
  const flush = () => {
    if (para.length) {
      out.push(`<p>${para.map((l) => inlineMarkdown(escapeHtml(l))).join("<br>")}</p>`);
      para = [];
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // 代码块：内容整体转义，语言标记只用于角标
    const fence = /^\s{0,3}(`{3,}|~{3,})\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      flush();
      const marker = fence[1][0];
      const lang = fence[2] || "";
      const body = [];
      i += 1;
      while (i < lines.length) {
        const closing = new RegExp(`^\\s{0,3}${marker}{${fence[1].length},}\\s*$`);
        if (closing.test(lines[i])) {
          i += 1;
          break;
        }
        body.push(lines[i]);
        i += 1;
      }
      out.push(
        `<div class="code-card"><div class="code-head"><span>${escapeHtml(lang || "code")}</span>` +
          `<button type="button" class="copy" data-copy>复制</button></div>` +
          `<pre><code>${escapeHtml(body.join("\n"))}</code></pre></div>`,
      );
      continue;
    }

    if (/^\s*$/.test(line)) {
      flush();
      i += 1;
      continue;
    }

    const heading = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      const level = Math.min(heading[1].length, 4);
      out.push(`<h${level}>${inlineMarkdown(escapeHtml(heading[2]))}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      out.push("<hr />");
      i += 1;
      continue;
    }

    const quote = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (quote) {
      flush();
      const body = [];
      while (i < lines.length) {
        const q = /^\s{0,3}>\s?(.*)$/.exec(lines[i]);
        if (!q) break;
        body.push(q[1]);
        i += 1;
      }
      out.push(`<blockquote>${inlineMarkdown(escapeHtml(body.join("\n")))}</blockquote>`);
      continue;
    }

    const bullet = /^\s{0,3}([-*+])\s+(.*)$/.exec(line);
    const numbered = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      flush();
      const ordered = Boolean(numbered);
      const items = [];
      while (i < lines.length) {
        const b = ordered ? /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/.exec(lines[i]) : /^\s{0,3}([-*+])\s+(.*)$/.exec(lines[i]);
        if (!b) break;
        items.push(`<li>${inlineMarkdown(escapeHtml(b[2]))}</li>`);
        i += 1;
      }
      out.push(ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
      continue;
    }

    // 表格：表头 + 分隔行才认，否则按普通段落
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      flush();
      const cells = (row) =>
        row
          .replace(/^\s*\|/, "")
          .replace(/\|\s*$/, "")
          .split("|")
          .map((c) => inlineMarkdown(escapeHtml(c.trim())));
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && !/^\s*$/.test(lines[i])) {
        rows.push(`<tr>${cells(lines[i]).map((c) => `<td>${c}</td>`).join("")}</tr>`);
        i += 1;
      }
      out.push(
        `<table><thead><tr>${head.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>`,
      );
      continue;
    }

    para.push(line);
    i += 1;
  }
  flush();
  return out.join("");
}

// ---------- 会话列表 ----------

function formatTime(iso) {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function groupSessions(sessions) {
  const groups = new Map();
  for (const s of sessions) {
    const cwd = s.cwd || "(未知工作区)";
    if (!groups.has(cwd)) groups.set(cwd, []);
    groups.get(cwd).push(s);
  }
  return [...groups.entries()]
    .map(([cwd, rows]) => ({ cwd, rows: rows.slice().sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)) }))
    .sort((a, b) => Date.parse(b.rows[0].updatedAt) - Date.parse(a.rows[0].updatedAt));
}

async function loadSessions() {
  const data = await api("/v1/sessions?limit=200");
  state.sessions = data?.sessions ?? [];
  renderDrawer();
}

function renderDrawer() {
  const list = $("session-list");
  list.textContent = "";
  const needle = state.search.trim().toLowerCase();
  const filtered = needle
    ? state.sessions.filter((s) =>
        [s.name, s.preview, s.cwd].filter(Boolean).some((v) => String(v).toLowerCase().includes(needle)),
      )
    : state.sessions;

  if (!filtered.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = needle ? "没有匹配的会话" : "还没有会话，下面新建一个";
    list.append(empty);
  }

  for (const group of groupSessions(filtered)) {
    const title = document.createElement("div");
    title.className = "group-title";
    title.textContent = group.cwd;
    title.title = group.cwd;
    list.append(title);
    for (const row of group.rows) {
      const item = document.createElement("div");
      item.className = "session-item" + (row.id === state.sessionId ? " active" : "");
      const name = document.createElement("div");
      name.className = "name";
      name.textContent = row.name || row.preview || row.id.slice(0, 8);
      const line = document.createElement("div");
      line.className = "line";
      const badge = document.createElement("span");
      badge.className = "badge" + (row.live ? " live" : "");
      badge.textContent = row.live ? "运行中" : formatTime(row.updatedAt);
      line.append(badge, document.createTextNode(` ${row.preview || ""}`));
      item.append(name, line);
      item.addEventListener("click", () => openSession(row.id));
      list.append(item);
    }
  }

  const datalist = $("cwd-options");
  datalist.textContent = "";
  for (const cwd of [...new Set(state.sessions.map((s) => s.cwd).filter(Boolean))]) {
    const option = document.createElement("option");
    option.value = cwd;
    datalist.append(option);
  }
}

// ---------- 消息渲染 ----------

function lastAssistant() {
  for (let i = state.items.length - 1; i >= 0; i -= 1) {
    if (state.items[i].role === "assistant") return state.items[i];
  }
  return null;
}

function ensureAssistant() {
  const current = lastAssistant();
  if (current && current.streaming) return current;
  const item = {
    role: "assistant",
    text: "",
    thinking: "",
    tools: new Map(),
    toolOrder: [],
    streaming: true,
    usage: null,
    model: null,
    ts: Date.now(),
    el: null,
    refs: null,
  };
  state.items.push(item);
  appendItemEl(item);
  return item;
}

function createToolCard(item, tool) {
  const card = document.createElement("details");
  card.className = "tool-card";
  const summary = document.createElement("summary");
  const name = document.createElement("span");
  name.className = "tool-name";
  const status = document.createElement("span");
  status.className = "tool-state";
  summary.append(name, status);
  const body = document.createElement("div");
  body.className = "tool-body";
  const pre = document.createElement("pre");
  body.append(pre);
  card.append(summary, body);
  const existing = item.refs.toolEls.get(tool.id);
  if (existing) existing.remove();
  item.refs.toolEls.set(tool.id, card);
  item.refs.tools.append(card);
  return card;
}

function toolStateText(tool) {
  if (tool.isError) return "失败";
  if (tool.state === "done") return tool.durationMs ? `完成 · ${Math.round(tool.durationMs)}ms` : "完成";
  if (tool.state === "running") return "运行中…";
  return "排队中";
}

function toolBodyText(tool) {
  if (tool.preview) return tool.preview;
  if (tool.args !== undefined) {
    try {
      return JSON.stringify(tool.args, null, 2);
    } catch {
      return String(tool.args);
    }
  }
  return "";
}

function buildItemEl(item) {
  const wrap = document.createElement("div");
  wrap.className = `msg ${item.role}`;

  if (item.role === "user") {
    const bubble = document.createElement("div");
    bubble.className = "bubble md";
    wrap.append(bubble);
    item.refs = { bubble };
    item.el = wrap;
    return wrap;
  }

  const thinking = document.createElement("details");
  thinking.className = "thinking-block";
  const summary = document.createElement("summary");
  summary.textContent = "思考过程";
  const thinkingBody = document.createElement("div");
  thinkingBody.className = "thinking-body";
  thinking.append(summary, thinkingBody);

  const bubble = document.createElement("div");
  bubble.className = "bubble md";
  const tools = document.createElement("div");
  tools.className = "tools";
  const meta = document.createElement("div");
  meta.className = "meta";

  wrap.append(thinking, bubble, tools, meta);
  item.refs = { thinking, thinkingBody, bubble, tools, meta, toolEls: new Map() };
  item.el = wrap;
  return wrap;
}

function appendItemEl(item) {
  const box = $("messages");
  const empty = box.querySelector(".empty");
  if (empty) empty.remove();
  const el = buildItemEl(item);
  box.append(el);
  patchItem(item);
  if (state.pinned) scrollToBottom();
}

function patchItem(item) {
  const refs = item.refs;
  if (!refs) return;
  if (item.role === "user") {
    refs.bubble.innerHTML = renderMarkdown(item.text);
    return;
  }
  if (item.thinking) {
    refs.thinking.hidden = false;
    refs.thinkingBody.textContent = item.thinking;
    // 用户手动折叠/展开过就不再自动覆盖；否则流式中展开、结束后收起
    const touched = refs.thinking.dataset.touched === "1";
    refs.thinking.open = touched ? refs.thinking.open : item.streaming;
  }
  refs.bubble.innerHTML = renderMarkdown(item.text) + (item.streaming ? '<span class="typing"></span>' : "");
  for (const id of item.toolOrder) {
    const tool = item.tools.get(id);
    if (!tool) continue;
    const card = refs.toolEls.get(id) ?? createToolCard(item, tool);
    card.querySelector(".tool-name").textContent = tool.name || "tool";
    const status = card.querySelector(".tool-state");
    status.textContent = toolStateText(tool);
    status.classList.toggle("err", Boolean(tool.isError));
    const pre = card.querySelector("pre");
    const body = toolBodyText(tool);
    if (pre.textContent !== body) pre.textContent = body;
    if (tool.state === "running") card.open = true;
  }
  const metaParts = [];
  if (item.model) metaParts.push(item.model);
  if (item.durationMs) metaParts.push(`${(item.durationMs / 1000).toFixed(1)}s`);
  if (item.usage?.totalTokens) metaParts.push(`${formatTokens(item.usage.totalTokens)} tokens`);
  if (item.stopReason && item.stopReason !== "stop") metaParts.push(item.stopReason);
  refs.meta.textContent = metaParts.join(" · ");
}

function formatTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

function renderMessages() {
  const box = $("messages");
  box.textContent = "";
  if (!state.items.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = state.sessionId ? "还没有消息，直接发第一条吧。" : "从左上角选一个会话，或新建一个。";
    box.append(empty);
    return;
  }
  for (const item of state.items) {
    const el = buildItemEl(item);
    box.append(el);
    patchItem(item);
  }
  scrollToBottom();
}

function scrollToBottom() {
  const box = $("messages");
  box.scrollTop = box.scrollHeight;
  state.pinned = true;
  $("btn-jump").hidden = true;
}

function historyToItems(messages) {
  const items = [];
  for (const m of messages ?? []) {
    if (m.role === "user") {
      items.push({ role: "user", text: m.text ?? "", ts: m.ts });
      continue;
    }
    if (m.role !== "assistant") continue;
    const toolMap = new Map();
    const order = [];
    for (const call of m.toolCalls ?? []) {
      if (!call?.id) continue;
      toolMap.set(call.id, { id: call.id, name: call.name ?? "tool", args: call.args, state: "done" });
      order.push(call.id);
    }
    items.push({
      role: "assistant",
      text: m.text ?? "",
      thinking: m.thinking ?? "",
      tools: toolMap,
      toolOrder: order,
      streaming: false,
      usage: m.usage ?? null,
      model: m.model ?? null,
      durationMs: m.durationMs ?? null,
      stopReason: m.stopReason ?? null,
      ts: m.ts,
      el: null,
      refs: null,
    });
  }
  return items;
}

// ---------- 用量 ----------

function renderUsage() {
  const bar = $("usage-bar");
  const ctx = state.stats?.contextUsage ?? null;
  const parts = [];
  if (ctx && Number.isFinite(ctx.percent)) {
    const pct = Math.round(ctx.percent);
    const used = formatTokens(ctx.tokens);
    const window = ctx.contextWindow ? ` / ${formatTokens(ctx.contextWindow)}` : "";
    parts.push(`上下文 ${pct}% · ${used}${window}`);
  } else if (state.usage?.totalTokens) {
    parts.push(`本机累计 ${formatTokens(state.usage.totalTokens)} tokens`);
  }
  const cost = state.stats?.cost ?? state.usage?.cost ?? null;
  $("usage-context").textContent = parts.join(" · ");
  $("usage-cost").textContent = typeof cost === "number" && cost > 0 ? `$${cost.toFixed(4)}` : "";
  bar.hidden = !(parts.length || $("usage-cost").textContent);
}

async function refreshStats() {
  if (!state.sessionId) return;
  try {
    const data = await api(`/v1/sessions/${state.sessionId}/stats`);
    state.stats = data?.stats ?? null;
    renderUsage();
  } catch {
    // 统计失败不影响聊天
  }
}

// ---------- 流式 ----------

function setConn(cls, title) {
  const dot = $("conn-dot");
  dot.className = `dot ${cls}`;
  dot.title = title;
}

function connectStream() {
  if (state.stream) {
    state.stream.close();
    state.stream = null;
  }
  if (!state.sessionId) return;
  setConn("busy", "连接中");
  const es = new EventSource(`/v1/sessions/${state.sessionId}/events?since=0`);
  state.stream = es;
  es.onopen = () => setConn("", "已连接");
  es.onerror = () => setConn("off", "连接断开，浏览器会自动重连");
  es.onmessage = (event) => {
    let payload = null;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    handleEvent(payload);
  };
}

function handleEvent(ev) {
  switch (ev.type) {
    case "ready": {
      if (ev.session) applySession(ev.session);
      break;
    }
    case "user_message": {
      state.items.push({ role: "user", text: ev.text ?? "", ts: ev.ts, el: null, refs: null });
      appendItemEl(state.items[state.items.length - 1]);
      break;
    }
    case "assistant_start": {
      const item = ensureAssistant();
      item.streaming = true;
      patchItem(item);
      setStreamingUi(true);
      break;
    }
    case "text_delta": {
      const item = ensureAssistant();
      item.text += ev.delta ?? "";
      patchItem(item);
      if (state.pinned) scrollToBottom();
      break;
    }
    case "text_end": {
      const item = ensureAssistant();
      item.text = ev.text ?? item.text;
      patchItem(item);
      break;
    }
    case "thinking_delta": {
      const item = ensureAssistant();
      item.thinking += ev.delta ?? "";
      patchItem(item);
      break;
    }
    case "thinking_end": {
      const item = ensureAssistant();
      item.thinking = ev.text ?? item.thinking;
      patchItem(item);
      break;
    }
    case "tool_call":
    case "tool_start":
    case "tool_progress":
    case "tool_end": {
      const item = ensureAssistant();
      const id = ev.id ?? `${ev.name}-${item.toolOrder.length}`;
      let tool = item.tools.get(id);
      if (!tool) {
        tool = { id, name: ev.name ?? "tool", args: ev.args, state: "queued", preview: null, isError: false };
        item.tools.set(id, tool);
        item.toolOrder.push(id);
      }
      if (ev.args !== undefined) tool.args = ev.args;
      if (ev.type === "tool_start") tool.state = "running";
      if (ev.type === "tool_call") tool.state = tool.state === "running" ? "running" : "queued";
      if (ev.type === "tool_progress") {
        tool.state = "running";
        tool.preview = ev.preview ?? tool.preview;
      }
      if (ev.type === "tool_end") {
        tool.state = "done";
        tool.isError = ev.isError === true;
        tool.durationMs = ev.durationMs ?? null;
        tool.preview = ev.preview ?? tool.preview;
      }
      patchItem(item);
      if (state.pinned) scrollToBottom();
      break;
    }
    case "assistant_message": {
      const item = ensureAssistant();
      item.text = ev.text ?? item.text;
      if (ev.thinking !== undefined) item.thinking = ev.thinking;
      item.streaming = false;
      patchItem(item);
      break;
    }
    case "turn_end": {
      const item = lastAssistant();
      if (item && ev.usage) {
        item.usage = ev.usage;
        state.usage = ev.usage;
        patchItem(item);
        renderUsage();
      }
      break;
    }
    case "settled": {
      const item = lastAssistant();
      if (item) {
        item.streaming = false;
        patchItem(item);
      }
      setStreamingUi(false);
      refreshStats();
      break;
    }
    case "status": {
      const busy = ev.status === "running" || ev.status === "thinking" || ev.status === "compacting";
      setConn(busy ? "busy" : "", busy ? `状态：${ev.status}` : "空闲");
      setStreamingUi(busy);
      break;
    }
    case "session_renamed": {
      if (ev.name) {
        $("session-title").textContent = ev.name;
        if (state.session) state.session.name = ev.name;
      }
      loadSessions().catch(() => {});
      break;
    }
    case "queue": {
      const n = (ev.steering?.length ?? 0) + (ev.followUp?.length ?? 0);
      $("session-sub").textContent = n ? `排队 ${n} 条` : "";
      break;
    }
    case "compaction_end": {
      toast("上下文已压缩");
      refreshStats();
      break;
    }
    case "ui_request": {
      renderUiRequest(ev);
      break;
    }
    case "ui_notify": {
      if (ev.message || ev.text) toast(ev.message ?? ev.text);
      break;
    }
    case "error": {
      toast(`会话错误：${ev.message ?? "未知"}`);
      break;
    }
    case "closed": {
      setConn("off", "子进程已退出");
      setStreamingUi(false);
      break;
    }
    default:
      break;
  }
}

function setStreamingUi(busy) {
  state.streaming = busy;
  $("btn-send").hidden = busy;
  $("btn-stop").hidden = !busy;
}

// ---------- UI 对话框（扩展 UI 桥） ----------

function renderUiRequest(ev) {
  const box = $("ui-requests");
  const wrap = document.createElement("div");
  wrap.className = "ui-request";
  const title = document.createElement("div");
  title.textContent = ev.title || ev.message || "需要你的确认";
  wrap.append(title);
  const row = document.createElement("div");
  row.className = "row";
  const answer = async (payload) => {
    try {
      await api(`/v1/sessions/${state.sessionId}/ui/${ev.uiId}`, { method: "POST", body: payload });
      wrap.remove();
      if (!box.children.length) box.hidden = true;
    } catch (err) {
      toast(`回答失败：${err.message}`);
    }
  };
  const button = (label, payload, cls = "btn") => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls;
    b.textContent = label;
    b.addEventListener("click", () => answer(payload));
    row.append(b);
  };

  if (ev.method === "select") {
    for (const option of ev.options ?? []) {
      const value = typeof option === "string" ? option : (option.value ?? option.label);
      button(typeof option === "string" ? option : (option.label ?? String(value)), { value: String(value) });
    }
  } else if (ev.method === "confirm") {
    button("确定", { confirmed: true }, "btn primary");
    button("取消", { confirmed: false });
  } else {
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = ev.placeholder ?? "";
    input.value = ev.prefill ?? "";
    row.append(input);
    button("提交", null, "btn primary");
    row.lastChild.addEventListener("click", () => answer({ value: input.value }));
  }
  button("取消", { cancelled: true });
  wrap.append(row);
  box.hidden = false;
  box.append(wrap);
}

// ---------- 发送 / 附件 ----------

function autosize() {
  const el = $("prompt");
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.4)}px`;
}

function renderAttachments() {
  const box = $("attachments");
  box.textContent = "";
  for (const [index, img] of state.images.entries()) {
    const chip = document.createElement("span");
    chip.className = "chip";
    const thumb = document.createElement("img");
    thumb.src = `data:${img.mimeType};base64,${img.data}`;
    thumb.alt = "";
    const label = document.createElement("span");
    label.textContent = `图片 ${index + 1}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "✕";
    remove.addEventListener("click", () => {
      state.images.splice(index, 1);
      renderAttachments();
    });
    chip.append(thumb, label, remove);
    box.append(chip);
  }
  for (const [index, doc] of state.docs.entries()) {
    const chip = document.createElement("span");
    chip.className = "chip";
    const label = document.createElement("span");
    label.textContent = doc.name;
    label.title = doc.path;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "✕";
    remove.addEventListener("click", () => {
      state.docs.splice(index, 1);
      renderAttachments();
    });
    chip.append(label, remove);
    box.append(chip);
  }
  box.hidden = !(state.images.length || state.docs.length);
}

/** 浏览器端压图：长边 1568 / JPEG 0.82，和手机客户端一致。 */
async function compressImage(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  const dataUrl = canvas.toDataURL("image/jpeg", IMAGE_QUALITY);
  return { type: "image", mimeType: "image/jpeg", data: dataUrl.slice(dataUrl.indexOf(",") + 1) };
}

async function addImages(fileList) {
  for (const file of fileList) {
    if (state.images.length >= 4) {
      toast("最多 4 张图片");
      break;
    }
    try {
      state.images.push(await compressImage(file));
    } catch (err) {
      toast(`图片处理失败：${err.message}`);
    }
  }
  renderAttachments();
}

async function addDoc(file) {
  try {
    const payload = await api(`/v1/upload?name=${encodeURIComponent(file.name)}`, {
      method: "POST",
      raw: true,
      contentType: file.type || "application/octet-stream",
      body: await file.arrayBuffer(),
    });
    state.docs.push({ name: payload.name ?? file.name, path: payload.path });
    renderAttachments();
  } catch (err) {
    toast(`上传失败：${err.message}`);
  }
}

async function ensureSession() {
  if (state.sessionId) return state.sessionId;
  const cwd = store(STORE_KEYS.cwd) || "";
  if (!cwd) {
    openDrawer();
    toast("先选一个工作区并新建会话");
    throw new ApiError(400, "no_workspace", "先新建会话");
  }
  const data = await api("/v1/sessions", { method: "POST", body: { cwd } });
  await openSession(data.session.id);
  return data.session.id;
}

async function send() {
  const input = $("prompt");
  const text = input.value.trim();
  if (!text && !state.images.length && !state.docs.length) return;
  let finalText = text;
  for (const doc of state.docs) {
    finalText += `${finalText ? "\n\n" : ""}[附件] ${doc.path}`;
  }
  const images = state.images.slice();
  try {
    const id = await ensureSession();
    input.value = "";
    autosize();
    state.images = [];
    state.docs = [];
    renderAttachments();
    state.pinned = true;
    const body = { text: finalText };
    if (images.length) body.images = images;
    const data = await api(`/v1/sessions/${id}/prompt`, { method: "POST", body });
    if (data?.disposition === "queued") toast("已排队（正在生成）");
    setStreamingUi(true);
  } catch (err) {
    input.value = text;
    toast(`发送失败：${err.message}`);
  }
}

async function stop() {
  try {
    await api(`/v1/sessions/${state.sessionId}/abort`, { method: "POST", body: {} });
  } catch (err) {
    toast(`停止失败：${err.message}`);
  }
}

// ---------- 会话切换 ----------

function applySession(session) {
  state.session = session;
  const title = session?.name || session?.sessionId || state.sessionId || "pi hub";
  $("session-title").textContent = title;
  const parts = [];
  if (session?.cwd) parts.push(session.cwd);
  if (session?.model) parts.push(session.model);
  if (session?.status) parts.push(session.status);
  $("session-sub").textContent = parts.join(" · ");
  if (session?.model) selectIfPresent($("model-select"), modelValueOf(session.model));
}

function modelValueOf(model) {
  if (model && typeof model === "object") {
    return model.provider ? `${model.provider}/${model.id}` : (model.id ?? "");
  }
  return String(model ?? "");
}

function selectIfPresent(select, value) {
  if (!value) return;
  const option = [...select.options].find((o) => o.value === value);
  if (option) select.value = value;
}

async function openSession(id) {
  state.sessionId = id;
  state.items = [];
  state.streaming = false;
  state.stats = null;
  state.usage = null;
  renderUsage();
  setStreamingUi(false);
  $("session-title").textContent = id.slice(0, 8);
  $("session-sub").textContent = "";
  renderMessages();
  closeDrawer();
  store(STORE_KEYS.session, id);
  renderDrawer();

  try {
    const hist = await api(`/v1/sessions/${id}/history`);
    state.items = historyToItems(hist?.messages ?? []);
    renderMessages();
  } catch (err) {
    toast(`历史加载失败：${err.message}`);
  }
  connectStream();
  refreshStats();
  loadThinking(id).catch(() => {});
  loadSessions().catch(() => {});
}

async function loadThinking(id) {
  const info = await api(`/v1/sessions/${id}/state`).catch(() => null);
  const live = info?.live === true;
  const data = live ? await api(`/v1/sessions/${id}/thinking`) : await api("/v1/thinking");
  state.levels = data?.levels ?? [];
  state.level = data?.level ?? null;
  const select = $("thinking-select");
  select.textContent = "";
  for (const level of state.levels) {
    const option = document.createElement("option");
    option.value = level;
    option.textContent = level;
    select.append(option);
  }
  if (state.level) select.value = state.level;
}

async function loadModels() {
  try {
    const data = await api("/v1/models");
    state.models = data?.models ?? [];
  } catch {
    state.models = [];
  }
  for (const id of ["model-select", "new-model"]) {
    const select = $(id);
    select.textContent = "";
    select.append(new Option(id === "new-model" ? "默认" : "模型…", ""));
    for (const model of state.models) {
      const value = `${model.provider}/${model.id}`;
      select.append(new Option(model.name || model.id, value));
    }
  }
}

async function loadCsrf() {
  try {
    const data = await api("/v1/web/csrf");
    state.csrf = data?.csrf ?? null;
  } catch {
    state.csrf = null;
  }
}

// ---------- 界面切换 ----------

function toast(message) {
  const box = $("toast");
  box.textContent = message;
  box.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    box.hidden = true;
  }, 3200);
}

function openDrawer() {
  $("drawer").hidden = false;
  $("scrim").hidden = false;
  loadSessions().catch(() => {});
}

function closeDrawer() {
  $("drawer").hidden = true;
  $("scrim").hidden = true;
}

function showLogin(message) {
  $("app").hidden = true;
  $("login").hidden = false;
  if (message) {
    $("login-error").textContent = message;
    $("login-error").hidden = false;
  }
  $("login-token").focus();
}

function showApp() {
  $("login").hidden = true;
  $("app").hidden = false;
}

async function start() {
  showApp();
  await loadCsrf();
  await loadModels();
  await loadSessions();
  const remembered = store(STORE_KEYS.session);
  if (remembered && state.sessions.some((s) => s.id === remembered)) {
    await openSession(remembered);
  } else {
    renderMessages();
    openDrawer();
  }
}

/** 一次性码形如 XXXX-XXXX（Crockford base32），也接受不带连字符。 */
function isOneTimeCode(value) {
  return /^[0-9A-HJKMNP-TV-Z]{4}-?[0-9A-HJKMNP-TV-Z]{4}$/i.test(value.replace(/\s+/g, ""));
}

async function redeemCode(code) {
  const body = { code: code.replace(/\s+/g, "") };
  const totp = $("login-totp")?.value.trim();
  if (totp) body.totp = totp;
  await api("/v1/web/otp/redeem", { method: "POST", body });
}

async function login(event) {
  event.preventDefault();
  const token = $("login-token").value.trim();
  if (!token) return;
  const button = $("login-submit");
  button.disabled = true;
  try {
    if (isOneTimeCode(token)) {
      await redeemCode(token);
    } else {
      const body = { token };
      const totp = $("login-totp")?.value.trim();
      if (totp) body.totp = totp;
      await api("/v1/web/login", { method: "POST", body });
    }
    $("login-token").value = "";
    $("login-totp") && ($("login-totp").value = "");
    $("login-totp-wrap") && ($("login-totp-wrap").hidden = true);
    $("login-error").hidden = true;
    await start();
  } catch (err) {
    if (err.status === 429) showLogin("尝试太频繁，等一分钟再试");
    else if (err.code === "bad_totp") {
      $("login-totp-wrap").hidden = false;
      $("login-totp").focus();
      showLogin("需要验证器 6 位码（TOTP）");
      return;
    } else if (err.status === 410) showLogin("一次性码已过期或已用过，请在主机上重新生成");
    else if (err.status === 401) showLogin("令牌错误");
    else showLogin(`登录失败：${err.message}`);
  } finally {
    button.disabled = false;
  }
}

async function logout() {
  try {
    await api("/v1/web/logout", { method: "POST", body: {} });
  } catch {
    // 即使 csrf 过期也要清本地状态
  }
  state.stream?.close();
  state.stream = null;
  state.sessionId = null;
  state.csrf = null;
  store(STORE_KEYS.session, "");
  showLogin();
}

async function checkUpdate() {
  try {
    const data = await api("/v1/update");
    if (data?.error) {
      toast(`检查失败：${data.error}`);
      return;
    }
    const parts = [`服务端 ${data.server.current} → ${data.server.latest ?? "?"}`];
    if (data.android?.current) parts.push(`安卓 ${data.android.current} → ${data.android.latest ?? "?"}`);
    toast(parts.join(" · "));
  } catch (err) {
    toast(`检查失败：${err.message}`);
  }
}

// ---------- 事件绑定 ----------

function wire() {
  $("login-form").addEventListener("submit", login);
  $("btn-drawer").addEventListener("click", openDrawer);
  $("btn-drawer-close").addEventListener("click", closeDrawer);
  $("scrim").addEventListener("click", closeDrawer);
  // 键盘：Esc 关「更多」菜单 / 窄屏抽屉；Ctrl(⌘)+K 直接跳到会话搜索
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (!$("menu").hidden) {
        $("menu").hidden = true;
        return;
      }
      // 宽屏下抽屉是常驻侧栏，不接受 Esc 关闭
      if (!isWideScreen() && !$("drawer").hidden) closeDrawer();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      openDrawer();
      const search = $("session-search");
      search.focus();
      search.select();
    }
  });
  $("session-search").addEventListener("input", (event) => {
    state.search = event.target.value;
    renderDrawer();
  });
  $("new-session").addEventListener("submit", async (event) => {
    event.preventDefault();
    const cwd = $("new-cwd").value.trim();
    const model = $("new-model").value;
    const error = $("new-error");
    error.hidden = true;
    try {
      const check = await api(`/v1/workspace?path=${encodeURIComponent(cwd)}`);
      if (!check.exists || !check.isDir) throw new Error(`${cwd} 不是目录`);
      const body = { cwd: check.path };
      if (model) body.model = model;
      const data = await api("/v1/sessions", { method: "POST", body });
      store(STORE_KEYS.cwd, check.path);
      await openSession(data.session.id);
    } catch (err) {
      error.textContent = `新建失败：${err.message}`;
      error.hidden = false;
    }
  });
  $("prompt").addEventListener("input", autosize);
  $("prompt").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send();
    }
  });
  $("btn-send").addEventListener("click", send);
  $("btn-stop").addEventListener("click", stop);
  $("image-input").addEventListener("change", async (event) => {
    await addImages([...event.target.files]);
    event.target.value = "";
  });
  $("doc-input").addEventListener("change", async (event) => {
    for (const file of event.target.files) await addDoc(file);
    event.target.value = "";
  });
  $("model-select").addEventListener("change", async (event) => {
    const [provider, ...rest] = event.target.value.split("/");
    const modelId = rest.join("/");
    if (!provider || !modelId || !state.sessionId) return;
    try {
      await api(`/v1/sessions/${state.sessionId}/model`, { method: "POST", body: { provider, modelId } });
      $("session-sub").textContent = [state.session?.cwd, `${provider}/${modelId}`].filter(Boolean).join(" · ");
    } catch (err) {
      toast(`切换模型失败：${err.message}`);
    }
  });
  $("thinking-select").addEventListener("change", async (event) => {
    if (!state.sessionId) return;
    try {
      await api(`/v1/sessions/${state.sessionId}/thinking`, { method: "POST", body: { level: event.target.value } });
    } catch (err) {
      toast(`切换强度失败：${err.message}`);
    }
  });
  $("messages").addEventListener("scroll", () => {
    const box = $("messages");
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    state.pinned = atBottom;
    $("btn-jump").hidden = atBottom;
  });
  $("btn-jump").addEventListener("click", scrollToBottom);
  $("messages").addEventListener("click", async (event) => {
    const copy = event.target.closest("[data-copy]");
    if (!copy) return;
    const code = copy.closest(".code-card")?.querySelector("code");
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code.textContent ?? "");
      copy.textContent = "已复制";
      setTimeout(() => {
        copy.textContent = "复制";
      }, 1500);
    } catch {
      toast("复制失败（浏览器不允许）");
    }
  });
  // toggle 不冒泡，但捕获阶段仍会经过祖先：记下用户手动开关过思考块
  $("messages").addEventListener(
    "toggle",
    (event) => {
      const block = event.target;
      if (block?.classList?.contains("thinking-block")) block.dataset.touched = "1";
    },
    true,
  );
  $("btn-menu").addEventListener("click", () => {
    $("menu").hidden = !$("menu").hidden;
  });
  $("btn-rename").addEventListener("click", async () => {
    $("menu").hidden = true;
    if (!state.sessionId) return;
    const name = window.prompt("会话名称", state.session?.name ?? "");
    if (!name) return;
    try {
      await api(`/v1/sessions/${state.sessionId}/name`, { method: "POST", body: { name } });
      $("session-title").textContent = name;
    } catch (err) {
      toast(`重命名失败：${err.message}`);
    }
  });
  $("btn-compact").addEventListener("click", async () => {
    $("menu").hidden = true;
    if (!state.sessionId) return;
    try {
      await api(`/v1/sessions/${state.sessionId}/compact`, { method: "POST", body: {} });
      toast("已请求压缩");
    } catch (err) {
      toast(`压缩失败：${err.message}`);
    }
  });
  $("btn-update").addEventListener("click", async () => {
    $("menu").hidden = true;
    await checkUpdate();
  });
  $("btn-logout").addEventListener("click", async () => {
    $("menu").hidden = true;
    await logout();
  });
}

// ---------- 启动 ----------

async function boot() {
  wire();
  autosize();
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
  let session = null;
  try {
    session = await fetch("/v1/web/session", { credentials: "same-origin" }).then((r) => r.json());
  } catch {
    session = null;
  }
  if (session?.ok) {
    await start();
    return;
  }
  // `pi-hub web-login` 打印的链接带 #code=XXXX-XXXX：直接兑换成 cookie，不要求手输。
  const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
  const code = hash.get("code");
  if (code) {
    history.replaceState(null, "", location.pathname + location.search);
    try {
      await redeemCode(code);
      await start();
      return;
    } catch (err) {
      showLogin(err.status === 410 ? "一次性码已过期或已用过，请在主机上重新生成" : `一次性码登录失败：${err.message}`);
      return;
    }
  }
  showLogin();
}

boot();
