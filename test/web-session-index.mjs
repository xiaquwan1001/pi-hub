// 离线跨入口回归：node test/web-session-index.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { rowLabel } from "../packages/web/drawer.js";
import { firstUserTextFromItems, sessionResumeInfoText, sessionTitleFull } from "../packages/web/model-format.js";
import { advancedSearchInput, DEFAULT_SEARCH_SCOPES } from "../packages/web/search-hits.js";

const twelve = "一二三四五六七八九十甲乙";
const titles = [
  ["短", "短"],
  [twelve, twelve],
  [twelve + "丙", twelve + "…"],
  ["第一行\r\n第二行", "第一行 第二行"],
  ["A👩‍💻B", "A👩‍💻B"],
  ["a".repeat(25), "a".repeat(24) + "…"],
];

for (const gap of ["", " ", "\n", "\r\n"]) {
  test(`索引分隔 ${JSON.stringify(gap)}：带追问跨会话复制 20 轮，抽屉、标题和搜索各取所需`, () => {
    for (const [title, expected] of titles) {
      let id = randomUUID();
      let index = sessionResumeInfoText({ id, title });
      for (let round = 0; round < 20; round++) {
        const pasted = index.replace("\n", gap);
        const preview = pasted + "\n请继续";
        const message = Object.freeze({ role: "user", text: preview });
        const row = Object.freeze({ id: randomUUID(), preview });
        assert.equal(rowLabel(row.id, row), expected.slice(0, 20));
        assert.equal(sessionTitleFull(row), expected);

        // 只有整段索引才切到 ID 搜索，带追问的消息仍按原范围搜索。
        const hit = advancedSearchInput(pasted, DEFAULT_SEARCH_SCOPES);
        assert.deepEqual(hit.scopes, ["id"]);
        assert.equal(hit.query, id);
        const body = advancedSearchInput(preview, hit.scopes, hit.previousScopes);
        assert.equal(body.query, preview);
        assert.deepEqual(body.scopes, DEFAULT_SEARCH_SCOPES);

        id = row.id;
        index = sessionResumeInfoText({ id, title: firstUserTextFromItems([message]) });
        assert.equal(index, `title: ${expected}\npi --session ${id}`);
      }
    }
  });
}
