import test from "node:test";
import assert from "node:assert/strict";

import { parseArchive, serializeArchive } from "./serialize.ts";
import { addEntry, addSection, newArchive, saveRevision } from "./mutations.ts";
import { projectSections } from "./project.ts";
import { defaultUnits } from "./time.ts";

const NOV1 = [2010, 11, 1];
const NOV3 = [2010, 11, 3];

function buildDoc() {
  let doc = newArchive("群星纪年", defaultUnits());
  doc = addSection(doc, { name: "头条", kind: "normal", tags: ["主线", "人物"] });
  doc = addSection(doc, { name: "人物", kind: "entity", tags: ["设定"] });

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

test("损坏或来路不明的存档一律拒绝", () => {
  assert.equal(parseArchive("这不是 JSON"), null);
  assert.equal(parseArchive("null"), null);
  assert.equal(parseArchive("[]"), null);
  assert.equal(parseArchive(JSON.stringify({ version: 1, meta: { id: "x" } })), null);
  assert.equal(parseArchive(JSON.stringify({ version: 2 })), null);
  assert.equal(parseArchive(JSON.stringify({ version: 2, meta: {} })), null);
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
  assert.equal(doc.sections[0].kind, "normal");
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
    kind: item.section.kind,
    tags: item.section.tags,
    entries: item.entries.map((entry) => ({
      title: entry.title,
      body: entry.body,
      tags: entry.tags,
      stamp: entry.stamp,
      count: entry.revisionCount,
    })),
  }));
}
