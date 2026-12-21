//! Word（.docx）导入导出。
//!
//! 导入处理文字、标题和行内图片：
//! - Heading 1 作为条目，后面的段落/列表作为正文；首个 Heading 1 之前的文字作为板块的
//!   非时间线内容（前端写入板块备注）。表格/字体/颜色/对齐等格式仍忽略。
//! - 图片不区分环绕方式，统一作为正文里的行内图片；导出时按正文位置写成 inline 图片。
//! - 导出：每个条目标题写 Heading 1，正文写 Normal；保留应用内的粗体/斜体/下划线/删除线，
//!   正文段落默认没有段前/段后间距（更接近软件内的连续文本观感）。
//!   字体、字号、行距、页面仍按 `红日堡（小红）.docx` 复刻（等线 14pt 粗体 / 等线 11pt）。

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::path::Path;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use docx_rs::*;
use serde::{Deserialize, Serialize};

const MAX_BYTES: u64 = 50 * 1024 * 1024;
const BODY_FONT: &str = "等线";
const EMPTY_TITLE: &str = "（空标题）";
/// A4 减去左右 1800 twips 页边距后的正文宽度，按 96dpi 折算成像素。
const MAX_IMAGE_WIDTH_PX: f64 = 554.0;
/// 给超长竖图留一点页内高度上限，避免图片把整页撑得无法查看。
const MAX_IMAGE_HEIGHT_PX: f64 = 900.0;
const PNG_SIGNATURE: &[u8; 8] = &[137, 80, 78, 71, 13, 10, 26, 10];

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct DocxRun {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub bold: bool,
    #[serde(default)]
    pub italic: bool,
    #[serde(default)]
    pub underline: bool,
    #[serde(default)]
    pub strike: bool,
    /// 有值时这是一个行内图片 run；`text` 为空。`data` 是 PNG data URL。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<DocxRunImage>,
}

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct DocxRunImage {
    pub data: String,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default)]
    pub name: String,
}

/// 导入时图片在正文里的插入位置；`offset` 是 UTF-16 码元偏移，和 JS 的 TextSpan 对齐。
#[derive(Serialize, Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct DocxImagePlacement {
    pub offset: usize,
    pub media_id: String,
}

/// 导入结果里附带的图片数据；同一张 Word 图片只带一次，多处引用共享。
#[derive(Serialize, Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct DocxMedia {
    pub id: String,
    pub data_url: String,
    pub name: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct DocxEntry {
    pub title: String,
    pub body: String,
    /// 行内格式片段；空数组时回退到 `body` 纯文本。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub runs: Vec<DocxRun>,
    /// 导入时正文里的图片位置；导出时由 `runs` 里的图片 run 表示。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<DocxImagePlacement>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DocxContent {
    pub entries: Vec<DocxEntry>,
    pub preface: String,
    /// 首个标题前（板块备注）里的图片。备注目前没有图片容器，前端会提示跳过。
    pub preface_images: Vec<DocxImagePlacement>,
    pub media: Vec<DocxMedia>,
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

/// 一个 Word 段落解析后的内容：文字（可能含 tab/段内换行）和相对该段落的图片位置。
#[derive(Default)]
struct ImportLine {
    text: String,
    utf16_len: usize,
    images: Vec<(usize, String)>,
}

impl ImportLine {
    fn append_text(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        self.text.push_str(text);
        self.utf16_len += text.encode_utf16().count();
    }

    fn append_run(&mut self, run: &Run, available: &HashMap<String, ImportMedia>) {
        for child in &run.children {
            match child {
                RunChild::Text(text) => self.append_text(&text.text),
                RunChild::Tab(_) | RunChild::PTab(_) => self.append_text("\t"),
                RunChild::Break(_) | RunChild::CarriageReturn(_) => self.append_text("\n"),
                RunChild::Drawing(drawing) => {
                    if let Some(DrawingData::Pic(pic)) = &drawing.data {
                        if available.contains_key(&pic.id) {
                            self.images.push((self.utf16_len, pic.id.clone()));
                        }
                    }
                }
                _ => {}
            }
        }
    }

    fn has_content(&self) -> bool {
        !self.text.trim().is_empty() || !self.images.is_empty()
    }
}

struct ImportMedia {
    data_url: String,
    name: String,
}

fn image_mime(path: &str) -> &'static str {
    let extension = Path::new(path)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "webp" => "image/webp",
        "tif" | "tiff" => "image/tiff",
        "emf" => "image/x-emf",
        "wmf" => "image/x-wmf",
        "svg" => "image/svg+xml",
        _ => "application/octet-stream",
    }
}

