//! Word（.docx）导入导出。
//!
//! 导入只处理纯文本与标题：
//! - Heading 1 作为条目，后面的段落/列表作为正文；首个 Heading 1 之前的文字作为板块的
//!   非时间线内容（前端写入板块备注）。表格/图片/字体/颜色/对齐等格式全部忽略。
//! - 导出：每个条目标题写 Heading 1，正文写 Normal；保留应用内的粗体/斜体/下划线/删除线，
//!   正文段落默认没有段前/段后间距（更接近软件内的连续文本观感）。
//!   字体、字号、行距、页面仍按 `红日堡（小红）.docx` 复刻（等线 14pt 粗体 / 等线 11pt）。

use std::fs::{self, File};
use std::path::Path;

use docx_rs::*;
use serde::{Deserialize, Serialize};

const MAX_BYTES: u64 = 50 * 1024 * 1024;
const BODY_FONT: &str = "等线";
const EMPTY_TITLE: &str = "（空标题）";

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct DocxRun {
    pub text: String,
    #[serde(default)]
    pub bold: bool,
    #[serde(default)]
    pub italic: bool,
    #[serde(default)]
    pub underline: bool,
    #[serde(default)]
    pub strike: bool,
}

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct DocxEntry {
    pub title: String,
    pub body: String,
    /// 行内格式片段；空数组时回退到 `body` 纯文本。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub runs: Vec<DocxRun>,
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
    #[serde(default)]
    pub preface_runs: Vec<DocxRun>,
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
                            runs: Vec::new(),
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
            runs: Vec::new(),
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

fn normal_line_spacing() -> LineSpacing {
    // 正文默认不额外留段前/段后空白，读起来更接近软件里的连续文本。
    LineSpacing::new().before(0).after(0).line(278)
}

fn normal_style() -> Style {
    Style::new("Normal", StyleType::Paragraph)
        .name("Normal")
        .fonts(RunFonts::new().ascii(BODY_FONT).hi_ansi(BODY_FONT).east_asia(BODY_FONT))
        .size(22)
        .line_spacing(normal_line_spacing())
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

/// 给一个 Run 套上统一的字体/字号和应用内的行内格式。
fn styled_run(run: Run, style: &DocxRun) -> Run {
    let mut run = run
        .fonts(RunFonts::new().ascii(BODY_FONT).hi_ansi(BODY_FONT).east_asia(BODY_FONT))
        .size(22);

    if style.bold {
        run = run.bold();
    }
    if style.italic {
        run = run.italic();
    }
    if style.underline {
        run = run.underline("single");
    }
    if style.strike {
        run = run.strike();
    }
    run
}

fn plain_runs(text: &str) -> Vec<DocxRun> {
    if text.is_empty() {
        Vec::new()
    } else {
        vec![DocxRun {
            text: text.to_string(),
            ..DocxRun::default()
        }]
    }
}

fn entry_runs(entry: &DocxEntry) -> Vec<DocxRun> {
    if entry.runs.is_empty() {
        plain_runs(&entry.body)
    } else {
        entry.runs.clone()
    }
}

/// 把带格式的片段按 `\n` 拆成一段段正文；空行保留成空 Vec。
fn split_runs_into_lines(runs: &[DocxRun]) -> Vec<Vec<DocxRun>> {
    let mut lines: Vec<Vec<DocxRun>> = Vec::new();
    let mut current: Vec<DocxRun> = Vec::new();

    for run in runs {
        let mut first = true;
        for part in run.text.split('\n') {
            if !first {
                lines.push(std::mem::take(&mut current));
            }
            first = false;

            if !part.is_empty() {
                let mut piece = run.clone();
                piece.text = part.to_string();
                current.push(piece);
            }
        }
    }

    lines.push(current);
    lines
}

/// 一段正文（对应原 `\n` 之间的一行）；`\t` 写成 Word 的 tab。
fn body_paragraph(line: &[DocxRun]) -> Paragraph {
    let mut paragraph = Paragraph::new()
        .style("Normal")
        .line_spacing(normal_line_spacing());
    let mut has_content = false;

    for item in line {
        let mut first = true;
        for part in item.text.split('\t') {
            if !first {
                paragraph = paragraph.add_run(styled_run(Run::new().add_tab(), item));
                has_content = true;
            }
            first = false;

            if !part.is_empty() {
                paragraph =
                    paragraph.add_run(styled_run(Run::new().add_text(part.to_string()), item));
                has_content = true;
            }
        }
    }

    if has_content {
        paragraph
    } else {
        blank_paragraph()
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
        .line_spacing(normal_line_spacing())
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
        let runs = if content.preface_runs.is_empty() {
            plain_runs(preface)
        } else {
            content.preface_runs.clone()
        };
        for line in split_runs_into_lines(&runs) {
            doc = doc.add_paragraph(body_paragraph(&line));
        }
        doc = doc.add_paragraph(blank_paragraph());
    }

    for (index, entry) in content.entries.iter().enumerate() {
        doc = doc.add_paragraph(heading_paragraph(&entry.title));

        let runs = entry_runs(entry);
        if !runs.is_empty() {
            for line in split_runs_into_lines(&runs) {
                doc = doc.add_paragraph(body_paragraph(&line));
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
            preface_runs: Vec::new(),
            entries: vec![
                DocxEntry {
                    title: "标题一".to_string(),
                    body: "正文一\n\t缩进正文".to_string(),
                    runs: Vec::new(),
                },
                DocxEntry {
                    title: String::new(),
                    body: String::new(),
                    runs: Vec::new(),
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

    #[test]
    fn deserializes_camel_case_runs_payload() {
        let json = r#"{
            "preface": "前言",
            "prefaceRuns": [{ "text": "前言", "bold": true }],
            "entries": [{
                "title": "标题",
                "body": "正文",
                "runs": [{ "text": "正文", "italic": true, "underline": true }]
            }]
        }"#;

        let content: DocxExport = serde_json::from_str(json).expect("解析 runs payload");
        assert!(content.preface_runs[0].bold);
        assert!(content.entries[0].runs[0].italic);
        assert!(content.entries[0].runs[0].underline);
    }

    #[test]
    fn splits_runs_into_lines_and_keeps_styles() {        let runs = vec![
            DocxRun {
                text: "a\nb".to_string(),
                bold: true,
                ..DocxRun::default()
            },
            DocxRun {
                text: "\tc".to_string(),
                italic: true,
                ..DocxRun::default()
            },
        ];

        let lines = split_runs_into_lines(&runs);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0][0].text, "a");
        assert!(lines[0][0].bold);
        assert_eq!(lines[1][0].text, "b");
        assert!(lines[1][0].bold);
        assert_eq!(lines[1][1].text, "\tc");
        assert!(lines[1][1].italic);
    }

    #[test]
    fn export_styled_runs_keeps_text_and_layout() {
        let path = std::env::temp_dir().join(format!(
            "starry-docx-style-test-{}-{}.docx",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or_default()
        ));
        let path_text = path.to_string_lossy().to_string();

        let content = DocxExport {
            preface: String::new(),
            preface_runs: Vec::new(),
            entries: vec![DocxEntry {
                title: "格式".to_string(),
                body: "粗体\n斜体\t下划线删除线".to_string(),
                runs: vec![
                    DocxRun {
                        text: "粗体".to_string(),
                        bold: true,
                        ..DocxRun::default()
                    },
                    DocxRun {
                        text: "\n斜体".to_string(),
                        italic: true,
                        ..DocxRun::default()
                    },
                    DocxRun {
                        text: "\t下划线".to_string(),
                        underline: true,
                        ..DocxRun::default()
                    },
                    DocxRun {
                        text: "删除线".to_string(),
                        strike: true,
                        ..DocxRun::default()
                    },
                ],
            }],
        };

        write_content(&path_text, &content).expect("写出带格式 Word");
        let read = read_content(&path_text).expect("读回带格式 Word");
        assert_eq!(read.entries[0].body, "粗体\n斜体\t下划线删除线");

        let parsed = read_docx(&fs::read(&path).expect("读取导出文件")).expect("解析导出文件");
        let paragraphs: Vec<&Paragraph> = parsed
            .document
            .children
            .iter()
            .filter_map(|child| match child {
                DocumentChild::Paragraph(paragraph) => Some(paragraph.as_ref()),
                _ => None,
            })
            .collect();

        let bold_runs = paragraph_runs(paragraphs[1]);
        assert!(bold_runs[0].run_property.bold.is_some());

        let spacing = serde_json::to_value(
            paragraphs[1]
                .property
                .line_spacing
                .as_ref()
                .expect("正文段落应有行距设置"),
        )
        .expect("序列化行距");
        assert_eq!(spacing["before"], 0);
        assert_eq!(spacing["after"], 0);

        let mixed_runs = paragraph_runs(paragraphs[2]);
        assert!(mixed_runs[0].run_property.italic.is_some());
        assert!(mixed_runs[2].run_property.underline.is_some());
        assert!(mixed_runs[3].run_property.strike.is_some());

        let _ = fs::remove_file(path);
    }

    fn paragraph_runs(paragraph: &Paragraph) -> Vec<&Run> {
        paragraph
            .children
            .iter()
            .filter_map(|child| match child {
                ParagraphChild::Run(run) => Some(run.as_ref()),
                _ => None,
            })
            .collect()
    }
}
