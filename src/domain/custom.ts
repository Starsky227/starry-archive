/**
 * 自定义历法的数学。
 *
 * 模型固定为「顶层（年/纪元）→ 月 → 日（可选）」，但每一层都可以是数字范围或文字列表，
 * 并能为指定值覆盖下一层规则。顶层数字的有限范围是循环相位；实际年份仍然按绝对年份增长。
 * 例如 [1][年]-[4][年] 表示每年相位 1..4，2026 对应相位 2，2028 对应相位 4。
 *
 * 这里也负责把时间点映射成从「开始时间的第一个叶子」起算的叶子坐标。时间轴只关心坐标，
 * 归档内容（Revision.stamp / 草稿 / 标签时间）永远保存语义时间点，不会被历法调整改写。
 */

import type {
  ArchiveTimeConfig,
  CustomCalendarSpec,
  Stamp,
  TimeValueSpec,
  YearPatternSpec,
} from "./types.ts";

export const INFINITE = Number.POSITIVE_INFINITY;

function mod(value: number, divisor: number): number {
  return ((value % divisor) + divisor) % divisor;
}

function roundInt(value: number, fallback = 1): number {
  return Number.isFinite(value) ? Math.round(value) : fallback;
}

export function customDepthOf(spec: CustomCalendarSpec): 2 | 3 {
  return spec.defaultPattern.days ? 3 : 2;
}

export function topIsText(spec: CustomCalendarSpec): boolean {
  return spec.years.kind === "text";
}

export function topIsCycle(spec: CustomCalendarSpec): boolean {
  return spec.years.kind === "number" && spec.years.max !== null;
}

/** 公元前开启时，显示年份跳 0：-1 → 1；用连续年份序数参与周期/距离计算。 */
export function yearOrdinal(year: number, bce: boolean): number {
  return bce && year < 0 ? year + 1 : year;
}

export function yearFromOrdinal(ordinal: number, bce: boolean): number {
  return bce && ordinal <= 0 ? ordinal - 1 : ordinal;
}

export function incrementYear(year: number, bce: boolean): number {
  if (bce && year === -1) return 1;
  return year + 1;
}

function validYear(year: number, bce: boolean): number {
  const rounded = roundInt(year, 1);
  if (bce) {
    if (rounded === 0) return 1;
    return rounded;
  }
  return Math.max(1, rounded);
}

function monthCount(months: TimeValueSpec): number {
  if (months.kind === "text") return months.values.length;
  return months.max === null ? INFINITE : months.max - months.min + 1;
}

function dayCount(days: TimeValueSpec | undefined): number {
  if (!days) return 1;
  if (days.kind === "text") return days.values.length;
  return days.max === null ? INFINITE : days.max - days.min + 1;
}

function firstMonth(months: TimeValueSpec): number {
  return months.kind === "text" ? 1 : months.min;
}

function firstDay(days: TimeValueSpec): number {
  return days.kind === "text" ? 1 : days.min;
}

function monthValueAt(months: TimeValueSpec, index: number): number {
  if (months.kind === "text") return index + 1;
  return months.min + index;
}

function monthIndex(months: TimeValueSpec, value: number): number {
  return months.kind === "text" ? value - 1 : value - months.min;
}

function dayValueAt(days: TimeValueSpec, index: number): number {
  if (days.kind === "text") return index + 1;
  return days.min + index;
}

function dayIndex(days: TimeValueSpec, value: number): number {
  return days.kind === "text" ? value - 1 : value - days.min;
}

function monthDaysSpec(pattern: YearPatternSpec, monthValue: number): TimeValueSpec | undefined {
  if (!pattern.days) return undefined;
  return (
    pattern.specialDays?.find((entry) => entry.values.includes(monthValue))?.days ?? pattern.days
  );
}

function patternLeafCount(pattern: YearPatternSpec): number {
  const count = monthCount(pattern.months);
  if (!pattern.days) return count;
  if (!Number.isFinite(count)) return INFINITE;

  let total = 0;
  for (let i = 0; i < count; i += 1) {
    const monthValue = monthValueAt(pattern.months, i);
    const days = monthDaysSpec(pattern, monthValue);
    const dayTotal = dayCount(days);
    if (!Number.isFinite(dayTotal)) return INFINITE;
    total += dayTotal;
  }
  return total;
}

