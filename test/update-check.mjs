#!/usr/bin/env node
/**
 * 更新检查（src/update-check.mjs）纯单测：不 spawn curl、不访问网络（fetchJson 全部注入）。
 * 覆盖：compareVersions（含 -pre）/ tagToVersion / C4 响应形状 / 1 h 缓存 / 上游全挂时回 error 不抛。
 */
import { HUB_VERSION, UpdateChecker, compareVersions, curlArgs, tagToVersion, updateNotice } from "../src/update-check.mjs";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------- compareVersions ----------
{
  const cases = [
    ["0.3.0", "0.3.0", 0],
    ["0.3.0", "0.2.9", 1],
    ["0.2.9", "0.3.0", -1],
    ["1.0.0", "0.99.99", 1],
    ["0.10.0", "0.9.9", 1],
    ["v0.3.0", "0.3.0", 0],
    ["1.0.0-rc.1", "1.0.0", -1],
    ["1.0.0", "1.0.0-rc.1", 1],
    ["1.0.0-alpha", "1.0.0-beta", -1],
    ["1.0.0-alpha.2", "1.0.0-alpha.10", -1],
    ["1.0.0-alpha", "1.0.0-alpha.1", -1],
    ["1.0.0-1", "1.0.0-alpha", -1],
    ["2.0.0", "10.0.0", -1],
  ];
  for (const [a, b, want] of cases) {
    const got = compareVersions(a, b);
    check(`compareVersions(${a}, ${b}) = ${want}`, got === want, `got ${got}`);
  }
  check("compareVersions 反对称", compareVersions("1.2.3", "1.2.4") === -compareVersions("1.2.4", "1.2.3"));
  check("compareVersions 坏输入不抛", compareVersions("abc", "0.1.0") !== undefined && compareVersions(undefined, undefined) === 0);
}

// ---------- curl 参数（回归：403 曾被 ~/.curlrc 的 retry 拖成 12.6 s 静默） ----------
{
  const args = curlArgs("https://api.github.com/x", { timeoutMs: 8000 });
  const at = (flag) => args[args.indexOf(flag) + 1];
  check("curl 参数里有 --retry 0（不吃 ~/.curlrc 的 retry=5）", at("--retry") === "0", `got ${at("--retry")}`);
  check("curl 总时限 = timeoutMs", at("--max-time") === "8", `got ${at("--max-time")}`);
  check("curl 连接超时 <= 3 s（建链不吃光整份预算）", Number(at("--connect-timeout")) <= 3, `got ${at("--connect-timeout")}`);
  check("curl 参数末尾是 URL", args[args.length - 1] === "https://api.github.com/x");
  const tight = curlArgs("https://x", { timeoutMs: 1000 });
  check("timeoutMs 很小时 max-time 不为 0", tight[tight.indexOf("--max-time") + 1] === "1", `got ${tight[tight.indexOf("--max-time") + 1]}`);
}

// ---------- tagToVersion ----------
{
  check("tagToVersion 去掉 v", tagToVersion({ tag_name: "v0.3.0" }) === "0.3.0");
  check("tagToVersion 无 v 原样", tagToVersion({ tag_name: "0.3.0" }) === "0.3.0");
  check("tagToVersion 回落到 name", tagToVersion({ name: "v1.2.3" }) === "1.2.3");
  check("tagToVersion 缺字段返回 null", tagToVersion({}) === null && tagToVersion(null) === null);
}

// ---------- UpdateChecker ----------
{
  let now = Date.parse("2026-03-01T00:00:00Z");
  const calls = [];
  const checker = new UpdateChecker({
    now: () => now,
    fetchJson: async (url) => {
      calls.push(url);
      if (url.includes("pi-hub-android")) return { tag_name: "v0.5.0" };
      return { tag_name: "v0.4.0" };
    },
  });

  const info = await checker.get({ androidCurrent: "0.2.0" });
  check("形状: checkedAt / source / error", Number.isFinite(Date.parse(info.checkedAt)) && info.source === "github" && info.error === null);
  check("形状: server.current 取 package.json 版本", info.server.current === HUB_VERSION, info.server.current);
  check("形状: 两仓 latest 从 tag 解析", info.server.latest === "0.4.0" && info.android.latest === "0.5.0");
  check("形状: url 指向 releases/latest", info.server.url.endsWith("/xiaquwan1001/pi-hub/releases/latest") && info.android.url.endsWith("/pi-hub-android/releases/latest"));
  check("形状: android.current 回填", info.android.current === "0.2.0");
  check("首轮请求两个仓库的 API", calls.length === 2 && calls.some((u) => u.includes("api.github.com/repos/xiaquwan1001/pi-hub/releases/latest")), calls.join(","));

  // 缓存在 TTL 内不重复取数
  now += 30 * 60 * 1000;
  const cached = await checker.get({ androidCurrent: "0.2.0" });
  check("1 h 内走缓存（不再请求）", calls.length === 2 && cached.server.latest === "0.4.0");
  check("缓存命中时 checkedAt 保持首次检查时间", cached.checkedAt === info.checkedAt, `${cached.checkedAt} vs ${info.checkedAt}`);

  // 过期后重新取数
  now += 31 * 60 * 1000;
  await checker.get();
  check("超过 1 h 重新取数", calls.length === 4);
  check("未传 androidCurrent 时为 null", (await checker.get()).android.current === null);
}

