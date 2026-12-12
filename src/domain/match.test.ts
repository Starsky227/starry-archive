import test from "node:test";
import assert from "node:assert/strict";

import {
  TITLE_MATCH_THRESHOLD,
  autoMatchTitles,
  normalizeTitle,
  titleSimilarity,
} from "./match.ts";

test("标题归一化：全角转半角、合并空白、忽略大小写", () => {
  assert.equal(normalizeTitle("  ＡＢＣ　城 "), "abc 城");
  assert.equal(normalizeTitle("山铜城"), "山铜城");
});

test("相似度：包含关系算非常相似，不相关标题低于阈值", () => {
  assert.ok(titleSimilarity("山铜城", "山铜城（首都）") >= 0.9);
  assert.ok(titleSimilarity("港口议会", "港口议会厅") >= 0.9);
  assert.ok(titleSimilarity("北境矿脉", "南境矿脉") < TITLE_MATCH_THRESHOLD);
  assert.ok(titleSimilarity("第1章", "第2章") < TITLE_MATCH_THRESHOLD);
  assert.equal(titleSimilarity("", "山铜城"), 0);
});

test("相似度：两字泛词不靠包含关系强行匹配", () => {
  assert.ok(titleSimilarity("山铜", "山铜城") < TITLE_MATCH_THRESHOLD);
  assert.ok(titleSimilarity("港口", "港口议会厅") < TITLE_MATCH_THRESHOLD);
});

test("相似度：忽略标点差异", () => {
  assert.ok(titleSimilarity("第一章：起点", "第一章 起点") >= 0.99);
  assert.ok(titleSimilarity("山铜城·首都", "山铜城（首都）") >= 0.9);
});

test("自动匹配：先精确，再相似，且一对一", () => {
  const matches = autoMatchTitles(
    ["山铜城", "港口议会", "北境矿脉"],
    ["山铜城（首都）", "港口议会厅", "南境矿脉", "额外条目"],
  );
  assert.deepEqual(
    matches.map((match) => [match.leftIndex, match.rightIndex, match.kind]),
    [
      [0, 0, "similar"],
      [1, 1, "similar"],
    ],
  );
});

test("自动匹配：精确匹配优先占用，不会被相似匹配抢走", () => {
  const matches = autoMatchTitles(["港口", "港口议会"], ["港口议会", "港口"]);
  assert.equal(matches.length, 2);
  assert.deepEqual(
    matches.map((match) => [match.leftIndex, match.rightIndex, match.kind]),
    [
      [1, 0, "exact"],
      [0, 1, "exact"],
    ],
  );
});

test("自动匹配：重名只连一条，其余留给用户手动处理", () => {
  const matches = autoMatchTitles(["A 城"], ["A 城", "A 城"]);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].kind, "exact");
});
