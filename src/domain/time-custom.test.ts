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
  customDepthOf,
  customEndTop,
  customLeafIndex,
  customMaxLeafIndex,
  customStampFromLeafIndex,
  customStampIsValid,
  customStartTop,
  validateCustomCalendar,
} from "./custom.ts";
import type {
  CalendarLevelSpec,
  CustomCalendarSpec,
  TimeValueSpec,
} from "./types.ts";

const numberValue = (min: number, max: number | null): TimeValueSpec => ({
  kind: "number",
  min,
  max,
});
const textValue = (values: string[]): TimeValueSpec => ({ kind: "text", values });

function dayNode(max: number): CalendarLevelSpec {
  return { label: "日", values: numberValue(1, max) };
}

function monthNode(leap: boolean): CalendarLevelSpec {
  return {
    label: "月",
    values: numberValue(1, 12),
    child: dayNode(31),
    specials: [
      { values: [2], child: dayNode(leap ? 29 : 28) },
      { values: [4, 6, 9, 11], child: dayNode(30) },
    ],
  };
}

function normalCalendar(): CustomCalendarSpec {
  return {
    root: {
      label: "年",
      values: numberValue(1, 4),
      child: monthNode(false),
      specials: [{ values: [4], child: monthNode(true) }],
    },
  };
}

function textCalendar(months: TimeValueSpec): CustomCalendarSpec {
  return {
    root: {
      label: "纪元",
      values: textValue(["开天纪", "黄金纪", "琥珀纪"]),
      child: { label: "月", values: numberValue(1, 12) },
      specials: [{ values: [3], child: { label: "月", values: months } }],
    },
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
  const finite = textCalendar(numberValue(1, 12));
  const infinite = textCalendar(numberValue(1, null));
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
  assert.equal(
    formatAxisStamp(stampFromDisplayIndex(displayIndex([1, 1, 1], axis), axis), axis),
    "1年1月1日",
  );
  assert.equal(customLeafIndex([-1, 1, 1], spec, time), 730);
  assert.equal(customLeafIndex([1, 1, 1], spec, time), 1096);
  assert.equal(customStampIsValid([0, 1, 1], spec, time), false);
});

test("自定义历法的省略区间压缩显示轴（完整时间点）", () => {
  const spec = normalCalendar();
  const axis = createAxis([], [], {
    time: {
      mode: "custom",
      start: 2026,
      bce: false,
      hidden: [{ from: [2027, 1, 1], to: [2027, 12, 31] }],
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

test("自定义历法可以任意加深层级并添加特殊覆盖", () => {
  const four = {
    root: {
      label: "年",
      values: numberValue(1, 2),
      child: {
        label: "季",
        values: numberValue(1, 4),
        child: {
          label: "月",
          values: numberValue(1, 2),
          child: { label: "日", values: numberValue(1, 3) },
        },
      },
    },
  } satisfies CustomCalendarSpec;
  assert.equal(customDepthOf(four), 4);
  assert.equal(customLeafIndex([1, 1, 1, 1], four, { mode: "custom" }), 0);
  assert.equal(customLeafIndex([2, 3, 2, 3], four, { mode: "custom" }), 41);
  assert.deepEqual(customStampFromLeafIndex(41, four, { mode: "custom" }), [2, 3, 2, 3]);

  const special = {
    root: {
      label: "年",
      values: numberValue(1, 2),
      child: { label: "月", values: numberValue(1, 2) },
      specials: [{ values: [2], child: { label: "月", values: numberValue(1, 3) } }],
    },
  } satisfies CustomCalendarSpec;
  assert.equal(customLeafIndex([2, 3], special, { mode: "custom" }), 4);
  assert.equal(customEndTop(special, { mode: "custom", end: 2 }), 2);
  assert.equal(customMaxLeafIndex(special, { mode: "custom", end: 2 }), 4);
  assert.equal(validateCustomCalendar(special, { mode: "custom" }).length, 0);
});

test("自定义历法：省略区间可以精确到月", () => {
  const spec = normalCalendar();
  const axis = createAxis([], [], {
    time: {
      mode: "custom",
      start: 2026,
      hidden: [{ from: [2027, 3, 1], to: [2027, 3, 31] }],
      custom: spec,
    },
  });
  assert.deepEqual(axis.hidden, [{ from: 424, to: 455, gap: 1 }]);
});

test("自定义历法校验：无限层只能是末层", () => {
  const bad = {
    root: {
      label: "年",
      values: numberValue(1, 2),
      child: {
        label: "月",
        values: numberValue(1, null),
        child: { label: "日", values: numberValue(1, 3) },
      },
    },
  } satisfies CustomCalendarSpec;
  const errors = validateCustomCalendar(bad, { mode: "custom" });
  assert.ok(errors.some((error) => error.includes("无限")));
});

test("自定义历法校验：顶层无限数字可以有有限的月下级", () => {
  const spec = {
    root: {
      label: "年",
      values: numberValue(1, null),
      child: { label: "月", values: numberValue(1, 12) },
    },
  } satisfies CustomCalendarSpec;
  assert.deepEqual(validateCustomCalendar(spec, { mode: "custom" }), []);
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
    time: { mode: "custom", custom: textCalendar(numberValue(1, 12)) },
  });
  assert.deepEqual(parseStampInput("黄金纪/2月", text), [2, 2]);

  const arbitrary = createAxis([], [], {
    time: {
      mode: "custom",
      custom: {
        root: {
          label: "年",
          values: numberValue(1, 2),
          child: {
            label: "季",
            values: numberValue(1, 4),
            child: {
              label: "月",
              values: numberValue(1, 2),
              child: { label: "日", values: numberValue(1, 3) },
            },
          },
        },
      },
    },
  });
  assert.deepEqual(parseStampInput("2年3季2月3日", arbitrary), [2, 3, 2, 3]);

  const yq = createAxis(
    [
      { label: "年", max: null },
      { label: "季", max: 4 },
    ],
    [],
  );
  assert.deepEqual(parseStampInput("3年2季", yq), [3, 2]);
});
