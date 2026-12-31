/**
 * 行内格式片段（TextSpan）的归一化与比较。
 *
 * 编辑器写入、读档校验、草稿比较都走这里，保证片段始终满足：
 * - 区间在正文范围内、`start < end`（行内标签是例外：`start === end`）；
 * - 片段互不重叠、按 start 升序；同一位置标签排在文字前面；
 * - 相邻且格式相同的片段合并；
 * - 没有任何格式的片段被丢掉。
 *
 * 输入允许重叠（例如手改存档、旧数据），重叠部分会按区间边界拆开并合并属性。
 */

import type {
  CalcMarker,
  InlineMarker,
  InlineTagKind,
  MarkerScope,
  Stamp,
  TextSpan,
} from "./types.ts";

interface Flags {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  sectionId?: string;
}

function emptyFlags(): Flags {
  return { bold: false, italic: false, underline: false, strike: false };
}

function flagsOf(span: TextSpan): Flags {
  return {
    bold: span.bold === true,
    italic: span.italic === true,
    underline: span.underline === true,
    strike: span.strike === true,
    sectionId: span.sectionId,
  };
}

function hasFlags(flags: Flags): boolean {
  return flags.bold || flags.italic || flags.underline || flags.strike;
}

function hasContent(flags: Flags): boolean {
  return hasFlags(flags) || Boolean(flags.sectionId);
}

function sameFlags(a: Flags, b: Flags): boolean {
  return (
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.strike === b.strike &&
    a.sectionId === b.sectionId
  );
}

function makeSpan(start: number, end: number, flags: Flags): TextSpan {
  const span: TextSpan = { start, end };
  if (flags.bold) span.bold = true;
  if (flags.italic) span.italic = true;
  if (flags.underline) span.underline = true;
  if (flags.strike) span.strike = true;
  if (flags.sectionId) span.sectionId = flags.sectionId;
  return span;
}

function clampOffset(value: number, length: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(length, Math.trunc(value)));
}

function stampOf(value: unknown): Stamp | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (!value.every((part) => typeof part === "number" && Number.isFinite(part))) {
    return undefined;
  }
  return value.map((part) => Math.round(part));
}

function tagKindOf(value: unknown): InlineTagKind | undefined {
  return value === "temporary" || value === "pending" ? value : undefined;
}

