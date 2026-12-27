import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

import { defaultUnits } from "./time.ts";
import { parseArchive, serializeArchive } from "./serialize.ts";
import {
  addEntry,
  addSection,
  applyMatchedImport,
  deleteRevisionAt,
  deleteRevisionsAtStamps,
  duplicateSection,
  findEntry,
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
  entryHasPendingTag,
  idleTags,
  keyframeStamps,
  knownTags,
  projectSections,
  recoverableEntriesAt,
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

test("地图板块默认带有 地图 标签", () => {
  let doc = newArchive("地图档案", units);
  doc = addSection(doc, {
    name: "新地图",
    tags: ["地理"],
    kind: "map",
    map: { background: null },
  });
  assert.deepEqual(doc.sections[0].tags, ["地理", "地图"]);
  assert.ok(doc.meta.tagPool.includes("地图"));
});

test("板块默认按最后编辑时间倒序；编辑会更新这个时间", () => {
  let doc = newArchive("排序", units);
  doc = addSection(doc, { name: "A", tags: [] });
  doc = addSection(doc, { name: "B", tags: [] });
  const [a, b] = doc.sections;
  doc = {
    ...doc,
    sections: doc.sections.map((section) => {
      if (section.id === a.id) return { ...section, updatedAt: 100 };
      if (section.id === b.id) return { ...section, updatedAt: 200 };
      return section;
    }),
  };

  assert.deepEqual(
    projectSections(doc, NOV1).map((item) => item.section.name),
    ["B", "A"],
  );

  doc = updateSection(doc, a.id, { name: "A2" });
  const updatedA = doc.sections.find((section) => section.id === a.id);
  assert.ok((updatedA?.updatedAt ?? 0) > 200);
  assert.equal(projectSections(doc, NOV1)[0].section.name, "A2");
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

test("板块备注格式跟着备注一起更新，改文本会清掉旧区间", () => {
  let doc = newArchive("格式档案", units);
  doc = addSection(doc, {
    name: "头条",
    tags: [],
    note: "备注正文",
    noteSpans: [{ start: 0, end: 2, bold: true }],
  });
  const sectionId = doc.sections[0].id;
  assert.deepEqual(doc.sections[0].noteSpans, [{ start: 0, end: 2, bold: true }]);

  doc = updateSection(doc, sectionId, { note: "新备注" });
  assert.equal(doc.sections[0].noteSpans, undefined);

  doc = updateSection(doc, sectionId, {
    note: "新备注",
    noteSpans: [{ start: 0, end: 1, italic: true }],
  });
  assert.deepEqual(doc.sections[0].noteSpans, [{ start: 0, end: 1, italic: true }]);
});

test("隐藏与找回条目时保留正文格式", () => {
  let doc = newArchive("格式档案", units);
  doc = addSection(doc, { name: "头条", tags: [] });
  const sectionId = doc.sections[0].id;
  const built = addEntry(doc, sectionId, NOV1, {
    title: "带格式",
    body: "粗体正文",
    spans: [{ start: 0, end: 2, bold: true }],
  });
  doc = built.doc;

  doc = removeEntryAt(doc, built.entryId, NOV3);
  doc = restoreEntryAt(doc, built.entryId, NOV3);

  const projected = projectSections(doc, NOV3);
  assert.deepEqual(projected[0].entries[0].spans, [{ start: 0, end: 2, bold: true }]);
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
    recoverableEntriesAt(doc, section, NOV1).map((entry) => ({
      title: entry.title,
      status: entry.status,
    })),
    [{ title: "条目1", status: "hidden" }],
  );

  doc = restoreEntryAt(doc, built.entryId, NOV1);
  const restored = visible(doc, NOV1)[0].entries[0];
  assert.equal(restored.title, "条目1");
  assert.equal(restored.body, "隐藏前内容");
  assert.equal(recoverableEntriesAt(doc, section, NOV1).length, 0);
});

test("在更晚时间创建的条目，可以在更早时间找回", () => {
  let doc = newArchive("未来创建", units);
  doc = addSection(doc, { name: "A", tags: [] });
  const section = doc.sections[0].id;
  const built = addEntry(doc, section, NOV3, { title: "未来条目", body: "未来正文" });
  doc = built.doc;

  // 创建时只写一个 NOV3 的可见版本，NOV1/NOV2 还没有任何 revision
  assert.equal(doc.entries[0].revisions.length, 1);
  assert.deepEqual(doc.entries[0].revisions[0].stamp, NOV3);
  assert.equal(doc.entries[0].revisions[0].removed, false);
  assert.equal(visible(doc, NOV1)[0].entries.length, 0);
  assert.deepEqual(keyframeStamps(doc), [NOV3]);

  assert.deepEqual(
    recoverableEntriesAt(doc, section, NOV1).map((entry) => ({
      title: entry.title,
      status: entry.status,
    })),
    [{ title: "未来条目", status: "future" }],
  );

  doc = restoreEntryAt(doc, built.entryId, NOV1);
  const restored = visible(doc, NOV1)[0].entries[0];
  assert.equal(restored.title, "未来条目");
  assert.equal(restored.body, "未来正文");
  assert.deepEqual(keyframeStamps(doc), [NOV1, NOV3]);
});

test("临时标签在写入时间点之后视为待更新", () => {
  let doc = newArchive("标签档案", units);
  doc = addSection(doc, { name: "头条", tags: [] });
  const sectionId = doc.sections[0].id;
  const built = addEntry(doc, sectionId, NOV1, {
    title: "标签",
    body: "正文",
    spans: [{ start: 1, end: 1, tag: "temporary", tagAt: NOV1 }],
  });
  doc = built.doc;

  const atWrite = projectSections(doc, NOV1)[0].entries[0];
  const atLater = projectSections(doc, NOV3)[0].entries[0];
  assert.equal(entryHasPendingTag(atWrite, NOV1), false);
  assert.equal(entryHasPendingTag(atLater, NOV3), true);
});

test("直接待更新标签在写入时间点也视为待更新", () => {
  let doc = newArchive("标签档案", units);
  doc = addSection(doc, { name: "头条", tags: [] });
  const sectionId = doc.sections[0].id;
  const built = addEntry(doc, sectionId, NOV1, {
    title: "标签",
    body: "正文",
    spans: [{ start: 1, end: 1, tag: "pending", tagAt: NOV1 }],
  });
  doc = built.doc;

  const entry = projectSections(doc, NOV1)[0].entries[0];
  assert.equal(entryHasPendingTag(entry, NOV1), true);
});

test("标题里的临时标签也参与待更新判断", () => {
  let doc = newArchive("标题标签", units);
  doc = addSection(doc, { name: "头条", tags: [] });
  const sectionId = doc.sections[0].id;
  const built = addEntry(doc, sectionId, NOV1, {
    title: "标题",
    titleSpans: [{ start: 1, end: 1, tag: "temporary", tagAt: NOV1 }],
    body: "",
  });
  doc = built.doc;

  const atWrite = projectSections(doc, NOV1)[0].entries[0];
  const atLater = projectSections(doc, NOV3)[0].entries[0];
  assert.equal(entryHasPendingTag(atWrite, NOV1), false);
  assert.equal(entryHasPendingTag(atLater, NOV3), true);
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

test("批量删除时间点会移除对应版本与没有剩余版本的条目", () => {
  const { doc, entry1 } = sampleDoc();
  const withLater = saveRevision(doc, entry1, NOV3, { title: "条目1-新版", body: "" });

  const next = deleteRevisionsAtStamps(withLater, [NOV1]);
  assert.equal(next.entries.length, 1, "只有 NOV1 版本的条目应被一并移除");
  assert.equal(next.entries[0].id, entry1);
  assert.equal(next.entries[0].revisions.length, 1);
  assert.deepEqual(next.entries[0].revisions[0].stamp, NOV3);
  assert.deepEqual(keyframeStamps(next), [NOV3]);

  const emptied = deleteRevisionsAtStamps(next, [NOV3]);
  assert.equal(emptied.entries.length, 0);
});

test("Word 匹配导入：已有条目写新关键帧，不删除也不换 id", () => {
  let doc = newArchive("匹配导入", units);
  doc = addSection(doc, { name: "主线", tags: [] });
  const sectionId = doc.sections[0].id;
  const first = addEntry(doc, sectionId, NOV1, { title: "山铜城", body: "旧内容" });
  doc = first.doc;
  const second = addEntry(doc, sectionId, NOV1, { title: "港口", body: "港口旧" });
  doc = second.doc;

  doc = applyMatchedImport(doc, sectionId, NOV3, {
    note: "新的板块备注",
    updates: [{ entryId: first.entryId, title: "山铜城（首都）", body: "新内容" }],
    additions: [{ title: "新条目", body: "新正文" }],
  });

  // 三条条目：原有两条的 id 不变，新增一条；没有任何隐藏/删除版本。
  assert.equal(doc.entries.length, 3);
  assert.equal(findEntry(doc, first.entryId)?.revisions.length, 2);
  assert.equal(findEntry(doc, second.entryId)?.revisions.length, 1);
  assert.equal(
    doc.entries.flatMap((entry) => entry.revisions).some((revision) => revision.removed),
    false,
  );

  // 新关键帧写在 NOV3；回到 NOV1 仍是旧标题，新增条目更晚才出现。
  assert.deepEqual(
    visible(doc, NOV3)[0].entries.map((entry) => entry.title),
    ["山铜城（首都）", "港口", "新条目"],
  );
  assert.deepEqual(
    visible(doc, NOV1)[0].entries.map((entry) => entry.title),
    ["山铜城", "港口"],
  );
  assert.equal(doc.sections[0].note, "新的板块备注");
});

test("复制板块：新 id、全部版本保留、条目紧随原板块", () => {
  let doc = newArchive("复制板块", units);
  doc = addSection(doc, { name: "山铜城", tags: ["城市"], note: "旧备注" });
  const sourceId = doc.sections[0].id;
  const first = addEntry(doc, sourceId, NOV1, {
    title: "城门",
    body: "旧城门",
    spans: [
      { start: 0, end: 2, bold: true },
      { start: 2, end: 2, tag: "temporary", tagAt: NOV1 },
    ],
  });
  doc = first.doc;
  doc = saveRevision(doc, first.entryId, NOV3, { title: "新城门", body: "新城门" });
  const second = addEntry(doc, sourceId, NOV1, { title: "议会", body: "议会" });
  doc = second.doc;

  doc = addSection(doc, { name: "港口", tags: [] });
  const otherId = doc.sections[1].id;
  const other = addEntry(doc, otherId, NOV1, { title: "码头", body: "码头" });
  doc = other.doc;

  const result = duplicateSection(doc, sourceId);
  assert.ok(result.sectionId);
  const copyId = result.sectionId;
  doc = result.doc;

  assert.equal(doc.sections.length, 3);
  assert.equal(doc.sections[1].id, copyId); // 紧跟在原板块后面
  const copy = doc.sections[1];
  assert.equal(copy.name, "山铜城（副本）");
  assert.deepEqual(copy.tags, ["城市"]);
  assert.equal(copy.note, "旧备注");
  assert.notEqual(copy.id, sourceId);

  // 条目顺序：原板块两条 → 副本两条 → 另一个板块一条。
  assert.deepEqual(
    doc.entries.map((entry) => entry.sectionId),
    [sourceId, sourceId, copyId, copyId, otherId],
  );

  const sourceEntries = doc.entries.filter((entry) => entry.sectionId === sourceId);
  const copyEntries = doc.entries.filter((entry) => entry.sectionId === copyId);
  assert.equal(sourceEntries.length, 2);
  assert.equal(copyEntries.length, 2);
  assert.equal(copyEntries[0].revisions.length, 2);
  assert.equal(copyEntries[0].revisions[0].title, "城门");
  assert.equal(copyEntries[0].revisions[1].title, "新城门");
  assert.notEqual(copyEntries[0].id, sourceEntries[0].id);
  assert.notEqual(copyEntries[0].revisions[0].id, sourceEntries[0].revisions[0].id);
  assert.deepEqual(copyEntries[0].revisions[0].spans, sourceEntries[0].revisions[0].spans);
  assert.notEqual(copyEntries[0].revisions[0].spans, sourceEntries[0].revisions[0].spans);

  const copyTag = copyEntries[0].revisions[0].spans?.find((span) => span.tag);
  const sourceTag = sourceEntries[0].revisions[0].spans?.find((span) => span.tag);
  assert.ok(copyTag && sourceTag);
  assert.deepEqual(copyTag.tagAt, sourceTag.tagAt);
  assert.notEqual(copyTag.tagAt, sourceTag.tagAt);

  // 改副本的数组不会影响原板块。
  copy.tags.push("新增");
  copyEntries[0].revisions[0].spans![0].bold = false;
  assert.deepEqual(doc.sections[0].tags, ["城市"]);
  assert.equal(sourceEntries[0].revisions[0].spans?.[0].bold, true);

  // 找不到原板块时原样返回。
  assert.equal(duplicateSection(doc, "sec-missing").sectionId, null);
});

test("板块头像是可选字段：读写、复制和恢复默认", () => {
  const { doc, section1 } = sampleDoc();
  const avatar = {
    sourceImageId: "img-source",
    x: 0.4,
    y: 0.6,
    size: 0.5,
    data: "data:image/webp;base64,AAAA",
    width: 192,
    height: 192,
    name: "source.png",
  };
  const withAvatar = updateSection(doc, section1, { avatar });
  const parsed = parseArchive(serializeArchive(withAvatar));
  assert.ok(parsed);
  assert.deepEqual(parsed.sections.find((section) => section.id === section1)?.avatar, avatar);

  const duplicated = duplicateSection(withAvatar, section1);
  assert.ok(duplicated.sectionId);
  const copy = duplicated.doc.sections.find((section) => section.id === duplicated.sectionId);
  assert.deepEqual(copy?.avatar, avatar);
  assert.notEqual(copy?.avatar, parsed.sections.find((section) => section.id === section1)?.avatar);

  const cleared = updateSection(withAvatar, section1, { avatar: null });
  assert.equal(
    cleared.sections.find((section) => section.id === section1)?.avatar,
    undefined,
  );
});

test("参考存档（环境变量 STARRY_REFERENCE_ARCHIVE）仍能读出并往返", () => {
  const path = process.env.STARRY_REFERENCE_ARCHIVE ?? "";
  if (!path || !existsSync(path)) return; // 没提供参考存档时跳过（和 Word 参考文档同样的做法）

  const doc = parseArchive(readFileSync(path, "utf8"));
  assert.ok(doc, `参考存档应能解析：${path}`);
  assert.equal(doc.version, 8);
  assert.ok(doc.sections.length > 0);
  assert.ok(doc.entries.length > 0);

  // 读一遍、写回、再读：确认序列化不会丢掉旧存档里的字段/条目。
  const again = parseArchive(serializeArchive(doc));
  assert.ok(again, "序列化后的存档应能再次解析");
  assert.equal(again.sections.length, doc.sections.length);
  assert.equal(again.entries.length, doc.entries.length);
  assert.equal(again.meta.name, doc.meta.name);
  assert.deepEqual(again.meta.units, doc.meta.units);
});
