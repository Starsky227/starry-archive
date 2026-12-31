/** 改档案：全部是纯函数，返回新的 doc，方便以后接撤销/重做。 */

import type {
  ArchiveDoc,
  Entry,
  ImageAsset,
  MapPosition,
  Revision,
  Section,
  SectionAvatar,
  SectionMap,
  Stamp,
  TextSpan,
  TimeUnit,
} from "./types.ts";
import { compareStamps, sameStamp, stampKey } from "./time.ts";
import { newMarkerId, normalizeMarker, normalizeSpans } from "./marks.ts";
import { rewriteMarkerReferences } from "./formula.ts";

/** 新建板块的默认名与默认备注（板块不随时间线变化）。 */
export const NEW_SECTION_NAME = "新板块";
export const NEW_SECTION_NOTE = "板块下不随时间线变化的内容";
export const NEW_MAP_SECTION_NAME = "新地图";

function cloneImages(images: readonly ImageAsset[] | undefined): ImageAsset[] | undefined {
  if (!images || images.length === 0) return undefined;
  return images.map((image) => ({ ...image }));
}

function normalizeMapPosition(pos: MapPosition): MapPosition {
  return {
    x: Math.min(1, Math.max(0, pos.x)),
    y: Math.min(1, Math.max(0, pos.y)),
  };
}

function normalizeMapRotation(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(360, Math.max(0, Math.round(value * 10) / 10));
}

function normalizeMapScale(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(3, Math.max(0.25, Math.round(value * 100) / 100));
}

function normalizeMapLayer(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value));
}

function cloneMap(map: SectionMap | undefined, background?: ImageAsset | null): SectionMap {
  const copy: SectionMap = {
    background:
      background !== undefined
        ? background
          ? { ...background }
          : null
        : map?.background
          ? { ...map.background }
          : null,
  };
  if (map?.backgroundRevisions && map.backgroundRevisions.length > 0) {
    copy.backgroundRevisions = map.backgroundRevisions.map((revision) => ({
      ...revision,
      id: revision.id,
      stamp: [...revision.stamp],
      at: revision.at,
      image: { ...revision.image },
    }));
  }
  return copy;
}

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

/** 更新某个板块的「最后编辑」时间；侧栏按这个时间倒序排列。 */
function withSectionUpdated(
  sections: readonly Section[],
  sectionId: string,
  at: number,
): Section[] {
  return sections.map((section) =>
    section.id === sectionId ? { ...section, updatedAt: at } : section,
  );
}

/** 把标签并进标签池：去重，并保持标签第一次出现的顺序。 */
function mergeTagPool(pool: readonly string[], tags: readonly string[]): string[] {
  if (tags.length === 0) return [...pool];
  const merged = new Set(pool);
  for (const tag of tags) merged.add(tag);
  return [...merged];
}

export function newArchive(name: string, units: TimeUnit[], time?: ArchiveDoc["meta"]["time"]): ArchiveDoc {
  const now = Date.now();
  return {
    version: 9,
    meta: {
      id: newId("arc"),
      name: name.trim() || "未命名档案",
      units,
      time,
      pinnedTags: [],
      tagPool: [],
      createdAt: now,
      updatedAt: now,
    },
    sections: [],
    entries: [],
  };
}

/** 置顶/取消置顶一个标签。 */
export function togglePinnedTag(doc: ArchiveDoc, tag: string): ArchiveDoc {
  const pinnedNow = doc.meta.pinnedTags.includes(tag);
  const pinnedTags = pinnedNow
    ? doc.meta.pinnedTags.filter((item) => item !== tag)
    : [...doc.meta.pinnedTags, tag];
  const tagPool = pinnedNow ? doc.meta.tagPool : mergeTagPool(doc.meta.tagPool, [tag]);
  return touch({ ...doc, meta: { ...doc.meta, pinnedTags, tagPool } });
}

export function renameArchive(doc: ArchiveDoc, name: string): ArchiveDoc {
  return touch({ ...doc, meta: { ...doc.meta, name: name.trim() || doc.meta.name } });
}

/* ---------- 板块 ---------- */

