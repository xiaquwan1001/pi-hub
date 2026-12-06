#!/usr/bin/env node
/**
 * 更新检查（src/update-check.mjs）纯单测：不 spawn curl、不访问网络（fetchJson 全部注入）。
 * 覆盖：compareVersions（含 -pre）/ tagToVersion / C4 响应形状 / 1 h 缓存 / 上游全挂时回 error 不抛。
 */
import { HUB_VERSION, UpdateChecker, compareVersions, tagToVersion, updateNotice } from "../src/update-check.mjs";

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

// ---- updateNotice：serve 启动时那一行「有新版」（纯函数） ----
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

console.log(failures === 0 ? "UPDATE-CHECK: OK" : `UPDATE-CHECK: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
