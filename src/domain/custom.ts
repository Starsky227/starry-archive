/**
 * 通用自定义历法的数学。
 *
 * 历法是一棵可以任意加深的树：每个节点有「单位名 + 取值方式 + 可选的下一层 + 特殊值覆盖」。
 * 顶层数字的有限范围是循环相位（实际年份仍然按绝对年份增长）；低层数字有限范围是每个上级值下
 * 的有限枚举；文字列表有限；未写上限的数字表示无限。
 *
 * 这里只做语义时间点（Stamp）与叶子坐标的换算、格式化、校验和周期推进；
 * 时间轴真正显示时再由 time.ts 把叶子坐标压缩成显示坐标。
 */

import type {
  ArchiveTimeConfig,
  CalendarLevelSpec,
  CustomCalendarSpec,
  Stamp,
  TimeValueSpec,
} from "./types.ts";

export const INFINITE = Number.POSITIVE_INFINITY;

function mod(value: number, divisor: number): number {
  return ((value % divisor) + divisor) % divisor;
}

function roundInt(value: number, fallback = 1): number {
  return Number.isFinite(value) ? Math.round(value) : fallback;
}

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
  if (bce) return rounded === 0 ? 1 : rounded;
  return Math.max(1, rounded);
}

function valueCount(values: TimeValueSpec): number {
  if (values.kind === "text") return values.values.length;
  return values.max === null ? INFINITE : values.max - values.min + 1;
}

function firstValue(values: TimeValueSpec): number {
  return values.kind === "text" ? 1 : values.min;
}

function lastValue(values: TimeValueSpec): number | null {
  if (values.kind === "text") return values.values.length;
  return values.max;
}

function valueAt(values: TimeValueSpec, index: number): number {
  return values.kind === "text" ? index + 1 : values.min + index;
}

function valueIndexOf(values: TimeValueSpec, value: number): number {
  return values.kind === "text" ? value - 1 : value - values.min;
}

function clampValue(values: TimeValueSpec, raw: number, isRoot: boolean, bce: boolean): number {
  const rounded = roundInt(raw, firstValue(values));
  if (isRoot) {
    if (values.kind === "text") {
      return Math.min(values.values.length, Math.max(1, rounded));
    }
    return validYear(rounded, bce);
  }
  if (values.kind === "text") {
    return Math.min(values.values.length, Math.max(1, rounded));
  }
  let value = Math.max(values.min, rounded);
  if (values.max !== null) value = Math.min(values.max, value);
  return value;
}

function valueIsValid(
  values: TimeValueSpec,
  value: number,
  isRoot: boolean,
  bce: boolean,
): boolean {
  if (!Number.isInteger(value)) return false;
  if (isRoot && values.kind === "number") {
    if (!bce) return value >= 1;
    return value !== 0;
  }
  if (values.kind === "text") return value >= 1 && value <= values.values.length;
  return value >= values.min && (values.max === null || value <= values.max);
}

export function nodeDepthOf(node: CalendarLevelSpec): number {
  return 1 + (node.child ? nodeDepthOf(node.child) : 0);
}

export function customDepthOf(spec: CustomCalendarSpec): number {
  return nodeDepthOf(spec.root);
}

export function topIsText(spec: CustomCalendarSpec): boolean {
  return spec.root.values.kind === "text";
}

export function topIsCycle(spec: CustomCalendarSpec): boolean {
  const values = spec.root.values;
  return values.kind === "number" && values.max !== null;
}

function cycleLength(values: TimeValueSpec): number {
  if (values.kind !== "number" || values.max === null) return 0;
  return values.max - values.min + 1;
}

/** 数字顶层有限范围时，把绝对年份换算成循环相位。 */
export function cyclePhaseForYear(
  spec: CustomCalendarSpec,
  year: number,
  bce: boolean,
): number {
  const values = spec.root.values;
  const length = cycleLength(values);
  if (values.kind !== "number" || length === 0) return year;
  return values.min + mod(yearOrdinal(year, bce) - values.min, length);
}

/** 当前节点用来匹配 specials 的键。顶层数字有限范围用相位，其余用实际值/索引。 */
function specialMatchKey(
  spec: CustomCalendarSpec,
  value: number,
  depth: number,
  bce: boolean,
): number {
  if (depth !== 0) return value;
  const values = spec.root.values;
  if (values.kind === "number" && values.max !== null) {
    return cyclePhaseForYear(spec, value, bce);
  }
  return value;
}

