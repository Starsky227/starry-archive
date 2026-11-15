import test from "node:test";
import assert from "node:assert/strict";

import {
  clampStamp,
  compareStamps,
  createAxis,
  defaultUnits,
  formatStamp,
  linearIndex,
  normalizeIndex,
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
    [2009, 12, 31],
    [2010, 1, 1],
    [2010, 1, 2],
    [2010, 11, 1],
    [2010, 11, 2],
    [2011, 1, 1],
  ];
  const axis = createAxis(units, stamps);
  const indexes = stamps.map((stamp) => linearIndex(stamp, axis.bases));

  for (let i = 1; i < indexes.length; i += 1) {
    assert.ok(indexes[i] > indexes[i - 1], `第 ${i} 个坐标没有递增`);
  }
  for (const stamp of stamps) {
    assert.deepEqual(stampFromIndex(linearIndex(stamp, axis.bases), axis), stamp);
  }
});

test("无上界维度按已出现的最大值推导进制", () => {
  const pageUnits = [{ label: "页", max: null }];
  const axis = createAxis(pageUnits, [[1], [7], [12]]);
  assert.equal(activeBase(axis.bases), 13);
  assert.deepEqual(stampFromIndex(linearIndex([7], axis.bases), axis), [7]);
  assert.equal(formatStamp([7], pageUnits), "7页");
});

function activeBase(bases: number[]): number {
  return bases[0];
}

test("时分秒格式的进位与夹取", () => {
  const hms = [
    { label: "时", max: 24 },
    { label: "分", max: 60 },
    { label: "秒", max: 60 },
  ];
  assert.equal(formatStamp([3, 5, 9], hms), "3时5分9秒");
  assert.deepEqual(clampStamp([25, 61, 61], hms), [24, 60, 60]);
  assert.deepEqual(clampStamp([0, 0, 0], hms), [1, 1, 1]);
  // 上界即最大合法值：60 分/60 秒本身合法，再加 1 才向粗粒度进位
  assert.deepEqual(stepStamp([1, 59, 59], hms, 1), [1, 59, 60]);
  assert.deepEqual(stepStamp([1, 60, 60], hms, 1), [2, 1, 1]);
  assert.deepEqual(stepStamp([2, 1, 1], hms, -1), [1, 60, 60]);
  assert.deepEqual(stepStamp([2010, 12, 31], defaultUnits(), 1), [2011, 1, 1]);
});

test("点击位置归一化后落在合法时间点上", () => {
  const axis = createAxis(units, [[2010, 11, 1]]);
  const normalized = normalizeIndex(linearIndex([2010, 11, 1], axis.bases) + 5, axis);
  const stamp = stampFromIndex(normalized, axis);
  assert.equal(linearIndex(stamp, axis.bases), normalized);
  assert.ok(stamp[2] >= 1 && stamp[2] <= 31);
});

test("年-季：最高维能一直递增，不会回绕到已写过的范围", () => {
  const yq = [
    { label: "年", max: null },
    { label: "季", max: 4 },
  ];
  // 只在第 1、2 年写过东西，进制会按观察值推导
  const axis = createAxis(yq, [
    [1, 1],
    [2, 3],
  ]);

  for (const stamp of [[1, 1], [2, 3], [3, 1], [5, 2], [9, 4], [2010, 1]]) {
    assert.deepEqual(stampFromIndex(linearIndex(stamp, axis.bases), axis), stamp);
  }

  // 连着的年份线性坐标必须严格递增（刻度文字才能显示出 1年、2年、3年…）
  const yearStarts = [1, 2, 3, 4, 5].map((year) => linearIndex([year, 1], axis.bases));
  for (let i = 1; i < yearStarts.length; i += 1) {
    assert.ok(yearStarts[i] > yearStarts[i - 1], "年份坐标没有递增");
  }
});

test("单维度（页码）也能往很大或很小的数值走", () => {
  const pageUnits = [{ label: "页", max: null }];
  const axis = createAxis(pageUnits, [[3]]);
  for (const stamp of [[1], [3], [12], [500]]) {
    assert.deepEqual(stampFromIndex(linearIndex(stamp, axis.bases), axis), stamp);
  }
});
