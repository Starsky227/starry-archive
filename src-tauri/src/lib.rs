// 星空档案馆 —— 档案文件读写。全部在本地，不联网。
//
// 每份档案一个 JSON 文件：%APPDATA%\com.starsky227.archive\archives\<id>.json
// 也可以直接读写用户选中的外部存档（.stararchive），写入走「先写临时文件再改名」。

use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::OnceLock;

use serde::Serialize;
use tauri::{Emitter, Manager};

mod docx;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ArchiveInfo {
    id: String,
    name: String,
    updated_at: u64,
}

/// 启动参数里带的存档路径（双击关联文件时由系统传入）。
static STARTUP_PATH: OnceLock<Option<String>> = OnceLock::new();

fn looks_like_archive(arg: &str) -> bool {
    if arg.starts_with('-') {
        return false;
    }
    let lower = arg.to_lowercase();
    lower.ends_with(".stararchive") || lower.ends_with(".json")
}

fn first_archive_arg<I: Iterator<Item = String>>(args: I) -> Option<String> {
    args.skip(1).find(|arg| looks_like_archive(arg))
}

fn archives_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|err| format!("无法定位应用数据目录：{err}"))?
        .join("archives");
    fs::create_dir_all(&dir).map_err(|err| format!("无法创建目录 {}：{err}", dir.display()))?;
    Ok(dir)
}

/// 只接受字母数字和 `-` `_`，避免档案 id 拼出路径穿越。
fn archive_path(app: &tauri::AppHandle, id: &str) -> Result<PathBuf, String> {
    if id.is_empty()
        || !id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err(String::from("档案 id 不合法"));
    }
    Ok(archives_dir(app)?.join(format!("{id}.json")))
}

/* ---------- 原子写 ---------- */

fn write_atomic(path: &PathBuf, data: &str) -> Result<(), String> {
    let tmp = path.with_extension("tmp-write");
    {
        let mut handle = fs::File::create(&tmp).map_err(|err| format!("写入临时文件失败：{err}"))?;
        handle
            .write_all(data.as_bytes())
            .map_err(|err| format!("写入临时文件失败：{err}"))?;
        handle
            .sync_all()
            .map_err(|err| format!("刷写临时文件失败：{err}"))?;
    }
    fs::rename(&tmp, path).map_err(|err| format!("替换文件失败：{err}"))
}

/* ---------- 命令 ---------- */

#[tauri::command]
fn storage_dir(app: tauri::AppHandle) -> Result<String, String> {
    Ok(archives_dir(&app)?.display().to_string())
}

#[tauri::command]
fn startup_path() -> Option<String> {
    STARTUP_PATH.get().cloned().flatten()
}

/// 列出所有库内存档的摘要，按最后修改时间倒序。
#[tauri::command]
fn list_archives(app: tauri::AppHandle) -> Result<Vec<ArchiveInfo>, String> {
    let dir = archives_dir(&app)?;
    let mut items: Vec<ArchiveInfo> = Vec::new();

    let paths = fs::read_dir(&dir).map_err(|err| format!("读取目录失败：{err}"))?;
    for entry in paths.flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let Some(id) = path.file_stem().and_then(|stem| stem.to_str()) else {
            continue;
        };

        let text = fs::read_to_string(&path).unwrap_or_default();
        let value: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);

        let name = value
            .pointer("/meta/name")
            .and_then(|item| item.as_str())
            .unwrap_or("未命名档案")
            .to_string();
        let updated_at = value
            .pointer("/meta/updatedAt")
            .and_then(|item| item.as_u64())
            .unwrap_or(0);

        items.push(ArchiveInfo {
            id: id.to_string(),
            name,
            updated_at,
        });
    }

    items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(items)
}

#[tauri::command]
fn read_archive(app: tauri::AppHandle, id: String) -> Result<String, String> {
    let path = archive_path(&app, &id)?;
    if !path.exists() {
        return Err(String::from("档案不存在"));
    }
    fs::read_to_string(&path).map_err(|err| format!("读取档案失败：{err}"))
}

#[tauri::command]
fn write_archive(app: tauri::AppHandle, id: String, data: String) -> Result<(), String> {
    let path = archive_path(&app, &id)?;
    write_atomic(&path, &data)
}

#[tauri::command]
fn delete_archive(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let path = archive_path(&app, &id)?;
    if path.exists() {
        fs::remove_file(&path).map_err(|err| format!("删除档案失败：{err}"))?;
    }
    Ok(())
}

/// 读取任意路径的存档文件（外部 .stararchive）。
#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|err| format!("读取文件失败：{err}"))
}

/// 写回任意路径（外部 .stararchive）。
#[tauri::command]
fn write_text_file(path: String, data: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    write_atomic(&target, &data)
}

/// 在资源管理器里打开存档目录。
#[tauri::command]
fn open_folder(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&path)
            .spawn()
            .map(|_| ())
            .map_err(|err| format!("打开目录失败：{err}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        Err(String::from("仅支持 Windows"))
    }
}

/// 读取 Word 文档，返回 Heading 1 分组的条目和首个标题前的文字。
#[tauri::command]
async fn import_docx(path: String) -> Result<docx::DocxContent, String> {
    tauri::async_runtime::spawn_blocking(move || docx::read_content(&path))
        .await
        .map_err(|err| format!("导入 Word 失败：{err}"))?
}

/// 把一个板块的当前快照写成 Word。
#[tauri::command]
async fn export_docx(path: String, content: docx::DocxExport) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || docx::write_content(&path, &content))
        .await
        .map_err(|err| format!("导出 Word 失败：{err}"))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    STARTUP_PATH.get_or_init(|| first_archive_arg(std::env::args()));

    tauri::Builder::default()
        // 单实例插件必须最先注册：再次双击存档时把路径转给已有窗口
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(path) = first_archive_arg(argv.into_iter()) {
                let _ = app.emit("open-file", path);
            }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            storage_dir,
            startup_path,
            list_archives,
            read_archive,
            write_archive,
            delete_archive,
            read_text_file,
            write_text_file,
            open_folder,
            import_docx,
            export_docx
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
