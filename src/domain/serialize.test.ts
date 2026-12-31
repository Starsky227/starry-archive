import test from "node:test";
import assert from "node:assert/strict";

import { parseArchive, serializeArchive } from "./serialize.ts";
import { addEntry, addSection, deleteMapBackgroundAt, newArchive, removeEntryAt, restoreEntryAt, saveMapBackground, saveRevision, updateSection } from "./mutations.ts";
import { keyframeStamps, mapBackgroundAt, projectSections } from "./project.ts";
import { defaultUnits } from "./time.ts";

const NOV1 = [2010, 11, 1];
const NOV3 = [2010, 11, 3];

function buildDoc() {
  let doc = newArchive("群星纪年", defaultUnits());
  doc = addSection(doc, { name: "头条", tags: ["主线", "人物"] });
  doc = addSection(doc, { name: "人物", tags: ["设定"] });

  const head = doc.sections[0].id;
  const built1 = addEntry(doc, head, NOV1, { title: "启程", body: "第一段内容，含中文与 emoji ✦" });
  doc = built1.doc;
  const built2 = addEntry(doc, head, NOV1, { title: "旁支", body: "第二条" });
  doc = built2.doc;

  return { doc, head, entry1: built1.entryId, entry2: built2.entryId };
}

test("序列化后读回来，投影结果完全一致", () => {
  const { doc, entry1 } = buildDoc();
  const updated = saveRevision(doc, entry1, NOV3, { title: "启程（修订）", body: "改过了" });

  const restored = parseArchive(serializeArchive(updated));
  assert.ok(restored, "应该能读回来");

  assert.equal(restored.meta.name, "群星纪年");
  assert.equal(restored.sections.length, 2);
  assert.equal(restored.entries.length, 2);

  for (const at of [NOV1, [2010, 11, 2], NOV3]) {
    const before = projectSections(updated, at);
    const after = projectSections(restored, at);
    assert.deepEqual(summarize(after), summarize(before), `时间点 ${at.join("-")} 投影不一致`);
  }
});

test("旧地图板块缺少 地图 标签时读档自动补齐", () => {
  const legacy = {
    version: 6,
    meta: {
      id: "arc-map-tag",
      name: "旧地图",
      units: defaultUnits(),
      createdAt: 1,
      updatedAt: 2,
    },
    sections: [
      {
        id: "sec-map",
        name: "旧地图",
        tags: ["地理"],
        note: "",
        kind: "map",
        map: { background: null },
      },
    ],
    entries: [],
  };
  const doc = parseArchive(JSON.stringify(legacy));
  assert.ok(doc);
  assert.deepEqual(doc.sections[0].tags, ["地理", "地图"]);
  assert.ok(doc.meta.tagPool.includes("地图"));
});

test("没有 folders 字段的旧 v3 存档可以正常读回", () => {
  const legacy = {
    version: 3,
    meta: {
      id: "arc-old-folders",
      name: "蛮荒纪年",
      units: [
        { label: "年", max: null },
        { label: "季", max: 4 },
      ],
      pinnedTags: ["城市"],
      tagPool: ["城市"],
      createdAt: 1,
      updatedAt: 2,
    },
    sections: [
      { id: "sec-1", name: "朝歌", tags: ["城市"], note: "旧备注" },
      { id: "sec-2", name: "红日堡", tags: ["城市"], note: "" },
    ],
    entries: [
      {
        id: "ent-1",
        sectionId: "sec-1",
        revisions: [
          {
            id: "rev-1",
            stamp: [1, 1],
            at: 3,
            title: "旧条目",
            body: "旧正文",
            removed: false,
          },
        ],
      },
    ],
  };

  const doc = parseArchive(JSON.stringify(legacy));
  assert.ok(doc);
  assert.equal(doc.version, 9);
  assert.equal(doc.sections.length, 2);
  assert.deepEqual(doc.sections[0].tags, ["城市"]);
  assert.equal(doc.sections[0].note, "旧备注");
  assert.equal(doc.entries.length, 1);
  assert.equal(doc.entries[0].revisions[0].title, "旧条目");
  assert.equal("folders" in doc, false);
});

