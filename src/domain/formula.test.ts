import test from "node:test";
import assert from "node:assert/strict";

import { addEntry, addSection, duplicateSection, newArchive, saveRevision } from "./mutations.ts";
import { defaultUnits } from "./time.ts";
import {
  evaluateMarkers,
  markerEntriesAt,
  markerReferencesInFormula,
  normalizeFormulaFunctionCase,
  validateFormulaSyntax,
  validateMarkerFormat,
} from "./formula.ts";
import type { ArchiveDoc, InlineMarker, Stamp, TextSpan } from "./types.ts";

const units = defaultUnits();
const T = [2025, 3, 1];

function markerSpan(marker: InlineMarker): TextSpan {
  return { start: 0, end: 0, marker };
}

function addMarkerEntry(
  doc: ArchiveDoc,
  sectionId: string,
  stamp: Stamp,
  marker: InlineMarker,
  title = "条目",
): { doc: ArchiveDoc; entryId: string } {
  const built = addEntry(doc, sectionId, stamp, {
    title,
    body: "",
    spans: [markerSpan(marker)],
  });
  return { doc: built.doc, entryId: built.entryId };
}

function displaysAt(doc: ArchiveDoc, at: Stamp): Map<string, string> {
  const displays = evaluateMarkers(doc, {
    at,
    entries: markerEntriesAt(doc, at),
  });
  return new Map([...displays].map(([id, display]) => [id, display.text]));
}

function dataMarker(id: string, name: string, value: string): InlineMarker {
  return { id, kind: "data", name, value };
}

function calcMarker(id: string, formula: string, scope?: { entries: string[]; sections: string[] }): InlineMarker {
  return scope
    ? { id, kind: "calc", name: "", formula, scope }
    : { id, kind: "calc", name: "", formula };
}

test("公式支持四则、括号、幂、一元正负号与数学优先级", () => {
  let doc = newArchive("公式", units);
  doc = addSection(doc, { name: "板块", tags: [] });
  const sectionId = doc.sections[0].id;
  const formulas: [string, string, string][] = [
    ["c1", "2 + 3 * 4", "14"],
    ["c2", "(2 + 3) * 4", "20"],
    ["c3", "2 ^ 3 ^ 2", "512"],
    ["c4", "-2 ^ 2", "-4"],
    ["c5", "2 ^ -2", "0.25"],
    ["c6", "=10 / 4 + 1", "3.5"],
    ["c7", "ABS(-3) + ROUND(10 / 3, 2)", "6.33"],
    ["c8", "INT(1.9) + INT(-1.1) + INT(4)", "3"],
  ];
  for (const [id, formula] of formulas) {
    const marker = calcMarker(id, formula);
    assert.equal(validateFormulaSyntax(formula, units.length), null, formula);
    doc = addMarkerEntry(doc, sectionId, T, marker, formula).doc;
  }

  const displays = displaysAt(doc, T);
  for (const [id, , expected] of formulas) assert.equal(displays.get(id), expected, id);
});

test("标题里的数据/计算标记参与同一板块统计和 previous 历史", () => {
  let doc = newArchive("标题标记", units);
  doc = addSection(doc, { name: "板块", tags: [] });
  const sectionId = doc.sections[0].id;

  const titleEntry = addEntry(doc, sectionId, [2024, 12, 31], {
    title: "库存",
    titleSpans: [{ start: 2, end: 2, marker: dataMarker("titleData", "粮食", "120") }],
    body: "",
  });
  doc = titleEntry.doc;
  doc = saveRevision(doc, titleEntry.entryId, [2025, 3, 1], {
    title: "库存",
    titleSpans: [{ start: 2, end: 2, marker: dataMarker("titleData", "粮食", "160") }],
    body: "",
  });
  doc = addMarkerEntry(doc, sectionId, [2025, 3, 1], calcMarker("titleSum", 'SUM("粮食")'), "合计").doc;
  doc = addMarkerEntry(
    doc,
    sectionId,
    [2025, 3, 1],
    calcMarker("titlePrev", "previous(@titleData, 1)"),
    "去年",
  ).doc;

  const displays = displaysAt(doc, [2025, 3, 1]);
  assert.equal(displays.get("titleSum"), "160");
  assert.equal(displays.get("titlePrev"), "120");
  assert.equal(displays.get("titleData"), "160");
});

