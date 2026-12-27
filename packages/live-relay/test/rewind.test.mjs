// Owner-side rewind handler（hub control op `rewind`）正控 + 负控：导航、守卫、哨兵、错误码。
import assert from "node:assert/strict";
import test from "node:test";

import { REWIND_PIN_ENTRY, entryTextFor, executeRewind, expectedLeafFor, landingOfEntry } from "../src/rewind.mjs";

const ENTRIES = [
	{ type: "message", id: "u1", parentId: null, message: { role: "user", content: [{ type: "text", text: "第一句" }] } },
	{ type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: "汇报" }] } },
	{ type: "message", id: "u2", parentId: "a1", message: { role: "user", content: "第二句" } },
	{ type: "custom_message", id: "c1", parentId: "u2", content: [{ type: "text", text: "注入" }] },
];

function makeEnv(options = {}) {
	const entries = options.entries ?? ENTRIES;
	let leafId = options.leafId === undefined ? "c1" : options.leafId;
	let idle = options.idle !== false;
	let pending = options.pending === true;
	let draft = options.draft ?? "";
	const calls = { navigate: [], abort: 0, wait: 0, pins: [], setEditor: [] };
	const ctx = {
		sessionManager: {
			getEntries: () => entries,
			getBranch: () => entries,
			getLeafId: () => leafId,
		},
		isIdle: () => idle,
		abort: () => {
			calls.abort += 1;
			if (options.idleAfterAbort !== undefined) idle = options.idleAfterAbort;
		},
		waitForIdle: async () => {
			calls.wait += 1;
		},
		hasPendingMessages: () => pending,
		ui: {
			getEditorText: () => draft,
			setEditorText: (text) => {
				calls.setEditor.push(text);
			},
		},
		navigateTree: async (entryId, opts) => {
			calls.navigate.push({ entryId, opts });
			if (options.navigateImpl) return options.navigateImpl({ entryId, opts, setLeaf: (v) => (leafId = v) });
			const target = entries.find((entry) => entry.id === entryId);
			if (!target) return { cancelled: false };
			leafId = expectedLeafFor(target);
			return { cancelled: false };
		},
	};
	if (options.noHostApi) {
		delete ctx.navigateTree;
	}
	const pi = {
		appendEntry: (type, data) => {
			if (options.pinThrows) throw new Error("disk full");
			calls.pins.push({ type, data });
		},
	};
	return { ctx, pi, calls, setLeaf: (v) => (leafId = v), setDraft: (v) => (draft = v), setPending: (v) => (pending = v) };
}

test("landing 口径：user/custom_message ⇒ before（leaf=parentId），其余 ⇒ at（leaf=自身）", () => {
	assert.equal(landingOfEntry(ENTRIES[0]), "before");
	assert.equal(expectedLeafFor(ENTRIES[0]), null);
	assert.equal(landingOfEntry(ENTRIES[1]), "at");
	assert.equal(expectedLeafFor(ENTRIES[1]), "a1");
	assert.equal(landingOfEntry(ENTRIES[3]), "before");
	assert.equal(expectedLeafFor(ENTRIES[3]), "u2");
	assert.equal(entryTextFor(ENTRIES[0]), "第一句");
	assert.equal(entryTextFor(ENTRIES[3]), "注入");
	assert.equal(entryTextFor(ENTRIES[1]), null, "assistant 目标不返回回填文本");
});

test("正常回退 user 目标：原地换叶 + 回填文本 + pi-undo-pin 记实际 leafId", async () => {
	const env = makeEnv({ leafId: "c1" });
	const res = await executeRewind({ ctx: env.ctx, entryId: "u1", pi: env.pi });
	assert.equal(res.ok, true);
	assert.equal(res.entryId, "u1");
	assert.equal(res.leafId, null);
	assert.equal(res.text, "第一句");
	assert.equal(res.unchanged, false);
	assert.equal(res.pin, true);
	assert.deepEqual(env.calls.navigate, [{ entryId: "u1", opts: { summarize: false } }]);
	assert.deepEqual(env.calls.pins, [{ type: REWIND_PIN_ENTRY, data: { v: 1, at: null } }]);
	assert.equal(env.calls.abort, 0, "idle 时不尝试 abort");
});

test("回退到任意 assistant 条目（landing=at）：leaf 落在条目自身且哨兵记 leafId", async () => {
	const env = makeEnv({ leafId: "c1" });
	const res = await executeRewind({ ctx: env.ctx, entryId: "a1", pi: env.pi });
	assert.equal(res.ok, true);
	assert.equal(res.leafId, "a1");
	assert.equal(res.text, null);
	assert.deepEqual(env.calls.pins, [{ type: REWIND_PIN_ENTRY, data: { v: 1, at: "a1" } }]);
});

