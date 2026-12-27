import { invoke } from "@tauri-apps/api/core";

import { normalizeSpans } from "./domain/marks.ts";
import type { TextSpan } from "./domain/types.ts";

/** 一行带格式的正文片段；`text` 里可以包含换行和 tab，Rust 侧负责拆段。 */
export interface DocxRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  /** 有值时是一个行内图片 run（`text` 为空），`data` 是 PNG data URL。 */
  image?: DocxImageData;
}

export interface DocxImageData {
  data: string;
  width: number;
  height: number;
  name?: string;
}

/** 导入时图片在正文里的零宽位置；`offset` 是 UTF-16 码元，和 TextSpan 一致。 */
export interface DocxImagePlacement {
  offset: number;
  mediaId: string;
}

/** Word 文档里的图片资源；同一张图只出现一次，多个位置共享 `id`。 */
export interface DocxMedia {
  id: string;
  dataUrl: string;
  name: string;
}

export interface DocxEntry {
  title: string;
  body: string;
  /** 行内格式；导入时为空，导出时由正文 + TextSpan 生成。 */
  runs?: DocxRun[];
  /** 导入时的图片位置。 */
  images?: DocxImagePlacement[];
}

/** Rust 侧解析 Word 后的中性结构。 */
export interface DocxContent {
  entries: DocxEntry[];
  /** 第一个 Heading 1 之前的文字，写入板块的「不随时间变化的内容」（备注）。 */
  preface: string;
  /** 第一个 Heading 1 之前的图片；板块备注目前没有图片容器，前端会提示跳过。 */
  prefaceImages?: DocxImagePlacement[];
  media?: DocxMedia[];
  hasHeading: boolean;
  hasTables: boolean;
  hasImages: boolean;
}

export interface DocxExportContent {
  preface: string;
  prefaceRuns?: DocxRun[];
  entries: DocxEntry[];
}

/**
 * 把「纯文本 + TextSpan」转成 Word 导出用的带格式片段。
 * 片段里的文本拼接起来必须等于传入的 text；空文本返回空数组。
 * `images` 提供 imageId → 图片数据时，图片位置会生成 image run（按正文顺序插入）。
 * `markerTexts` 提供 markerId → 当前显示文字时，行内数据/计算标记会按结果写入正文。
 */
export function textRuns(
  text: string,
  spans: readonly TextSpan[] | undefined,
  images?: ReadonlyMap<string, DocxImageData>,
  markerTexts?: ReadonlyMap<string, string>,
): DocxRun[] {
  const normalized = normalizeSpans(text.length, spans);
  if (!text && normalized.length === 0) return [];
  const runs: DocxRun[] = [];
  const styleOf = (span: TextSpan): Pick<DocxRun, "bold" | "italic" | "underline" | "strike"> => ({
    bold: span.bold,
    italic: span.italic,
    underline: span.underline,
    strike: span.strike,
  });

  const push = (
    part: string,
    style: Pick<DocxRun, "bold" | "italic" | "underline" | "strike">,
  ): void => {
    if (!part) return;

    const previous = runs[runs.length - 1];
    if (
      previous &&
      !previous.image &&
      previous.bold === style.bold &&
      previous.italic === style.italic &&
      previous.underline === style.underline &&
      previous.strike === style.strike
    ) {
      previous.text += part;
      return;
    }

    const run: DocxRun = { text: part };
    if (style.bold) run.bold = true;
    if (style.italic) run.italic = true;
    if (style.underline) run.underline = true;
    if (style.strike) run.strike = true;
    runs.push(run);
  };

  let cursor = 0;
  for (const span of normalized) {
    push(text.slice(cursor, span.start), {});
    if (span.imageId) {
      const image = images?.get(span.imageId);
      if (image) runs.push({ text: "", image });
      cursor = span.end;
      continue;
    }
    if (span.marker) {
      const fallback =
        span.marker.kind === "data"
          ? span.marker.value.trim() || span.marker.name.trim() || "数据标记"
          : "#ERROR!";
      push(markerTexts?.get(span.marker.id) ?? fallback, {});
      cursor = span.end;
      continue;
    }
    push(text.slice(span.start, span.end), styleOf(span));
    cursor = span.end;
  }
  push(text.slice(cursor), {});

  return runs;
}

export function importDocxFile(path: string): Promise<DocxContent> {
  return invoke<DocxContent>("import_docx", { path });
}

export function exportDocxFile(path: string, content: DocxExportContent): Promise<void> {
  return invoke("export_docx", { path, content });
}