test("旧存档没有 tagPool 时从板块标签和置顶标签补齐", () => {
  const legacy = {
    version: 2,
    meta: { id: "arc-pool", pinnedTags: ["置顶"] },
    sections: [{ id: "sec-1", name: "头条", tags: ["主线", "人物"] }],
    entries: [],
  };

  const doc = parseArchive(JSON.stringify(legacy));
  assert.ok(doc);
  assert.deepEqual(doc.meta.tagPool.sort(), ["人物", "主线", "置顶"].sort());
});

test("闲置标签能原样存回，不会被读档丢掉", () => {
  const raw = {
    version: 2,
    meta: { id: "arc-idle", tagPool: ["主线", "闲置"] },
    sections: [{ id: "sec-1", name: "头条", tags: ["主线"] }],
    entries: [],
  };

  const doc = parseArchive(JSON.stringify(raw));
  assert.ok(doc);

  const restored = parseArchive(serializeArchive(doc));
  assert.ok(restored);
  assert.deepEqual(restored.meta.tagPool, ["主线", "闲置"]);
});

test("损坏或来路不明的存档一律拒绝", () => {
  assert.equal(parseArchive("这不是 JSON"), null);
  assert.equal(parseArchive("null"), null);
  assert.equal(parseArchive("[]"), null);
  assert.equal(parseArchive(JSON.stringify({ version: 1, meta: { id: "x" } })), null);
  assert.equal(parseArchive(JSON.stringify({ version: 2 })), null);
  assert.equal(parseArchive(JSON.stringify({ version: 2, meta: {} })), null);
});

test("行内格式随正文一起存取，投影里也能拿到", () => {
  let doc = newArchive("格式档案", defaultUnits());
  doc = addSection(doc, { name: "头条", tags: [], note: "板块备注" });
  const sectionId = doc.sections[0].id;
  const built = addEntry(doc, sectionId, NOV1, {
    title: "带格式",
    body: "粗体正文",
    spans: [{ start: 0, end: 2, bold: true }],
  });
  doc = built.doc;

  const restored = parseArchive(serializeArchive(doc));
  assert.ok(restored);
  const projected = projectSections(restored, NOV1);
  assert.deepEqual(projected[0].entries[0].spans, [
    { start: 0, end: 2, bold: true },
  ]);
});

test("行内引用目标随正文一起存取", () => {
  let doc = newArchive("引用档案", defaultUnits());
  doc = addSection(doc, { name: "目标", tags: [] });
  const targetId = doc.sections[0].id;
  doc = addSection(doc, { name: "来源", tags: [] });
  const sourceId = doc.sections[1].id;
  const built = addEntry(doc, sourceId, NOV1, {
    title: "引用",
    body: "看目标板块",
    spans: [{ start: 0, end: 3, sectionId: targetId }],
  });
  doc = built.doc;

  const restored = parseArchive(serializeArchive(doc));
  assert.ok(restored);
  const projected = projectSections(restored, NOV1);
  const sourceProjected = projected.find((item) => item.section.id === sourceId);
  assert.ok(sourceProjected);
  assert.deepEqual(sourceProjected.entries[0].spans, [
    { start: 0, end: 3, sectionId: targetId },
  ]);
});

