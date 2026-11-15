/**
 * 自定义时间轴的数学。
 *
 * 时间点是一个整数向量，逐维比较（字典序）就是先后顺序。
 * 「虚拟进制」bases 把时间点压成一个线性位置 index，用于时间轴上摆放关键帧；
 * 有上界的维度用 上界+1，无上界的维度用 「已出现的最大值+1」，保证 index 与 stamp 一一对应。
 */

import type { Stamp, TimeUnit } from "./types.ts";

export interface TimeAxis {
  units: TimeUnit[];
  bases: number[];
}

/** 现实时间默认格式：年-月-日。 */
export function defaultUnits(): TimeUnit[] {
  return [
    { label: "年", max: null },
    { label: "月", max: 12 },
    { label: "日", max: 31 },
  ];
}

/** 按「已出现的最大时间点」推导进制，得到可用的坐标轴。 */
export function createAxis(units: TimeUnit[], stamps: readonly Stamp[] = []): TimeAxis {
  const bases = units.map((unit, i) => {
    if (unit.max !== null && unit.max > 0) return unit.max + 1;
    let observed = 1;
    for (const stamp of stamps) {
      const value = stamp[i];
      if (typeof value === "number" && value > observed) observed = value;
    }
    return observed + 1;
  });
  return { units, bases };
}

/** 逐维字典序比较：a 早于 b 返回负数。 */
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

/** 把越界数值夹回 [1, max]。 */
export function clampStamp(stamp: Stamp, units: readonly TimeUnit[]): Stamp {
  return units.map((unit, i) => {
    const raw = Number.isFinite(stamp[i]) ? Math.round(stamp[i]) : 1;
    const lower = Math.max(1, raw);
    return unit.max === null ? lower : Math.min(unit.max, lower);
  });
}

/** 时间点 → 线性坐标。 */
export function linearIndex(stamp: Stamp, bases: readonly number[]): number {
  let index = 0;
  for (let i = 0; i < bases.length; i += 1) {
    index = index * bases[i] + (stamp[i] ?? 1);
  }
  return index;
}

/**
 * 线性坐标 → 时间点（可能夹到边界，夹过之后用 linearIndex 重新算才是准的）。
 *
 * 最高维不取模：它对应「还没出现过的年份/页码」，必须能一直往未来或过去走。
 * 早期版本对最高维也做了 `% base`，结果时间轴只能在自己写过的范围内打转，
 * 年份会 1、2、1、2 地回绕。
 */
export function stampFromIndex(index: number, axis: TimeAxis): Stamp {
  const { bases, units } = axis;
  const digits: number[] = new Array(bases.length).fill(1);
  let rest = Math.max(0, Math.floor(index));

  for (let i = bases.length - 1; i >= 1; i -= 1) {
    digits[i] = rest % bases[i];
    rest = Math.floor(rest / bases[i]);
  }
  digits[0] = rest;

  return clampStamp(digits, units);
}

/** 取整成合法时间点对应的线性坐标（用于点击位置 → 游标）。 */
export function normalizeIndex(index: number, axis: TimeAxis): number {
  return linearIndex(stampFromIndex(index, axis), axis.bases);
}

/**
 * 在同一维度的相邻时间点之间移动，带进位/借位。
 * 有上界维度按「上界即最大合法值」处理：月 12 → 再进 1 变年；时 24 → 再进 1 变日。
 */
export function stepStamp(stamp: Stamp, units: readonly TimeUnit[], delta: number): Stamp {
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
