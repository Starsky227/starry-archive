/**
 * 档案的序列化与校验。
 *
 * 存档格式可能被手改、被旧版本写过、被截断，所以读回来时一律做一遍形状校验：
 * 认不出结构就整份丢弃（返回 null），认得出但字段缺失就给默认值。
 */

import type {
  ArchiveDoc,
  ArchiveTimeConfig,
  CalendarLevelSpec,
  CalendarSpecialSpec,
  CustomCalendarSpec,
  Entry,
  ImageAsset,
  MapBackgroundRevision,
  MapPosition,
  Revision,
  Section,
  SectionAvatar,
  SectionMap,
  Stamp,
  TextSpan,
  TimeUnit,
  TimeValueSpec,
} from "./types.ts";
import { compareStamps, defaultUnits, isCalendarUnits } from "./time.ts";
import { normalizeMarker, normalizeSpans } from "./marks.ts";
import {
  customTopFirstStamp,
  customTopLastStamp,
  validateCustomCalendar,
} from "./custom.ts";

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
  if (min === null || min < 1) return null;
  if (max !== null && max < min) return null;
  return { kind: "number", min, max };
}

interface LegacyValue {
  values: TimeValueSpec;
  label: string;
  kind: "number" | "text";
}

function toLegacyValue(raw: unknown): LegacyValue | null {
  const values = toTimeValueSpec(raw);
  if (!values || typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const label = typeof record.label === "string" ? record.label.trim() : "";
  return { values, label, kind: values.kind };
}

function toIntegerArray(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((value) => toFiniteInt(value))
    .filter((value): value is number => value !== null);
}

function toStampArray(raw: unknown): Stamp | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const stamp: Stamp = [];
  for (const item of raw) {
    const value = toFiniteInt(item);
    if (value === null) return null;
    stamp.push(value);
  }
  return stamp;
}

function toCalendarLevel(raw: unknown): CalendarLevelSpec | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const label = typeof record.label === "string" ? record.label.trim() : "";
  const values = toTimeValueSpec(record.values);
  if (!label || !values) return null;

  let child: CalendarLevelSpec | undefined;
  if (record.child !== undefined && record.child !== null) {
    const parsedChild = toCalendarLevel(record.child);
    if (!parsedChild) return null;
    child = parsedChild;
  }

  const specials: CalendarSpecialSpec[] = [];
  if (Array.isArray(record.specials)) {
    for (const item of record.specials) {
      if (typeof item !== "object" || item === null) continue;
      const entry = item as Record<string, unknown>;
      const values = toIntegerArray(entry.values);
      const specialChild = toCalendarLevel(entry.child);
      if (values.length === 0 || !specialChild) continue;
      specials.push({ values, child: specialChild });
    }
  }

  const node: CalendarLevelSpec = { label, values };
  if (child) node.child = child;
  if (specials.length > 0) node.specials = specials;
  return node;
}

/** v5 及以前：年 → 月 → 日 的固定结构。 */
function toLegacyMonthNode(raw: unknown): CalendarLevelSpec | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const months = toLegacyValue(record.months);
  if (!months) return null;
  const monthLabel = months.label || (months.kind === "text" ? "月" : "");
  if (!monthLabel) return null;
  const node: CalendarLevelSpec = { label: monthLabel, values: months.values };

  if (record.days !== undefined && record.days !== null) {
    const days = toLegacyValue(record.days);
    if (!days) return null;
    const dayLabel = days.label || (days.kind === "text" ? "日" : "");
    if (!dayLabel) return null;
    node.child = { label: dayLabel, values: days.values };
    const specials: CalendarSpecialSpec[] = [];
    if (Array.isArray(record.specialDays)) {
      for (const item of record.specialDays) {
        if (typeof item !== "object" || item === null) continue;
        const entry = item as Record<string, unknown>;
        const specialDays = toLegacyValue(entry.days);
        const values = toIntegerArray(entry.values);
        if (!specialDays || values.length === 0) continue;
        specials.push({
          values,
          child: {
            label: specialDays.label || dayLabel,
            values: specialDays.values,
          },
        });
      }
    }
    if (specials.length > 0) node.specials = specials;
  }
  return node;
}

function toLegacyCustomCalendar(raw: Record<string, unknown>): CustomCalendarSpec | null {
  const years = toLegacyValue(raw.years);
  if (!years) return null;
  const defaultMonth = toLegacyMonthNode(raw.defaultPattern);
  if (!defaultMonth) return null;

  const root: CalendarLevelSpec = {
    label: years.label || (years.kind === "text" ? "年" : ""),
    values: years.values,
    child: defaultMonth,
  };
  if (!root.label) return null;
  if (Array.isArray(raw.specialYears)) {
    const specials: CalendarSpecialSpec[] = [];
    for (const item of raw.specialYears) {
      if (typeof item !== "object" || item === null) continue;
      const entry = item as Record<string, unknown>;
      const child = toLegacyMonthNode(entry.pattern);
      const values = toIntegerArray(entry.values);
      if (!child || values.length === 0) continue;
      specials.push({ values, child });
    }
    if (specials.length > 0) root.specials = specials;
  }
  return { root };
}