/** 数字顶层有限范围时，把年份换算成循环相位。 */
export function cyclePhaseForYear(spec: CustomCalendarSpec, year: number, bce: boolean): number {
  const years = spec.years;
  if (years.kind !== "number" || years.max === null) return year;
  const length = years.max - years.min + 1;
  return years.min + mod(yearOrdinal(year, bce) - years.min, length);
}

function patternForCyclePhase(spec: CustomCalendarSpec, phase: number): YearPatternSpec {
  return spec.specialYears?.find((entry) => entry.values.includes(phase))?.pattern ?? spec.defaultPattern;
}

export function patternForTopValue(
  spec: CustomCalendarSpec,
  topValue: number,
  bce: boolean,
): YearPatternSpec {
  if (spec.years.kind === "text") {
    return (
      spec.specialYears?.find((entry) => entry.values.includes(topValue))?.pattern ??
      spec.defaultPattern
    );
  }
  if (spec.years.max !== null) {
    return patternForCyclePhase(spec, cyclePhaseForYear(spec, topValue, bce));
  }
  return (
    spec.specialYears?.find((entry) => entry.values.includes(topValue))?.pattern ??
    spec.defaultPattern
  );
}

export function customStartTop(spec: CustomCalendarSpec, time: ArchiveTimeConfig | undefined): number {
  if (spec.years.kind === "text") return 1;
  return validYear(time?.start ?? 1, Boolean(time?.bce));
}

/** null = 无限 */
export function customEndTop(
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): number | null {
  if (spec.years.kind === "text") {
    const total = spec.years.values.length;
    // 有限文字顶层一般固定；如果某个顶层值下面出现无限下级，结束就只能是无限。
    let infinite = false;
    for (let index = 1; index <= total; index += 1) {
      if (!Number.isFinite(patternLeafCount(patternForTopValue(spec, index, false)))) {
        infinite = true;
        break;
      }
    }
    return infinite ? null : total;
  }
  return time?.end ?? null;
}

function patternLeafCountForTopValue(
  spec: CustomCalendarSpec,
  topValue: number,
  bce: boolean,
): number {
  return patternLeafCount(patternForTopValue(spec, topValue, bce));
}

function patternForTop(spec: CustomCalendarSpec, topValue: number, bce: boolean): YearPatternSpec {
  return patternForTopValue(spec, topValue, bce);
}

/** 一年里某个时间点的叶子偏移。调用前应保证月/日在合法范围内。 */
function leafOffsetInYear(spec: CustomCalendarSpec, stamp: Stamp, year: number, bce: boolean): number {
  const pattern = patternForTopValue(spec, year, bce);
  const month = roundInt(stamp[1] ?? 1);
  const monthPos = monthIndex(pattern.months, month);
  if (!pattern.days) return Math.max(0, monthPos);

  let offset = 0;
  const limit = Math.max(0, monthPos);
  for (let i = 0; i < limit; i += 1) {
    const priorMonth = monthValueAt(pattern.months, i);
    const days = monthDaysSpec(pattern, priorMonth);
    const count = dayCount(days);
    if (!Number.isFinite(count)) return INFINITE;
    offset += count;
  }
  const days = monthDaysSpec(pattern, month);
  const day = roundInt(stamp[2] ?? 1);
  return offset + Math.max(0, dayIndex(days ?? { kind: "number", min: 1, max: 1, label: "" }, day));
}

/** 某一顶层值之前（从开始顶层算起）有多少叶子；在开始之前返回负数。 */
function topLeafStart(
  spec: CustomCalendarSpec,
  topValue: number,
  time: ArchiveTimeConfig | undefined,
  bce: boolean,
): number {
  const start = customStartTop(spec, time);
  if (spec.years.kind === "text") {
    let total = 0;
    if (topValue >= start) {
      for (let i = start; i < topValue; i += 1) total += patternLeafCountForTopValue(spec, i, bce);
      return total;
    }
    for (let i = topValue; i < start; i += 1) {
      const count = patternLeafCountForTopValue(spec, i, bce);
      if (!Number.isFinite(count)) return -INFINITE;
      total -= count;
    }
    return total;
  }

  if (topValue >= start) return countYearLeaves(spec, start, topValue, bce);
  return -countYearLeaves(spec, topValue, start, bce);
}

/**
 * 数字顶层 [fromYear, toYear) 的叶子总数。顶层数字有限范围按循环相位累加。
 * 这个函数用于从开始年向后数；开始年之前不要调用（用负数反向处理）。
 */