function childNodeFor(
  spec: CustomCalendarSpec,
  node: CalendarLevelSpec,
  value: number,
  depth: number,
  bce: boolean,
): CalendarLevelSpec | undefined {
  const key = specialMatchKey(spec, value, depth, bce);
  const special = node.specials?.find((entry) => entry.values.includes(key));
  return special?.child ?? node.child;
}

/**
 * 一个节点完整遍历一次产生的叶子数。
 * 顶层数字无限/循环由上层另外处理；这里给低层递归和“是否有无限下级”判断使用。
 */
function leafCountOfNode(
  spec: CustomCalendarSpec,
  node: CalendarLevelSpec,
  depth: number,
  bce: boolean,
): number {
  const count = valueCount(node.values);
  if (!Number.isFinite(count)) return INFINITE;
  if (!node.child) return count;
  let total = 0;
  for (let index = 0; index < count; index += 1) {
    const value = valueAt(node.values, index);
    const child = childNodeFor(spec, node, value, depth, bce);
    if (!child) {
      total += 1;
      continue;
    }
    const leaves = leafCountOfNode(spec, child, depth + 1, bce);
    if (!Number.isFinite(leaves)) return INFINITE;
    total += leaves;
  }
  return total;
}

function leafCountForValue(
  spec: CustomCalendarSpec,
  node: CalendarLevelSpec,
  value: number,
  depth: number,
  bce: boolean,
): number {
  const child = childNodeFor(spec, node, value, depth, bce);
  if (!child) return 1;
  return leafCountOfNode(spec, child, depth + 1, bce);
}

export function customStartTop(
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): number {
  if (spec.root.values.kind === "text") return 1;
  return validYear(time?.start ?? 1, Boolean(time?.bce));
}

/** null = 无限 */
export function customEndTop(
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): number | null {
  if (spec.root.values.kind === "text") {
    const total = spec.root.values.values.length;
    for (let index = 1; index <= total; index += 1) {
      if (!Number.isFinite(leafCountForValue(spec, spec.root, index, 0, false))) return null;
    }
    return total;
  }
  return time?.end ?? null;
}

function topLeafStart(
  spec: CustomCalendarSpec,
  topValue: number,
  time: ArchiveTimeConfig | undefined,
  bce: boolean,
): number {
  const start = customStartTop(spec, time);
  if (spec.root.values.kind === "text") {
    let total = 0;
    if (topValue >= start) {
      for (let index = start; index < topValue; index += 1) {
        const count = leafCountForValue(spec, spec.root, index, 0, bce);
        if (!Number.isFinite(count)) return INFINITE;
        total += count;
      }
      return total;
    }
    for (let index = topValue; index < start; index += 1) {
      const count = leafCountForValue(spec, spec.root, index, 0, bce);
      if (!Number.isFinite(count)) return -INFINITE;
      total -= count;
    }
    return total;
  }
  if (topValue >= start) return countYearLeaves(spec, start, topValue, bce);
  return -countYearLeaves(spec, topValue, start, bce);
}

/** 数字顶层 [fromYear, toYear) 的叶子总数。 */
function countYearLeaves(
  spec: CustomCalendarSpec,
  fromYear: number,
  toYear: number,
  bce: boolean,
): number {
  const values = spec.root.values;
  if (values.kind !== "number") return 0;
  if (toYear <= fromYear) return 0;
  const fromOrdinal = yearOrdinal(fromYear, bce);
  const toOrdinal = yearOrdinal(toYear, bce);
  const yearCount = toOrdinal - fromOrdinal;
  if (yearCount <= 0) return 0;

  if (values.max === null) {
    const base = spec.root.child ? leafCountOfNode(spec, spec.root.child, 1, bce) : 1;
    if (!Number.isFinite(base)) return INFINITE;
    let total = base * yearCount;
    const specialKeys = new Set<number>();
    for (const entry of spec.root.specials ?? []) {
      for (const value of entry.values) specialKeys.add(value);
    }
    for (const value of specialKeys) {
      const ordinal = yearOrdinal(value, bce);
      if (ordinal < fromOrdinal || ordinal >= toOrdinal) continue;
      const count = leafCountForValue(spec, spec.root, value, 0, bce);
      if (!Number.isFinite(count)) return INFINITE;
      total += count - base;
    }
    return total;
  }

  const length = values.max - values.min + 1;
  const countsByResidue: number[] = [];
  let cycleTotal = 0;
  for (let phase = values.min; phase <= values.max; phase += 1) {
    const count = leafCountForValue(spec, spec.root, phase, 0, bce);
    if (!Number.isFinite(count)) return INFINITE;
    countsByResidue.push(count);
    cycleTotal += count;
  }
  const prefix: number[] = [0];
  for (const count of countsByResidue) prefix.push(prefix[prefix.length - 1] + count);

  const startResidue = mod(fromOrdinal - values.min, length);
  const fullCycles = Math.floor(yearCount / length);
  const remainder = yearCount % length;
  let total = fullCycles * cycleTotal;
  if (remainder > 0) {
    const end = startResidue + remainder;
    if (end <= length) {
      total += prefix[end] - prefix[startResidue];
    } else {
      total += prefix[length] - prefix[startResidue] + prefix[end - length];
    }
  }
  return total;
}

