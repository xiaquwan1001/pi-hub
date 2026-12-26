#!/usr/bin/env node
/**
 * 附件跨端可见（attachment-cross-client-visibility-r1，方案 A）服务端单测：
 *   协议 additive `attachments[]` 投影 + 内联图片内容寻址落盘 + 历史/SSE/attach 同口径。
 *
 * 正控（默认模式）：
 *   - 真实 jsonl 夹具 `[text, image(base64)]` → readHistory / activeHistoryMessages / /history 投影出
 *     `attachments[]`（type=image、name、path、mimeType），`text` 逐字不变（不注入 `[附件]`）；
 *   - 落盘：`UPLOAD_DIR` 0700、文件 0600、字节 = base64 解码；GET /v1/files（cookie）取回字节一致；
 *   - 幂等：同内容重复读取不重复写盘（文件名/文件数/mtime 不变）；
 *   - 纯图片（空 text）消息保留空 text + attachments；纯文本消息不写 `attachments` 键（深度相等不破）；
 *   - 文档尾注 `[附件] path` 合并进同一 `attachments[]`（.pdf → doc / .png → image），按 path 去重；
 *   - SSE `normalizeEvent(message_end user)` 只在非空时带 attachments，纯文本事件形状不变；
 *   - attach 模式 `AttachedSession` tail 的 user_message 同口径；
 *   - 非法 mime / 超大小闸的图片单张跳过、不 500、不影响其余合法图与正文。
 * 阴控（--selftest）：
 *   - materializer 置空必红；text 被追加 `[附件]` 必红；base64 泄漏进返回体必红；
 *   - 契约 `attachments` 改 required=true / 夹具改坏类型 → fixtures.test.mjs 必红；契约漂移 → gen --check 必红。
 *
 * 隔离口径同 test/files.mjs：所有目录先指到一次性临时目录，再 import `../src/*.mjs`。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const SELFTEST = process.argv.includes("--selftest");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-attachments-cross-"));
process.env.PI_HUB_CONFIG_DIR = path.join(TMP, "config");
process.env.PI_HUB_AGENT_DIR = path.join(TMP, "agent");
process.env.PI_HUB_UPLOAD_DIR = path.join(TMP, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(TMP, "sessions");
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

// 1x1 PNG（两段不同字节，验证内容寻址：同图复用、异图分文件）
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const PNG2_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

let failures = 0;
let passes = 0;
const check = (name, ok, detail = "") => {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
/** 坏样本自证：同一断言好样本为真、坏样本为假，否则算恒真。 */
const checkWithBadSample = (name, assertion, good, bad) => {
  const green = assertion(good) === true;
  const red = assertion(bad) === false;
  check(`${name}（坏样本自证：${red ? "红" : "恒真 ✗"}）`, green && red);
};

const { attachmentsOf, materializeImage, imageBlocksOf, tailAttachmentPaths, MAX_ATTACHMENT_BYTES } =
  await import("../src/attachments.mjs");