test("IF 与比较运算；未选中的分支不会触发错误", () => {
  let doc = newArchive("条件", units);
  doc = addSection(doc, { name: "板块", tags: [] });
  const sectionId = doc.sections[0].id;

  const formulas: [string, string, string][] = [
    ["if1", "IF(2 > 1, 10, 20)", "10"],
    ["if2", "IF(2 = 2, 1, 0)", "1"],
    ["if3", "IF(2 <> 3, 1, 0)", "1"],
    ["if4", 'IF("a" < "b", 1, 0)', "1"],
    ["if5", "IF(1 = 1, 5, 1 / 0)", "5"],
    ["if6", "IF(1 > 2, 5, 6)", "6"],
    ["if7", "IF(1, 10, 20)", "10"],
    ["if8", "IF(1 = 2, 5) + 1", "#VALUE!"],
    ["if9", "1 + 2 = 3", "#VALUE!"],
    ["if10", "IF(1 = 1, 10, @missing)", "10"],
  ];
  for (const [id, formula] of formulas) {
    assert.equal(validateFormulaSyntax(formula, units.length), null, formula);
    doc = addMarkerEntry(doc, sectionId, T, calcMarker(id, formula), formula).doc;
  }
  const displays = displaysAt(doc, T);
  for (const [id, , expected] of formulas) assert.equal(displays.get(id), expected, id);
});

test("COUNT 只按数据名计数，忽略数字、文本和空数据；SUM 只接受数字", () => {
  let doc = newArchive("统计", units);
  doc = addSection(doc, { name: "甲", tags: [] });
  const sectionId = doc.sections[0].id;

  const data: [string, string, string][] = [
    ["d1", "粮食", "300"],
    ["d2", "粮食", "200"],
    ["d3", "粮食", ""],
    ["d4", "粮食", "很多"],
    ["d5", "将军", ""],
    ["d6", "库存", "300"],
    ["d7", "库存", "200"],
  ];
  for (const [id, name, value] of data) {
    doc = addMarkerEntry(doc, sectionId, T, dataMarker(id, name, value), name).doc;
  }

  const formulas: [string, string, string][] = [
    ["c1", 'COUNT("粮食")', "4"],
    ["c2", "COUNT(粮食)", "4"],
    ["c3", 'COUNT("将军")', "1"],
    ["c4", 'COUNT("库存")', "2"],
    ["c5", 'COUNT("不存在")', "0"],
    ["c6", 'COUNT(@d4)', "4"],
    ["c7", 'SUM("库存")', "500"],
    ["c8", 'SUM("粮食")', "#VALUE!"],
    ["c9", 'SUM("将军")', "#VALUE!"],
    ["c10", "@d1 + 1", "301"],
    ["c11", "@d3 + 1", "#VALUE!"],
    ["c12", "@d4 + 1", "#VALUE!"],
    ["c13", "@missing + 1", "#REF!"],
    ["c14", '@d5 + @d4', "#VALUE!"],
  ];
  for (const [id, formula] of formulas) {
    doc = addMarkerEntry(doc, sectionId, T, calcMarker(id, formula), formula).doc;
  }

  const displays = displaysAt(doc, T);
  for (const [id, , expected] of formulas) assert.equal(displays.get(id), expected, id);
  assert.equal(displays.get("d1"), "300");
  assert.equal(displays.get("d3"), "粮食");
  assert.equal(displays.get("d4"), "很多");
  assert.equal(displays.get("d5"), "将军");
});

test("数据名可省略：无名固定值仍可直接引用，但不参与按名称聚合", () => {
  let doc = newArchive("错误", units);
  doc = addSection(doc, { name: "甲", tags: [] });
  const sectionId = doc.sections[0].id;

  doc = addMarkerEntry(doc, sectionId, T, dataMarker("bad", "", "10"), "空数据名").doc;
  doc = addMarkerEntry(doc, sectionId, T, calcMarker("c1", "@bad + 1"), "错误传播").doc;
  doc = addMarkerEntry(doc, sectionId, T, calcMarker("c2", 'SUM("")'), "空类型").doc;

  const displays = evaluateMarkers(doc, { at: T, entries: markerEntriesAt(doc, T) });
  assert.equal(displays.get("bad")?.invalid, undefined);
  assert.equal(displays.get("bad")?.text, "10");
  assert.equal(displays.get("c1")?.text, "11");
  assert.equal(displays.get("c2")?.text, "#VALUE!");

  assert.equal(validateMarkerFormat(dataMarker("bad2", "", "1")), null);
  assert.equal(validateMarkerFormat(dataMarker("ok", "粮食", "1")), null);
});

