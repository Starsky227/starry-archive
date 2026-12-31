import test from "node:test";
import assert from "node:assert/strict";

import {
  addEntry,
  addSection,
  newArchive,
  saveMapBackground,
} from "./mutations.ts";
import { captureSectionTemplate, instantiateTemplate } from "../templates.ts";
import { mapBackgroundAt, projectSections, sectionKeyframeStamps } from "./project.ts";
import { defaultUnits } from "./time.ts";
import type { ArchiveDoc, Stamp } from "./types.ts";

const T1: Stamp = [2025, 3, 1];
const T2: Stamp = [2025, 4, 1];

test("模板记录文字板块在时间点的内容，实例化时重写内部标记和自引用链接", () => {
  let doc = newArchive("模板测试", defaultUnits());
  doc = addSection(doc, { name: "甲", tags: ["人物"], note: "备注" });
  const sourceId = doc.sections[0].id;
  doc = addSection(doc, { name: "外部", tags: [] });
  const externalId = doc.sections[1].id;
  const built = addEntry(doc, sourceId, T1, {
    title: "标题",
    titleSpans: [{ start: 1, end: 1, marker: { id: "m1", kind: "data", name: "数量", value: "10" } }],
    body: "甲乙",
    spans: [
      { start: 0, end: 1, sectionId: sourceId },
      { start: 1, end: 2, sectionId: externalId },
      {
        start: 2,
        end: 2,
        marker: { id: "m2", kind: "calc", name: "翻倍", formula: "@m1 * 2" },
      },
    ],
  });
  doc = built.doc;

  const template = captureSectionTemplate(doc, sourceId, T1);
  assert.ok(template);
  assert.equal(template?.entries.length, 1);
  assert.equal(template?.background, null);
  const result = instantiateTemplate(template!, doc, T2);
  const created = result.doc.sections.find((section) => section.id === result.sectionId);
  assert.ok(created);
  assert.notEqual(created.id, sourceId);
  assert.deepEqual(created.tags, ["人物"]);
  assert.equal(created.note, "备注");

  const projected = projectSections(result.doc, T2).find(
    (item) => item.section.id === result.sectionId,
  );
  assert.equal(projected?.entries.length, 1);
  const entry = projected!.entries[0];
  const markerIds = [...entry.titleSpans, ...entry.spans]
    .flatMap((span) => (span.marker ? [span.marker.id] : []));
  assert.equal(markerIds.length, 2);
  assert.ok(markerIds.every((id) => !["m1", "m2"].includes(id)));
  const formula = entry.spans.find((span) => span.marker?.kind === "calc")?.marker;
  assert.equal(formula?.kind === "calc" ? formula.formula : "", `@${markerIds[0]} * 2`);
  assert.equal(entry.spans.find((span) => span.start === 0)?.sectionId, result.sectionId);
  assert.equal(entry.spans.find((span) => span.start === 1)?.sectionId, externalId);
});

test("地图模板记录当前底图和地图物件，实例化写入当前时间点", () => {
  let doc = newArchive("地图模板", defaultUnits());
  doc = addSection(doc, { name: "地图", tags: [], kind: "map", map: { background: null } });
  const mapId = doc.sections[0].id;
  const background = {
    id: "bg-template",
    data: "data:image/png;base64,AA==",
    width: 64,
    height: 48,
    name: "底图",
  };
  doc = saveMapBackground(doc, mapId, T1, background);
  doc = addEntry(doc, mapId, T1, {
    title: "据点",
    body: "",
    images: [background],
    mapPos: { x: 0.2, y: 0.8 },
  }).doc;

  const template = captureSectionTemplate(doc, mapId, T1);
  assert.ok(template);
  assert.equal(template?.kind, "map");
  assert.equal(template?.background?.id, "bg-template");
  const result = instantiateTemplate(template!, doc, T2);
  const created = result.doc.sections.find((section) => section.id === result.sectionId);
  assert.equal(created?.kind, "map");
  assert.equal(mapBackgroundAt(created!, T2)?.id, "bg-template");
  const projected = projectSections(result.doc, T2).find(
    (item) => item.section.id === result.sectionId,
  );
  assert.equal(projected?.entries.length, 1);
  assert.deepEqual(projected?.entries[0].mapPos, { x: 0.2, y: 0.8 });
});

test("sectionKeyframeStamps 只包含指定板块的条目和底图关键帧", () => {
  let doc: ArchiveDoc = newArchive("范围关键帧", defaultUnits());
  doc = addSection(doc, { name: "甲", tags: [] });
  doc = addSection(doc, { name: "乙", tags: [], kind: "map", map: { background: null } });
  const a = doc.sections[0].id;
  const b = doc.sections[1].id;
  doc = addEntry(doc, a, T1, { title: "甲", body: "" }).doc;
  doc = addEntry(doc, b, T2, { title: "乙", body: "" }).doc;
  doc = saveMapBackground(doc, b, T1, {
    id: "bg",
    data: "data:image/png;base64,AA==",
    width: 10,
    height: 10,
    name: "底图",
  });
  const stamps = (sectionId: string) => {
    return sectionKeyframeStamps(doc, sectionId).map((stamp) => stamp.join("-"));
  };
  assert.deepEqual(stamps(a), ["2025-3-1"]);
  assert.deepEqual(stamps(b), ["2025-3-1", "2025-4-1"]);
});
