/**
 * 档案的序列化与校验。
 *
 * 存档格式可能被手改、被旧版本写过、被截断，所以读回来时一律做一遍形状校验：
 * 认不出结构就整份丢弃（返回 null），认得出但字段缺失就给默认值。
 */

import type {
  ArchiveDoc,
  Entry,
  Revision,
  Section,
  TextSpan,
  TimeUnit,
} from "./types.ts";
import { defaultUnits } from "./time.ts";
import { normalizeSpans } from "./marks.ts";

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

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** 读行内格式；格式坏掉时尽量保留合法部分，绝不因为一个片段拒绝整份存档。 */
function toSpans(raw: unknown, text: string): TextSpan[] {
  if (!Array.isArray(raw)) return [];

  const spans: TextSpan[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.start !== "number" || typeof record.end !== "number") continue;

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
    if (typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)) {
      section.updatedAt = record.updatedAt;
    }
    if (noteSpans.length > 0) section.noteSpans = noteSpans;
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
  if (record.version !== 2 && record.version !== 3) return null;
  if (typeof record.meta !== "object" || record.meta === null) return null;

  const meta = record.meta as Record<string, unknown>;
  if (typeof meta.id !== "string") return null;

  const sections = toSections(record.sections);
  const pinnedTags = toStringArray(meta.pinnedTags);
  // 旧存档没有 tagPool：从板块标签和置顶标签补齐，读回来就能继续用「清理闲置标签」
  const tagPool = uniqueStrings([
    ...toStringArray(meta.tagPool),
    ...pinnedTags,
    ...sections.flatMap((section) => section.tags),
  ]);

  return {
    version: 3,
    meta: {
      id: meta.id,
      name: typeof meta.name === "string" ? meta.name : "未命名档案",
      units: toUnits(meta.units),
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