test("聚合作用域默认是当前板块，也能只选条目或其他板块", () => {
  let doc = newArchive("范围", units);
  doc = addSection(doc, { name: "甲", tags: [] });
  doc = addSection(doc, { name: "乙", tags: [] });
  const a = doc.sections[0].id;
  const b = doc.sections[1].id;

  const d1 = addMarkerEntry(doc, a, T, dataMarker("a1", "粮", "100"), "甲1");
  doc = d1.doc;
  const d2 = addMarkerEntry(doc, a, T, dataMarker("a2", "粮", "200"), "甲2");
  doc = d2.doc;
  const d3 = addMarkerEntry(doc, b, T, dataMarker("b1", "粮", "1000"), "乙1");
  doc = d3.doc;
  const d4 = addMarkerEntry(doc, b, T, dataMarker("b2", "粮", "2000"), "乙2");
  doc = d4.doc;

  doc = addMarkerEntry(doc, a, T, calcMarker("default", 'SUM("粮")'), "默认").doc;
  doc = addMarkerEntry(
    doc,
    a,
    T,
    calcMarker("entries", 'SUM("粮")', { entries: [d4.entryId], sections: [] }),
    "选条目",
  ).doc;
  doc = addMarkerEntry(
    doc,
    a,
    T,
    calcMarker("sections", 'SUM("粮")', { entries: [], sections: [b] }),
    "选板块",
  ).doc;
  doc = addMarkerEntry(
    doc,
    a,
    T,
    calcMarker("both", 'SUM("粮")', { entries: [d2.entryId], sections: [b] }),
    "组合",
  ).doc;

  const displays = displaysAt(doc, T);
  assert.equal(displays.get("default"), "300");
  assert.equal(displays.get("entries"), "2000");
  assert.equal(displays.get("sections"), "3000");
  assert.equal(displays.get("both"), "3200");
});

test("previous(ID, 时间跨度) 以上一个时间级之前的最近有效关键帧取值", () => {
  let doc = newArchive("上一期", units);
  doc = addSection(doc, { name: "甲", tags: [] });
  const sectionId = doc.sections[0].id;

  const created = addMarkerEntry(
    doc,
    sectionId,
    [2024, 12, 31],
    dataMarker("m", "库存", "10"),
    "库存",
  );
  doc = created.doc;
  for (const [stamp, value] of [
    [[2025, 1, 15], "20"],
    [[2025, 2, 3], "30"],
    [[2025, 3, 1], "40"],
  ] as [Stamp, string][]) {
    doc = saveRevision(doc, created.entryId, stamp, {
      title: "库存",
      body: "",
      spans: [markerSpan(dataMarker("m", "库存", value))],
    });
  }

  const formulas: [string, string][] = [
    ["year", "previous(@m, 1)"],
    ["month", "previous(@m, 2)"],
    ["day", "previous(@m)"],
    ["dayExplicit", "previous(@m, 3)"],
    ["missing", "previous(@nope, 1)"],
  ];
  for (const [id, formula] of formulas) {
    doc = addMarkerEntry(doc, sectionId, [2024, 12, 31], calcMarker(id, formula), id).doc;
  }

  const march = displaysAt(doc, [2025, 3, 1]);
  assert.equal(march.get("year"), "10");
  assert.equal(march.get("month"), "30");
  assert.equal(march.get("day"), "30");
  assert.equal(march.get("dayExplicit"), "30");
  assert.equal(march.get("missing"), "0");

  const february = displaysAt(doc, [2025, 2, 3]);
  assert.equal(february.get("year"), "10");
  assert.equal(february.get("month"), "20");
  assert.equal(february.get("day"), "20");

  // 游标在关键帧之后时，最短时间跨度就是“当前时间点之前最近的有效值”。
  assert.equal(displaysAt(doc, [2025, 3, 5]).get("year"), "10");
  assert.equal(displaysAt(doc, [2025, 3, 5]).get("month"), "30");
  assert.equal(displaysAt(doc, [2025, 3, 5]).get("day"), "40");

  assert.ok(validateFormulaSyntax("previous(@m, 4)", 3));
  assert.ok(validateFormulaSyntax("previous(@m, 0)", 3));
  assert.equal(validateFormulaSyntax("previous(@m, 3)", 3), null);
});

