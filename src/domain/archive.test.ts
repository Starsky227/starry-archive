import test from "node:test";
import assert from "node:assert/strict";

import { defaultUnits } from "./time.ts";
import { addEntry, addSection, newArchive, saveRevision } from "./mutations.ts";
import { keyframeStamps, projectSections } from "./project.ts";

const units = defaultUnits();
const NOV1 = [2010, 11, 1];
const NOV3 = [2010, 11, 3];
const NOV4 = [2010, 11, 4];
const OCT31 = [2010, 10, 31];

/** 造一份和规划里例子一致的档案。 */
function sampleDoc() {
  let doc = newArchive("测试档案", units);
  doc = addSection(doc, { name: "板块1", kind: "normal", tags: ["头条"] });
  doc = addSection(doc, { name: "板块2", kind: "normal", tags: ["侧边栏"] });

  const section1 = doc.sections[0].id;
  const built1 = addEntry(doc, section1, NOV1, { title: "条目1", body: "第一版" });
  doc = built1.doc;
  const entry1 = built1.entryId;

  const built2 = addEntry(doc, section1, NOV1, { title: "条目2", body: "第二版" });
  doc = built2.doc;

  return { doc, section1, entry1 };
}

test("例1：时间点之前什么都看不到，到了才出现", () => {
  const { doc, section1 } = sampleDoc();

  assert.equal(visible(doc, OCT31).flatMap((s) => s.entries).length, 0);
  assert.equal(visible(doc, NOV1).flatMap((s) => s.entries).length, 2);

  const at11 = visible(doc, NOV1).find((s) => s.section.id === section1);
  assert.ok(at11);
  assert.deepEqual(
    at11.entries.map((entry) => entry.title),
    ["条目1", "条目2"],
  );
});

test("例2：后续更新在时间点之后才生效，且保留其它条目", () => {
  const { doc, section1, entry1 } = sampleDoc();
  const updated = saveRevision(doc, entry1, NOV3, { title: "条目1-新", body: "改过了" });

  const before = visible(updated, [2010, 11, 2]).find((s) => s.section.id === section1);
  assert.ok(before);
  assert.deepEqual(
    before.entries.map((entry) => entry.title),
    ["条目1", "条目2"],
  );

  const after = visible(updated, NOV4).find((s) => s.section.id === section1);
  assert.ok(after);
  assert.deepEqual(
    after.entries.map((entry) => entry.title),
    ["条目1-新", "条目2"],
  );
});

test("后续新增条目是累加，不是替换整个板块", () => {
  const { doc, section1, entry1 } = sampleDoc();
  let next = saveRevision(doc, entry1, NOV3, { title: "条目1-新", body: "" });
  next = addEntry(next, section1, NOV3, { title: "条目3", body: "" }).doc;

  const at = visible(next, NOV4).find((s) => s.section.id === section1);
  assert.ok(at);
  assert.deepEqual(
    at.entries.map((entry) => entry.title),
    ["条目1-新", "条目2", "条目3"],
  );

  const earlier = visible(next, [2010, 11, 2]).find((s) => s.section.id === section1);
  assert.deepEqual(
    earlier?.entries.map((entry) => entry.title),
    ["条目1", "条目2"],
  );
});

test("同一时间点重复写入是覆盖而不是叠加", () => {
  const { doc, entry1 } = sampleDoc();
  let next = saveRevision(doc, entry1, NOV3, { title: "初稿", body: "" });
  next = saveRevision(next, entry1, NOV3, { title: "定稿", body: "" });

  const entry = next.entries.find((item) => item.id === entry1);
  assert.equal(entry?.revisions.length, 2, "11/1 一版 + 11/3 一版");
  const at = visible(next, NOV3).flatMap((s) => s.entries).find((item) => item.entryId === entry1);
  assert.equal(at?.title, "定稿");
});

test("关键帧来自所有版本的时间点，去重升序", () => {
  const { doc, entry1 } = sampleDoc();
  const next = saveRevision(doc, entry1, NOV3, { title: "条目1-新", body: "" });
  const keyframes = keyframeStamps(next);
  assert.equal(keyframes.length, 2);
  assert.deepEqual(keyframes[0], NOV1);
  assert.deepEqual(keyframes[1], NOV3);
});

test("条目历史与 hasNewer 标记", () => {
  const { doc, entry1 } = sampleDoc();
  const next = saveRevision(doc, entry1, NOV3, { title: "条目1-新", body: "" });

  const at = visible(next, NOV1).flatMap((s) => s.entries).find((item) => item.entryId === entry1);
  assert.equal(at?.title, "条目1");
  assert.equal(at?.hasNewer, true);
  assert.equal(at?.revisionCount, 2);
});

function visible(doc: ReturnType<typeof sampleDoc>["doc"], at: number[]) {
  return projectSections(doc, at);
}
