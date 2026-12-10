import assert from "node:assert/strict";
import { test } from "node:test";
import { parseLearningCommand } from "../../src/capabilities/learning/commands.js";

test("course menu labels trigger the corresponding command only on a full match", () => {
  for (const [label, command] of [
    ["提交批改", "/submit"], ["跳过本集", "/skip"],
    ["切换专题", "/topic"], ["学习进度", "/stats"],
  ] as const) {
    assert.deepEqual(parseLearningCommand(label), parseLearningCommand(command));
  }
  assert.equal(parseLearningCommand("我想了解我的学习进度"), null);
  assert.equal(parseLearningCommand("跳过本集是什么意思？"), null);
});
