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
  tags: string[];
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
      tags: entry.tags,
      revisionId: revision.id,
      stamp: revision.stamp,
      firstStamp: first ? first.stamp : revision.stamp,
      hasNewer: at !== null && latest !== undefined && compareStamps(latest.stamp, revision.stamp) > 0,
      revisionCount: entry.revisions.length,
    });
  }

  return doc.sections.map((section) => ({
    section,
    entries: (buckets.get(section.id) ?? []).sort((a, b) => {
      const byFirst = compareStamps(a.firstStamp, b.firstStamp);
      if (byFirst !== 0) return byFirst;
      return (order.get(a.entryId) ?? 0) - (order.get(b.entryId) ?? 0);
    }),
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

/** 档案里出现过的全部标签，按出现次数排序。 */
export function collectTags(doc: ArchiveDoc): { tag: string; count: number }[] {
  const counts = new Map<string, number>();
  const bump = (tag: string) => counts.set(tag, (counts.get(tag) ?? 0) + 1);
  for (const section of doc.sections) section.tags.forEach(bump);
  for (const entry of doc.entries) entry.tags.forEach(bump);
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}