/// 把 `docx.images` 变成按关系 id 索引的 data URL。优先用 docx-rs 生成的 PNG 预览，
/// 这样 JPEG/GIF/TIFF 等格式在浏览器里也能稳定解码；EMF 等没有预览的保留原始字节。
fn build_import_media(docx: &Docx) -> HashMap<String, ImportMedia> {
    let mut media = HashMap::new();
    for (rid, path, image, preview) in &docx.images {
        let (bytes, mime) = if preview.0.is_empty() {
            (&image.0, image_mime(path))
        } else {
            (&preview.0, "image/png")
        };
        let name = Path::new(path)
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("image")
            .to_string();
        let data_url = format!("data:{mime};base64,{}", BASE64.encode(bytes));
        media.insert(rid.clone(), ImportMedia { data_url, name });
    }
    media
}

/// 只把 Running/Insert/MoveTo 里的内容当作正文（MoveFrom 是修订前的影子文本，跳过）。
fn paragraph_import_line(
    paragraph: &Paragraph,
    available: &HashMap<String, ImportMedia>,
) -> ImportLine {
    let mut line = ImportLine::default();
    for child in &paragraph.children {
        match child {
            ParagraphChild::Run(run) => line.append_run(run, available),
            ParagraphChild::Insert(insert) => {
                for item in &insert.children {
                    if let InsertChild::Run(run) = item {
                        line.append_run(run, available);
                    }
                }
            }
            ParagraphChild::MoveTo(move_to) => {
                for item in &move_to.children {
                    if let MoveToChild::Run(run) = item {
                        line.append_run(run, available);
                    }
                }
            }
            _ => {}
        }
    }
    line
}

/// 去掉首尾空行，保留中间空行；把每段图片的局部偏移换算成正文里的 UTF-16 偏移。
fn join_import_lines(lines: &[ImportLine]) -> (String, Vec<DocxImagePlacement>) {
    let Some(start) = lines.iter().position(ImportLine::has_content) else {
        return (String::new(), Vec::new());
    };
    let end = lines
        .iter()
        .rposition(ImportLine::has_content)
        .map(|index| index + 1)
        .unwrap_or(start);

    let selected = &lines[start..end];
    let mut text = String::new();
    let mut images = Vec::new();
    let mut utf16_total = 0usize;

    for (index, line) in selected.iter().enumerate() {
        for (offset, media_id) in &line.images {
            images.push(DocxImagePlacement {
                offset: utf16_total + *offset,
                media_id: media_id.clone(),
            });
        }
        text.push_str(&line.text);
        utf16_total += line.utf16_len;
        if index + 1 < selected.len() {
            text.push('\n');
            utf16_total += 1;
        }
    }

    (text, images)
}

/// 标题行里的图片不能留在标题里；按原顺序挪到该条目正文开头。
fn entry_with_heading_images(
    title: String,
    heading_images: Vec<String>,
    body: String,
    images: Vec<DocxImagePlacement>,
) -> DocxEntry {
    let mut all_images: Vec<DocxImagePlacement> = heading_images
        .into_iter()
        .map(|media_id| DocxImagePlacement {
            offset: 0,
            media_id,
        })
        .collect();
    all_images.extend(images);
    DocxEntry {
        title,
        body,
        runs: Vec::new(),
        images: all_images,
    }
}