test("行内数据/计算标记随存档往返，scope 不丢", () => {
  let doc = newArchive("标记档案", defaultUnits());
  doc = addSection(doc, { name: "甲", tags: [] });
  const sectionId = doc.sections[0].id;
  const dataMarker = { id: "m1", kind: "data" as const, name: "粮食", value: "300" };
  const calcMarker = {
    id: "m2",
    kind: "calc" as const,
    name: "",
    formula: 'SUM("粮食")',
    scope: { entries: ["ent-a"], sections: [sectionId] },
  };
  const titleMarker = { id: "m3", kind: "data" as const, name: "木材", value: "5" };
  const built = addEntry(doc, sectionId, NOV1, {
    title: "标记",
    titleSpans: [{ start: 0, end: 0, marker: titleMarker }],
    body: "ab",
    spans: [
      { start: 0, end: 0, marker: dataMarker },
      { start: 1, end: 1, marker: calcMarker },
    ],
  });
  doc = built.doc;

  const restored = parseArchive(serializeArchive(doc));
  assert.ok(restored);
  const revision = restored.entries[0].revisions[0];
  const spans = revision.spans ?? [];
  assert.deepEqual(spans.map((span) => span.marker), [dataMarker, calcMarker]);
  assert.deepEqual(revision.titleSpans?.map((span) => span.marker), [titleMarker]);
  assert.equal(restored.version, 9);
});

test("零长度标签和 tagAt 随正文一起存取", () => {
  let doc = newArchive("标签档案", defaultUnits());
  doc = addSection(doc, { name: "头条", tags: [] });
  const sectionId = doc.sections[0].id;
  const built = addEntry(doc, sectionId, NOV1, {
    title: "标签",
    body: "前后",
    spans: [{ start: 1, end: 1, tag: "temporary", tagAt: NOV1 }],
  });
  doc = built.doc;

  const restored = parseArchive(serializeArchive(doc));
  assert.ok(restored);
  const projected = projectSections(restored, NOV1);
  assert.deepEqual(projected[0].entries[0].spans, [
    { start: 1, end: 1, tag: "temporary", tagAt: NOV1 },
  ]);
});

test("直接待更新标签也能存取", () => {
  let doc = newArchive("标签档案", defaultUnits());
  doc = addSection(doc, { name: "头条", tags: [] });
  const sectionId = doc.sections[0].id;
  const built = addEntry(doc, sectionId, NOV1, {
    title: "标签",
    body: "前后",
    spans: [{ start: 1, end: 1, tag: "pending", tagAt: NOV1 }],
  });
  doc = built.doc;

  const restored = parseArchive(serializeArchive(doc));
  assert.ok(restored);
  const projected = projectSections(restored, NOV1);
  assert.deepEqual(projected[0].entries[0].spans, [
    { start: 1, end: 1, tag: "pending", tagAt: NOV1 },
  ]);
});

test("行内图片位置随正文和图片资产一起存取", () => {
  let doc = newArchive("图片档案", defaultUnits());
  doc = addSection(doc, { name: "截图", tags: [] });
  const sectionId = doc.sections[0].id;
  const built = addEntry(doc, sectionId, NOV1, {
    title: "图文",
    body: "前后",
    spans: [{ start: 1, end: 1, imageId: "inline-img" }],
    images: [sampleImage("inline-img")],
  });
  doc = built.doc;

  const restored = parseArchive(serializeArchive(doc));
  assert.ok(restored);
  const projected = projectSections(restored, NOV1);
  assert.deepEqual(projected[0].entries[0].spans, [
    { start: 1, end: 1, imageId: "inline-img" },
  ]);
  assert.equal(projected[0].entries[0].images[0]?.id, "inline-img");
});

test("v7 存档仍能读并升级成 v8", () => {
  const legacy = {
    version: 7,
    meta: { id: "arc-v7", units: defaultUnits() },
    sections: [],
    entries: [],
  };
  const doc = parseArchive(JSON.stringify(legacy));
  assert.ok(doc);
  assert.equal(doc.version, 9);
});

test("旧 v2 存档读成 v8，格式区间为空", () => {
  const legacy = {
    version: 2,
    meta: { id: "arc-v2" },
    sections: [{ id: "sec-1", name: "头条", note: "旧备注" }],
    entries: [
      {
        id: "ent-1",
        sectionId: "sec-1",
        revisions: [{ id: "rev-1", stamp: NOV1, title: "旧", body: "旧正文" }],
      },
    ],
  };

  const doc = parseArchive(JSON.stringify(legacy));
  assert.ok(doc);
  assert.equal(doc.version, 9);
  assert.equal(doc.sections[0].noteSpans, undefined);
  assert.equal(doc.entries[0].revisions[0].spans, undefined);
});