export function customTopLeafRange(
  spec: CustomCalendarSpec,
  topValue: number,
  time: ArchiveTimeConfig | undefined,
): { start: number; end: number } {
  const bce = Boolean(time?.bce);
  const start = topLeafStart(spec, topValue, time, bce);
  return { start, end: start + leafCountForValue(spec, spec.root, topValue, 0, bce) };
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

function leafOffsetInNode(
  spec: CustomCalendarSpec,
  node: CalendarLevelSpec,
  stamp: Stamp,
  depth: number,
  bce: boolean,
): number {
  const target = clampValue(node.values, roundInt(stamp[depth] ?? firstValue(node.values)), false, bce);
  const count = valueCount(node.values);
  if (!Number.isFinite(count)) {
    // 目标值本身是合法且有限的；只数它前面有限个值即可。
  }
  let offset = 0;
  const endIndex = valueIndexOf(node.values, target);
  for (let index = 0; index < endIndex; index += 1) {
    const value = valueAt(node.values, index);
    const leaves = leafCountForValue(spec, node, value, depth, bce);
    if (!Number.isFinite(leaves)) return INFINITE;
    offset += leaves;
  }
  const child = childNodeFor(spec, node, target, depth, bce);
  if (!child) return offset;
  return offset + leafOffsetInNode(spec, child, stamp, depth + 1, bce);
}

function leafOffsetForTopValue(
  spec: CustomCalendarSpec,
  topValue: number,
  stamp: Stamp,
  bce: boolean,
): number {
  const child = childNodeFor(spec, spec.root, topValue, 0, bce);
  if (!child) return 0;
  return leafOffsetInNode(spec, child, stamp, 1, bce);
}

export function customLeafIndex(
  stamp: Stamp,
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): number {
  const bce = Boolean(time?.bce);
  const normalized = normalizeCustomStamp(stamp, spec, time);
  const topValue = normalized[0] ?? customStartTop(spec, time);
  return (
    topLeafStart(spec, topValue, time, bce) +
    leafOffsetForTopValue(spec, topValue, normalized, bce)
  );
}

function normalizeAtNode(
  spec: CustomCalendarSpec,
  node: CalendarLevelSpec,
  raw: Stamp,
  depth: number,
  isRoot: boolean,
  bce: boolean,
  out: Stamp,
): void {
  const value = clampValue(node.values, raw[depth] ?? firstValue(node.values), isRoot, bce);
  out.push(value);
  const child = childNodeFor(spec, node, value, depth, bce);
  if (child) normalizeAtNode(spec, child, raw, depth + 1, false, bce, out);
}

export function normalizeCustomStamp(
  stamp: Stamp,
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): Stamp {
  const out: Stamp = [];
  normalizeAtNode(spec, spec.root, stamp, 0, true, Boolean(time?.bce), out);
  return out;
}

export function customStampIsValid(
  stamp: Stamp,
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): boolean {
  const depth = customDepthOf(spec);
  if (!Array.isArray(stamp) || stamp.length !== depth) return false;
  const bce = Boolean(time?.bce);
  let node: CalendarLevelSpec | undefined = spec.root;
  for (let index = 0; index < depth; index += 1) {
    if (!node) return false;
    const isRoot = index === 0;
    const raw = stamp[index];
    if (typeof raw !== "number" || !valueIsValid(node.values, raw, isRoot, bce)) return false;
    if (index + 1 < depth) {
      node = childNodeFor(spec, node, raw, index, bce);
      if (!node) return false;
    } else {
      if (childNodeFor(spec, node, raw, index, bce)) return false;
    }
  }
  return true;
}

function stampFromNode(
  spec: CustomCalendarSpec,
  node: CalendarLevelSpec,
  offset: number,
  depth: number,
  bce: boolean,
  out: Stamp,
): void {
  const values = node.values;
  let chosen = firstValue(values);
  let remaining = Math.max(0, offset);
  if (values.kind === "text") {
    for (let index = 0; index < values.values.length; index += 1) {
      const value = index + 1;
      const leaves = leafCountForValue(spec, node, value, depth, bce);
      if (remaining < leaves || !Number.isFinite(leaves) || index === values.values.length - 1) {
        chosen = value;
        break;
      }
      remaining -= leaves;
    }
  } else {
    let value = values.min;
    for (;;) {
      const leaves = leafCountForValue(spec, node, value, depth, bce);
      if (remaining < leaves || !Number.isFinite(leaves) || (values.max !== null && value >= values.max)) {
        chosen = value;
        break;
      }
      remaining -= leaves;
      value += 1;
    }
  }
  out.push(chosen);
  const child = childNodeFor(spec, node, chosen, depth, bce);
  if (child) stampFromNode(spec, child, remaining, depth + 1, bce, out);
}

function stampFromTopValue(
  spec: CustomCalendarSpec,
  topValue: number,
  offset: number,
  bce: boolean,
): Stamp {
  const out: Stamp = [topValue];
  const child = childNodeFor(spec, spec.root, topValue, 0, bce);
  if (child) stampFromNode(spec, child, offset, 1, bce, out);
  return out;
}

export function customStampFromLeafIndex(
  index: number,
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): Stamp {
  const bce = Boolean(time?.bce);
  const max = customMaxLeafIndex(spec, time);
  let target = Math.max(0, Math.floor(Number.isFinite(index) ? index : 0));
  if (max !== null) target = Math.min(max, target);

  if (spec.root.values.kind === "text") {
    let cursor = 0;
    const total = spec.root.values.values.length;
    for (let top = 1; top <= total; top += 1) {
      const count = leafCountForValue(spec, spec.root, top, 0, bce);
      if (target < cursor + count || top === total || !Number.isFinite(count)) {
        return stampFromTopValue(spec, top, target - cursor, bce);
      }
      if (!Number.isFinite(count)) break;
      cursor += count;
    }
    return stampFromTopValue(spec, total, 0, bce);
  }

  const start = customStartTop(spec, time);
  const startOrdinal = yearOrdinal(start, bce);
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
  return stampFromTopValue(spec, year, target - before, bce);
}

function valueText(
  node: CalendarLevelSpec,
  value: number,
  isRoot: boolean,
  bce: boolean,
): string {
  if (node.values.kind === "text") return node.values.values[value - 1] ?? `?${value}`;
  if (isRoot && bce && value < 0) return `公元前${-value}${node.label}`;
  return `${value}${node.label}`;
}

function nodesForStamp(
  spec: CustomCalendarSpec,
  stamp: Stamp,
  bce: boolean,
): CalendarLevelSpec[] {
  const nodes: CalendarLevelSpec[] = [];
  let node: CalendarLevelSpec | undefined = spec.root;
  for (let depth = 0; depth < stamp.length && node; depth += 1) {
    nodes.push(node);
    const value = stamp[depth];
    if (typeof value !== "number") break;
    node = childNodeFor(spec, node, value, depth, bce);
  }
  return nodes;
}

export function customFormatStamp(
  stamp: Stamp,
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
  separator = "",
): string {
  const bce = Boolean(time?.bce);
  const nodes = nodesForStamp(spec, stamp, bce);
  return nodes
    .map((node, index) => valueText(node, stamp[index] ?? firstValue(node.values), index === 0, bce))
    .join(separator);
}

function levelValueText(
  spec: CustomCalendarSpec,
  stamp: Stamp,
  bce: boolean,
  dim: number,
): string {
  const nodes = nodesForStamp(spec, stamp, bce);
  const node = nodes[dim];
  if (!node) return "";
  return valueText(node, stamp[dim] ?? firstValue(node.values), dim === 0, bce);
}

export function customShortLabel(
  spec: CustomCalendarSpec,
  stamp: Stamp,
  bce: boolean,
  dim: number,
): string {
  return levelValueText(spec, stamp, bce, dim);
}

export function customMajorLabel(
  spec: CustomCalendarSpec,
  stamp: Stamp,
  bce: boolean,
  dim: number,
): string {
  if (dim <= 0) return levelValueText(spec, stamp, bce, 0);
  return `${levelValueText(spec, stamp, bce, dim - 1)}${levelValueText(spec, stamp, bce, dim)}`;
}

function firstStampInNode(
  spec: CustomCalendarSpec,
  node: CalendarLevelSpec,
  depth: number,
  bce: boolean,
  out: Stamp,
): void {
  const value = firstValue(node.values);
  out.push(value);
  const child = childNodeFor(spec, node, value, depth, bce);
  if (child) firstStampInNode(spec, child, depth + 1, bce, out);
}

function lastStampInNode(
  spec: CustomCalendarSpec,
  node: CalendarLevelSpec,
  depth: number,
  bce: boolean,
  out: Stamp,
): boolean {
  const value = lastValue(node.values);
  if (value === null) return false;
  out.push(value);
  const child = childNodeFor(spec, node, value, depth, bce);
  if (!child) return true;
  return lastStampInNode(spec, child, depth + 1, bce, out);
}

/** 迁移 v5 顶层隐藏区间时用：某个顶层值下最早的完整时间点。 */
export function customTopFirstStamp(
  spec: CustomCalendarSpec,
  topValue: number,
  time: ArchiveTimeConfig | undefined,
): Stamp {
  const bce = Boolean(time?.bce);
  const out: Stamp = [topValue];
  const child = childNodeFor(spec, spec.root, topValue, 0, bce);
  if (child) firstStampInNode(spec, child, 1, bce, out);
  return out;
}

/** 迁移 v5 顶层隐藏区间时用：某个顶层值下最晚的完整时间点；该分支无限时返回 null。 */
export function customTopLastStamp(
  spec: CustomCalendarSpec,
  topValue: number,
  time: ArchiveTimeConfig | undefined,
): Stamp | null {
  const bce = Boolean(time?.bce);
  const out: Stamp = [topValue];
  const child = childNodeFor(spec, spec.root, topValue, 0, bce);
  if (!child) return out;
  if (!lastStampInNode(spec, child, 1, bce, out)) return null;
  return out;
}

function stampFromNodePath(
  spec: CustomCalendarSpec,
  stamp: Stamp,
  keepThroughDim: number,
  bce: boolean,
): Stamp {
  const out: Stamp = [];
  let node: CalendarLevelSpec | undefined = spec.root;
  let depth = 0;
  while (node) {
    let value: number;
    if (depth <= keepThroughDim && typeof stamp[depth] === "number") {
      value = clampValue(node.values, stamp[depth]!, depth === 0, bce);
    } else {
      value = firstValue(node.values);
    }
    out.push(value);
    if (!node.child) break;
    node = childNodeFor(spec, node, value, depth, bce);
    depth += 1;
  }
  return out;
}

function fillFirstBelow(
  spec: CustomCalendarSpec,
  stamp: Stamp,
  startDepth: number,
  bce: boolean,
): void {
  let node: CalendarLevelSpec | undefined = spec.root;
  for (let depth = 0; node; depth += 1) {
    if (depth >= startDepth) stamp[depth] = firstValue(node.values);
    const value = stamp[depth] ?? firstValue(node.values);
    if (!node.child) break;
    node = childNodeFor(spec, node, value, depth, bce);
  }
}

export function customPeriodStart(
  stamp: Stamp,
  dim: number,
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): Stamp {
  const bce = Boolean(time?.bce);
  const normalized = normalizeCustomStamp(stamp, spec, time);
  if (dim < 0 || dim >= customDepthOf(spec)) return normalized;
  return stampFromNodePath(spec, normalized, dim, bce);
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
  if (dim < 0 || dim >= depth) return normalized;

  const working = [...normalized];
  for (let target = dim; target >= 0; target -= 1) {
    const nodes = nodesForStamp(spec, working, bce);
    const node = nodes[target];
    if (!node) break;
    if (target === 0) {
      if (spec.root.values.kind === "text") {
        const current = working[0] ?? 1;
        if (current >= spec.root.values.values.length) return normalized;
        working[0] = current + 1;
        fillFirstBelow(spec, working, 1, bce);
        return working;
      }
      working[0] = incrementYear(working[0] ?? 1, bce);
      fillFirstBelow(spec, working, 1, bce);
      return working;
    }

    const current = working[target] ?? firstValue(node.values);
    let next: number | null = null;
    if (node.values.kind === "text") {
      if (current < node.values.values.length) next = current + 1;
    } else {
      if (node.values.max === null || current < node.values.max) next = current + 1;
    }
    if (next !== null) {
      working[target] = next;
      fillFirstBelow(spec, working, target + 1, bce);
      return working;
    }
    working[target] = firstValue(node.values);
  }
  return normalized;
}

function defaultNodeAtDepth(spec: CustomCalendarSpec, depth: number): CalendarLevelSpec | null {
  let node: CalendarLevelSpec | undefined = spec.root;
  for (let index = 0; index < depth && node; index += 1) node = node.child;
  return node ?? null;
}

export function customNominalStep(spec: CustomCalendarSpec, dim: number): number {
  const node = defaultNodeAtDepth(spec, dim);
  if (!node) return 1;
  const count = valueCount(node.values);
  const sampleCount = Number.isFinite(count) ? Math.min(count, 64) : 16;
  if (sampleCount <= 0) return 1;
  let total = 0;
  let samples = 0;
  for (let index = 0; index < sampleCount; index += 1) {
    const value = valueAt(node.values, index);
    const leaves = leafCountForValue(spec, node, value, dim, false);
    if (Number.isFinite(leaves)) total += leaves;
    samples += 1;
  }
  return samples > 0 ? Math.max(1, total / samples) : 1;
}

export function customHiddenIntervals(
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): { from: number; to: number }[] {
  if (!time?.hidden || time.hidden.length === 0) return [];
  const result: { from: number; to: number }[] = [];
  for (const range of time.hidden) {
    const from = customLeafIndex(range.from, spec, time);
    const to = customLeafIndex(range.to, spec, time) + 1;
    if (Number.isFinite(from) && Number.isFinite(to) && to > from) result.push({ from, to });
  }
  return result.sort((a, b) => a.from - b.from);
}

function validateValues(
  node: CalendarLevelSpec,
  label: string,
  errors: string[],
): void {
  if (!node.label.trim()) errors.push(`${label}需要一个单位名`);
  const values = node.values;
  if (values.kind === "number") {
    if (!Number.isFinite(values.min) || !Number.isInteger(values.min) || values.min < 1) {
      errors.push(`${label}的最小值至少为 1`);
    }
    if (values.max !== null) {
      if (!Number.isFinite(values.max) || !Number.isInteger(values.max)) {
        errors.push(`${label}的最大值必须是整数`);
      } else if (values.max < values.min) {
        errors.push(`${label}的最大值必须不小于最小值`);
      }
    }
  } else {
    if (values.values.length === 0) errors.push(`${label}至少需要一个文字值`);
    if (new Set(values.values).size !== values.values.length) {
      errors.push(`${label}的文字值不能重复`);
    }
    if (values.values.some((value) => value.trim().length === 0)) {
      errors.push(`${label}的文字值不能为空`);
    }
  }
}

function specialValueValidForNode(
  node: CalendarLevelSpec,
  value: number,
  isRoot: boolean,
  bce: boolean,
): boolean {
  if (!Number.isInteger(value)) return false;
  if (isRoot && node.values.kind === "number") {
    if (node.values.max !== null) {
      return value >= node.values.min && value <= node.values.max;
    }
    if (!bce) return value >= 1;
    return value !== 0;
  }
  if (node.values.kind === "text") return value >= 1 && value <= node.values.values.length;
  return value >= node.values.min && (node.values.max === null || value <= node.values.max);
}

function validateNode(
  spec: CustomCalendarSpec,
  node: CalendarLevelSpec,
  depth: number,
  isRoot: boolean,
  bce: boolean,
  errors: string[],
): void {
  const label = `第${depth + 1}层「${node.label || "未命名"}」`;
  validateValues(node, label, errors);

  if (!node.child && node.specials && node.specials.length > 0) {
    errors.push(`${label}没有子层，不能添加特殊规则`);
  }
  if (node.values.kind === "number" && node.values.max === null && !isRoot && node.child) {
    errors.push(`${label}的范围无限时不能再有子层`);
  }

  const expectedDepth = node.child ? nodeDepthOf(node.child) : null;
  const seen = new Set<number>();
  for (const special of node.specials ?? []) {
    if (special.values.length === 0) errors.push(`${label}的特殊值至少需要一个`);
    for (const value of special.values) {
      if (!specialValueValidForNode(node, value, isRoot, bce)) {
        errors.push(`${label}的特殊值 ${value} 不在取值范围内`);
      }
      if (seen.has(value)) errors.push(`${label}的特殊值 ${value} 重复了`);
      seen.add(value);
    }
    if (special.child) {
      if (expectedDepth !== null && nodeDepthOf(special.child) !== expectedDepth) {
        errors.push(`${label}的特殊规则层级深度与默认规则不一致`);
      }
      validateNode(spec, special.child, depth + 1, false, bce, errors);
    } else {
      errors.push(`${label}的特殊规则缺少下一层`);
    }
  }
  if (node.child) validateNode(spec, node.child, depth + 1, false, bce, errors);
}

function validateInfinitePlacement(
  spec: CustomCalendarSpec,
  node: CalendarLevelSpec,
  depth: number,
  isRoot: boolean,
  errors: string[],
): void {
  const finiteValues = node.values.kind === "text" || node.values.max !== null;
  if (isRoot && node.values.kind === "number") {
    if (node.child) {
      if (!Number.isFinite(leafCountOfNode(spec, node.child, depth + 1, false))) {
        errors.push("数字顶层的下级不能无限（否则后面的年份永远到不了）");
      }
    }
    for (const special of node.specials ?? []) {
      if (!Number.isFinite(leafCountOfNode(spec, special.child, depth + 1, false))) {
        errors.push("数字顶层的特殊规则下级不能无限");
      }
    }
  } else if (finiteValues && node.child) {
    const count = valueCount(node.values);
    const last = valueAt(node.values, count - 1);
    for (let index = 0; index < count; index += 1) {
      const value = valueAt(node.values, index);
      const leaves = leafCountForValue(spec, node, value, depth, false);
      if (!Number.isFinite(leaves) && value !== last) {
        errors.push(`${node.label}只有最后一个值可以使用无限下级`);
      }
    }
  }

  if (node.child) validateInfinitePlacement(spec, node.child, depth + 1, false, errors);
  for (const special of node.specials ?? []) {
    validateInfinitePlacement(spec, special.child, depth + 1, false, errors);
  }
}

function compareStampVectors(a: Stamp, b: Stamp): number {
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = a[index] ?? 0;
    const right = b[index] ?? 0;
    if (left !== right) return left - right;
  }
  return 0;
}

