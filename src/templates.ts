/**
 * 板块模板：把某个板块在某个时间点的内容存成一个“不带时间线的板块”快照。
 * 模板保存在当前程序实例的 localStorage 中，不随 .stararchive 文件移动。
 */

import type {
  ArchiveDoc,
  ImageAsset,
  MapPosition,
  SectionAvatar,
  SectionKind,
  Stamp,
  TextSpan,
} from "./domain/types.ts";
import {
  addEntry,
  addSection,
  newId,
  saveMapBackground,
  updateSection,
} from "./domain/mutations.ts";
import { newMarkerId, normalizeMarker, normalizeSpans } from "./domain/marks.ts";
import { rewriteMarkerReferences } from "./domain/formula.ts";
import { mapBackgroundAt, projectSections } from "./domain/project.ts";

const TEMPLATE_STORAGE_KEY = "starry-archive.section-templates.v1";

export interface SectionTemplateEntry {
  sourceEntryId: string;
  title: string;
  titleSpans: TextSpan[];
  body: string;
  spans: TextSpan[];
  images: ImageAsset[];
  mapPos?: MapPosition;
  mapTargetSectionId?: string;
  mapRotation?: number;
  mapScale?: number;
  mapLayer?: number;
  mapShowLabel?: boolean;
}

export interface SectionTemplate {
  id: string;
  /** 捕获时的原板块 id；只用于把模板内部的引用/链接重新指向新板块。 */
  sourceSectionId: string;
  name: string;
  tags: string[];
  note: string;
  noteSpans: TextSpan[];
  kind?: SectionKind;
  avatar?: SectionAvatar;
  /** 地图板块在捕获时间点的底图；普通板块为 null。 */
  background: ImageAsset | null;
  entries: SectionTemplateEntry[];
  createdAt: number;
  updatedAt: number;
}

export function loadTemplates(): SectionTemplate[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(TEMPLATE_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SectionTemplate =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as SectionTemplate).id === "string" &&
        typeof (item as SectionTemplate).name === "string" &&
        Array.isArray((item as SectionTemplate).entries),
    );
  } catch (err) {
    console.warn("读取板块模板失败", err);
    return [];
  }
}

export function saveTemplates(templates: readonly SectionTemplate[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(TEMPLATE_STORAGE_KEY, JSON.stringify(templates));
  } catch (err) {
    console.warn("保存板块模板失败", err);
    throw err;
  }
}

function cloneSpans(spans: readonly TextSpan[] | undefined, textLength: number): TextSpan[] {
  return normalizeSpans(textLength, JSON.parse(JSON.stringify(spans ?? [])) as TextSpan[]);
}

function cloneImages(images: readonly ImageAsset[] | undefined): ImageAsset[] {
  return (images ?? []).map((image) => ({ ...image }));
}

export function captureSectionTemplate(
  doc: ArchiveDoc,
  sectionId: string,
  at: Stamp,
): SectionTemplate | null {
  const section = doc.sections.find((item) => item.id === sectionId);
  if (!section) return null;
  const projected = projectSections(doc, at).find((item) => item.section.id === sectionId);
  const now = Date.now();
  return {
    id: newId("tpl"),
    sourceSectionId: section.id,
    name: section.name,
    tags: [...section.tags],
    note: section.note,
    noteSpans: cloneSpans(section.noteSpans, section.note.length),
    ...(section.kind ? { kind: section.kind } : {}),
    ...(section.avatar ? { avatar: { ...section.avatar } } : {}),
    background:
      section.kind === "map"
        ? mapBackgroundAt(section, at)
          ? { ...mapBackgroundAt(section, at)! }
          : null
        : null,
    entries: (projected?.entries ?? []).map((entry) => ({
      sourceEntryId: entry.entryId,
      title: entry.title,
      titleSpans: cloneSpans(entry.titleSpans, entry.title.length),
      body: entry.body,
      spans: cloneSpans(entry.spans, entry.body.length),
      images: cloneImages(entry.images),
      ...(entry.mapPos ? { mapPos: { ...entry.mapPos } } : {}),
      ...(entry.mapTargetSectionId ? { mapTargetSectionId: entry.mapTargetSectionId } : {}),
      mapRotation: entry.mapRotation,
      mapScale: entry.mapScale,
      mapLayer: entry.mapLayer,
      mapShowLabel: entry.mapShowLabel,
    })),
    createdAt: now,
    updatedAt: now,
  };
}