export function addSection(
  doc: ArchiveDoc,
  input: {
    name: string;
    tags: string[];
    note?: string;
    noteSpans?: TextSpan[];
    kind?: "text" | "map";
    map?: SectionMap;
  },
  sectionId: string = newId("sec"),
): ArchiveDoc {
  const isMap = input.kind === "map";
  const note = isMap ? (input.note ?? "") : (input.note ?? NEW_SECTION_NOTE);
  const tags =
    isMap && !input.tags.includes("地图") ? [...input.tags, "地图"] : input.tags;
  const section: Section = {
    id: sectionId,
    name: input.name.trim() || (isMap ? NEW_MAP_SECTION_NAME : NEW_SECTION_NAME),
    tags,
    note,
    updatedAt: Date.now(),
  };
  if (isMap) {
    section.kind = "map";
    section.map = cloneMap(input.map);
  }
  const noteSpans = normalizeSpans(note.length, input.noteSpans);
  if (noteSpans.length > 0) section.noteSpans = noteSpans;
  return touch({
    ...doc,
    meta: { ...doc.meta, tagPool: mergeTagPool(doc.meta.tagPool, section.tags) },
    sections: [...doc.sections, section],
  });
}

export type SectionPatch = Partial<
  Pick<Section, "name" | "tags" | "note" | "noteSpans" | "map">
> & {
  /** `null` 表示恢复默认头像（没有图片）。 */
  avatar?: SectionAvatar | null;
};

export function updateSection(
  doc: ArchiveDoc,
  sectionId: string,
  patch: SectionPatch,
): ArchiveDoc {
  const addedMapTag = patch.map !== undefined ? ["地图"] : [];
  const meta = patch.tags || addedMapTag.length > 0
    ? {
        ...doc.meta,
        tagPool: mergeTagPool(doc.meta.tagPool, [...(patch.tags ?? []), ...addedMapTag]),
      }
    : doc.meta;
  return touch({
    ...doc,
    meta,
    sections: doc.sections.map((section) => {
      if (section.id !== sectionId) return section;

      const { avatar, ...rest } = patch;
      const next: Section = { ...section, ...rest, updatedAt: Date.now() };
      if (avatar === null) delete next.avatar;
      else if (avatar !== undefined) next.avatar = { ...avatar };
      if (patch.map !== undefined) {
        next.map = cloneMap(patch.map);
        next.kind = "map";
        if (!next.tags.includes("地图")) next.tags = [...next.tags, "地图"];
      }
      // 备注文本变了但没带新的格式：旧区间已经失效，必须清掉，不能让它错位。
      if (patch.note !== undefined || patch.noteSpans !== undefined) {
        const spans = normalizeSpans(
          next.note.length,
          patch.noteSpans ?? (patch.note !== undefined ? [] : next.noteSpans),
        );
        if (spans.length > 0) next.noteSpans = spans;
        else delete next.noteSpans;
      }
      return next;
    }),
  });
}

/** 在当前时间点写入（或覆盖）地图底图关键帧。 */
export function saveMapBackground(
  doc: ArchiveDoc,
  sectionId: string,
  stamp: Stamp,
  image: ImageAsset,
): ArchiveDoc {
  const target = doc.sections.find((section) => section.id === sectionId);
  if (!target || target.kind !== "map") return doc;
  const now = Date.now();
  return touch({
    ...doc,
    sections: doc.sections.map((section) => {
      if (section.id !== sectionId) return section;
      const revisions = [...(section.map?.backgroundRevisions ?? [])];
      const existing = revisions.findIndex((revision) => sameStamp(revision.stamp, stamp));
      const next = {
        id: existing >= 0 ? revisions[existing].id : newId("bgrev"),
        stamp: [...stamp],
        at: now,
        image: { ...image },
      };
      if (existing >= 0) revisions[existing] = next;
      else revisions.push(next);
      revisions.sort((a, b) => compareStamps(a.stamp, b.stamp));
      return {
        ...section,
        updatedAt: now,
        map: {
          ...section.map,
          backgroundRevisions: revisions,
        },
      };
    }),
  });
}

/** 删除某一个时间点的底图关键帧；历史静态回退仍由 Section.map.background 兜底。 */
export function deleteMapBackgroundAt(
  doc: ArchiveDoc,
  sectionId: string,
  stamp: Stamp,
): ArchiveDoc {
  const target = doc.sections.find((section) => section.id === sectionId);
  if (!target?.map?.backgroundRevisions?.some((revision) => sameStamp(revision.stamp, stamp))) {
    return doc;
  }
  const now = Date.now();
  return touch({
    ...doc,
    sections: doc.sections.map((section) => {
      if (section.id !== sectionId || !section.map) return section;
      return {
        ...section,
        updatedAt: now,
        map: {
          ...section.map,
          backgroundRevisions: (section.map.backgroundRevisions ?? []).filter(
            (revision) => !sameStamp(revision.stamp, stamp),
          ),
        },
      };
    }),
  });
}

