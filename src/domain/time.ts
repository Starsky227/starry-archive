/**
 * 自定义时间轴的数学。
 *
 * 两种时间轴：
 *  - `calendar`：单位正好是「年-月-日」或「年-月-日-时-分-秒」时按真实日历走，
 *    2 月只有 28/29 天，闰年规则与公历一致，线性坐标 = 公历日序（带时分秒时按秒计）。
 *  - `radix`：其余自定义格式（年-季、页、时-分-秒……）用混合进制。
 *
 * 两种都用「线性坐标」把时间点映射成一条数轴，供时间轴摆放刻度。
 */

import type { Stamp, TimeUnit } from "./types.ts";

export type AxisKind = "radix" | "calendar";

export interface TimeAxis {
  kind: AxisKind;
  units: TimeUnit[];
  /** 混合进制每一维的进制（calendar 模式下只用于展示，不参与换算）。 */
  bases: number[];
  /** 这个档案能表示的最早时间点的线性坐标，用于阻止把游标拖到档案之外。 */
  minIndex: number;
}

/** 现实时间默认格式：年-月-日。 */
export function defaultUnits(): TimeUnit[] {
  return [
    { label: "年", max: null },
    { label: "月", max: 12 },
    { label: "日", max: 31 },
  ];
}

/* ---------- 公历换算（Howard Hinnant 的 days_from_civil / civil_from_days） ---------- */

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  const lengths = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return lengths[Math.min(12, Math.max(1, month)) - 1];
}