function countYearLeaves(
  spec: CustomCalendarSpec,
  fromYear: number,
  toYear: number,
  bce: boolean,
): number {
  if (toYear <= fromYear) return 0;
  const years = spec.years;
  if (years.kind !== "number") return 0;

  if (years.max === null) {
    const fromOrdinal = yearOrdinal(fromYear, bce);
    const toOrdinal = yearOrdinal(toYear, bce);
    const yearsCount = toOrdinal - fromOrdinal;
    if (yearsCount <= 0) return 0;
    const base = patternLeafCount(spec.defaultPattern);
    let total = base * yearsCount;
    for (const entry of spec.specialYears ?? []) {
      for (const value of entry.values) {
        const specialYear = roundInt(value);
        const ordinal = yearOrdinal(specialYear, bce);
        if (ordinal < fromOrdinal || ordinal >= toOrdinal) continue;
        const specialCount = patternLeafCount(entry.pattern);
        if (!Number.isFinite(specialCount) || !Number.isFinite(base)) return INFINITE;
        total += specialCount - base;
      }
    }
    return total;
  }

  const phaseLength = years.max - years.min + 1;
  const phaseCounts: number[] = [];
  let cycleTotal = 0;
  for (let phase = years.min; phase <= years.max; phase += 1) {
    const count = patternLeafCount(patternForCyclePhase(spec, phase));
    phaseCounts.push(count);
    if (!Number.isFinite(count)) return INFINITE;
    cycleTotal += count;
  }
  const prefix: number[] = [0];
  for (const count of phaseCounts) prefix.push(prefix[prefix.length - 1] + count);

  const fromOrdinal = yearOrdinal(fromYear, bce);
  const toOrdinal = yearOrdinal(toYear, bce);
  const count = toOrdinal - fromOrdinal;
  if (count <= 0) return 0;
  const startResidue = mod(fromOrdinal - years.min, phaseLength);
  const fullCycles = Math.floor(count / phaseLength);
  const remainder = count % phaseLength;
  let total = fullCycles * cycleTotal;
  if (remainder > 0) {
    const end = startResidue + remainder;
    if (end <= phaseLength) {
      total += prefix[end] - prefix[startResidue];
    } else {
      total += prefix[phaseLength] - prefix[startResidue] + prefix[end - phaseLength];
    }
  }
  return total;
}

function topLeafCount(spec: CustomCalendarSpec, topValue: number, bce: boolean): number {
  return patternLeafCountForTopValue(spec, topValue, bce);
}

/** 顶层值的叶子范围 [start, end)。 */
export function customTopLeafRange(
  spec: CustomCalendarSpec,
  topValue: number,
  time: ArchiveTimeConfig | undefined,
): { start: number; end: number } {
  const bce = Boolean(time?.bce);
  const start = topLeafStart(spec, topValue, time, bce);
  return { start, end: start + topLeafCount(spec, topValue, bce) };
}

export function customMaxLeafIndex(
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): number | null {
  const end = customEndTop(spec, time);
  if (end === null) return null;
  const range = customTopLeafRange(spec, end, time);
  return Number.isFinite(range.end) ? range.end - 1 : null;
}

export function customMinLeafIndex(): number {
  return 0;
}

export function customLeafIndex(
  stamp: Stamp,
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): number {
  const bce = Boolean(time?.bce);
  const topValue = normalizeTopValue(spec, stamp[0], bce);
  const start = topLeafStart(spec, topValue, time, bce);
  return start + leafOffsetInYear(spec, stamp, topValue, bce);
}

function normalizeTopValue(spec: CustomCalendarSpec, raw: number, bce: boolean): number {
  if (spec.years.kind === "text") {
    const count = spec.years.values.length;
    return Math.min(count, Math.max(1, roundInt(raw)));
  }
  return validYear(raw, bce);
}

export function normalizeCustomStamp(
  stamp: Stamp,
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): Stamp {
  const bce = Boolean(time?.bce);
  const topValue = normalizeTopValue(spec, stamp[0], bce);
  const pattern = patternForTopValue(spec, topValue, bce);
  const months = pattern.months;
  const rawMonth = roundInt(stamp[1] ?? firstMonth(months));
  let month: number;
  if (months.kind === "text") {
    month = Math.min(months.values.length, Math.max(1, rawMonth));
  } else {
    month = Math.max(months.min, rawMonth);
    if (months.max !== null) month = Math.min(months.max, month);
  }

  if (!pattern.days) return [topValue, month];

  const days = monthDaysSpec(pattern, month) ?? pattern.days;
  const rawDay = roundInt(stamp[2] ?? firstDay(days));
  let day: number;
  if (days.kind === "text") {
    day = Math.min(days.values.length, Math.max(1, rawDay));
  } else {
    day = Math.max(days.min, rawDay);
    if (days.max !== null) day = Math.min(days.max, day);
  }
  return [topValue, month, day];
}

