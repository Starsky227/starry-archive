import {
  createNote,
  describeStorage,
  displayTitle,
  loadNotes,
  saveNotes,
  snippet,
  type Note,
} from "./notes";

type StatusKind = "idle" | "pending" | "ok" | "error";

function must<T extends Element>(selector: string): T {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error(`页面缺少元素：${selector}`);
  return el;
}

const listEl = must<HTMLUListElement>("#note-list");
const searchEl = must<HTMLInputElement>("#search");
const countEl = must<HTMLElement>("#note-count");
const titleEl = must<HTMLInputElement>("#note-title");
const bodyEl = must<HTMLTextAreaElement>("#note-body");
const paneEl = must<HTMLElement>("#editor-pane");
const emptyEl = must<HTMLElement>("#empty-state");
const statusEl = must<HTMLElement>("#save-status");
const metaEl = must<HTMLElement>("#note-meta");
const storageEl = must<HTMLElement>("#storage-info");
const newBtn = must<HTMLButtonElement>("#btn-new");
const deleteBtn = must<HTMLButtonElement>("#btn-delete");
const dialogEl = must<HTMLDialogElement>("#confirm-dialog");
const dialogText = must<HTMLElement>("#confirm-text");
const dialogOk = must<HTMLButtonElement>("#confirm-ok");
const dialogCancel = must<HTMLButtonElement>("#confirm-cancel");

const SAVE_DELAY_MS = 500;
const MAX_RETRIES = 3;

let notes: Note[] = [];
let activeId: string | null = null;
let pendingDeleteId: string | null = null;
let saveTimer: number | undefined;
let saving = false;
let retries = 0;

/* ---------- 小工具 ---------- */

function formatDate(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) {
    return date.toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }
  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString("zh-CN", { month: "long", day: "numeric" });
  }
  return date.toLocaleDateString("zh-CN", { year: "numeric", month: "long", day: "numeric" });
}

function countChars(text: string): number {
  return text.replace(/\s/g, "").length;
}

function activeNote(): Note | undefined {
  return notes.find((note) => note.id === activeId);
}

function metaText(note: Note): string {
  return `${countChars(note.body)} 字 · 创建于 ${formatDate(note.createdAt)} · 修改于 ${formatDate(note.updatedAt)}`;
}

function setStatus(text: string, kind: StatusKind): void {
  statusEl.textContent = text;
  statusEl.dataset.kind = kind;
}

/* ---------- 保存 ---------- */

function scheduleSave(): void {
  setStatus("保存中…", "pending");
  if (saveTimer !== undefined) window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    saveTimer = undefined;
    void flush();
  }, SAVE_DELAY_MS);
}