/** 公历日期 → 距 1970-01-01 的天数（可为负）。 */
export function daysFromCivil(year: number, month: number, day: number): number {
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** 天数 → 公历日期。 */
export function civilFromDays(days: number): { year: number; month: number; day: number } {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return { year: y + (m <= 2 ? 1 : 0), month: m, day: d };
}

/** 单位是不是「现实时间」格式。 */
export function isCalendarUnits(units: readonly TimeUnit[]): boolean {
  const labels = units.map((unit) => unit.label);
  if (units.length === 3) return labels[0] === "年" && labels[1] === "月" && labels[2] === "日";
  if (units.length === 6) {
    return (
      labels[0] === "年" &&
      labels[1] === "月" &&
      labels[2] === "日" &&
      labels[3] === "时" &&
      labels[4] === "分" &&
      labels[5] === "秒"
    );
  }
  return false;
}

/** 带时分秒时，一天占多少线性坐标。 */
function perDay(units: readonly TimeUnit[]): number {
  return units.length === 6 ? 86400 : 1;
}

function clampInt(value: number, min: number, max: number): number {
  const rounded = Number.isFinite(value) ? Math.round(value) : min;
  return Math.min(max, Math.max(min, rounded));
}

/* ---------- 建立坐标轴 ---------- */

/** 混合进制的进制：有上界的维度用上界本身，无上界的用「已出现最大值 + 1」。 */
function radixBases(units: readonly TimeUnit[], stamps: readonly Stamp[]): number[] {
  return units.map((unit, i) => {
    if (unit.max !== null && unit.max > 0) return Math.max(1, unit.max);
    let observed = 1;
    for (const stamp of stamps) {
      const value = stamp[i];
      if (typeof value === "number" && value > observed) observed = value;
    }
    return observed + 1;
  });
}

export function createAxis(units: TimeUnit[], stamps: readonly Stamp[] = []): TimeAxis {
  const kind: AxisKind = isCalendarUnits(units) ? "calendar" : "radix";
  const bases = radixBases(units, stamps);
  const minIndex =
    kind === "calendar" ? daysFromCivil(1, 1, 1) * perDay(units) : linearIndexRadix(units.map(() => 1), bases);

  return { kind, units, bases, minIndex };
}

/* ---------- 时间点 ↔ 线性坐标 ---------- */

/**
 * 稠密编码：每个维度用 `值 - 1` 作数字，所以相邻时间点的坐标差恒为 1。
 * 早期版本把 `值` 直接当数字、进制用 `上界 + 1`，每个周期会多出一个用不到的 0 号位，
 * 表现就是「4季」和「2年」之间空一格、左侧刻度还会被夹取漏掉。
 */
function linearIndexRadix(stamp: Stamp, bases: readonly number[]): number {
  let index = 0;
  for (let i = 0; i < bases.length; i += 1) {
    const value = Math.max(1, Math.round(stamp[i] ?? 1));
    index = index * bases[i] + (value - 1);
  }
  return index;
}

export function linearIndex(stamp: Stamp, axis: TimeAxis): number {
  return axis.kind === "calendar"
    ? calendarIndex(stamp, axis.units)
    : linearIndexRadix(stamp, axis.bases);
}

function calendarIndex(stamp: Stamp, units: readonly TimeUnit[]): number {
  const digits = clampStamp(stamp, units);
  const day = daysFromCivil(digits[0], digits[1], digits[2]);
  if (units.length !== 6) return day;

  const seconds = (digits[3] - 1) * 3600 + (digits[4] - 1) * 60 + (digits[5] - 1);
  return day * 86400 + seconds;
}

export function stampFromIndex(index: number, axis: TimeAxis): Stamp {
  return axis.kind === "calendar"
    ? calendarStamp(index, axis)
    : radixStamp(index, axis);
}

function calendarStamp(index: number, axis: TimeAxis): Stamp {
  const units = axis.units;
  const per = perDay(units);
  const clamped = Math.max(axis.minIndex, Math.floor(index));
  const day = Math.floor(clamped / per);
  const rest = clamped - day * per;
  const date = civilFromDays(day);

  if (units.length !== 6) return [Math.max(1, date.year), date.month, date.day];
  return [
    Math.max(1, date.year),
    date.month,
    date.day,
    Math.floor(rest / 3600) + 1,
    Math.floor((rest % 3600) / 60) + 1,
    (rest % 60) + 1,
  ];
}

/**
 * 混合进制的反解。数字是 0 基的（值是数字 + 1），最高维不取模 ——
 * 它对应「还没出现过的年份/页码」，必须能一直往未来或过去走。
 */
function radixStamp(index: number, axis: TimeAxis): Stamp {
  const { bases, units } = axis;
  const digits: number[] = new Array(bases.length).fill(0);
  let rest = Math.max(0, Math.floor(index));

  for (let i = bases.length - 1; i >= 1; i -= 1) {
    digits[i] = rest % bases[i];
    rest = Math.floor(rest / bases[i]);
  }
  digits[0] = rest;

  return clampStamp(
    digits.map((digit) => digit + 1),
    units,
  );
}

/** 取整成合法时间点对应的线性坐标（用于点击位置 → 游标）。 */
export function normalizeIndex(index: number, axis: TimeAxis): number {
  return linearIndex(stampFromIndex(index, axis), axis);
}

/* ---------- 夹取 / 比较 / 格式化 ---------- */

export function clampStamp(stamp: Stamp, units: readonly TimeUnit[]): Stamp {
  if (isCalendarUnits(units)) {
    const year = Math.max(1, Number.isFinite(stamp[0]) ? Math.round(stamp[0]) : 1);
    const month = clampInt(stamp[1] ?? 1, 1, 12);
    const day = clampInt(stamp[2] ?? 1, 1, daysInMonth(year, month));
    if (units.length !== 6) return [year, month, day];
    return [
      year,
      month,
      day,
      clampInt(stamp[3] ?? 1, 1, 24),
      clampInt(stamp[4] ?? 1, 1, 60),
      clampInt(stamp[5] ?? 1, 1, 60),
    ];
  }

  return units.map((unit, i) => {
    const raw = Number.isFinite(stamp[i]) ? Math.round(stamp[i]) : 1;
    const lower = Math.max(1, raw);
    return unit.max === null ? lower : Math.min(unit.max, lower);
  });
}

export function compareStamps(a: Stamp, b: Stamp): number {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const left = a[i] ?? 0;
    const right = b[i] ?? 0;
    if (left !== right) return left - right;
  }
  return 0;
}

export function sameStamp(a: Stamp, b: Stamp): boolean {
  return compareStamps(a, b) === 0;
}

/** 用作 Map 键，也用于 DOM 的 key。 */
export function stampKey(stamp: Stamp): string {
  return stamp.join("-");
}

/** 显示成「2010年11月1日」。 */
export function formatStamp(stamp: Stamp, units: readonly TimeUnit[], separator = ""): string {
  return units.map((unit, i) => `${stamp[i] ?? 1}${unit.label}`).join(separator);
}

/* ---------- 移动与刻度 ---------- */