test("幂等：当前 leaf 已是目标落点 ⇒ unchanged=true，零导航、零哨兵", async () => {
	const env = makeEnv({ leafId: null });
	const res = await executeRewind({ ctx: env.ctx, entryId: "u1", pi: env.pi });
	assert.equal(res.ok, true);
	assert.equal(res.unchanged, true);
	assert.equal(res.pin, false);
	assert.equal(res.leafId, null);
	assert.equal(env.calls.navigate.length, 0);
	assert.equal(env.calls.pins.length, 0);
});

test("错误码：entryId 不存在 ⇒ not_found（零导航/零哨兵）", async () => {
	const env = makeEnv();
	const res = await executeRewind({ ctx: env.ctx, entryId: "ghost", pi: env.pi });
	assert.equal(res.ok, false);
	assert.equal(res.error.code, "not_found");
	assert.equal(env.calls.navigate.length, 0);
	assert.equal(env.calls.pins.length, 0);
});

test("错误码：宿主缺 navigateTree/sessionManager API ⇒ no_host_api", async () => {
	const env = makeEnv({ noHostApi: true });
	const res = await executeRewind({ ctx: env.ctx, entryId: "u1", pi: env.pi });
	assert.equal(res.ok, false);
	assert.equal(res.error.code, "no_host_api");
	const resEmpty = await executeRewind({ ctx: null, entryId: "u1" });
	assert.equal(resEmpty.ok, false);
	assert.equal(resEmpty.error.code, "no_host_api");
});

test("错误码：session_before_tree 取消 ⇒ cancelled，且不写哨兵", async () => {
	const env = makeEnv({
		navigateImpl: () => ({ cancelled: true }),
	});
	const res = await executeRewind({ ctx: env.ctx, entryId: "u1", pi: env.pi });
	assert.equal(res.ok, false);
	assert.equal(res.error.code, "cancelled");
	assert.equal(env.calls.pins.length, 0);
});

test("守卫：生成中 abort 后仍不 idle ⇒ busy（零导航/零哨兵）；abort 后恢复 idle 则可回退", async () => {
	const stuck = makeEnv({ idle: false, idleAfterAbort: false });
	const r1 = await executeRewind({ ctx: stuck.ctx, entryId: "u1", pi: stuck.pi });
	assert.equal(r1.ok, false);
	assert.equal(r1.error.code, "busy");
	assert.equal(stuck.calls.abort, 1);
	assert.equal(stuck.calls.wait, 1);
	assert.equal(stuck.calls.navigate.length, 0);
	assert.equal(stuck.calls.pins.length, 0);

	const recovered = makeEnv({ idle: false, idleAfterAbort: true });
	const r2 = await executeRewind({ ctx: recovered.ctx, entryId: "u1", pi: recovered.pi });
	assert.equal(r2.ok, true);
	assert.equal(recovered.calls.abort, 1);
	assert.equal(recovered.calls.navigate.length, 1);
});

test("守卫：队列 pending ⇒ busy；编辑器非空草稿 ⇒ busy（不覆盖草稿、零导航）", async () => {
	const pending = makeEnv({ pending: true });
	const r1 = await executeRewind({ ctx: pending.ctx, entryId: "u1", pi: pending.pi });
	assert.equal(r1.ok, false);
	assert.equal(r1.error.code, "busy");
	assert.equal(pending.calls.navigate.length, 0);

	const draft = makeEnv({ draft: "用户手敲的草稿" });
	const r2 = await executeRewind({ ctx: draft.ctx, entryId: "u1", pi: draft.pi });
	assert.equal(r2.ok, false);
	assert.equal(r2.error.code, "busy");
	assert.equal(draft.calls.navigate.length, 0);
	assert.equal(draft.calls.setEditor.length, 0, "owner handler 不回填/不覆盖编辑器（回填由客户端做）");
});

test("换叶未生效（leafId 与目标落点不一致）⇒ busy，不谎报成功、不写哨兵", async () => {
	const env = makeEnv({
		leafId: "c1",
		navigateImpl: () => ({ cancelled: false }), // 导航空转，leaf 不动
	});
	const res = await executeRewind({ ctx: env.ctx, entryId: "u1", pi: env.pi });
	assert.equal(res.ok, false);
	assert.equal(res.error.code, "busy");
	assert.match(res.error.message, /did not land/);
	assert.equal(env.calls.pins.length, 0);
});

test("哨兵写失败不把回退判失败（pin=false，导航已生效如实返回）", async () => {
	const env = makeEnv({ pinThrows: true });
	const res = await executeRewind({ ctx: env.ctx, entryId: "u1", pi: env.pi });
	assert.equal(res.ok, true);
	assert.equal(res.pin, false);
	assert.equal(res.leafId, null);
});
