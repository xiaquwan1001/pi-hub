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
  test(`索引分隔 ${JSON.stringify(gap)}：无追问保留标题，带追问取本轮追问`, () => {
    for (const [title, expected] of titles) {
      const id = randomUUID();
      const index = sessionResumeInfoText({ id, title });
      const pasted = index.replace("\n", gap);

      // 只有整段索引：抽屉、标题和再次复制都保留索引标题。
      const only = Object.freeze({ id: randomUUID(), preview: pasted });
      assert.equal(rowLabel(only.id, only), expected.slice(0, 20));
      assert.equal(sessionTitleFull(only), expected);
      assert.equal(sessionResumeInfoText({ id: only.id, title: firstUserTextFromItems([{ role: "user", text: pasted }]) }),
        `title: ${expected}\npi --session ${only.id}`);

      // 索引 + 追问：标题和再次复制都取本轮追问；搜索整段索引只查 ID，带追问则按正文。
      for (const question of questions) {
        const preview = pasted + question;
        const prompt = question.trim();
        const row = Object.freeze({ id: randomUUID(), preview });
        assert.equal(rowLabel(row.id, row), prompt.slice(0, 20));
        assert.equal(sessionTitleFull(row), prompt);
        assert.equal(sessionResumeInfoText({ id: row.id, title: preview }),
          sessionResumeInfoText({ id: row.id, title: prompt }));
      }
      const hit = advancedSearchInput(pasted, DEFAULT_SEARCH_SCOPES);
      assert.deepEqual(hit.scopes, ["id"]);
      assert.equal(hit.query, id);
      const preview = pasted + questions[0];
      const body = advancedSearchInput(preview, hit.scopes, hit.previousScopes);
      assert.equal(body.query, preview);
      assert.deepEqual(body.scopes, DEFAULT_SEARCH_SCOPES);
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
    const only = `title: ${title}\n${command}`;
    assert.equal(rowLabel(id, { preview: only }), expected.slice(0, 20));
    assert.equal(sessionTitleFull({ firstUserText: only }), expected);
    assert.equal(sessionResumeInfoText({ id, title: only }), `title: ${expected}\npi --session ${id}`);

    const preview = `${only}讲解下一步\n后续说明`;
    assert.equal(rowLabel(id, { preview }), "讲解下一步");
    assert.equal(sessionTitleFull({ firstUserText: preview }), "讲解下一步");
    assert.equal(sessionResumeInfoText({ id, title: preview }), `title: 讲解下一步 后续说明\npi --session ${id}`);
    assert.equal(advancedSearchInput(preview, DEFAULT_SEARCH_SCOPES).query, preview);
  }
  assert.equal(sessionResumeInfoText({ id, title: command }), "pi --session " + id);
  assert.equal(sessionResumeInfoText({ id, title: command + "请继续" }), `title: 请继续\npi --session ${id}`);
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
