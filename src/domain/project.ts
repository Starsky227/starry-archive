/**
 * 投影：把「档案 + 时间点」折叠成那一刻的版面。
 *
 * 这就是规划里说的「更新制」：只看 stamp ≤ 当前时间点的版本，
 * 每个条目取其中最新的一个；一条都还没出现的条目不出现在版面上。
 */

import type { ArchiveDoc, Entry, Revision, Section, Stamp } from "./types.ts";
import { compareStamps } from "./time.ts";

export interface ProjectedEntry {
  entryId: string;
  sectionId: string;
  title: string;
  body: string;
  revisionId: string;
  /** 当前生效版本的 stamp。 */
  stamp: Stamp;
  /** 首次出现的时间点，用于版面顺序。 */
  firstStamp: Stamp;
  /** 当前时间点之后还有更新的版本（提示「有更新」）。 */
  hasNewer: boolean;
  revisionCount: number;
}

export interface ProjectedSection {
  section: Section;
  entries: ProjectedEntry[];
}

/** 取 stamp ≤ at 的最新版本；at 为 null 时取全链最新。 */
export function revisionAt(entry: Entry, at: Stamp | null): Revision | null {
  let found: Revision | null = null;
  for (const revision of entry.revisions) {
    if (at !== null && compareStamps(revision.stamp, at) > 0) continue;
    if (found === null || compareStamps(revision.stamp, found.stamp) >= 0) found = revision;
  }
  return found;
}

/** 版面上每个板块显示什么。 */
export function projectSections(doc: ArchiveDoc, at: Stamp | null): ProjectedSection[] {
  const buckets = new Map<string, ProjectedEntry[]>();
  for (const section of doc.sections) buckets.set(section.id, []);

  const order = new Map<string, number>();
  doc.entries.forEach((entry, index) => order.set(entry.id, index));

  for (const entry of doc.entries) {
    const bucket = buckets.get(entry.sectionId);
    if (!bucket) continue;

    const revision = revisionAt(entry, at);
    if (!revision || revision.removed) continue;

    const first = entry.revisions[0];
    const latest = entry.revisions[entry.revisions.length - 1];

    bucket.push({
      entryId: entry.id,
      sectionId: entry.sectionId,
      title: revision.title,
      body: revision.body,
      revisionId: revision.id,
      stamp: revision.stamp,
      firstStamp: first ? first.stamp : revision.stamp,
      hasNewer: at !== null && latest !== undefined && compareStamps(latest.stamp, revision.stamp) > 0,
      revisionCount: entry.revisions.length,
    });
  }

  return doc.sections.map((section) => ({
    section,
    // 版面顺序 = doc.entries 里的顺序；拖动排序就是改这个数组
    entries: (buckets.get(section.id) ?? []).sort(
      (a, b) => (order.get(a.entryId) ?? 0) - (order.get(b.entryId) ?? 0),
    ),
  }));
}

/** 时间轴上所有关键帧（有写入的时间点），升序去重。 */
export function keyframeStamps(doc: ArchiveDoc): Stamp[] {
  const seen = new Map<string, Stamp>();
  for (const entry of doc.entries) {
    for (const revision of entry.revisions) {
      const key = revision.stamp.join("-");
      if (!seen.has(key)) seen.set(key, revision.stamp);
    }
  }
  return [...seen.values()].sort(compareStamps);
}

/** 某个条目的完整版本历史，新的在前。 */
export function entryHistory(entry: Entry): Revision[] {
  return [...entry.revisions].sort((a, b) => compareStamps(b.stamp, a.stamp));
}

/** 当前时间点被隐藏、但档案里仍然存在的条目（供「找回条目」列表）。 */
export interface HiddenEntry {
  entryId: string;
  title: string;
  hiddenStamp: Stamp;
}

/** 最后一个可见版本（stamp ≤ at）。 */
function latestVisibleRevision(entry: Entry, at: Stamp | null): Revision | null {
  let found: Revision | null = null;
  for (const revision of entry.revisions) {
    if (revision.removed) continue;
    if (at !== null && compareStamps(revision.stamp, at) > 0) continue;
    if (found === null || compareStamps(revision.stamp, found.stamp) >= 0) found = revision;
  }
  return found;
}

/**
 * 当前板块里「现在看不到，但整个时间线上存在」的条目。
 * 只列出在当前时间点已经被隐藏版本盖住的条目；还没出现的未来条目不在此列。
 */
export function hiddenEntriesAt(
  doc: ArchiveDoc,
  sectionId: string,
  at: Stamp,
): HiddenEntry[] {
  const order = new Map<string, number>();
  doc.entries.forEach((entry, index) => order.set(entry.id, index));

  const result: HiddenEntry[] = [];
  for (const entry of doc.entries) {
    if (entry.sectionId !== sectionId) continue;

    const revision = revisionAt(entry, at);
    if (!revision?.removed) continue;

    let source = revision.title || revision.body ? revision : latestVisibleRevision(entry, at);
    source ??= entry.revisions.find((item) => !item.removed) ?? revision;

    result.push({
      entryId: entry.id,
      title: (source?.title ?? "").trim() || "（空标题）",
      hiddenStamp: revision.stamp,
    });
  }

  return result.sort(
    (a, b) => (order.get(a.entryId) ?? 0) - (order.get(b.entryId) ?? 0),
  );
}

/** 多选标签是「与」：板块必须同时带有全部标签；空筛选视为全通过。 */
export function sectionMatchesTags(section: Section, tags: readonly string[]): boolean {
  if (tags.length === 0) return true;
  return tags.every((tag) => section.tags.includes(tag));
}

/** 档案里出现过的全部标签（只有板块有标签），按被多少板块使用排序。 */
export function collectTags(doc: ArchiveDoc): { tag: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const section of doc.sections) {
    for (const tag of section.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

/**
 * 档案里已知的全部标签（标签池 ∪ 置顶 ∪ 板块标签），包含闲置标签。
 * 标签选择浮层用它：移出板块的标签仍然留在列表里，方便马上加回来。
 */
export function knownTags(doc: ArchiveDoc): string[] {
  const names = new Set<string>(doc.meta.tagPool);
  for (const tag of doc.meta.pinnedTags) names.add(tag);
  for (const section of doc.sections) {
    for (const tag of section.tags) names.add(tag);
  }
  return [...names];
}

/** 已经被创建、但没有任何板块在用的标签。 */
export function idleTags(doc: ArchiveDoc): string[] {
  const used = new Set<string>();
  for (const section of doc.sections) {
    for (const tag of section.tags) used.add(tag);
  }
  return knownTags(doc).filter((tag) => !used.has(tag));
}
