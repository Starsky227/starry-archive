import test from "node:test";
import assert from "node:assert/strict";

import { defaultUnits } from "./time.ts";
import {
  addEntry,
  addSection,
  deleteRevisionAt,
  newArchive,
  pruneIdleTags,
  removeEntryAt,
  reorderSectionEntries,
  restoreEntryAt,
  saveRevision,
  togglePinnedTag,
  updateSection,
} from "./mutations.ts";
import {
  collectTags,
  hiddenEntriesAt,
  idleTags,
  keyframeStamps,
  knownTags,
  projectSections,
  sectionMatchesTags,
} from "./project.ts";

const units = defaultUnits();
const NOV1 = [2010, 11, 1];
const NOV3 = [2010, 11, 3];
const NOV4 = [2010, 11, 4];
const OCT31 = [2010, 10, 31];

/** 造一份和规划里例子一致的档案。 */
function sampleDoc() {
  let doc = newArchive("测试档案", units);
  doc = addSection(doc, { name: "板块1", tags: ["头条"] });
  doc = addSection(doc, { name: "板块2", tags: ["侧边栏"] });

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

test("新建板块不传名称与备注时用默认值", () => {
  let doc = newArchive("空白档案", units);
  doc = addSection(doc, { name: "", tags: [] });

  assert.equal(doc.sections[0].name, "新板块");
  assert.deepEqual(doc.sections[0].tags, []);
  assert.equal(doc.sections[0].note, "板块下不随时间线变化的内容");
});

function visible(doc: ReturnType<typeof sampleDoc>["doc"], at: number[]) {
  return projectSections(doc, at);
}

test("多选标签是「与」：板块必须同时具备全部选中标签", () => {
  let doc = newArchive("筛选测试", units);
  doc = addSection(doc, { name: "A", tags: ["主线", "人物"] });
  doc = addSection(doc, { name: "B", tags: ["主线"] });
  doc = addSection(doc, { name: "C", tags: [] });

  const names = (tags: string[]) =>
    doc.sections.filter((section) => sectionMatchesTags(section, tags)).map((section) => section.name);

  assert.deepEqual(names([]), ["A", "B", "C"], "不选标签时全部通过");
  assert.deepEqual(names(["主线"]), ["A", "B"]);
  assert.deepEqual(names(["人物"]), ["A"]);
  assert.deepEqual(names(["主线", "人物"]), ["A"], "多选取交集");
  assert.deepEqual(names(["主线", "不存在"]), [], "有一个不满足就不通过");
});

test("移出板块的标签留在标签池里，清理闲置标签才真正删除", () => {
  let doc = newArchive("标签池", units);
  doc = addSection(doc, { name: "A", tags: ["主线", "人物"] });
  doc = addSection(doc, { name: "B", tags: ["主线"] });

  assert.deepEqual([...doc.meta.tagPool].sort(), ["人物", "主线"].sort(), "新建板块时标签进池");

  doc = updateSection(doc, doc.sections[0].id, { tags: ["主线"] });
  assert.deepEqual(idleTags(doc), ["人物"], "从板块移出后只是闲置");
  assert.ok(knownTags(doc).includes("人物"), "标签选择浮层里仍能看到");
  assert.deepEqual(
    collectTags(doc).map((item) => item.tag),
    ["主线"],
    "「全部标签」只统计正在使用的标签",
  );

  doc = pruneIdleTags(doc);
  assert.deepEqual(doc.meta.tagPool, ["主线"]);
  assert.deepEqual(idleTags(doc), []);
});

test("清理闲置标签会同时取消它的置顶", () => {
  let doc = newArchive("置顶清理", units);
  doc = addSection(doc, { name: "A", tags: ["人物"] });
  doc = togglePinnedTag(doc, "人物");
  doc = updateSection(doc, doc.sections[0].id, { tags: [] });

  assert.deepEqual(doc.meta.pinnedTags, ["人物"]);
  assert.deepEqual(idleTags(doc), ["人物"]);

  doc = pruneIdleTags(doc);
  assert.deepEqual(doc.meta.pinnedTags, []);
  assert.deepEqual(doc.meta.tagPool, []);
});

test("手动拖动排序按 doc.entries 顺序投影", () => {
  let doc = newArchive("排序", units);
  doc = addSection(doc, { name: "A", tags: [] });
  const section = doc.sections[0].id;

  const first = addEntry(doc, section, NOV1, { title: "A", body: "" });
  doc = first.doc;
  const second = addEntry(doc, section, NOV1, { title: "B", body: "" });
  doc = second.doc;
  const third = addEntry(doc, section, NOV1, { title: "C", body: "" });
  doc = third.doc;

  assert.deepEqual(
    visible(doc, NOV1)[0].entries.map((entry) => entry.title),
    ["A", "B", "C"],
  );

  doc = reorderSectionEntries(doc, section, [
    third.entryId,
    first.entryId,
    second.entryId,
  ]);

  assert.deepEqual(
    visible(doc, NOV1)[0].entries.map((entry) => entry.title),
    ["C", "A", "B"],
  );
});

test("隐藏条目保留内容，并可在同一时间点找回", () => {
  let doc = newArchive("隐藏", units);
  doc = addSection(doc, { name: "A", tags: [] });
  const section = doc.sections[0].id;
  const built = addEntry(doc, section, NOV1, { title: "条目1", body: "隐藏前内容" });
  doc = built.doc;

  doc = removeEntryAt(doc, built.entryId, NOV1);
  assert.equal(visible(doc, NOV1)[0].entries.length, 0);
  assert.deepEqual(
    hiddenEntriesAt(doc, section, NOV1).map((entry) => entry.title),
    ["条目1"],
  );

  doc = restoreEntryAt(doc, built.entryId, NOV1);
  const restored = visible(doc, NOV1)[0].entries[0];
  assert.equal(restored.title, "条目1");
  assert.equal(restored.body, "隐藏前内容");
  assert.equal(hiddenEntriesAt(doc, section, NOV1).length, 0);
});

test("隐藏后可以只删除某时间点的关键帧", () => {
  let doc = newArchive("关键帧", units);
  doc = addSection(doc, { name: "A", tags: [] });
  const section = doc.sections[0].id;
  const built = addEntry(doc, section, NOV1, { title: "第一版", body: "" });
  doc = built.doc;
  doc = saveRevision(doc, built.entryId, NOV3, { title: "第二版", body: "" });

  assert.equal(visible(doc, NOV3)[0].entries[0].title, "第二版");

  doc = deleteRevisionAt(doc, built.entryId, NOV3);
  assert.equal(visible(doc, NOV3)[0].entries[0].title, "第一版");
  assert.deepEqual(keyframeStamps(doc), [NOV1]);

  doc = deleteRevisionAt(doc, built.entryId, NOV1);
  assert.equal(doc.entries.length, 0);
});
