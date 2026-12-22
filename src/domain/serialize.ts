/**
 * 档案的序列化与校验。
 *
 * 存档格式可能被手改、被旧版本写过、被截断，所以读回来时一律做一遍形状校验：
 * 认不出结构就整份丢弃（返回 null），认得出但字段缺失就给默认值。
 */

import type {
  ArchiveDoc,
  ArchiveTimeConfig,
  CustomCalendarSpec,
  Entry,
  ImageAsset,
  MapPosition,
  Revision,
  Section,
  SectionAvatar,
  SectionMap,
  SpecialYearSpec,
  TextSpan,
  TimeUnit,
  TimeValueSpec,
  YearPatternSpec,
} from "./types.ts";
import { defaultUnits } from "./time.ts";
import { normalizeSpans } from "./marks.ts";
import { validateCustomCalendar } from "./custom.ts";

function toUnits(raw: unknown): TimeUnit[] {
  if (!Array.isArray(raw) || raw.length === 0) return defaultUnits();

  const units: TimeUnit[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const label = typeof record.label === "string" ? record.label.trim() : "";
    if (!label) continue;
    const max =
      typeof record.max === "number" && Number.isFinite(record.max) && record.max > 0
        ? Math.round(record.max)
        : null;
    units.push({ label, max });
  }
  return units.length > 0 ? units : defaultUnits();
}

function toStringArray(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
}

function toFiniteInt(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : null;
}

function toTimeValueSpec(raw: unknown): TimeValueSpec | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (record.kind === "text") {
    if (!Array.isArray(record.values)) return null;
    const values = record.values
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (values.length === 0 || new Set(values).size !== values.length) return null;
    return { kind: "text", values };
  }
  if (record.kind !== "number") return null;
  const min = toFiniteInt(record.min);
  const max = record.max === null || record.max === undefined ? null : toFiniteInt(record.max);
  const label = typeof record.label === "string" ? record.label.trim() : "";
  if (min === null || min < 1 || !label) return null;
  if (max !== null && max < min) return null;
  return { kind: "number", min, max, label };
}

function toSpecialDayList(raw: unknown): { values: number[]; days: TimeValueSpec }[] {
  if (!Array.isArray(raw)) return [];
  const result: { values: number[]; days: TimeValueSpec }[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const days = toTimeValueSpec(record.days);
    if (!days) continue;
    const values = Array.isArray(record.values)
      ? record.values
          .map((value) => toFiniteInt(value))
          .filter((value): value is number => value !== null)
      : [];
    if (values.length === 0) continue;
    result.push({ values, days });
  }
  return result;
}

function toYearPattern(raw: unknown): YearPatternSpec | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const months = toTimeValueSpec(record.months);
  if (!months) return null;
  let days: TimeValueSpec | undefined;
  if (record.days !== undefined && record.days !== null) {
    const parsedDays = toTimeValueSpec(record.days);
    if (!parsedDays) return null;
    days = parsedDays;
  }
  return {
    months,
    days,
    specialDays: toSpecialDayList(record.specialDays),
  };
}

function toCustomCalendar(raw: unknown): CustomCalendarSpec | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const years = toTimeValueSpec(record.years);
  const defaultPattern = toYearPattern(record.defaultPattern);
  if (!years || !defaultPattern) return null;
  const specialYears: SpecialYearSpec[] = [];
  if (Array.isArray(record.specialYears)) {
    for (const item of record.specialYears) {
      if (typeof item !== "object" || item === null) continue;
      const entry = item as Record<string, unknown>;
      const values = Array.isArray(entry.values)
        ? entry.values
            .map((value) => toFiniteInt(value))
            .filter((value): value is number => value !== null)
        : [];
      const pattern = toYearPattern(entry.pattern);
      if (values.length === 0 || !pattern) continue;
      specialYears.push({ values, pattern });
    }
  }
  return { years, defaultPattern, specialYears };
}

