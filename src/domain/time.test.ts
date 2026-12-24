import test from "node:test";
import assert from "node:assert/strict";

import {
  clampStamp,
  compareStamps,
  createAxis,
  daysInMonth,
  defaultUnits,
  formatAxisStamp,
  formatStamp,
  linearIndex,
  nextPeriod,
  nextPeriodForAxis,
  normalizeIndex,
  parseStampInput,
  periodStart,
  periodStartForAxis,
  stampFromIndex,
  stepStamp,
} from "./time.ts";
import type { Stamp } from "./types.ts";

const units = defaultUnits();

test("时间点按维度字典序比较", () => {
  assert.ok(compareStamps([2010, 11, 1], [2010, 11, 2]) < 0);
  assert.ok(compareStamps([2010, 12, 1], [2011, 1, 1]) < 0);
  assert.equal(compareStamps([2010, 11, 1], [2010, 11, 1]), 0);
  assert.ok(compareStamps([2010, 11, 3], [2010, 11, 1]) > 0);
});

test("线性坐标与时间点一一对应且严格递增", () => {
  const stamps: Stamp[] = [
    [2023, 12, 31],
    [2024, 2, 28],
    [2024, 2, 29],
    [2024, 3, 1],
    [2025, 1, 1],
  ];
  const axis = createAxis(units, stamps);
  const indexes = stamps.map((stamp) => linearIndex(stamp, axis));

  for (let i = 1; i < indexes.length; i += 1) {
    assert.ok(indexes[i] > indexes[i - 1], `第 ${i} 个坐标没有递增`);
  }
  for (const stamp of stamps) {
    assert.deepEqual(stampFromIndex(linearIndex(stamp, axis), axis), stamp);
  }
});

test("无上界维度按已出现的最大值推导进制", () => {
  const pageUnits = [{ label: "页", max: null }];
  const axis = createAxis(pageUnits, [[1], [7], [12]]);
  assert.equal(axis.kind, "radix");
  assert.equal(axis.bases[0], 13);
  assert.deepEqual(stampFromIndex(linearIndex([7], axis), axis), [7]);
  assert.equal(formatStamp([7], pageUnits), "7页");
});

test("时分秒格式的进位与夹取", () => {
  const hms = [
    { label: "时", max: 24 },
    { label: "分", max: 60 },
    { label: "秒", max: 60 },
  ];
  assert.equal(createAxis(hms).kind, "radix", "时-分-秒不是现实时间格式");
  assert.equal(formatStamp([3, 5, 9], hms), "3时5分9秒");
  assert.deepEqual(clampStamp([25, 61, 61], hms), [24, 60, 60]);
  assert.deepEqual(clampStamp([0, 0, 0], hms), [1, 1, 1]);
  assert.deepEqual(stepStamp([1, 59, 59], hms, 1), [1, 59, 60]);
  assert.deepEqual(stepStamp([1, 60, 60], hms, 1), [2, 1, 1]);
  assert.deepEqual(stepStamp([2, 1, 1], hms, -1), [1, 60, 60]);
});

test("点击位置归一化后落在合法时间点上", () => {
  const axis = createAxis(units, [[2024, 2, 29]]);
  const normalized = normalizeIndex(linearIndex([2024, 2, 29], axis) + 5, axis);
  const stamp = stampFromIndex(normalized, axis);
  assert.equal(linearIndex(stamp, axis), normalized);
  assert.deepEqual(stamp, [2024, 3, 5]);
});

test("年-季：最高维能一直递增，不会回绕到已写过的范围", () => {
  const yq = [
    { label: "年", max: null },
    { label: "季", max: 4 },
  ];
  const axis = createAxis(yq, [
    [1, 1],
    [2, 3],
  ]);
  assert.equal(axis.kind, "radix");

  for (const stamp of [[1, 1], [2, 3], [3, 1], [5, 2], [9, 4], [2010, 1]]) {
    assert.deepEqual(stampFromIndex(linearIndex(stamp, axis), axis), stamp);
  }

  const yearStarts = [1, 2, 3, 4, 5].map((year) => linearIndex([year, 1], axis));
  for (let i = 1; i < yearStarts.length; i += 1) {
    assert.ok(yearStarts[i] > yearStarts[i - 1], "年份坐标没有递增");
  }
});

test("年-季：坐标稠密，4季 到 2年1季 之间不留空位", () => {
  const yq = [
    { label: "年", max: null },
    { label: "季", max: 4 },
  ];
  const axis = createAxis(yq, [[1, 1]]);
  assert.equal(axis.minIndex, 0);

  const sequence: Stamp[] = [
    [1, 1],
    [1, 2],
    [1, 3],
    [1, 4],
    [2, 1],
    [2, 2],
  ];
  const indexes = sequence.map((stamp) => linearIndex(stamp, axis));

  assert.equal(indexes[0], 0);
  for (let i = 1; i < indexes.length; i += 1) {
    assert.equal(indexes[i] - indexes[i - 1], 1, `第 ${i} 段坐标有空隙`);
  }
  for (const [i, stamp] of sequence.entries()) {
    assert.deepEqual(stampFromIndex(indexes[i], axis), stamp);
  }
});

