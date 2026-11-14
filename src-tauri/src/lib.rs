// 星空档案馆 —— 笔记存档的读写全部在本地完成，不联网。
//
// 存档位置：%APPDATA%\com.starsky227.archive\notes.json
// 写入采用「先写临时文件再改名」，避免写一半断电把存档写坏。

use std::fs;
use std::io::Write;
use std::path::PathBuf;

use tauri::Manager;

/// 存档文件路径，目录不存在时自动创建。
fn archive_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|err| format!("无法定位应用数据目录：{err}"))?;
    fs::create_dir_all(&dir).map_err(|err| format!("无法创建目录 {}：{err}", dir.display()))?;
    Ok(dir.join("notes.json"))
}

/// 告诉前端存档到底存在哪里，界面上会显示出来，方便备份。
#[tauri::command]
fn storage_path(app: tauri::AppHandle) -> Result<String, String> {
    Ok(archive_file(&app)?.display().to_string())
}

/// 读取整份存档；文件还不存在时返回一份空存档。
#[tauri::command]
fn load_notes(app: tauri::AppHandle) -> Result<String, String> {
    let file = archive_file(&app)?;
    if !file.exists() {
        return Ok(String::from("{\"version\":1,\"notes\":[]}"));
    }
    fs::read_to_string(&file).map_err(|err| format!("读取存档失败：{err}"))
}

/// 原子写入整份存档。
#[tauri::command]
fn save_notes(app: tauri::AppHandle, data: String) -> Result<(), String> {
    let file = archive_file(&app)?;
    let tmp = file.with_extension("json.tmp");

    {
        let mut handle =
            fs::File::create(&tmp).map_err(|err| format!("写入临时文件失败：{err}"))?;
        handle
            .write_all(data.as_bytes())
            .map_err(|err| format!("写入临时文件失败：{err}"))?;
        handle
            .sync_all()
            .map_err(|err| format!("刷写临时文件失败：{err}"))?;
    }

    fs::rename(&tmp, &file).map_err(|err| format!("替换存档失败：{err}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            load_notes,
            save_notes,
            storage_path
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
