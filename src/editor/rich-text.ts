/**
 * 富文本编辑端：把原来的 textarea 换成 contenteditable，并负责
 * 文本 ↔ 行内格式片段（TextSpan）的来回转换。
 *
 * 这一层只认识纯文本 + TextSpan，不认识链接/标签/函数；
 * 以后要加内联对象时，在 TextSpan 上扩展字段即可。
 *
 * 编辑器内部尽量用标准标签（strong/em/u/s）承载格式，
 * 这样浏览器原生的 Ctrl+B/I/U、撤销、剪贴板都能继续工作；
 * 序列化时再把 DOM 归一成不重叠的 TextSpan。
 */

import { newMarkerId, normalizeMarker, normalizeSpans } from "../domain/marks.ts";
import { compareStamps, stampKey } from "../domain/time.ts";
import {
  fallbackMarkerDisplay,
  markerErrorMessage,
  rewriteMarkerReferences,
  type MarkerDisplay,
} from "../domain/formula.ts";
import type {
  CalcMarker,
  ImageAsset,
  InlineMarker,
  InlineTagKind,
  Stamp,
  TextSpan,
} from "../domain/types.ts";

export interface RichTextValue {
  text: string;
  spans: TextSpan[];
}

/** 应用内复制标记/标签时附带的富文本载荷；其他程序仍只看到 text/plain。 */
export const RICH_TEXT_CLIPBOARD_TYPE = "application/x-starry-richtext+json";

export interface RichTextEditorOptions {
  className?: string;
  placeholder: string;
  ariaLabel: string;
  rows: number;
  value: RichTextValue;
  /** 单行模式：Enter 提交，粘贴里的换行变成空格（标题用）。 */
  singleLine?: boolean;
  /** 是否允许粗体/斜体/下划线/删除线；标题默认关闭，只保留标记和引用。 */
  allowFormatting?: boolean;
  /** 当前时间点；有它才允许插入标签，也决定标签显示「临时」还是「待更新」。 */
  tagCursor?: Stamp;
  /** 行内数据/计算标记在当前时间点的显示值（由应用层的公式引擎算好）。 */
  markers?: ReadonlyMap<string, MarkerDisplay>;
  /** 可插入正文的行内图片资产；正文里缺 imageId 位置时会补在末尾（兼容旧存档）。 */
  images?: readonly ImageAsset[];
  /** 双击行内图片时回调（通常是打开预览）。 */
  onImageClick?: (image: ImageAsset) => void;
  /** 右键「插入图片…」：编辑器保存选区后回调应用层去选文件。 */
  onPickImages?: (savedRange: Range | null, editor: RichTextEditor) => void;
  /** Ctrl+V 到图片时回调应用层去解码并插入。 */
  onPasteImages?: (
    files: File[],
    savedRange: Range | null,
    editor: RichTextEditor,
  ) => void;
  onChange: (value: RichTextValue) => void;
  onCommit?: (value: RichTextValue) => void;
  /** 粘贴了带行内标记的片段后调用；应用层借此重新计算公式显示。 */
  onMarkersPasted?: (editor: RichTextEditor) => void;
}

type FormatCommand = "bold" | "italic" | "underline" | "strike";

interface Style {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  /** 链接目标板块 id；普通文字为空。 */
  sectionId?: string;
}

interface TextRun {
  text: string;
  style: Style;
}

const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DIV",
  "DL",
  "DT",
  "FIELDSET",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "FORM",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HR",
  "LI",
  "MAIN",
  "NAV",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "TABLE",
  "UL",
]);

const editors = new WeakMap<HTMLElement, RichTextEditor>();

/* ---------- 格式片段 ↔ 样式 ---------- */

function emptyStyle(): Style {
  return { bold: false, italic: false, underline: false, strike: false };
}

function sameStyle(a: Style, b: Style): boolean {
  return (
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.strike === b.strike &&
    a.sectionId === b.sectionId
  );
}

function hasStyle(style: Style): boolean {
  return style.bold || style.italic || style.underline || style.strike || Boolean(style.sectionId);
}

function styleFromElement(element: Element, inherited: Style): Style {
  const next: Style = { ...inherited };
  const tag = element.tagName;

  if (tag === "B" || tag === "STRONG") next.bold = true;
  if (tag === "I" || tag === "EM") next.italic = true;
  if (tag === "U") next.underline = true;
  if (tag === "S" || tag === "STRIKE" || tag === "DEL") next.strike = true;

  const sectionId = (element as HTMLElement).dataset.sectionId;
  if (sectionId) next.sectionId = sectionId;

  const style = (element as HTMLElement).style;
  if (style) {
    const weight = style.fontWeight.trim();
    if (weight === "bold" || weight === "bolder" || Number(weight) >= 600) {
      next.bold = true;
    }

    const fontStyle = style.fontStyle.trim();
    if (fontStyle === "italic" || fontStyle === "oblique") next.italic = true;

    const decoration = `${style.textDecoration} ${style.textDecorationLine}`;
    if (decoration.includes("underline")) next.underline = true;
    if (decoration.includes("line-through")) next.strike = true;
  }

  return next;
}

function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ").replace(/\u200b/g, "");
}

/** 粘贴前把复制来的片段的标记 ID 换成新 ID，公式里的内部引用同步重写。 */
function parseClipboardPayload(raw: string): RichTextValue | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.text !== "string" || !Array.isArray(record.spans)) return null;
    return {
      text: record.text,
      spans: normalizeSpans(record.text.length, record.spans as TextSpan[]),
    };
  } catch {
    return null;
  }
}

function preparePastedSpans(
  spans: readonly TextSpan[],
  allowFormatting: boolean,
  allowMarkers: boolean,
): TextSpan[] {
  const mapping = new Map<string, string>();
  if (allowMarkers) {
    for (const span of spans) {
      const marker = normalizeMarker(span.marker);
      if (!marker || mapping.has(marker.id)) continue;
      mapping.set(marker.id, newMarkerId());
    }
  }

  const result: TextSpan[] = [];
  for (const span of spans) {
    if (span.imageId) continue;

    if (span.marker && allowMarkers) {
      const marker = normalizeMarker(span.marker);
      if (!marker) continue;
      const id = mapping.get(marker.id) ?? newMarkerId();
      if (marker.kind === "data") {
        result.push({
          start: span.start,
          end: span.end,
          marker: { id, kind: "data", name: marker.name, value: marker.value },
        });
      } else {
        const next: CalcMarker = {
          id,
          kind: "calc",
          name: marker.name,
          formula: rewriteMarkerReferences(marker.formula, mapping),
        };
        if (marker.scope && (marker.scope.entries.length > 0 || marker.scope.sections.length > 0)) {
          next.scope = {
            entries: [...marker.scope.entries],
            sections: [...marker.scope.sections],
          };
        }
        result.push({ start: span.start, end: span.end, marker: next });
      }
      continue;
    }

    if (span.tag && allowMarkers) {
      const tag: TextSpan = { start: span.start, end: span.end, tag: span.tag };
      if (span.tagAt) tag.tagAt = [...span.tagAt];
      result.push(tag);
      continue;
    }

    const style: TextSpan = { start: span.start, end: span.end };
    if (allowFormatting) {
      if (span.bold) style.bold = true;
      if (span.italic) style.italic = true;
      if (span.underline) style.underline = true;
      if (span.strike) style.strike = true;
    }
    if (span.sectionId) style.sectionId = span.sectionId;
    if (style.start === style.end) continue;
    if (
      !style.bold &&
      !style.italic &&
      !style.underline &&
      !style.strike &&
      !style.sectionId
    ) {
      continue;
    }
    result.push(style);
  }

  return result;
}

/** 从剪贴板里收集图片文件；截图/QQ/微信通常同时给出 items 和 files。 */
function pastedImageFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  const seen = new Set<File>();

  const add = (file: File | null): void => {
    if (!file || !file.type.startsWith("image/") || seen.has(file)) return;
    seen.add(file);
    files.push(file);
  };

  for (const item of Array.from(data.items)) {
    if (item.kind === "file") add(item.getAsFile());
  }
  if (files.length === 0) {
    for (const file of Array.from(data.files)) add(file);
  }
  return files;
}