/** 在最小单位上移动 delta 步（日历模式下 = 移动 delta 天 / 秒）。 */
export function stepStamp(stamp: Stamp, units: readonly TimeUnit[], delta: number): Stamp {
  if (isCalendarUnits(units)) {
    const per = perDay(units);
    const minIndex = daysFromCivil(1, 1, 1) * per;
    const next = calendarIndex(stamp, units) + delta;
    return calendarStamp(Math.max(minIndex, next), {
      kind: "calendar",
      units: [...units],
      bases: units.map((unit) => (unit.max ?? 1) + 1),
      minIndex,
    });
  }

  const digits = clampStamp(stamp, units);
  let carry = delta;

  for (let i = units.length - 1; i >= 0 && carry !== 0; i -= 1) {
    const max = units[i].max;
    if (max === null) {
      digits[i] = Math.max(1, digits[i] + carry);
      carry = 0;
      break;
    }
    const total = digits[i] - 1 + carry;
    const wrapped = ((total % max) + max) % max;
    carry = Math.floor(total / max);
    digits[i] = wrapped + 1;
  }
  return digits;
}

/** 某一维的最大合法值（日历模式按真实月份天数算）。 */
function maxValueFor(units: readonly TimeUnit[], dim: number, digits: Stamp): number | null {
  if (isCalendarUnits(units)) {
    if (dim === 0) return null;
    if (dim === 1) return 12;
    if (dim === 2) return daysInMonth(digits[0], digits[1]);
    return units[dim]?.max ?? null;
  }
  return units[dim]?.max ?? null;
}

/** 把时间点对齐到「某一维的周期起点」，例如 dim=月 时归到当月 1 日。 */
export function periodStart(stamp: Stamp, dim: number, units: readonly TimeUnit[]): Stamp {
  const digits = clampStamp([...stamp], units);
  for (let i = dim + 1; i < digits.length; i += 1) digits[i] = 1;
  return clampStamp(digits, units);
}

/** 跳到同一维度上的下一个周期起点（带进位，日历模式下按真实月长）。 */
export function nextPeriod(stamp: Stamp, dim: number, units: readonly TimeUnit[]): Stamp {
  const digits = clampStamp([...stamp], units);
  for (let i = dim + 1; i < digits.length; i += 1) digits[i] = 1;
  digits[dim] += 1;

  if (dim === 0) return digits;

  const max = maxValueFor(units, dim, digits);
  if (max === null || digits[dim] <= max) return digits;

  digits[dim] = 1;
  const carried = nextPeriod(digits, dim - 1, units);
  for (let i = dim; i < carried.length; i += 1) carried[i] = 1;
  return clampStamp(carried, units);
}

/** 某一维走一格大约占多少线性坐标，用于决定刻度密度。 */
export function nominalStep(axis: TimeAxis, dim: number): number {
  if (axis.kind === "calendar") {
    const per = perDay(axis.units);
    if (dim === 1) return 30 * per;
    if (dim === 2) return per;
    if (dim === 3) return per / 24;
    if (dim === 4) return per / 1440;
    if (dim === 5) return per / 86400;
    return 365 * per;
  }

  let step = 1;
  for (let i = axis.units.length - 1; i > dim; i -= 1) step *= axis.bases[i];
  return step;
}

/** 常用预设，给「新建档案」用。 */
export const UNIT_PRESETS: { id: string; label: string; units: TimeUnit[] }[] = [
  { id: "ymd", label: "现实时间（年-月-日）", units: defaultUnits() },
  {
    id: "ymd-hms",
    label: "精确到时分秒",
    units: [
      { label: "年", max: null },
      { label: "月", max: 12 },
      { label: "日", max: 31 },
      { label: "时", max: 24 },
      { label: "分", max: 60 },
      { label: "秒", max: 60 },
    ],
  },
  { id: "page", label: "笔记本页码（页）", units: [{ label: "页", max: null }] },
  {
    id: "hms",
    label: "纯时长（时-分-秒）",
    units: [
      { label: "时", max: null },
      { label: "分", max: 60 },
      { label: "秒", max: 60 },
    ],
  },
];

export function unitsSignature(units: readonly TimeUnit[]): string {
  return units.map((unit) => `${unit.label}:${unit.max ?? "∞"}`).join("-");
}

/** 去重并升序排列。 */
export function sortUniqueStamps(stamps: readonly Stamp[]): Stamp[] {
  const seen = new Set<string>();
  const result: Stamp[] = [];
  for (const stamp of stamps) {
    const key = stampKey(stamp);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push([...stamp]);
  }
  return result.sort(compareStamps);
}
