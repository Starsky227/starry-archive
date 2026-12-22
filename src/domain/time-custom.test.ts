import test from "node:test";
import assert from "node:assert/strict";

import {
  createAxis,
  displayIndex,
  formatAxisStamp,
  parseStampInput,
  stampFromDisplayIndex,
} from "./time.ts";
import {
  customEndTop,
  customLeafIndex,
  customMaxLeafIndex,
  customStampFromLeafIndex,
  customStampIsValid,
  customStartTop,
} from "./custom.ts";
import type { CustomCalendarSpec, TimeValueSpec } from "./types.ts";

const day = (max: number): TimeValueSpec => ({ kind: "number", min: 1, max, label: "日" });
const month = (max: number | null): TimeValueSpec => ({ kind: "number", min: 1, max, label: "月" });

function normalCalendar(): CustomCalendarSpec {
  return {
    years: { kind: "number", min: 1, max: 4, label: "年" },
    defaultPattern: {
      months: month(12),
      days: day(31),
      specialDays: [
        { values: [2], days: day(28) },
        { values: [4, 6, 9, 11], days: day(30) },
      ],
    },
    specialYears: [
      {
        values: [4],
        pattern: {
          months: month(12),
          days: day(31),
          specialDays: [
            { values: [2], days: day(29) },
            { values: [4, 6, 9, 11], days: day(30) },
          ],
        },
      },
    ],
  };
}

function textCalendar(months: TimeValueSpec): CustomCalendarSpec {
  return {
    years: { kind: "text", values: ["开天纪", "黄金纪", "琥珀纪"] },
    defaultPattern: { months: { kind: "number", min: 1, max: 12, label: "月" } },
    specialYears: [{ values: [3], pattern: { months } }],
  };
}

test("自定义历法：4 年循环、2 月 28/29 天和绝对年份相位", () => {
  const spec = normalCalendar();
  const time = { mode: "custom" as const, start: 2026, bce: false };
  assert.equal(customStartTop(spec, time), 2026);
  assert.equal(customLeafIndex([2026, 1, 1], spec, time), 0);
  assert.equal(customLeafIndex([2028, 2, 29], spec, time), 789);
  assert.deepEqual(customStampFromLeafIndex(789, spec, time), [2028, 2, 29]);
  assert.equal(customStampIsValid([2027, 2, 29], spec, time), false);
  assert.equal(customStampIsValid([2028, 2, 29], spec, time), true);
});

test("自定义历法：文字顶层有限/无限和叶子坐标", () => {
  const finite = textCalendar(month(12));
  const infinite = textCalendar(month(null));
  assert.equal(customEndTop(finite, { mode: "custom" }), 3);
  assert.equal(customLeafIndex([3, 2], finite, { mode: "custom" }), 25);
  assert.equal(customEndTop(infinite, { mode: "custom" }), null);
  assert.equal(customLeafIndex([3, 150], infinite, { mode: "custom" }), 173);
  assert.equal(customMaxLeafIndex(infinite, { mode: "custom" }), null);
  assert.deepEqual(customStampFromLeafIndex(173, infinite, { mode: "custom" }), [3, 150]);
});

test("自定义历法：公元前跳 0 与显示", () => {
  const spec = normalCalendar();
  const time = { mode: "custom" as const, bce: true, start: -3, end: 2 };
  const axis = createAxis([], [], { time: { ...time, custom: spec } });
  assert.equal(formatAxisStamp([-1, 1, 1], axis), "公元前1年1月1日");
  assert.equal(formatAxisStamp(stampFromDisplayIndex(displayIndex([1, 1, 1], axis), axis), axis), "1年1月1日");
  assert.equal(customLeafIndex([-1, 1, 1], spec, time), 730);
  assert.equal(customLeafIndex([1, 1, 1], spec, time), 1096);
  assert.equal(customStampIsValid([0, 1, 1], spec, time), false);
});

test("自定义历法的省略区间压缩显示轴", () => {
  const spec = normalCalendar();
  const axis = createAxis([], [], {
    time: {
      mode: "custom",
      start: 2026,
      bce: false,
      hidden: [{ from: 2027, to: 2027 }],
      custom: spec,
    },
  });
  assert.deepEqual(axis.hidden, [{ from: 365, to: 730, gap: 1 }]);
  assert.equal(displayIndex([2026, 12, 31], axis), 364);
  assert.equal(displayIndex([2027, 1, 1], axis), 365);
  assert.equal(displayIndex([2028, 1, 1], axis), 366);
  assert.deepEqual(stampFromDisplayIndex(366, axis), [2028, 1, 1]);
  assert.deepEqual(stampFromDisplayIndex(365, axis), [2028, 1, 1]);
});

test("跳转时间解析：公历、公元前、自定义文字纪元和混合进制", () => {
  const normal = createAxis(
    [
      { label: "年", max: null },
      { label: "月", max: 12 },
      { label: "日", max: 31 },
    ],
    [],
    { time: { mode: "calendar" } },
  );
  assert.deepEqual(parseStampInput("2024年2月29日", normal), [2024, 2, 29]);
  assert.equal(parseStampInput("2024-2-30", normal)?.join("-"), "2024-2-29");

  const bce = createAxis(
    [
      { label: "年", max: null },
      { label: "月", max: 12 },
      { label: "日", max: 31 },
    ],
    [],
    { time: { mode: "calendar", bce: true } },
  );
  assert.deepEqual(parseStampInput("公元前300年", bce), [-300, 1, 1]);
  assert.deepEqual(parseStampInput("-300-1-1", bce), [-300, 1, 1]);

  const text = createAxis([], [], {
    time: { mode: "custom", custom: textCalendar(month(12)) },
  });
  assert.deepEqual(parseStampInput("黄金纪/2月", text), [2, 2]);

  const yq = createAxis(
    [
      { label: "年", max: null },
      { label: "季", max: 4 },
    ],
    [],
  );
  assert.deepEqual(parseStampInput("3年2季", yq), [3, 2]);
});
