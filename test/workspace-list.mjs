#!/usr/bin/env node
/**
 * `GET /v1/workspace?list=1` 一级目录列举（PLAN mobile-r6 §5：移动端路径联想的数据源）。
 * 真 http server、127.0.0.1:0、不 spawn pi、不碰公网；目录树在 tmp 里现造。
 * 覆盖：默认行为不变（向后兼容）、列举形状、目录优先排序、上限 500、不存在/非目录/无权限的三种答复。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-wslist-"));
process.env.PI_HUB_CONFIG_DIR = tmp;
delete process.env.PI_HUB_NO_AUTH;

const { createHubServer } = await import("../src/server.mjs");

// 现造一棵目录树：2 个目录 + 1 个文件 + 1 个符号链接目录
const root = path.join(tmp, "tree");
fs.mkdirSync(path.join(root, "beta"), { recursive: true });
fs.mkdirSync(path.join(root, "alpha"), { recursive: true });
fs.writeFileSync(path.join(root, "readme.txt"), "x");
fs.symlinkSync(path.join(root, "beta"), path.join(root, "link-to-beta"));

// 大目录：验证 500 上限（不需要真 501 个文件，用 520 个空文件）
const big = path.join(tmp, "big");
fs.mkdirSync(big);
for (let i = 0; i < 520; i++) fs.writeFileSync(path.join(big, `f${String(i).padStart(4, "0")}`), "");

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

try {
  const loginRes = await fetch(`${base}/v1/web/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: hub.token }),
  });
  const raw = loginRes.headers.getSetCookie?.()[0] ?? loginRes.headers.get("set-cookie") ?? "";
  const cookie = raw.split(";")[0];
  const get = (p) => fetch(base + p, { headers: { cookie } });

  // ---------- 向后兼容：不带 list=1 的老行为一字不变 ----------
  {
    const res = await get(`/v1/workspace?path=${encodeURIComponent(root)}`);
    const body = await res.json();
    check("无 list=1 → 200 {path,exists,isDir} 且不带 entries/home",
      res.status === 200 && body.exists === true && body.isDir === true && !("entries" in body) && !("home" in body),
      JSON.stringify(body));
    const miss = await get(`/v1/workspace?path=${encodeURIComponent(path.join(tmp, "nope"))}`);
    const missBody = await miss.json();
    check("无 list=1 且路径不存在 → 200 exists:false（老客户端靠这个判新增工作区）",
      miss.status === 200 && missBody.exists === false && missBody.isDir === false, JSON.stringify(missBody));
  }

  // ---------- list=1：形状 ----------
  {
    const res = await get(`/v1/workspace?path=${encodeURIComponent(root)}&list=1`);
    const body = await res.json();
    check("list=1 → 200 带 home", res.status === 200 && typeof body.home === "string" && body.home.startsWith("/"), JSON.stringify(body).slice(0, 160));
    check("list=1 → entries 是数组且 path 是绝对路径", Array.isArray(body.entries) && path.isAbsolute(body.path));
    const names = body.entries.map((e) => e.name);
    check("entries 覆盖目录/文件/符号链接目录", ["alpha", "beta", "readme.txt", "link-to-beta"].every((n) => names.includes(n)), names.join(","));
    const dirFlag = Object.fromEntries(body.entries.map((e) => [e.name, e.isDir]));
    check("isDir 判定：alpha/beta/link-to-beta 为真，readme.txt 为假",
      dirFlag.alpha === true && dirFlag.beta === true && dirFlag["link-to-beta"] === true && dirFlag["readme.txt"] === false,
      JSON.stringify(dirFlag));
    check("目录排在文件前（联想列表先给可进入的）",
      names.indexOf("readme.txt") > names.indexOf("alpha") && names.indexOf("readme.txt") > names.indexOf("beta"), names.join(","));
    check("entry 只有 name/isDir 两个键（不泄漏绝对路径）",
      body.entries.every((e) => Object.keys(e).sort().join(",") === "isDir,name"));
  }

  // ---------- list=1：上限 ----------
  {
    const res = await get(`/v1/workspace?path=${encodeURIComponent(big)}&list=1`);
    const body = await res.json();
    check("大目录 entries 截到 500 条", res.status === 200 && body.entries.length === 500, `got ${body.entries?.length}`);
  }

  // ---------- list=1：错误面 ----------
  {
    const miss = await get(`/v1/workspace?path=${encodeURIComponent(path.join(tmp, "nope"))}&list=1`);
    const missBody = await miss.json();
    check("list=1 且路径不存在 → 404 file_not_found", miss.status === 404 && missBody.error?.code === "file_not_found", JSON.stringify(missBody));
    const file = await get(`/v1/workspace?path=${encodeURIComponent(path.join(root, "readme.txt"))}&list=1`);
    const fileBody = await file.json();
    check("list=1 且目标是文件 → 200 isDir:false + 空 entries", file.status === 200 && fileBody.isDir === false && Array.isArray(fileBody.entries) && fileBody.entries.length === 0, JSON.stringify(fileBody).slice(0, 120));
    if (process.getuid?.() !== 0) {
      const locked = path.join(tmp, "locked");
      fs.mkdirSync(locked);
      fs.chmodSync(locked, 0o000);
      const res = await get(`/v1/workspace?path=${encodeURIComponent(locked)}&list=1`);
      const body = await res.json().catch(() => ({}));
      fs.chmodSync(locked, 0o700);
      check("无权限目录 → 403 path_not_allowed（客户端据此退化）", res.status === 403 && body.error?.code === "path_not_allowed", `status=${res.status}`);
    } else {
      console.log("SKIP 无权限目录 → 403：当前以 root 运行，chmod 000 不生效");
    }
    const noPath = await get("/v1/workspace?list=1");
    check("缺 path → 400", noPath.status === 400);
    await noPath.text();
  }

  // ---------- 未登录 ----------
  {
    const res = await fetch(`${base}/v1/workspace?path=${encodeURIComponent(root)}&list=1`);
    const body = await res.json();
    check("未登录 → 401 unauthorized（目录列举不裸奔）", res.status === 401 && body.error?.code === "unauthorized");
  }
} finally {
  await hub.close?.();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nWORKSPACE-LIST: ${failures === 0 ? "OK" : `${failures} FAIL`}`);
process.exit(failures === 0 ? 0 : 1);