function toTimeConfig(raw: unknown): ArchiveTimeConfig | null | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const mode = record.mode;
  if (mode !== "calendar" && mode !== "custom" && mode !== "radix") return null;

  const time: ArchiveTimeConfig = {
    mode,
    bce: record.bce === true,
    start: record.start === null || record.start === undefined ? null : toFiniteInt(record.start),
    end: record.end === null || record.end === undefined ? null : toFiniteInt(record.end),
    hidden: [],
  };
  if (
    record.start !== null &&
    record.start !== undefined &&
    time.start === null
  ) {
    return null;
  }
  if (record.end !== null && record.end !== undefined && time.end === null) return null;

  if (Array.isArray(record.hidden)) {
    for (const item of record.hidden) {
      if (typeof item !== "object" || item === null) continue;
      const range = item as Record<string, unknown>;
      const from = toFiniteInt(range.from);
      const to = toFiniteInt(range.to);
      if (from === null || to === null) continue;
      time.hidden?.push({ from, to });
    }
  }

  if (mode === "custom") {
    const custom = toCustomCalendar(record.custom);
    if (!custom) return null;
    time.custom = custom;
    if (validateCustomCalendar(custom, time).length > 0) return null;
  }
  return time;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** 读一张图片；只接受 data:image/... 的内联数据，坏掉的条目直接跳过。 */
function toImage(raw: unknown): ImageAsset | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.data !== "string" || !record.data.startsWith("data:image/")) {
    return null;
  }
  const width =
    typeof record.width === "number" && Number.isFinite(record.width)
      ? Math.round(record.width)
      : 0;
  const height =
    typeof record.height === "number" && Number.isFinite(record.height)
      ? Math.round(record.height)
      : 0;
  if (width <= 0 || height <= 0) return null;

  return {
    id:
      typeof record.id === "string" && record.id
        ? record.id
        : `img-${Math.random().toString(36).slice(2, 10)}`,
    data: record.data,
    width,
    height,
    name: typeof record.name === "string" ? record.name : "图片",
  };
}

function toImages(raw: unknown): ImageAsset[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const image = toImage(item);
    return image ? [image] : [];
  });
}

function toMapPosition(raw: unknown): MapPosition | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.x !== "number" ||
    !Number.isFinite(record.x) ||
    typeof record.y !== "number" ||
    !Number.isFinite(record.y)
  ) {
    return undefined;
  }
  return { x: clampUnit(record.x), y: clampUnit(record.y) };
}

function toSectionMap(raw: unknown): SectionMap {
  const record =
    typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  return { background: toImage(record.background) };
}

/** 读行内格式；格式坏掉时尽量保留合法部分，绝不因为一个片段拒绝整份存档。 */
function toSpans(raw: unknown, text: string): TextSpan[] {
  if (!Array.isArray(raw)) return [];

  const spans: TextSpan[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.start !== "number" || typeof record.end !== "number") continue;

    if (typeof record.imageId === "string" && record.imageId.trim()) {
      spans.push({
        start: record.start,
        end: record.start,
        imageId: record.imageId,
      });
      continue;
    }

    if (record.tag === "temporary" || record.tag === "pending") {
      const tagAt = Array.isArray(record.tagAt)
        ? record.tagAt.map((part) =>
            typeof part === "number" && Number.isFinite(part) ? Math.round(part) : 1,
          )
        : undefined;
      spans.push({
        start: record.start,
        end: record.start,
        tag: record.tag,
        ...(tagAt && tagAt.length > 0 ? { tagAt } : {}),
      });
      continue;
    }

    spans.push({
      start: record.start,
      end: record.end,
      bold: record.bold === true,
      italic: record.italic === true,
      underline: record.underline === true,
      strike: record.strike === true,
      sectionId: typeof record.sectionId === "string" ? record.sectionId : undefined,
    });
  }

  return normalizeSpans(text.length, spans);
}

function toSectionAvatar(raw: unknown): SectionAvatar | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.data !== "string" || !record.data.startsWith("data:image/")) {
    return undefined;
  }
  const width =
    typeof record.width === "number" && Number.isFinite(record.width)
      ? Math.round(record.width)
      : 0;
  const height =
    typeof record.height === "number" && Number.isFinite(record.height)
      ? Math.round(record.height)
      : 0;
  if (width <= 0 || height <= 0) return undefined;

  const x =
    typeof record.x === "number" && Number.isFinite(record.x) ? clampUnit(record.x) : 0.5;
  const y =
    typeof record.y === "number" && Number.isFinite(record.y) ? clampUnit(record.y) : 0.5;
  const size =
    typeof record.size === "number" && Number.isFinite(record.size)
      ? Math.min(1, Math.max(0.05, record.size))
      : 1;
  return {
    sourceImageId: typeof record.sourceImageId === "string" ? record.sourceImageId : "",
    x,
    y,
    size,
    data: record.data,
    width,
    height,
    name: typeof record.name === "string" && record.name ? record.name : "图片",
  };
}