function toCustomCalendar(raw: unknown): CustomCalendarSpec | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (record.root !== undefined) {
    const root = toCalendarLevel(record.root);
    return root ? { root } : null;
  }
  return toLegacyCustomCalendar(record);
}

function effectiveRadixBases(
  units: readonly TimeUnit[],
  stamps: readonly Stamp[],
): number[] {
  return units.map((unit, index) => {
    if (unit.max !== null) return Math.max(1, unit.max);
    let observed = 1;
    for (const stamp of stamps) {
      const value = toFiniteInt(stamp[index]);
      if (value !== null && value > observed) observed = value;
    }
    return observed + 1;
  });
}

function legacyCalendarRange(
  units: readonly TimeUnit[],
  from: number,
  to: number,
): { from: Stamp; to: Stamp } | null {
  if (!isCalendarUnits(units)) return null;
  const lowerFirst: number[] = [];
  const lowerLast: number[] = [];
  for (let index = 1; index < units.length; index += 1) {
    lowerFirst.push(1);
    lowerLast.push(units[index]?.max ?? [12, 31, 24, 60, 60][index - 1] ?? 1);
  }
  return {
    from: [from, ...lowerFirst],
    to: [to, ...lowerLast],
  };
}

function legacyRadixRange(
  units: readonly TimeUnit[],
  stamps: readonly Stamp[],
  from: number,
  to: number,
): { from: Stamp; to: Stamp } {
  const bases = effectiveRadixBases(units, stamps);
  return {
    from: [from, ...units.slice(1).map(() => 1)],
    to: [to, ...bases.slice(1)],
  };
}

interface HiddenSource {
  from: Stamp;
  to: Stamp;
}

interface LegacyHiddenSource {
  from: number;
  to: number;
}

