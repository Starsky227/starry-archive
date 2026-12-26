/**
 * 存取层：档案只以用户选定的 `.stararchive` 文件存在。
 * 应用数据目录里只记「最近打开过的路径」，不存档案本体。
 * 浏览器预览没有文件系统，最近列表为空，保存/打开由上层提示改用桌面版。
 */

import { invoke } from "@tauri-apps/api/core";

import type { ArchiveDoc } from "./domain/types.ts";
import { parseArchive, serializeArchive } from "./domain/serialize.ts";

const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** 是否跑在桌面版（Tauri）里；浏览器预览时读写和文件对话框都不可用。 */
export const isTauri = inTauri;

/** 最近打开列表里的一条；`exists` 是查询时实时判断的，缺失也留在列表里。 */
export interface RecentArchive {
  path: string;
  name: string;
  updatedAt: number;
  openedAt: number;
  exists: boolean;
}

/* ---------- 最近打开列表 ---------- */

export async function listRecentArchives(): Promise<RecentArchive[]> {
  if (!inTauri) return [];
  try {
    return await invoke<RecentArchive[]>("list_recent");
  } catch (err) {
    console.error("读取最近列表失败", err);
    return [];
  }
}

/** 打开或保存后刷新一条记录（路径大小写不同也会合并成一条）。 */
export async function touchRecentArchive(path: string, doc: ArchiveDoc): Promise<void> {
  if (!inTauri) return;
  try {
    await invoke("touch_recent", {
      path,
      name: doc.meta.name,
      updatedAt: doc.meta.updatedAt,
    });
  } catch (err) {
    // 最近列表写失败不影响档案本身，静默记日志即可。
    console.error("更新最近列表失败", err);
  }
}

/** 只从最近列表移除记录，不删除文件。 */
export async function removeRecentArchive(path: string): Promise<void> {
  if (!inTauri) return;
  try {
    await invoke("remove_recent", { path });
  } catch (err) {
    console.error("移除最近记录失败", err);
  }
}

/** 一键移除所有文件已不存在的最近记录；返回移除条数，失败返回 null。 */
export async function clearMissingRecentArchives(): Promise<number | null> {
  if (!inTauri) return 0;
  try {
    return await invoke<number>("clear_missing_recent");
  } catch (err) {
    console.error("清理失效最近记录失败", err);
    return null;
  }
}

/** 在资源管理器里选中文件；文件不在了就打开所在目录。 */
export async function revealFile(path: string): Promise<void> {
  if (!inTauri) return;
  await invoke("reveal_file", { path });
}

/** 用系统默认浏览器打开 http/https 链接。 */
export async function openExternalUrl(url: string): Promise<void> {
  if (!inTauri) {
    window.open(url, "_blank", "noopener");
    return;
  }
  await invoke("open_url", { url });
}

/* ---------- 档案文件（.stararchive） ---------- */

/** 读取任意路径的存档文件。 */
export async function readArchiveFile(path: string): Promise<ArchiveDoc | null> {
  try {
    const raw = await invoke<string>("read_text_file", { path });
    return parseArchive(raw);
  } catch (err) {
    console.error("读取存档文件失败", err);
    return null;
  }
}

/** 把文档写回任意路径（原子写由 Rust 侧保证）。 */
export async function writeArchiveFile(path: string, doc: ArchiveDoc): Promise<void> {
  await invoke("write_text_file", { path, data: serializeArchive(doc) });
}

/** 写二进制文件（地图导出的 PNG）。 */
export async function writeBinaryFile(path: string, bytes: Uint8Array): Promise<void> {
  await invoke("write_binary_file", { path, data: Array.from(bytes) });
}

/** 启动参数里带的存档路径（双击关联文件时由系统传入）。 */
export async function startupArchivePath(): Promise<string | null> {
  if (!inTauri) return null;
  try {
    return await invoke<string | null>("startup_path");
  } catch (err) {
    console.error("读取启动参数失败", err);
    return null;
  }
}