test("字段缺失时给默认值而不是整份崩掉", () => {
  const minimal = {
    version: 2,
    meta: { id: "arc-1" },
    sections: [{ id: "sec-1", name: "头条" }],
    entries: [
      {
        id: "ent-1",
        sectionId: "sec-1",
        revisions: [{ id: "rev-1", stamp: [2010, 11, 1] }],
      },
    ],
  };

  const doc = parseArchive(JSON.stringify(minimal));
  assert.ok(doc);
  assert.equal(doc.meta.name, "未命名档案");
  assert.deepEqual(doc.meta.units, defaultUnits());
  assert.equal(doc.sections[0].name, "头条");
  assert.equal(doc.sections[0].note, "");
  assert.deepEqual(doc.sections[0].tags, []);
  assert.equal(doc.entries[0].revisions[0].title, "");
  assert.equal(doc.entries[0].revisions[0].removed, false);

  const projected = projectSections(doc, NOV1);
  assert.equal(projected[0].entries.length, 1);
});

test("条目缺版本或板块 id 对不上时被安全丢弃", () => {
  const broken = {
    version: 2,
    meta: { id: "arc-2" },
    sections: [{ id: "sec-1", name: "头条" }],
    entries: [
      { id: "ent-1", sectionId: "sec-1", revisions: [] },
      { id: "ent-2", sectionId: "sec-404", revisions: [{ id: "r", stamp: [1, 1, 1] }] },
    ],
  };

  const doc = parseArchive(JSON.stringify(broken));
  assert.ok(doc);
  assert.equal(doc.entries.length, 1, "空版本链被丢掉");
  assert.equal(projectSections(doc, [2010, 1, 1])[0].entries.length, 0, "指向不存在板块的条目不显示");
});

function summarize(projected: ReturnType<typeof projectSections>) {
  return projected.map((item) => ({
    section: item.section.name,
    tags: item.section.tags,
    entries: item.entries.map((entry) => ({
      title: entry.title,
      body: entry.body,
      stamp: entry.stamp,
      count: entry.revisionCount,
    })),
  }));
}

function sampleImage(id: string): {
  id: string;
  data: string;
  width: number;
  height: number;
  name: string;
} {
  return {
    id,
    data: "data:image/webp;base64,AAAA",
    width: 640,
    height: 480,
    name: `${id}.webp`,
  };
}

test("地图底图、图片条目和位置随存档往返", () => {
  let doc = newArchive("地图档案", defaultUnits());
  doc = addSection(doc, {
    name: "大陆地图",
    tags: ["地理"],
    kind: "map",
    map: { background: sampleImage("bg") },
  });
  const sectionId = doc.sections[0].id;
  const built = addEntry(doc, sectionId, NOV1, {
    title: "营地",
    body: "",
    images: [sampleImage("marker")],
    mapPos: { x: 0.25, y: 0.75 },
  });

  const restored = parseArchive(serializeArchive(built.doc));
  assert.ok(restored);
  assert.equal(restored.version, 9);
  assert.equal(restored.sections[0].kind, "map");
  assert.equal(restored.sections[0].map?.background?.id, "bg");
  const revision = restored.entries[0].revisions[0];
  assert.equal(revision.images?.[0].id, "marker");
  assert.deepEqual(revision.mapPos, { x: 0.25, y: 0.75 });

  const projected = projectSections(restored, NOV1)[0].entries[0];
  assert.equal(projected.images[0].id, "marker");
  assert.deepEqual(projected.mapPos, { x: 0.25, y: 0.75 });
});