function toTimeConfig(
  raw: unknown,
  units: readonly TimeUnit[],
  stamps: readonly Stamp[],
): ArchiveTimeConfig | null | undefined {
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
  if (record.start !== null && record.start !== undefined && time.start === null) return null;
  if (record.end !== null && record.end !== undefined && time.end === null) return null;

  if (mode === "custom") {
    const custom = toCustomCalendar(record.custom);
    if (!custom) return null;
    time.custom = custom;
  }

  const hiddenStamps: HiddenSource[] = [];
  const hiddenTop: LegacyHiddenSource[] = [];
  if (Array.isArray(record.hidden)) {
    for (const item of record.hidden) {
      if (typeof item !== "object" || item === null) continue;
      const range = item as Record<string, unknown>;
      const fromStamp = toStampArray(range.from);
      const toStamp = toStampArray(range.to);
      if (fromStamp && toStamp) {
        hiddenStamps.push({ from: fromStamp, to: toStamp });
        continue;
      }
      const fromTop = toFiniteInt(range.from);
      const toTop = toFiniteInt(range.to);
      if (fromTop !== null && toTop !== null) {
        hiddenTop.push({ from: fromTop, to: toTop });
      }
    }
  }

  for (const range of hiddenStamps) time.hidden?.push(range);

  for (const range of hiddenTop) {
    const fromTop = Math.min(range.from, range.to);
    const toTop = Math.max(range.from, range.to);
    let converted: { from: Stamp; to: Stamp } | null = null;
    if (mode === "custom" && time.custom) {
      const from = customTopFirstStamp(time.custom, fromTop, time);
      const to = customTopLastStamp(time.custom, toTop, time);
      if (to) converted = { from, to };
    } else if (mode === "calendar") {
      converted = legacyCalendarRange(units, fromTop, toTop);
    } else {
      converted = legacyRadixRange(units, stamps, fromTop, toTop);
    }
    if (converted) time.hidden?.push(converted);
  }

  if (mode === "custom" && time.custom) {
    if (validateCustomCalendar(time.custom, time).length > 0) return null;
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

function toMapBackgroundRevision(raw: unknown): MapBackgroundRevision | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const stamp = toStampArray(record.stamp);
  const image = toImage(record.image);
  if (!stamp || !image) return null;
  return {
    id:
      typeof record.id === "string" && record.id
        ? record.id
        : `bgrev-${Math.random().toString(36).slice(2, 10)}`,
    stamp,
    at: typeof record.at === "number" && Number.isFinite(record.at) ? record.at : 0,
    image,
  };
}

function toSectionMap(raw: unknown, legacyMigrationStamp?: Stamp): SectionMap {
  const record =
    typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const background = toImage(record.background);
  const revisions: MapBackgroundRevision[] = [];
  if (Array.isArray(record.backgroundRevisions)) {
    for (const item of record.backgroundRevisions) {
      const revision = toMapBackgroundRevision(item);
      if (revision) revisions.push(revision);
    }
  }
  revisions.sort((a, b) => compareStamps(a.stamp, b.stamp));

  // v8 及更早的底图是静态的：读档时放到全局最早关键帧，之后按正常关键帧选取。
  // 没有任何关键帧时保留旧字段作为回退，等用户第一次导入底图时再生成关键帧。
  if (revisions.length === 0 && background && legacyMigrationStamp) {
    revisions.push({
      id: `bgrev-legacy-${Math.random().toString(36).slice(2, 10)}`,
      stamp: [...legacyMigrationStamp],
      at: 0,
      image: background,
    });
    return { backgroundRevisions: revisions };
  }

  const map: SectionMap = { background };
  if (revisions.length > 0) map.backgroundRevisions = revisions;
  return map;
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

    const marker = normalizeMarker(record.marker);
    if (marker) {
      spans.push({
        start: record.start,
        end: record.start,
        marker,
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

function toSections(raw: unknown, legacyMigrationStamp?: Stamp): Section[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    if (typeof item !== "object" || item === null) return [];
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || typeof record.name !== "string") return [];

    const note = typeof record.note === "string" ? record.note : "";
    const noteSpans = toSpans(record.noteSpans, note);

    const tags = toStringArray(record.tags);
    if (record.kind === "map" && !tags.includes("地图")) tags.push("地图");
    const section: Section = {
      id: record.id,
      name: record.name,
      tags,
      note,
    };
    if (record.kind === "map") {
      section.kind = "map";
      section.map = toSectionMap(record.map, legacyMigrationStamp);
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

      const title = typeof revision.title === "string" ? revision.title : "";
      const titleSpans = toSpans(revision.titleSpans, title);
      const body = typeof revision.body === "string" ? revision.body : "";
      const spans = toSpans(revision.spans, body);
      const parsed: Revision = {
        id: revision.id,
        stamp: revision.stamp.map((part) =>
          typeof part === "number" && Number.isFinite(part) ? Math.round(part) : 1,
        ),
        at: typeof revision.at === "number" ? revision.at : 0,
        title,
        body,
        removed: revision.removed === true,
      };
      if (titleSpans.length > 0) parsed.titleSpans = titleSpans;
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
  if (
    record.version !== 2 &&
    record.version !== 3 &&
    record.version !== 4 &&
    record.version !== 5 &&
    record.version !== 6 &&
    record.version !== 7 &&
    record.version !== 8 &&
    record.version !== 9
  ) {
    return null;
  }
  if (typeof record.meta !== "object" || record.meta === null) return null;

  const meta = record.meta as Record<string, unknown>;
  if (typeof meta.id !== "string") return null;
  const units = toUnits(meta.units);
  const entries = toEntries(record.entries);
  const storedStamps = entries.flatMap((entry) =>
    entry.revisions.map((revision) => revision.stamp),
  );
  const time = toTimeConfig(meta.time, units, storedStamps);
  if (time === null) return null;

  const earliestStoredStamp = storedStamps.reduce<Stamp | undefined>(
    (earliest, stamp) =>
      !earliest || compareStamps(stamp, earliest) < 0 ? stamp : earliest,
    undefined,
  );
  const sections = toSections(
    record.sections,
    record.version <= 8 ? earliestStoredStamp : undefined,
  );
  const pinnedTags = toStringArray(meta.pinnedTags);
  // 旧存档没有 tagPool：从板块标签和置顶标签补齐，读回来就能继续用「清理闲置标签」
  const tagPool = uniqueStrings([
    ...toStringArray(meta.tagPool),
    ...pinnedTags,
    ...sections.flatMap((section) => section.tags),
  ]);

  return {
    version: 9,
    meta: {
      id: meta.id,
      name: typeof meta.name === "string" ? meta.name : "未命名档案",
      units,
      time,
      pinnedTags,
      tagPool,
      createdAt: typeof meta.createdAt === "number" ? meta.createdAt : Date.now(),
      updatedAt: typeof meta.updatedAt === "number" ? meta.updatedAt : Date.now(),
    },
    sections,
    entries,
  };
}

/** 写盘用：只写需要持久化的字段。 */
export function serializeArchive(doc: ArchiveDoc): string {
  return JSON.stringify(doc);
}