// ---------- 上游全失败 ----------
{
  const checker = new UpdateChecker({
    fetchJson: async () => {
      throw new Error("curl exit 6: Could not resolve host");
    },
  });
  let threw = false;
  let info = null;
  try {
    info = await checker.get({ androidCurrent: "0.2.0" });
  } catch {
    threw = true;
  }
  check("上游全失败不抛", threw === false);
  check("上游全失败回 error 字符串", typeof info?.error === "string" && info.error.includes("Could not resolve host"), info?.error ?? "");
  check("上游全失败 latest 为 null（不是 500）", info?.server.latest === null && info?.android.latest === null);
  check("上游全失败仍带当前版本", info?.server.current === HUB_VERSION);

  // 只有一个仓库挂：另一个照常给结果，error 只提挂的那个
  const partial = new UpdateChecker({
    fetchJson: async (url) => {
      if (url.includes("android")) throw new Error("timeout");
      return { tag_name: "v0.4.0" };
    },
  });
  const mixed = await partial.get();
  check("单仓失败不影响另一仓", mixed.server.latest === "0.4.0" && mixed.android.latest === null && /android/.test(mixed.error ?? ""));
}

// ---------- updateNotice：serve 启动时那一行「有新版」（纯函数） ----------
const notices = [
  [{ current: "0.9.0", latest: "0.10.0" }, true, "0.9.0 → 0.10.0"],
  [{ current: "0.9.0", latest: "v0.9.1" }, true, "v0.9.1"],
  [{ current: "0.9.0", latest: "0.9.0" }, false, ""],
  [{ current: "0.9.0", latest: "0.8.9" }, false, ""],
  [{ current: "1.0.0-rc.1", latest: "1.0.0" }, true, "1.0.0"],
  [{ current: "0.9.0", latest: null }, false, ""],
  [{}, false, ""],
];
for (const [args, want, expectText] of notices) {
  const got = updateNotice(args);
  check(`updateNotice(${JSON.stringify(args)}) ${want ? "提醒" : "不提醒"}`, Boolean(got) === want, got ?? "null");
  if (want) check(`updateNotice 行内含 ${expectText}`, got.includes(expectText), got);
}
check("updateNotice 默认命令是 npm 全局升级", (updateNotice({ current: "0.1.0", latest: "0.2.0" }) ?? "").includes("npm i -g pi-hub-server@latest"));
check("updateNotice 可换命令（源码仓/容器）", (updateNotice({ current: "0.1.0", latest: "0.2.0", command: "cd repo && git pull" }) ?? "").includes("cd repo && git pull"));

// ---------- 更新内容（PLAN update-settings-r1 §2.1：currentNotes / newer / android.notes） ----------
{
  const checker = new UpdateChecker({
    fetchJson: async (url) =>
      url.includes("pi-hub-android")
        ? { tag_name: "v0.5.0", body: "## v0.5.0 — 2026-12-07\n**安卓主题与设置归类**\n- 主题模式真正生效\n- 设置分成 6 类" }
        : { tag_name: "v0.4.1" },
  });
  const info = await checker.get({ androidCurrent: "0.5.0" });
  check("server.currentNotes 取本机 CHANGELOG 的当前版本段", info.server.currentNotes?.version === HUB_VERSION && (info.server.currentNotes.items ?? []).length >= 3, JSON.stringify(info.server.currentNotes?.version));
  check("currentNotes 有日期（用户看到的「这一版是什么时候的」）", typeof info.server.currentNotes?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(info.server.currentNotes.date), info.server.currentNotes?.date ?? "");
  check("currentNotes 条目是纯文本（无 markdown 标记）", (info.server.currentNotes?.items ?? []).every((t) => !t.includes("**") && !t.includes("`")));
  check("远端 latest 比 current 旧 ⇒ newer 为空（不乱报旧版本）", Array.isArray(info.server.newer) && info.server.newer.length === 0);
  check("android.notes 从 release body 解析（同一个响应，不多发请求）", info.android.notes?.version === "0.5.0" && info.android.notes.items.length === 2, JSON.stringify(info.android.notes));
  check("android.latest 取不到 ⇒ notes=null（契约 null = 没取到）", (await new UpdateChecker({ fetchJson: async () => { throw new Error("offline"); } }).get()).android.notes === null);
}

{
  // newer：本机 CHANGELOG 比运行版本新（git pull 了新版本但还没重启）时，要能提前看到改动。
  const ahead = new UpdateChecker({
    fetchJson: async (url) => (url.includes("android") ? { tag_name: "v0.5.0" } : { tag_name: "v9.9.10", body: "" }),
    changelogText: [
      "## v9.9.10 — 2026-02-01",
      "**最新一版**",
      "- 第十版",
      "## v9.9.9 — 2026-01-15",
      "- 第九版",
      "## v0.1.0 — 2025-01-01",
      "- 很早的版本",
    ].join("\n"),
  });
  const info = await ahead.get();
  check("newer 只留「比 current 新且不晚于 latest」的段，新→旧", info.server.newer.map((n) => n.version).join(",") === "9.9.10,9.9.9", info.server.newer.map((n) => n.version).join(","));
  check("newer 的段带 items（展开能看到具体改动）", info.server.newer[0].items[0] === "第十版");
  check("注入的 CHANGELOG 里没有当前版本段 ⇒ currentNotes=null", info.server.currentNotes === null);
  const bounded = await new UpdateChecker({ fetchJson: async () => ({ tag_name: "v9.9.9" }), changelogText: "## v9.9.10 — 2026-02-01\n- 超过 latest 的段\n## v9.9.9 — 2026-01-15\n- 正好 latest\n" }).get();
  check("newer 上界是 latest（比 latest 还新的段不算「有新版」）", bounded.server.newer.map((n) => n.version).join(",") === "9.9.9", bounded.server.newer.map((n) => n.version).join(","));
}

console.log(failures === 0 ? "UPDATE-CHECK: OK" : `UPDATE-CHECK: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