const DAY_FALLBACK: TimeValueSpec = { kind: "number", min: 1, max: null, label: "" };
const MONTH_FALLBACK: TimeValueSpec = { kind: "number", min: 1, max: null, label: "" };

export function customStampIsValid(
  stamp: Stamp,
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): boolean {
  const bce = Boolean(time?.bce);
  const depth = customDepthOf(spec);
  if (!Array.isArray(stamp) || stamp.length !== depth) return false;
  if (spec.years.kind === "number") {
    // 顶层数字（无论有限循环还是无限）的值都必须是整数；不能是 0（跳 0 规则）。
    if (!Number.isFinite(stamp[0]) || !Number.isInteger(stamp[0])) return false;
    if (!bce && stamp[0] < 1) return false;
    if (bce && stamp[0] === 0) return false;
  }
  if (spec.years.kind === "text") {
    if (!Number.isInteger(stamp[0]) || stamp[0] < 1 || stamp[0] > spec.years.values.length) return false;
  }
  const topValue = normalizeTopValue(spec, stamp[0], bce);
  const pattern = patternForTopValue(spec, topValue, bce);
  const months = pattern.months;
  const month = stamp[1];
  if (!Number.isInteger(month)) return false;
  if (months.kind === "text") {
    if (month < 1 || month > months.values.length) return false;
  } else {
    if (month < months.min || (months.max !== null && month > months.max)) return false;
  }
  if (depth === 3) {
    if (!Number.isInteger(stamp[2])) return false;
    const days = monthDaysSpec(pattern, month) ?? pattern.days;
    if (!days) return false;
    if (days.kind === "text") {
      if (stamp[2] < 1 || stamp[2] > days.values.length) return false;
    } else if (stamp[2] < days.min || (days.max !== null && stamp[2] > days.max)) {
      return false;
    }
  }
  return true;
}

/** 叶子坐标 → 时间点（相对开始时间）。超出范围时夹到最近合法值。 */
export function customStampFromLeafIndex(
  index: number,
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): Stamp {
  const bce = Boolean(time?.bce);
  const depth = customDepthOf(spec);
  const max = customMaxLeafIndex(spec, time);
  let target = Math.max(0, Math.floor(Number.isFinite(index) ? index : 0));
  if (max !== null) target = Math.min(max, target);

  if (spec.years.kind === "text") {
    const access = spec.years;
    let cursor = 0;
    for (let i = 1; i <= access.values.length; i += 1) {
      const count = patternLeafCountForTopValue(spec, i, bce);
      if (target < cursor + count || i === access.values.length && !Number.isFinite(count)) {
        return stampWithinPattern(spec, i, target - cursor, bce, depth);
      }
      if (!Number.isFinite(count)) break;
      cursor += count;
    }
    return stampWithinPattern(spec, Math.max(1, access.values.length), 0, bce, depth);
  }

  const start = customStartTop(spec, time);
  const startOrdinal = yearOrdinal(start, bce);
  // 每个顶层至少有一个叶子，所以目标一定在 start 之后第 target+1 个顶层之内。
  let low = startOrdinal;
  let high = startOrdinal + Math.max(1, target + 1);
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    const year = yearFromOrdinal(mid, bce);
    if (countYearLeaves(spec, start, year, bce) <= target) low = mid;
    else high = mid - 1;
  }
  const year = yearFromOrdinal(low, bce);
  const before = countYearLeaves(spec, start, year, bce);
  return stampWithinPattern(spec, year, target - before, bce, depth);
}

