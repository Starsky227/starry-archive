//! Word（.docx）导入导出。
//!
//! 只处理纯文本与标题：
//! - 导入：Heading 1 作为条目，后面的段落/列表作为正文；首个 Heading 1 之前的文字作为板块的
//!   非时间线内容（前端写入板块备注）。表格/图片/格式全部忽略。
//! - 导出：每个条目标题写 Heading 1，正文写 Normal；字体、字号、行距、页面按
//!   `红日堡（小红）.docx` 复刻（等线 14pt 粗体 / 等线 11pt）。
//!
//! 这是 v1 的刻意取舍，富文本/表格/图片留在后续 TODO。

use std::fs::{self, File};
use std::path::Path;

use docx_rs::*;
use serde::{Deserialize, Serialize};

const MAX_BYTES: u64 = 50 * 1024 * 1024;
const BODY_FONT: &str = "等线";
const EMPTY_TITLE: &str = "（空标题）";

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DocxEntry {
    pub title: String,
    pub body: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DocxContent {
    pub entries: Vec<DocxEntry>,
    pub preface: String,
    pub has_heading: bool,
    pub has_tables: bool,
    pub has_images: bool,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DocxExport {
    #[serde(default)]
    pub preface: String,
    pub entries: Vec<DocxEntry>,
}

/* ---------- 导入 ---------- */

fn is_heading1(paragraph: &Paragraph) -> bool {
    if let Some(outline) = &paragraph.property.outline_lvl {
        if outline.v == 0 {
            return true;
        }
    }

    let Some(style) = &paragraph.property.style else {
        return false;
    };
    let value = style.val.trim().to_lowercase();
    matches!(
        value.as_str(),
        "heading1" | "heading 1" | "标题1" | "标题 1" | "h1" | "1"
    )
}

/// 去掉首尾空行，保留中间空行；返回按 `\n` 连接的文字。
fn join_lines(lines: &[String]) -> String {
    let Some(start) = lines.iter().position(|line| !line.trim().is_empty()) else {
        return String::new();
    };
    let end = lines
        .iter()
        .rposition(|line| !line.trim().is_empty())
        .map(|index| index + 1)
        .unwrap_or(start);
    lines[start..end].join("\n")
}

pub fn read_content(path: &str) -> Result<DocxContent, String> {
    let meta = fs::metadata(path).map_err(|err| format!("读取文件失败：{err}"))?;
    if meta.len() > MAX_BYTES {
        return Err(String::from("Word 文件超过 50 MB，暂不支持"));
    }

    let bytes = fs::read(path).map_err(|err| format!("读取文件失败：{err}"))?;
    let docx = read_docx(&bytes).map_err(|err| format!("解析 Word 失败：{err}"))?;

    let mut entries: Vec<DocxEntry> = Vec::new();
    let mut preface_lines: Vec<String> = Vec::new();
    let mut current_title: Option<String> = None;
    let mut current_body: Vec<String> = Vec::new();
    let mut has_tables = false;

    for child in &docx.document.children {
        match child {
            DocumentChild::Paragraph(paragraph) => {
                let text = paragraph.raw_text();
                if is_heading1(paragraph) {
                    if let Some(title) = current_title.take() {
                        entries.push(DocxEntry {
                            title,
                            body: join_lines(&current_body),
                        });
                        current_body.clear();
                    }
                    current_title = Some(if text.trim().is_empty() {
                        String::from(EMPTY_TITLE)
                    } else {
                        text.trim().to_string()
                    });
                } else if current_title.is_some() {
                    current_body.push(text);
                } else {
                    preface_lines.push(text);
                }
            }
            DocumentChild::Table(_) => {
                has_tables = true;
            }
            _ => {}
        }
    }

    if let Some(title) = current_title.take() {
        entries.push(DocxEntry {
            title,
            body: join_lines(&current_body),
        });
    }

    Ok(DocxContent {
        has_heading: !entries.is_empty(),
        entries,
        preface: join_lines(&preface_lines),
        has_tables,
        has_images: !docx.media.is_empty(),
    })
}

/* ---------- 导出 ---------- */

fn normal_style() -> Style {
    Style::new("Normal", StyleType::Paragraph)
        .name("Normal")
        .fonts(RunFonts::new().ascii(BODY_FONT).hi_ansi(BODY_FONT).east_asia(BODY_FONT))
        .size(22)
        .line_spacing(LineSpacing::new().after(160).line(278))
        .q_format(true)
}

fn heading_style() -> Style {
    Style::new("Heading1", StyleType::Paragraph)
        .name("heading 1")
        .based_on("Normal")
        .next("Normal")
        .fonts(RunFonts::new().ascii(BODY_FONT).hi_ansi(BODY_FONT).east_asia(BODY_FONT))
        .bold()
        .size(28)
        .line_spacing(LineSpacing::new().before(240).after(0).line(278))
        .outline_lvl(0)
        .q_format(true)
}

/// 一行正文：`\t` 写成 Word 的 tab；字体/字号固定。
fn body_run(line: &str) -> Run {
    let mut run = Run::new();
    let mut first = true;
    for part in line.split('\t') {
        if !first {
            run = run.add_tab();
        }
        if !part.is_empty() {
            run = run.add_text(part.to_string());
        }
        first = false;
    }
    run.fonts(RunFonts::new().ascii(BODY_FONT).hi_ansi(BODY_FONT).east_asia(BODY_FONT))
        .size(22)
}

fn normal_paragraph(line: &str) -> Paragraph {
    let paragraph = Paragraph::new()
        .style("Normal")
        .line_spacing(LineSpacing::new().after(160).line(278));
    if line.is_empty() {
        paragraph
    } else {
        paragraph.add_run(body_run(line))
    }
}

fn heading_paragraph(title: &str) -> Paragraph {
    let text = if title.trim().is_empty() {
        EMPTY_TITLE
    } else {
        title.trim()
    };

    Paragraph::new()
        .style("Heading1")
        .outline_lvl(0)
        .line_spacing(LineSpacing::new().before(240).after(0).line(278))
        .add_run(
            Run::new()
                .add_text(text.to_string())
                .bold()
                .fonts(RunFonts::new().ascii(BODY_FONT).hi_ansi(BODY_FONT).east_asia(BODY_FONT))
                .size(28),
        )
}

fn blank_paragraph() -> Paragraph {
    Paragraph::new()
        .style("Normal")
        .line_spacing(LineSpacing::new().after(160).line(278))
}

pub fn write_content(path: &str, content: &DocxExport) -> Result<(), String> {
    let mut doc = Docx::new()
        .add_style(normal_style())
        .add_style(heading_style())
        .page_size(11906, 16838)
        .page_margin(
            PageMargin::new()
                .top(1440)
                .bottom(1440)
                .left(1800)
                .right(1800),
        );

    let preface = content.preface.trim_end();
    if !preface.is_empty() {
        for line in preface.split('\n') {
            doc = doc.add_paragraph(normal_paragraph(line));
        }
        doc = doc.add_paragraph(blank_paragraph());
    }

    for (index, entry) in content.entries.iter().enumerate() {
        doc = doc.add_paragraph(heading_paragraph(&entry.title));
        if !entry.body.is_empty() {
            for line in entry.body.split('\n') {
                doc = doc.add_paragraph(normal_paragraph(line));
            }
        }
        if index + 1 < content.entries.len() {
            doc = doc.add_paragraph(blank_paragraph());
        }
    }

    let target = Path::new(path);
    let temp = target.with_file_name(format!(
        "{}.tmp-docx",
        target
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("export.docx")
    ));

    let result = (|| -> Result<(), String> {
        {
            let file = File::create(&temp).map_err(|err| format!("创建临时文件失败：{err}"))?;
            doc.pack(file)
                .map_err(|err| format!("生成 Word 失败：{err}"))?;
        }
        if target.exists() {
            fs::remove_file(target).map_err(|err| format!("替换目标文件失败：{err}"))?;
        }
        fs::rename(&temp, target).map_err(|err| format!("写入 Word 失败：{err}"))?;
        Ok(())
    })();

    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_reference_document_when_present() {
        let path = std::path::Path::new("../红日堡（小红）.docx");
        if !path.exists() {
            return;
        }

        let content = read_content(path.to_string_lossy().as_ref()).expect("读取参考文档");
        assert_eq!(content.entries.len(), 8);
        assert_eq!(content.entries[0].title, "红日堡（战争前线）");
        assert!(content.entries[0].body.contains('\t'));
        assert!(!content.has_tables);
        assert!(!content.has_images);
    }

    #[test]
    fn export_then_read_roundtrip() {
        let path = std::env::temp_dir().join(format!(
            "starry-docx-test-{}-{}.docx",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or_default()
        ));
        let path_text = path.to_string_lossy().to_string();

        let content = DocxExport {
            preface: "前言第一行\t缩进行".to_string(),
            entries: vec![
                DocxEntry {
                    title: "标题一".to_string(),
                    body: "正文一\n\t缩进正文".to_string(),
                },
                DocxEntry {
                    title: String::new(),
                    body: String::new(),
                },
            ],
        };

        write_content(&path_text, &content).expect("写出 Word");
        let read = read_content(&path_text).expect("读回 Word");

        assert_eq!(read.preface, "前言第一行\t缩进行");
        assert_eq!(read.entries.len(), 2);
        assert_eq!(read.entries[0].title, "标题一");
        assert_eq!(read.entries[0].body, "正文一\n\t缩进正文");
        assert_eq!(read.entries[1].title, EMPTY_TITLE);
        assert_eq!(read.entries[1].body, "");
        assert!(read.has_heading);

        let _ = fs::remove_file(path);
    }
}