test("previous 遇空/文本/无效值会继续往前找，历史公式按当时版本计算", () => {
  let doc = newArchive("上一期跳过", units);
  doc = addSection(doc, { name: "甲", tags: [] });
  const sectionId = doc.sections[0].id;

  const label = addMarkerEntry(
    doc,
    sectionId,
    [2024, 12, 31],
    dataMarker("label", "将军", ""),
    "标签",
  );
  doc = label.doc;
  const data = addMarkerEntry(
    doc,
    sectionId,
    [2024, 12, 31],
    dataMarker("value", "库存", "5"),
    "库存",
  );
  doc = data.doc;
  doc = saveRevision(doc, data.entryId, [2025, 1, 15], {
    title: "库存",
    body: "",
    spans: [markerSpan(dataMarker("value", "库存", ""))],
  });

  const formula = addMarkerEntry(
    doc,
    sectionId,
    [2024, 12, 31],
    calcMarker("formulaVersion", "10"),
    "历史公式",
  );
  doc = formula.doc;
  doc = saveRevision(doc, formula.entryId, [2025, 1, 15], {
    title: "历史公式",
    body: "",
    spans: [markerSpan(calcMarker("formulaVersion", "20"))],
  });
  doc = saveRevision(doc, formula.entryId, [2025, 3, 1], {
    title: "历史公式",
    body: "",
    spans: [markerSpan(calcMarker("formulaVersion", "30"))],
  });

  doc = addMarkerEntry(doc, sectionId, [2024, 12, 31], calcMarker("prevLabel", "previous(@label, 2)"), "空").doc;
  doc = addMarkerEntry(doc, sectionId, [2024, 12, 31], calcMarker("prevValue", "previous(@value, 2)"), "跳过空").doc;
  doc = addMarkerEntry(doc, sectionId, [2024, 12, 31], calcMarker("prevFormula", "previous(@formulaVersion)"), "旧公式").doc;

  const displays = displaysAt(doc, [2025, 3, 1]);
  assert.equal(displays.get("prevLabel"), "0");
  assert.equal(displays.get("prevValue"), "5");
  // 上一关键帧 2025-01-15 的旧公式结果是 20；当前快照里的公式结果已经是 30。
  assert.equal(displays.get("prevFormula"), "20");
  assert.equal(displays.get("formulaVersion"), "30");
});

test("复制板块会重映射标记 ID、公式引用和内部 scope", () => {
  let doc = newArchive("复制标记", units);
  doc = addSection(doc, { name: "甲", tags: [] });
  const sectionId = doc.sections[0].id;

  const data = addMarkerEntry(doc, sectionId, T, dataMarker("data1", "粮食", "100"), "数据");
  doc = data.doc;
  const formula = `@data1 + previous(@data1, 1)`;
  const calc = addMarkerEntry(
    doc,
    sectionId,
    T,
    calcMarker("calc1", formula, { entries: [data.entryId], sections: [sectionId] }),
    "公式",
  );
  doc = calc.doc;

  const copied = duplicateSection(doc, sectionId);
  assert.ok(copied.sectionId);
  const newSectionId = copied.sectionId;
  const copiedEntries = copied.doc.entries.filter((entry) => entry.sectionId === newSectionId);
  assert.equal(copiedEntries.length, 2);

  const copiedData = copiedEntries.find((entry) => entry.revisions[0].title === "数据");
  const copiedFormula = copiedEntries.find((entry) => entry.revisions[0].title === "公式");
  assert.ok(copiedData && copiedFormula);
  const newDataMarker = copiedData.revisions[0].spans?.find((span) => span.marker)?.marker;
  const newCalcMarker = copiedFormula.revisions[0].spans?.find((span) => span.marker)?.marker;
  assert.equal(newDataMarker?.kind, "data");
  assert.equal(newCalcMarker?.kind, "calc");
  if (!newDataMarker || newCalcMarker?.kind !== "calc") throw new Error("marker");

  assert.notEqual(newDataMarker.id, "data1");
  assert.notEqual(newCalcMarker.id, "calc1");
  assert.equal(newCalcMarker.formula, `@${newDataMarker.id} + previous(@${newDataMarker.id}, 1)`);
  assert.deepEqual(newCalcMarker.scope?.entries, [copiedData.id]);
  assert.deepEqual(newCalcMarker.scope?.sections, [newSectionId]);
});

test("复制板块会重映射标题里的标记 ID", () => {
  let doc = newArchive("复制标题标记", units);
  doc = addSection(doc, { name: "甲", tags: [] });
  const sectionId = doc.sections[0].id;
  const built = addEntry(doc, sectionId, T, {
    title: "标题",
    titleSpans: [
      { start: 0, end: 0, marker: dataMarker("titleData", "木材", "5") },
      { start: 2, end: 2, marker: calcMarker("titleCalc", "@titleData + 1") },
    ],
    body: "",
  });
  doc = built.doc;

  const copied = duplicateSection(doc, sectionId);
  assert.ok(copied.sectionId);
  const copiedEntry = copied.doc.entries.find((entry) => entry.sectionId === copied.sectionId);
  const markers =
    copiedEntry?.revisions[0].titleSpans?.flatMap((span) => (span.marker ? [span.marker] : [])) ??
    [];
  assert.equal(markers.length, 2);
  const data = markers.find((marker) => marker.kind === "data");
  const calc = markers.find((marker) => marker.kind === "calc");
  assert.ok(data && calc && calc.kind === "calc");
  assert.notEqual(data.id, "titleData");
  assert.notEqual(calc.id, "titleCalc");
  assert.equal(calc.formula, `@${data.id} + 1`);
});

