#!/usr/bin/env node
// 一次性登录码模块（auth-multi PLAN M4 / AUTH-2）。纯内存 + 注入时钟，不联网、不 spawn。
import assert from "node:assert/strict";
import {
  CROCKFORD_ALPHABET,
  OTP_TTL_MS,
  createOtpStore,
  formatOtpCode,
  normalizeOtpCode,
} from "../src/otp.mjs";

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
    console.log(`  FAIL ${name} — ${err.message}`);
  }
}

/** 可注入时钟：同一 store 内手工推进 ms。 */
function makeClock(start = 1_700_000_000_000) {
  let value = start;
  return { now: () => value, advance: (ms) => (value += ms), set: (ms) => (value = ms) };
}

const DIGITS_ONLY = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

check("创建 → 兑换成功，返回绑定的 meta", () => {
  const clock = makeClock();
  const store = createOtpStore({ now: clock.now });
  const created = store.create({ meta: { uaHash: "aaa" } });
  assert.equal(created.expiresAt, clock.now() + OTP_TTL_MS, "expiresAt = createdAt + ttlMs");
  const result = store.redeem(created.code, { meta: { uaHash: "aaa" } });
  assert.equal(result.ok, true, "首次兑换应成功");
  assert.deepEqual(result.meta, { uaHash: "aaa" });
});

check("同一码二次兑换 → used（单次消费）", () => {
  const clock = makeClock();
  const store = createOtpStore({ now: clock.now });
  const { code } = store.create();
  assert.equal(store.redeem(code).ok, true);
  const again = store.redeem(code);
  assert.equal(again.ok, false);
  assert.equal(again.reason, "used");
});

check("带横杠/小写/空格输入也能兑换（normalize + format 一致）", () => {
  const clock = makeClock();
  const store = createOtpStore({ now: clock.now });
  const { code } = store.create();
  const bare = normalizeOtpCode(code);
  assert.equal(formatOtpCode(bare), code, "format(normalize(code)) 应还原展示形式");
  assert.equal(store.redeem(` ${bare.toLowerCase()} `).ok, true);
});

check("码格式：8 位 Crockford base32，展示 XXXX-XXXX，不含 I/L/O/U", () => {
  const clock = makeClock();
  const store = createOtpStore({ now: clock.now });
  for (let i = 0; i < 50; i += 1) {
    const { code } = store.create();
    assert.match(code, DIGITS_ONLY, `非法展示形式：${code}`);
    const bare = normalizeOtpCode(code);
    assert.equal(bare.length, 8);
    for (const char of bare) assert.ok(CROCKFORD_ALPHABET.includes(char), `字符集外：${char}`);
  }
});

check("过期 → expired；未过期前一毫秒仍可用", () => {
  const clock = makeClock();
  const store = createOtpStore({ now: clock.now, ttlMs: 10_000 });
  const alive = store.create();
  clock.advance(9_999);
  assert.equal(store.redeem(alive.code).ok, true, "TTL 前应成功");

  const stale = store.create();
  clock.advance(10_000);
  const result = store.redeem(stale.code);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "expired");
});

check("未知码与格式非法码 → unknown", () => {
  const clock = makeClock();
  const store = createOtpStore({ now: clock.now });
  store.create();
  assert.equal(store.redeem("ZZZZ-ZZZZ").reason, "unknown", "不存在但格式合法");
  assert.equal(store.redeem("short").reason, "unknown", "长度不足");
  assert.equal(store.redeem("ABCD-EFG!").reason, "unknown", "字符集外");
  assert.equal(store.redeem(undefined).reason, "unknown", "非字符串");
});

check("meta 不匹配 → 拒绝，且不消费该码", () => {
  const clock = makeClock();
  const store = createOtpStore({ now: clock.now });
  const { code } = store.create({ meta: { uaHash: "bbb" } });
  const wrong = store.redeem(code, { meta: { uaHash: "ccc" } });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.reason, "meta_mismatch");
  assert.equal(store.redeem(code).reason, "meta_mismatch", "未给 meta 时绑定码 fail closed");
  const right = store.redeem(code, { meta: { uaHash: "bbb" } });
  assert.equal(right.ok, true, "正确 meta 仍可兑换");
});

