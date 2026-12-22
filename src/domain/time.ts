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

import type { ArchiveTimeConfig, CustomCalendarSpec, Stamp, TimeUnit, TimeValueSpec } from "./types.ts";
import {
  customFormatStamp,
  customHiddenIntervals,
  customLeafIndex,
  customMajorLabel,
  customMaxLeafIndex,
  customNominalStep,
  customNextPeriod,
  customPeriodStart,
  normalizeCustomStamp,
  customShortLabel,
  customStampFromLeafIndex,
  customUnits,
  incrementYear,
} from "./custom.ts";

export type AxisKind = "radix" | "calendar" | "custom";

export interface AxisHiddenInterval {
  /** 语义坐标（linearIndex 的坐标）上的半开区间 [from, to)。 */
  from: number;
  to: number;
  /** 省略区间在显示轴上保留的宽度，至少 1 个最小单位。 */
  gap: number;
}

export interface TimeAxis {
  kind: AxisKind;
  units: TimeUnit[];
  /** 混合进制每一维的进制（calendar/custom 模式下不参与换算）。 */
  bases: number[];
  /** 这个档案能表示的最早时间点的线性坐标，用于阻止把游标拖到档案之外。 */
  minIndex: number;
  /** 语义坐标的闭区间上界；undefined/null 表示没有设置结束时间。 */
  maxIndex?: number | null;
  /** 档案级历法设置；旧档案没有这个字段。 */
  time?: ArchiveTimeConfig;
  /** 要折叠显示的顶层值区间（已经换算成语义坐标）。 */
  hidden?: AxisHiddenInterval[];
  /** 显示坐标上的起点/终点（经过 hidden 压缩）。 */
  displayMinIndex?: number;
  displayMaxIndex?: number | null;
}

