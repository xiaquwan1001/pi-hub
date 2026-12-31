// 离线跨入口回归：node test/web-session-index.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { rowLabel } from "../packages/web/drawer.js";
import { firstUserTextFromItems, sessionResumeInfoText, sessionTitleFull } from "../packages/web/model-format.js";
import { advancedSearchInput, DEFAULT_SEARCH_SCOPES } from "../packages/web/search-hits.js";

const twelve = "一二三四五六七八九十甲乙";
const questions = ["请继续", " 继续", "，接下来呢？", "\n请继续", "\r\n请继续"];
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
        const preview = pasted + questions[round % questions.length];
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

test("紧贴 UUID 追问：多层标题和已夹入旧命令残片的索引都能再复制", () => {
  const id = randomUUID();
  const command = "pi --session " + randomUUID();
  for (const [title, expected] of [
    ["title: title: title: 插…", "插…"],
    ["插… pi --session 123abc…", "插…"],
    ["插件会自动… pi --sessio…", "插件会自动…"],
    ["说明 pi --session 123abc…", "说明 pi --session 123abc…"],
  ]) {
    const preview = `title: ${title}\n${command}讲解下一步\n后续说明`;
    assert.equal(rowLabel(id, { preview }), expected.slice(0, 20));
    assert.equal(sessionTitleFull({ firstUserText: preview }), expected);
    assert.equal(sessionResumeInfoText({ id, title: preview }), `title: ${expected}\npi --session ${id}`);
    assert.equal(advancedSearchInput(preview, DEFAULT_SEARCH_SCOPES).query, preview);
  }
  assert.equal(sessionResumeInfoText({ id, title: command + "请继续" }), "pi --session " + id);
});

test("不把正文、无效 UUID、手动命名或普通命令说明当作嵌套索引", () => {
  const command = "pi --session " + randomUUID();
  for (const invalid of [command + "f", command + "-extra", command.slice(0, -1), "pi --session " + "0".repeat(36)]) {
    assert.equal(sessionTitleFull({ preview: "title: 示例\n" + invalid + "继续" }), "title: 示例");
  }
  const literal = "说明 pi --session 123abc…";
  assert.equal(sessionTitleFull({ preview: literal }), literal);
  assert.equal(sessionTitleFull({ name: literal, preview: "title: 示例\n" + command + "继续" }), literal);
  assert.equal(sessionTitleFull({ preview: "正文引用 title: 示例\n" + command + "继续" }), "正文引用 title: 示例");
});