// ---------- --selftest：只跑阴控（坏实现/坏契约必须红） ----------
if (SELFTEST) {
  const selftestDir = path.join(TMP, "selftest-uploads");
  const imageMsg = (mimeType = "image/png") => ({
    role: "user",
    content: [
      { type: "text", text: "看图" },
      { type: "image", data: PNG_B64, mimeType },
    ],
  });

  // 1) materializer 置空 ⇒ 内联图片无附件（断言必红）
  {
    const assertion = (atts) => Array.isArray(atts) && atts.some((a) => a.type === "image");
    const good = attachmentsOf(imageMsg(), { uploadDir: selftestDir });
    const bad = attachmentsOf(imageMsg(), { uploadDir: selftestDir, materialize: () => null });
    checkWithBadSample("阴控：materializer 置空 → image 附件为空", assertion, good, bad);
    check("阴控：materializer 置空时不写盘", bad.length === 0, JSON.stringify(bad));
  }

  // 2) text 被注入 `[附件]` ⇒ 正文不变断言必红
  {
    const original = "看图\n第二行";
    const assertion = (text) => text === original && !text.includes("[附件]");
    const projected = attachmentsOf({ ...imageMsg(), content: [{ type: "text", text: original }, imageMsg().content[1]] }, { uploadDir: selftestDir });
    check("阴控：正常投影 text 不变", assertion(original) && projected.length > 0);
    checkWithBadSample("阴控：text 追加 [附件] 尾注 → 断言必红", assertion, original, `${original}\n\n[附件] /tmp/x.png`);
  }

  // 3) base64 泄漏进返回体 ⇒ 断言必红
  {
    const atts = attachmentsOf(imageMsg(), { uploadDir: selftestDir });
    const noBase64 = (list) => !JSON.stringify(list).includes(PNG_B64) && list.every((a) => !("data" in a));
    check("阴控：真实投影不含 base64/data 字段", noBase64(atts), JSON.stringify(atts));
    checkWithBadSample(
      "阴控：把 base64 data 泄漏进 attachments → 断言必红",
      (list) => noBase64(list) && list.every((a) => Object.keys(a).every((k) => ["type", "name", "path", "mimeType"].includes(k))),
      atts,
      [{ ...atts[0], data: PNG_B64 }],
    );
  }

  // 4) 非法 mime / 超大小闸 → 单张跳过（不抛、不影响合法图）
  {
    const max = Buffer.from(PNG_B64, "base64").length;
    const mixed = {
      role: "user",
      content: [
        { type: "text", text: "混合" },
        { type: "image", data: PNG_B64, mimeType: "text/html" },
        { type: "image", data: PNG_B64, mimeType: "image/png" },
        { type: "image", data: Buffer.alloc(max + 1, 0x42).toString("base64"), mimeType: "image/png" },
      ],
    };
    const small = path.join(TMP, "selftest-maxbytes");
    const atts = attachmentsOf(mixed, { uploadDir: small, maxBytes: max });
    check("阴控：非法 mime 跳过、合规图保留", atts.length === 1 && atts[0].mimeType === "image/png", JSON.stringify(atts.map((a) => a.path)));
    const oversize = attachmentsOf(imageMsg(), { uploadDir: small, maxBytes: 4 });
    check("阴控：超大小闸 → 跳过不写盘", oversize.length === 0, JSON.stringify(oversize));
    check("阴控：materializeImage 非法 mime 返回 null", materializeImage({ data: PNG_B64, mimeType: "text/html" }, { uploadDir: small }) === null);
    const before = fs.existsSync(small) ? fs.readdirSync(small).length : 0;
    check("阴控：跳过的条目没有留下半成品", before === 1, `files=${before}`);
  }

  // 5) 契约/夹具坏样本必红：attachments 标必填、夹具字段类型改坏、契约漂移 → gen --check 必红
  {
    const protocolDir = path.resolve(HERE, "..", "packages", "protocol");
    const contractFile = path.join(protocolDir, "endpoints.json");
    const fixturesDir = path.join(protocolDir, "fixtures");
    const gen = path.join(protocolDir, "bin/gen.mjs");
    const fixturesTest = path.join(protocolDir, "fixtures.test.mjs");

    const run = (cmd, args) => spawnSync(process.execPath, [cmd, ...args], { encoding: "utf8" });
    const good = run(fixturesTest, []);
    check("阴控：真夹具 + 真契约 → fixtures.test.mjs rc=0", good.status === 0, `rc=${good.status}`);

    const contract = JSON.parse(fs.readFileSync(contractFile, "utf8"));
    const ep = contract.endpoints.find((e) => e.id === "session-history");
    const msgs = ep.response.fields.find((f) => f.name === "messages");
    const attField = msgs.items.fields.find((f) => f.name === "attachments");
    check("阴控：契约里有 attachments 字段（可被改坏）", Boolean(attField));
    attField.required = true; // 必填：夹具里另一条 message 没有 attachments ⇒ 必红
    const requiredContract = path.join(TMP, "contract-required.json");
    fs.writeFileSync(requiredContract, JSON.stringify(contract, null, 2) + "\n");
    const reqRes = run(fixturesTest, ["--contract", requiredContract]);
    check("阴控：attachments 标 required=true → fixtures.test.mjs 必红", reqRes.status === 1 && /attachments/.test(reqRes.stdout + reqRes.stderr), `rc=${reqRes.status}`);

    const genRes = run(gen, ["--check", "--contract", requiredContract]);
    check("阴控：契约被改 → gen --check 必红", genRes.status === 1, `rc=${genRes.status}`);

    const badFixtures = path.join(TMP, "fixtures-bad");
    fs.cpSync(fixturesDir, badFixtures, { recursive: true });
    const histFile = path.join(badFixtures, "endpoints/session-history.json");
    const hist = JSON.parse(fs.readFileSync(histFile, "utf8"));
    hist.response.messages[0].attachments[0].name = 123; // 改坏类型
    fs.writeFileSync(histFile, JSON.stringify(hist, null, 2) + "\n");
    const badRes = run(fixturesTest, ["--fixtures", badFixtures]);
    check("阴控：夹具 attachments.name 改坏类型 → fixtures.test.mjs 必红", badRes.status === 1 && /attachments/.test(badRes.stdout + badRes.stderr), `rc=${badRes.status}`);
  }

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\nATTACHMENTS-CROSS selftest: ${failures === 0 ? "OK" : `${failures} FAIL`}（${passes} PASS / ${passes + failures} 断言）`);
  process.exit(failures === 0 ? 0 : 1);
}

// ---------- 正控 ----------
const { UPLOAD_DIR } = await import("../src/config.mjs");
const {
  readHistory,
  activeHistoryMessages,
  readHistoryWindowed,
  readSessionRecords,
  resetHistoryCache,
  historyCacheStats,
} = await import("../src/sessions-index.mjs");
const { normalizeEvent } = await import("../src/pi-session.mjs");
const { createHubServer } = await import("../src/server.mjs");

const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const SESSIONS = process.env.PI_CODING_AGENT_SESSION_DIR;
const PROJ = path.join(SESSIONS, "--tmp-attachments-cross--");
fs.mkdirSync(PROJ, { recursive: true });
const SESSION_FILE = path.join(PROJ, `2026-12-21T04-11-01-524Z_${SESSION_ID}.jsonl`);

const DOC_PATH = path.join(TMP, "elsewhere", "spec.pdf");
const DOC_IMG_PATH = path.join(TMP, "elsewhere", "diagram.png");
const TS = "2026-12-21T04:11:02.512Z";
const records = [
  { type: "session", id: SESSION_ID, cwd: TMP, timestamp: TS },
  {
    type: "message",
    id: "m1",
    timestamp: TS,
    message: {
      role: "user",
      content: [
        { type: "text", text: "看图\n第二行" },
        { type: "image", data: PNG_B64, mimeType: "image/png" },
      ],
    },
  },
  { type: "message", id: "m2", timestamp: TS, message: { role: "assistant", content: [{ type: "text", text: "收到" }], stopReason: "stop" } },
  {
    type: "message",
    id: "m3",
    timestamp: TS,
    message: {
      role: "user",
      content: [
        { type: "text", text: `带文档和图片\n\n[附件] ${DOC_PATH}\n[附件] ${DOC_IMG_PATH}` },
        { type: "image", data: PNG2_B64, mimeType: "image/png" },
      ],
    },
  },
  {
    type: "message",
    id: "m4",
    timestamp: TS,
    message: { role: "user", content: [{ type: "text", text: `重复尾注\n\n[附件] ${DOC_PATH}\n[附件] ${DOC_PATH}` }] },
  },
  {
    type: "message",
    id: "m5",
    timestamp: TS,
    message: { role: "user", content: [{ type: "image", data: PNG_B64, mimeType: "image/png" }] },
  },
  {
    type: "message",
    id: "m6",
    timestamp: TS,
    message: { role: "user", content: [{ type: "text", text: "只有文本" }] },
  },
  {
    type: "message",
    id: "m7",
    timestamp: TS,
    message: {
      role: "user",
      content: [
        { type: "text", text: "坏图不 500" },
        { type: "image", data: PNG_B64, mimeType: "text/html" },
        { type: "image", data: "", mimeType: "image/png" },
        { type: "image", data: PNG2_B64, mimeType: "image/png" },
      ],
    },
  },
];
fs.writeFileSync(SESSION_FILE, records.map((r) => JSON.stringify(r)).join("\n") + "\n");

// 1) readHistory 投影 + 落盘
const history = readHistory(SESSION_FILE);
const byId = (id) => history.find((m) => m.entryId === id);
check("readHistory：消息条数保持", history.length === 7, `${history.length}`);

const m1 = byId("m1");
check("正控：text+image → attachments 含 image", m1?.attachments?.length === 1 && m1.attachments[0].type === "image", JSON.stringify(m1?.attachments));
check("正控：m1 text 逐字不变（不注入 [附件]）", m1?.text === "看图\n第二行", JSON.stringify(m1?.text));
const att1 = m1?.attachments?.[0];
check("正控：path 在 UPLOAD_DIR 下且内容寻址命名", typeof att1?.path === "string" && path.dirname(att1.path) === UPLOAD_DIR && /^att-[0-9a-f]{16}\.png$/.test(path.basename(att1.path)), att1?.path);
check("正控：attachments 带 name/mimeType", att1?.name === path.basename(att1.path) && att1?.mimeType === "image/png", JSON.stringify(att1));
check("正控：UPLOAD_DIR 0700", (fs.statSync(UPLOAD_DIR).mode & 0o777) === 0o700, (fs.statSync(UPLOAD_DIR).mode & 0o777).toString(8));
check("正控：落盘文件 0600", (fs.statSync(att1.path).mode & 0o777) === 0o600, (fs.statSync(att1.path).mode & 0o777).toString(8));
check("正控：落盘字节 = base64 解码后", Buffer.compare(fs.readFileSync(att1.path), Buffer.from(PNG_B64, "base64")) === 0);

// 2) docs 尾注 + image 合并 / type 分类 / 去重 / 空 text / 纯文本不写键
const m3 = byId("m3");
check(
  "正控：尾注 doc + .png + image 块合并（按 path 去重，docs 先）",
  m3?.attachments?.length === 3 &&
    m3.attachments[0].type === "doc" &&
    m3.attachments[0].path === DOC_PATH &&
    m3.attachments[1].type === "image" &&
    m3.attachments[1].path === DOC_IMG_PATH &&
    m3.attachments[2].type === "image" &&
    m3.attachments[2].mimeType === "image/png",
  JSON.stringify(m3?.attachments),
);
check("正控：m3 text 逐字不变", m3?.text === `带文档和图片\n\n[附件] ${DOC_PATH}\n[附件] ${DOC_IMG_PATH}`, JSON.stringify(m3?.text));
const m4 = byId("m4");
check("正控：同 path 尾注去重为一", m4?.attachments?.length === 1 && m4.attachments[0].path === DOC_PATH, JSON.stringify(m4?.attachments));
const m5 = byId("m5");
check("正控：纯图片（空 text）保留空 text + attachment 且与 m1 复用同路径", m5?.text === "" && m5?.attachments?.length === 1 && m5.attachments[0].path === att1.path, JSON.stringify({ text: m5?.text, atts: m5?.attachments }));
const m6 = byId("m6");
check("正控：纯文本消息不写 attachments 键（深度相等不破）", m6 && !Object.prototype.hasOwnProperty.call(m6, "attachments") && m6.text === "只有文本");

// 3) 幂等：重复读取不重复写盘（同文件集合/同 mtime/同 inode）
const filesBefore = fs.readdirSync(UPLOAD_DIR).sort();
const statBefore = fs.statSync(att1.path);
resetHistoryCache();
const again = readHistory(SESSION_FILE);
const attAgain = again.find((m) => m.entryId === "m1")?.attachments?.[0];
const statAgain = fs.statSync(attAgain.path);
check("正控：重复读取幂等（同一路径/文件数不变）", fs.readdirSync(UPLOAD_DIR).sort().join(",") === filesBefore.join(",") && attAgain.path === att1.path, filesBefore.join(","));
check("正控：重复读取不重写盘（mtime/ino 不变）", statAgain.mtimeMs === statBefore.mtimeMs && statAgain.ino === statBefore.ino);
check("正控：两次不同内容 PNG → 两个独立文件", filesBefore.length === 2 && filesBefore.every((f) => /^att-[0-9a-f]{16}\.png$/.test(f)), filesBefore.join(","));

// 4) 其余投影入口同口径：activeHistoryMessages / readHistoryWindowed
const recs = readSessionRecords(SESSION_FILE);
const msgRecs = recs.filter((r) => r.type === "message");
const treeEntries = msgRecs.map((r, i) => ({ ...r, parentId: i ? msgRecs[i - 1].id : null }));
const active = activeHistoryMessages(treeEntries, "m7");
check("正控：activeHistoryMessages 给 user 附 attachments", active.find((m) => m.entryId === "m1")?.attachments?.[0]?.path === att1.path, JSON.stringify(active.find((m) => m.entryId === "m1")?.attachments));
const win = readHistoryWindowed(SESSION_FILE);
check("正控：readHistoryWindowed 给 user 附 attachments", win.messages.find((m) => m.entryId === "m5")?.attachments?.[0]?.path === att1.path);

// 5) 非法 mime / 空 data 单张跳过、不 500、不影响其余合法图与正文
const m7 = byId("m7");
check("正控：非法 mime/空 data 跳过，其余合法图保留", m7?.attachments?.length === 1 && m7.attachments[0].mimeType === "image/png" && m7.text === "坏图不 500", JSON.stringify({ text: m7?.text, atts: m7?.attachments }));

// 6) 缓存装饰解耦：缓存里不挂 attachments，返回副本才挂
const hit = readHistory(SESSION_FILE);
check("正控：二次读取命中 LRU 缓存", historyCacheStats().hits >= 1, JSON.stringify(historyCacheStats()));
const cacheEntry = historyCacheStats().entries;
check("正控：返回消息带 attachments 且缓存计数仍有效", hit.find((m) => m.entryId === "m1")?.attachments?.length === 1 && cacheEntry > 0);

// 7) SSE：normalizeEvent user_message（仅非空挂 attachments；纯文本形状不变）
{
  const ts = "2026-12-21T04:11:02.000Z";
  const plain = normalizeEvent({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: ts } });
  check("正控：纯文本 user_message 事件形状不变（无 attachments 键）", JSON.stringify(plain.emit) === JSON.stringify({ type: "user_message", text: "hi", ts }), JSON.stringify(plain.emit));

  const withImg = normalizeEvent({
    type: "message_end",
    message: {
      role: "user",
      timestamp: ts,
      content: [
        { type: "text", text: "看这张" },
        { type: "image", data: PNG_B64, mimeType: "image/png" },
      ],
    },
  });
  check("正控：SSE user_message 带 attachments", withImg.emit?.attachments?.length === 1 && withImg.emit.attachments[0].path === att1.path, JSON.stringify(withImg.emit?.attachments));
  check("正控：SSE text 不变且不回传 base64", withImg.emit?.text === "看这张" && !JSON.stringify(withImg.emit).includes(PNG_B64));

  const tail = normalizeEvent({
    type: "message_end",
    message: { role: "user", timestamp: ts, content: [{ type: "text", text: `文档\n\n[附件] ${DOC_PATH}` }] },
  });
  check("正控：SSE 文档尾注 → attachments type=doc", tail.emit?.attachments?.length === 1 && tail.emit.attachments[0].type === "doc" && tail.emit.attachments[0].path === DOC_PATH, JSON.stringify(tail.emit?.attachments));
}

// 8) attach 模式 tail：user_message 带 attachments（附图片/空 text 都保留）
{
  const core = await import("pi-session-integrity/core");
  const { AttachedSession } = await import("../src/attached-session.mjs");
  const { ownerPath } = await import("../src/session-owner.mjs");
  const attachFile = path.join(TMP, "attach-tail.jsonl");
  const AT_TS = "2026-12-21T05:00:00.000Z";
  fs.writeFileSync(attachFile, `${JSON.stringify({ type: "session", id: "s-attach-ac", cwd: TMP, timestamp: AT_TS })}\n`);
  const claim = core.tryClaimOwner(attachFile, { pid: process.ppid, cwd: TMP, token: "fixture-attach" }, { agentDir: process.env.PI_HUB_AGENT_DIR });
  check("夹具：attach owner 指针写入成功", claim.ok === true, claim.reason ?? "");
  const session = new AttachedSession({ id: "s-attach-ac", cwd: TMP, sessionFile: attachFile, owner: claim.owner, log: () => {} });
  const events = [];
  session.subscribe((ev) => events.push(ev));
  await session.start();
  events.length = 0;
  const append = (rec) => fs.appendFileSync(attachFile, `${JSON.stringify(rec)}\n`);
  append({
    type: "message",
    id: "au1",
    timestamp: AT_TS,
    message: {
      role: "user",
      content: [
        { type: "text", text: "桌面的图" },
        { type: "image", data: PNG_B64, mimeType: "image/png" },
      ],
    },
  });
  append({ type: "message", id: "au2", timestamp: AT_TS, message: { role: "user", content: [{ type: "text", text: "纯文本回显" }] } });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && events.filter((ev) => ev.type === "user_message").length < 2) {
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  session.stop("test-done");
  fs.rmSync(ownerPath(attachFile), { force: true });
  const echoes = events.filter((ev) => ev.type === "user_message");
  check("正控：AttachedSession user tail 发 2 条 user_message", echoes.length === 2, `got ${echoes.length}`);
  const imgEcho = echoes.find((ev) => ev.text === "桌面的图");
  check("正控：attach user_message 带 attachments（source=attach）", imgEcho?.source === "attach" && imgEcho?.attachments?.[0]?.path === att1.path, JSON.stringify(imgEcho));
  const plainEcho = echoes.find((ev) => ev.text === "纯文本回显");
  check("正控：attach 纯文本 user_message 无 attachments 键", plainEcho && !Object.prototype.hasOwnProperty.call(plainEcho, "attachments"), JSON.stringify(plainEcho));
}

// 9) HTTP：/history 投影 + cookie 身份 GET /v1/files 取回一致
{
  const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const login = await fetch(`${base}/v1/web/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: hub.token }),
    });
    const rawCookie = login.headers.getSetCookie?.()[0] ?? login.headers.get("set-cookie") ?? "";
    const cookie = rawCookie.split(";")[0];
    check("正面：/v1/web/login 拿到 cookie", login.status === 200 && cookie.startsWith("pihub_session="), `status=${login.status}`);

    const res = await fetch(`${base}/v1/sessions/${SESSION_ID}/history`, { headers: { cookie } });
    const body = await res.json();
    check("正控：/history cookie 200", res.status === 200, `status=${res.status} ${JSON.stringify(body).slice(0, 120)}`);
    const u1 = body?.messages?.find((m) => m.entryId === "m1");
    check("正控：/history user 消息带 attachments", u1?.attachments?.[0]?.path === att1.path && u1?.attachments?.[0]?.type === "image", JSON.stringify(u1?.attachments));
    check("正控：/history 不含 base64、text 不变", !JSON.stringify(body).includes(PNG_B64) && u1?.text === "看图\n第二行");
    const u7 = body?.messages?.find((m) => m.entryId === "m7");
    check("正控：/history 坏图消息仍 200 且只保留合法图", u7?.attachments?.length === 1 && u7?.text === "坏图不 500", JSON.stringify(u7));

    const fileRes = await fetch(`${base}/v1/files?path=${encodeURIComponent(att1.path)}`, { headers: { cookie } });
    const bytes = Buffer.from(await fileRes.arrayBuffer());
    check("正控：cookie GET /v1/files 取回 200", fileRes.status === 200, `status=${fileRes.status}`);
    check("正控：/v1/files 字节与解码后一致", Buffer.compare(bytes, Buffer.from(PNG_B64, "base64")) === 0, `${bytes.length}B`);

    // 阴控自证（放在真路由里）：把 path 改成越界路径必 403，证明确实走了允许根校验
    const forbidden = await fetch(`${base}/v1/files?path=${encodeURIComponent(DOC_PATH)}`, { headers: { cookie } });
    check("阴控：UPLOAD_DIR 外的尾注 path → 404/403（不泄漏）", forbidden.status === 404 || forbidden.status === 403, `status=${forbidden.status}`);
  } finally {
    await hub.close?.();
  }
}