interface TextPoint {
  node: Node;
  offset: number;
}

function countTextOutsideTags(node: Node): number {
  let total = 0;
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);

  for (let current = walker.nextNode(); current !== null; current = walker.nextNode()) {
    const text = current as Text;
    if (text.parentElement?.closest(".inline-tag, .inline-marker")) continue;
    total += text.data.length;
  }

  return total;
}

/** 只取编辑区里真正属于正文的文字（跳过标签 chip 的文字和图片）。 */
function textOutsideTags(node: Node): string {
  let total = "";
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);

  for (let current = walker.nextNode(); current !== null; current = walker.nextNode()) {
    const text = current as Text;
    if (text.parentElement?.closest(".inline-tag, .inline-marker")) continue;
    total += text.data;
  }

  return total;
}

function offsetOfPoint(root: HTMLElement, container: Node, offset: number): number | null {
  if (container !== root && !root.contains(container)) return null;

  try {
    const range = document.createRange();
    range.selectNodeContents(root);
    range.setEnd(container, offset);
    return countTextOutsideTags(range.cloneContents());
  } catch {
    return null;
  }
}

function pointAtOffset(root: HTMLElement, offset: number): TextPoint | null {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let used = 0;
  let last: TextPoint | null = null;

  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node as Text;
    if (text.parentElement?.closest(".inline-tag, .inline-marker")) continue;

    last = { node: text, offset: text.data.length };
    if (offset <= used + text.data.length) {
      return { node: text, offset: Math.max(0, offset - used) };
    }
    used += text.data.length;
  }

  if (last === null && offset <= 0) {
    return { node: root, offset: 0 };
  }
  return last;
}

/**
 * 把行内标记的插入点归一到引用/其他标记的外侧。
 *
 * 零长度标记和引用可以相邻；光标落在它们的边缘时，不能因为“起点在 .ref
 * 或 chip 里面”就拒绝插入。真正落在引用文字中间时插到引用后面，避免把标记
 * 拆进链接文字；落在已有标记内部时按偏移放到它前面/后面。
 */
function normalizeInlineInsertionRange(root: HTMLElement, source: Range): Range | null {
  if (!root.contains(source.startContainer)) return null;
  const range = source.cloneRange();
  range.collapse(true);

  const startElement =
    range.startContainer.nodeType === Node.TEXT_NODE
      ? range.startContainer.parentElement
      : range.startContainer instanceof Element
        ? range.startContainer
        : null;

  const atom = startElement?.closest<HTMLElement>(".inline-tag, .inline-marker");
  if (atom && root.contains(atom)) {
    const before = range.startOffset === 0;
    const next = document.createRange();
    if (before) next.setStartBefore(atom);
    else next.setStartAfter(atom);
    next.collapse(true);
    return next;
  }

  const link = startElement?.closest<HTMLElement>(".ref");
  if (link && root.contains(link)) {
    const caret = offsetOfPoint(root, range.startContainer, range.startOffset);
    if (caret === null) return range;

    const beforeRange = document.createRange();
    beforeRange.selectNodeContents(root);
    beforeRange.setEndBefore(link);
    const linkStart = countTextOutsideTags(beforeRange.cloneContents());

    const next = document.createRange();
    if (caret <= linkStart) next.setStartBefore(link);
    else next.setStartAfter(link);
    next.collapse(true);
    return next;
  }

  return range;
}

function rangeFromOffsets(
  root: HTMLElement,
  start: number,
  end: number,
): Range | null {
  const startPoint = pointAtOffset(root, start);
  const endPoint = pointAtOffset(root, end);

  if (!startPoint || !endPoint) return null;

  const range = document.createRange();
  range.setStart(startPoint.node, startPoint.offset);
  range.setEnd(endPoint.node, endPoint.offset);
  return range;
}

const FORMAT_TAGS = new Set(["B", "STRONG", "I", "EM", "U", "S", "STRIKE", "DEL", "FONT", "SPAN"]);

/** 清除选区里的粗体/斜体等格式，但保留 .ref 链接外壳。 */
function stripFormattingNode(node: Node): Node | null {
  if (node.nodeType === Node.TEXT_NODE) return node;
  if (node.nodeType !== Node.ELEMENT_NODE) return node;

  const element = node as HTMLElement;

  if (
    element.classList.contains("ref") ||
    element.classList.contains("inline-tag") ||
    element.classList.contains("inline-marker") ||
    element.dataset.sectionId
  ) {
    for (const child of [...element.childNodes]) {
      const cleaned = stripFormattingNode(child);
      if (!cleaned) child.remove();
      else if (cleaned !== child) element.replaceChild(cleaned, child);
    }
    return element;
  }

  if (element.tagName === "BR") return element;

  if (FORMAT_TAGS.has(element.tagName)) {
    const fragment = document.createDocumentFragment();
    for (const child of [...element.childNodes]) {
      const cleaned = stripFormattingNode(child);
      if (cleaned) fragment.append(cleaned);
    }
    return fragment;
  }

  element.removeAttribute("style");
  for (const child of [...element.childNodes]) {
    const cleaned = stripFormattingNode(child);
    if (!cleaned) child.remove();
    else if (cleaned !== child) element.replaceChild(cleaned, child);
  }
  return element;
}

/* ---------- 行内图片拖拽 ---------- */

interface ImageDropTarget {
  range: Range;
  rect: DOMRect;
}

function caretRangeAtPoint(x: number, y: number): Range | null {
  const doc = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (
      x: number,
      y: number,
    ) => { offsetNode: Node; offset: number } | null;
  };

  if (typeof doc.caretRangeFromPoint === "function") {
    return doc.caretRangeFromPoint(x, y);
  }
  const position = doc.caretPositionFromPoint?.(x, y);
  if (!position) return null;
  const range = document.createRange();
  range.setStart(position.offsetNode, position.offset);
  range.collapse(true);
  return range;
}

/** 根据鼠标位置找同一个编辑器里的落点；悬停在图片上按左右半边决定前后。 */
function imageDropTargetAt(
  root: HTMLElement,
  dragged: HTMLImageElement,
  x: number,
  y: number,
): ImageDropTarget | null {
  const hit = document.elementFromPoint(x, y);
  if (!hit) return null;

  const targetImage = hit.closest<HTMLImageElement>("img.rich-editor__inline-image");
  if (targetImage) {
    if (targetImage === dragged || !root.contains(targetImage)) return null;
    if (targetImage.closest(".inline-tag, .inline-marker, .ref")) return null;
    const rect = targetImage.getBoundingClientRect();
    const after = x > rect.left + rect.width / 2;
    const range = document.createRange();
    if (after) range.setStartAfter(targetImage);
    else range.setStartBefore(targetImage);
    range.collapse(true);
    return {
      range,
      rect: new DOMRect(after ? rect.right : rect.left, rect.top, 0, rect.height),
    };
  }

  if (hit !== root && !root.contains(hit)) return null;

  let range = caretRangeAtPoint(x, y);
  if (!range || !root.contains(range.startContainer)) {
    const box = root.getBoundingClientRect();
    if (x < box.left || x > box.right || y < box.top || y > box.bottom) return null;
    range = document.createRange();
    range.selectNodeContents(root);
    range.collapse(false);
  }

  const container =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as Element)
      : range.startContainer.parentElement;
  if (container?.closest(".inline-tag, .inline-marker, .ref")) return null;

  const box = range.getBoundingClientRect();
  const lineHeight = Number.parseFloat(getComputedStyle(root).lineHeight) || 20;
  return {
    range,
    rect:
      box.width > 0 || box.height > 0
        ? box
        : new DOMRect(x, y - lineHeight / 2, 0, lineHeight),
  };
}