export function removeSection(doc: ArchiveDoc, sectionId: string): ArchiveDoc {
  return touch({
    ...doc,
    sections: doc.sections.filter((section) => section.id !== sectionId),
    entries: doc.entries.filter((entry) => entry.sectionId !== sectionId),
  });
}

function copyMarkerId(): string {
  return newMarkerId();
}

/** 复制板块里的行内标记：标记 ID、公式引用和 scope 都随副本重新指向。 */
function remapSpans(
  spans: readonly TextSpan[] | undefined,
  markerIds: ReadonlyMap<string, string>,
  entryIds: ReadonlyMap<string, string>,
  sectionIds: ReadonlyMap<string, string>,
): TextSpan[] | undefined {
  if (!spans || spans.length === 0) return undefined;
  return spans.map((span) => {
    const marker = span.marker ? normalizeMarker(span.marker) : undefined;
    if (!marker) {
      return {
        ...span,
        ...(span.tagAt ? { tagAt: [...span.tagAt] } : {}),
      };
    }

    if (marker.kind === "data") {
      return {
        ...span,
        ...(span.tagAt ? { tagAt: [...span.tagAt] } : {}),
        marker: {
          ...marker,
          id: markerIds.get(marker.id) ?? marker.id,
        },
      };
    }

    const scope = marker.scope
      ? {
          entries: marker.scope.entries.map((id) => entryIds.get(id) ?? id),
          sections: marker.scope.sections.map((id) => sectionIds.get(id) ?? id),
        }
      : undefined;
    const nextMarker = {
      ...marker,
      id: markerIds.get(marker.id) ?? marker.id,
      formula: rewriteMarkerReferences(marker.formula, markerIds),
    };
    if (scope && (scope.entries.length > 0 || scope.sections.length > 0)) {
      nextMarker.scope = scope;
    } else {
      delete (nextMarker as { scope?: unknown }).scope;
    }
    return {
      ...span,
      ...(span.tagAt ? { tagAt: [...span.tagAt] } : {}),
      marker: nextMarker,
    };
  });
}

/**
 * 复制板块：板块名称/标签/备注和**全部条目的全部版本**一起复制，换一套新 id。
 * 副本插在原板块后面；条目插在原板块最后一条条目之后，保持相对顺序。
 */
export function duplicateSection(
  doc: ArchiveDoc,
  sectionId: string,
): { doc: ArchiveDoc; sectionId: string | null } {
  const sourceIndex = doc.sections.findIndex((section) => section.id === sectionId);
  if (sourceIndex < 0) return { doc, sectionId: null };
  const source = doc.sections[sourceIndex];

  const newSectionId = newId("sec");
  const sourceEntries = doc.entries.filter((entry) => entry.sectionId === sectionId);
  const entryIds = new Map(sourceEntries.map((entry) => [entry.id, newId("ent")]));
  const markerIds = new Map<string, string>();
  const sectionIds = new Map([[sectionId, newSectionId]]);

  const registerMarker = (spans: readonly TextSpan[] | undefined): void => {
    for (const span of spans ?? []) {
      const marker = span.marker;
      if (!marker || markerIds.has(marker.id)) continue;
      markerIds.set(marker.id, copyMarkerId());
    }
  };
  registerMarker(source.noteSpans);
  for (const entry of sourceEntries) {
    for (const revision of entry.revisions) {
      registerMarker(revision.titleSpans);
      registerMarker(revision.spans);
    }
  }
  const copyTags =
    source.kind === "map" && !source.tags.includes("地图")
      ? [...source.tags, "地图"]
      : [...source.tags];
  const copy: Section = {
    id: newSectionId,
    name: `${source.name}（副本）`,
    tags: copyTags,
    note: source.note,
    updatedAt: Date.now(),
  };
  if (source.kind === "map") {
    copy.kind = "map";
    copy.map = cloneMap(source.map);
  }
  if (source.avatar) copy.avatar = { ...source.avatar };
  const noteSpans = remapSpans(source.noteSpans, markerIds, entryIds, sectionIds);
  if (noteSpans) copy.noteSpans = noteSpans;

  const copiedEntries: Entry[] = [];
  for (const entry of sourceEntries) {
    const revisions: Revision[] = entry.revisions.map((revision) => {
      const next: Revision = {
        ...revision,
        id: newId("rev"),
        stamp: [...revision.stamp],
      };
      const titleSpans = remapSpans(revision.titleSpans, markerIds, entryIds, sectionIds);
      if (titleSpans) next.titleSpans = titleSpans;
      else delete next.titleSpans;
      const spans = remapSpans(revision.spans, markerIds, entryIds, sectionIds);
      if (spans) next.spans = spans;
      else delete next.spans;
      const images = cloneImages(revision.images);
      if (images) next.images = images;
      else delete next.images;
      if (revision.mapPos) next.mapPos = { ...revision.mapPos };
      return next;
    });

    copiedEntries.push({
      id: entryIds.get(entry.id) ?? newId("ent"),
      sectionId: newSectionId,
      revisions,
    });
  }

  const sections = [...doc.sections];
  sections.splice(sourceIndex + 1, 0, copy);

  const entries = [...doc.entries];
  let lastEntryIndex = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index].sectionId === sectionId) {
      lastEntryIndex = index;
      break;
    }
  }
  if (copiedEntries.length > 0) {
    if (lastEntryIndex >= 0) entries.splice(lastEntryIndex + 1, 0, ...copiedEntries);
    else entries.push(...copiedEntries);
  }

  return {
    doc: touch({
      ...doc,
      meta: { ...doc.meta, tagPool: mergeTagPool(doc.meta.tagPool, copy.tags) },
      sections,
      entries,
    }),
    sectionId: newSectionId,
  };
}