function remapTemplateSpans(
  spans: readonly TextSpan[] | undefined,
  markerIds: ReadonlyMap<string, string>,
  entryIds: ReadonlyMap<string, string>,
  template: SectionTemplate,
  newSectionId: string,
): TextSpan[] | undefined {
  if (!spans || spans.length === 0) return undefined;
  return spans.map((span) => {
    const marker = span.marker ? normalizeMarker(span.marker) : undefined;
    const next: TextSpan = {
      ...span,
      ...(span.tagAt ? { tagAt: [...span.tagAt] } : {}),
      ...(span.sectionId === template.sourceSectionId ? { sectionId: newSectionId } : {}),
    };
    if (!marker) return next;
    const nextMarker = {
      ...marker,
      id: markerIds.get(marker.id) ?? marker.id,
    };
    if (nextMarker.kind === "calc") {
      nextMarker.formula = rewriteMarkerReferences(nextMarker.formula, markerIds);
      if (nextMarker.scope) {
        nextMarker.scope = {
          entries: nextMarker.scope.entries.map((id) => entryIds.get(id) ?? id),
          sections: nextMarker.scope.sections.map((id) =>
            id === template.sourceSectionId ? newSectionId : id,
          ),
        };
      }
    }
    next.marker = nextMarker;
    return next;
  });
}

export function instantiateTemplate(
  template: SectionTemplate,
  doc: ArchiveDoc,
  at: Stamp,
): { doc: ArchiveDoc; sectionId: string } {
  const newSectionId = newId("sec");
  const entryIds = new Map(
    template.entries.map((entry) => [entry.sourceEntryId, newId("ent")] as const),
  );

  const markerIds = new Map<string, string>();
  for (const entry of template.entries) {
    for (const span of [...entry.titleSpans, ...entry.spans]) {
      if (!span.marker || markerIds.has(span.marker.id)) continue;
      markerIds.set(span.marker.id, newMarkerId());
    }
  }

  const isMap = template.kind === "map";
  let next = addSection(doc, {
    name: template.name,
    tags: [...template.tags],
    note: template.note,
    noteSpans: remapTemplateSpans(
      template.noteSpans,
      markerIds,
      entryIds,
      template,
      newSectionId,
    ),
    ...(isMap ? { kind: "map" as const, map: { background: null } } : {}),
  }, newSectionId);
  const finalSectionId = newSectionId;

  if (template.avatar) {
    next = updateSection(next, finalSectionId, { avatar: { ...template.avatar } });
  }

  for (const entry of template.entries) {
    const titleSpans = normalizeSpans(
      entry.title.length,
      remapTemplateSpans(entry.titleSpans, markerIds, entryIds, template, finalSectionId) ?? [],
    );
    const spans = normalizeSpans(
      entry.body.length,
      remapTemplateSpans(entry.spans, markerIds, entryIds, template, finalSectionId) ?? [],
    );
    const entryId = entryIds.get(entry.sourceEntryId) ?? newId("ent");
    next = addEntry(
      next,
      finalSectionId,
      at,
      {
        title: entry.title,
        titleSpans,
        body: entry.body,
        spans,
        images: cloneImages(entry.images),
        ...(entry.mapPos ? { mapPos: { ...entry.mapPos } } : {}),
        ...(entry.mapTargetSectionId
          ? {
              mapTargetSectionId:
                entry.mapTargetSectionId === template.sourceSectionId
                  ? finalSectionId
                  : entry.mapTargetSectionId,
            }
          : {}),
        ...(entry.mapRotation !== undefined ? { mapRotation: entry.mapRotation } : {}),
        ...(entry.mapScale !== undefined ? { mapScale: entry.mapScale } : {}),
        ...(entry.mapLayer !== undefined ? { mapLayer: entry.mapLayer } : {}),
        ...(entry.mapShowLabel !== undefined ? { mapShowLabel: entry.mapShowLabel } : {}),
      },
      entryId,
    ).doc;
  }

  if (isMap && template.background) {
    next = saveMapBackground(next, finalSectionId, at, { ...template.background });
  }

  return { doc: next, sectionId: finalSectionId };
}

export function templateEntryPreview(entry: SectionTemplateEntry): string {
  const text = entry.body.trim();
  if (!text) return "（正文为空）";
  return text.length > 72 ? `${text.slice(0, 72)}…` : text;
}