function dragGhostFor(image: HTMLImageElement): HTMLElement {
  const rect = image.getBoundingClientRect();
  const ghost = image.cloneNode(true) as HTMLImageElement;
  ghost.className = "rich-editor__image-ghost";
  ghost.removeAttribute("data-image-id");
  ghost.draggable = false;
  const width = Math.min(rect.width || 80, 140);
  const height = rect.width > 0 ? (rect.height / rect.width) * width : width;
  ghost.style.width = `${width}px`;
  ghost.style.height = `${Number.isFinite(height) ? height : width}px`;
  return ghost;
}

/* ---------- 编辑器 ---------- */

export class RichTextEditor {
  readonly element: HTMLDivElement;

  private readonly options: RichTextEditorOptions;
  private readonly images = new Map<string, ImageAsset>();
  private markerDisplays: ReadonlyMap<string, MarkerDisplay>;
  private lastKey = "";
  private composing = false;
  private destroyed = false;
  private imageDragCleanup: (() => void) | null = null;

  constructor(options: RichTextEditorOptions) {
    this.options = options;
    this.markerDisplays = options.markers ?? new Map();
    for (const image of options.images ?? []) this.images.set(image.id, image);

    const element = document.createElement("div");
    element.className = `rich-editor inline-input inline-textarea ${
      options.className ?? ""
    }`.trim();
    element.contentEditable = "true";
    element.spellcheck = false;
    element.setAttribute("role", "textbox");
    element.setAttribute("aria-multiline", options.singleLine ? "false" : "true");
    element.setAttribute("aria-label", options.ariaLabel);
    element.dataset.placeholder = options.placeholder;
    element.style.minHeight = `${Math.max(1, options.rows) * 1.7}em`;

    element.addEventListener("input", () => {
      if (this.destroyed) return;
      this.reconcileSentinel();
      this.emitChange();
      this.grow();
    });
    element.addEventListener("blur", () => {
      if (this.destroyed) return;
      this.emitChange();
      this.options.onCommit?.(this.getValue());
    });
    element.addEventListener("keydown", (event) => this.handleKeyDown(event));
    element.addEventListener("beforeinput", (event) => this.handleBeforeInput(event));
    element.addEventListener("paste", (event) => this.handlePaste(event));
    element.addEventListener("copy", (event) => this.handleCopy(event));
    element.addEventListener("drop", (event) => event.preventDefault());
    element.addEventListener("compositionstart", () => {
      this.composing = true;
    });
    element.addEventListener("compositionend", () => {
      this.composing = false;
      this.emitChange();
      this.grow();
    });
    element.addEventListener("focus", () => scheduleToolbarUpdate());
    element.addEventListener("mouseup", () => scheduleToolbarUpdate());
    element.addEventListener("keyup", () => scheduleToolbarUpdate());
    element.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      const target = (event.target as Element | null)?.closest<HTMLImageElement>(
        "img.rich-editor__inline-image",
      );
      if (!target || !element.contains(target)) return;
      this.beginImageDrag(target, event);
    });

    this.element = element;
    editors.set(element, this);
    this.setValue(options.value);
  }

  getValue(): RichTextValue {
    return serialize(this.element);
  }

  setValue(value: RichTextValue): void {
    if (this.options.singleLine) {
      value = {
        text: value.text.replace(/[\r\n\t]/g, " "),
        spans: value.spans,
      };
    }
    const spans = this.withInlineImages(value);
    renderValue(
      this.element,
      value.text,
      spans,
      this.options.tagCursor,
      this.images,
      this.options.onImageClick,
      this.markerDisplays,
    );
    this.lastKey = valueKey(value.text, spans);
    this.updateEmpty(value.text, spans);
  }

  /** 旧存档的图片没有 imageId 位置；先内联到正文末尾，下一次编辑时随 spans 一起保存。 */
  private withInlineImages(value: RichTextValue): TextSpan[] {
    const spans = normalizeSpans(value.text.length, value.spans);
    const referenced = new Set(
      spans.flatMap((span) => (span.imageId ? [span.imageId] : [])),
    );
    const missing = [...this.images.values()].filter((image) => !referenced.has(image.id));
    if (missing.length === 0) return spans;
    return normalizeSpans(value.text.length, [
      ...spans,
      ...missing.map((image) => ({
        start: value.text.length,
        end: value.text.length,
        imageId: image.id,
      })),
    ]);
  }

  focus(options?: FocusOptions): void {
    this.element.focus(options);
  }

  /** 把光标放到某个标记之后并保持编辑状态；为了不打断正在编辑的位置，不滚动视口。 */
  focusAfterMarker(markerId: string): boolean {
    if (this.destroyed) return false;
    const chip = [...this.element.querySelectorAll<HTMLElement>(".inline-marker")].find(
      (item) => item.dataset.markerId === markerId,
    );
    if (!chip) return false;
    this.element.focus({ preventScroll: true });
    const range = document.createRange();
    range.setStartAfter(chip);
    range.collapse(true);
    const selection = window.getSelection();
    if (!selection) return false;
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  }

  canFormat(): boolean {
    return this.options.allowFormatting !== false;
  }

  /** 应用层重新计算公式后，就地更新本编辑器里的标记结果，不重建 DOM/选区。 */
  refreshMarkers(displays: ReadonlyMap<string, MarkerDisplay>): void {
    if (this.destroyed) return;
    this.markerDisplays = displays;
    for (const chip of this.element.querySelectorAll<HTMLElement>(".inline-marker")) {
      const marker = markerFromElement(chip);
      if (!marker) continue;
      updateMarkerChip(chip, marker, displays.get(marker.id) ?? fallbackMarkerDisplay(marker));
    }
  }

  /**
   * 复制单个原子（标记/状态标签）。临时把选区缩到该 chip 上触发 copy，
   * 再恢复原选区；复制内容走 handleCopy 的自定义剪贴板格式。
   */
  copyInlineElement(element: HTMLElement): boolean {
    if (this.destroyed || !this.element.contains(element)) return false;
    const selection = window.getSelection();
    if (!selection) return false;
    const previous = selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null;

    this.element.focus();
    const range = document.createRange();
    range.selectNode(element);
    selection.removeAllRanges();
    selection.addRange(range);

    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    }

    if (previous && previous.startContainer.isConnected) {
      selection.removeAllRanges();
      selection.addRange(previous);
    }
    return copied;
  }

  /** 右键「粘贴」拿到自定义剪贴板格式时，用它插入标记/标签片段。 */
  insertClipboardPayload(raw: string): boolean {
    if (this.destroyed) return false;
    const payload = parseClipboardPayload(raw);
    if (!payload) return false;
    return this.insertRichValue(payload);
  }

  refresh(): void {
    this.grow();
  }

  /** 当前选区在正文里的 UTF-16 偏移；选区不在本编辑器内时返回 null。 */
  getSelection(): { start: number; end: number } | null {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return null;

    const range = selection.getRangeAt(0);
    if (range.commonAncestorContainer !== this.element) {
      if (!this.element.contains(range.commonAncestorContainer)) return null;
    }

    const start = offsetOfPoint(this.element, range.startContainer, range.startOffset);
    const end = offsetOfPoint(this.element, range.endContainer, range.endOffset);
    if (start === null || end === null) return null;
    return { start, end };
  }

  /** 按偏移恢复选区（右键菜单/选择板块弹窗夺走焦点后使用）。 */
  setSelection(start: number, end: number): void {
    this.element.focus();
    const range = rangeFromOffsets(this.element, Math.min(start, end), Math.max(start, end));
    if (!range) return;

    const selection = window.getSelection();
    if (!selection) return;
    selection.removeAllRanges();
    selection.addRange(range);
  }

  /** 保存当前选区（图片按钮会打开文件对话框，选区可能丢失）。 */
  captureSelectionRange(): Range | null {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0);
    if (!this.element.contains(range.commonAncestorContainer)) return null;
    return range.cloneRange();
  }

  /** 当前编辑器是否支持插图（只有条目正文设置了应用层回调）。 */
  canInsertImage(): boolean {
    return Boolean(this.options.onPickImages);
  }

  /** 右键「插入图片…」：把当前/指定选区交给应用层打开文件选择器。 */
  pickImage(savedRange: Range | null = this.captureSelectionRange()): void {
    this.options.onPickImages?.(savedRange, this);
  }

  /** 在给定选区（或当前光标）处插入一张行内图片。 */
  insertImage(image: ImageAsset, savedRange?: Range | null): void {
    this.insertImages([image], savedRange);
  }

  /** 一次性插入多张行内图片（Ctrl+V 多图时共用一次 onChange）。 */
  insertImages(images: readonly ImageAsset[], savedRange?: Range | null): void {
    if (this.destroyed || images.length === 0) return;
    this.element.focus();

    const selection = window.getSelection();
    if (!selection) return;

    if (
      savedRange &&
      this.element.contains(savedRange.startContainer) &&
      this.element.contains(savedRange.endContainer)
    ) {
      selection.removeAllRanges();
      selection.addRange(savedRange.cloneRange());
    } else if (!this.hasSelection()) {
      this.placeCaretAtEnd();
    }

    if (selection.rangeCount === 0) return;
    for (const image of images) {
      this.images.set(image.id, image);
      const range = selection.getRangeAt(0);
      range.deleteContents();
      const node = createInlineImage(image, this.options.onImageClick);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
    }

    this.reconcileSentinel();
    this.emitChange();
    this.grow();
  }

  /** 按住行内图片拖动；松手把同一个 DOM 图片节点插入新落点，再重新序列化。 */
  private beginImageDrag(image: HTMLImageElement, event: PointerEvent): void {
    if (this.destroyed || this.imageDragCleanup) return;

    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    let started = false;
    let ghost: HTMLElement | null = null;
    let indicator: HTMLElement | null = null;
    let target: ImageDropTarget | null = null;

    const onMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return;
      if (!started) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 4) return;
        started = true;
        document.body.classList.add("is-dragging-inline-image");
        image.classList.add("is-image-drag-source");
        window.getSelection()?.removeAllRanges();
        ghost = dragGhostFor(image);
        document.body.append(ghost);
        indicator = document.createElement("div");
        indicator.className = "image-drop-indicator";
        indicator.hidden = true;
        document.body.append(indicator);
      }

      moveEvent.preventDefault();
      ghost?.style.setProperty("left", `${moveEvent.clientX + 12}px`);
      ghost?.style.setProperty("top", `${moveEvent.clientY + 12}px`);

      target = imageDropTargetAt(this.element, image, moveEvent.clientX, moveEvent.clientY);
      if (!indicator) return;
      if (!target) {
        indicator.hidden = true;
        return;
      }
      indicator.hidden = false;
      indicator.style.left = `${Math.round(target.rect.left)}px`;
      indicator.style.top = `${Math.round(target.rect.top)}px`;
      indicator.style.height = `${Math.max(18, Math.round(target.rect.height))}px`;
    };

    const finish = (commit: boolean): void => {
      if (started && commit && target) {
        target.range.insertNode(image);
        image.classList.remove("is-image-drag-source");
        const selection = window.getSelection();
        if (selection) {
          const range = document.createRange();
          range.setStartAfter(image);
          range.collapse(true);
          selection.removeAllRanges();
          selection.addRange(range);
        }
        this.reconcileSentinel();
        this.emitChange();
        this.grow();
      }
      cleanup();
    };

    const onEnd = (endEvent: PointerEvent): void => {
      if (endEvent.pointerId !== pointerId) return;
      finish(true);
    };
    const onCancel = (): void => finish(false);

    const cleanup = (): void => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      ghost?.remove();
      indicator?.remove();
      image.classList.remove("is-image-drag-source");
      document.body.classList.remove("is-dragging-inline-image");
      this.imageDragCleanup = null;
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
    this.imageDragCleanup = cleanup;
  }

  /**
   * 用当前选区创建链接。有选区时把选区文字整体包成链接；光标为空时插入 label。
   * 跨行、与已有链接相交、或 label 为空时返回 false。
   */
  insertLink(targetSectionId: string, label?: string): boolean {
    if (this.destroyed) return false;

    let range: Range | null = null;
    const currentSelection = window.getSelection();
    if (currentSelection && currentSelection.rangeCount > 0) {
      const current = currentSelection.getRangeAt(0);
      if (this.element.contains(current.commonAncestorContainer)) {
        range = current.cloneRange();
      }
    }
    if (!range) {
      this.element.focus();
      range = document.createRange();
      range.selectNodeContents(this.element);
      range.collapse(false);
    }

    const selectedText = range.toString();
    if (selectedText.includes("\n")) return false;

    const startElement =
      range.startContainer.nodeType === Node.TEXT_NODE
        ? range.startContainer.parentElement
        : range.startContainer instanceof Element
          ? range.startContainer
          : null;
    if (startElement?.closest(".ref")) return false;

    const link = document.createElement("span");
    link.className = "ref";
    link.dataset.sectionId = targetSectionId;
    link.setAttribute("role", "link");

    if (range.collapsed) {
      const text = label?.trim();
      if (!text) return false;
      link.append(document.createTextNode(text));
    } else {
      // 行内标记/状态标签是零宽原子，允许跟文字一起被包进引用；已有引用仍不允许嵌套。
      if (range.cloneContents().querySelector(".ref")) return false;
      const fragment = range.extractContents();
      link.append(fragment);
    }

    range.insertNode(link);
    range.setStartAfter(link);
    range.collapse(true);

    const selection = window.getSelection();
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }

    this.emitChange();
    this.grow();
    return true;
  }

  canInsertTag(): boolean {
    return !this.destroyed && this.options.tagCursor !== undefined;
  }

  insertTag(kind: InlineTagKind): boolean {
    const tagCursor = this.options.tagCursor;
    if (this.destroyed || !tagCursor) return false;

    const selection = window.getSelection();
    let range: Range | null = null;
    if (selection && selection.rangeCount > 0) {
      const current = selection.getRangeAt(0);
      if (current.commonAncestorContainer === this.element) {
        range = current;
      } else if (this.element.contains(current.commonAncestorContainer)) {
        range = current;
      }
    }

    if (!range) {
      this.element.focus();
      range = document.createRange();
      range.selectNodeContents(this.element);
      range.collapse(false);
    }

    const normalized = normalizeInlineInsertionRange(this.element, range);
    if (!normalized) return false;
    range = normalized;

    // 空正文末尾有一个占位 br；标签要插在它前面，否则会先多出一个空行。
    if (range.startContainer === this.element && range.startOffset > 0) {
      const before = this.element.childNodes[range.startOffset - 1];
      if (before instanceof HTMLElement && before.dataset.sentinel === "1") {
        range.setStartBefore(before);
        range.collapse(true);
      }
    }

    range.collapse(true);
    const chip = createTagChip(kind, tagCursor, tagCursor);
    range.insertNode(chip);
    range.setStartAfter(chip);
    range.collapse(true);

    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }

    this.emitChange();
    this.grow();
    return true;
  }

  removeTag(chip: HTMLElement): void {
    if (this.destroyed || !this.element.contains(chip)) return;
    chip.remove();
    this.emitChange();
    this.grow();
  }

  /** 在选区/光标处插入一个数据或计算标记；只能插在条目正文里。 */
  insertMarker(marker: InlineMarker, display?: MarkerDisplay): boolean {
    if (this.destroyed || !this.options.tagCursor) return false;
    const normalizedMarker = normalizeMarker(marker);
    if (!normalizedMarker) return false;

    const selection = window.getSelection();
    let range: Range | null = null;
    if (selection && selection.rangeCount > 0) {
      const current = selection.getRangeAt(0);
      if (this.element.contains(current.commonAncestorContainer)) range = current;
    }
    if (!range) {
      this.element.focus();
      range = document.createRange();
      range.selectNodeContents(this.element);
      range.collapse(false);
    }

    const insertionRange = normalizeInlineInsertionRange(this.element, range);
    if (!insertionRange) return false;
    range = insertionRange;

    if (range.startContainer === this.element && range.startOffset > 0) {
      const before = this.element.childNodes[range.startOffset - 1];
      if (before instanceof HTMLElement && before.dataset.sentinel === "1") {
        range.setStartBefore(before);
      }
    }

    range.collapse(true);
    const chip = createMarkerChip(
      normalizedMarker,
      display ?? fallbackMarkerDisplay(normalizedMarker),
    );
    range.insertNode(chip);
    range.setStartAfter(chip);
    range.collapse(true);

    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }

    this.emitChange();
    this.grow();
    return true;
  }

  /** 替换一个已存在标记的内容；调用方在编辑气泡关闭后负责重画公式结果。 */
  updateMarker(marker: InlineMarker): boolean {
    if (this.destroyed) return false;
    const normalized = normalizeMarker(marker);
    if (!normalized) return false;

    let changed = false;
    for (const chip of this.element.querySelectorAll<HTMLElement>(".inline-marker")) {
      if (chip.dataset.markerId !== normalized.id) continue;
      setMarkerData(chip, normalized);
      updateMarkerChip(chip, normalized, fallbackMarkerDisplay(normalized));
      changed = true;
    }
    if (!changed) return false;

    this.emitChange();
    this.grow();
    return true;
  }

  removeMarker(markerId: string): void {
    if (this.destroyed) return;
    let changed = false;
    for (const chip of [...this.element.querySelectorAll<HTMLElement>(".inline-marker")]) {
      if (chip.dataset.markerId !== markerId) continue;
      chip.remove();
      changed = true;
    }
    if (!changed) return;
    this.emitChange();
    this.grow();
  }

  getMarker(markerId: string): InlineMarker | undefined {
    for (const chip of this.element.querySelectorAll<HTMLElement>(".inline-marker")) {
      if (chip.dataset.markerId !== markerId) continue;
      return markerFromElement(chip);
    }
    return undefined;
  }

  updateLinkTarget(link: HTMLElement, targetSectionId: string): void {
    if (this.destroyed || !this.element.contains(link)) return;
    link.dataset.sectionId = targetSectionId;
    this.emitChange();
  }  removeLink(link: HTMLElement, keepText: boolean): void {
    if (this.destroyed || !this.element.contains(link)) return;

    if (keepText) {
      const parent = link.parentNode;
      if (parent) {
        while (link.firstChild) parent.insertBefore(link.firstChild, link);
      }
    }
    link.remove();
    this.emitChange();
    this.grow();
  }

  selectLink(link: HTMLElement): void {
    if (this.destroyed || !this.element.contains(link)) return;
    this.element.focus();

    const range = document.createRange();
    range.selectNodeContents(link);
    const selection = window.getSelection();
    if (!selection) return;
    selection.removeAllRanges();
    selection.addRange(range);
  }

  /** 右键菜单的粘贴入口；保留编辑器自己的换行/tab 处理。 */
  insertPlainText(text: string): void {
    if (this.destroyed || !text) return;
    this.insertText(normalizeText(text));
  }

  selectAll(): void {
    if (this.destroyed) return;
    this.element.focus();

    const range = document.createRange();
    range.selectNodeContents(this.element);
    const selection = window.getSelection();
    if (!selection) return;
    selection.removeAllRanges();
    selection.addRange(range);
  }

  destroy(): void {
    this.destroyed = true;
    this.imageDragCleanup?.();
    editors.delete(this.element);
    if (activeEditor === this) hideFormatToolbar();
  }

  format(command: FormatCommand): void {
    if (this.destroyed) return;
    this.element.focus();
    if (!this.hasSelection()) this.placeCaretAtEnd();

    try {
      document.execCommand("styleWithCSS", false, "false");
      document.execCommand(command === "strike" ? "strikeThrough" : command, false);
    } catch {
      // execCommand 在极少数 WebView 上可能不可用；此时至少不抛到界面层。
    }

    this.emitChange();
    this.grow();
    scheduleToolbarUpdate();
  }

  clearFormat(): void {
    if (this.destroyed) return;

    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return;

    const range = selection.getRangeAt(0);
    if (range.collapsed) return;
    if (!this.element.contains(range.commonAncestorContainer)) return;

    const fragment = range.extractContents();
    const cleaned = document.createDocumentFragment();
    for (const child of [...fragment.childNodes]) {
      const next = stripFormattingNode(child);
      if (next) cleaned.append(next);
    }

    const last = cleaned.lastChild;
    range.insertNode(cleaned);
    if (last) {
      range.setStartAfter(last);
      range.collapse(true);
    } else {
      range.collapse(true);
    }

    selection.removeAllRanges();
    selection.addRange(range);

    this.emitChange();
    this.grow();
    scheduleToolbarUpdate();
  }

  private hasSelection(): boolean {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return false;
    return this.element.contains(selection.getRangeAt(0).commonAncestorContainer);
  }

  private placeCaretAtEnd(): void {
    const selection = window.getSelection();
    if (!selection) return;

    const range = document.createRange();
    range.selectNodeContents(this.element);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  private emitChange(): void {
    const value = this.getValue();
    this.updateEmpty(value.text, value.spans);

    const key = valueKey(value.text, value.spans);
    if (key === this.lastKey) return;

    this.lastKey = key;
    this.options.onChange(value);
  }

  private updateEmpty(text: string, spans: TextSpan[] = []): void {
    const empty =
      text.length === 0 &&
      !spans.some((span) => span.tag || span.imageId || span.marker);
    this.element.dataset.empty = empty ? "true" : "false";
  }

  private grow(): void {
    const next = this.element.scrollHeight;
    if (next > this.element.clientHeight) {
      this.element.style.height = `${next}px`;
    }
  }

  private insertText(text: string): void {
    if (this.destroyed || text.length === 0) return;
    if (this.options.singleLine) text = text.replace(/[\r\n\t]/g, " ");
    this.element.focus();

    if (!this.hasSelection()) this.placeCaretAtEnd();

    // 换行/制表符用 Range 直接插文本节点：配合 white-space: pre-wrap 最稳，
    // 也避免浏览器生成 <div>/<br> 后序列化时把空行数算错。
    // 单行文本仍走 execCommand，保留浏览器的原生撤销。
    let inserted = false;
    if (!text.includes("\n") && !text.includes("\t")) {
      try {
        inserted = document.execCommand("insertText", false, text);
      } catch {
        inserted = false;
      }
    }
    if (!inserted) this.insertTextWithRange(text);

    this.reconcileSentinel();
    this.emitChange();
    this.grow();
  }

  /**
   * 末尾/空内容时，contenteditable 需要一个占位 `<br data-sentinel>` 才能把
   * 最后一个换行（或空行）真的显示出来，并让 Backspace 删的是换行而不是前一个字。
   * 文本不再以换行结尾时把占位移除，避免多出空白行；序列化会跳过占位。
   */
  private reconcileSentinel(): void {
    // 删除末行最后一个字符后，浏览器可能补一个无标记 <br> 作为光标占位；
    // 它只是末尾换行的显示占位，不是额外输入的换行，先清掉再统一补 sentinel。
    const contentText = textOutsideTags(this.element);
    if (contentText.length === 0 || contentText.endsWith("\n")) {
      for (let node = this.element.lastChild; node; ) {
        const previous = node.previousSibling;
        if (
          node instanceof HTMLElement &&
          node.tagName === "BR" &&
          node.dataset.sentinel !== "1"
        ) {
          node.remove();
        } else if (!(node instanceof HTMLElement && node.tagName === "BR")) {
          break;
        }
        node = previous;
      }
    }

    const text = serialize(this.element).text;
    const needsSentinel = text.length === 0 || text.endsWith("\n");
    const sentinels = [
      ...this.element.querySelectorAll<HTMLElement>(':scope > br[data-sentinel="1"]'),
    ];

    if (!needsSentinel) {
      for (const sentinel of sentinels) sentinel.remove();
      return;
    }

    let last = this.element.lastChild;
    if (
      !(
        last instanceof HTMLElement &&
        last.tagName === "BR" &&
        last.dataset.sentinel === "1"
      )
    ) {
      const sentinel = document.createElement("br");
      sentinel.dataset.sentinel = "1";
      this.element.append(sentinel);
      last = sentinel;
    }

    for (const sentinel of sentinels) {
      if (sentinel !== last) sentinel.remove();
    }
  }

  private insertTextWithRange(text: string): void {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return;

    const range = selection.getRangeAt(0);
    range.deleteContents();

    const node = document.createTextNode(text);
    range.insertNode(node);
    range.setStartAfter(node);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  private outdent(): void {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return;

    const range = selection.getRangeAt(0);
    if (!range.collapsed) return;

    const node = range.startContainer;
    if (node.nodeType !== Node.TEXT_NODE) return;

    const text = (node as Text).data;
    const before = text.slice(0, range.startOffset);
    const matched = before.match(/(\t| {1,4}|\u3000{1,4})$/);
    if (!matched) return;

    const from = range.startOffset - matched[0].length;
    range.setStart(node, from);
    range.setEnd(node, range.startOffset);
    range.deleteContents();
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);

    this.emitChange();
    this.grow();
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (this.destroyed || event.isComposing) return;

    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.altKey) {
      const key = event.key.toLowerCase();
      const plain = !event.shiftKey;
      const shortcut =
        (plain && (key === "b" || key === "i" || key === "u")) ||
        (event.shiftKey && key === "x");
      if (shortcut) {
        // 标题等禁用格式的编辑器也要吞掉浏览器默认的 Ctrl+B/I/U。
        event.preventDefault();
        if (!this.canFormat()) return;
      }

      if (plain && key === "b") {
        this.format("bold");
        return;
      }
      if (plain && key === "i") {
        this.format("italic");
        return;
      }
      if (plain && key === "u") {
        this.format("underline");
        return;
      }
      if (event.shiftKey && key === "x") {
        this.format("strike");
        return;
      }
    }

    if (
      event.key === "Tab" &&
      !this.options.singleLine &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey
    ) {
      event.preventDefault();
      if (event.shiftKey) this.outdent();
      else this.insertText("\t");
      return;
    }

    if (event.key === "Enter" && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      if (this.options.singleLine) {
        this.element.blur();
        return;
      }
      this.insertText("\n");
    }
  }

  private handleBeforeInput(event: InputEvent): void {
    if (this.destroyed || this.composing) return;
    if (event.inputType === "insertParagraph" || event.inputType === "insertLineBreak") {
      event.preventDefault();
      if (!this.options.singleLine) this.insertText("\n");
    }
  }

  private handleCopy(event: ClipboardEvent): void {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;

    const range = selection.getRangeAt(0);
    if (!this.element.contains(range.commonAncestorContainer)) return;

    const fragment = range.cloneContents();
    if (!fragment.querySelector(".inline-tag, .inline-marker")) return;
    if (!event.clipboardData) return;

    // 自定义载荷保留标记/标签/引用和格式（当前不复制图片资产，先过滤 imageId）。
    const richRoot = document.createElement("div");
    richRoot.append(fragment.cloneNode(true));
    const value = serialize(richRoot);
    const payload = {
      version: 1,
      text: value.text,
      spans: value.spans.filter((span) => !span.imageId),
    };

    for (const tag of fragment.querySelectorAll(".inline-tag, .inline-marker")) {
      tag.replaceWith(document.createTextNode(tag.textContent ?? ""));
    }
    for (const br of fragment.querySelectorAll("br")) {
      if ((br as HTMLElement).dataset.sentinel === "1") br.remove();
      else br.replaceWith(document.createTextNode("\n"));
    }

    const container = document.createElement("div");
    container.append(fragment);
    const text = container.textContent ?? "";

    if (text) event.clipboardData.setData("text/plain", text);
    try {
      event.clipboardData.setData(RICH_TEXT_CLIPBOARD_TYPE, JSON.stringify(payload));
    } catch {
      // 某些平台不接受自定义剪贴板类型时，至少保留纯文本。
    }
    event.preventDefault();
  }

  private handlePaste(event: ClipboardEvent): void {
    const data = event.clipboardData;

    const custom = data?.getData(RICH_TEXT_CLIPBOARD_TYPE) ?? "";
    if (custom && this.insertClipboardPayload(custom)) {
      event.preventDefault();
      return;
    }

    if (this.options.onPasteImages) {
      const images = pastedImageFiles(data);
      if (images.length > 0) {
        event.preventDefault();
        this.options.onPasteImages(images, this.captureSelectionRange(), this);
        return;
      }
    }

    event.preventDefault();
    let text = normalizeText(data?.getData("text/plain") ?? "");
    if (this.options.singleLine) text = text.replace(/[\r\n\t]/g, " ");
    if (!text) return;
    this.insertText(text);
  }

  private insertRichValue(payload: RichTextValue): boolean {
    if (this.destroyed) return false;
    let text = payload.text;
    if (this.options.singleLine) text = text.replace(/[\r\n\t]/g, " ");

    const spans = normalizeSpans(
      text.length,
      preparePastedSpans(
        payload.spans,
        this.canFormat(),
        this.options.tagCursor !== undefined,
      ),
    );
    if (text.length === 0 && spans.length === 0) return false;

    const holder = document.createElement("div");
    renderValue(
      holder,
      text,
      spans,
      this.options.tagCursor,
      this.images,
      this.options.onImageClick,
      this.markerDisplays,
    );
    for (const sentinel of [...holder.querySelectorAll('br[data-sentinel="1"]')]) {
      sentinel.remove();
    }

    this.element.focus();
    const selection = window.getSelection();
    if (!selection) return false;
    if (!this.hasSelection()) this.placeCaretAtEnd();
    if (selection.rangeCount === 0) return false;

    let range = selection.getRangeAt(0);
    if (!this.element.contains(range.commonAncestorContainer)) {
      this.placeCaretAtEnd();
      if (selection.rangeCount === 0) return false;
      range = selection.getRangeAt(0);
    }

    if (!range.collapsed) {
      range.deleteContents();
      range.collapse(true);
    }
    const normalized = normalizeInlineInsertionRange(this.element, range);
    if (!normalized) return false;
    range = normalized;

    const nodes = [...holder.childNodes];
    if (nodes.length === 0) return false;
    const fragment = document.createDocumentFragment();
    for (const node of nodes) fragment.append(node);
    range.insertNode(fragment);
    range.setStartAfter(nodes[nodes.length - 1]);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);

    this.reconcileSentinel();
    this.emitChange();
    this.grow();
    this.options.onMarkersPasted?.(this);
    return true;
  }
}