test("地图板块物件保存目标板块、旋转和缩放", () => {
  let doc = newArchive("地图档案", defaultUnits());
  doc = addSection(doc, { name: "目标板块", tags: [] });
  const targetId = doc.sections[0].id;
  doc = addSection(doc, {
    name: "地图",
    tags: [],
    kind: "map",
    map: { background: sampleImage("bg") },
  });
  const mapId = doc.sections[doc.sections.length - 1].id;
  const built = addEntry(doc, mapId, NOV1, {
    title: "目标板块",
    body: "",
    mapPos: { x: 0.3, y: 0.4 },
    mapTargetSectionId: targetId,
    mapRotation: 45,
    mapScale: 1.5,
    mapLayer: 3,
    mapShowLabel: false,
  });

  const restored = parseArchive(serializeArchive(built.doc));
  assert.ok(restored);
  const revision = restored.entries.find((entry) => entry.sectionId === mapId)?.revisions[0];
  assert.equal(revision?.mapTargetSectionId, targetId);
  assert.equal(revision?.mapRotation, 45);
  assert.equal(revision?.mapScale, 1.5);
  assert.equal(revision?.mapLayer, 3);
  assert.equal(revision?.mapShowLabel, false);

  const projected = projectSections(restored, NOV1).find((item) => item.section.id === mapId);
  assert.equal(projected?.entries[0].mapTargetSectionId, targetId);
  assert.equal(projected?.entries[0].mapRotation, 45);
  assert.equal(projected?.entries[0].mapScale, 1.5);
  assert.equal(projected?.entries[0].mapLayer, 3);
  assert.equal(projected?.entries[0].mapShowLabel, false);
});

test("saveRevision 不传 images 时保留旧图片，传空数组才清空", () => {
  let doc = newArchive("图片档案", defaultUnits());
  doc = addSection(doc, { name: "图文", tags: [] });
  const sectionId = doc.sections[0].id;
  const built = addEntry(doc, sectionId, NOV1, {
    title: "带图",
    body: "正文",
    images: [sampleImage("img-1")],
  });
  doc = saveRevision(built.doc, built.entryId, NOV3, { title: "改标题", body: "新正文" });
  let revision = doc.entries[0].revisions.find((item) => item.stamp.join() === NOV3.join());
  assert.equal(revision?.images?.[0].id, "img-1", "未传 images 应保留");

  doc = saveRevision(doc, built.entryId, NOV3, {
    title: "改标题",
    body: "新正文",
    images: [],
  });
  revision = doc.entries[0].revisions.find((item) => item.stamp.join() === NOV3.join());
  assert.equal(revision?.images, undefined, "传空数组应清空");
});

test("地图条目隐藏再找回仍保留图片和位置", () => {
  let doc = newArchive("地图档案", defaultUnits());
  doc = addSection(doc, { name: "地图", tags: [], kind: "map", map: { background: null } });
  const sectionId = doc.sections[0].id;
  const built = addEntry(doc, sectionId, NOV1, {
    title: "据点",
    body: "",
    images: [sampleImage("marker")],
    mapPos: { x: 0.4, y: 0.6 },
  });
  doc = removeEntryAt(built.doc, built.entryId, NOV3);
  doc = restoreEntryAt(doc, built.entryId, NOV3);
  const revision = doc.entries[0].revisions.find((item) => item.stamp.join() === NOV3.join());
  assert.equal(revision?.images?.[0].id, "marker");
  assert.deepEqual(revision?.mapPos, { x: 0.4, y: 0.6 });
});

test("地图板块物件隐藏再找回仍保留目标、旋转和缩放", () => {
  let doc = newArchive("地图档案", defaultUnits());
  doc = addSection(doc, { name: "目标", tags: [] });
  const targetId = doc.sections[0].id;
  doc = addSection(doc, { name: "地图", tags: [], kind: "map", map: { background: null } });
  const mapId = doc.sections[1].id;
  const built = addEntry(doc, mapId, NOV1, {
    title: "目标",
    body: "",
    mapPos: { x: 0.4, y: 0.6 },
    mapTargetSectionId: targetId,
    mapRotation: 90,
    mapScale: 1.25,
    mapLayer: 4,
    mapShowLabel: false,
  });
  doc = removeEntryAt(built.doc, built.entryId, NOV3);
  doc = restoreEntryAt(doc, built.entryId, NOV3);
  const revision = doc.entries.find((entry) => entry.sectionId === mapId)?.revisions.find(
    (item) => item.stamp.join() === NOV3.join(),
  );
  assert.equal(revision?.mapTargetSectionId, targetId);
  assert.equal(revision?.mapRotation, 90);
  assert.equal(revision?.mapScale, 1.25);
  assert.equal(revision?.mapLayer, 4);
  assert.equal(revision?.mapShowLabel, false);
  assert.deepEqual(revision?.mapPos, { x: 0.4, y: 0.6 });
});