/**
 * 清理闲置标签：把没有任何板块在用的标签从标签池和置顶里移除。
 * 这是唯一的删除标签入口 —— 从板块上移出标签只会让它闲置，不会直接消失。
 */
export function pruneIdleTags(doc: ArchiveDoc): ArchiveDoc {
  const used = new Set<string>();
  for (const section of doc.sections) {
    for (const tag of section.tags) used.add(tag);
  }

  return touch({
    ...doc,
    meta: {
      ...doc.meta,
      tagPool: doc.meta.tagPool.filter((tag) => used.has(tag)),
      pinnedTags: doc.meta.pinnedTags.filter((tag) => used.has(tag)),
    },
  });
}

/**
 * 手动调整板块内条目的顺序。
 *
 * `orderedIds` 只包含当前时间点看得见的条目；它们在 doc.entries 里的槽位按新顺序重排，
 * 看不见的条目（更晚才出现/已被移除）留在原槽位，避免拖一次就把未来内容全挪走。
 */
export function reorderSectionEntries(
  doc: ArchiveDoc,
  sectionId: string,
  orderedIds: readonly string[],
): ArchiveDoc {
  const sectionEntries = doc.entries.filter((entry) => entry.sectionId === sectionId);
  if (sectionEntries.length < 2) return doc;

  const byId = new Map(sectionEntries.map((entry) => [entry.id, entry]));
  const visibleIds = new Set(orderedIds.filter((id) => byId.has(id)));
  const queue = orderedIds
    .map((id) => byId.get(id))
    .filter((entry): entry is Entry => entry !== undefined);

  let index = 0;
  const nextSectionEntries = sectionEntries.map((entry) => {
    if (!visibleIds.has(entry.id)) return entry;
    const replacement = queue[index];
    index += 1;
    return replacement ?? entry;
  });

  let sectionIndex = 0;
  const entries = doc.entries.map((entry) =>
    entry.sectionId === sectionId ? nextSectionEntries[sectionIndex++] : entry,
  );

  return touch({
    ...doc,
    sections: withSectionUpdated(doc.sections, sectionId, Date.now()),
    entries,
  });
}

/* ---------- 条目 ---------- */

export interface RevisionInput {
  title: string;
  /** 标题行内标记/引用；缺省时，只有标题文字不变才沿用上一版本。 */
  titleSpans?: TextSpan[];
  body: string;
  /** 正文行内格式；缺省视为纯文本。 */
  spans?: TextSpan[];
  /** 条目图片；`undefined` 表示沿用已有版本（Word 匹配导入不能清掉图片）。 */
  images?: ImageAsset[];
  /** 地图上的位置；`undefined` 表示沿用已有版本。 */
  mapPos?: MapPosition;
  /** 地图板块物件指向的板块 id；`undefined` 表示沿用已有版本。 */
  mapTargetSectionId?: string;
  /** 地图板块物件旋转角度；`undefined` 表示沿用已有版本。 */
  mapRotation?: number;
  /** 地图板块物件缩放倍数；`undefined` 表示沿用已有版本。 */
  mapScale?: number;
  /** 地图板块物件图层；`undefined` 表示沿用已有版本。 */
  mapLayer?: number;
  /** 地图板块物件是否显示标题；`undefined` 表示沿用已有版本。 */
  mapShowLabel?: boolean;
}