/** 给历法窗口做实时校验；返回中文错误列表。 */
export function validateCustomCalendar(
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): string[] {
  const errors: string[] = [];
  const bce = Boolean(time?.bce);
  const root = spec.root;

  validateNode(spec, root, 0, true, bce, errors);
  validateInfinitePlacement(spec, root, 0, true, errors);

  if (root.values.kind === "number") {
    const start = validYear(time?.start ?? 1, bce);
    if (!bce && start < 1) errors.push("未开启公元前时，开始时间不能早于 1 年");
    if (bce && time?.start === 0) errors.push("开启公元前后没有 0 年");
    if (time?.start !== undefined && time?.start !== null && !Number.isFinite(time.start)) {
      errors.push("开始时间必须是整数");
    }
    if (time?.end !== undefined && time?.end !== null && !Number.isFinite(time.end)) {
      errors.push("结束时间必须是整数");
    }
    if (time?.start === 0 || time?.end === 0) errors.push("开启公元前后没有 0 年");
    if (!bce && time?.start !== undefined && time?.start !== null && time.start < 1) {
      errors.push("未开启公元前时，开始时间不能早于 1 年");
    }
    if (!bce && time?.end !== undefined && time?.end !== null && time.end < 1) {
      errors.push("未开启公元前时，结束时间不能早于 1 年");
    }
    if (
      time?.start !== undefined &&
      time?.start !== null &&
      time?.end !== undefined &&
      time?.end !== null &&
      yearOrdinal(time.end, bce) < yearOrdinal(time.start, bce)
    ) {
      errors.push("结束时间不能早于开始时间");
    }
  }

  for (const range of time?.hidden ?? []) {
    if (!customStampIsValid(range.from, spec, time)) errors.push("省略区间的开始不是合法时间");
    if (!customStampIsValid(range.to, spec, time)) errors.push("省略区间的结束不是合法时间");
    if (customStampIsValid(range.from, spec, time) && customStampIsValid(range.to, spec, time)) {
      if (compareStampVectors(range.from, range.to) > 0) {
        errors.push("省略区间的开始不能晚于结束");
      }
    }
  }

  return [...new Set(errors)];
}