export function createRichTextEditor(options: RichTextEditorOptions): RichTextEditor {
  return new RichTextEditor(options);
}

/* ---------- 渲染 ---------- */

function createTagChip(
  kind: InlineTagKind,
  tagAt: Stamp | undefined,
  cursor: Stamp | undefined,
): HTMLSpanElement {
  const pending =
    kind === "pending" ||
    (tagAt !== undefined && cursor !== undefined && compareStamps(cursor, tagAt) > 0);
  const chip = document.createElement("span");
  chip.className = `inline-tag ${
    pending ? "inline-tag--pending" : "inline-tag--temporary"
  }`;
  chip.contentEditable = "false";
  chip.spellcheck = false;
  chip.draggable = false;
  chip.dataset.tag = kind;
  if (tagAt) chip.dataset.tagAt = stampKey(tagAt);
  chip.dataset.tagState = pending ? "pending" : "temporary";
  chip.setAttribute("role", "note");
  chip.setAttribute("aria-label", pending ? "待更新标签" : "临时标签");
  chip.title = pending
    ? "待更新标签"
    : "临时标签：下一个时间点及之后变为待更新";
  chip.textContent = pending ? "待更新" : "临时";
  return chip;
}

function markerFromElement(element: HTMLElement): InlineMarker | undefined {
  const raw = element.dataset.marker;
  if (!raw) return undefined;
  try {
    return normalizeMarker(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function setMarkerData(chip: HTMLElement, marker: InlineMarker): void {
  chip.dataset.markerId = marker.id;
  chip.dataset.markerKind = marker.kind;
  chip.dataset.marker = JSON.stringify(marker);
}

function createMarkerChip(
  marker: InlineMarker,
  display: MarkerDisplay | undefined,
): HTMLSpanElement {
  const resolved = display ?? fallbackMarkerDisplay(marker);
  const chip = document.createElement("span");
  chip.className = `inline-marker inline-marker--${marker.kind}`;
  if (resolved.invalid) chip.classList.add("is-invalid");
  if (resolved.error) chip.classList.add("is-error");
  chip.contentEditable = "false";
  chip.spellcheck = false;
  chip.draggable = false;
  chip.setAttribute("role", "note");
  chip.textContent = resolved.text;
  setMarkerData(chip, marker);
  updateMarkerChip(chip, marker, resolved);
  return chip;
}

function updateMarkerChip(
  chip: HTMLElement,
  marker: InlineMarker,
  display: MarkerDisplay,
): void {
  chip.textContent = display.text;
  const named = marker.name.trim().length > 0;
  chip.classList.toggle("inline-marker--data", named);
  chip.classList.toggle("inline-marker--calc", !named);
  chip.classList.toggle("is-invalid", display.invalid === true);
  chip.classList.toggle("is-error", display.error !== undefined);
  const label = named ? "具名标记" : "未命名标记";
  const error = markerErrorMessage(display.error);
  chip.title = error ? `${label}：${error}` : label;
  chip.setAttribute(
    "aria-label",
    error ? `${label}，${error}` : `${label}：${display.text}`,
  );
}

function createInlineImage(
  image: ImageAsset,
  onImageClick?: (image: ImageAsset) => void,
): HTMLImageElement {
  const img = document.createElement("img");
  img.className = "rich-editor__inline-image";
  img.dataset.imageId = image.id;
  img.src = image.data;
  img.alt = image.name;
  img.title = `${image.name}（${image.width} × ${image.height}） · 拖拽调整位置，双击查看大图`;
  img.width = image.width;
  img.height = image.height;
  img.loading = "lazy";
  img.decoding = "async";
  img.draggable = false;
  img.contentEditable = "false";
  if (onImageClick) {
    img.addEventListener("dblclick", (event) => {
      event.preventDefault();
      event.stopPropagation();
      onImageClick(image);
    });
  }
  return img;
}

function parseTagAt(value: string | undefined): Stamp | undefined {
  if (!value) return undefined;
  const parts = value.split("-").map(Number);
  if (parts.length === 0 || parts.some((part) => !Number.isFinite(part))) {
    return undefined;
  }
  return parts;
}

function renderValue(
  root: HTMLElement,
  text: string,
  spans: TextSpan[],
  tagCursor?: Stamp,
  images?: ReadonlyMap<string, ImageAsset>,
  onImageClick?: (image: ImageAsset) => void,
  markers?: ReadonlyMap<string, MarkerDisplay>,
): void {
  root.replaceChildren();

  let cursor = 0;
  let index = 0;

  while (index < spans.length) {
    const span = spans[index];

    if (span.start > cursor) {
      root.append(document.createTextNode(text.slice(cursor, span.start)));
      cursor = span.start;
    }

    if (span.imageId) {
      if (span.start === cursor) {
        const image = images?.get(span.imageId);
        if (image) root.append(createInlineImage(image, onImageClick));
      }
      index += 1;
      continue;
    }

    if (span.tag) {
      if (span.start === cursor) {
        root.append(createTagChip(span.tag, span.tagAt, tagCursor));
      }
      index += 1;
      continue;
    }

    if (span.marker) {
      if (span.start === cursor) {
        root.append(createMarkerChip(span.marker, markers?.get(span.marker.id)));
      }
      index += 1;
      continue;
    }

    if (!span.sectionId) {
      const segment = text.slice(span.start, span.end);
      if (segment) root.append(styledNode(segment, span));
      cursor = span.end;
      index += 1;
      continue;
    }

    // 同一个目标的相邻片段合并成一个 .ref，双击时能选中整个链接文字。
    const sectionId = span.sectionId;
    const link = document.createElement("span");
    link.className = "ref";
    link.dataset.sectionId = sectionId;
    link.setAttribute("role", "link");

    let linkCursor = span.start;
    while (
      index < spans.length &&
      spans[index].sectionId === sectionId &&
      spans[index].start === linkCursor
    ) {
      const current = spans[index];
      const segment = text.slice(current.start, current.end);
      if (segment) link.append(styledNode(segment, current));
      linkCursor = current.end;
      index += 1;
    }

    if (link.childNodes.length > 0) root.append(link);
    cursor = linkCursor;
  }

  if (cursor < text.length) {
    root.append(document.createTextNode(text.slice(cursor)));
  }

  // 空内容或末行换行时，contenteditable 需要一个占位 br 才能把光标放进去；
  // 序列化时按 data-sentinel 跳过它，不把它算成正文换行。
  if (text.length === 0 || text.endsWith("\n")) {
    const sentinel = document.createElement("br");
    sentinel.dataset.sentinel = "1";
    root.append(sentinel);
  }
}

function styledNode(text: string, span: TextSpan): Node {
  let node: Node = document.createTextNode(text);

  if (span.strike) {
    const element = document.createElement("s");
    element.append(node);
    node = element;
  }
  if (span.underline) {
    const element = document.createElement("u");
    element.append(node);
    node = element;
  }
  if (span.italic) {
    const element = document.createElement("em");
    element.append(node);
    node = element;
  }
  if (span.bold) {
    const element = document.createElement("strong");
    element.append(node);
    node = element;
  }

  return node;
}

/* ---------- 序列化 ---------- */

function serialize(root: HTMLElement): RichTextValue {
  const runs: TextRun[] = [];
  /** 零长度原子按 DOM 顺序收集；调用方/读档方会在同一正文位置上保留这个先后顺序。 */
  const atoms: TextSpan[] = [];
  let textLength = 0;
  let pendingBlockBreak = false;

  const append = (text: string, style: Style): void => {
    if (!text) return;
    const previous = runs[runs.length - 1];
    if (previous && sameStyle(previous.style, style)) previous.text += text;
    else runs.push({ text, style: { ...style } });
    textLength += text.length;
  };

  const appendNewline = (): void => {
    append("\n", emptyStyle());
  };

  const endsWithNewline = (): boolean => {
    const last = runs[runs.length - 1];
    return last !== undefined && last.text.endsWith("\n");
  };

  const ensureBreak = (): void => {
    if (runs.length > 0 && !endsWithNewline()) appendNewline();
  };

  const walk = (node: Node, inherited: Style): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (pendingBlockBreak) {
        ensureBreak();
        pendingBlockBreak = false;
      }
      append(normalizeText((node as Text).data), inherited);
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as Element;

    if ((element as HTMLElement).classList.contains("inline-tag")) {
      if (pendingBlockBreak) {
        ensureBreak();
        pendingBlockBreak = false;
      }
      const span: TextSpan = {
        start: textLength,
        end: textLength,
        tag:
          (element as HTMLElement).dataset.tag === "pending"
            ? "pending"
            : "temporary",
      };
      const tagAt = parseTagAt((element as HTMLElement).dataset.tagAt);
      if (tagAt) span.tagAt = tagAt;
      atoms.push(span);
      return;
    }

    if ((element as HTMLElement).classList.contains("inline-marker")) {
      if (pendingBlockBreak) {
        ensureBreak();
        pendingBlockBreak = false;
      }
      const marker = markerFromElement(element as HTMLElement);
      if (marker) atoms.push({ start: textLength, end: textLength, marker });
      return;
    }

    if (element.tagName === "IMG") {
      const imageId = (element as HTMLElement).dataset.imageId;
      if (imageId) {
        if (pendingBlockBreak) {
          ensureBreak();
          pendingBlockBreak = false;
        }
        atoms.push({ start: textLength, end: textLength, imageId });
      }
      return;
    }

    if (element.tagName === "BR") {
      if ((element as HTMLElement).dataset.sentinel === "1") return;
      pendingBlockBreak = false;
      appendNewline();
      return;
    }

    if (element.tagName === "SCRIPT" || element.tagName === "STYLE") return;

    const style = styleFromElement(element, inherited);

    if (BLOCK_TAGS.has(element.tagName)) {
      ensureBreak();
      pendingBlockBreak = false;

      for (const child of element.childNodes) walk(child, style);
      pendingBlockBreak = true;
      return;
    }

    if (pendingBlockBreak) {
      ensureBreak();
      pendingBlockBreak = false;
    }

    for (const child of element.childNodes) walk(child, style);
  };

  for (const child of root.childNodes) walk(child, emptyStyle());

  let text = "";
  const spans: TextSpan[] = [];

  for (const run of runs) {
    const start = text.length;
    text += run.text;
    if (!hasStyle(run.style) || run.text.length === 0) continue;

    const span: TextSpan = { start, end: text.length };
    if (run.style.bold) span.bold = true;
    if (run.style.italic) span.italic = true;
    if (run.style.underline) span.underline = true;
    if (run.style.strike) span.strike = true;
    if (run.style.sectionId) span.sectionId = run.style.sectionId;
    spans.push(span);
  }

  spans.push(...atoms);

  return { text, spans: normalizeSpans(text.length, spans) };
}

/* ---------- 工具栏 ---------- */

let toolbarElement: HTMLElement | null | undefined;
let toolbarButtons: HTMLButtonElement[] = [];
let activeEditor: RichTextEditor | null = null;
let toolbarFrame = 0;
let resizeFrame = 0;

function ensureToolbar(): HTMLElement | null {
  if (toolbarElement !== undefined) return toolbarElement;

  const element = document.querySelector<HTMLElement>("#format-toolbar");
  toolbarElement = element;
  if (!element) return null;

  toolbarButtons = [...element.querySelectorAll<HTMLButtonElement>("[data-format]")];

  // 在工具栏上按下鼠标时不要抢走正文选区。
  element.addEventListener("mousedown", (event) => event.preventDefault());
  element.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-format]");
    if (!button || !activeEditor) return;

    const format = button.dataset.format;
    if (format === "clear") activeEditor.clearFormat();
    else if (
      format === "bold" ||
      format === "italic" ||
      format === "underline" ||
      format === "strike"
    ) {
      activeEditor.format(format);
    }

    scheduleToolbarUpdate();
  });

  return element;
}