/** 新建条目，并在指定时间点写入第一个版本。 */
export function addEntry(
  doc: ArchiveDoc,
  sectionId: string,
  stamp: Stamp,
  input: RevisionInput,
  entryId: string = newId("ent"),
): { doc: ArchiveDoc; entryId: string } {
  const revision: Revision = {
    id: newId("rev"),
    stamp: [...stamp],
    at: Date.now(),
    title: input.title,
    body: input.body,
    removed: false,
  };
  const titleSpans = normalizeSpans(input.title.length, input.titleSpans);
  if (titleSpans.length > 0) revision.titleSpans = titleSpans;
  const spans = normalizeSpans(input.body.length, input.spans);
  if (spans.length > 0) revision.spans = spans;
  const images = cloneImages(input.images);
  if (images) revision.images = images;
  if (input.mapPos) revision.mapPos = normalizeMapPosition(input.mapPos);
  if (input.mapTargetSectionId) revision.mapTargetSectionId = input.mapTargetSectionId;
  if (input.mapRotation !== undefined) {
    revision.mapRotation = normalizeMapRotation(input.mapRotation);
  }
  if (input.mapScale !== undefined) revision.mapScale = normalizeMapScale(input.mapScale);
  if (input.mapLayer !== undefined) revision.mapLayer = normalizeMapLayer(input.mapLayer);
  if (input.mapShowLabel !== undefined) revision.mapShowLabel = input.mapShowLabel;

  const entry: Entry = {
    id: entryId,
    sectionId,
    revisions: [revision],
  };
  const now = Date.now();
  return {
    doc: touch({
      ...doc,
      sections: withSectionUpdated(doc.sections, sectionId, now),
      entries: [...doc.entries, entry],
    }),
    entryId: entry.id,
  };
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
  const target = doc.entries.find((entry) => entry.id === entryId);
  const now = Date.now();
  return touch({
    ...doc,
    sections: target
      ? withSectionUpdated(doc.sections, target.sectionId, now)
      : doc.sections,
    entries: doc.entries.map((entry) => {
      if (entry.id !== entryId) return entry;

      const revisions = [...entry.revisions];
      const existing = revisions.findIndex((revision) => sameStamp(revision.stamp, stamp));
      const previous = existing >= 0 ? revisions[existing] : undefined;
      // 新关键帧没显式带图片/位置时，从「这个时间点可见的上一版」继承，
      // 否则 Word 匹配导入或在更晚时间点改文字会把图片弄丢。
      let inherited = previous;
      if (!inherited) {
        for (const revision of revisions) {
          if (compareStamps(revision.stamp, stamp) > 0) continue;
          if (!inherited || compareStamps(revision.stamp, inherited.stamp) >= 0) {
            inherited = revision;
          }
        }
      }
      const next: Revision = {
        id: previous?.id ?? newId("rev"),
        stamp: [...stamp],
        at: now,
        title: input.title,
        body: input.body,
        removed: false,
      };
      const titleSpans = normalizeSpans(
        input.title.length,
        input.titleSpans !== undefined
          ? input.titleSpans
          : inherited?.title === input.title
            ? inherited.titleSpans
            : undefined,
      );
      if (titleSpans.length > 0) next.titleSpans = titleSpans;
      const spans = normalizeSpans(input.body.length, input.spans);
      if (spans.length > 0) next.spans = spans;
      // undefined = 不改图片/位置（Word 匹配导入走这条）；[] = 明确清空。
      const images = cloneImages(input.images !== undefined ? input.images : inherited?.images);
      if (images) next.images = images;
      if (input.mapPos !== undefined) next.mapPos = normalizeMapPosition(input.mapPos);
      else if (inherited?.mapPos) next.mapPos = { ...inherited.mapPos };
      if (input.mapTargetSectionId !== undefined) {
        if (input.mapTargetSectionId) next.mapTargetSectionId = input.mapTargetSectionId;
        else delete next.mapTargetSectionId;
      } else if (inherited?.mapTargetSectionId) {
        next.mapTargetSectionId = inherited.mapTargetSectionId;
      }
      if (input.mapRotation !== undefined) {
        next.mapRotation = normalizeMapRotation(input.mapRotation);
      } else if (inherited?.mapRotation !== undefined) {
        next.mapRotation = inherited.mapRotation;
      }
      if (input.mapScale !== undefined) next.mapScale = normalizeMapScale(input.mapScale);
      else if (inherited?.mapScale !== undefined) next.mapScale = inherited.mapScale;
      if (input.mapLayer !== undefined) next.mapLayer = normalizeMapLayer(input.mapLayer);
      else if (inherited?.mapLayer !== undefined) next.mapLayer = inherited.mapLayer;
      if (input.mapShowLabel !== undefined) next.mapShowLabel = input.mapShowLabel;
      else if (inherited?.mapShowLabel !== undefined) next.mapShowLabel = inherited.mapShowLabel;

      if (existing >= 0) revisions[existing] = next;
      else revisions.push(next);

      revisions.sort((a, b) => compareStamps(a.stamp, b.stamp));

      return { ...entry, revisions };
    }),
  });
}