function stampWithinPattern(
  spec: CustomCalendarSpec,
  topValue: number,
  offset: number,
  bce: boolean,
  depth: 2 | 3,
): Stamp {
  const pattern = patternForTop(spec, topValue, bce);
  const months = pattern.months;
  if (!pattern.days) {
    const count = monthCount(months);
    const index = Number.isFinite(count) ? Math.min(Math.max(0, offset), count - 1) : Math.max(0, offset);
    return [topValue, monthValueAt(months, index)];
  }

  let remaining = Math.max(0, offset);
  const monthsCount = monthCount(months);
  let foundMonth = firstMonth(months);
  let foundDays: TimeValueSpec | undefined;
  const loopCount = Number.isFinite(monthsCount) ? monthsCount : remaining + 1;
  for (let i = 0; i < loopCount; i += 1) {
    const monthValue = monthValueAt(months, i);
    const days = monthDaysSpec(pattern, monthValue);
    const count = dayCount(days);
    if (remaining < count || !Number.isFinite(count)) {
      foundMonth = monthValue;
      foundDays = days;
      break;
    }
    remaining -= count;
    foundMonth = monthValue;
    foundDays = days;
  }
  const days = foundDays ?? DAY_FALLBACK;
  const dayCountValue = dayCount(days);
  const dayOffset = Number.isFinite(dayCountValue)
    ? Math.min(remaining, Math.max(0, dayCountValue - 1))
    : remaining;
  return depth === 3 ? [topValue, foundMonth, dayValueAt(days, dayOffset)] : [topValue, foundMonth];
}

function valueText(spec: CustomCalendarSpec, level: "top" | "month" | "day", value: number, bce: boolean): string {
  if (level === "top") {
    if (spec.years.kind === "text") return spec.years.values[value - 1] ?? `?${value}`;
    if (bce && value < 0) return `公元前${-value}${spec.years.label}`;
    return `${value}${spec.years.label}`;
  }
  if (level === "month") {
    const months = spec.defaultPattern.months;
    // 当前月对应的规则可能因年份不同；显示只需要值本身 + 默认标签。
    if (months.kind === "text") {
      const labelText = months.values[value - 1];
      if (labelText !== undefined) return labelText;
      return `?${value}`;
    }
    return `${value}${months.label}`;
  }
  const days = spec.defaultPattern.days ?? MONTH_FALLBACK;
  if (days.kind === "text") return days.values[value - 1] ?? `?${value}`;
  return `${value}${days.label}`;
}

export function customFormatStamp(
  stamp: Stamp,
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
  separator = "",
): string {
  const bce = Boolean(time?.bce);
  const depth = customDepthOf(spec);
  const parts = [valueText(spec, "top", stamp[0] ?? 1, bce)];
  if (stamp[1] !== undefined) parts.push(customMonthText(spec, stamp, stamp[1], bce));
  if (depth === 3 && stamp[2] !== undefined) parts.push(customDayText(spec, stamp, stamp[2], bce));
  return parts.join(separator);
}

function customMonthText(spec: CustomCalendarSpec, stamp: Stamp, month: number, bce: boolean): string {
  const topValue = normalizeTopValue(spec, stamp[0] ?? 1, bce);
  const pattern = patternForTop(spec, topValue, bce);
  const months = pattern.months;
  if (months.kind === "text") return months.values[month - 1] ?? `?${month}`;
  return `${month}${months.label}`;
}

function customDayText(spec: CustomCalendarSpec, stamp: Stamp, day: number, bce: boolean): string {
  const topValue = normalizeTopValue(spec, stamp[0] ?? 1, bce);
  const pattern = patternForTop(spec, topValue, bce);
  const month = stamp[1] ?? 1;
  const days = monthDaysSpec(pattern, month) ?? pattern.days;
  if (!days) return `${day}`;
  if (days.kind === "text") return days.values[day - 1] ?? `?${day}`;
  return `${day}${days.label}`;
}

/** 当前层的一个值文本（用于时间轴刻度）。 */
export function customLevelValueText(
  spec: CustomCalendarSpec,
  level: number,
  value: number,
  bce: boolean,
): string {
  if (level === 0) return valueText(spec, "top", value, bce);
  if (level === 1) {
    const months = spec.defaultPattern.months;
    if (months.kind === "text") return months.values[value - 1] ?? `?${value}`;
    return `${value}${months.label}`;
  }
  const days = spec.defaultPattern.days;
  if (!days) return `${value}`;
  if (days.kind === "text") return days.values[value - 1] ?? `?${value}`;
  return `${value}${days.label}`;
}

export function customMajorLabel(
  spec: CustomCalendarSpec,
  stamp: Stamp,
  bce: boolean,
  dim: number,
): string {
  const top = customLevelValueText(spec, 0, stamp[0] ?? 1, bce);
  if (dim <= 0) return top;
  const month = customLevelValueText(spec, 1, stamp[1] ?? 1, bce);
  if (dim === 1) return `${top}${month}`;
  const day = customLevelValueText(spec, 2, stamp[2] ?? 1, bce);
  return `${month}${day}`;
}