function toSections(raw: unknown): Section[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    if (typeof item !== "object" || item === null) return [];
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || typeof record.name !== "string") return [];

    const note = typeof record.note === "string" ? record.note : "";
    const noteSpans = toSpans(record.noteSpans, note);

    const section: Section = {
      id: record.id,
      name: record.name,
      tags: toStringArray(record.tags),
      note,
    };
    if (record.kind === "map") {
      section.kind = "map";
      section.map = toSectionMap(record.map);
    }
    if (typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)) {
      section.updatedAt = record.updatedAt;
    }
    if (noteSpans.length > 0) section.noteSpans = noteSpans;
    const avatar = toSectionAvatar(record.avatar);
    if (avatar) section.avatar = avatar;
    return [section];
  });
}

function toEntries(raw: unknown): Entry[] {
  if (!Array.isArray(raw)) return [];

  return raw.flatMap((item) => {
    if (typeof item !== "object" || item === null) return [];
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || typeof record.sectionId !== "string") return [];
    if (!Array.isArray(record.revisions)) return [];

    const revisions = record.revisions.flatMap((rawRevision) => {
      if (typeof rawRevision !== "object" || rawRevision === null) return [];
      const revision = rawRevision as Record<string, unknown>;
      if (typeof revision.id !== "string" || !Array.isArray(revision.stamp)) return [];

      const body = typeof revision.body === "string" ? revision.body : "";
      const spans = toSpans(revision.spans, body);
      const parsed: Revision = {
        id: revision.id,
        stamp: revision.stamp.map((part) =>
          typeof part === "number" && Number.isFinite(part) ? Math.round(part) : 1,
        ),
        at: typeof revision.at === "number" ? revision.at : 0,
        title: typeof revision.title === "string" ? revision.title : "",
        body,
        removed: revision.removed === true,
      };
      if (spans.length > 0) parsed.spans = spans;
      const images = toImages(revision.images);
      if (images.length > 0) parsed.images = images;
      const mapPos = toMapPosition(revision.mapPos);
      if (mapPos) parsed.mapPos = mapPos;
      if (typeof revision.mapTargetSectionId === "string" && revision.mapTargetSectionId.trim()) {
        parsed.mapTargetSectionId = revision.mapTargetSectionId;
      }
      if (typeof revision.mapRotation === "number" && Number.isFinite(revision.mapRotation)) {
        parsed.mapRotation = Math.min(360, Math.max(0, revision.mapRotation));
      }
      if (typeof revision.mapScale === "number" && Number.isFinite(revision.mapScale)) {
        parsed.mapScale = Math.min(3, Math.max(0.25, revision.mapScale));
      }
      if (typeof revision.mapLayer === "number" && Number.isFinite(revision.mapLayer)) {
        parsed.mapLayer = Math.max(0, Math.round(revision.mapLayer));
      }
      if (typeof revision.mapShowLabel === "boolean") {
        parsed.mapShowLabel = revision.mapShowLabel;
      }
      return [parsed];
    });

    if (revisions.length === 0) return [];

    return [
      {
        id: record.id,
        sectionId: record.sectionId,
        revisions,
      },
    ];
  });
}

/** 把存档文本读成 ArchiveDoc；结构对不上返回 null。 */
export function parseArchive(raw: string): ArchiveDoc | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;

  const record = parsed as Record<string, unknown>;
  if (record.version !== 2 && record.version !== 3 && record.version !== 4 && record.version !== 5) {
    return null;
  }
  if (typeof record.meta !== "object" || record.meta === null) return null;

  const meta = record.meta as Record<string, unknown>;
  if (typeof meta.id !== "string") return null;
  const time = toTimeConfig(meta.time);
  if (time === null) return null;

  const sections = toSections(record.sections);
  const pinnedTags = toStringArray(meta.pinnedTags);
  // 旧存档没有 tagPool：从板块标签和置顶标签补齐，读回来就能继续用「清理闲置标签」
  const tagPool = uniqueStrings([
    ...toStringArray(meta.tagPool),
    ...pinnedTags,
    ...sections.flatMap((section) => section.tags),
  ]);

  return {
    version: 5,
    meta: {
      id: meta.id,
      name: typeof meta.name === "string" ? meta.name : "未命名档案",
      units: toUnits(meta.units),
      time,
      pinnedTags,
      tagPool,
      createdAt: typeof meta.createdAt === "number" ? meta.createdAt : Date.now(),
      updatedAt: typeof meta.updatedAt === "number" ? meta.updatedAt : Date.now(),
    },
    sections,
    entries: toEntries(record.entries),
  };
}

/** 写盘用：只写需要持久化的字段。 */
export function serializeArchive(doc: ArchiveDoc): string {
  return JSON.stringify(doc);
}