/**
 * Word 匹配导入的落点：已有条目在同一个 entryId 上写当前时间点的新关键帧，
 * 新条目才 addEntry。**不删除、不隐藏任何已有条目**，所以版本链保持连续。
 */
export interface MatchedImportPlan {
  /** 非 undefined 时替换板块备注。 */
  note?: string;
  updates: { entryId: string; title: string; body: string; spans?: TextSpan[]; images?: ImageAsset[] }[];
  additions: { title: string; body: string; spans?: TextSpan[]; images?: ImageAsset[] }[];
}

export function applyMatchedImport(
  doc: ArchiveDoc,
  sectionId: string,
  stamp: Stamp,
  plan: MatchedImportPlan,
): ArchiveDoc {
  let next = doc;
  if (plan.note !== undefined) next = updateSection(next, sectionId, { note: plan.note });
  for (const update of plan.updates) {
    next = saveRevision(next, update.entryId, stamp, {
      title: update.title,
      body: update.body,
      spans: update.spans,
      images: update.images,
    });
  }
  for (const addition of plan.additions) {
    next = addEntry(next, sectionId, stamp, {
      title: addition.title,
      body: addition.body,
      spans: addition.spans,
      images: addition.images,
    }).doc;
  }
  return next;
}

/** 在某个时间点起隐藏条目（仍保留历史与内容，之后可以「找回」）。 */
export function removeEntryAt(doc: ArchiveDoc, entryId: string, stamp: Stamp): ArchiveDoc {
  const target = doc.entries.find((entry) => entry.id === entryId);
  const now = Date.now();
  return touch({
    ...doc,
    sections: target
      ? withSectionUpdated(doc.sections, target.sectionId, now)
      : doc.sections,
    entries: doc.entries.map((entry) => {
      if (entry.id !== entryId) return entry;

      const revisions = [...entry.revisions];
      const existing = revisions.findIndex((revision) => sameStamp(revision.stamp, stamp));
      const current = existing >= 0 ? revisions[existing] : undefined;

      // 隐藏也要把当时的内容存下来，否则同一个时间点隐藏再找回就只剩空壳。
      let source = current;
      if (!source) {
        for (const revision of revisions) {
          if (
            compareStamps(revision.stamp, stamp) <= 0 &&
            (!source || compareStamps(revision.stamp, source.stamp) >= 0)
          ) {
            source = revision;
          }
        }
      }
      source ??= revisions[0];

      const next: Revision = {
        id: current?.id ?? newId("rev"),
        stamp: [...stamp],
        at: now,
        title: source?.title ?? "",
        body: source?.body ?? "",
        removed: true,
      };
      if (source?.spans && source.spans.length > 0) {
        next.spans = normalizeSpans(next.body.length, source.spans);
      }
      const images = cloneImages(source?.images);
      if (images) next.images = images;
      if (source?.mapPos) next.mapPos = { ...source.mapPos };
      if (source?.mapTargetSectionId) next.mapTargetSectionId = source.mapTargetSectionId;
      if (source?.mapRotation !== undefined) next.mapRotation = source.mapRotation;
      if (source?.mapScale !== undefined) next.mapScale = source.mapScale;
      if (source?.mapLayer !== undefined) next.mapLayer = source.mapLayer;
      if (source?.mapShowLabel !== undefined) next.mapShowLabel = source.mapShowLabel;

      if (existing >= 0) revisions[existing] = next;
      else revisions.push(next);

      revisions.sort((a, b) => compareStamps(a.stamp, b.stamp));
      return { ...entry, revisions };
    }),
  });
}