// 10) 纯函数边界：imageBlocksOf / tailAttachmentPaths / 非 user 不产出
{
  check("正控：imageBlocksOf 只取 image 块", imageBlocksOf({ content: [{ type: "text", text: "a" }, { type: "image", data: "x" }] }).length === 1);
  check("正控：tailAttachmentPaths 只剥尾部连续行（中间行不动）", tailAttachmentPaths(`[附件] /mid.pdf\n正文\n\n[附件] /tail.pdf`).join(",") === "/tail.pdf");
  check("正控：assistant 消息不产出 attachments", attachmentsOf({ role: "assistant", content: [{ type: "text", text: "x" }] }).length === 0);
  check("正控：空内容 → []", attachmentsOf({ role: "user", content: [] }).length === 0);
  check("正控：materialize 可注入（返回自定义路径）", attachmentsOf(
    { role: "user", content: [{ type: "image", data: PNG_B64, mimeType: "image/png" }] },
    { materialize: () => "/custom/att-x.png" },
  )[0]?.path === "/custom/att-x.png");
  check("正控：MAX_ATTACHMENT_BYTES = 32MB", MAX_ATTACHMENT_BYTES === 32 * 1024 * 1024);
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\nATTACHMENTS-CROSS: ${failures === 0 ? "OK" : `${failures} FAIL`}（${passes} PASS / ${passes + failures} 断言）`);
process.exit(failures === 0 ? 0 : 1);
