import test from "node:test";
import assert from "node:assert/strict";

import { normalizeSpans, spansEqual } from "./marks.ts";

test("归一化按边界拆开重叠片段，并合并相同格式", () => {
  const spans = normalizeSpans(10, [
    { start: 0, end: 5, bold: true },
    { start: 3, end: 8, italic: true },
  ]);

  assert.deepEqual(spans, [
    { start: 0, end: 3, bold: true },
    { start: 3, end: 5, bold: true, italic: true },
    { start: 5, end: 8, italic: true },
  ]);
});

test("非法/越界区间被裁剪或丢弃，纯文本片段不保留", () => {
  const spans = normalizeSpans(6, [
    { start: -3, end: 2, bold: true },
    { start: 4, end: 99, underline: true },
    { start: 2, end: 2, italic: true },
    { start: 1, end: 3 },
  ]);

  assert.deepEqual(spans, [
    { start: 0, end: 2, bold: true },
    { start: 4, end: 6, underline: true },
  ]);
});

test("相邻同格式片段合并，空正文没有片段", () => {
  assert.deepEqual(
    normalizeSpans(5, [
      { start: 0, end: 2, bold: true },
      { start: 2, end: 5, bold: true },
    ]),
    [{ start: 0, end: 5, bold: true }],
  );
  assert.deepEqual(normalizeSpans(0, [{ start: 0, end: 1, bold: true }]), []);
});

test("纯链接片段也会保留；不同目标不合并", () => {
  assert.deepEqual(
    normalizeSpans(6, [
      { start: 0, end: 2, sectionId: "sec-a" },
      { start: 2, end: 4, sectionId: "sec-a" },
      { start: 4, end: 6, sectionId: "sec-b" },
    ]),
    [
      { start: 0, end: 4, sectionId: "sec-a" },
      { start: 4, end: 6, sectionId: "sec-b" },
    ],
  );
});

test("链接和格式重叠时按边界拆开，链接属性跟着走", () => {
  assert.deepEqual(
    normalizeSpans(6, [
      { start: 0, end: 4, sectionId: "sec-a" },
      { start: 2, end: 6, bold: true },
    ]),
    [
      { start: 0, end: 2, sectionId: "sec-a" },
      { start: 2, end: 4, bold: true, sectionId: "sec-a" },
      { start: 4, end: 6, bold: true },
    ],
  );
});

test("spansEqual 比较链接目标", () => {
  assert.equal(
    spansEqual(
      [{ start: 0, end: 2, sectionId: "sec-a" }],
      [{ start: 0, end: 2, sectionId: "sec-b" }],
    ),
    false,
  );
  assert.equal(
    spansEqual(
      [{ start: 0, end: 2, sectionId: "sec-a" }],
      [{ start: 0, end: 2, sectionId: "sec-a" }],
    ),
    true,
  );
});

test("临时标签是零长度标记，会拆开它所在的格式片段", () => {
  assert.deepEqual(
    normalizeSpans(4, [
      { start: 0, end: 4, bold: true },
      { start: 2, end: 2, tag: "temporary", tagAt: [2010, 11, 1] },
    ]),
    [
      { start: 0, end: 2, bold: true },
      { start: 2, end: 2, tag: "temporary", tagAt: [2010, 11, 1] },
      { start: 2, end: 4, bold: true },
    ],
  );
});

test("空正文也能保留零长度标签；标签不参与格式合并", () => {
  assert.deepEqual(
    normalizeSpans(0, [{ start: 0, end: 0, tag: "temporary" }]),
    [{ start: 0, end: 0, tag: "temporary" }],
  );
  assert.deepEqual(
    normalizeSpans(0, [{ start: 0, end: 0, tag: "pending" }]),
    [{ start: 0, end: 0, tag: "pending" }],
  );
  assert.deepEqual(
    normalizeSpans(3, [
      { start: 0, end: 1, bold: true },
      { start: 1, end: 1, tag: "temporary" },
      { start: 1, end: 3, bold: true },
    ]),
    [
      { start: 0, end: 1, bold: true },
      { start: 1, end: 1, tag: "temporary" },
      { start: 1, end: 3, bold: true },
    ],
  );
});

test("行内图片位置保留，并切开同一段格式", () => {
  assert.deepEqual(
    normalizeSpans(4, [
      { start: 0, end: 4, bold: true },
      { start: 2, end: 2, imageId: "img-1" },
    ]),
    [
      { start: 0, end: 2, bold: true },
      { start: 2, end: 2, imageId: "img-1" },
      { start: 2, end: 4, bold: true },
    ],
  );
  assert.equal(
    spansEqual(
      [{ start: 2, end: 2, imageId: "img-1" }],
      [{ start: 2, end: 2, imageId: "img-2" }],
    ),
    false,
  );
});

test("spansEqual 比较标签与标签时间点", () => {
  assert.equal(
    spansEqual(
      [{ start: 1, end: 1, tag: "temporary", tagAt: [2020, 1, 1] }],
      [{ start: 1, end: 1, tag: "temporary", tagAt: [2020, 1, 2] }],
    ),
    false,
  );
  assert.equal(
    spansEqual(
      [{ start: 1, end: 1, tag: "temporary", tagAt: [2020, 1, 1] }],
      [{ start: 1, end: 1, tag: "temporary", tagAt: [2020, 1, 1] }],
    ),
    true,
  );
});

test("spansEqual 比较区间与全部格式", () => {
  assert.equal(
    spansEqual(
      [{ start: 0, end: 2, bold: true }],
      [{ start: 0, end: 2, bold: true }],
    ),
    true,
  );
  assert.equal(
    spansEqual(
      [{ start: 0, end: 2, bold: true }],
      [{ start: 0, end: 2, italic: true }],
    ),
    false,
  );
  assert.equal(spansEqual(undefined, []), true);
});