test("历法设置随存档往返，旧存档读成 v8 但没有 time", () => {
  const day = (max: number) => ({ kind: "number" as const, min: 1, max });
  const month = (leap: boolean) => ({
    label: "月",
    values: { kind: "number" as const, min: 1, max: 12 },
    child: { label: "日", values: day(31) },
    specials: [
      { values: [2], child: { label: "日", values: day(leap ? 29 : 28) } },
      { values: [4, 6, 9, 11], child: { label: "日", values: day(30) } },
    ],
  });
  const custom = {
    root: {
      label: "年",
      values: { kind: "number" as const, min: 1, max: 4 },
      child: month(false),
      specials: [{ values: [4], child: month(true) }],
    },
  };
  const doc = newArchive("历法存档", defaultUnits(), {
    mode: "custom",
    start: 2026,
    bce: false,
    hidden: [{ from: [2027, 1, 1], to: [2028, 12, 31] }],
    custom,
  });
  const restored = parseArchive(serializeArchive(doc));
  assert.ok(restored);
  assert.equal(restored.version, 9);
  assert.equal(restored.meta.time?.mode, "custom");
  assert.equal(restored.meta.time?.start, 2026);
  assert.deepEqual(restored.meta.time?.hidden, [
    { from: [2027, 1, 1], to: [2028, 12, 31] },
  ]);
  assert.deepEqual(restored.meta.time?.custom?.root.specials?.[0]?.values, [4]);
  const febDays = restored.meta.time?.custom?.root.specials?.[0]?.child.specials?.[0]?.child
    .values;
  assert.equal(febDays?.kind, "number");
  assert.equal(febDays?.kind === "number" ? febDays.max : null, 29);

  const legacyRecord = JSON.parse(serializeArchive(doc));
  legacyRecord.version = 4;
  delete legacyRecord.meta.time;
  const legacy = parseArchive(JSON.stringify(legacyRecord));
  assert.ok(legacy);
  assert.equal(legacy.version, 9);
  assert.equal(legacy.meta.time, undefined);
});

test("v5 自定义历法和顶层省略区间会迁移为 v8 完整时间点", () => {
  const day = (max: number) => ({ kind: "number" as const, min: 1, max, label: "日" });
  const v5 = {
    version: 5,
    meta: {
      id: "legacy-v5",
      name: "旧历法",
      units: defaultUnits(),
      time: {
        mode: "custom",
        bce: false,
        start: 2026,
        end: null,
        hidden: [{ from: 2027, to: 2028 }],
        custom: {
          years: { kind: "number", min: 1, max: 4, label: "年" },
          defaultPattern: {
            months: { kind: "number", min: 1, max: 12, label: "月" },
            days: day(31),
            specialDays: [{ values: [2], days: day(28) }],
          },
          specialYears: [
            {
              values: [4],
              pattern: {
                months: { kind: "number", min: 1, max: 12, label: "月" },
                days: day(31),
                specialDays: [{ values: [2], days: day(29) }],
              },
            },
          ],
        },
      },
      pinnedTags: [],
      tagPool: [],
    },
    sections: [],
    entries: [],
  };
  const restored = parseArchive(JSON.stringify(v5));
  assert.ok(restored);
  assert.equal(restored.version, 9);
  assert.equal(restored.meta.time?.custom?.root.label, "年");
  assert.deepEqual(restored.meta.time?.hidden, [
    { from: [2027, 1, 1], to: [2028, 12, 31] },
  ]);
  assert.deepEqual(restored.meta.time?.custom?.root.specials?.[0]?.values, [4]);
  const febDays = restored.meta.time?.custom?.root.specials?.[0]?.child.specials?.[0]?.child
    .values;
  assert.equal(febDays?.kind, "number");
  assert.equal(febDays?.kind === "number" ? febDays.max : null, 29);
});

