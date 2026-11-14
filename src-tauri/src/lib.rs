// 星空档案馆 —— 档案文件读写。全部在本地，不联网。
//
// 每份档案一个 JSON 文件：%APPDATA%\com.starsky227.archive\archives\<id>.json
// 写入走「先写临时文件再改名」，避免写一半断电把档案写坏。

use std::fs;
use std::io::Write;
use std::path::PathBuf;

use serde::Serialize;
use tauri::Manager;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ArchiveInfo {
    id: String,
    name: String,
    updated_at: u64,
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

#[tauri::command]
fn storage_dir(app: tauri::AppHandle) -> Result<String, String> {
    Ok(archives_dir(&app)?.display().to_string())
}

/// 列出所有档案的摘要，按最后修改时间倒序。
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
    let tmp = path.with_extension("json.tmp");

    {
        let mut handle = fs::File::create(&tmp).map_err(|err| format!("写入临时文件失败：{err}"))?;
        handle
            .write_all(data.as_bytes())
            .map_err(|err| format!("写入临时文件失败：{err}"))?;
        handle
            .sync_all()
            .map_err(|err| format!("刷写临时文件失败：{err}"))?;
    }

    fs::rename(&tmp, &path).map_err(|err| format!("替换档案失败：{err}"))
}

#[tauri::command]
fn delete_archive(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let path = archive_path(&app, &id)?;
    if path.exists() {
        fs::remove_file(&path).map_err(|err| format!("删除档案失败：{err}"))?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            storage_dir,
            list_archives,
            read_archive,
            write_archive,
            delete_archive
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
