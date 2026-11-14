/** 改档案：全部是纯函数，返回新的 doc，方便以后接撤销/重做。 */

import type { ArchiveDoc, Entry, Revision, Section, SectionKind, Stamp, TimeUnit } from "./types.ts";
import { compareStamps, sameStamp } from "./time.ts";

export function newId(prefix: string): string {
  const raw =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${raw}`;
}

function touch(doc: ArchiveDoc): ArchiveDoc {
  return { ...doc, meta: { ...doc.meta, updatedAt: Date.now() } };
}

export function newArchive(name: string, units: TimeUnit[]): ArchiveDoc {
  const now = Date.now();
  return {
    version: 2,
    meta: {
      id: newId("arc"),
      name: name.trim() || "未命名档案",
      units,
      pinnedTags: [],
      createdAt: now,
      updatedAt: now,
    },
    sections: [],
    entries: [],
  };
}

/** 置顶/取消置顶一个标签。 */
export function togglePinnedTag(doc: ArchiveDoc, tag: string): ArchiveDoc {
  const pinned = doc.meta.pinnedTags.includes(tag)
    ? doc.meta.pinnedTags.filter((item) => item !== tag)
    : [...doc.meta.pinnedTags, tag];
  return touch({ ...doc, meta: { ...doc.meta, pinnedTags: pinned } });
}

export function renameArchive(doc: ArchiveDoc, name: string): ArchiveDoc {
  return touch({ ...doc, meta: { ...doc.meta, name: name.trim() || doc.meta.name } });
}

/* ---------- 板块 ---------- */

export function addSection(
  doc: ArchiveDoc,
  input: { name: string; kind: SectionKind; tags: string[]; note?: string },
): ArchiveDoc {
  const section: Section = {
    id: newId("sec"),
    name: input.name.trim() || "新板块",
    kind: input.kind,
    tags: input.tags,
    note: input.note ?? "",
  };
  return touch({ ...doc, sections: [...doc.sections, section] });
}

export function updateSection(
  doc: ArchiveDoc,
  sectionId: string,
  patch: Partial<Pick<Section, "name" | "tags" | "note">>,
): ArchiveDoc {
  return touch({
    ...doc,
    sections: doc.sections.map((section) =>
      section.id === sectionId ? { ...section, ...patch } : section,
    ),
  });
}

export function removeSection(doc: ArchiveDoc, sectionId: string): ArchiveDoc {
  return touch({
    ...doc,
    sections: doc.sections.filter((section) => section.id !== sectionId),
    entries: doc.entries.filter((entry) => entry.sectionId !== sectionId),
  });
}

export function moveSection(doc: ArchiveDoc, sectionId: string, delta: number): ArchiveDoc {
  const index = doc.sections.findIndex((section) => section.id === sectionId);
  const target = index + delta;
  if (index < 0 || target < 0 || target >= doc.sections.length) return doc;

  const next = [...doc.sections];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved);
  return touch({ ...doc, sections: next });
}

/* ---------- 条目 ---------- */

export interface RevisionInput {
  title: string;
  body: string;
  tags?: string[];
}

/** 新建条目，并在指定时间点写入第一个版本。 */
export function addEntry(
  doc: ArchiveDoc,
  sectionId: string,
  stamp: Stamp,
  input: RevisionInput,
): { doc: ArchiveDoc; entryId: string } {
  const entry: Entry = {
    id: newId("ent"),
    sectionId,
    tags: input.tags ?? [],
    revisions: [
      {
        id: newId("rev"),
        stamp: [...stamp],
        at: Date.now(),
        title: input.title,
        body: input.body,
        removed: false,
      },
    ],
  };
  return { doc: touch({ ...doc, entries: [...doc.entries, entry] }), entryId: entry.id };
}

/**
 * 在某个时间点写入新版本。
 * 同一时间点重复写入则覆盖该点的版本（而不是叠加两个），符合「一个时间点一个状态」。
 */
export function saveRevision(
  doc: ArchiveDoc,
  entryId: string,
  stamp: Stamp,
  input: RevisionInput,
): ArchiveDoc {
  return touch({
    ...doc,
    entries: doc.entries.map((entry) => {
      if (entry.id !== entryId) return entry;

      const revisions = [...entry.revisions];
      const existing = revisions.findIndex((revision) => sameStamp(revision.stamp, stamp));
      const next: Revision = {
        id: existing >= 0 ? revisions[existing].id : newId("rev"),
        stamp: [...stamp],
        at: Date.now(),
        title: input.title,
        body: input.body,
        removed: false,
      };

      if (existing >= 0) revisions[existing] = next;
      else revisions.push(next);

      revisions.sort((a, b) => compareStamps(a.stamp, b.stamp));

      const tags = input.tags ?? entry.tags;
      return { ...entry, tags, revisions };
    }),
  });
}

/** 在某个时间点起移除条目（仍保留历史）。 */
export function removeEntryAt(doc: ArchiveDoc, entryId: string, stamp: Stamp): ArchiveDoc {
  return touch({
    ...doc,
    entries: doc.entries.map((entry) => {
      if (entry.id !== entryId) return entry;

      const revisions = [...entry.revisions];
      const existing = revisions.findIndex((revision) => sameStamp(revision.stamp, stamp));
      const next: Revision = {
        id: existing >= 0 ? revisions[existing].id : newId("rev"),
        stamp: [...stamp],
        at: Date.now(),
        title: "",
        body: "",
        removed: true,
      };

      if (existing >= 0) revisions[existing] = next;
      else revisions.push(next);

      revisions.sort((a, b) => compareStamps(a.stamp, b.stamp));
      return { ...entry, revisions };
    }),
  });
}

/** 彻底删除条目（不保留历史，用于误建条目）。 */
export function deleteEntryForever(doc: ArchiveDoc, entryId: string): ArchiveDoc {
  return touch({ ...doc, entries: doc.entries.filter((entry) => entry.id !== entryId) });
}

export function findEntry(doc: ArchiveDoc, entryId: string): Entry | undefined {
  return doc.entries.find((entry) => entry.id === entryId);
}