export function customUnits(spec: CustomCalendarSpec): { label: string; max: number | null }[] {
  const units: { label: string; max: number | null }[] = [];
  let node: CalendarLevelSpec | undefined = spec.root;
  while (node) {
    units.push({
      label: node.label,
      max: node.values.kind === "text" ? node.values.values.length : node.values.max,
    });
    node = node.child;
  }
  return units;
}

export function customTopValueHint(spec: CustomCalendarSpec): string {
  const values = spec.root.values;
  if (values.kind === "text") return "文字顶层不循环，起点/终点由列表首尾固定";
  if (values.max === null) return "顶层数字为绝对年份，可无限增长";
  return `循环相位 ${values.min}..${values.max}，实际年份按绝对年份显示；特殊年份填写相位`;
}

/**
 * 解析自定义历法的输入。支持单位名/文字值/分隔符，以及“只填上层、下层补第一个值”。
 * 由 time.ts 的 parseStampInput 在 custom 模式下调用。
 */
export function parseCustomStampInput(
  input: string,
  spec: CustomCalendarSpec,
  time: ArchiveTimeConfig | undefined,
): Stamp | null {
  let text = input.normalize("NFKC").trim();
  if (!text) return null;
  const bce = Boolean(time?.bce);
  let bcePrefix = false;
  if (text.startsWith("公元前")) {
    if (!bce) return null;
    bcePrefix = true;
    text = text.slice("公元前".length).trim();
  }

  const root = spec.root;
  const topNumeric = root.values.kind === "number";
  if (bcePrefix && !topNumeric) return null;

  let pos = 0;
  const skipSeparators = (): void => {
    while (pos < text.length && /[\s\-/.,，、:：]/.test(text[pos] ?? "")) pos += 1;
  };
  const stamp: Stamp = [];
  let node = root;
  let depth = 0;

  while (node) {
    if (depth > 0) skipSeparators();
    let value: number;

    if (pos >= text.length) {
      if (depth === 0) return null;
      value = firstValue(node.values);
    } else if (node.values.kind === "number") {
      const rest = text.slice(pos);
      const match = rest.match(depth === 0 ? /^-?\d+/ : /^\d+/);
      if (!match) return null;
      value = Number.parseInt(match[0], 10);
      if (depth === 0 && bcePrefix) value = -Math.abs(value);
      pos += match[0].length;
      if (node.label && text.startsWith(node.label, pos)) pos += node.label.length;
      if (depth === 0) {
        if (value === 0) return null;
        if (!bce && value < 1) return null;
        if (bce && value === 0) return null;
      }
    } else {
      const matches = node.values.values
        .map((label, index) => ({ label, index }))
        .filter((item) => item.label.length > 0 && text.startsWith(item.label, pos))
        .sort((a, b) => b.label.length - a.label.length);
      if (matches.length > 0) {
        const chosen = matches[0]!;
        value = chosen.index + 1;
        pos += chosen.label.length;
      } else {
        const numeric = text.slice(pos).match(/^\d+/);
        if (!numeric) return null;
        const parsed = Number.parseInt(numeric[0], 10);
        if (parsed < 1 || parsed > node.values.values.length) return null;
        value = parsed;
        pos += numeric[0].length;
      }
    }

    stamp.push(value);
    if (!node.child) {
      skipSeparators();
      if (pos < text.length) return null;
      break;
    }
    node = childNodeFor(spec, node, value, depth, bce) ?? node.child;
    depth += 1;
  }

  if (!node) return null;
  return normalizeCustomStamp(stamp, spec, time);
}