test("previous() 指向当前计算标记自己，并按旧版本公式取历史值", () => {
  let doc = newArchive("自身上一期", units);
  doc = addSection(doc, { name: "甲", tags: [] });
  const sectionId = doc.sections[0].id;

  const own = addMarkerEntry(doc, sectionId, [2024, 12, 31], calcMarker("self", "10"), "自身");
  doc = own.doc;
  doc = saveRevision(doc, own.entryId, [2025, 3, 1], {
    title: "自身",
    body: "",
    spans: [markerSpan(calcMarker("self", "previous()"))],
  });

  assert.equal(displaysAt(doc, [2025, 3, 1]).get("self"), "10");
  assert.equal(validateFormulaSyntax("previous()", 3), null);
});

test("语法错误标记本身报错，引用它的标记继续传播错误", () => {
  let doc = newArchive("语法", units);
  doc = addSection(doc, { name: "甲", tags: [] });
  const sectionId = doc.sections[0].id;

  doc = addMarkerEntry(doc, sectionId, T, calcMarker("bad", "1 +"), "坏公式").doc;
  doc = addMarkerEntry(doc, sectionId, T, calcMarker("dependent", "@bad + 1"), "依赖").doc;

  const displays = evaluateMarkers(doc, { at: T, entries: markerEntriesAt(doc, T) });
  assert.equal(displays.get("bad")?.text, "#ERROR!");
  assert.equal(displays.get("bad")?.invalid, true);
  assert.equal(displays.get("dependent")?.text, "#ERROR!");
  assert.ok(validateFormulaSyntax("NO_SUCH_FN(1)", 3));
  assert.ok(validateFormulaSyntax("1 / 0", 3) === null);
});

test("带数据名的公式标记既显示计算结果，也能被 COUNT/SUM 按名称使用", () => {
  let doc = newArchive("具名公式", units);
  doc = addSection(doc, { name: "甲", tags: [] });
  const sectionId = doc.sections[0].id;

  doc = addMarkerEntry(doc, sectionId, T, dataMarker("d1", "粮", "10"), "粮").doc;
  doc = addMarkerEntry(doc, sectionId, T, dataMarker("d2", "粮", "20"), "粮").doc;
  const named = (id: string, name: string, formula: string): InlineMarker => ({
    id,
    kind: "calc",
    name,
    formula,
  });
  doc = addMarkerEntry(doc, sectionId, T, named("total", "总量", 'SUM("粮")'), "总量").doc;
  doc = addMarkerEntry(doc, sectionId, T, named("count", "总数", 'COUNT("总量")'), "总数").doc;
  doc = addMarkerEntry(doc, sectionId, T, named("double", "翻倍", 'SUM("总量") * 2'), "翻倍").doc;
  doc = addMarkerEntry(doc, sectionId, T, named("selfSum", "自环", 'SUM("自环")'), "自环").doc;

  const displays = displaysAt(doc, T);
  assert.equal(displays.get("total"), "30");
  assert.equal(displays.get("count"), "1");
  assert.equal(displays.get("double"), "60");
  assert.equal(displays.get("selfSum"), "0");
});

test("缺失引用检查只列出字符串字面量之外的 @ID", () => {
  assert.deepEqual(
    markerReferencesInFormula('SUM("粮") + @gone + previous(@gone, 1) + "@notRef"'),
    ["gone"],
  );
  assert.deepEqual(markerReferencesInFormula('COUNT("a@b") + @ok'), ["ok"]);
});

test("公式函数名自动统一为大写，字符串、数据名和引用 ID 不改写", () => {
  assert.equal(
    normalizeFormulaFunctionCase('round(sum("foo") / 2, 1) + if(true, 1, 0)'),
    'ROUND(SUM("foo") / 2, 1) + IF(true, 1, 0)',
  );
  assert.equal(normalizeFormulaFunctionCase("previous(@mAbc)"), "PREVIOUS(@mAbc)");
  assert.equal(normalizeFormulaFunctionCase('"round(1)" & INT(2.9)'), '"round(1)" & INT(2.9)');
  assert.equal(validateFormulaSyntax("int(1.5)", 3), null);
  assert.ok(validateFormulaSyntax("INT()", 3));
});
