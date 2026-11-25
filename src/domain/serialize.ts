/**
 * 档案的序列化与校验。
 *
 * 存档格式可能被手改、被旧版本写过、被截断，所以读回来时一律做一遍形状校验：
 * 认不出结构就整份丢弃（返回 null），认得出但字段缺失就给默认值。
 */

import type { ArchiveDoc, Entry, Section, TimeUnit } from "./types.ts";
import { defaultUnits } from "./time.ts";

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

function toSections(raw: unknown): Section[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    if (typeof item !== "object" || item === null) return [];
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || typeof record.name !== "string") return [];

    return [
      {
        id: record.id,
        name: record.name,
        tags: toStringArray(record.tags),
        note: typeof record.note === "string" ? record.note : "",
      },
    ];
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

      return [
        {
          id: revision.id,
          stamp: revision.stamp.map((part) =>
            typeof part === "number" && Number.isFinite(part) ? Math.round(part) : 1,
          ),
          at: typeof revision.at === "number" ? revision.at : 0,
          title: typeof revision.title === "string" ? revision.title : "",
          body: typeof revision.body === "string" ? revision.body : "",
          removed: revision.removed === true,
        },
      ];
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
  if (record.version !== 2) return null;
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
    version: 2,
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
