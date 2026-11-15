/**
 * 存取层：Tauri 走 Rust 命令写文件，浏览器预览退化为 localStorage。
 * 上层只认 ArchiveDoc，不关心落在哪；序列化与校验在 domain/serialize.ts。
 */

import { invoke } from "@tauri-apps/api/core";

import type { ArchiveDoc } from "./domain/types.ts";
import { parseArchive, serializeArchive } from "./domain/serialize.ts";

const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** 是否跑在桌面版（Tauri）里；浏览器预览时读写和文件对话框都不可用。 */
export const isTauri = inTauri;

const INDEX_KEY = "starry-archive:index";
const docKey = (id: string) => `starry-archive:doc:${id}`;

export interface StoredArchive {
  id: string;
  name: string;
  updatedAt: number;
}

/* ---------- 浏览器预览用的索引 ---------- */

function readIndex(): StoredArchive[] {
  try {
    const raw = localStorage.getItem(INDEX_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      if (typeof item !== "object" || item === null) return [];
      const record = item as Record<string, unknown>;
      if (typeof record.id !== "string") return [];
      return [
        {
          id: record.id,
          name: typeof record.name === "string" ? record.name : "未命名档案",
          updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
        },
      ];
    });
  } catch {
    return [];
  }
}

function writeIndex(items: StoredArchive[]): void {
  localStorage.setItem(INDEX_KEY, JSON.stringify(items));
}

/* ---------- 对外接口 ---------- */

export async function listStoredArchives(): Promise<StoredArchive[]> {
  if (inTauri) {
    try {
      const list = await invoke<StoredArchive[]>("list_archives");
      return list.sort((a, b) => b.updatedAt - a.updatedAt);
    } catch (err) {
      console.error("读取档案列表失败", err);
      return [];
    }
  }
  return readIndex().sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function readArchiveDoc(id: string): Promise<ArchiveDoc | null> {
  try {
    const raw = inTauri ? await invoke<string>("read_archive", { id }) : localStorage.getItem(docKey(id));
    if (!raw) return null;
    return parseArchive(raw);
  } catch (err) {
    console.error("读取档案失败", err);
    return null;
  }
}

export async function writeArchiveDoc(doc: ArchiveDoc): Promise<void> {
  const raw = serializeArchive(doc);

  if (inTauri) {
    await invoke("write_archive", { id: doc.meta.id, data: raw });
    return;
  }

  localStorage.setItem(docKey(doc.meta.id), raw);
  const index = readIndex().filter((item) => item.id !== doc.meta.id);
  index.push({ id: doc.meta.id, name: doc.meta.name, updatedAt: doc.meta.updatedAt });
  writeIndex(index);
}

export async function removeArchiveDoc(id: string): Promise<void> {
  if (inTauri) {
    await invoke("delete_archive", { id });
    return;
  }
  localStorage.removeItem(docKey(id));
  writeIndex(readIndex().filter((item) => item.id !== id));
}

export async function archiveStorageDir(): Promise<string> {
  if (!inTauri) return "浏览器预览模式 · 数据存在 localStorage";
  try {
    return await invoke<string>("storage_dir");
  } catch (err) {
    console.error("获取存档目录失败", err);
    return "";
  }
}

/* ---------- 外部存档文件（.stararchive） ---------- */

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

/** 在资源管理器里打开存档目录。 */
export async function openArchiveFolder(): Promise<void> {
  if (!inTauri) return;
  await invoke("open_folder", { path: await archiveStorageDir() });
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