function editorOfNode(node: Node): RichTextEditor | null {
  const element =
    node.nodeType === Node.TEXT_NODE
      ? node.parentElement
      : node instanceof Element
        ? node
        : null;
  const root = element?.closest<HTMLElement>(".rich-editor");
  return root ? editors.get(root) ?? null : null;
}

/** 从任意 DOM 节点找回它所在的富文本编辑器；右键/悬停委托用。 */
export function editorFromNode(node: Node): RichTextEditor | null {
  return editorOfNode(node);
}

function editorFromSelection(): RichTextEditor | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;

  const anchorEditor = editorOfNode(selection.anchorNode ?? document.body);
  const focusEditor = editorOfNode(selection.focusNode ?? document.body);
  if (!anchorEditor || anchorEditor !== focusEditor) return null;

  // 焦点已经移到标题/菜单等地方时，不要因为旧选区还在就继续显示工具栏。
  const active = document.activeElement;
  const focusInEditor = active !== null && anchorEditor.element.contains(active);
  const focusInToolbar =
    active instanceof Element && active.closest("#format-toolbar") !== null;
  if (!focusInEditor && !focusInToolbar) return null;

  return anchorEditor;
}

function syncToolbarState(): void {
  for (const button of toolbarButtons) {
    const format = button.dataset.format;
    if (!format || format === "clear") continue;

    const command = format === "strike" ? "strikeThrough" : format;
    let active = false;
    try {
      active = document.queryCommandState(command);
    } catch {
      active = false;
    }

    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  }
}

