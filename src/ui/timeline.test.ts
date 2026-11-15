import test from "node:test";
import assert from "node:assert/strict";

import { chooseTiers, majorLabel, shortLabel } from "./timeline.ts";
import { createAxis } from "../domain/time.ts";

const yq = [
  { label: "年", max: null },
  { label: "季", max: 4 },
];

const ymd = [
  { label: "年", max: null },
  { label: "月", max: 12 },
  { label: "日", max: 31 },
];

test("年-季：放大到底时「季」成为主刻度并带标签", () => {
  const axis = createAxis(yq, [
    [1, 1],
    [2, 3],
  ]);
  const tiers = chooseTiers(axis.bases, 120);
  assert.equal(tiers.major.dim, 1, "最细一级（季）应当成为主刻度");
  assert.equal(tiers.fine, null);
  assert.equal(majorLabel([2, 3], yq, 1), "2年3季");
});

test("年-季：中等缩放时年作主刻度、季作短标签细刻度", () => {
  const axis = createAxis(yq, [
    [1, 1],
    [2, 3],
  ]);
  const tiers = chooseTiers(axis.bases, 60);
  assert.equal(tiers.major.dim, 0);
  assert.equal(tiers.fine?.dim, 1);
  assert.equal(shortLabel([2, 3], yq, 1), "3季");
});

test("年-季：缩得很小时季仍然画刻度，只是没有文字", () => {
  const axis = createAxis(yq, [
    [1, 1],
    [2, 3],
  ]);
  const tiers = chooseTiers(axis.bases, 14);
  assert.equal(tiers.major.dim, 0);
  assert.equal(tiers.fine, null);
  assert.equal(tiers.micro?.dim, 1);
});

test("年刻度文字按 1年、2年、3年 递增，不会回绕", () => {
  const labels = [1, 2, 3, 4].map((year) => majorLabel([year, 1], yq, 0));
  assert.deepEqual(labels, ["1年", "2年", "3年", "4年"]);
});

test("年月日：放大后主刻度落到「日」，月成为细刻度", () => {
  const axis = createAxis(ymd, [[2010, 11, 1]]);

  const zoomed = chooseTiers(axis.bases, 120);
  assert.equal(zoomed.major.dim, 2);
  assert.equal(majorLabel([2010, 11, 3], ymd, 2), "11月3日");

  const mid = chooseTiers(axis.bases, 60);
  assert.equal(mid.major.dim, 1);
  assert.equal(mid.fine?.dim, 2);
  assert.equal(shortLabel([2010, 11, 3], ymd, 2), "3日");

  const far = chooseTiers(axis.bases, 0.05);
  assert.equal(far.major.dim, 0);
  assert.equal(majorLabel([2010, 11, 3], ymd, 0), "2010年");
});