async function flush(): Promise<void> {
  if (saveTimer !== undefined) {
    window.clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  if (saving) {
    scheduleSave();
    return;
  }

  saving = true;
  try {
    await saveNotes(notes);
    retries = 0;
    setStatus(`已保存 ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`, "ok");
  } catch (err) {
    console.error("保存失败", err);
    retries += 1;
    if (retries <= MAX_RETRIES) {
      setStatus(`保存失败，正在重试（${retries}/${MAX_RETRIES}）`, "error");
      window.setTimeout(() => {
        void flush();
      }, 1500);
    } else {
      setStatus("保存失败，请检查存档目录权限", "error");
    }
  } finally {
    saving = false;
  }
}

/* ---------- 渲染 ---------- */

function visibleNotes(): Note[] {
  const query = searchEl.value.trim().toLowerCase();
  if (!query) return notes;
  return notes.filter((note) => `${note.title}\n${note.body}`.toLowerCase().includes(query));
}

function renderList(): void {
  const shown = visibleNotes();
  countEl.textContent = String(notes.length);
  listEl.replaceChildren();

  if (shown.length === 0) {
    const hint = document.createElement("li");
    hint.className = "note-list__empty";
    hint.textContent = notes.length === 0 ? "档案馆还空着" : "没有匹配的笔记";
    listEl.append(hint);
    return;
  }

  for (const note of shown) {
    const item = document.createElement("li");
    item.className = "note-item";
    item.dataset.id = note.id;
    item.setAttribute("role", "option");
    item.setAttribute("aria-selected", String(note.id === activeId));
    if (note.id === activeId) item.classList.add("is-active");

    const title = document.createElement("span");
    title.className = "note-item__title";
    title.textContent = displayTitle(note);

    const meta = document.createElement("span");
    meta.className = "note-item__meta";
    meta.textContent = `${snippet(note)} · ${formatDate(note.updatedAt)}`;

    item.append(title, meta);
    listEl.append(item);
  }
}

function renderEditor(): void {
  const note = activeNote();
  const hasNote = Boolean(note);

  paneEl.hidden = !hasNote;
  emptyEl.hidden = hasNote;
  if (!note) return;

  titleEl.value = note.title;
  bodyEl.value = note.body;
  metaEl.textContent = metaText(note);
}

function renderAll(): void {
  renderList();
  renderEditor();
}

/* ---------- 操作 ---------- */

function selectNote(id: string): void {
  if (activeId === id) return;
  activeId = id;
  renderAll();
  bodyEl.focus();
}

function createAndSelect(): void {
  const note = createNote();
  notes.unshift(note);
  activeId = note.id;
  searchEl.value = "";
  renderAll();
  titleEl.focus();
  void flush();
}

function updateActive(patch: Partial<Pick<Note, "title" | "body">>): void {
  const note = activeNote();
  if (!note) return;

  Object.assign(note, patch);
  note.updatedAt = Date.now();

  metaEl.textContent = metaText(note);
  renderList();
  scheduleSave();
}

function requestDelete(): void {
  const note = activeNote();
  if (!note) return;

  pendingDeleteId = note.id;
  dialogText.textContent = `《${displayTitle(note)}》`;
  dialogEl.showModal();
  dialogCancel.focus();
}

async function confirmDelete(): Promise<void> {
  const id = pendingDeleteId;
  pendingDeleteId = null;
  if (dialogEl.open) dialogEl.close();
  if (!id) return;

  const index = notes.findIndex((note) => note.id === id);
  if (index < 0) return;

  const [removed] = notes.splice(index, 1);
  const next = notes[index] ?? notes[index - 1];
  activeId = next ? next.id : null;
  renderAll();

  try {
    await saveNotes(notes);
    setStatus(`已删除《${displayTitle(removed)}》`, "ok");
  } catch (err) {
    console.error("删除后写盘失败", err);
    setStatus("删除未能写盘，请稍后重试", "error");
  }
}

/* ---------- 事件 ---------- */

newBtn.addEventListener("click", createAndSelect);

listEl.addEventListener("click", (event) => {
  const target = event.target as HTMLElement | null;
  const item = target?.closest<HTMLLIElement>(".note-item");
  const id = item?.dataset.id;
  if (id) selectNote(id);
});

searchEl.addEventListener("input", renderList);

titleEl.addEventListener("input", () => updateActive({ title: titleEl.value }));
bodyEl.addEventListener("input", () => updateActive({ body: bodyEl.value }));

titleEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    bodyEl.focus();
  }
});

deleteBtn.addEventListener("click", requestDelete);

dialogOk.addEventListener("click", () => {
  void confirmDelete();
});

dialogCancel.addEventListener("click", () => {
  pendingDeleteId = null;
  dialogEl.close();
});

dialogEl.addEventListener("cancel", () => {
  pendingDeleteId = null;
});

window.addEventListener("keydown", (event) => {
  if (!event.ctrlKey || event.altKey) return;
  const key = event.key.toLowerCase();

  if (key === "n") {
    event.preventDefault();
    createAndSelect();
  } else if (key === "s") {
    event.preventDefault();
    void flush();
  }
});

window.addEventListener("blur", () => {
  if (saveTimer !== undefined) void flush();
});

/* ---------- 启动 ---------- */

async function bootstrap(): Promise<void> {
  notes = await loadNotes();
  activeId = notes.length > 0 ? notes[0].id : null;
  renderAll();
  setStatus("就绪", "idle");

  const where = await describeStorage();
  storageEl.textContent = where ? `存档：${where}` : "";
  storageEl.title = where;
}

void bootstrap();