function updateToolbar(): void {
  const editor = editorFromSelection();
  const element = ensureToolbar();
  if (!editor || !element || !editor.canFormat()) {
    hideFormatToolbar();
    return;
  }

  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) {
    hideFormatToolbar();
    return;
  }

  const range = selection.getRangeAt(0);
  let rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    const rects = range.getClientRects();
    if (rects.length > 0) rect = rects[0];
  }
  if (rect.width === 0 && rect.height === 0) {
    hideFormatToolbar();
    return;
  }

  activeEditor = editor;
  element.hidden = false;

  const toolbarRect = element.getBoundingClientRect();
  const margin = 8;

  let top = rect.top - toolbarRect.height - margin;
  if (top < margin) top = rect.bottom + margin;

  let left = rect.left + rect.width / 2 - toolbarRect.width / 2;
  left = Math.max(margin, Math.min(window.innerWidth - toolbarRect.width - margin, left));

  element.style.left = `${Math.round(left)}px`;
  element.style.top = `${Math.round(top)}px`;

  syncToolbarState();
}

function scheduleToolbarUpdate(): void {
  if (toolbarFrame !== 0) return;
  toolbarFrame = window.requestAnimationFrame(() => {
    toolbarFrame = 0;
    updateToolbar();
  });
}

/**
 * 行首原子（标签/标记）前的换行符不能被带进选区。
 * 浏览器把「行首」吸附到上一行文本节点的换行符之前，拖选行首标签时会多选一个 \n；
 * 只要选区从「紧邻原子前的最后一个换行符」开始并包含这个原子，就把起点移到换行符之后。
 */
