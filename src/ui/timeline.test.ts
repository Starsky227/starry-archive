import test from "node:test";
import assert from "node:assert/strict";

import { chooseTiers, collectTickMarks, majorLabel, shortLabel } from "./timeline.ts";
import { createAxis, linearIndex } from "../domain/time.ts";

const yq = [
  { label: "年", max: null },
  { label: "季", max: 4 },
];

const ymd = [
  { label: "年", max: null },
  { label: "月", max: 12 },
  { label: "日", max: 31 },
];

const yqAxis = createAxis(yq, [
  [1, 1],
  [2, 3],
]);
const ymdAxis = createAxis(ymd, [[2024, 2, 29]]);

test("年-季：左边界落在 4季 左侧时，视野内的季刻度不会漏画", () => {
  const four = linearIndex([1, 4], yqAxis);
  const left = four - 0.2;
  const marks = collectTickMarks(yqAxis, 1, left, four + 4);

  // 起点必须在左边界左侧（早期版本会从右边才开始，导致整块刻度消失）
  assert.ok(marks[0].index <= left, "第一块刻度不能落在左边界右侧");

  // 视野内的季必须连续，且不含 4季 之后直接跳到 2年1季
  assert.deepEqual(
    marks.map((mark) => mark.stamp).slice(0, 6),
    [
      [1, 3],
      [1, 4],
      [2, 1],
      [2, 2],
      [2, 3],
      [2, 4],
    ],
  );
  for (let i = 1; i < marks.length; i += 1) {
    assert.equal(marks[i].index - marks[i - 1].index, 1, "季与季之间不应有空位");
  }
});

test("年-季：粗刻度占位后，边界上只保留一块刻度", () => {
  const years = collectTickMarks(yqAxis, 0, -1, 12);
  const taken = new Set(years.map((mark) => mark.index));
  const seasons = collectTickMarks(yqAxis, 1, -1, 12, taken);

  assert.ok(
    seasons.every((mark) => !taken.has(mark.index)),
    "细刻度不应与粗刻度重叠",
  );
  // 1年 之后直接是 2季（1季 与 1年 是同一个时刻）
  assert.deepEqual(seasons[0].stamp, [1, 2]);
  assert.equal(shortLabel(seasons[0].stamp, yq, 1), "2季");
});

test("年-季：放大到底时「季」成为主轴并带标签", () => {
  const tiers = chooseTiers(yqAxis, 120);
  assert.equal(tiers.major, 1, "最细一级（季）应当成为主刻度");
  assert.equal(tiers.fine, null);
  assert.equal(majorLabel([1, 3], yq, 1), "1年3季");
});

test("年-季：中等缩放时年作主刻度、季作短标签细刻度", () => {
  const tiers = chooseTiers(yqAxis, 60);
  assert.equal(tiers.major, 0);
  assert.equal(tiers.fine, 1);
  assert.equal(shortLabel([1, 3], yq, 1), "3季");
});

test("年-季：缩得很小时季仍然画刻度，只是没有文字", () => {
  const tiers = chooseTiers(yqAxis, 14);
  assert.equal(tiers.major, 0);
  assert.equal(tiers.fine, null);
  assert.equal(tiers.micro, 1);
});

test("年刻度文字按 1年、2年、3年 递增，不会回绕", () => {
  const labels = [1, 2, 3, 4].map((year) => majorLabel([year, 1], yq, 0));
  assert.deepEqual(labels, ["1年", "2年", "3年", "4年"]);
});

test("年月日：放大后主轴落到「日」，月成为细刻度", () => {
  const zoomed = chooseTiers(ymdAxis, 120);
  assert.equal(zoomed.major, 2);
  assert.equal(majorLabel([2024, 3, 1], ymd, 2), "3月1日");

  const mid = chooseTiers(ymdAxis, 60);
  assert.equal(mid.major, 1);
  assert.equal(mid.fine, 2);
  assert.equal(shortLabel([2024, 3, 1], ymd, 2), "1日");

  const far = chooseTiers(ymdAxis, 0.05);
  assert.equal(far.major, 0);
  assert.equal(majorLabel([2024, 3, 1], ymd, 0), "2024年");
});