pub fn read_content(path: &str) -> Result<DocxContent, String> {
    let meta = fs::metadata(path).map_err(|err| format!("读取文件失败：{err}"))?;
    if meta.len() > MAX_BYTES {
        return Err(String::from("Word 文件超过 50 MB，暂不支持"));
    }

    let bytes = fs::read(path).map_err(|err| format!("读取文件失败：{err}"))?;
    let docx = read_docx(&bytes).map_err(|err| format!("解析 Word 失败：{err}"))?;
    let mut available = build_import_media(&docx);

    let mut entries: Vec<DocxEntry> = Vec::new();
    let mut preface_lines: Vec<ImportLine> = Vec::new();
    let mut current_title: Option<String> = None;
    let mut current_heading_images: Vec<String> = Vec::new();
    let mut current_body: Vec<ImportLine> = Vec::new();
    let mut has_tables = false;

    for child in &docx.document.children {
        match child {
            DocumentChild::Paragraph(paragraph) => {
                let line = paragraph_import_line(paragraph, &available);
                if is_heading1(paragraph) {
                    if let Some(title) = current_title.take() {
                        let (body, images) = join_import_lines(&current_body);
                        let heading_images = std::mem::take(&mut current_heading_images);
                        entries.push(entry_with_heading_images(
                            title,
                            heading_images,
                            body,
                            images,
                        ));
                        current_body.clear();
                    }
                    let title = if line.text.trim().is_empty() {
                        String::from(EMPTY_TITLE)
                    } else {
                        line.text.trim().to_string()
                    };
                    current_title = Some(title);
                    current_heading_images = line
                        .images
                        .into_iter()
                        .map(|(_, media_id)| media_id)
                        .collect();
                } else if current_title.is_some() {
                    current_body.push(line);
                } else {
                    preface_lines.push(line);
                }
            }
            DocumentChild::Table(_) => {
                has_tables = true;
            }
            _ => {}
        }
    }

    if let Some(title) = current_title.take() {
        let (body, images) = join_import_lines(&current_body);
        let heading_images = std::mem::take(&mut current_heading_images);
        entries.push(entry_with_heading_images(
            title,
            heading_images,
            body,
            images,
        ));
    }

    let (preface, preface_images) = join_import_lines(&preface_lines);

    let mut used_ids: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for id in preface_images
        .iter()
        .chain(entries.iter().flat_map(|entry| entry.images.iter()))
        .map(|placement| &placement.media_id)
    {
        if seen.insert(id.clone()) {
            used_ids.push(id.clone());
        }
    }
    let media: Vec<DocxMedia> = used_ids
        .into_iter()
        .filter_map(|id| {
            available.remove(&id).map(|item| DocxMedia {
                id,
                data_url: item.data_url,
                name: item.name,
            })
        })
        .collect();

    Ok(DocxContent {
        has_heading: !entries.is_empty(),
        has_images: !media.is_empty(),
        entries,
        preface,
        preface_images,
        media,
        has_tables,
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
        if run.image.is_some() {
            current.push(run.clone());
            continue;
        }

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

fn decode_png_data_url(data: &str) -> Result<Vec<u8>, String> {
    let encoded = data
        .split_once(',')
        .map(|(_, value)| value)
        .ok_or_else(|| String::from("图片数据不是有效的 data URL"))?;
    let bytes = BASE64
        .decode(encoded.trim())
        .map_err(|err| format!("图片 base64 解码失败：{err}"))?;
    if !bytes.starts_with(PNG_SIGNATURE) {
        return Err(String::from("Word 图片必须是 PNG 数据"));
    }
    Ok(bytes)
}

fn image_pic(image: &DocxRunImage) -> Result<Pic, String> {
    let bytes = decode_png_data_url(&image.data)?;
    let width = image.width.max(1) as f64;
    let height = image.height.max(1) as f64;
    let scale = (MAX_IMAGE_WIDTH_PX / width)
        .min(MAX_IMAGE_HEIGHT_PX / height)
        .min(1.0);
    let out_width = (width * scale).round().max(1.0) as u32;
    let out_height = (height * scale).round().max(1.0) as u32;
    Ok(Pic::new_with_dimensions(bytes, out_width, out_height))
}

/// 一段正文（对应原 `\n` 之间的一行）；`\t` 写成 Word 的 tab，图片写成 inline 图片。
fn body_paragraph(line: &[DocxRun]) -> Result<Paragraph, String> {
    let mut paragraph = Paragraph::new()
        .style("Normal")
        .line_spacing(normal_line_spacing());
    let mut has_content = false;

    for item in line {
        if let Some(image) = &item.image {
            paragraph = paragraph.add_run(Run::new().add_image(image_pic(image)?));
            has_content = true;
            continue;
        }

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
        Ok(paragraph)
    } else {
        Ok(blank_paragraph())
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
            doc = doc.add_paragraph(body_paragraph(&line)?);
        }
        doc = doc.add_paragraph(blank_paragraph());
    }

    for (index, entry) in content.entries.iter().enumerate() {
        doc = doc.add_paragraph(heading_paragraph(&entry.title));

        let runs = entry_runs(entry);
        if !runs.is_empty() {
            for line in split_runs_into_lines(&runs) {
                doc = doc.add_paragraph(body_paragraph(&line)?);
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
                    images: Vec::new(),
                },
                DocxEntry {
                    title: String::new(),
                    body: String::new(),
                    runs: Vec::new(),
                    images: Vec::new(),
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
                images: Vec::new(),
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

    #[test]
    fn exports_and_reads_inline_images_roundtrip() {
        let path = std::env::temp_dir().join(format!(
            "starry-docx-image-test-{}-{}.docx",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or_default()
        ));
        let path_text = path.to_string_lossy().to_string();
        let png_base64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAARSURBVBhXY/jPwPAfhBlgDABHygf5POQJCgAAAABJRU5ErkJggg==";

        let content = DocxExport {
            preface: String::new(),
            preface_runs: Vec::new(),
            entries: vec![DocxEntry {
                title: "图片".to_string(),
                body: "😀前后".to_string(),
                images: Vec::new(),
                runs: vec![
                    DocxRun {
                        text: "😀前".to_string(),
                        ..DocxRun::default()
                    },
                    DocxRun {
                        image: Some(DocxRunImage {
                            data: format!("data:image/png;base64,{png_base64}"),
                            width: 2,
                            height: 2,
                            name: "red.png".to_string(),
                        }),
                        ..DocxRun::default()
                    },
                    DocxRun {
                        text: "后".to_string(),
                        ..DocxRun::default()
                    },
                ],
            }],
        };

        write_content(&path_text, &content).expect("写出带图片 Word");
        let read = read_content(&path_text).expect("读回带图片 Word");
        assert_eq!(read.entries.len(), 1);
        assert_eq!(read.entries[0].body, "😀前后");
        assert_eq!(read.entries[0].images.len(), 1);
        assert_eq!(read.entries[0].images[0].offset, 3);
        assert_eq!(read.media.len(), 1);
        assert!(read.media[0].data_url.starts_with("data:image/png;base64,"));
        assert!(read.has_images);

        let _ = fs::remove_file(path);
    }

    #[test]
    fn heading_images_move_to_body_start() {
        let path = std::env::temp_dir().join(format!(
            "starry-docx-heading-image-test-{}-{}.docx",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or_default()
        ));
        let path_text = path.to_string_lossy().to_string();
        let png = BASE64
            .decode("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAARSURBVBhXY/jPwPAfhBlgDABHygf5POQJCgAAAABJRU5ErkJggg==")
            .expect("decode test png");

        let heading = Paragraph::new()
            .style("Heading1")
            .outline_lvl(0)
            .add_run(Run::new().add_image(Pic::new_with_dimensions(png, 2, 2)))
            .add_run(Run::new().add_text("带图标题"));
        let doc = Docx::new()
            .add_style(normal_style())
            .add_style(heading_style())
            .add_paragraph(heading)
            .add_paragraph(Paragraph::new().style("Normal").add_run(Run::new().add_text("正文")));
        {
            let file = File::create(&path).expect("create docx");
            doc.pack(file).expect("pack docx");
        }

        let read = read_content(&path_text).expect("read heading image docx");
        assert_eq!(read.entries.len(), 1);
        assert_eq!(read.entries[0].title, "带图标题");
        assert_eq!(read.entries[0].body, "正文");
        assert_eq!(read.entries[0].images.len(), 1);
        assert_eq!(read.entries[0].images[0].offset, 0);
        assert_eq!(read.media.len(), 1);
        assert!(read.has_images);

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
