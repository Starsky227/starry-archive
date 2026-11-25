import { invoke } from "@tauri-apps/api/core";

export interface DocxEntry {
  title: string;
  body: string;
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
  entries: DocxEntry[];
}

export function importDocxFile(path: string): Promise<DocxContent> {
  return invoke<DocxContent>("import_docx", { path });
}

export function exportDocxFile(path: string, content: DocxExportContent): Promise<void> {
  return invoke("export_docx", { path, content });
}