export function customShortLabel(
  spec: CustomCalendarSpec,
  stamp: Stamp,
  bce: boolean,
  dim: number,
): string {
  return customLevelValueText(spec, dim, stamp[dim] ?? 1, bce);
}

function firstStampInYear(spec: CustomCalendarSpec, topValue: number, bce: boolean): Stamp {
  const pattern = patternForTop(spec, topValue, bce);
  const month = firstMonth(pattern.months);
  if (!pattern.days) return [topValue, month];
  const days = monthDaysSpec(pattern, month) ?? pattern.days;
  return [topValue, month, firstDay(days)];
}

export function customPeriodStart(
  stamp: Stamp,
  dim: number,
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): Stamp {
  const bce = Boolean(time?.bce);
  const normalized = normalizeCustomStamp(stamp, spec, time);
  if (dim === 0) return firstStampInYear(spec, normalized[0], bce);
  if (dim === 1) {
    const pattern = patternForTop(spec, normalized[0], bce);
    if (!pattern.days) return normalized;
    const days = monthDaysSpec(pattern, normalized[1]) ?? pattern.days;
    return [normalized[0], normalized[1], firstDay(days)];
  }
  return normalized;
}

export function customNextPeriod(
  stamp: Stamp,
  dim: number,
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): Stamp {
  const bce = Boolean(time?.bce);
  const depth = customDepthOf(spec);
  const normalized = normalizeCustomStamp(stamp, spec, time);
  const top = normalized[0];
  const month = normalized[1] ?? 1;

  const advanceTop = (): Stamp | null => {
    if (spec.years.kind === "text") {
      if (top >= spec.years.values.length) return null;
      return firstStampInYear(spec, top + 1, bce);
    }
    return firstStampInYear(spec, incrementYear(top, bce), bce);
  };

  const advanceMonth = (): Stamp | null => {
    const pattern = patternForTop(spec, top, bce);
    const months = pattern.months;
    if (months.kind === "text") {
      if (month >= months.values.length) return advanceTop();
      return firstStampInMonth(pattern, top, month + 1);
    }
    const next = month + 1;
    if (months.max !== null && next > months.max) return advanceTop();
    return firstStampInMonth(pattern, top, next);
  };

  if (dim === 0) return advanceTop() ?? normalized;
  if (dim === 1) return advanceMonth() ?? normalized;
  if (depth !== 3) return normalized;

  const pattern = patternForTop(spec, top, bce);
  const days = monthDaysSpec(pattern, month) ?? pattern.days;
  if (!days) return normalized;
  const day = normalized[2] ?? firstDay(days);
  const nextDay = day + 1;
  const canNextDay =
    days.kind === "text"
      ? nextDay <= days.values.length
      : days.max === null || nextDay <= days.max;
  if (canNextDay) return [top, month, nextDay];
  return advanceMonth() ?? normalized;
}

function firstStampInMonth(
  pattern: YearPatternSpec,
  topValue: number,
  month: number,
): Stamp {
  if (!pattern.days) return [topValue, month];
  const days = monthDaysSpec(pattern, month) ?? pattern.days;
  return [topValue, month, firstDay(days)];
}

export function customNominalStep(spec: CustomCalendarSpec, dim: number): number {
  if (dim === 0) {
    const count = patternLeafCount(spec.defaultPattern);
    return Number.isFinite(count) ? Math.max(1, count) : 1;
  }
  if (dim === 1) {
    if (!spec.defaultPattern.days) return 1;
    let total = 0;
    let months = 0;
    const count = monthCount(spec.defaultPattern.months);
    const limit = Number.isFinite(count) ? count : 1;
    for (let i = 0; i < limit; i += 1) {
      const monthValue = monthValueAt(spec.defaultPattern.months, i);
      const days = monthDaysSpec(spec.defaultPattern, monthValue);
      const dayTotal = dayCount(days);
      if (Number.isFinite(dayTotal)) total += dayTotal;
      months += 1;
    }
    return months > 0 ? Math.max(1, total / months) : 1;
  }
  return 1;
}