function trimLeadingNewlineBeforeAtom(): void {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  const start = range.startContainer;
  if (start.nodeType !== Node.TEXT_NODE) return;
  const text = start as Text;
  const offset = range.startOffset;
  if (text.data[offset] !== "\n" || offset !== text.data.length - 1) return;
  const next = text.nextSibling;
  if (!(next instanceof HTMLElement)) return;
  if (!next.matches(".inline-tag, .inline-marker")) return;
  if (!next.closest(".rich-editor")?.contains(text)) return;
  if (!range.intersectsNode(next)) return;

  const adjusted = range.cloneRange();
  adjusted.setStart(text, offset + 1);
  if (adjusted.collapsed) return;
  selection.removeAllRanges();
  selection.addRange(adjusted);
}

export function hideFormatToolbar(): void {
  if (toolbarFrame !== 0) {
    window.cancelAnimationFrame(toolbarFrame);
    toolbarFrame = 0;
  }
  if (toolbarElement) toolbarElement.hidden = true;
  activeEditor = null;
}

export function refreshRichEditors(root: ParentNode): void {
  for (const element of root.querySelectorAll<HTMLElement>(".rich-editor")) {
    editors.get(element)?.refresh();
  }
}

function valueKey(text: string, spans: TextSpan[]): string {
  return JSON.stringify({ text, spans });
}

/* ---------- 全局监听 ---------- */

if (typeof document !== "undefined") {
  document.addEventListener("selectionchange", () => {
    trimLeadingNewlineBeforeAtom();
    scheduleToolbarUpdate();
  });
  document.addEventListener("focusin", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest(".rich-editor") || target.closest("#format-toolbar")) return;
    hideFormatToolbar();
  });
  window.addEventListener("scroll", hideFormatToolbar, true);
  window.addEventListener("resize", () => {
    hideFormatToolbar();
    if (resizeFrame !== 0) return;
    resizeFrame = window.requestAnimationFrame(() => {
      resizeFrame = 0;
      // 窗宽变化会让文字重新折行；只增不减的高度需要重新量一次，避免内容被裁掉。
      refreshRichEditors(document);
    });
  });
}