test("更新地图底图不会丢掉已有图片条目的位置", () => {
  let doc = newArchive("地图档案", defaultUnits());
  doc = addSection(doc, { name: "地图", tags: [], kind: "map", map: { background: null } });
  const sectionId = doc.sections[0].id;
  const built = addEntry(doc, sectionId, NOV1, {
    title: "据点",
    body: "",
    images: [sampleImage("marker")],
    mapPos: { x: 0.4, y: 0.6 },
  });
  doc = updateSection(built.doc, sectionId, { map: { background: sampleImage("bg-2") } });
  assert.equal(doc.sections[0].map?.background?.id, "bg-2");
  assert.deepEqual(doc.entries[0].revisions[0].mapPos, { x: 0.4, y: 0.6 });
});

test("地图底图按时间点取最近关键帧，并参与全局关键帧时间轴", () => {
  let doc = newArchive("底图关键帧", defaultUnits());
  doc = addSection(doc, { name: "地图", tags: [], kind: "map", map: { background: null } });
  const sectionId = doc.sections[0].id;
  doc = addEntry(doc, sectionId, NOV1, { title: "据点", body: "" }).doc;
  const bg1 = { id: "bg1", data: "data:image/png;base64,AA==", width: 100, height: 100, name: "一" };
  const bg2 = { id: "bg2", data: "data:image/png;base64,BB==", width: 200, height: 100, name: "二" };
  doc = saveMapBackground(doc, sectionId, NOV1, bg1);
  doc = saveMapBackground(doc, sectionId, NOV3, bg2);

  assert.equal(mapBackgroundAt(doc.sections[0], NOV1)?.id, "bg1");
  assert.equal(mapBackgroundAt(doc.sections[0], NOV3)?.id, "bg2");
  assert.equal(mapBackgroundAt(doc.sections[0], [2010, 11, 10])?.id, "bg2");
  assert.ok(keyframeStamps(doc).some((stamp) => stamp.join("-") === NOV1.join("-")));
  assert.ok(keyframeStamps(doc).some((stamp) => stamp.join("-") === NOV3.join("-")));

  const restored = parseArchive(serializeArchive(doc));
  assert.ok(restored);
  assert.equal(restored.version, 9);
  assert.equal(restored.sections[0].map?.backgroundRevisions?.length, 2);
  assert.equal(mapBackgroundAt(restored.sections[0], NOV3)?.id, "bg2");

  doc = deleteMapBackgroundAt(doc, sectionId, NOV3);
  assert.equal(mapBackgroundAt(doc.sections[0], NOV3)?.id, "bg1");
});

test("v8 静态底图升级到 v9 时迁到最早关键帧", () => {
  let doc = newArchive("旧底图", defaultUnits());
  doc = addSection(doc, { name: "地图", tags: [], kind: "map", map: { background: null } });
  const sectionId = doc.sections[0].id;
  doc = addEntry(doc, sectionId, NOV1, { title: "条目", body: "" }).doc;
  const legacy = JSON.parse(serializeArchive(doc));
  legacy.version = 8;
  legacy.sections[0].map = {
    background: { id: "old-bg", data: "data:image/png;base64,CC==", width: 80, height: 60, name: "旧底图" },
  };

  const restored = parseArchive(JSON.stringify(legacy));
  assert.ok(restored);
  assert.equal(restored.version, 9);
  assert.equal(restored.sections[0].map?.background, undefined);
  assert.equal(restored.sections[0].map?.backgroundRevisions?.length, 1);
  assert.equal(mapBackgroundAt(restored.sections[0], NOV1)?.id, "old-bg");
  assert.equal(mapBackgroundAt(restored.sections[0], [2010, 11, 20])?.id, "old-bg");
});