test("现实时间格式是日历模式，其他格式仍走混合进制", () => {
  assert.equal(createAxis(defaultUnits()).kind, "calendar");
  assert.equal(
    createAxis([
      { label: "年", max: null },
      { label: "月", max: 12 },
      { label: "日", max: 31 },
      { label: "时", max: 24 },
      { label: "分", max: 60 },
      { label: "秒", max: 60 },
    ]).kind,
    "calendar",
  );
  assert.equal(createAxis([{ label: "年", max: null }, { label: "季", max: 4 }]).kind, "radix");
  assert.equal(createAxis([{ label: "章", max: null }, { label: "节", max: 20 }]).kind, "radix");
});

test("显式基础模式把年月日当固定单位，不套用公历月长", () => {
  const base = createAxis(defaultUnits(), [], { time: { mode: "radix" } });
  assert.equal(base.kind, "radix");
  assert.deepEqual(parseStampInput("2024-2-30", base), [2024, 2, 30]);
  assert.deepEqual(periodStartForAxis([2024, 2, 30], 1, base), [2024, 2, 1]);
  assert.deepEqual(nextPeriodForAxis([2024, 2, 30], 1, base), [2024, 3, 1]);
  assert.deepEqual(nextPeriodForAxis([2024, 12, 31], 0, base), [2025, 1, 1]);
  assert.equal(formatAxisStamp([2024, 2, 30], base), "2024年2月30日");
});

test("公历：2 月长度与闰年规则", () => {
  assert.equal(daysInMonth(2024, 2), 29);
  assert.equal(daysInMonth(2023, 2), 28);
  assert.equal(daysInMonth(2000, 2), 29);
  assert.equal(daysInMonth(1900, 2), 28);
  assert.equal(daysInMonth(2100, 2), 28);

  // 不存在的日期会被夹到当月最后一天，而不是溢出成 3 月
  assert.deepEqual(clampStamp([2023, 2, 30], units), [2023, 2, 28]);
  assert.deepEqual(clampStamp([2024, 2, 30], units), [2024, 2, 29]);
  assert.deepEqual(clampStamp([2024, 4, 31], units), [2024, 4, 30]);
  assert.deepEqual(clampStamp([2024, 13, 5], units), [2024, 12, 5]);
});

test("公历：2/28、2/29、3/1 的线性坐标是连续的", () => {
  const axis = createAxis(units);
  const a = linearIndex([2024, 2, 28], axis);
  const b = linearIndex([2024, 2, 29], axis);
  const c = linearIndex([2024, 3, 1], axis);
  assert.equal(b - a, 1);
  assert.equal(c - b, 1);

  // 平年没有 2/29，日期直接接到 3/1
  const flat = linearIndex([2023, 2, 28], axis);
  const after = linearIndex([2023, 3, 1], axis);
  assert.equal(after - flat, 1);
});

test("公历：日历模式下的周期起点与下一周期", () => {
  assert.deepEqual(periodStart([2024, 2, 17], 1, units), [2024, 2, 1]);
  assert.deepEqual(nextPeriod([2024, 2, 1], 1, units), [2024, 3, 1]);
  assert.deepEqual(nextPeriod([2024, 12, 1], 1, units), [2025, 1, 1]);
  assert.deepEqual(periodStart([2024, 2, 17], 0, units), [2024, 1, 1]);
  assert.deepEqual(nextPeriod([2024, 1, 1], 0, units), [2025, 1, 1]);

  assert.deepEqual(nextPeriod([2024, 2, 28], 2, units), [2024, 2, 29]);
  assert.deepEqual(nextPeriod([2024, 2, 29], 2, units), [2024, 3, 1]);
  assert.deepEqual(nextPeriod([2023, 2, 28], 2, units), [2023, 3, 1]);
  assert.deepEqual(nextPeriod([2024, 12, 31], 2, units), [2025, 1, 1]);
});

test("档案起点之前不可表示：越界会被夹到第 1 年", () => {
  const axis = createAxis(units);
  assert.equal(linearIndex([1, 1, 1], axis), axis.minIndex);
  assert.deepEqual(stampFromIndex(axis.minIndex - 1, axis), [1, 1, 1]);
  assert.deepEqual(stampFromIndex(-999999, axis), [1, 1, 1]);
});

test("精确到秒：跨日、跨月、跨年都按真实日历进位", () => {
  const units6 = [
    { label: "年", max: null },
    { label: "月", max: 12 },
    { label: "日", max: 31 },
    { label: "时", max: 24 },
    { label: "分", max: 60 },
    { label: "秒", max: 60 },
  ];
  const axis = createAxis(units6);

  assert.deepEqual(stepStamp([2024, 2, 29, 24, 60, 60], units6, 1), [2024, 3, 1, 1, 1, 1]);
  assert.deepEqual(stepStamp([2023, 2, 28, 24, 60, 60], units6, 1), [2023, 3, 1, 1, 1, 1]);
  assert.deepEqual(stampFromIndex(linearIndex([2024, 2, 29, 12, 30, 45], axis), axis), [
    2024, 2, 29, 12, 30, 45,
  ]);
});