check("未绑定 meta 的码：给了 meta 也放行", () => {
  const clock = makeClock();
  const store = createOtpStore({ now: clock.now });
  const { code } = store.create();
  assert.equal(store.redeem(code, { meta: { uaHash: "任意" } }).ok, true);
});

check("失败计数上限 → too_many，码作废（正确 meta 也拒绝）", () => {
  const clock = makeClock();
  const store = createOtpStore({ now: clock.now, maxFailures: 2 });
  const { code } = store.create({ meta: { uaHash: "ddd" } });
  assert.equal(store.redeem(code, { meta: { uaHash: "x" } }).reason, "meta_mismatch");
  assert.equal(store.redeem(code, { meta: { uaHash: "y" } }).reason, "too_many");
  assert.equal(store.redeem(code, { meta: { uaHash: "ddd" } }).reason, "too_many");
  assert.equal(store.list()[0].failures, 2, "failures 计数可见");
  assert.equal(store.list()[0].usedAt, null, "被限次的码不算消费");
});

check("maxEntries 上限淘汰：先删过期，再按插入顺序删最旧", () => {
  const clock = makeClock();
  const store = createOtpStore({ now: clock.now, ttlMs: 1_000, maxEntries: 2 });
  const oldest = store.create();
  const middle = store.create();
  const fresh = store.create();
  assert.equal(store.list().length, 2, "上限 2 生效");
  assert.equal(store.redeem(oldest.code).reason, "unknown", "最旧的码被淘汰");
  assert.equal(store.redeem(middle.code).ok, true, "次旧的码仍可用");
  assert.equal(store.redeem(fresh.code).ok, true, "最新的码保留");
});

check("maxEntries 淘汰优先清过期条目，不误删有效码", () => {
  const clock = makeClock();
  const store = createOtpStore({ now: clock.now, ttlMs: 100, maxEntries: 2 });
  store.create(); // t=0，exp=100
  clock.advance(10);
  const live = store.create(); // t=10，exp=110
  clock.advance(110); // t=120，两条都已过期
  const fresh = store.create();
  assert.equal(store.list().length, 1, `过期条目先被清掉，实际 ${store.list().length}`);
  assert.equal(store.list()[0].id, fresh.id);
  assert.equal(store.redeem(live.code).reason, "unknown", "过期条目已被清掉，不再留 tombstone");
});

check("prune 只清过期条目并返回数量", () => {
  const clock = makeClock();
  const store = createOtpStore({ now: clock.now, ttlMs: 1_000 });
  store.create();
  store.create();
  assert.equal(store.prune(), 0, "无过期时删除 0");
  clock.advance(1_000);
  assert.equal(store.prune(), 2);
  assert.deepEqual(store.list(), []);
});

check("list 不泄露明文码/哈希，只给元数据", () => {
  const clock = makeClock();
  const store = createOtpStore({ now: clock.now });
  const created = store.create({ meta: { uaHash: "eee" } });
  const bare = normalizeOtpCode(created.code);
  const listed = store.list();
  assert.equal(listed.length, 1);
  const serialized = JSON.stringify(listed);
  assert.ok(!serialized.includes(bare), "不得出现明文码");
  assert.ok(!serialized.includes(created.code), "不得出现展示形式");
  assert.deepEqual(Object.keys(listed[0]).sort(), [
    "createdAt",
    "expired",
    "expiresAt",
    "failures",
    "id",
    "meta",
    "usedAt",
  ], "字段白名单：无 code/hash");
  assert.deepEqual(listed[0].meta, { uaHash: "eee" });
});

console.log(`OTP: ${failures.length === 0 ? "OK" : `FAIL (${failures.length})`} — ${passed} checks passed`);
if (failures.length > 0) {
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}
process.exit(0);