/** 只删除某一个时间点的关键帧；如果删空了，这个条目也一起移除。 */
/** 批量删掉若干时间点上的全部条目版本；没有剩余版本的条目一并移除。 */
export function deleteRevisionsAtStamps(doc: ArchiveDoc, stamps: readonly Stamp[]): ArchiveDoc {
  if (stamps.length === 0) return doc;
  const keys = new Set(stamps.map(stampKey));
  const touchedSections = new Set<string>();
  const entries: Entry[] = [];
  for (const entry of doc.entries) {
    const revisions = entry.revisions.filter((revision) => !keys.has(stampKey(revision.stamp)));
    if (revisions.length !== entry.revisions.length) touchedSections.add(entry.sectionId);
    if (revisions.length > 0) {
      entries.push(revisions.length === entry.revisions.length ? entry : { ...entry, revisions });
    }
  }
  if (touchedSections.size === 0) return doc;
  const now = Date.now();
  return touch({
    ...doc,
    sections: doc.sections.map((section) =>
      touchedSections.has(section.id) ? { ...section, updatedAt: now } : section,
    ),
    entries,
  });
}

export function deleteRevisionAt(
  doc: ArchiveDoc,
  entryId: string,
  stamp: Stamp,
): ArchiveDoc {
  const entry = doc.entries.find((item) => item.id === entryId);
  if (!entry || !entry.revisions.some((revision) => sameStamp(revision.stamp, stamp))) {
    return doc;
  }

  const entries: Entry[] = [];
  for (const item of doc.entries) {
    if (item.id !== entryId) {
      entries.push(item);
      continue;
    }

    const revisions = item.revisions.filter(
      (revision) => !sameStamp(revision.stamp, stamp),
    );
    if (revisions.length > 0) entries.push({ ...item, revisions });
  }

  return touch({
    ...doc,
    sections: withSectionUpdated(doc.sections, entry.sectionId, Date.now()),
    entries,
  });
}

/**
 * 在当前时间点找回一个被隐藏的条目：优先用隐藏时保留的内容，
 * 老存档里隐藏版本没有内容时退回最近一个可见版本。
 */
export function restoreEntryAt(
  doc: ArchiveDoc,
  entryId: string,
  stamp: Stamp,
): ArchiveDoc {
  const entry = doc.entries.find((item) => item.id === entryId);
  if (!entry) return doc;

  let source: Revision | undefined;
  for (const revision of entry.revisions) {
    if (
      compareStamps(revision.stamp, stamp) <= 0 &&
      (!source || compareStamps(revision.stamp, source.stamp) >= 0)
    ) {
      source = revision;
    }
  }

  source ??= entry.revisions.find((revision) => !revision.removed);
  source ??= entry.revisions[0];
  if (!source) return doc;

  if (source.removed && !source.title && !source.body) {
    source = [...entry.revisions].reverse().find((revision) => !revision.removed) ?? source;
  }

  return saveRevision(doc, entryId, stamp, {
    title: source.title,
    titleSpans: source.titleSpans,
    body: source.body,
    spans: source.spans,
    images: source.images,
    mapPos: source.mapPos,
    mapTargetSectionId: source.mapTargetSectionId,
    mapRotation: source.mapRotation,
    mapScale: source.mapScale,
    mapLayer: source.mapLayer,
    mapShowLabel: source.mapShowLabel,
  });
}

/** 彻底删除条目（不保留历史，用于误建条目）。 */
export function deleteEntryForever(doc: ArchiveDoc, entryId: string): ArchiveDoc {
  const entry = doc.entries.find((item) => item.id === entryId);
  if (!entry) return doc;
  return touch({
    ...doc,
    sections: withSectionUpdated(doc.sections, entry.sectionId, Date.now()),
    entries: doc.entries.filter((item) => item.id !== entryId),
  });
}

export function findEntry(doc: ArchiveDoc, entryId: string): Entry | undefined {
  return doc.entries.find((entry) => entry.id === entryId);
}