function sameStampArray(a: Stamp | undefined, b: Stamp | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

/** 引用 ID 会直接写进行内公式，只允许不会和运算符冲突的字符。 */
export function isMarkerId(value: string): boolean {
  return /^[A-Za-z0-9_]+$/.test(value);
}

/** 新建行内标记的 ID。复制/粘贴和新建标记共用同一格式。 */
export function newMarkerId(): string {
  const raw =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "")
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`.replace(/[^A-Za-z0-9]/g, "");
  return `m${raw.slice(0, 12)}`;
}

function cleanScope(raw: unknown): MarkerScope | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const clean = (value: unknown): string[] => {
    if (!Array.isArray(value)) return [];
    return [
      ...new Set(
        value.filter(
          (item): item is string => typeof item === "string" && item.trim().length > 0,
        ),
      ),
    ];
  };
  const entries = clean(record.entries);
  const sections = clean(record.sections);
  if (entries.length === 0 && sections.length === 0) return undefined;
  return { entries, sections };
}

/** 读档/归一化时校验一个行内标记；结构坏掉的标记直接丢弃。 */
export function normalizeMarker(raw: unknown): InlineMarker | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== "string" || !isMarkerId(record.id)) return undefined;

  if (record.kind === "data") {
    return {
      id: record.id,
      kind: "data",
      name: typeof record.name === "string" ? record.name : "",
      value: typeof record.value === "string" ? record.value : "",
    };
  }

  if (record.kind === "calc") {
    const marker: CalcMarker = {
      id: record.id,
      kind: "calc",
      name: typeof record.name === "string" ? record.name : "",
      formula: typeof record.formula === "string" ? record.formula : "",
    };
    const scope = cleanScope(record.scope);
    if (scope) marker.scope = scope;
    return marker;
  }

  return undefined;
}

/** 标记要复制进别的版本/草稿时深拷贝，避免共享 scope 数组。 */
export function cloneMarker(marker: InlineMarker): InlineMarker {
  if (marker.kind === "data") {
    return { id: marker.id, kind: "data", name: marker.name, value: marker.value };
  }
  const copy: InlineMarker = {
    id: marker.id,
    kind: "calc",
    name: marker.name,
    formula: marker.formula,
  };
  if (marker.scope && (marker.scope.entries.length > 0 || marker.scope.sections.length > 0)) {
    copy.scope = {
      entries: [...marker.scope.entries],
      sections: [...marker.scope.sections],
    };
  }
  return copy;
}

function sameMarker(a: InlineMarker | undefined, b: InlineMarker | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.id !== b.id || a.kind !== b.kind) return false;
  if (a.kind === "data" && b.kind === "data") {
    return a.name === b.name && a.value === b.value;
  }
  if (a.kind === "calc" && b.kind === "calc") {
    if (a.name !== b.name) return false;
    if (a.formula !== b.formula) return false;
    const left = a.scope ?? { entries: [], sections: [] };
    const right = b.scope ?? { entries: [], sections: [] };
    return (
      sameStringArray(left.entries, right.entries) &&
      sameStringArray(left.sections, right.sections)
    );
  }
  return false;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * 归一化格式片段。`textLength` 是正文的 UTF-16 长度。
 * 传入空数组 / undefined 时返回空数组。
 */
export function normalizeSpans(
  textLength: number,
  raw: readonly TextSpan[] | undefined,
): TextSpan[] {
  const length = Math.max(0, Math.trunc(textLength));
  if (!raw || raw.length === 0) return [];

  const styleSpans: TextSpan[] = [];
  const atoms: TextSpan[] = [];

  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;

    const imageId = typeof item.imageId === "string" ? item.imageId.trim() : "";
    if (imageId) {
      const at = clampOffset(item.start, length);
      atoms.push({ start: at, end: at, imageId });
      continue;
    }

    const marker = normalizeMarker(item.marker);
    if (marker) {
      const at = clampOffset(item.start, length);
      atoms.push({ start: at, end: at, marker });
      continue;
    }

    const tagKind = tagKindOf(item.tag);
    if (tagKind) {
      const at = clampOffset(item.start, length);
      const tag: TextSpan = { start: at, end: at, tag: tagKind };
      const tagAt = stampOf(item.tagAt);
      if (tagAt) tag.tagAt = tagAt;
      atoms.push(tag);
      continue;
    }

    const start = clampOffset(item.start, length);
    const end = clampOffset(item.end, length);
    if (end <= start) continue;
    const flags = flagsOf(item);
    if (!hasContent(flags)) continue;
    styleSpans.push(makeSpan(start, end, flags));
  }

  atoms.sort((a, b) => a.start - b.start);

  const points = [
    ...new Set([
      ...styleSpans.flatMap((span) => [span.start, span.end]),
      ...atoms.map((atom) => atom.start),
    ]),
  ].sort((a, b) => a - b);

  const atomPositions = new Set(atoms.map((atom) => atom.start));
  const styleResult: TextSpan[] = [];

  for (let index = 0; index < points.length - 1; index += 1) {
    const start = points[index];
    const end = points[index + 1];
    const flags = emptyFlags();

    for (const span of styleSpans) {
      if (span.start >= end || span.end <= start) continue;
      if (span.bold) flags.bold = true;
      if (span.italic) flags.italic = true;
      if (span.underline) flags.underline = true;
      if (span.strike) flags.strike = true;
      if (span.sectionId && !flags.sectionId) flags.sectionId = span.sectionId;
    }

    if (!hasContent(flags)) continue;

    const previous = styleResult[styleResult.length - 1];
    if (
      previous &&
      previous.end === start &&
      !atomPositions.has(start) &&
      sameFlags(flagsOf(previous), flags)
    ) {
      previous.end = end;
    } else {
      styleResult.push(makeSpan(start, end, flags));
    }
  }

  // 标签/图片在同一个位置上排在文字前面；其余片段按 start 升序。
  const result: TextSpan[] = [];
  let styleIndex = 0;
  let atomIndex = 0;

  while (styleIndex < styleResult.length || atomIndex < atoms.length) {
    const style = styleResult[styleIndex];
    const atom = atoms[atomIndex];

    if (atom && (!style || atom.start <= style.start)) {
      result.push(atom);
      atomIndex += 1;
    } else if (style) {
      result.push(style);
      styleIndex += 1;
    }
  }

  return result;
}

/** 比较两份片段是否等价（调用方传入的片段应已归一化）。 */
export function spansEqual(
  a: readonly TextSpan[] | undefined,
  b: readonly TextSpan[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;

  for (let index = 0; index < left.length; index += 1) {
    const one = left[index];
    const two = right[index];
    if (one.start !== two.start || one.end !== two.end) return false;
    if ((one.bold === true) !== (two.bold === true)) return false;
    if ((one.italic === true) !== (two.italic === true)) return false;
    if ((one.underline === true) !== (two.underline === true)) return false;
    if ((one.strike === true) !== (two.strike === true)) return false;
    if (one.sectionId !== two.sectionId) return false;
    if ((one.tag ?? null) !== (two.tag ?? null)) return false;
    if ((one.imageId ?? null) !== (two.imageId ?? null)) return false;
    if (!sameMarker(one.marker, two.marker)) return false;
    if (!sameStampArray(one.tagAt, two.tagAt)) return false;
  }
  return true;
}
