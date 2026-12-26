// 星空档案馆 —— 档案文件读写。全部在本地，不联网。
//
// 档案只有一种形态：用户自己选位置的 `.stararchive` 文件（本质是 JSON）。
// 应用数据目录只保留 `recent.json`（最近打开过的文件路径），不存档案本体。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};

mod docx;

/// 最近打开列表最多保留多少条（超出丢掉最久没打开的）。
const RECENT_LIMIT: usize = 40;

/// 文件第一次被发现失效后，最近记录最多保留多久（7 天）。
const MISSING_RETENTION_MS: u64 = 7 * 24 * 60 * 60 * 1000;

/// 启动参数里带的存档路径（双击关联文件时由系统传入）。
static STARTUP_PATH: OnceLock<Option<String>> = OnceLock::new();

/// 最近列表的读改写串行化，避免两次保存同时落盘时互相覆盖。
static RECENT_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn recent_lock() -> &'static Mutex<()> {
    RECENT_LOCK.get_or_init(|| Mutex::new(()))
}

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

/* ---------- 最近打开列表 ---------- */

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RecentFile {
    path: String,
    name: String,
    #[serde(default)]
    updated_at: u64,
    #[serde(default)]
    opened_at: u64,
    /// 第一次发现文件不存在的时间；0 表示当前存在或尚未缺失。
    #[serde(default)]
    missing_since: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecentInfo {
    path: String,
    name: String,
    updated_at: u64,
    opened_at: u64,
    exists: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecentIndex {
    #[serde(default = "recent_version")]
    version: u32,
    #[serde(default)]
    items: Vec<RecentFile>,
}

fn recent_version() -> u32 {
    1
}

impl Default for RecentIndex {
    fn default() -> Self {
        Self {
            version: recent_version(),
            items: Vec::new(),
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// 路径比较用的归一化键：Windows 不分大小写，斜杠方向也不固定。
fn path_key(path: &str) -> String {
    path.replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

fn data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|err| format!("无法定位应用数据目录：{err}"))?;
    fs::create_dir_all(&dir).map_err(|err| format!("无法创建目录 {}：{err}", dir.display()))?;
    Ok(dir)
}

fn recent_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("recent.json"))
}

/// 读最近列表；文件缺失或损坏时当作空列表，不影响启动。
fn read_recent(app: &tauri::AppHandle) -> RecentIndex {
    let Ok(path) = recent_path(app) else {
        return RecentIndex::default();
    };
    let Ok(text) = fs::read_to_string(&path) else {
        return RecentIndex::default();
    };
    serde_json::from_str::<RecentIndex>(&text).unwrap_or_default()
}

fn write_recent(app: &tauri::AppHandle, index: &RecentIndex) -> Result<(), String> {
    let data =
        serde_json::to_string_pretty(index).map_err(|err| format!("序列化最近列表失败：{err}"))?;
    write_atomic(&recent_path(app)?, &data)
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
fn startup_path() -> Option<String> {
    STARTUP_PATH.get().cloned().flatten()
}

/// 清理已缺失超过 7 天的最近记录；返回清洗后的列表以及是否有变化。
fn retain_recent_items<F>(
    items: Vec<RecentFile>,
    now: u64,
    exists: F,
) -> (Vec<RecentFile>, bool)
where
    F: Fn(&str) -> bool,
{
    let mut kept = Vec::new();
    let mut changed = false;
    for mut item in items {
        if exists(&item.path) {
            if item.missing_since != 0 {
                item.missing_since = 0;
                changed = true;
            }
            kept.push(item);
        } else {
            if item.missing_since == 0 {
                item.missing_since = now;
                changed = true;
            }
            if now.saturating_sub(item.missing_since) >= MISSING_RETENTION_MS {
                changed = true;
            } else {
                kept.push(item);
            }
        }
    }
    (kept, changed)
}

/// 最近打开的文件，按打开时间倒序；`exists` 由当前磁盘状态实时判断。
#[tauri::command]
fn list_recent(app: tauri::AppHandle) -> Result<Vec<RecentInfo>, String> {
    let _guard = recent_lock().lock().map_err(|err| format!("锁失败：{err}"))?;
    let mut index = read_recent(&app);
    let (items, changed) =
        retain_recent_items(index.items, now_ms(), |path| Path::new(path).is_file());
    index.items = items;
    index.items.sort_by(|a, b| b.opened_at.cmp(&a.opened_at));
    if changed {
        index.version = recent_version();
        write_recent(&app, &index)?;
    }
    Ok(index
        .items
        .into_iter()
        .map(|item| RecentInfo {
            exists: Path::new(&item.path).is_file(),
            path: item.path,
            name: item.name,
            updated_at: item.updated_at,
            opened_at: item.opened_at,
        })
        .collect())
}

/// 一键移除所有文件已经不存在的最近记录；只清记录，不删文件。
#[tauri::command]
fn clear_missing_recent(app: tauri::AppHandle) -> Result<usize, String> {
    let _guard = recent_lock().lock().map_err(|err| format!("锁失败：{err}"))?;
    let mut index = read_recent(&app);
    let before = index.items.len();
    index.items.retain(|item| Path::new(&item.path).is_file());
    let removed = before - index.items.len();
    if removed > 0 {
        index.version = recent_version();
        write_recent(&app, &index)?;
    }
    Ok(removed)
}

/// 记录/刷新一个最近打开的文件（打开或保存后调用）。
#[tauri::command]
fn touch_recent(
    app: tauri::AppHandle,
    path: String,
    name: String,
    updated_at: u64,
) -> Result<(), String> {
    let path = path.trim().to_string();
    if path.is_empty() {
        return Err(String::from("路径为空"));
    }
    let name = name.trim();
    let name = if name.is_empty() { "未命名档案" } else { name };

    let _guard = recent_lock().lock().map_err(|err| format!("锁失败：{err}"))?;
    let mut index = read_recent(&app);
    let key = path_key(&path);
    index.items.retain(|item| path_key(&item.path) != key);
    index.items.insert(
        0,
        RecentFile {
            path,
            name: name.to_string(),
            updated_at,
            opened_at: now_ms(),
            missing_since: 0,
        },
    );
    index.items.truncate(RECENT_LIMIT);
    index.version = recent_version();
    write_recent(&app, &index)
}

/// 只从最近列表里删掉一条记录，**不删除文件**。
#[tauri::command]
fn remove_recent(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let key = path_key(path.trim());
    if key.is_empty() {
        return Ok(());
    }
    let _guard = recent_lock().lock().map_err(|err| format!("锁失败：{err}"))?;
    let mut index = read_recent(&app);
    index.items.retain(|item| path_key(&item.path) != key);
    write_recent(&app, &index)
}

/// 在资源管理器里选中这个文件；文件不在了就打开它所在的目录。
#[tauri::command]
fn reveal_file(path: String) -> Result<(), String> {
    let target = PathBuf::from(path.trim());
    if target.as_os_str().is_empty() {
        return Err(String::from("路径为空"));
    }

    #[cfg(target_os = "windows")]
    {
        let arg = if target.is_file() {
            format!("/select,{}", target.display())
        } else if let Some(parent) = target.parent().filter(|dir| dir.is_dir()) {
            parent.display().to_string()
        } else {
            return Err(String::from("文件或所在目录不存在"));
        };
        std::process::Command::new("explorer")
            .arg(arg)
            .spawn()
            .map(|_| ())
            .map_err(|err| format!("打开资源管理器失败：{err}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = target;
        Err(String::from("仅支持 Windows"))
    }
}

/// 用默认浏览器打开链接；只接受 http/https，避免把任意字符串交给系统执行。
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let url = url.trim();
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(String::from("只支持 http/https 链接"));
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("rundll32")
            .arg("url.dll,FileProtocolHandler")
            .arg(url)
            .spawn()
            .map(|_| ())
            .map_err(|err| format!("打开链接失败：{err}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err(String::from("仅支持 Windows"))
    }
}

/// 读取任意路径的存档文件（`.stararchive`）。
#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|err| format!("读取文件失败：{err}"))
}

/// 写回任意路径（`.stararchive`）。
#[tauri::command]
fn write_text_file(path: String, data: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    write_atomic(&target, &data)
}

/// 写二进制文件（地图导出的 PNG 等）。
#[tauri::command]
fn write_binary_file(path: String, data: Vec<u8>) -> Result<(), String> {
    let target = PathBuf::from(&path);
    fs::write(&target, data).map_err(|err| format!("写入文件失败：{err}"))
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
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            startup_path,
            list_recent,
            clear_missing_recent,
            touch_recent,
            remove_recent,
            reveal_file,
            open_url,
            read_text_file,
            write_text_file,
            write_binary_file,
            import_docx,
            export_docx
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod recent_tests {
    use super::*;

    #[test]
    fn path_key_ignores_slash_direction_case_and_trailing_separator() {
        assert_eq!(
            path_key("C:/Users/A/Note.stararchive"),
            path_key(r"C:\Users\A\Note.stararchive")
        );
        assert_eq!(path_key(r"C:\Users\A\"), path_key(r"c:\users\a"));
        assert_eq!(path_key(""), "");
    }

    #[test]
    fn recent_index_roundtrips_and_reads_missing_timestamps() {
        let index = RecentIndex {
            version: recent_version(),
            items: vec![RecentFile {
                path: r"C:\Notes\a.stararchive".into(),
                name: "档案".into(),
                updated_at: 11,
                opened_at: 22,
                missing_since: 0,
            }],
        };
        let text = serde_json::to_string(&index).unwrap();
        let parsed: RecentIndex = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed.items.len(), 1);
        assert_eq!(parsed.items[0].name, "档案");
        assert_eq!(parsed.items[0].opened_at, 22);

        // 手写/旧文件缺 openedAt 时按 0 处理，不能让整个列表失效。
        let lenient: RecentIndex = serde_json::from_str(
            r#"{"version":1,"items":[{"path":"C:\\a.stararchive","name":"b","updatedAt":3}]}"#,
        )
        .unwrap();
        assert_eq!(lenient.items[0].updated_at, 3);
        assert_eq!(lenient.items[0].opened_at, 0);
        assert_eq!(lenient.items[0].missing_since, 0);
    }

    #[test]
    fn missing_recent_items_expire_after_seven_days() {
        let now = 10_000_000_000;
        let item = |path: &str, missing_since: u64| RecentFile {
            path: path.into(),
            name: path.into(),
            updated_at: 1,
            opened_at: 1,
            missing_since,
        };
        let (kept, changed) = retain_recent_items(
            vec![
                item("exists.stararchive", 123),
                item("new-missing.stararchive", 0),
                item("old-missing.stararchive", now - MISSING_RETENTION_MS),
                item("young-missing.stararchive", now - 1000),
            ],
            now,
            |path| path == "exists.stararchive",
        );
        assert!(changed);
        let by_path: Vec<(&str, u64)> = kept
            .iter()
            .map(|entry| (entry.path.as_str(), entry.missing_since))
            .collect();
        assert_eq!(
            by_path,
            vec![
                ("exists.stararchive", 0),
                ("new-missing.stararchive", now),
                ("young-missing.stararchive", now - 1000),
            ]
        );
    }
}