export function customHiddenIntervals(
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): { from: number; to: number }[] {
  if (!time?.hidden || time.hidden.length === 0) return [];
  const result: { from: number; to: number }[] = [];
  for (const range of time.hidden) {
    const rawFrom = topRounded(range.from);
    const rawTo = topRounded(range.to);
    if (!Number.isFinite(rawFrom) || !Number.isFinite(rawTo)) continue;
    const from = Math.min(rawFrom, rawTo);
    const to = Math.max(rawFrom, rawTo);
    const fromRange = customTopLeafRange(spec, from, time);
    const toRange = customTopLeafRange(spec, to, time);
    if (!Number.isFinite(fromRange.start) || !Number.isFinite(toRange.end)) continue;
    result.push({ from: fromRange.start, to: toRange.end });
  }
  return result.sort((a, b) => a.from - b.from);
}

function topRounded(value: number): number {
  return Number.isFinite(value) ? Math.round(value) : NaN;
}

/** 给历法窗口做实时校验；返回中文错误列表。 */
export function validateCustomCalendar(
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): string[] {
  const errors: string[] = [];
  const bce = Boolean(time?.bce);
  const top = spec.years;
  const depth = customDepthOf(spec);

  if (top.kind === "number") {
    if (!top.label.trim()) errors.push("顶层数字需要一个单位名");
    if (!Number.isFinite(top.min) || top.min < 1) errors.push("顶层数字的最小值至少为 1");
    if (top.max !== null && (!Number.isFinite(top.max) || top.max < top.min)) {
      errors.push("顶层数字的最大值必须不小于最小值");
    }
    if (top.max !== null && !Number.isFinite(top.max - top.min + 1)) {
      errors.push("顶层循环范围太大");
    }
  } else if (top.values.length === 0) {
    errors.push("顶层文字列表至少需要一个值");
  }
  if (top.kind === "text" && new Set(top.values).size !== top.values.length) {
    errors.push("顶层文字值不能重复");
  }

  const expectedDays = Boolean(spec.defaultPattern.days);
  const validatePattern = (pattern: YearPatternSpec, label: string): void => {
    if (Boolean(pattern.days) !== expectedDays) errors.push(`${label}的层级深度与默认规则不一致`);
    const months = pattern.months;
    if (months.kind === "number") {
      if (!months.label.trim()) errors.push(`${label}的月份需要一个单位名`);
      if (!Number.isFinite(months.min) || months.min < 1) errors.push(`${label}的月份最小值至少为 1`);
      if (months.max !== null && (!Number.isFinite(months.max) || months.max < months.min)) {
        errors.push(`${label}的月份最大值必须不小于最小值`);
      }
    } else {
      if (months.values.length === 0) errors.push(`${label}的月份列表至少需要一个值`);
      if (new Set(months.values).size !== months.values.length) errors.push(`${label}的月份文字不能重复`);
    }

    if (pattern.days) {
      if (depth !== 3) errors.push(`${label}的日层结构与默认规则不一致`);
      if (months.kind === "number" && months.max === null) {
        errors.push(`${label}：有日层时月份范围不能无限`);
      }
      if (pattern.days.kind === "number") {
        if (!pattern.days.label.trim()) errors.push(`${label}的日期需要一个单位名`);
        if (!Number.isFinite(pattern.days.min) || pattern.days.min < 1) {
          errors.push(`${label}的日期最小值至少为 1`);
        }
        if (pattern.days.max === null) errors.push(`${label}的日范围不能无限`);
        else if (!Number.isFinite(pattern.days.max) || pattern.days.max < pattern.days.min) {
          errors.push(`${label}的日期最大值必须不小于最小值`);
        }
      } else {
        if (pattern.days.values.length === 0) errors.push(`${label}的日期文字列表至少需要一个值`);
        if (new Set(pattern.days.values).size !== pattern.days.values.length) {
          errors.push(`${label}的日期文字不能重复`);
        }
      }
      for (const special of pattern.specialDays ?? []) {
        if (special.days.kind === "number") {
          if (!special.days.label.trim()) errors.push(`${label}的特殊月日需要一个单位名`);
          if (!Number.isFinite(special.days.min) || special.days.min < 1) {
            errors.push(`${label}的特殊月日最小值至少为 1`);
          }
          if (special.days.max !== null && !Number.isFinite(special.days.max)) {
            errors.push(`${label}的特殊月日最大值不合法`);
          }
        } else {
          if (special.days.values.length === 0) errors.push(`${label}的特殊月日列表不能为空`);
        }
        for (const value of special.values) {
          if (months.kind === "text") {
            if (!Number.isInteger(value) || value < 1 || value > months.values.length) {
              errors.push(`${label}的特殊月份 ${value} 不在月份列表里`);
            }
          } else if (
            !Number.isInteger(value) ||
            value < months.min ||
            (months.max !== null && value > months.max)
          ) {
            errors.push(`${label}的特殊月份 ${value} 不在月份范围内`);
          }
        }
        if (special.days.kind === "number" && special.days.max === null) {
          errors.push(`${label}的特殊月日范围不能无限`);
        }
      }
    }
    if (months.kind === "number" && months.max === null && pattern.days) {
      errors.push(`${label}不能同时有无限月份和日层`);
    }
  };

  validatePattern(spec.defaultPattern, "默认年份规则");
  for (const entry of spec.specialYears ?? []) {
    if (entry.values.length === 0) errors.push("特殊年份至少需要一个值");
    for (const value of entry.values) {
      if (!Number.isInteger(value)) errors.push("特殊年份必须是整数");
      if (top.kind === "text") {
        if (value < 1 || value > top.values.length) errors.push(`特殊年份 ${value} 不在顶层列表里`);
      } else if (top.max !== null && (value < top.min || value > top.max)) {
        errors.push(`特殊相位 ${value} 不在循环相位范围内`);
      }
    }
    validatePattern(entry.pattern, "特殊年份规则");
  }

  if (top.kind === "number") {
    const start = validYear(time?.start ?? 1, bce);
    if (!bce && (start <= 0 || (time?.start !== undefined && time?.start !== null && time.start < 1))) {
      errors.push("未开启公元前时，开始时间不能早于 1 年");
    }
    if (bce && start === 0) errors.push("开启公元前后没有 0 年");
    if (time?.start !== undefined && time?.start !== null && !Number.isFinite(time.start)) {
      errors.push("开始时间必须是整数");
    }
    if (time?.end !== undefined && time?.end !== null && !Number.isFinite(time.end)) {
      errors.push("结束时间必须是整数");
    }
    if (
      time?.end !== undefined &&
      time?.end !== null &&
      time?.start !== undefined &&
      time?.start !== null &&
      yearOrdinal(time.end, bce) < yearOrdinal(time.start, bce)
    ) {
      errors.push("结束时间不能早于开始时间");
    }
    if (time?.start === 0 || time?.end === 0) errors.push("开启公元前后没有 0 年");
    if (!bce && time?.end !== undefined && time?.end !== null && time.end < 1) {
      errors.push("未开启公元前时，结束时间不能早于 1 年");
    }
    if (bce && time?.end === 0) errors.push("开启公元前后没有 0 年");

    const patterns = [spec.defaultPattern, ...(spec.specialYears ?? []).map((entry) => entry.pattern)];
    for (const pattern of patterns) {
      if (!Number.isFinite(patternLeafCount(pattern))) {
        errors.push("数字顶层的下级不能无限（否则后面的年份永远到不了）");
        break;
      }
    }
  } else {
    for (let index = 1; index <= top.values.length; index += 1) {
      const count = patternLeafCountForTopValue(spec, index, false);
      if (!Number.isFinite(count) && index !== top.values.length) {
        errors.push("文字顶层只有最后一个顶层值下面可以使用无限范围，否则后面的值永远到不了");
        break;
      }
    }
  }

  return errors;
}

/** 自定义历法要显示的文字单位（主要用于旧代码/兼容展示）。 */
export function customUnits(spec: CustomCalendarSpec): { label: string; max: number | null }[] {
  const top = spec.years;
  const months = spec.defaultPattern.months;
  const days = spec.defaultPattern.days;
  const units: { label: string; max: number | null }[] = [
    { label: top.kind === "text" ? "" : top.label, max: top.kind === "text" ? top.values.length : top.max },
  ];
  units.push({
    label: months.kind === "text" ? "" : months.label,
    max: months.kind === "text" ? months.values.length : months.max,
  });
  if (days) units.push({ label: days.kind === "text" ? "" : days.label, max: days.kind === "text" ? days.values.length : days.max });
  return units;
}

/** 顶层数字允许的起止值；用于界面与校验。 */
export function customTopValueHint(spec: CustomCalendarSpec): string {
  if (spec.years.kind === "text") return "文字顶层不循环，起点/终点由列表首尾固定";
  if (spec.years.max === null) return "顶层数字为绝对年份，可无限增长";
  return `循环相位 ${spec.years.min}..${spec.years.max}，实际年份按绝对年份显示；特殊年份填写相位`;
}

export { patternLeafCount, monthDaysSpec, validYear };
