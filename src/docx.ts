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
}

export interface DocxEntry {
  title: string;
  body: string;
  /** 行内格式；导入时为空，导出时由正文 + TextSpan 生成。 */
  runs?: DocxRun[];
}

/** Rust 侧解析 Word 后的中性结构。 */
export interface DocxContent {
  entries: DocxEntry[];
  /** 第一个 Heading 1 之前的文字，写入板块的「不随时间变化的内容」（备注）。 */
  preface: string;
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
 */
export function textRuns(text: string, spans: readonly TextSpan[] | undefined): DocxRun[] {
  if (!text) return [];

  const normalized = normalizeSpans(text.length, spans);
  const runs: DocxRun[] = [];

  const push = (part: string, style: Omit<DocxRun, "text">): void => {
    if (!part) return;

    const previous = runs[runs.length - 1];
    if (
      previous &&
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
    push(text.slice(span.start, span.end), {
      bold: span.bold,
      italic: span.italic,
      underline: span.underline,
      strike: span.strike,
    });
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
