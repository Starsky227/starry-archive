/**
 * 笔记的存取层。
 *
 * 在 Tauri 里跑：走 Rust 命令，把 JSON 存到 %APPDATA%\com.starsky227.archive\notes.json。
 * 在浏览器里跑（`npm run dev` 直接开网页调试 UI）：退化成 localStorage，
 * 这样还没装 Rust 也能先把界面和交互调好。
 */

import { invoke } from "@tauri-apps/api/core";

export interface Note {
  id: string;
  title: string;
  body: string;
  createdAt: number;
  updatedAt: number;
}

interface ArchiveFile {
  version: number;
  notes: Note[];
}

const ARCHIVE_VERSION = 1;
const LOCAL_KEY = "starry-archive:v1";

const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function uid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `note-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isNote(value: unknown): value is Note {
  if (typeof value !== "object" || value === null) return false;
  const note = value as Record<string, unknown>;
  return (
    typeof note.id === "string" &&
    typeof note.title === "string" &&
    typeof note.body === "string" &&
    typeof note.createdAt === "number" &&
    typeof note.updatedAt === "number"
  );
}

function parseArchive(raw: string): Note[] {
  try {
    const parsed = JSON.parse(raw) as Partial<ArchiveFile> | null;
    const notes = parsed?.notes;
    if (!Array.isArray(notes)) return [];
    return notes
      .filter(isNote)
      .map((note) => ({ ...note, title: note.title ?? "", body: note.body ?? "" }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } catch (err) {
    console.error("存档解析失败，按空存档处理", err);
    return [];
  }
}

/** 读出全部笔记；出错时返回空列表，不抛异常，避免界面白屏。 */
export async function loadNotes(): Promise<Note[]> {
  if (!inTauri) {
    return parseArchive(localStorage.getItem(LOCAL_KEY) ?? "");
  }
  try {
    return parseArchive(await invoke<string>("load_notes"));
  } catch (err) {
    console.error("读取存档失败", err);
    return [];
  }
}

/** 整份写回。调用方负责节流。 */
export async function saveNotes(notes: Note[]): Promise<void> {
  const payload: ArchiveFile = { version: ARCHIVE_VERSION, notes };
  const raw = JSON.stringify(payload, null, 2);

  if (!inTauri) {
    localStorage.setItem(LOCAL_KEY, raw);
    return;
  }
  await invoke("save_notes", { data: raw });
}

/** 存档位置，用于在侧栏底部显示。 */
export async function describeStorage(): Promise<string> {
  if (!inTauri) return "浏览器预览模式 · 数据存在 localStorage";
  try {
    return await invoke<string>("storage_path");
  } catch (err) {
    console.error("获取存档路径失败", err);
    return "";
  }
}

export function createNote(): Note {
  const now = Date.now();
  return { id: uid(), title: "", body: "", createdAt: now, updatedAt: now };
}

/** 列表里显示的标题：没写标题就取正文第一行。 */
export function displayTitle(note: Note): string {
  const title = note.title.trim();
  if (title) return title;

  const firstLine = note.body.split("\n").find((line) => line.trim().length > 0);
  if (!firstLine) return "无标题笔记";

  const text = firstLine.trim();
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

/** 列表里的摘要行。 */
export function snippet(note: Note): string {
  const text = note.body.replace(/\s+/g, " ").trim();
  if (!text) return "空白笔记";
  return text.length > 56 ? `${text.slice(0, 56)}…` : text;
}