export interface CreateAxisOptions {
  time?: ArchiveTimeConfig;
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

export function daysInMonth(year: number, month: number, bce = false): number {
  const mathYear = bce ? astronomicalYear(year, bce) : year;
  const lengths = [31, isLeapYear(mathYear) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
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

/** 显示年份 → 公历算法用的天文年（开启公元前后跳 0）。 */
function astronomicalYear(year: number, bce: boolean): number {
  return bce && year < 0 ? year + 1 : year;
}

function displayYearFromAstronomical(year: number, bce: boolean): number {
  return bce && year <= 0 ? year - 1 : year;
}

function normalizeCalendarYear(year: number, bce: boolean): number {
  const rounded = Number.isFinite(year) ? Math.round(year) : 1;
  if (bce) return rounded === 0 ? 1 : rounded;
  return Math.max(1, rounded);
}

function calendarYearStartIndex(year: number, bce: boolean, per: number): number {
  return daysFromCivil(astronomicalYear(year, bce), 1, 1) * per;
}

function nextDisplayYear(year: number, bce: boolean): number {
  return incrementYear(year, bce);
}

function topLevelSize(bases: readonly number[]): number {
  let size = 1;
  for (let i = 1; i < bases.length; i += 1) size *= bases[i];
  return size;
}

function mergeHidden(intervals: AxisHiddenInterval[]): AxisHiddenInterval[] {
  const sorted = intervals
    .filter((item) => Number.isFinite(item.from) && Number.isFinite(item.to) && item.to > item.from)
    .sort((a, b) => a.from - b.from);
  const merged: AxisHiddenInterval[] = [];
  for (const item of sorted) {
    const last = merged[merged.length - 1];
    if (last && item.from <= last.to) {
      last.to = Math.max(last.to, item.to);
    } else {
      merged.push({ ...item });
    }
  }
  return merged;
}

function makeHiddenIntervals(
  kind: AxisKind,
  time: ArchiveTimeConfig | undefined,
  custom: CustomCalendarSpec | undefined,
  calendarPerDay: number,
  bases: readonly number[],
  minIndex: number,
  maxIndex: number | null | undefined,
): AxisHiddenInterval[] {
  if (!time?.hidden || time.hidden.length === 0) return [];
  const raw: AxisHiddenInterval[] = [];

  if (kind === "custom" && custom) {
    for (const range of customHiddenIntervals(custom, time)) {
      raw.push({ from: range.from, to: range.to, gap: 1 });
    }
  } else if (kind === "calendar") {
    const bce = Boolean(time.bce);
    for (const range of time.hidden) {
      const fromYear = normalizeCalendarYear(range.from, bce);
      const toYear = normalizeCalendarYear(range.to, bce);
      const start = calendarYearStartIndex(Math.min(fromYear, toYear), bce, calendarPerDay);
      const end = calendarYearStartIndex(
        nextDisplayYear(Math.max(fromYear, toYear), bce),
        bce,
        calendarPerDay,
      );
      raw.push({ from: start, to: end, gap: 1 });
    }
  } else {
    const size = topLevelSize(bases);
    for (const range of time.hidden) {
      const from = Math.max(1, Math.round(range.from));
      const to = Math.max(1, Math.round(range.to));
      const start = linearIndexRadix([Math.min(from, to), ...bases.slice(1).map(() => 1)], bases);
      const end = linearIndexRadix([Math.max(from, to), ...bases.slice(1).map(() => 1)], bases) + size;
      raw.push({ from: start, to: end, gap: 1 });
    }
  }

  const limited = raw
    .map((item) => {
      const from = Math.max(minIndex, item.from);
      const to = Math.min(maxIndex === null || maxIndex === undefined ? Infinity : maxIndex + 1, item.to);
      return { from, to, gap: item.gap };
    })
    .filter((item) => item.to > item.from);
  return mergeHidden(limited);
}

export function createAxis(
  units: TimeUnit[],
  stamps: readonly Stamp[] = [],
  options?: CreateAxisOptions,
): TimeAxis {
  const time = options?.time;
  const custom = time?.mode === "custom" && time.custom ? time.custom : undefined;
  const kind: AxisKind = custom ? "custom" : isCalendarUnits(units) ? "calendar" : "radix";
  const axisUnits = kind === "custom" && custom ? customUnits(custom) : units;
  const bases = radixBases(axisUnits, stamps);
  const calendarPerDay = perDay(axisUnits);
  const bce = Boolean(time?.bce);

  let minIndex: number;
  let maxIndex: number | null | undefined;
  if (kind === "custom" && custom) {
    minIndex = 0;
    maxIndex = customMaxLeafIndex(custom, time);
  } else if (kind === "calendar") {
    const startYear = normalizeCalendarYear(time?.start ?? 1, bce);
    minIndex = calendarYearStartIndex(startYear, bce, calendarPerDay);
    if (time?.end !== undefined && time?.end !== null) {
      const endYear = normalizeCalendarYear(time.end, bce);
      maxIndex =
        calendarYearStartIndex(nextDisplayYear(endYear, bce), bce, calendarPerDay) - 1;
    }
  } else {
    const startValue = Math.max(1, Math.round(time?.start ?? 1));
    minIndex = linearIndexRadix([startValue, ...bases.slice(1).map(() => 1)], bases);
    if (time?.end !== undefined && time?.end !== null) {
      const endValue = Math.max(1, Math.round(time.end));
      const startOfEnd = linearIndexRadix(
        [endValue, ...bases.slice(1).map(() => 1)],
        bases,
      );
      maxIndex = startOfEnd + topLevelSize(bases) - 1;
    }
  }

  const hidden = makeHiddenIntervals(
    kind,
    time,
    custom,
    calendarPerDay,
    bases,
    minIndex,
    maxIndex,
  );
  const axis: TimeAxis = {
    kind,
    units: axisUnits,
    bases,
    minIndex,
    maxIndex,
    time,
    hidden,
  };
  axis.displayMinIndex = semanticToDisplayIndex(minIndex, axis);
  axis.displayMaxIndex =
    maxIndex === undefined || maxIndex === null ? maxIndex : semanticToDisplayIndex(maxIndex, axis);
  return axis;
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
  if (axis.kind === "custom" && axis.time?.custom) {
    return customLeafIndex(stamp, axis.time.custom, axis.time);
  }
  return axis.kind === "calendar"
    ? calendarIndex(stamp, axis.units, Boolean(axis.time?.bce))
    : linearIndexRadix(stamp, axis.bases);
}

function calendarIndex(stamp: Stamp, units: readonly TimeUnit[], bce = false): number {
  const digits = clampStamp(stamp, units, bce);
  const day = daysFromCivil(astronomicalYear(digits[0], bce), digits[1], digits[2]);
  if (units.length !== 6) return day;

  const seconds = (digits[3] - 1) * 3600 + (digits[4] - 1) * 60 + (digits[5] - 1);
  return day * 86400 + seconds;
}

export function stampFromIndex(index: number, axis: TimeAxis): Stamp {
  if (axis.kind === "custom" && axis.time?.custom) {
    return customStampFromLeafIndex(index, axis.time.custom, axis.time);
  }
  return axis.kind === "calendar"
    ? calendarStamp(index, axis)
    : radixStamp(index, axis);
}

function calendarStamp(index: number, axis: TimeAxis): Stamp {
  const units = axis.units;
  const bce = Boolean(axis.time?.bce);
  const per = perDay(units);
  let clamped = Math.max(axis.minIndex, Math.floor(index));
  if (axis.maxIndex !== undefined && axis.maxIndex !== null) {
    clamped = Math.min(axis.maxIndex, clamped);
  }
  const day = Math.floor(clamped / per);
  const rest = clamped - day * per;
  const date = civilFromDays(day);
  const year = displayYearFromAstronomical(date.year, bce);
  const displayYear = bce ? year : Math.max(1, year);

  if (units.length !== 6) return [displayYear, date.month, date.day];
  return [
    displayYear,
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

/* ---------- 显示坐标（省略时间段压缩） ---------- */

/** 语义坐标 → 显示坐标。落在省略区间内时贴到该省略带的起点。 */
export function semanticToDisplayIndex(index: number, axis: TimeAxis): number {
  let shift = 0;
  for (const hidden of axis.hidden ?? []) {
    if (index >= hidden.to) {
      shift += hidden.to - hidden.from - hidden.gap;
      continue;
    }
    if (index > hidden.from) return hidden.from - shift;
    break;
  }
  return index - shift;
}

/** 显示坐标 → 语义坐标。落在省略带内时贴到省略区间之后。 */
export function displayToSemanticIndex(display: number, axis: TimeAxis): number {
  let shift = 0;
  for (const hidden of axis.hidden ?? []) {
    const start = hidden.from - shift;
    const end = start + hidden.gap;
    if (display < start) return display + shift;
    if (display >= end) {
      shift += hidden.to - hidden.from - hidden.gap;
      continue;
    }
    return hidden.to;
  }
  return display + shift;
}

export function displayIndex(stamp: Stamp, axis: TimeAxis): number {
  return semanticToDisplayIndex(linearIndex(stamp, axis), axis);
}

export function stampFromDisplayIndex(index: number, axis: TimeAxis): Stamp {
  return stampFromIndex(displayToSemanticIndex(Math.floor(index), axis), axis);
}

export function isHiddenSemanticIndex(index: number, axis: TimeAxis): boolean {
  return (axis.hidden ?? []).some((hidden) => index >= hidden.from && index < hidden.to);
}

/** 省略带在显示坐标上的位置，供时间轴画「⋯」标记。 */
export function hiddenDisplayRanges(
  axis: TimeAxis,
): { start: number; end: number; from: number; to: number }[] {
  return (axis.hidden ?? []).map((hidden) => {
    const start = semanticToDisplayIndex(hidden.from, axis);
    return { start, end: start + hidden.gap, from: hidden.from, to: hidden.to };
  });
}

/* ---------- 夹取 / 比较 / 格式化 ---------- */

export function clampStamp(stamp: Stamp, units: readonly TimeUnit[], bce = false): Stamp {
  if (isCalendarUnits(units)) {
    let year = Number.isFinite(stamp[0]) ? Math.round(stamp[0]) : 1;
    if (bce) {
      if (year === 0) year = 1;
    } else {
      year = Math.max(1, year);
    }
    const month = clampInt(stamp[1] ?? 1, 1, 12);
    const day = clampInt(stamp[2] ?? 1, 1, daysInMonth(year, month, bce));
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

/** 显示成「2010年11月1日」。开启公元前时负数年份显示为「公元前300年」。 */
export function formatStamp(
  stamp: Stamp,
  units: readonly TimeUnit[],
  separator = "",
  bce = false,
): string {
  return units
    .map((unit, i) => {
      const value = stamp[i] ?? 1;
      if (i === 0 && isCalendarUnits(units) && bce && value < 0) {
        return `公元前${-value}${unit.label}`;
      }
      return `${value}${unit.label}`;
    })
    .join(separator);
}

/* ---------- 移动与刻度 ---------- */

/** 在最小单位上移动 delta 步（日历模式下 = 移动 delta 天 / 秒）。 */
export function stepStamp(stamp: Stamp, units: readonly TimeUnit[], delta: number, bce = false): Stamp {
  if (isCalendarUnits(units)) {
    const per = perDay(units);
    const minIndex = bce ? -Infinity : daysFromCivil(1, 1, 1) * per;
    const next = calendarIndex(stamp, units, bce) + delta;
    return calendarStamp(Math.max(minIndex, next), {
      kind: "calendar",
      units: [...units],
      bases: units.map((unit) => (unit.max ?? 1) + 1),
      minIndex,
      time: { mode: "calendar", bce },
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
function maxValueFor(units: readonly TimeUnit[], dim: number, digits: Stamp, bce = false): number | null {
  if (isCalendarUnits(units)) {
    if (dim === 0) return null;
    if (dim === 1) return 12;
    if (dim === 2) return daysInMonth(digits[0], digits[1], bce);
    return units[dim]?.max ?? null;
  }
  return units[dim]?.max ?? null;
}

/** 把时间点对齐到「某一维的周期起点」，例如 dim=月 时归到当月 1 日。 */
export function periodStart(stamp: Stamp, dim: number, units: readonly TimeUnit[], bce = false): Stamp {
  const digits = clampStamp([...stamp], units, bce);
  for (let i = dim + 1; i < digits.length; i += 1) digits[i] = 1;
  return clampStamp(digits, units, bce);
}

/** 跳到同一维度上的下一个周期起点（带进位，日历模式下按真实月长）。 */
export function nextPeriod(stamp: Stamp, dim: number, units: readonly TimeUnit[], bce = false): Stamp {
  const digits = clampStamp([...stamp], units, bce);
  for (let i = dim + 1; i < digits.length; i += 1) digits[i] = 1;
  if (dim === 0 && isCalendarUnits(units)) {
    digits[0] = incrementYear(digits[0], bce);
    return digits;
  }
  digits[dim] += 1;

  if (dim === 0) return digits;

  const max = maxValueFor(units, dim, digits, bce);
  if (max === null || digits[dim] <= max) return digits;

  digits[dim] = 1;
  const carried = nextPeriod(digits, dim - 1, units, bce);
  for (let i = dim; i < carried.length; i += 1) carried[i] = 1;
  return clampStamp(carried, units, bce);
}

/** 某一维走一格大约占多少线性坐标，用于决定刻度密度。 */
export function nominalStep(axis: TimeAxis, dim: number): number {
  if (axis.kind === "custom" && axis.time?.custom) {
    return customNominalStep(axis.time.custom, dim);
  }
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

/** 按坐标轴生成周期起点；custom 历法需要传 axis 走自己的规则。 */
export function periodStartForAxis(stamp: Stamp, dim: number, axis: TimeAxis): Stamp {
  if (axis.kind === "custom" && axis.time?.custom) {
    return customPeriodStart(stamp, dim, axis.time.custom, axis.time);
  }
  return periodStart(stamp, dim, axis.units, Boolean(axis.time?.bce));
}

/** 按坐标轴跳下一个周期；custom 历法需要传 axis 走自己的规则。 */
export function nextPeriodForAxis(stamp: Stamp, dim: number, axis: TimeAxis): Stamp {
  if (axis.kind === "custom" && axis.time?.custom) {
    return customNextPeriod(stamp, dim, axis.time.custom, axis.time);
  }
  return nextPeriod(stamp, dim, axis.units, Boolean(axis.time?.bce));
}

/** 按坐标轴格式化时间点；旧格式沿用 units，自定义历法把文字值映射回来。 */
export function formatAxisStamp(stamp: Stamp, axis: TimeAxis, separator = ""): string {
  if (axis.kind === "custom" && axis.time?.custom) {
    return customFormatStamp(stamp, axis.time.custom, axis.time, separator);
  }
  return formatStamp(stamp, axis.units, separator, Boolean(axis.time?.bce));
}

interface ParseLevel {
  kind: "number" | "text";
  label: string;
  values: string[];
  min: number;
}

function parseLevels(axis: TimeAxis): ParseLevel[] {
  if (axis.kind === "custom" && axis.time?.custom) {
    const spec = axis.time.custom;
    const levels: ParseLevel[] = [customParseLevel(spec.years)];
    const pattern = spec.defaultPattern;
    levels.push(customParseLevel(pattern.months));
    if (pattern.days) levels.push(customParseLevel(pattern.days));
    return levels;
  }
  return axis.units.map((unit) => ({
    kind: "number",
    label: unit.label,
    values: [],
    min: 1,
  }));
}

function customParseLevel(spec: TimeValueSpec): ParseLevel {
  return spec.kind === "number"
    ? { kind: "number", label: spec.label, values: [], min: spec.min }
    : { kind: "text", label: "", values: spec.values, min: 1 };
}

function firstParseValue(level: ParseLevel): number {
  return level.kind === "text" ? 1 : level.min;
}

/**
 * 把用户在「跳转时间」里输入的文字解析成时间点。
 * 接受 2024-2-29、2024/2/29、2024年2月29日、黄金纪/耕种月 这些写法；
 * 只输入上层值时会用下级第一个合法值补齐。
 */
export function parseStampInput(input: string, axis: TimeAxis): Stamp | null {
  let text = input.normalize("NFKC").trim();
  if (!text) return null;

  let bcePrefix = false;
  if (text.startsWith("公元前")) {
    bcePrefix = true;
    text = text.slice("公元前".length).trim();
  }
  const bce = Boolean(axis.time?.bce);
  if (bcePrefix && !bce) return null;

  const levels = parseLevels(axis);
  if (levels.length === 0) return null;

  let pos = 0;
  const skipSeparators = (): void => {
    while (pos < text.length && /[\s\-/.,，、:：]/.test(text[pos] ?? "")) pos += 1;
  };

  const values: number[] = [];
  for (let index = 0; index < levels.length; index += 1) {
    const level = levels[index]!;
    if (pos >= text.length) {
      if (index === 0) return null;
      values.push(firstParseValue(level));
      continue;
    }

    if (level.kind === "number") {
      const rest = text.slice(pos);
      const match = rest.match(index === 0 ? /^-?\d+/ : /^\d+/);
      if (!match) return null;
      let value = Number.parseInt(match[0], 10);
      if (index === 0 && bcePrefix) value = -Math.abs(value);
      values.push(value);
      pos += match[0].length;
      if (level.label && text.startsWith(level.label, pos)) pos += level.label.length;
    } else {
      skipSeparators();
      const matches = level.values
        .map((label, valueIndex) => ({ label, valueIndex }))
        .filter((item) => item.label.length > 0 && text.startsWith(item.label, pos))
        .sort((a, b) => b.label.length - a.label.length);
      if (matches.length > 0) {
        const chosen = matches[0]!;
        values.push(chosen.valueIndex + 1);
        pos += chosen.label.length;
      } else {
        const numeric = text.slice(pos).match(/^\d+/);
        if (!numeric) return null;
        const value = Number.parseInt(numeric[0], 10);
        if (value < 1 || value > level.values.length) return null;
        values.push(value);
        pos += numeric[0].length;
      }
    }
    skipSeparators();
  }

  if (pos < text.length) return null;
  if (values[0] === undefined) return null;

  if (bce) {
    if (values[0] === 0) return null;
  } else if (values[0] <= 0) {
    return null;
  }

  if (axis.kind === "custom" && axis.time?.custom) {
    if (axis.time.custom.years.kind === "number") {
      if (!bce && (values[0] ?? 1) < 1) return null;
      if (bce && values[0] === 0) return null;
    }
    return normalizeCustomStamp(
      values,
      axis.time.custom,
      axis.time,
    );
  }

  if (axis.kind === "calendar") {
    const normalized = clampStamp(values, axis.units, bce);
    if (!bce && (normalized[0] ?? 1) < 1) return null;
    if (bce && normalized[0] === 0) return null;
    return normalized;
  }

  return clampStamp(values, axis.units, false);
}

function singleLevelText(stamp: Stamp, axis: TimeAxis, dim: number): string {
  const unit = axis.units[dim];
  const value = stamp[dim] ?? 1;
  if (!unit) return `${value}`;
  if (dim === 0 && axis.kind === "calendar" && Boolean(axis.time?.bce) && value < 0) {
    return `公元前${-value}${unit.label}`;
  }
  return `${value}${unit.label}`;
}

export function shortLabelForAxis(stamp: Stamp, axis: TimeAxis, dim: number): string {
  if (axis.kind === "custom" && axis.time?.custom) {
    return customShortLabel(axis.time.custom, stamp, Boolean(axis.time.bce), dim);
  }
  return singleLevelText(stamp, axis, dim);
}

export function majorLabelForAxis(stamp: Stamp, axis: TimeAxis, dim: number): string {
  if (axis.kind === "custom" && axis.time?.custom) {
    return customMajorLabel(axis.time.custom, stamp, Boolean(axis.time.bce), dim);
  }
  if (axis.units.length === 1 || dim <= 0) return singleLevelText(stamp, axis, 0);
  return `${singleLevelText(stamp, axis, dim - 1)}${singleLevelText(stamp, axis, dim)}`;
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
